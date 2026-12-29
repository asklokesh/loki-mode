// loki deploy: the evidence gate. A deploy runs only when a sealed run receipt binds this exact commit, its tree and diff re-derive here,
// `loki verify` passes it, the tree is clean and the policy permits it. Every check fails closed: one that cannot be evaluated is a refusal.
// Ported from the _deploy_run_receipt, _deploy_run_verdict, _deploy_authorizing_receipt, _deploy_tree_clean, _deploy_policy_refusal,
// _deploy_staging_receipt_ok and _deploy_gate blocks of autonomy/loki.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { allRunDirs } from "../util/repo_record.ts";
import { policyFile } from "../util/run_outputs.ts";
import { computeReceiptHash, deployChecks, receiptAgreement, withRegisteredKeys } from "../engine10/verify_cmd.ts";
import { readVerdict } from "../util/label_gate.ts";
import { repeatedNameProblem, verifyDeployRecord } from "../util/receipt_signer.ts";
import { isDestructive } from "./adapters/host_cli.ts";

type Json = Record<string, unknown>;

const git = (dir: string, args: readonly string[]): string | null => {
  const r = safeGitSpawn(dir, args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
};
const gitBuf = (dir: string, args: readonly string[]): Buffer | null => {
  const r = safeGitSpawn(dir, args);
  return r.status === 0 ? r.stdout : null;
};
const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const readJson = (p: string): Json | null => { try { const v = JSON.parse(readFileSync(p, "utf8")) as unknown; return v !== null && typeof v === "object" ? v as Json : null; } catch { return null; } };

/** Run this same Loki entry with args (the verifier, the delivery writer): the one way the gate reads `loki verify`. */
export function runSelf(args: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", ...args], { cwd: opts.cwd, env: opts.env ?? process.env, encoding: "utf8", timeout: opts.timeoutMs });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The runs directory for a project dir (LOKI_DIR absolute, else <dir>/<LOKI_DIR or .loki>/runs). */
export function runsDir(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const d = env["LOKI_DIR"] ?? ".loki";
  return isAbsolute(d) ? join(d, "runs") : join(dir, d, "runs");
}
/** The deploy records directory (LOKI_DIR when it is an existing directory, else <dir>/.loki/deploys). */
export function deploysDir(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const d = env["LOKI_DIR"];
  return d && existsSync(d) && statSync(d).isDirectory() ? join(d, "deploys") : join(dir, ".loki", "deploys");
}

/** The run folders whose receipts may speak for a commit here: this project's own, and those of the repository's runs that worked in a worktree of their own (the
 *  default). A LOKI_DIR that names another folder is read alone. */
const runDirs = (dir: string, env: NodeJS.ProcessEnv): string[] => {
  const runs = runsDir(dir, env), own = resolve(runs) === resolve(dir, ".loki", "runs");
  if (own) return allRunDirs(dir);
  try { return readdirSync(runs).map((n) => join(runs, n)); } catch { return []; }
};

/** Every .loki/runs/<id>/receipt.json that binds the commit `at` (HEAD), newest first: its head_sha is that commit, or the commit is that run's own Wall child commit. */
export function bindingReceipts(dir: string, env: NodeJS.ProcessEnv = process.env, at = "HEAD"): string[] {
  return candidates(dir, env, at).map((c) => c.path);
}
interface Candidate { path: string; r: Json; anchor: string }
function candidates(dir: string, env: NodeJS.ProcessEnv, at: string): Candidate[] {
  const folders = runDirs(dir, env);
  if (!folders.length) return [];
  const head = (git(dir, ["rev-parse", at]) ?? "").trim();
  if (!head) return [];
  const parent = (git(dir, ["rev-parse", `${head}^`]) ?? "").trim();
  const msg = git(dir, ["log", "-1", "--format=%B", head]) ?? "";
  const changed = (git(dir, ["diff", "--name-only", "--no-renames", "-z", `${head}^`, head]) ?? "").split("\0").filter(Boolean);
  const top = (git(dir, ["rev-parse", "--show-toplevel"]) ?? "").trim() || dir;
  const wallChild = (r: Json): boolean => {
    if (!parent || r["head_sha"] !== parent || !msg.split("\n").includes(`Loki-Wall-Publish: ${String(r["run_id"])}`) || changed.length === 0) return false;
    const want = new Map<string, unknown>();
    const files = ((r["wall"] as Json | undefined)?.["files"] as unknown[] | undefined) ?? [];
    for (const w of files) {
      const o = w as Json;
      if (o && typeof o === "object" && typeof o["path"] === "string") want.set(isAbsolute(o["path"]) ? relative(top, o["path"]) : o["path"], o["sha256"]);
    }
    for (const n of changed) {
      const blob = gitBuf(dir, ["cat-file", "blob", `${head}:${n}`]);
      if (!want.has(n) || blob === null || sha256(blob) !== want.get(n)) return false;
    }
    return true;
  };
  const found: Array<[number, Candidate]> = [];
  const seen = new Set<string>(); // a run in its worktree and in the record is one run
  for (const folder of folders) {
    const p = join(folder, "receipt.json");
    if (seen.has(basename(folder))) continue;
    const r = readJson(p);
    if (!r) continue;
    let t = 0;
    try { t = statSync(p).mtimeMs; } catch { continue; }
    seen.add(basename(folder));
    if (r["head_sha"] === head || wallChild(r)) found.push([t, { path: resolve(p), r, anchor: head }]);
  }
  return found.sort((a, b) => b[0] - a[0]).map((x) => x[1]);
}

/** "" when the receipt authorizes this tree, else the refusal reason. */
export function receiptVerdict(dir: string, rp: string, env: NodeJS.ProcessEnv = process.env, at = "HEAD"): string {
  const selected = candidates(dir, env, at).find((c) => c.path === resolve(rp));
  return selected ? checkCandidate(dir, selected, env, at) : "receipt does not bind this commit";
}
function checkCandidate(dir: string, { path: rp, r, anchor }: Candidate, env: NodeJS.ProcessEnv, at: string): string {
  const id = basename(dirname(rp));
  if (r["run_id"] !== id) return `receipt ${id} is stored under a different run id`;
  const f = (k: string): string => String(r[k] || "-");
  const [head, tree, base, dsha] = [f("head_sha"), f("tree"), f("base_sha"), f("diff_sha256")];
  const got = (git(dir, ["rev-parse", `${head}^{tree}`]) ?? "").trim();
  if (tree === "-" || got !== tree) return `receipt ${id} records tree ${tree} but its head commit has tree ${got || "unknown"}`;
  const raw = gitBuf(dir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "-O/dev/null", base, head, "--", ".", ":(exclude).loki"]);
  const derived = raw === null ? "" : sha256(raw);
  if (git(dir, ["cat-file", "-e", `${base}^{commit}`]) === null || derived !== dsha) {
    return `receipt ${id}: the change from its base ${base.slice(0, 12)} to ${head.slice(0, 12)} does not re-derive to its diff_sha256 here, so it cannot be tied to this tree`;
  }
  const named = git(dir, ["rev-parse", at]) !== git(dir, ["rev-parse", "HEAD"]); // a commit that is not checked out ships from a checkout of its own, so where this one stands says nothing about it
  // Check the selected file, including a linked worktree's copy. An inspection override is never a deploy grant.
  const v = runSelf(["engine10", "verify", rp, "--json"], { cwd: dir, env: {
    ...env, LOKI_VERIFY_ALLOW_UNSIGNED: "0", LOKI_VERIFY_ALLOW_HEAD_DRIFT: named ? "1" : "0",
  } });
  const out = v.stderr;
  switch (v.status) {
    case 0: {
      try {
        const verified = JSON.parse(v.stdout);
        if (verified.run_id === rp && verified.signed_run_id === id && verified.head_sha === head &&
            verified.signing_kid && verified.receipt_verdict === r["verdict"] &&
            verified.signed_sha256 === r["receipt_sha256"] && verified.signed_sha256 === computeReceiptHash(r) &&
            receiptAgreement(verified, readVerdict(r).verdict) === true && isDeepStrictEqual(readJson(rp), r) &&
            (git(dir, ["rev-parse", at]) ?? "").trim() === anchor) return "";
      } catch { /* unreadable or incomplete evidence cannot authorize a deployment */ }
      return `receipt ${id} could not be tied to the verified build`;
    }
    case 1: return `receipt ${id} is TAMPERED: ${(out.split("\n")[2] ?? "").trim()}`;
    case 2: return `receipt ${id} is UNCHECKED: its signature or log could not be evaluated here, so nothing was proven`;
    case 3: return `receipt ${id} is UNSIGNED: integrity holds but provenance is unproven (docs/SIGNED-RECEIPTS.md)`;
    case 4: return `receipt ${id} is intact but its run did not verify (${["verdict", "why"].map((k) => new RegExp(`^${k}: (.*)$`, "m").exec(out)?.[1]).filter(Boolean).join("; ")})`;
    default: return `receipt ${id} could not be checked (loki verify exited ${v.status})`;
  }
}

export type Authorizing = { kind: "ok"; path: string; runId: string; receiptSha: string; head: string; anchor: string } | { kind: "refused"; reason: string } | { kind: "none" };
/** The newest binding receipt that passes the verdict; else the newest one's refusal reason; else none. */
export function authorizingReceipt(dir: string, env: NodeJS.ProcessEnv = process.env, at = "HEAD"): Authorizing {
  const list = candidates(dir, env, at);
  if (list.length === 0) return { kind: "none" };
  let first = "";
  for (const c of list) {
    const why = checkCandidate(dir, c, env, at);
    if (why === "") return { kind: "ok", path: c.path, runId: basename(dirname(c.path)),
      receiptSha: String(c.r["receipt_sha256"]), head: String(c.r["head_sha"]), anchor: c.anchor };
    first ||= why;
  }
  return { kind: "refused", reason: first };
}

/** "" when the working tree is clean, else the refusal reason (a tree that cannot be read is a refusal, never clean). */
export function treeDirty(dir: string): string {
  if (git(dir, ["rev-parse", "--git-dir"]) === null) return "working tree could not be evaluated (not a git repository)";
  const st = git(dir, ["status", "--porcelain"]);
  if (st === null) return "working tree could not be evaluated (git status failed)";
  const lines = st.split("\n").filter(Boolean);
  return lines.length === 0 ? "" : `working tree is dirty (${lines.length} uncommitted change(s))`;
}

const PERM_PROBE = 'var E=require(process.argv[1].replace(/check\\.js$/,"engine.js")).PolicyEngine;var e=new E(process.env.LOKI_PROJECT_DIR);var p=e._policies;p=p&&(p.policies||p);var a=p&&p.actions&&typeof p.actions==="object"?p.actions.deploy:undefined;process.stdout.write(p&&(p.autonomy!==undefined||a!==undefined)?"yes":"");try{e.destroy()}catch(x){}process.exit(0)';

/** "" when the policy file permits a deploy (or there is none), else the refusal reason. Fail closed; scoped env, no secrets forwarded. */
export function policyRefusal(dir: string, env: NodeJS.ProcessEnv = process.env, to?: { target: string; environment: string }, at = "HEAD"): string {
  if (policyFile(dir, env) === null) return "";
  const checkJs = join(REPO_ROOT, "src", "policies", "check.js");
  const scoped = (record: boolean): NodeJS.ProcessEnv => ({
    PATH: env["PATH"], HOME: env["HOME"], LOKI_PROJECT_DIR: dir, ...(record ? { LOKI_POLICY_RECORD: "1" } : {}),
    ...(env["LOKI_DATA_DIR"] ? { LOKI_DATA_DIR: env["LOKI_DATA_DIR"] } : {}),
    ...(record && env["LOKI_RECEIPT_SIGNING_KEY_FILE"] ? { LOKI_RECEIPT_SIGNING_KEY_FILE: env["LOKI_RECEIPT_SIGNING_KEY_FILE"] } : {}),
    ...(record && env["LOKI_RECEIPT_SIGNING_KEY"] ? { LOKI_RECEIPT_SIGNING_KEY: env["LOKI_RECEIPT_SIGNING_KEY"] } : {}),
    ...(record && env["LOKI_CHANGE_ID"] ? { LOKI_CHANGE_ID: env["LOKI_CHANGE_ID"] } : {}),
  });
  if (spawnSync("node", ["--version"], { env: { PATH: env["PATH"] }, encoding: "utf8" }).status !== 0) return "policy file present but node is unavailable: cannot evaluate policy (fail-closed)";
  if (!existsSync(checkJs)) return "policy file present but check.js is missing (fail-closed)";
  const head = (git(dir, ["rev-parse", at]) ?? "").trim();
  const ctx = JSON.stringify({ action: "deploy", ...(head ? { subject: head } : {}), ...(to ? { target: to.target, environment: to.environment } : {}) });
  const r = spawnSync("node", [checkJs, "pre_deployment", ctx], { env: scoped(true), encoding: "utf8", timeout: 30000 });
  const out = r.stdout ?? "";
  let j: Json = {};
  try { j = JSON.parse(out) as Json; } catch { /* no reason */ }
  const field = (path: string): string => {
    let v: unknown = j;
    for (const k of path.split(".")) v = v === null || v === undefined ? undefined : (v as Json)[k];
    return v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  };
  if (r.status === 0) {
    const probe = spawnSync("node", ["-e", PERM_PROBE, checkJs], { env: scoped(false), encoding: "utf8", timeout: 30000 });
    const sets = to !== undefined || probe.stdout === "yes" || field("record.rule") !== ""; // a target on the allow list is the permission
    return sets ? "" : "policy file sets no autonomy/actions.deploy for deploy (no policy permission)";
  }
  const why = field("reason");
  if (r.status === 2) {
    const did = field("record.id"), note = field("record.approval_note");
    return `policy requires approval for deploy: ${why || "no reason given"}${did ? `; decision ${did.slice(0, 12)}; record it with: loki policy approve ${did}` : ""}${note ? ` (${note})` : ""}`;
  }
  return `policy denied deploy: ${why || "policy check failed (fail-closed)"}`;
}

/** True only when a VERIFIED staging deploy record for exactly this sha exists, exited 0 and did not fail health. */
export async function stagingReceiptOk(dir: string, sha: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!sha) return false;
  const ddir = deploysDir(dir, env);
  let names: string[] = [];
  try { names = readdirSync(ddir).filter((n) => n.endsWith(".json")).sort(); } catch { return false; }
  const checks = deployChecks(await withRegisteredKeys({}, dir));
  for (const n of names) {
    const f = join(ddir, n);
    let r: Json;
    try {
      if (statSync(f).size > 1_000_000) continue;
      const text = readFileSync(f, "utf8");
      r = JSON.parse(text);
      if (repeatedNameProblem(text, "the record")) continue;
    } catch { continue; }
    if (!r || r["schema"] !== "loki.deploy/1" || r["destination"] !== "staging" || r["anchor_sha"] !== sha || r["exit_code"] !== 0 || r["health_status"] === "FAILED_HEALTH") continue;
    // The signature must cover the exact record whose SHA, target and health we just evaluated.
    if ((await verifyDeployRecord(f, r, checks)).verdict === "VERIFIED") return true;
  }
  return false;
}

/** The commit the start that began at `sinceMs` left behind: what its newest run sealed, else the tip of its kept branch. "" when there is none here. A run puts
 *  the checkout back on the branch it started from (util/base_guard.ts finishRunBranch), so HEAD is the code from before the build. */
export function builtCommit(dir: string, sinceMs: number, env: NodeJS.ProcessEnv = process.env): string {
  const fresh = (f: string): boolean => { try { return statSync(f).mtimeMs >= sinceMs; } catch { return false; } };
  const ran = runDirs(dir, env).filter((d) => /^e10-[A-Za-z0-9-]+$/.test(basename(d)) && fresh(join(d, "events.jsonl"))).sort((a, b) => (basename(a) < basename(b) ? -1 : 1)).pop();
  if (!ran) return "";
  const id = basename(ran), receipt = join(ran, "receipt.json");
  const sealed = fresh(receipt) ? String(readJson(receipt)?.["head_sha"] ?? "") : "";
  const commit = (ref: string): string => (git(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]) ?? "").trim();
  return (/^[0-9a-f]{40}$/.test(sealed) && commit(sealed)) || commit(`refs/heads/loki/${id}`);
}

/** All refusal reasons for deploying `command`, one per entry; empty means the gate passed. Every check is evaluated so a refusal names everything at once. */
export async function gate(dir: string, command: string, destination: string, env: NodeJS.ProcessEnv = process.env, to?: { target: string; environment: string }): Promise<{ reasons: string[]; auth: Authorizing }> {
  const reasons: string[] = [];
  if (isDestructive(command)) reasons.push("destructive operation refused: no receipt authorizes delete/destroy/teardown/drop");
  if (/<.*>/.test(command)) reasons.push(`deploy command contains an unfilled placeholder -- run it yourself with the real value: ${command}`);
  const a = authorizingReceipt(dir, env);
  if (a.kind === "refused") reasons.push(a.reason);
  else if (a.kind === "none") reasons.push(`no receipt for this commit (${(git(dir, ["rev-parse", "--short=12", "HEAD"]) ?? "").trim() || "no HEAD"}): a loki start run whose receipt in .loki/runs records this commit authorizes a deploy`);
  if (destination === "production" && !(await stagingReceiptOk(dir, a.kind === "ok" ? a.anchor : (git(dir, ["rev-parse", "HEAD"]) ?? "").trim(), env))) reasons.push("no VERIFIED staging deploy receipt for this SHA (deploy with --destination staging first)");
  const dirty = treeDirty(dir);
  if (dirty) reasons.push(dirty);
  const pol = policyRefusal(dir, env, to);
  if (pol) reasons.push(pol);
  if (a.kind === "ok" && (git(dir, ["rev-parse", "HEAD"]) ?? "").trim() !== a.anchor) reasons.push("the checkout changed during the deploy check");
  return { reasons, auth: a };
}

/** The deploy target a command and a destination name, as the person says yes to it: `<host>-<preview|staging|production>`. An unset destination is the production verb. */
export const targetOf = (command: string, destination: string): string => `${command.split(" ")[0]!}-${destination || "production"}`;

/** src/policies/check.js for this project, run with a scoped environment. The one reader and writer of the recorded yes (engine.js targetYes, approveTarget). */
function policyCheck(dir: string, args: readonly string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const scoped: NodeJS.ProcessEnv = { PATH: env["PATH"], HOME: env["HOME"], LOKI_PROJECT_DIR: resolve(dir) };
  if (env["LOKI_DATA_DIR"]) scoped["LOKI_DATA_DIR"] = env["LOKI_DATA_DIR"];
  if (env["LOKI_E10_STAGE"]) scoped["LOKI_E10_STAGE"] = env["LOKI_E10_STAGE"];
  const r = spawnSync("node", [join(REPO_ROOT, "src", "policies", "check.js"), ...args], { env: scoped, encoding: "utf8", timeout: 30000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** True when a person's yes for this deploy target is recorded in the project's policies file (deploy_targets). One that cannot be read is no yes. */
export function targetYes(dir: string, target: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return policyCheck(dir, ["--target-yes", target], env).status === 0;
}

export const noYes = (target: string): string => `nobody has said yes to the deploy target ${target} yet: run \`loki policy approve deploy:${target}\` once (it is kept in .loki/policies.json)`;

/** Asks for the yes once, on a terminal only, and records it. `what` says what the yes allows. False when it was not given or could not be recorded. */
export async function askTargetYes(dir: string, target: string, what: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env["LOKI_E10_STAGE"] || !process.stdin.isTTY || !process.stdout.isTTY) return false;
  process.stdout.write(`${what}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    rl.on("close", () => done("")); // the input ended with no answer: that is a no, and the refusal is still printed
    rl.question(`Allow Loki to deploy to ${target} for this repository? Type yes to allow it from now on: `, done);
  });
  rl.close();
  if (answer.trim().toLowerCase() !== "yes") return false;
  const who = env["LOKI_ACTOR"] || (git(dir, ["config", "user.name"]) ?? "").trim() || env["USER"] || "";
  const r = policyCheck(dir, ["--approve", `deploy:${target}`, "--by", who], env);
  if (r.status !== 0) process.stderr.write(r.stderr);
  return r.status === 0;
}
