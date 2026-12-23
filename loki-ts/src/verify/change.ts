// `loki verify [<base>]`: the change in this folder, merge-base(base, HEAD)..HEAD, checked by programs and written down as one verdict with its evidence
// (.loki/verify/evidence.json and report.md). Exit: 0 VERIFIED, 1 CONCERNS, 2 BLOCKED, 3 it could not be completed, 64 usage. New file: it replaces
// the shell verifier; engine10/verify_cmd.ts checks the signed receipt of a run, which is another question.
import { plainOf } from "../runner/crash.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgeJsonOutcome } from "../runner/sdk_invoker.ts";
import { resolveLabelModel } from "../util/claude_model.ts";
import { label, type ProofBlock, proofBlock, type Verified } from "../util/label_gate.ts";
import { lokiDir, REPO_ROOT } from "../util/paths.ts";
import { getVersion } from "../version.ts";
import { bootGate } from "./boot_gate.ts";
import { onPath } from "./gate_run.ts";
import { buildGate, dependencyGate, Findings, mockDataGate, secretGate, specGate, staticGate, testsGate, type Finding } from "./gates.ts";
import { CHANGE_HELP } from "./help.ts";
import { recordLines, verificationRecord, type VerificationRecord } from "./record.ts";

const EXIT = { VERIFIED: 0, CONCERNS: 1, BLOCKED: 2, ERROR: 3, USAGE: 64 } as const;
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
      if (!v) return usage(`${a} needs a value`);
      if (a === "--base") o.base = v;
      else if (a === "--out") o.out = v;
      else o.blockOn = v.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
    }
    else if (a === "--no-llm") o.noLlm = true;
    else if (a === "--json") o.json = true;
    else if (a === "--explain") o.explain = true;
    else if (a === "--check-fresh") o.checkFresh = true;
    else if (a === "--hosted") o.hosted = true;
    else if (a === "--allow-unsigned") continue; // about a run's receipt; a change has none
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
  head: string;
  mergeBase: string;
  names: string[];
  insertions: number;
  deletions: number;
}

const exists = (ref: string): boolean => git(["rev-parse", "--verify", "--quiet", ref]) !== null;

/** What a pull request would show: every commit since the branch left its base, whichever of origin/<base> and <base> is here. */
function diffAgainst(base: string): Diff {
  const d: Diff = { resolved: false, inGit: false, base, head: "", mergeBase: "", names: [], insertions: 0, deletions: 0 };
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
  d.mergeBase = git(["merge-base", at, "HEAD"]) ?? "";
  if (!d.mergeBase) {
    log(`no merge-base between ${at} and HEAD; diff base unresolved (inconclusive)`);
    return d;
  }
  const diff = ["-c", "diff.relative=false", "diff"];
  d.names = (git([...diff, "--name-only", "-z", d.mergeBase, "HEAD"]) ?? "").split("\0").filter(Boolean); // -z: no name is put in quotes, so every file is found
  for (const l of (git([...diff, "--numstat", d.mergeBase, "HEAD"]) ?? "").split("\n")) {
    const [ins, del] = l.split("\t").map(Number);
    d.insertions += ins || 0;
    d.deletions += del || 0;
  }
  d.resolved = true;
  log(`diff base: ${at}..HEAD (merge-base ${d.mergeBase}) -> ${d.names.length} files, +${d.insertions}/-${d.deletions}`);
  return d;
}

const usualBase = (): string => ["main", "master"].find((b) => exists(`origin/${b}`) || exists(b)) ?? "main";

/** Loki's own .loki folder does not count: this command writes there. A git that does not answer is not a clean tree. */
const dirtyFiles = (): boolean => (git(["status", "--porcelain"]) ?? "?? unknown").split("\n").some((l) => l !== "" && !/(^|\s)"?\.loki\//.test(l));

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
  if (d.resolved && d.names.length === 0) return { verdict: "CONCERNS", exit: EXIT.ERROR };
  if (!d.resolved || f.rows.some((g) => g.status === "inconclusive")) return { verdict: "CONCERNS", exit: EXIT.CONCERNS };
  return { verdict: "VERIFIED", exit: EXIT.VERIFIED };
}

/** The tests of the change and the ones around it, each run on the change and on the code before it. Nothing could be run reads as no check. */
async function checksOf(d: Diff): Promise<ProofBlock> {
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top) return proofBlock([]);
  const { changeChecks, maskProof } = await import("../engine10/stages/seal.ts");
  try {
    return maskProof(proofBlock(await changeChecks(top, d.mergeBase, d.head, join(top, ".loki"))));
  }
  catch (e) {
    log(`the tests could not be run on ${d.mergeBase.slice(0, 12)}: ${(e as Error).message}`);
    return proofBlock([]);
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
  subject: { repo: string; pr_number: null; head_sha: string; worktree_clean_at_grade: boolean; base_branch: string; merge_base_sha: string; diff_stats: { files_changed: number; insertions: number; deletions: number } };
  produced_by: { tool: string; tool_version: string; run_started_at: string; run_completed_at: string; runner: string; key_source: string };
  deterministic_gates: Findings["rows"];
  llm_review: Review;
  findings: (Finding & { id: string; blocking: boolean })[];
  /** The last rule's record: which test fails on the merge base and passes on the change, or why none shows it. Null when the gates already decided. */
  proof: ProofBlock | null;
  verification: VerificationRecord | { schema_version: "1.0"; error: string; label: string };
  [more: string]: unknown;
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
    ...(e.proof ? [`Shown by: ${e.proof.why}`, ""] : []),
    `Tool: loki verify ${e.produced_by.tool_version}  |  LLM review: ${r.status === "reviewed" ? `${r.finding_count} finding(s)` : r.status}`, "",
    "## Subject", "",
    `- Repo: ${s.repo}`,
    `- Base: ${s.base_branch || "(unresolved)"}`,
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
    `Graded tree: HEAD ${s.head_sha.slice(0, 12)}, worktree ${s.worktree_clean_at_grade ? "clean" : "had uncommitted changes"}. Re-check later with: loki verify --check-fresh`,
    "",
    row("GATE", "STATUS", "RUNNER", "REPRO", "EVIDENCE"),
    row("----", "------", "------", "-----", "--------"),
    ...e.deterministic_gates.map((g) => row(g.gate, g.status, g.runner ?? g.scanner ?? "-", String(g.reproducible), short(g.summary ?? ""))),
    "",
    "Verdict is computed ONLY from these gate rows above -- pass = independent",
    "evidence (a real runner/scanner exit), never a self-assessment.",
    "",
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
  let graded: unknown;
  try {
    graded = (JSON.parse(readFileSync(path, "utf8")) as { subject?: { head_sha?: unknown } }).subject?.head_sha;
  }
  catch {
    return no(`evidence.json unparseable at ${path}`, "unparseable evidence");
  }
  if (typeof graded !== "string" || !graded) return no("evidence.json has no subject.head_sha", "evidence records no graded head_sha");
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
  process.stdout.write(`VERDICT: FRESH (evidence matches HEAD ${is}, clean worktree)\n`);
  return EXIT.VERIFIED;
}

export async function verifyChange(args: readonly string[]): Promise<number> {
  const o = parse(args);
  if (typeof o === "number") return o;
  if (o.checkFresh) return checkFresh(o.out);
  const base = o.base || usualBase();
  if (git(["rev-parse", "--is-inside-work-tree"]) === null) err("not inside a git repository; cannot resolve a PR diff");
  const clean = git(["rev-parse", "--verify", "HEAD"]) !== null && !dirtyFiles();
  const started = now();
  log(`loki verify starting; base=${base} out=${o.out}`);
  const d = diffAgainst(base);
  const scope = scopeOf(d);
  const f = new Findings();
  if (!d.resolved || d.names.length === 0) {
    const why = d.resolved ? "empty diff vs base (nothing to verify)" : "no resolvable change set vs base";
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
  specGate(".", f);
  const gates = verdictOf(d, f, o.blockOn);
  if (gates.verdict === "VERIFIED") log("every gate holds; running the tests on the code before the change");
  const proof = gates.verdict === "VERIFIED" ? await checksOf(d) : null;
  const verdict = label(gates.verdict, proof?.candidates ?? [], "CONCERNS"), exit = verdict === "CONCERNS" && proof ? EXIT.CONCERNS : gates.exit;
  const human = o.json ? process.stderr : process.stdout; // with --json, stdout is the document and nothing else
  human.write("receipt: not checked by this verifier (a run's receipt is checked by: loki verify <run id>)\n");
  const completed = now();
  const subject: Evidence["subject"] = {
    repo: repoName(), pr_number: null, head_sha: d.head, worktree_clean_at_grade: clean, base_branch: d.base, merge_base_sha: d.mergeBase,
    diff_stats: { files_changed: d.names.length, insertions: d.insertions, deletions: d.deletions },
  };
  let verification: Evidence["verification"];
  try {
    verification = verificationRecord(verdict, subject, f.rows, ".", process.env["LOKI_DIR"] || ".loki");
  }
  catch (e) {
    verification = { schema_version: "1.0", error: `verification record unavailable: ${(e as Error).message}`, label: `${verdict} (verification record unavailable)` };
  }
  const evidence: Evidence = {
    schema_version: "1.0",
    verdict,
    exit_code: exit,
    subject,
    produced_by: { tool: "loki verify", tool_version: getVersion(), run_started_at: started, run_completed_at: completed, runner: "self-hosted", key_source: "none" },
    deterministic_gates: f.rows,
    llm_review: await review(d, o),
    findings: f.found.map((x) => ({ id: `${x.source}::${x.message.slice(0, 80)}`, ...x, blocking: o.blockOn.includes(x.severity.toLowerCase()) })),
    suppressed: [],
    scope,
    proof,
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
    `VERDICT: ${verification.label}`,
    ...(proof ? [`Shown by: ${proof.why}`] : []),
    `Evidence: ${o.out}/evidence.json`,
    `Report:   ${o.out}/report.md`,
    ...(extra ? [extra] : []),
  ];
  human.write(`${lines.join("\n")}\n`);
  return exit;
}
