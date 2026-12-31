// `loki verify [<base>]`: the change in this folder, merge-base(base, HEAD)..HEAD, checked by programs and written down as one verdict with its evidence
// (.loki/verify/evidence.json and report.md). Exit: 0 VERIFIED, 1 CONCERNS, 2 BLOCKED, 3 it could not be completed, 64 usage. New file: it replaces
// the shell verifier; engine10/verify_cmd.ts checks the signed receipt of a run, which is another question.
import type { ChangeSearch } from "../engine10/stages/seal.ts";
import { plainOf } from "../runner/crash.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { looseCommit } from "../engine10/stages/verify.ts";
import { baseDepsLinker, baseDepsView, mergeState } from "../util/base_guard.ts";
import { judgeJsonOutcome } from "../runner/sdk_invoker.ts";
import { resolveLabelModel } from "../util/claude_model.ts";
import { label, type ProofBlock, proofBlock, type Verified } from "../util/label_gate.ts";
import { lokiDir, REPO_ROOT } from "../util/paths.ts";
import { cleanQuoted } from "../util/redact.ts";
import { getVersion } from "../version.ts";
import { bootGate } from "./boot_gate.ts";
import { onPath } from "./gate_run.ts";
import { buildGate, dependencyGate, Findings, mockDataGate, secretGate, specBinding, specGate, staticGate, testsGate, type Finding } from "./gates.ts";
import { CHANGE_HELP } from "./help.ts";
import { recordLines, treeDirty, verificationRecord, type VerificationRecord } from "./record.ts";

export const EXIT = { VERIFIED: 0, CONCERNS: 1, BLOCKED: 2, ERROR: 3, USAGE: 64 } as const;
type Verdict = Verified | "CONCERNS" | "BLOCKED";

const log = (m: string): void => void process.stderr.write(`[verify] ${m}\n`);
const err = (m: string): void => void process.stderr.write(`[verify][error] ${m}\n`);

function git(args: readonly string[]): string | null {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.replace(/\n+$/, "") : null;
}
const now = (): string => new Date().toISOString().replace(/\.\d+Z$/, "Z");

// ---- the arguments ----
interface Options {
  base: string;
  out: string;
  blockOn: string[];
  noLlm: boolean;
  json: boolean;
  explain: boolean;
  checkFresh: boolean;
  hosted: boolean;
}

function parse(args: readonly string[]): Options | number {
  const o: Options = { base: "", out: ".loki/verify", blockOn: ["critical", "high"], noLlm: false, json: false, explain: false, checkFresh: false, hosted: false };
  const usage = (m: string): number => {
    err(m);
    return EXIT.USAGE;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-h" || a === "--help") {
      process.stdout.write(CHANGE_HELP);
      return 0;
    }
    if (a === "--") break;
    if (a === "--base" || a === "--out" || a === "--block-on") {
      const v = args[++i];
      if (!v || v.startsWith("--")) return usage(`${a} needs a value`);
      if (a === "--base") o.base = v;
      else if (a === "--out") o.out = v;
      else {
        o.blockOn = v.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
        const unknown = o.blockOn.filter((s) => !["critical", "high", "medium", "low", "none"].includes(s));
        if (unknown.length || !o.blockOn.length) return usage(`--block-on takes critical, high, medium, low or none, not '${unknown.join(",") || v}'`);
      }
    }
    else if (a === "--no-llm") o.noLlm = true;
    else if (a === "--json") o.json = true;
    else if (a === "--explain") o.explain = true;
    else if (a === "--check-fresh") o.checkFresh = true;
    else if (a === "--hosted") o.hosted = true;
    else if (a.startsWith("-")) {
      err(`unknown option: ${a}`);
      process.stdout.write(CHANGE_HELP);
      return EXIT.USAGE;
    }
    else if (o.base) return usage(`unexpected argument: ${a}`);
    else o.base = a;
  }
  return o;
}

// ---- the change ----
interface Diff {
  resolved: boolean;
  inGit: boolean;
  base: string;
  baseTip: string;
  head: string;
  mergeBase: string;
  names: string[];
  insertions: number;
  deletions: number;
  /** git could not list what changed: that is no empty change */
  unlisted?: boolean;
}

const tip = (ref: string): string | null => git(["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"]);
const exists = (ref: string): boolean => tip(ref) !== null;

/** What a pull request would show: every commit since the branch left its base, whichever of origin/<base> and <base> is here. */
function diffAgainst(base: string): Diff {
  const d: Diff = { resolved: false, inGit: false, base, baseTip: "", head: "", mergeBase: "", names: [], insertions: 0, deletions: 0 };
  if (git(["rev-parse", "--is-inside-work-tree"]) === null) {
    log("not a git repository; diff base unresolved (inconclusive)");
    return d;
  }
  d.inGit = true;
  d.head = git(["rev-parse", "HEAD"]) ?? "";
  if (!d.head || !/^[0-9a-f]{40,64}$/.test(d.head)) {
    d.head = "";
    log("no HEAD commit; diff base unresolved (inconclusive)");
    return d;
  }
  const at = [`origin/${base}`, base].find(exists);
  if (!at) {
    log(`base ref '${base}' not found (tried origin/${base} and ${base}); diff base unresolved (inconclusive)`);
    return d;
  }
  d.base = at;
  d.baseTip = tip(at) ?? "";
  d.mergeBase = d.baseTip && (git(["merge-base", d.baseTip, d.head]) ?? "");
  if (!d.mergeBase) {
    log(`no merge-base between ${at} and HEAD; diff base unresolved (inconclusive)`);
    return d;
  }
  const diff = ["-c", "diff.relative=false", "diff"];
  const listed = git([...diff, "--name-only", "-z", d.mergeBase, d.head]);
  if (listed === null) {
    d.unlisted = true;
    log(`git could not list what changed since ${d.mergeBase}; nothing was checked (inconclusive)`);
    return d;
  }
  d.names = listed.split("\0").filter(Boolean); // -z: no name is put in quotes, so every file is found
  for (const l of (git([...diff, "--numstat", d.mergeBase, d.head]) ?? "").split("\n")) {
    const [ins, del] = l.split("\t").map(Number);
    d.insertions += ins || 0;
    d.deletions += del || 0;
  }
  d.resolved = true;
  log(`diff base: ${at}..HEAD (merge-base ${d.mergeBase}) -> ${d.names.length} files, +${d.insertions}/-${d.deletions}`);
  return d;
}

const usualBase = (): string => ["main", "master"].find((b) => exists(`origin/${b}`) || exists(b)) ?? "main";

/** Use the same repository-wide check as the evidence record, including when called in a subfolder. */
function dirtyFiles(): boolean {
  const root = git(["rev-parse", "--show-toplevel"]);
  return !root || treeDirty(root) !== false;
}

// ---- how large it is ----
/** A label for people and tools to act on; it never changes the verdict. A hard limit is only there when somebody set one. */
function scopeOf(d: Diff): Record<string, unknown> {
  const limit = (name: string): number | null => (process.env[name] ? Number.parseInt(process.env[name]!, 10) || 0 : null);
  const files = d.names.length;
  const net = d.insertions - d.deletions;
  const soft = { files: limit("LOKI_SCOPE_SOFT_FILES") ?? 25, net: limit("LOKI_SCOPE_SOFT_NET_LINES") ?? 500 };
  const hard = { files: limit("LOKI_SCOPE_MAX_FILES"), net: limit("LOKI_SCOPE_MAX_NET_LINES") };
  const over = (l: { files: number | null; net: number | null }): boolean => (l.files !== null && files > l.files) || (l.net !== null && net > l.net);
  const verdict = over(hard) ? "block" : over(soft) ? "warn" : "ok";
  log(`scope: ${files} files, net ${net} lines -> ${verdict} (soft ${soft.files}/${soft.net}, hard ${hard.files ?? "unset"}/${hard.net ?? "unset"})`);
  return { files_changed: files, net_lines: net, verdict, advisory: true, thresholds: { soft_files: soft.files, soft_net_lines: soft.net, max_files: hard.files, max_net_lines: hard.net } };
}

// ---- the verdict ----
/** What the gates leave open: a check that applied and could not finish is never read as VERIFIED, and neither is a change that is not there. The last rule (util/label_gate.ts) then asks for a test that shows the change. */
function verdictOf(d: Diff, f: Findings, blockOn: readonly string[]): { verdict: Verdict | "VERIFIED"; exit: number } {
  if (f.found.some((x) => x.severity !== "Info" && blockOn.includes(x.severity.toLowerCase()))) return { verdict: "BLOCKED", exit: EXIT.BLOCKED };
  if (f.found.some((x) => x.severity !== "Info")) return { verdict: "CONCERNS", exit: EXIT.CONCERNS };
  if (!d.inGit) return { verdict: "CONCERNS", exit: EXIT.BLOCKED };
  if (d.unlisted || (d.resolved && d.names.length === 0)) return { verdict: "CONCERNS", exit: EXIT.ERROR };
  if (!d.resolved || f.rows.some((g) => g.status === "inconclusive")) return { verdict: "CONCERNS", exit: EXIT.CONCERNS };
  return { verdict: "VERIFIED", exit: EXIT.VERIFIED };
}

/** The tests of the change and the ones around it, each run on the change and on the code before it. Nothing could be run reads as no check. */
async function checksOf(d: Diff, report: (scope: ChangeSearch) => void, passedRunner?: string): Promise<ProofBlock> {
  const top = git(["rev-parse", "--show-toplevel"]);
  // A suite selected from a subdirectory cannot attest to tests discovered from the repository root.
  if (top && git(["rev-parse", "--show-cdup"]) !== "") return { ...proofBlock([]), why: "no test was run on the code before the change: run loki verify from the repository's top folder" };
  if (!top || !passedRunner) return proofBlock([]);
  const { changeChecks, maskProof } = await import("../engine10/stages/seal.ts");
  try {
    return maskProof(proofBlock(await changeChecks(top, d.mergeBase, d.head, join(top, ".loki"), report, passedRunner)));
  }
  catch (e) {
    log(`the tests could not be run on ${d.mergeBase.slice(0, 12)}: ${(e as Error).message}`);
    return proofBlock([]);
  }
}

// ---- the merge with a base that has moved on ----
/** What lands is HEAD merged with the base tip. When the base holds commits HEAD lacks, the build and the tests run again on that merge, in a worktree of
 *  its own; a merge that cannot be made or checked holds the label. */
async function mergeGate(d: Diff, f: Findings): Promise<void> {
  const top = git(["rev-parse", "--show-toplevel"]);
  const at = `HEAD ${d.head.slice(0, 12)} merged with ${d.base} at ${d.baseTip.slice(0, 12)}`;
  const held = (why: string): void => f.gate("merge_result", "inconclusive", "git", `${d.base} has moved on since this branch left it and ${why}, so nothing shows that the change holds there.`);
  if (!top) return held("the repository could not be read");
  const ms = mergeState(top, d.head, d.baseTip);
  if (ms.state === false) return held(`the two do not merge (${ms.conflicts.length} conflicting file${ms.conflicts.length === 1 ? "" : "s"})`);
  const commit = ms.state === true && ms.tree ? looseCommit(top, ms.tree, [d.baseTip, d.head], "loki: the merge result, for its checks") : null;
  if (!commit) return held("the merge could not be built");
  const root = mkdtempSync(join(tmpdir(), "loki-verify-merge-")), wt = join(root, "wt");
  try {
    if (git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", wt, commit]) === null) return held("the merge could not be checked out");
    const tree = join(wt, git(["rev-parse", "--show-prefix"]) ?? "");
    const link = baseDepsLinker(wt, top), view = baseDepsView(wt, top);
    for (const dir of new Set([wt, tree])) if (!link(dir)) view(dir);
    const got = new Findings();
    const c = { tree, top: wt, mergeBase: d.baseTip, names: d.names };
    await buildGate(c, got);
    await testsGate(c, got);
    const red = got.rows.filter((r) => r.status === "fail").map((r) => r.gate);
    if (red.length > 0) {
      f.gate("merge_result", "fail", "git", `${red.join(" and ")} failed on ${at}`);
      f.finding("High", "merge_result", "deterministic:merge", "", `The ${red.join(" and ")} check fails on ${at}. Update the branch from ${d.base} and run loki verify again.`);
    }
    else if (got.rows.some((r) => r.status === "inconclusive") || !got.rows.some((r) => r.gate === "tests" && r.status === "pass")) held("no test result could be confirmed on the merge of the two");
    else f.gate("merge_result", "pass", "git", `build and tests checked on ${at}`);
  }
  finally {
    git(["worktree", "remove", "--force", wt]);
    rmSync(root, { recursive: true, force: true });
  }
}

// ---- the model's reading, which decides nothing ----
interface Review {
  status: "reviewed" | "skipped" | "unavailable";
  reason: string | null;
  summary: string | null;
  finding_count: number;
  model: string | null;
  reproducible: false;
  affects_verdict: false;
}
const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: { severity: { type: "string", enum: ["critical", "high", "medium", "low"] }, file: { type: "string" }, message: { type: "string" }, why_it_breaks: { type: "string" } },
        required: ["severity", "message", "why_it_breaks"],
      },
    },
  },
  required: ["summary", "findings"],
};
const REVIEW_ASK = `You are a code reviewer on a verification service. Report ONLY defects you can point at in this diff:
- a bug that produces a wrong result or a crash, with the input that triggers it
- a security hole reachable from untrusted input
- data loss or corruption

Do NOT report style, naming, formatting, test coverage, or speculative refactors.
If the diff has no such defect, return an empty findings array. An empty result is a
legitimate and common answer; do not invent a finding to appear useful.
`;

/** "unavailable" is a reviewer that could not run, "skipped" one nobody asked: neither is a clean reading. */
async function review(d: Diff, o: Options): Promise<Review> {
  const said = (status: Review["status"], reason: string | null, model: string | null = null): Review => ({ status, reason, summary: null, finding_count: 0, model, reproducible: false, affects_verdict: false });
  if (o.noLlm) return said("skipped", "--no-llm requested");
  const diff = d.mergeBase ? git(["diff", "--function-context", `${d.mergeBase}..${d.head}`]) : "";
  if (diff === null) return said("unavailable", "the diff could not be read");
  const whole = Buffer.from(diff);
  if (whole.length === 0) return said("skipped", "no diff to review between the merge base and HEAD");
  const cap = Number(process.env["LOKI_VERIFY_LLM_DIFF_BYTES"] || 200_000) || 200_000;
  const cut = whole.length > cap ? ` (diff truncated to ${cap} bytes of ${whole.length})` : "";
  const model = process.env["LOKI_VERIFY_LLM_MODEL"] || "sonnet";
  const timeoutMs = (Number(process.env["LOKI_VERIFY_LLM_TIMEOUT_S"] || 120) || 120) * 1000;
  const prompt = `Review this diff for correctness defects only.\n\n${whole.subarray(0, cap).toString("utf8")}\n\n${REVIEW_ASK}`;
  const r = await judgeJsonOutcome({ prompt, schema: REVIEW_SCHEMA, model: resolveLabelModel(model), effort: "high", timeoutMs, ledger: { lokiDir: lokiDir(), phase: "sdk-judge" } });
  if (r.kind !== "ok") return said("unavailable", `the SDK judge returned no result (no API key, transport failure, or timeout)${cut}`, model);
  const found = r.value["findings"];
  mkdirSync(o.out, { recursive: true });
  writeFileSync(join(o.out, "llm-review.json"), JSON.stringify(r.value)); // the whole answer, for a reader who does not take the summary on faith
  return { ...said("reviewed", null, model), summary: String(r.value["summary"] ?? "").replace(/\s+/g, " ").slice(0, 300) || null, finding_count: Array.isArray(found) ? found.length : 0 };
}

// ---- the documents ----
interface Evidence {
  verdict: Verdict;
  exit_code: number;
  subject: { repo: string; pr_number: null; head_sha: string; worktree_clean_at_grade: boolean; spec_binding: string | null; base_branch: string; base_sha: string; merge_base_sha: string; diff_stats: { files_changed: number; insertions: number; deletions: number } };
  produced_by: { tool: string; tool_version: string; run_started_at: string; run_completed_at: string; runner: string; key_source: string };
  deterministic_gates: Findings["rows"];
  llm_review: Review;
  findings: (Finding & { id: string; blocking: boolean })[];
  /** The last rule's record: which test fails on the merge base and passes on the change, or why none shows it. Null when the gates already decided. */
  proof: ProofBlock | null;
  proof_search?: ChangeSearch;
  verification: VerificationRecord | { schema_version: "1.0"; error: string; label: string };
  [more: string]: unknown;
}

function searchLines(e: Evidence): string[] {
  const s = e.proof_search;
  if (!s) return [];
  const text = `Proof search considered ${s.considered} of ${s.existing} related unchanged test files and ${s.changed_considered} of ${s.changed} changed test files.` +
    (s.prior_unconfirmed?.length ? " Could not confirm the original checks in " + s.prior_unconfirmed.join(", ") + ". Restore the checks or review the changed expectation separately." : "");
  if (s.direct) {
    const lines = [text];
    if (s.direct.failed.length) lines.push("A previously passing assertion now fails in " + s.direct.failed.join(", ") + ".");
    if (s.direct.unconfirmed.length) lines.push("Could not confirm comparable results for directly related tests in " + s.direct.unconfirmed.join(", ") + ".");
    if (s.direct.missing.length) lines.push("A different test passed, but Loki could not confirm that a previously active check still ran in " + s.direct.missing.join(", ") + ".");
    if (s.direct.remaining) lines.push("The search limit left " + s.direct.remaining + " directly related test " + (s.direct.remaining === 1 ? "file" : "files") + " unchecked.");
    if (s.direct.existing.length) lines.push("The base had a failure at the same assertion site in " + s.direct.existing.join(", ") + ".");
    return lines;
  }
  if (e.proof?.stands) return [text];
  if (s.considered < s.existing) return [text, "The search reached its limit before checking all related unchanged files. Review the remaining tests before merging."];
  if (!s.existing) return [text, "No related unchanged test was found. Check test discovery and whether the base commit contains an independent test for this behavior."];
  return [text];
}

function reportOf(e: Evidence, path: string): string {
  const cell = (s: string): string => s.replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");
  const s = e.subject;
  const rank = ["Critical", "High", "Medium", "Low", "Info"];
  const r = e.llm_review;
  const lines = [
    "# Autonomi Verify report", "",
    `Verdict: **${e.verdict}** (exit ${e.exit_code})`, "",
    `Verification: ${e.verification.label}`, "",
    ...(e.proof ? [`Shown by: ${e.proof.why}`, ...searchLines(e), ""] : []),
    `Tool: loki verify ${e.produced_by.tool_version}  |  LLM review: ${r.status === "reviewed" ? `${r.finding_count} finding(s)` : r.status}`, "",
    "## Subject", "",
    `- Repo: ${s.repo}`,
    `- Base: ${s.base_branch || "(unresolved)"} at ${s.base_sha || "(unresolved)"}`,
    `- Head: ${s.head_sha || "(none)"}`,
    `- Merge base: ${s.merge_base_sha || "(none)"}`,
    `- Diff: ${s.diff_stats.files_changed} files, +${s.diff_stats.insertions} / -${s.diff_stats.deletions}`, "",
    "## Deterministic gates", "",
    "| Gate | Status | Detail |", "|------|--------|--------|",
    ...e.deterministic_gates.map((g) => `| ${g.gate} | ${g.status} | ${cell(g.summary ?? "")} |`), "",
    "## Findings", "",
  ];
  if (e.findings.length === 0) lines.push("No findings.");
  else {
    lines.push("| Severity | Category | Source | File:Line | Blocking | Message |", "|----------|----------|--------|-----------|----------|---------|");
    for (const f of [...e.findings].sort((a, b) => rank.indexOf(a.severity) - rank.indexOf(b.severity)))
      lines.push(`| ${f.severity} | ${f.category} | ${f.source} | ${f.file ?? "-"}${f.line === null ? "" : `:${f.line}`} | ${f.blocking ? "yes" : "no"} | ${cell(f.message)} |`);
  }
  lines.push("", "## LLM review", "");
  if (r.reason) lines.push(`LLM review not run: ${r.reason}`);
  else if (r.summary) lines.push(`LLM review: ${r.summary}`);
  lines.push("", `Evidence JSON: ${path}`, "");
  return lines.join("\n");
}

const repoName = (): string => /.*[:/]([^/]+\/[^/]+)$/.exec(git(["config", "--get", "remote.origin.url"]) ?? "")?.[1] ?? "local";

function explain(e: Evidence): string[] {
  const s = e.subject;
  const row = (...c: string[]): string => `  ${c[0]!.padEnd(18)} ${c[1]!.padEnd(12)} ${c[2]!.padEnd(14)} ${c[3]!.padEnd(6)} ${c[4]}`;
  const short = (t: string): string => (t.length > 60 ? `${t.slice(0, 57)}...` : t);
  return [
    "",
    "=== Why you can trust this (loki verify --explain) ===",
    `Diff graded: ${s.merge_base_sha.slice(0, 12)}..${s.head_sha.slice(0, 12)} (${s.diff_stats.files_changed} files, +${s.diff_stats.insertions}/-${s.diff_stats.deletions}) vs ${s.base_branch || "?"}`,
    `Evidence freshness: run ${e.produced_by.run_started_at} -> ${e.produced_by.run_completed_at} (this run; gates re-executed now)`,
    `Graded tree: HEAD ${s.head_sha.slice(0, 12)}, worktree ${s.worktree_clean_at_grade ? "clean" : "was not confirmed clean and stable"}. Re-check later with: loki verify --check-fresh`,
    "",
    row("GATE", "STATUS", "RUNNER", "REPRO", "EVIDENCE"),
    row("----", "------", "------", "-----", "--------"),
    ...e.deterministic_gates.map((g) => row(g.gate, g.status, g.runner ?? g.scanner ?? "-", String(g.reproducible), short(g.summary ?? ""))),
    "",
    "VERIFIED also requires independent proof. An unchanged test must show the failure",
    "before the change and pass afterward. A test supplied with the change cannot do that alone.",
    "",
  ];
}

/** What keeps the change from VERIFIED, on the terminal: each finding, then each check that could not finish. The text comes from the repository. */
function openLines(e: Evidence): string[] {
  const plain = (s: string): string => cleanQuoted(s.split("\n")[0] ?? "", 200);
  // What a command or a source line printed stays in the report: pattern redaction cannot clean a cut piece of it for a terminal or a CI log.
  const said = (f: Evidence["findings"][number]): string => ["build", "tests", "runtime"].includes(f.category)
    ? `${e.deterministic_gates.find((g) => g.gate === f.category)?.summary ?? "did not pass"}; the output is in report.md`
    : f.category === "functionality" ? (f.message.split(". (")[0] ?? "") : f.message;
  const found = e.findings.filter((f) => f.severity !== "Info").sort((a, b) => Number(b.blocking) - Number(a.blocking));
  return [
    ...found.slice(0, 20).map((f) => `  ${f.blocking ? "blocks: " : ""}${f.severity} ${plain(f.file ?? f.category)}: ${plain(said(f))}`),
    ...(found.length > 20 ? [`  and ${found.length - 20} more findings, all in report.md`] : []),
    ...e.deterministic_gates.filter((g) => g.status === "inconclusive" && g.gate !== "checkout").map((g) => `  not checked: ${g.gate}: ${plain(g.summary ?? "")}`),
    ...e.deterministic_gates.filter((g) => g.gate === "tests" && g.status === "skipped").map((g) => `  not checked: tests: ${cleanQuoted(g.summary ?? "", 400)}`),
  ];
}

// ---- --hosted ----
/** Adds the embedded engine's own reading under "hosted". The verdict stays as it is, and an engine that does not answer changes nothing. */
function hosted(e: Evidence, path: string, base: string): string | null {
  const bundle = join(REPO_ROOT, "vendor", "autonomi-verify", "embed.js");
  if (!existsSync(bundle)) {
    log("hosted: embedded engine bundle not found; keeping deterministic evidence (fail-open)");
    return null;
  }
  const at = e.subject.merge_base_sha || base;
  const r = spawnSync(onPath("bun") ?? process.execPath, ["--no-env-file", "--config=/dev/null", bundle, "--dir", ".", ...(at ? ["--base", at] : [])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  let engine: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(r.stdout);
    engine = r.status === 0 && v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  }
  catch {
    // no answer it can use
  }
  if (!engine) {
    log(`hosted: embedded engine unusable (rc=${r.status}); keeping deterministic verdict (fail-open)`);
    return null;
  }
  const field = (k: string): unknown => engine[k] ?? null;
  const doc = {
    ...e,
    hosted: {
      engine: engine["engine"] ?? "autonomi-verify", engine_version: field("engine_version"), verified: field("verified"), inconclusive: field("inconclusive"),
      inconclusive_reason: field("inconclusive_reason"), evidence: field("evidence"), note: "additive enrichment; deterministic verdict above is authoritative",
    },
  };
  writeFileSync(`${path}.hosted.tmp`, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(`${path}.hosted.tmp`, path);
  log(`hosted: folded Autonomi Verify engine fields into ${path}`);
  const found = engine["inconclusive"] ? `inconclusive (${engine["inconclusive_reason"] || "no reason"})` : engine["verified"] ? "no fabrication found (diff+tests)" : "fabrication evidence found";
  const name = `Hosted:   Autonomi Verify ${engine["engine_version"] || "?"}`;
  // It looks at the diff and the tests only, so beside another verdict it never stands as a yes of its own.
  return e.verdict === "VERIFIED" ? `${name} -> ${found} (enrichment in evidence.json:hosted)` : `${name} partial check: ${found} (authoritative verdict: ${e.verdict}; see evidence.json:hosted)`;
}

// ---- --check-fresh ----
/** Does an earlier verdict still hold for what is here now? It checks nothing again, and anything it cannot read is not fresh. */
function checkFresh(out: string): number {
  const path = join(out, "evidence.json");
  const no = (m: string, line: string): number => {
    err(`${m} (fail-closed)`);
    process.stdout.write(`VERDICT: NOT FRESH (${line})\n`);
    return EXIT.ERROR;
  };
  if (!existsSync(path)) return no(`no evidence at ${path}; run 'loki verify' first`, "no evidence");
  const head = git(["rev-parse", "HEAD"]);
  if (!head) return no("not inside a git repository; cannot check freshness", "no git HEAD");
  let subject: Partial<Evidence["subject"]> | undefined, recorded = "", onMerge = false;
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as Partial<Evidence>;
    subject = kept.subject;
    onMerge = Array.isArray(kept.deterministic_gates) && kept.deterministic_gates.some((g) => g?.gate === "merge_result" && g.status === "pass");
    if (typeof kept.verdict === "string" && /^[A-Z_]{1,20}$/.test(kept.verdict)) recorded = kept.verdict;
  }
  catch {
    return no("evidence.json is unreadable", "unparseable evidence");
  }
  const graded = subject?.head_sha;
  if (!subject || typeof graded !== "string" || !graded || typeof subject.base_branch !== "string" ||
      !subject.base_branch || typeof subject.base_sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(subject.base_sha))
    return no("Run loki verify again to record the base and head commits", "incomplete revision evidence");
  if (!subject.spec_binding || subject.spec_binding !== specBinding(".")) {
    process.stdout.write("VERDICT: STALE (the locked spec or its record changed or could not be confirmed)\n");
    return EXIT.BLOCKED;
  }
  if (subject.worktree_clean_at_grade !== true || tip(subject.base_branch) !== subject.base_sha) {
    process.stdout.write("VERDICT: STALE (the checks need the same base and a clean checkout at grading)\n");
    return EXIT.BLOCKED;
  }
  const [was, is] = [graded.slice(0, 12), head.slice(0, 12)];
  if (graded !== head) {
    log(`freshness: HEAD drifted ${was} -> ${is}`);
    process.stdout.write(`VERDICT: STALE (graded ${was}, now ${is}) -- re-run loki verify\n`);
    return EXIT.BLOCKED;
  }
  if (dirtyFiles()) {
    log("freshness: worktree dirty since grade");
    process.stdout.write(`VERDICT: STALE (worktree modified since ${was}) -- re-run loki verify\n`);
    return EXIT.BLOCKED;
  }
  if (recorded === "VERIFIED" && subject.merge_base_sha !== subject.base_sha && !onMerge) {
    process.stdout.write("VERDICT: STALE (the base had moved past this branch and the record holds no check of the merge) -- re-run loki verify\n");
    return EXIT.BLOCKED;
  }
  // fresh says the record still applies, never that the change passed
  process.stdout.write(`VERDICT: FRESH (same base, HEAD ${is} and clean worktree); the record reads ${recorded || "no verdict"}\n`);
  return EXIT.VERIFIED;
}

export async function verifyChange(args: readonly string[]): Promise<number> {
  const o = parse(args);
  if (typeof o === "number") return o;
  if (o.checkFresh) return checkFresh(o.out);
  const base = o.base || usualBase();
  if (git(["rev-parse", "--is-inside-work-tree"]) === null) err("not inside a git repository; cannot resolve a PR diff");
  const spec = specBinding(".");
  const clean = git(["rev-parse", "--verify", "HEAD"]) !== null && !dirtyFiles();
  const started = now();
  log(`loki verify starting; base=${base} out=${o.out}`);
  const d = diffAgainst(base);
  const scope = scopeOf(d);
  const f = new Findings();
  if (!d.resolved || d.names.length === 0) {
    const why = d.resolved ? "empty diff vs base (nothing to verify)" : d.unlisted ? "git could not list what changed" : "no resolvable change set vs base";
    log(`${why}; skipping gates (verdict -> CONCERNS)`);
    for (const g of ["build", "tests", "static_analysis", "secret_scan", "dependency_audit"]) f.gate(g, "skipped", "", why);
  }
  else {
    const c = { tree: ".", top: git(["rev-parse", "--show-cdup"])?.replace(/\/$/, "") || ".", mergeBase: d.mergeBase, names: d.names };
    await buildGate(c, f);
    await testsGate(c, f);
    await staticGate(c, f);
    mockDataGate(c, f);
    secretGate(c, f);
    await dependencyGate(c, f);
    await bootGate(".", o.out, f);
  }
  // A patch cannot use its own replacement (or deletion) of a tracked
  // requirements lock as independent evidence. Include renames out of the slot.
  const lockChange = d.resolved && git(["diff", "--no-renames", "--name-only", d.mergeBase, d.head, "--", ":(top,literal).loki/spec/spec.lock"]);
  if (lockChange === null || lockChange)
    f.gate("spec_drift", "inconclusive", "loki-spec", "Cannot confirm the original spec lock. Review a lock change separately from the implementation.");
  else specGate(".", f, spec);
  const sameCommit = () => clean && !dirtyFiles() && tip("HEAD") === d.head && tip(d.base) === d.baseTip && spec !== null && spec === specBinding(".");
  let stable = d.resolved && sameCommit();
  const stale = () => f.gate("checkout", "inconclusive", "git", "Keep the checkout clean and its base, HEAD and locked requirements fixed. Review git status and any spec lock before retrying.");
  if (d.resolved && !stable) stale();
  let gates = verdictOf(d, f, o.blockOn);
  if (gates.verdict === "VERIFIED" && d.baseTip !== d.mergeBase) {
    await mergeGate(d, f);
    gates = verdictOf(d, f, o.blockOn);
  }
  if (gates.verdict === "VERIFIED") log("every gate holds; running the tests on the code before the change");
  let search: ChangeSearch | undefined;
  const ran = f.rows.find((g) => g.gate === "tests" && g.status === "pass")?.runner;
  let proof = gates.verdict === "VERIFIED" ? await checksOf(d, (s) => { search = s; }, ran) : null;
  // Say so where passing tests cannot show the change: no reading of a failed assertion (Java, .NET), or no single test run from before the change.
  if (ran && proof && !proof.stands && (["maven", "gradle", "javac", "dotnet"].includes(ran) || (proof.candidates.length === 0 && ["mocha", "ava", "npm-test"].includes(ran))))
    proof = { ...proof, why: `the ${ran} tests passed, and Loki has no before-and-after proof for tests that were there before the change under ${ran}, so it cannot read VERIFIED` };
  const direct = search?.direct;
  if (search?.prior_unconfirmed?.length) {
    f.gate("existing_cases", "inconclusive", "existing tests", "A test was removed or its original assertions could not be confirmed on the change.");
    gates = verdictOf(d, f, o.blockOn);
  }
  if (direct) {
    for (const file of direct.failed)
      f.finding("High", "regression", "deterministic:node-test", file, `An unchanged test in ${file} passed on the base and failed on the change.`);
    for (const file of direct.existing)
      f.finding("Info", "existing_failure", "deterministic:node-test", file, `The same location in ${file} also failed on the base. That alone does not establish a new regression.`);
    if (direct.failed.length) f.gate("regression", "fail", "node-test", "An unchanged test regressed.");
    if (direct.unconfirmed.length || direct.remaining)
      f.gate("direct_tests", "inconclusive", "node-test", `The comparison is incomplete for ${direct.unconfirmed.length + direct.remaining} directly related test ${direct.unconfirmed.length + direct.remaining === 1 ? "file" : "files"}.`);
    if (direct.missing.length && !search?.prior_unconfirmed?.length)
      f.gate("existing_cases", "inconclusive", "existing tests", "A previously active comparison was not confirmed on the change.");
    gates = verdictOf(d, f, o.blockOn);
  }
  const reviewResult = await review(d, o);
  if (stable && !sameCommit()) {
    stable = false;
    stale();
    gates = verdictOf(d, f, o.blockOn);
  }
  let verdict = label(gates.verdict, proof?.candidates ?? [], "CONCERNS");
  let exit: number = verdict === "CONCERNS" && proof ? EXIT.CONCERNS : gates.exit;
  const human = o.json ? process.stderr : process.stdout; // with --json, stdout is the document and nothing else
  human.write("receipt: not checked by this verifier (a run's receipt is checked by: loki verify <run id>)\n");
  const completed = now();
  const subject: Evidence["subject"] = {
    repo: repoName(), pr_number: null, head_sha: d.head, worktree_clean_at_grade: stable, spec_binding: spec, base_branch: d.base, base_sha: d.baseTip, merge_base_sha: d.mergeBase,
    diff_stats: { files_changed: d.names.length, insertions: d.insertions, deletions: d.deletions },
  };
  let verification: Evidence["verification"];
  try {
    verification = verificationRecord(verdict, subject, f.rows, ".", process.env["LOKI_DIR"] || ".loki");
  }
  catch (e) {
    verification = { schema_version: "1.0", error: `verification record unavailable: ${(e as Error).message}`, label: `${verdict} (verification record unavailable)` };
  }
  if (verdict === "VERIFIED" && (!("checks" in verification) || verification.execution.status !== "fresh" || !verification.complete || !sameCommit())) {
    verdict = "CONCERNS";
    exit = EXIT.CONCERNS;
    subject.worktree_clean_at_grade = false;
    verification.label = "CONCERNS (could not confirm a complete, current record for this checkout)";
  }
  const evidence: Evidence = {
    schema_version: "1.0",
    verdict,
    exit_code: exit,
    subject,
    produced_by: { tool: "loki verify", tool_version: getVersion(), run_started_at: started, run_completed_at: completed, runner: "self-hosted", key_source: "none" },
    deterministic_gates: f.rows,
    llm_review: reviewResult,
    findings: f.found.map((x) => ({ id: `${x.source}::${x.message.slice(0, 80)}`, ...x, blocking: o.blockOn.includes(x.severity.toLowerCase()) })),
    suppressed: [],
    scope,
    proof,
    ...(search ? { proof_search: search } : {}),
    verification,
  };
  const path = join(o.out, "evidence.json");
  try {
    mkdirSync(o.out, { recursive: true });
    writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`);
    writeFileSync(join(o.out, "report.md"), reportOf(evidence, path));
  }
  catch (e) {
    err(`failed to emit evidence document: ${plainOf(e).what}. Nothing already saved was removed. Next: ${plainOf(e).next}.`);
    return EXIT.ERROR;
  }
  if (o.json) process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  const extra = o.hosted ? hosted(evidence, path, base) : null;
  const lines = [
    ...(o.explain ? explain(evidence) : []),
    ...("checks" in verification ? recordLines(verification, path) : []),
    ...f.rows.filter((r) => r.gate === "checkout").map((r) => r.summary ?? ""),
    `VERDICT: ${verification.label}`,
    ...(proof ? [`Shown by: ${proof.why}`, ...searchLines(evidence)] : []),
    ...(verdict === "VERIFIED" ? [] : openLines(evidence)),
    `Evidence: ${o.out}/evidence.json`,
    `Report:   ${o.out}/report.md`,
    ...(extra ? [extra] : []),
  ];
  human.write(`${lines.join("\n")}\n`);
  return exit;
}
