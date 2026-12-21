// loki-ts/src/commands/trust.ts -- `loki trust` subcommand.
//
// Shows whether the agent is EARNING autonomy on THIS repo over time, read
// from the signed receipts Loki 10 seals at .loki/runs/<run id>/receipt.json:
// run labels over time (all and recent), the VERIFIED rate and check pass rate
// trend, checks passed, and recorded cost. Read-only; no new instrumentation.
//
// Usage:
//   loki trust            -- pretty-print the trajectory
//   loki trust --json     -- machine-readable JSON
//   loki trust --check    -- earned-merge decision per stdin path (merge gate)
//   loki trust --help     -- usage
//
// Exit codes: 0 on success (including insufficient/empty history), 1 only on a
// flag parse error.
import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import {
  computeTrajectory,
  formatTrajectoryHuman,
  formatTrajectoryJson,
  writeTrajectoryCache,
} from "../metrics/trust.ts";
import type { AutonomyLevel } from "../metrics/trust.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { renderProofBadge } from "./proof.ts";
import { dirname, join } from "node:path";
import { safeGit } from "../util/safe_git.ts";
import { lokiDir as defaultLokiDir } from "../util/paths.ts";
import { readOutcomes, recordDir, repoId } from "../util/repo_record.ts";
import { byLabelVersion, labelVersionOf } from "../engine10/types.ts";

// Read-only: the current autonomy level from .loki/policies.json (JSON only).
// Missing, unparseable or unknown level is null (no level set), never a guess.
function currentAutonomy(lokiDir: string): AutonomyLevel | null {
  const f = join(lokiDir, "policies.json");
  if (!existsSync(f)) return null;
  try {
    const v = (JSON.parse(readFileSync(f, "utf8")) as { autonomy?: unknown }).autonomy;
    return v === "propose" || v === "execute" || v === "operate" ? v : null;
  } catch {
    return null;
  }
}

// README badge for the newest sealed receipt (.loki/runs/<id>/receipt.json
// verdict; same renderer as `loki proof badge`, so green is VERIFIED only).
// Run ids start with their UTC start time, so the reverse sort is newest first.
// Null when no receipt carries a verdict the renderer recognizes.
function lastSealedBadge(lokiDir: string): string | null {
  const dir = join(lokiDir, "runs");
  let ids: string[] = [];
  try {
    ids = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const id of ids) {
    try {
      const v = (JSON.parse(readFileSync(join(dir, id, "receipt.json"), "utf8")) as { verdict?: unknown }).verdict;
      const md = renderProofBadge(typeof v === "string" ? v : null);
      if (md) return md;
    } catch {
      continue;
    }
  }
  return null;
}

export interface PathSeal {
  path: string;
  /** Receipts naming this path whose sealed headline is exactly VERIFIED and whose run's pull request is recorded as merged. */
  verified: number;
  /** VERIFIED receipts that do not count: the run's pull request is open, closed unmerged, has no recorded outcome yet, or the run opened none. */
  unmerged: number;
  /** Receipts naming this path with any other headline (or none). */
  other: number;
  /** Revert commits in git history that touched this path; null when history is unreadable. */
  reverts: number | null;
}

// Paths touched by revert commits (subject `Revert "..."` or a "This reverts
// commit" body line, which also covers a reverted merge). Null when the
// directory is not a readable, full-history git repo. Argument arrays only, via safeGit.
function revertCounts(repoDir: string): Map<string, number> | null {
  let log: string;
  try {
    // A shallow clone truncates history, so a count would silently undercount; anything but an explicit "false" is unknown.
    if (safeGit(repoDir, ["rev-parse", "--is-shallow-repository"]).trim() !== "false") return null;
    log = safeGit(repoDir, ["log", "--format=%H%x1f%B%x1e"]);
  } catch {
    return null;
  }
  const counts = new Map<string, number>();
  for (const rec of log.split("\x1e")) {
    const [sha, body] = rec.trim().split("\x1f");
    if (!sha || body === undefined) continue;
    if (!/^Revert "/.test(body) && !/^This reverts commit [0-9a-f]{7,40}/m.test(body)) continue;
    let names: string;
    try {
      names = safeGit(repoDir, ["show", "-z", "--name-only", "--no-renames", "--format=", "-m", "--first-parent", sha]);
    } catch {
      return null; // an unreadable revert commit makes every count unknown, never a silent undercount
    }
    // -z: NUL-separated, unquoted paths (a quoted octal-escaped name would never match a receipt path)
    for (const p of new Set(names.split("\0").filter((l) => l.length > 0))) {
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
  }
  return counts;
}

// Per-path Seal record, from the receipts Loki 10 seals at .loki/runs/<run id>/receipt.json. A receipt does not list the
// paths it changed; they are derived with git from its own base_sha and head_sha (`git diff --name-only`), so nothing new
// is written. A receipt whose commits git cannot resolve here (another clone, a garbage-collected branch) adds nothing:
// unknown history never counts toward an earned merge. The verdict is the receipt's verdict field; reverts come from git
// history. A VERIFIED receipt counts only when the run's pull request is recorded as merged in the repository record's outcomes.jsonl
// (util/repo_record.ts, written by `loki runs --outcomes` and at run start); an unrecorded outcome is unknown and does not count.
// Read-only; paths no receipt touched are not listed.
const SHA = /^[0-9a-f]{40}$/;
function mergedRunIds(repoDir: string, env: NodeJS.ProcessEnv): Set<string> {
  const merged = new Set<string>();
  try {
    for (const [runId, o] of readOutcomes(recordDir(repoId(repoDir), env))) if (o.state === "merged") merged.add(runId);
  } catch { /* no readable record: no run is known to have merged */ }
  return merged;
}
export function computePathSeals(lokiDir: string, repoDir: string = dirname(lokiDir), env: NodeJS.ProcessEnv = process.env): PathSeal[] {
  const byPath = new Map<string, PathSeal>();
  const merged = mergedRunIds(repoDir, env);
  const reverts = revertCounts(repoDir);
  const dir = join(lokiDir, "runs");
  let ids: string[] = [];
  try {
    ids = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
  const read = ids.flatMap((id) => {
    try {
      return [{ id, d: JSON.parse(readFileSync(join(dir, id, "receipt.json"), "utf8")) as { verdict?: unknown; base_sha?: unknown; head_sha?: unknown } }];
    } catch {
      return [];
    }
  });
  // A label counts only beside labels of the same definition (#939): the newest one there is.
  for (const { id, d } of byLabelVersion(read, (r) => labelVersionOf(r.d))[0]?.rows ?? []) {
    const base = typeof d.base_sha === "string" ? d.base_sha.trim() : "", head = typeof d.head_sha === "string" ? d.head_sha.trim() : "";
    if (!SHA.test(base) || !SHA.test(head) || base === head) continue;
    let names: string;
    try {
      names = safeGit(repoDir, ["diff", "-z", "--name-only", "--no-renames", base, head, "--"]);
    } catch {
      continue;
    }
    const ok = typeof d.verdict === "string" && d.verdict.trim().toUpperCase() === "VERIFIED";
    const counts = ok && merged.has(id);
    for (const p of new Set(names.split("\0").filter((l) => l.length > 0 && !l.startsWith(".loki/")))) {
      const e = byPath.get(p) ?? { path: p, verified: 0, unmerged: 0, other: 0, reverts: reverts === null ? null : (reverts.get(p) ?? 0) };
      if (counts) e.verified++;
      else if (ok) e.unmerged++;
      else e.other++;
      byPath.set(p, e);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// ---- Earned-merge policy: the ONE place the threshold, protected-path and
// revert rules live. The merge gate (autonomy/loki _pr_earned_merge_check) asks
// `loki trust --check` and the per-path display below calls the same function.
export interface EarnedPolicy {
  minVerified: number;
  protectedGlobs: string[];
}

export type EarnedCode = "eligible" | "protected" | "no-record" | "reverts-unknown" | "reverted" | "below-threshold";

export interface EarnedDecision {
  path: string;
  eligible: boolean;
  code: EarnedCode;
  /** The refusal reason (gate wording, starts with the path); null when eligible. */
  reason: string | null;
  /** More VERIFIED receipts needed to reach the minimum (0 when met). */
  needed: number;
}

const BUILTIN_PROTECTED = [".github/*", ".loki/*", ".env", ".env.*", "*/.env", "*/.env.*", ".envrc", "*/.envrc", "codeowners", "docs/codeowners"];

// Default 20, floor 1; a value that is not all digits falls back to the default.
export function earnedPolicyFromEnv(env: Record<string, string | undefined> = process.env): EarnedPolicy {
  const raw = env.LOKI_EARNED_MERGE_MIN_VERIFIED;
  const n = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : 20;
  const globs = (env.LOKI_EARNED_MERGE_PROTECTED ?? "").toLowerCase().split(/\s+/).filter((g) => g !== "");
  return { minVerified: Math.max(1, n), protectedGlobs: globs };
}

const escRe = (c: string): string => c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
const POSIX_CLASS: Record<string, string> = {
  alnum: "a-zA-Z0-9", alpha: "a-zA-Z", digit: "0-9", lower: "a-z", upper: "A-Z", space: " \\t\\n\\r\\f\\v",
  blank: " \\t", punct: "!-\\/:-@\\[-`{-~", xdigit: "0-9a-fA-F", word: "a-zA-Z0-9_", cntrl: "\\x00-\\x1f\\x7f", print: "\\x20-\\x7e", graph: "\\x21-\\x7e",
};

// Bracket expression starting at glob[i] === "[": returns the regex and the
// index of the closing "]", or null when unterminated (then "[" is literal, as in bash).
function bracket(glob: string, i: number): { re: string; end: number } | null {
  let j = i + 1;
  let neg = false;
  if (glob[j] === "!" || glob[j] === "^") {
    neg = true;
    j++;
  }
  let body = "";
  let first = true;
  for (; j < glob.length; j++) {
    const c = glob[j] as string;
    if (c === "]" && !first) return { re: `[${neg ? "^" : ""}${body}]`, end: j };
    first = false;
    if (c === "[" && glob[j + 1] === ":") {
      const close = glob.indexOf(":]", j + 2);
      const cls = close === -1 ? undefined : POSIX_CLASS[glob.slice(j + 2, close)];
      if (cls !== undefined) {
        body += cls;
        j = close + 1;
        continue;
      }
    }
    // Collating symbols [.x.] and equivalence classes [=x=] depend on the locale.
    // Not emulated: the glob is treated as matching every path (fail closed).
    if (c === "[" && (glob[j + 1] === "." || glob[j + 1] === "=")) throw new Error("unsupported bracket element");
    if (c === "\\" && j + 1 < glob.length) {
      body += escRe(glob[++j] as string);
      continue;
    }
    body += c === "-" ? "-" : escRe(c);
  }
  return null;
}

// Shell-style glob, the dialect of a bash `case` pattern: * spans any
// characters including "/", ? is one character, [..] / [!..] / [^..] are
// bracket classes, a backslash makes the next character literal.
function globMatch(glob: string, text: string): boolean {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "\\" && i + 1 < glob.length) re += escRe(glob[++i] as string);
    else if (c === "[") {
      const b = bracket(glob, i);
      if (b) {
        re += b.re;
        i = b.end;
      } else re += escRe(c);
    } else re += escRe(c);
  }
  return new RegExp(`^${re}$`, "s").test(text);
}

// The refusal reason when a protected glob matches the path, else null. A glob
// that cannot be evaluated (collating symbol, equivalence class, reversed
// range) refuses every path and names the glob, never crashes.
function protectedReason(path: string, policy: EarnedPolicy): string | null {
  const lp = path.toLowerCase();
  for (const g of [...BUILTIN_PROTECTED, ...policy.protectedGlobs]) {
    try {
      if (globMatch(g, lp)) return `${path} is a protected path`;
    } catch {
      return `${path} is refused: the protected glob "${g}" cannot be evaluated, so every path is refused`;
    }
  }
  return null;
}

// Order is the gate's order: protected, no record, reverts, then the floor.
export function earnedMergeDecision(path: string, seal: PathSeal | undefined, policy: EarnedPolicy): EarnedDecision {
  const refuse = (code: EarnedCode, reason: string, needed: number): EarnedDecision => ({ path, eligible: false, code, reason, needed });
  const needed = Math.max(0, policy.minVerified - (seal?.verified ?? 0));
  const prot = protectedReason(path, policy);
  if (prot !== null) return refuse("protected", prot, needed);
  if (!seal) return refuse("no-record", `${path} has no Seal record`, needed);
  if (seal.reverts === null) return refuse("reverts-unknown", `${path} revert status is unknown`, needed);
  if (seal.reverts !== 0) return refuse("reverted", `${path} has ${seal.reverts} recorded revert(s)`, needed);
  if (seal.verified < policy.minVerified) return refuse("below-threshold", `${path} has ${seal.verified} VERIFIED receipts whose pull request merged, need ${policy.minVerified}${seal.unmerged > 0 ? `; ${seal.unmerged} more VERIFIED receipt${seal.unmerged === 1 ? "" : "s"} do not count because the pull request is not known to have merged (run 'loki runs --outcomes' to read them)` : ""}`, needed);
  return { path, eligible: true, code: "eligible", reason: null, needed: 0 };
}

function progressText(d: EarnedDecision): string {
  switch (d.code) {
    case "eligible": return "eligible for earned merge";
    case "below-threshold": return `${d.needed} more needed`;
    case "protected": return "refused: protected path, always PR-only";
    case "reverted": return "refused: reverted in git history";
    case "reverts-unknown": return "refused: reverts unknown (shallow clone or unreadable history)";
    default: return "refused: no Seal record";
  }
}

function formatPathSeals(seals: PathSeal[], policy: EarnedPolicy): string {
  if (seals.length === 0) return "";
  const rows = seals.map((s) => {
    const rv = s.reverts === null ? "reverts unknown" : `${s.reverts} reverts`;
    return `  ${s.path}: ${s.verified} of ${policy.minVerified} VERIFIED with a merged pull request${s.unmerged > 0 ? ` (${s.unmerged} more not counted: pull request not known to have merged)` : ""}, ${s.other} other, ${rv}, ${progressText(earnedMergeDecision(s.path, s, policy))}`;
  });
  const head = `Earned-merge policy: ${policy.minVerified} VERIFIED receipts with a merged pull request and 0 reverts per path (display only; auto-merge stays off unless LOKI_EARNED_MERGE=1)`;
  return `\nPer-path Seal record:\n${head}\n${rows.join("\n")}\n`;
}

// `loki trust --check`: the merge gate's own decision, one line per input path:
// "ok<TAB>path" or "refuse<TAB>path<TAB>reason".
function formatChecks(paths: string[], seals: PathSeal[], policy: EarnedPolicy): string {
  const by = new Map(seals.map((s) => [s.path, s]));
  return paths
    .map((p) => {
      const d = earnedMergeDecision(p, by.get(p), policy);
      return d.eligible ? `ok\t${p}\n` : `refuse\t${p}\t${d.reason}\n`;
    })
    .join("");
}

const HELP = `loki trust -- trust trajectory from your run receipts

Usage:
  loki trust             Pretty-print the per-project trust trajectory
  loki trust --json      Emit the trajectory as JSON
  loki trust --check     Read paths (one per line) from stdin and print the
                         earned-merge decision for each (used by the merge gate)
  loki trust --help      Show this help

Reads the signed receipt each Loki 10 run seals at
.loki/runs/<run id>/receipt.json (runs that stopped before seal have none and
are not counted) and shows:
  - Labels (VERIFIED, NOT PROVEN, ALREADY_SATISFIED, SPEC_CONFLICT, FAILED) over
    all receipts and over the last 10
  - VERIFIED rate and check pass rate, earlier half against later half
  - Checks passed, failed and not run; recorded cost and cost per VERIFIED run
    (n/a when any cost is unmeasured)

With fewer than 2 receipts it reports "not enough history yet" rather than a
fabricated trend. Also prints advisory earned-autonomy advice (eligible for the
next level after 10+ VERIFIED receipts, no receipt with another verdict and no
regressing trend); it never writes the policy file. Prints a copyable README
badge for the newest sealed run (or the next step when there is none).

The "Per-path Seal record" block and --check count, per changed path, the
receipts whose run changed it (git diff of the receipt's base and head
commits; a receipt whose commits are not in this clone counts for nothing),
and apply the earned-merge policy. It counts a VERIFIED receipt for the path only
when the run's pull request is recorded as merged (see 'loki runs --outcomes');
a pull request that is open, closed unmerged or not yet read does not count, and
the refusal says so. The policy: LOKI_EARNED_MERGE_MIN_VERIFIED (default 20) and
zero reverts.
`;

/** `extra` (D3, only with LOKI_OUTCOMES_SOURCE=control, through runTrustControl): a key added to the --json object and a block appended after the
 *  text output. Absent, the output is the one this command always printed. */
export function runTrust(args: readonly string[], stdin?: string, extra?: { json?: Record<string, unknown>; text?: string }): number {
  let asJson = false;
  let check = false;
  for (const a of args) {
    if (a === "--help" || a === "-h" || a === "help") {
      process.stdout.write(HELP);
      return 0;
    }
    if (a === "--json") {
      asJson = true;
      continue;
    }
    if (a === "--check") {
      check = true;
      continue;
    }
    process.stderr.write(
      `loki trust: unknown arg: ${a}\nRun 'loki trust --help' for usage.\n`,
    );
    return 1;
  }
  const lokiDir = defaultLokiDir();
  const policy = earnedPolicyFromEnv();
  if (check) {
    let input = stdin;
    if (input === undefined) {
      try {
        input = readFileSync(0, "utf8");
      } catch {
        input = "";
      }
    }
    const paths = input.split("\n").filter((l) => l !== "");
    process.stdout.write(formatChecks(paths, computePathSeals(lokiDir), policy));
    return 0;
  }
  const traj = computeTrajectory(lokiDir, currentAutonomy(lokiDir));
  // Best-effort cache so the CLI, dashboard, and bash fallback share one
  // source of truth (parity with the bash route + dashboard endpoint).
  writeTrajectoryCache(lokiDir, traj);
  const seals = computePathSeals(lokiDir);
  if (asJson) {
    const base = JSON.parse(formatTrajectoryJson(traj)) as Record<string, unknown>;
    process.stdout.write(JSON.stringify({ ...base, path_seals: seals, ...(extra?.json ?? {}) }, null, 2) + "\n");
  } else {
    process.stdout.write(formatTrajectoryHuman(traj) + "\n" + formatPathSeals(seals, policy));
  }
  if (!asJson) {
    const badge = lastSealedBadge(lokiDir);
    process.stdout.write(
      badge
        ? `\nREADME badge for the last sealed run (copy-paste markdown):\n${badge}\n`
        : "\nNo README badge yet: no sealed run. Next step: run 'loki start' to completion, then 'loki trust'.\n",
    );
    if (extra?.text) process.stdout.write(extra.text);
  }
  return 0;
}

// ---- D3 accuracy ledger in the CLI (LOKI_OUTCOMES_SOURCE=control; unset, nothing below runs and both commands print what they always did) ----
// The ledger is the accuracy block of the Control Plane's GET /v1/stats/outcomes (with the owner token, util/credential_env.ts hubHeaders).
// The Control Plane is LOKI_CONTROL_URL, else the running instance this install recorded (discoverControlUrl, as `loki queue` finds it); it is never
// started or restarted from here. `loki trust --check` keeps its decision and exit code from the local Seal record (lead decision 8) and reads no
// Control Plane even with the switch on.
export const OUTCOMES_SOURCE_ENV = "LOKI_OUTCOMES_SOURCE";
export const outcomesFromControl = (env: NodeJS.ProcessEnv = process.env): boolean => env[OUTCOMES_SOURCE_ENV] === "control";

type Rate = { value: number | null; label: string; text: string };
type Bucket = { changes: number; no_pr: number; open: number; closed_unmerged: number; merged: number; reverted: number; kept: number; revert_unknown: number; pr_unknown: number; merge_rate: Rate; revert_rate: Rate; merged_of_all?: Rate };
export interface Ledger { url: string; accuracy: { min_sample: number; changes: number; by_label: Record<string, Bucket>; by_repo: Record<string, Record<string, Bucket>>; refresh?: { pr_outcomes_rows?: number; last_checked_at?: string | null } } }

/** The Control Plane URL (LOKI_CONTROL_URL, else the recorded running instance), or the one-line reason there is none. */
async function controlUrlOf(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<{ url: string } | string> {
  let url: string | null = env.LOKI_CONTROL_URL ? hubUrl(env, env.LOKI_CONTROL_URL) : null;
  if (!url && env.LOKI_CONTROL !== "0") {
    try {
      const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
      url = (await discoverControlUrl(env, { fetchImpl }))?.replace(/\/+$/, "") ?? null;
    } catch { url = null; }
  }
  if (!url) return env.LOKI_CONTROL === "0" ? "LOKI_CONTROL=0 and no LOKI_CONTROL_URL is set" : "no Control Plane is running (set LOKI_CONTROL_URL or run `loki control serve`)";
  return { url };
}

/** The ledger, or the one-line reason there is none. Never throws; 3 s timeout. */
export async function fetchLedger(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<Ledger | string> {
  const cu = await controlUrlOf(env, fetchImpl);
  if (typeof cu === "string") return cu;
  const url = cu.url;
  try {
    const r = await fetchImpl(`${url}/v1/stats/outcomes`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(3000) });
    if (r.status === 401 || r.status === 403) return `the Control Plane at ${url} refused the request (HTTP ${r.status}; the ledger needs that Hub's owner token in LOKI_CONTROL_TOKEN)`;
    if (r.status !== 200) return `the Control Plane at ${url} answered HTTP ${r.status}`;
    const acc = ((await r.json()) as { accuracy?: unknown }).accuracy as Ledger["accuracy"] | { error?: unknown } | undefined;
    if (!acc || typeof acc !== "object") return `the Control Plane at ${url} has no accuracy ledger (an older version)`;
    if ("error" in acc && typeof acc.error === "string") return `the Control Plane at ${url}: ${acc.error}`;
    return { url, accuracy: acc as Ledger["accuracy"] };
  } catch (e) {
    return `nothing answered at ${url} (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** A repository name or label from the Control Plane (origin_repo is whatever a run recorded) as printable text: control characters become "?" and
 *  the result is cut to 100 characters, so a hostile name cannot move the cursor, clear the screen or forge a line. */
export const printable = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, 100);
const rateText = (r: Rate): string => (r.value === null ? `${r.label} (${r.text})` : `${(r.value * 100).toFixed(1)}% (${r.text})`);
const bucketLine = (label: string, b: Bucket): string =>
  `  ${label}: ${b.changes} Change${b.changes === 1 ? "" : "s"}, ${b.no_pr} with no pull request; merged ${rateText(b.merge_rate)}; reverted ${rateText(b.revert_rate)}${b.merged_of_all ? `; merged of all ${rateText(b.merged_of_all)}` : ""}`;
/** The ledger as text: one line per label, overall, then per repository. */
export function formatLedger(l: Ledger): string {
  const a = l.accuracy, out = [`Accuracy ledger (Control Plane ${l.url}): what happened to each Change's pull request after Loki labelled it`];
  out.push(`  A rate is shown only when at least ${a.min_sample} Changes are known; "unknown" is never counted as merged or kept. ${a.changes} Change${a.changes === 1 ? "" : "s"} in all; pull requests last checked ${a.refresh?.last_checked_at ?? "never (the refresh pass is off or has not run; LOKI_CP_ACCURACY=1 on the server turns it on)"}.`);
  out.push(`  Kept means no revert was found by two text rules (a "This reverts commit <sha>." line, a "Reverts owner/name#N" pull request); an undo by a later fix, an edited revert message or a force-push is not detected.`);
  for (const [k, b] of Object.entries(a.by_label)) out.push(bucketLine(printable(k), b));
  for (const [repo, labels] of Object.entries(a.by_repo)) {
    out.push(`  ${printable(repo)}:`);
    for (const [k, b] of Object.entries(labels)) out.push(`  ${bucketLine(printable(k), b)}`);
  }
  return out.join("\n") + "\n";
}

/** `loki trust` with LOKI_OUTCOMES_SOURCE=control. Text: the usual output, then the ledger. --json: the usual object plus accuracy_ledger.
 *  --check: exactly as without the switch (no fetch). No ledger: the usual output and one stderr line. */
export async function runTrustControl(args: readonly string[], stdin?: string, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (args.some((a) => a === "--help" || a === "-h" || a === "help") || args.some((a) => a !== "--json" && a !== "--check")) return runTrust(args, stdin);
  // --check feeds the merge gate, which discards stderr: it reads no Control Plane at all, so the switch costs it no time and changes no byte
  if (args.includes("--check")) return runTrust(args, stdin);
  const l = await fetchLedger(process.env, fetchImpl);
  if (typeof l === "string") {
    process.stderr.write(`loki trust: no accuracy ledger: ${l}\n`);
    return runTrust(args, stdin);
  }
  return runTrust(args, stdin, { json: { accuracy_ledger: { control_url: l.url, ...l.accuracy } }, text: `\n${formatLedger(l)}` });
}

/** `loki outcomes [--json]` with LOKI_OUTCOMES_SOURCE=control (autonomy/loki cmd_outcomes hands it here). Prints the Control Plane ledger and exits 0,
 *  or 3 when it holds no Change (as the local ledger exits 3 with nothing to measure). No ledger: one stderr line and exit 69, and cmd_outcomes
 *  then prints the local ledger exactly as without the switch. */
export async function runOutcomesControl(args: readonly string[], fetchImpl: typeof fetch = fetch): Promise<number> {
  if (args[0] === "override") return runOutcomesOverride(args.slice(1), fetchImpl);
  if (args.some((a) => a !== "--json")) { process.stderr.write("loki outcomes: with LOKI_OUTCOMES_SOURCE=control only --json is read from the Control Plane\n"); return 69; }
  const l = await fetchLedger(process.env, fetchImpl);
  if (typeof l === "string") { process.stderr.write(`loki outcomes: LOKI_OUTCOMES_SOURCE=control, but ${l}; printing the local ledger\n`); return 69; }
  process.stdout.write(args.includes("--json") ? JSON.stringify({ source: "control", control_url: l.url, ...l.accuracy }, null, 2) + "\n" : formatLedger(l));
  return l.accuracy.changes > 0 ? 0 : 3;
}

const OVERRIDE_USAGE = "Usage: loki outcomes override <pull request URL> --reverted|--not-reverted|--clear --reason TEXT   (needs LOKI_OUTCOMES_SOURCE=control)\n";
/** `loki outcomes override`: an owner correction of one pull request's revert outcome in the Control Plane ledger (POST
 *  /v1/stats/accuracy/override, owner token). Recorded with who ($USER when it is a plain name), when and why; shown as an override; audited.
 *  Exit 0 recorded, 1 refused or unreachable (never the local ledger in its place), 2 usage. */
export async function runOutcomesOverride(args: readonly string[], fetchImpl: typeof fetch = fetch): Promise<number> {
  const url = args[0];
  const kinds = args.filter((a) => a === "--reverted" || a === "--not-reverted" || a === "--clear");
  const ri = args.indexOf("--reason"), reason = ri >= 0 ? args[ri + 1] : undefined;
  const known = new Set(["--reverted", "--not-reverted", "--clear", "--reason"]);
  const extra = args.slice(1).filter((a, i, all) => !known.has(a) && all[i - 1] !== "--reason");
  if (!url || url.startsWith("-") || kinds.length !== 1 || !reason || extra.length > 0) { process.stderr.write(OVERRIDE_USAGE); return 2; }
  const cu = await controlUrlOf(process.env, fetchImpl);
  if (typeof cu === "string") { process.stderr.write(`loki outcomes override: ${cu}; nothing recorded\n`); return 1; }
  const by = /^[A-Za-z0-9._@-]{1,64}$/.test(process.env.USER ?? "") ? process.env.USER : undefined;
  const outcome = kinds[0] === "--reverted" ? "reverted" : kinds[0] === "--not-reverted" ? "not_reverted" : "clear";
  try {
    const r = await fetchImpl(`${cu.url}/v1/stats/accuracy/override`, { method: "POST", headers: { "content-type": "application/json", ...hubHeaders(process.env, cu.url) }, body: JSON.stringify({ pr_url: url, outcome, reason, ...(by ? { by } : {}) }), signal: AbortSignal.timeout(5000) });
    const b = (await r.json().catch(() => ({}))) as { error?: unknown; pr_key?: unknown; by?: unknown; at?: unknown };
    if (r.status !== 200) { process.stderr.write(`loki outcomes override: the Control Plane at ${cu.url} refused it (HTTP ${r.status}${typeof b.error === "string" ? `: ${b.error}` : ""}); nothing recorded\n`); return 1; }
    process.stdout.write(`override recorded: ${String(b.pr_key)} ${outcome === "clear" ? "override cleared" : `-> ${outcome}`} by ${String(b.by)} at ${String(b.at)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`loki outcomes override: nothing answered at ${cu.url} (${e instanceof Error ? e.message : String(e)}); nothing recorded\n`);
    return 1;
  }
}
