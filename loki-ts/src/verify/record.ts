// What the evidence of `loki verify` proves, kept as separate facts (docs/PROOF-PASSPORT.md, "Verification record"): which commit and tree the
// checks ran on, each check's own state, which requirements are covered, and which existing tests the change touched. The one-line label is made from
// them and never reads as a bare pass when a check did not run. New file: it replaces the evidence half of a Python script (docs/dev/diet-capability-lists.md).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { machine, release, type as osType } from "node:os";
import { join } from "node:path";
import { treeDigest } from "./tree_digest.ts";

export type CheckStatus = "passed" | "failed" | "skipped" | "not_run" | "stale";
export interface RecordCheck {
  id: string;
  status: CheckStatus;
  detail: string;
}
export interface GateRow {
  gate: string;
  status: string;
  reproducible: boolean;
  runner?: string;
  scanner?: string;
  summary?: string;
}
export interface Subject {
  head_sha: string;
  worktree_clean_at_grade: boolean;
  merge_base_sha: string;
}
interface Requirements {
  status: "recorded" | "not_recorded" | "unreadable" | "other_revision";
  total: number | null;
  covered: number | null;
  uncovered: number | null;
  uncovered_ids: string[];
  covered_but_check_not_passed: string[];
  detail: string;
}
interface ModifiedTests {
  status: "measured" | "unknown";
  files: { path: string; change: string }[];
  detail: string;
}
interface Execution {
  status: "fresh" | "stale" | "unknown";
  reason: string;
  recorded: { head_sha: string; dirty: boolean; tree_sha256: string };
  current: { head_sha: string; dirty: boolean | null; tree_sha256?: string | null };
  environment: Record<string, string>;
}
export interface VerificationRecord {
  schema_version: "1.0";
  kind: "evidence";
  label: string;
  integrity: { status: string; hash_ok: null; signature: string; detail: string };
  execution: Execution;
  requirements: Requirements;
  checks: RecordCheck[];
  counts: Record<CheckStatus | "total" | "ran", number>;
  modified_tests: ModifiedTests;
  complete: boolean;
  record_path: string;
}

const STATUSES: readonly CheckStatus[] = ["passed", "failed", "skipped", "not_run", "stale"];
/** A word nobody knows, an empty one and "inconclusive" all read not_run: a check with no conclusion has not passed. */
const statusOf = (gate: string): CheckStatus => (gate === "pass" ? "passed" : gate === "fail" ? "failed" : gate === "skipped" ? "skipped" : "not_run");

// ---- git, with only the settings it needs from the environment ----
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}
function command(cmd: string, args: readonly string[], timeout: number, input?: string): string | null {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 256 * 1024 * 1024, env: gitEnv(), ...(input !== undefined ? { input } : {}), stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout : null;
}
const git = (repo: string, args: readonly string[], input?: string): string | null => command("git", ["-C", repo, "-c", "core.quotePath=false", ...args], 60_000, input);

/** Flags on an index entry that hide an edit from `git status`: skip-worktree and assume-unchanged. */
function hiddenEdit(repo: string): { path: string; skip: boolean } | null | "unknown" {
  const flagged = git(repo, ["ls-files", "-v", "-z"]);
  if (flagged === null) return "unknown";
  const candidates = flagged.split("\0").map((e) => ({ tag: e.slice(0, 1), path: e.slice(2) }))
    .filter((e) => e.path && !e.path.startsWith(".loki/") && /[Sa-z]/.test(e.tag))
    .map((e) => ({ path: e.path, skip: e.tag.toUpperCase() === "S" }));
  if (candidates.length === 0) return null;
  const staged = git(repo, ["ls-files", "-s", "-z"]);
  if (staged === null) return "unknown";
  const index = new Map<string, { mode: string; oid: string }>();
  for (const e of staged.split("\0")) {
    const tab = e.indexOf("\t");
    const [mode, oid, stage] = e.slice(0, Math.max(tab, 0)).split(/\s+/);
    if (stage === "0") index.set(e.slice(tab + 1), { mode: mode!, oid: oid! });
  }
  const sparse = git(repo, ["config", "--bool", "core.sparseCheckout"])?.trim() === "true";
  const absent: string[] = [];
  const toHash: { path: string; skip: boolean }[] = [];
  for (const c of candidates) {
    let link = false;
    try {
      link = lstatSync(join(repo, c.path)).isSymbolicLink();
    }
    catch {
      if (!c.skip || !sparse) return c;
      absent.push(c.path); // git's own patterns say below whether a sparse checkout left it out or somebody deleted it
      continue;
    }
    if (index.get(c.path)?.mode === "160000") continue;
    if (!link) toHash.push(c);
    else {
      const target = Buffer.from(readlinkSync(join(repo, c.path)));
      if (createHash("sha1").update(`blob ${target.length}\0`).update(target).digest("hex") !== index.get(c.path)?.oid) return c;
    }
  }
  if (absent.length > 0) {
    const kept = git(repo, ["sparse-checkout", "check-rules", "-z"], absent.map((p) => `${p}\0`).join(""));
    const included = kept === null ? new Set(absent) : new Set(kept.split("\0"));
    const gone = absent.find((p) => included.has(p));
    if (gone !== undefined) return { path: gone, skip: true };
  }
  const differs = (list: typeof toHash, raw: boolean): typeof toHash | null => {
    const out: typeof toHash = [];
    for (let i = 0; i < list.length; i += 200) {
      const part = list.slice(i, i + 200);
      const hashes = git(repo, ["hash-object", ...(raw ? ["--no-filters"] : []), "--", ...part.map((c) => c.path)])?.split("\n");
      if (!hashes) return null;
      part.forEach((c, n) => {
        if (hashes[n] !== index.get(c.path)?.oid) out.push(c);
      });
    }
    return out;
  };
  // A line-ending filter can give a hash the index never held, so a file counts as edited only when its raw bytes differ too.
  const filtered = differs(toHash, false);
  const bad = filtered === null ? null : differs(filtered, true);
  return bad === null ? "unknown" : bad[0] ?? null;
}

/** Null when git cannot answer. Loki's own .loki folder does not count. */
export function treeDirty(repo: string): boolean | null {
  const status = git(repo, ["status", "--porcelain", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"]);
  if (status === null) return null;
  if (status.split("\n").some((l) => l && !/^"?\.loki(\/|"?$)/.test(l.slice(3)))) return true;
  const hidden = hiddenEdit(repo);
  if (hidden === "unknown") return null;
  if (hidden === null) return false;
  const [kind, fix] = hidden.skip ? ["skip-worktree", "--no-skip-worktree"] : ["assume-unchanged", "--no-assume-unchanged"];
  process.stderr.write(`dirty: ${hidden.path} is flagged ${kind} and differs from the index, which hides edits from the proof. Run: git update-index ${fix} -- ${hidden.path}\n`);
  return true;
}

/** Only what this process can read right now. */
function environment(): Record<string, string> {
  const env: Record<string, string> = { os: `${osType()} ${release()}`, machine: machine() };
  for (const tool of ["python3", "node", "bun", "git"]) {
    const line = command(tool, ["--version"], 3_000)?.trim().split("\n")[0]?.slice(0, 60);
    if (line) env[tool === "python3" ? "python" : tool] = line.replace(/^Python /, "");
  }
  return env;
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.\w+$|(^|\/)test_[^/]*\.py$|_test\.(py|go|rs)$|(^|\/)conftest\.py$/;
const CHANGE: Record<string, string> = { M: "modified", D: "deleted", R: "renamed", T: "type-changed" };

/** Tests that were there before the change and that it modified, deleted or renamed. An added test weakens nothing, so it is not listed. */
function modifiedTests(repo: string, base: string, head: string): ModifiedTests {
  if (!base) return { status: "unknown", files: [], detail: "no base revision recorded" };
  const out = git(repo, ["diff", "--name-status", "-M", "-z", base, ...(head ? [head] : []), "--"]);
  if (out === null) return { status: "unknown", files: [], detail: "git diff could not be computed" };
  const parts = out.split("\0");
  const files: ModifiedTests["files"] = [];
  for (let i = 0; parts[i];) {
    const kind = parts[i]!.slice(0, 1);
    const old = parts[i + 1] ?? "";
    i += kind === "R" || kind === "C" ? 3 : 2;
    if (CHANGE[kind] && TEST_FILE.test(old)) files.push({ path: old, change: CHANGE[kind] });
  }
  return { status: "measured", files, detail: "" };
}

function requirementsOf(lokiDir: string, checks: readonly RecordCheck[], head: string): Requirements {
  const none = { total: null, covered: null, uncovered: null, uncovered_ids: [], covered_but_check_not_passed: [] };
  let text: string;
  try {
    text = readFileSync(join(lokiDir, "state", "requirements-map.json"), "utf8");
  }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { status: "unreadable", ...none, detail: `requirements map unreadable: ${(e as Error).message}` };
    return { status: "not_recorded", ...none, detail: "no requirements map recorded; coverage is unknown, not zero" };
  }
  let rows: { id?: unknown; status?: unknown; checks?: unknown }[];
  try {
    const map = JSON.parse(text) as { requirements?: unknown; revision?: unknown };
    if (map.revision !== head) return { status: "other_revision", ...none, detail: "the requirements map was recorded for another revision; coverage is unknown" };
    const v = map.requirements;
    if (!Array.isArray(v)) throw new Error("requirements is not a list");
    rows = v.map((r) => (r && typeof r === "object" ? r : {}));
  }
  catch (e) {
    return { status: "unreadable", ...none, detail: `requirements map unreadable: ${(e as Error).message}` };
  }
  const status = new Map(checks.map((c) => [c.id, c.status]));
  const uncovered: string[] = [];
  const weak: string[] = [];
  for (const r of rows) {
    const id = String(r.id ?? "?");
    if (String(r.status ?? "").toLowerCase() !== "covered") uncovered.push(id);
    else if ((Array.isArray(r.checks) ? r.checks : []).some((c) => status.has(String(c)) && status.get(String(c)) !== "passed")) weak.push(id);
  }
  return { status: "recorded", total: rows.length, covered: rows.length - uncovered.length, uncovered: uncovered.length, uncovered_ids: uncovered, covered_but_check_not_passed: weak, detail: "" };
}

const short = (sha: string): string => sha.slice(0, 7) || "none";

/** The commit and tree the checks ran on, against the ones that are here now. Unknown is never read as fresh. */
function executionOf(recorded: Execution["recorded"], repo: string): Execution {
  const head = git(repo, ["rev-parse", "HEAD"])?.trim() ?? "";
  const dirty = head ? treeDirty(repo) : null;
  const out: Execution = { status: "unknown", reason: "", recorded, current: { head_sha: head, dirty }, environment: environment() };
  if (!recorded.head_sha) out.reason = "record stores no git revision, so freshness cannot be judged";
  else if (!head) out.reason = "current directory is not a git work tree, so freshness cannot be judged";
  else if (recorded.head_sha !== head) {
    out.status = "stale";
    out.reason = `HEAD moved: recorded ${short(recorded.head_sha)}, now ${short(head)}`;
  }
  else if (recorded.dirty) {
    out.status = "stale";
    out.reason = "the base, HEAD and checkout were not confirmed clean and stable throughout verification";
  }
  else if (recorded.tree_sha256) {
    const now = treeDigest(repo) || null;
    out.current.tree_sha256 = now;
    if (!now) out.reason = "tree digest could not be recomputed";
    else if (now === recorded.tree_sha256) out.status = "fresh";
    else {
      out.status = "stale";
      out.reason = "working tree differs from the tree the checks ran against";
    }
  }
  else if (dirty === false) out.status = "fresh";
  else if (dirty === true) {
    out.status = "stale";
    out.reason = "working tree modified since the checks ran";
  }
  else out.reason = "could not confirm the working tree";
  return out;
}

const named = (checks: readonly RecordCheck[], ...statuses: CheckStatus[]): string[] => checks.filter((c) => statuses.includes(c.status)).map((c) => c.id);

function labelOf(verdict: string, r: Omit<VerificationRecord, "label">): string {
  const failed = named(r.checks, "failed");
  if (failed.length > 0) return `NOT VERIFIED (failed: ${failed.join(", ")})`;
  if (!r.complete) return "INCOMPLETE (record has no usable check results)";
  if (verdict !== "VERIFIED") return verdict || "NOT VERIFIED";
  if (r.execution.status === "stale") return `STALE (${r.execution.reason}; re-run the checks)`;
  const parts = ["integrity not recorded"];
  const notRun = named(r.checks, "not_run", "skipped", "stale");
  if (notRun.length > 0) parts.push(`${r.counts.ran} of ${r.counts.total} checks ran; not run: ${notRun.join(", ")}`);
  if (r.requirements.uncovered) parts.push(`${r.requirements.uncovered} requirement(s) uncovered`);
  if (r.requirements.status === "other_revision") parts.push("requirement coverage unknown (map of another revision)");
  if (r.requirements.covered_but_check_not_passed.length > 0) parts.push(`covered by a check that did not pass: ${r.requirements.covered_but_check_not_passed.join(", ")}`);
  if (r.modified_tests.files.length > 0) parts.push(`${r.modified_tests.files.length} existing test file(s) modified`);
  if (r.execution.status === "unknown") parts.push("revision freshness unknown");
  return `VERIFIED (scoped: ${parts.join("; ")})`;
}

/** The record of checks that ran just now in `repo`. */
export function verificationRecord(verdict: string, subject: Subject, gates: readonly GateRow[], repo: string, lokiDir: string): VerificationRecord {
  const checks = gates.map((g): RecordCheck => ({ id: g.gate, status: statusOf(g.status), detail: g.summary ?? "" }));
  const requirements = requirementsOf(lokiDir, checks, subject.head_sha);
  const recorded = { head_sha: subject.head_sha, dirty: !subject.worktree_clean_at_grade, tree_sha256: treeDigest(repo) };
  const execution = executionOf(recorded, repo);
  if (execution.status === "stale") for (const c of checks) if (c.status === "passed") c.status = "stale";
  const counts = Object.fromEntries(STATUSES.map((s) => [s, checks.filter((c) => c.status === s).length])) as VerificationRecord["counts"];
  counts.total = checks.length;
  counts.ran = counts.passed + counts.failed;
  const rest: Omit<VerificationRecord, "label"> = {
    schema_version: "1.0",
    kind: "evidence",
    integrity: { status: "not_recorded", hash_ok: null, signature: "none", detail: "evidence.json carries no hash or signature" },
    execution,
    requirements,
    checks,
    counts,
    modified_tests: modifiedTests(repo, subject.merge_base_sha, subject.head_sha),
    complete: checks.length > 0 && verdict !== "",
    record_path: "",
  };
  const { schema_version, kind, ...facts } = rest;
  return { schema_version, kind, label: labelOf(verdict, rest), ...facts };
}

const list = (items: readonly string[], limit: number): string => items.slice(0, limit).join(", ") + (items.length > limit ? ` (+${items.length - limit} more)` : "");

/** The lines a person reads under the verdict; the label is printed by itself. */
export function recordLines(r: VerificationRecord, path: string): string[] {
  const ex = r.execution;
  const at = `revision: ${short(ex.recorded.head_sha)} (${ex.recorded.dirty ? "dirty" : "clean"})`;
  const env = Object.entries(ex.environment).map(([k, v]) => `${k} ${v}`).join(", ");
  const c = r.counts;
  const out = [
    ex.status === "fresh" ? `${at}, fresh: HEAD and tree match` : ex.status === "stale" ? `${at}, STALE: ${ex.reason}` : `${at}, freshness unknown: ${ex.reason}`,
    `environment: ${env || "not recorded"}`,
    `integrity: ${r.integrity.status} (${r.integrity.signature})`,
    `checks: ${c.passed} passed, ${c.failed} failed, ${c.skipped} skipped, ${c.not_run} not run, ${c.stale} stale (of ${c.total})`,
  ];
  const open = named(r.checks, "failed", "not_run", "skipped", "stale");
  if (open.length > 0) out.push(`  not passed: ${list(open, 6)}`);
  const q = r.requirements;
  if (q.status === "recorded") out.push(`requirements: ${q.covered} covered, ${q.uncovered} uncovered${q.uncovered ? ` (uncovered: ${list(q.uncovered_ids, 4)})` : ""}`);
  else out.push(`requirements: ${q.status.replace("_", " ")}`);
  const m = r.modified_tests;
  if (m.status === "unknown") out.push(`modified tests: unknown (${m.detail})`);
  else out.push(m.files.length > 0 ? `modified tests: ${m.files.length} existing test file(s): ${list(m.files.map((f) => `${f.change} ${f.path}`), 4)}` : "modified tests: none");
  out.push("A signature proves integrity only, not execution validity or requirement coverage.");
  out.push(`full record: ${path}`);
  return out;
}
