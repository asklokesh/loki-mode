// The commit a run's receipt sealed, and whether a pull request still stands at it. New file: moved out of the Hub's decisions route, because the command line
// marks a pull request ready by the same rule and no engine file owned it.
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { computeReceiptHash } from "../engine10/verify_cmd.ts";
import { wallChild } from "./check_result.ts";

const SHA1 = /^[0-9a-f]{40}$/;
export const MAX_RECEIPT_BYTES = 20_000_000;
export type MergeTarget = { branch: string; sha: string };
export function mergeTarget(branch: unknown, sha: unknown): MergeTarget | null {
  if (typeof branch !== "string" || !/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) ||
      typeof sha !== "string" || !SHA1.test(sha) || /^0+$/.test(sha)) return null;
  return { branch, sha };
}
export type SealedHead = { head: string; target?: MergeTarget; wallFiles: { path: string; sha256: string }[] };
/** The commit the run's receipt sealed, read from this server's own copy of the run (<repo>/.loki/runs/<run>/receipt.json, contained as the verify
 *  route contains it), never from the caller or GitHub. The receipt must hash to its own receipt_sha256, that sha must be the run's current receipt
 *  (the last receipt.sealed this server recorded), and it must name this run. Anything else is an error: ready fails closed. */
export function sealedHeadOf(repoDir: string, run: string, receiptSha: string | null): SealedHead | { error: string } {
  return sealedHeadIn(join(repoDir, ".loki", "runs"), run, receiptSha);
}

/** A removed worktree can have a retained run under the repository record. */
export function sealedHeadIn(runs: string, run: string, receiptSha: string | null): SealedHead | { error: string } {
  let file: string;
  try {
    const root = realpathSync(runs), runDir = realpathSync(join(root, run));
    if (runDir !== join(root, run)) return { error: "the run directory is not where this server expects it" };
    file = realpathSync(join(runDir, "receipt.json"));
    if (!file.startsWith(runDir + sep)) return { error: "the receipt is outside the run directory" };
  } catch { return { error: "the run's receipt.json is not on this machine" }; }
  let text: string;
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      if (size > MAX_RECEIPT_BYTES) return { error: "the run's receipt.json is too large" };
      const buf = Buffer.alloc(size); let got = 0;
      while (got < size) { const n = readSync(fd, buf, got, size - got, got); if (n <= 0) break; got += n; }
      text = buf.subarray(0, got).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return { error: "the run's receipt.json cannot be read" }; }
  let r: Record<string, unknown>;
  try { const p = JSON.parse(text) as unknown; if (!p || typeof p !== "object" || Array.isArray(p)) return { error: "the run's receipt.json is not a receipt" }; r = p as Record<string, unknown>; } catch { return { error: "the run's receipt.json is not valid JSON" }; }
  let computed: string;
  try { computed = computeReceiptHash(r); } catch { return { error: "the run's receipt.json cannot be hashed" }; }
  if (r["receipt_sha256"] !== computed) return { error: "the run's receipt.json does not hash to its receipt_sha256" };
  if (receiptSha !== null && computed !== receiptSha) return { error: "the run's receipt.json is not the receipt this server recorded as current" };
  if (r["run_id"] !== run) return { error: "the run's receipt.json names another run" };
  const head = r["head_sha"];
  if (typeof head !== "string" || !SHA1.test(head)) return { error: "the receipt names no commit" };
  const w = (r["wall"] as { files?: unknown } | undefined)?.files;
  const wallFiles = Array.isArray(w) ? (w as unknown[]).filter((f): f is { path: string; sha256: string } => !!f && typeof (f as { path?: unknown }).path === "string" && typeof (f as { sha256?: unknown }).sha256 === "string").map((f) => ({ path: f.path, sha256: f.sha256 })) : [];
  // The run's starting base can predate a successful check of the merged
  // tree. Only the sealed merge observation identifies what passed.
  const check = r["merge_check"] as Partial<import("../engine10/merge_result.ts").MergeCheck> | undefined;
  const target = r["verdict"] === "VERIFIED" && check?.head === head && check.result === "pass" &&
    (check.state === "same" || (check.state === "clean" && typeof check.tree === "string" && SHA1.test(check.tree) &&
      Array.isArray(check.checks) && check.checks.some(name => typeof name === "string" && name.trim())))
    ? mergeTarget(check.target, check.target_sha) : null;
  return { head, wallFiles, ...(target ? { target } : {}) };
}

/** Read-only git in the run's checkout: argv only, no hooks or pager, GIT_* from the server's environment dropped. */
function readGit(repoDir: string, args: readonly string[]): { out: string; code: number } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && k !== "LOKI_CONTROL_TOKEN") env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0"; env.GIT_OPTIONAL_LOCKS = "0";
  try {
    const r = spawnSync("git", ["-C", repoDir, "-c", "core.hooksPath=/dev/null", "--no-pager", ...args], { env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    return { out: r.stdout ?? "", code: r.status ?? 1 };
  } catch { return { out: "", code: 1 }; }
}

/** Whether a pull request head is the commit the receipt sealed: the sealed head itself, or this run's Wall child of it (present in this checkout,
 *  one parent which is the sealed head, the Loki-Wall-Publish trailer of this run, and only the receipt's Wall files with their sealed bytes, which is
 *  the engine's own wallChild rule run against that commit). Anything else, a commit this checkout does not have included, is not covered. */
export async function headCovered(repoDir: string, run: string, sealed: SealedHead, prHead: string, originalDir = repoDir): Promise<boolean> {
  if (!SHA1.test(prHead)) return false;
  if (prHead === sealed.head) return true;
  if (sealed.wallFiles.length === 0) return false;
  if (readGit(repoDir, ["cat-file", "-e", `${prHead}^{commit}`]).code !== 0) return false;
  const parents = readGit(repoDir, ["rev-list", "--parents", "-n", "1", prHead]);
  if (parents.code !== 0 || parents.out.trim() !== `${prHead} ${sealed.head}`) return false;
  const at = (a: string): string => (a === "HEAD" ? prHead : a === "HEAD^" ? `${prHead}^` : a.startsWith("HEAD:") ? `${prHead}:${a.slice(5)}` : a);
  return wallChild(async (args) => readGit(repoDir, args.map(at)), run, originalDir, sealed.wallFiles);
}

/** The commit to ask a merge for: the tip of the run's branch when it is the run's Wall child of the sealed commit, else the sealed commit. null when the receipt does not hold. */
export async function mergeHeadOf(repoDir: string, run: string, branch: string): Promise<string | null> {
  const sealed = sealedHeadOf(repoDir, run, null);
  if ("error" in sealed) return null;
  const tip = readGit(repoDir, ["rev-parse", "--verify", "-q", `${branch}^{commit}`]).out.trim();
  return (await headCovered(repoDir, run, sealed, tip)) ? tip : sealed.head;
}
