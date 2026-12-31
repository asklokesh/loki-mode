// `loki verify-pr --history [N] [owner/repo]` (#917): what the check would have said about the last N merged pull requests, so a team sees its own
// wrong-hold and NOT PROVEN rates before it relies on the check. Opt-in, one background job per repository, no model call, one result file per pull
// request. New file: verify_pr.ts judges one pull request and is 1,900 lines; this only picks them, calls it, and counts.
//
// A merged pull request is judged as it stood when it was merged: against the tip its target branch had then, never today's. Only a merge that somebody
// else reviewed is judged: one the check would have failed is then a wrong hold, unless a later pull request reverted it. A merge without such a review
// is counted and not judged. History cannot show the other error, a wrong change labelled VERIFIED: nobody planted one. So no number for that is ever printed.
//
// `loki verify-pr --history planted [N] [owner/repo]`, `planted status [owner/repo] [--json]`, `planted stop [owner/repo]`: the same merged pull requests with
// wrong versions of them planted on purpose, as one background job of its own (verify_pr_planted.ts). Here: start, status and stop. It gives counts, never a rate.

import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import { originRepo } from "../integrations/delivery.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { canonicalJson, parseOnce } from "../util/receipt_signer.ts";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { processStartTime } from "../util/run_pid.ts";
import { byOthers } from "../util/pr_lessons.ts";
import { checkLine, dockerBin, ghText, parsePrRef, prRoute, type PrRef, type VerifyPrResult, type VprKind } from "./verify_pr.ts";
import { PLANTED_STATEMENT, type PlantedJob as PlantedRunJob, type PlantedPr, type PlantedRow } from "./verify_pr_planted.ts";

/** The time one pull request takes: the mean of R1 (#870, 40 public pull requests, 2026-12-25, 13.92.1; median 107 seconds, longest stopped at 5400). The mean, because
 *  it is multiplied into a total and a few long ones hold most of the time. A repository that has been replayed before uses its own mean instead. */
export const SECONDS_PER_PR = { seconds: 667, basis: "the mean of a measurement on 40 public pull requests; single ones took from under two minutes to over an hour" } as const;
/** With no N, as many pull requests as fit in this long. */
export const DEFAULT_BUDGET_S = 3600;
export const HISTORY_MAX = 200;

export interface MergedPr { number: number; title: string; body: string; mergedAt: string; /** reviews by somebody else; null: not read */ others: number | null }
export interface HistoryJob { schema: "loki.verify-pr-history/1"; repo: string; host?: string; pid: number; started_at: string; ended_at: string | null; prs: number[]; reverted: number[]; not_judged?: number[]; expected_s: number; /** when process `pid` began: a number the system gave out again is not this job */ pid_start?: string | null }
export type HistoryLabel = "VERIFIED" | "TESTED" | "NOT PROVEN" | "FAILED" | "BLOCKED";
export interface HistoryRow { number: number; label: HistoryLabel; no_proof: boolean; reason: string; seconds: number; label_definition_version: number; result: VerifyPrResult }
export interface HistorySummary {
  pending: number;
  by_runner: { runner: VprKind | "unknown"; attempted: number; blocked: number; no_proof: number; by_basis: Record<string, number> }[];
  repo: string; asked: number; not_judged: { count: number; prs: number[] }; judged: number; blocked: number; reverted: number; counts: Record<HistoryLabel, number>;
  wrong_holds: { count: number; of: number; prs: number[] }; not_proven: { count: number; of: number; nothing_to_run: number };
}

const clean = (s: string): string => s.replace(UNSAFE_TERMINAL_CHARS_RE, "?");
const writeWhole = (file: string, text: string): void => { writeFileSync(`${file}.tmp`, text); renameSync(`${file}.tmp`, file); };
const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; } };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const words = (seconds: number): string => (seconds < 90 ? `${Math.round(seconds)} seconds` : seconds < 5400 ? `${Math.round(seconds / 60)} minutes` : `${(seconds / 3600).toFixed(1)} hours`);
const share = (n: number, of: number): string => (of === 0 ? "unknown (no eligible examples)" : `${n} of ${of} (${((100 * n) / of).toFixed(0)}%)`);

export const historyDir = (cwd: string, repo: string, kind: "history" | "planted" = "history"): string => join(cwd, ".loki", "verify-pr", kind, repo.replace("/", "__").toLowerCase());

/** Reviewed: somebody other than its author, and no bot, reviewed it. The one rule of this replay and of `loki practice`. */
export const isReviewed = (p: Pick<MergedPr, "others">): boolean => (p.others ?? 0) >= 1;
/** What `gh pr list --json author,reviews` says of one pull request. */
export interface ListedReviews { author?: { login?: string }; reviews?: { author?: { login?: string }; body?: string }[] }
/** How many reviews a pull request has by somebody else; null when they could not be read. */
export function reviewsByOthers(repo: string, number: number, { author, reviews }: ListedReviews, env: NodeJS.ProcessEnv, host: string): number | null {
  const prAuthor = String(author?.login ?? "");
  if (!byOthers((reviews ?? []).map((r) => ({ user: r.author, body: r.body })), prAuthor).length) return 0;
  // the list does not say which review author is a bot, so the reviews themselves are read
  try {
    const rows = JSON.parse(ghText(["api", "--paginate", `repos/${repo}/pulls/${number}/reviews`], env, host).trim().replace(/\]\s*\[/g, ",") || "[]") as { user?: { login?: string; type?: string }; body?: string }[];
    return byOthers(rows, prAuthor).length;
  } catch { return null; }
}

/** The last merged pull requests, newest merge first: those somebody else reviewed, the rest, and which of them a later one reverted (GitHub writes "Reverts owner/repo#N" into the reverting one). */
export function pickMerged(list: readonly MergedPr[], n: number, repo: string): { prs: number[]; reverted: number[]; not_judged: number[] } {
  const sorted = [...list].sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : b.number - a.number));
  const undone = new Set<number>();
  for (const pr of sorted) {
    for (const m of pr.body.matchAll(/\breverts\s+(?:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+))?#(\d+)/gi)) if (!m[1] || m[1].toLowerCase() === repo.toLowerCase()) undone.add(Number(m[2]));
  }
  const window = sorted.slice(0, n);
  const prs = window.filter(isReviewed).map((p) => p.number);
  return { prs, reverted: prs.filter((p) => undone.has(p)), not_judged: window.filter((p) => !isReviewed(p)).map((p) => p.number) };
}

function historyLabel(r: VerifyPrResult, outcome: ReturnType<typeof prRoute>["outcome"]): HistoryLabel {
  if (outcome === "blocked" || outcome === "stalled") return "BLOCKED";
  return r.failed ? "FAILED" : r.verdict;
}

export const labelOfResult = (r: VerifyPrResult): HistoryLabel => historyLabel(r, prRoute(r).outcome);
const rowLabel = (r: HistoryRow): HistoryLabel => r.result ? labelOfResult(r.result) : r.label;

function rowsOf(dir: string, prs: readonly number[]): HistoryRow[] {
  return prs.flatMap((n) => readJson<HistoryRow>(join(dir, `pr-${n}.json`)) ?? []);
}

/** Only what history can show: how many reviewed, merged pull requests the check would have failed, and how many it could not prove. */
export function summarize(repo: string, asked: number, reverted: readonly number[], rows: readonly HistoryRow[], notJudged: readonly number[] = []): HistorySummary {
  const counts: Record<HistoryLabel, number> = { VERIFIED: 0, TESTED: 0, "NOT PROVEN": 0, FAILED: 0, BLOCKED: 0 };
  const byRunner = new Map<string, HistorySummary["by_runner"][number]>();
  const judged: HistoryRow[] = [];
  for (const r of rows) {
    const route = r.result ? prRoute(r.result) : undefined;
    const label = route ? historyLabel(r.result, route.outcome) : r.label;
    counts[label]++;
    // Old records and jobs blocked before image selection have no observed runner.
    const observed = r.result?.runner;
    const runner = observed === "node" || observed === "python" || observed === "go" ? observed : "unknown";
    const basis = route?.basis ?? "unknown";
    let group = byRunner.get(runner);
    if (!group) {
      group = { runner, attempted: 0, blocked: 0, no_proof: 0, by_basis: {} };
      byRunner.set(runner, group);
    }
    group.attempted++;
    if (label === "BLOCKED") group.blocked++;
    else judged.push({ ...r, label });
    if (r.no_proof) group.no_proof++;
    group.by_basis[basis] = (group.by_basis[basis] ?? 0) + 1;
  }
  const kept = judged.filter((r) => !reverted.includes(r.number));
  const wrong = kept.filter((r) => r.label === "FAILED");
  const open = judged.filter((r) => r.label === "NOT PROVEN");
  return {
    pending: Math.max(0, asked - rows.length - notJudged.length), by_runner: [...byRunner.values()],
    repo, asked, not_judged: { count: notJudged.length, prs: [...notJudged] }, judged: judged.length, blocked: counts.BLOCKED, reverted: judged.length - kept.length, counts,
    wrong_holds: { count: wrong.length, of: kept.length, prs: wrong.map((r) => r.number) },
    not_proven: { count: open.length, of: judged.length, nothing_to_run: open.filter((r) => r.no_proof).length },
  };
}

export function summaryLines(s: HistorySummary, running: boolean): string[] {
  const done = s.judged + s.blocked + s.not_judged.count;
  return [
    `${s.repo}: ${done} of ${s.asked} merged pull requests accounted for${running ? ", still running" : ""}`,
    ...(s.pending ? [`  Awaiting a result for ${s.pending}.`] : []),
    ...s.by_runner.map(r => `  ${r.runner}: ${r.attempted} attempted, ${r.blocked} blocked, ${r.no_proof} without runnable proof. ${Object.entries(r.by_basis).map(([k, v]) => k.replace(/_/g, " ") + " " + v).join(", ")}.`),
    ...(s.not_judged.count ? [`  ${s.judged} judged, ${s.not_judged.count} with no review by somebody else that could be read, not judged.`] : []),
    `  Labels: ${(["VERIFIED", "TESTED", "NOT PROVEN", "FAILED"] as const).map((l) => `${l} ${s.counts[l]}`).join(", ")}`,
    `  Historical wrong-hold proxy: ${share(s.wrong_holds.count, s.wrong_holds.of)}${s.wrong_holds.prs.length ? `: ${s.wrong_holds.prs.map((n) => `#${n}`).join(", ")}` : ""}. The denominator includes all judged, reviewed merges without a recorded revert. Review and merge status do not establish correctness.`,
    `  NOT PROVEN: ${share(s.not_proven.count, s.not_proven.of)}, ${s.not_proven.nothing_to_run} of them without runnable proof.`,
    ...(s.reverted ? [`  Left out of the wrong holds: ${s.reverted} that a later pull request reverted.`] : []),
    ...(s.blocked ? [`  No label for ${s.blocked}: Loki could not run them (an image, an install or GitHub), which says nothing about the code. Run the same command again to retry them.`] : []),
    "  History cannot show how often a wrong change would pass this check. That needs faults planted on purpose, so no number is given for it.",
  ];
}

/** Judges every pull request of the job that has no result yet, newest first, and writes one file for each. A result under another label definition is judged again. */
export async function replay(dir: string, job: HistoryJob, judge: (ref: PrRef) => VerifyPrResult | Promise<VerifyPrResult>, say: (s: string) => void, now: () => number = Date.now): Promise<HistorySummary> {
  mkdirSync(dir, { recursive: true });
  for (const n of job.prs) {
    const file = join(dir, `pr-${n}.json`);
    const had = readJson<HistoryRow>(file);
    if (had && rowLabel(had) !== "BLOCKED" && had.label_definition_version === LABEL_DEFINITION_VERSION) continue;
    const t0 = now();
    const result = await judge({ repo: job.repo, number: n, ...(job.host ? { host: job.host } : {}) });
    const row: HistoryRow = { number: n, label: labelOfResult(result), no_proof: result.noProof === true, reason: result.reasons[0] ?? "", seconds: Math.round((now() - t0) / 100) / 10, label_definition_version: LABEL_DEFINITION_VERSION, result };
    writeWhole(file, `${JSON.stringify(row, null, 2)}\n`);
    say(`#${n}: ${row.label} in ${words(row.seconds)}\n`);
  }
  const s = summarize(job.repo, job.prs.length + (job.not_judged?.length ?? 0), job.reverted, rowsOf(dir, job.prs), job.not_judged ?? []);
  writeWhole(join(dir, "summary.json"), `${JSON.stringify(s, null, 2)}\n`);
  writeWhole(join(dir, "job.json"), `${JSON.stringify({ ...job, ended_at: new Date(now()).toISOString() }, null, 2)}\n`);
  return s;
}

/** Seconds a pull request takes here: the mean of the ones replayed before in this repository, else SECONDS_PER_PR. */
export function secondsPerPr(dir: string): { seconds: number; basis: string } {
  const old = readJson<HistoryJob>(join(dir, "job.json"));
  const times = old ? rowsOf(dir, old.prs).filter((r) => rowLabel(r) !== "BLOCKED").map((r) => r.seconds) : [];
  if (times.length < 3) return SECONDS_PER_PR;
  return { seconds: Math.max(1, times.reduce((a, b) => a + b, 0) / times.length), basis: `the mean of the ${times.length} pull requests of this repository replayed before; single ones took from ${words(Math.min(...times))} to ${words(Math.max(...times))}` };
}

export const defaultN = (perPr: number): number => Math.min(HISTORY_MAX, Math.max(1, Math.floor(DEFAULT_BUDGET_S / perPr)));

// This export scores supplied synthetic observations only. Never infer ground truth from a merge or authorize delivery.
const risks = ["low", "medium", "high"] as const;
interface SyntheticCase {
  id: string; risk: typeof risks[number]; expected?: "approve" | "hold" | null;
  outcome: ReturnType<typeof prRoute>["outcome"]; seconds: number; cost_usd?: number | null;
}
interface SyntheticSet { schema: string; source: string; label_definition_version: number; cases: SyntheticCase[] }

function scores(rows: SyntheticCase[]) {
  const wrong_approvals = { count: 0, of: 0 }, wrong_holds = { count: 0, of: 0 };
  const expected_approvals = { of: 0, not_approved: 0, undecided: 0 };
  const expected_holds = { of: 0, undecided: 0 };
  let approvals = 0, holds = 0, unlabeled = 0, labeled_undecided = 0, seconds = 0, measured = 0, missing = 0;
  for (const r of rows) {
    seconds += r.seconds;
    if (r.cost_usd == null) missing++;
    else measured += r.cost_usd;
    const approve = r.outcome === "verified", hold = r.outcome === "failed";
    if (approve) approvals++;
    if (hold) holds++;
    if (r.expected == null) { unlabeled++; continue; }
    if (r.expected === "approve") {
      expected_approvals.of++;
      if (!approve) expected_approvals.not_approved++;
      if (!approve && !hold) expected_approvals.undecided++;
    } else {
      expected_holds.of++;
      if (!approve && !hold) expected_holds.undecided++;
    }
    if (!approve && !hold) { labeled_undecided++; continue; }
    // Denominators are decided cases in each truth class, not all attempts or all predicted approvals.
    const error = r.expected === "hold" ? wrong_approvals : wrong_holds;
    error.of++;
    if (approve !== (r.expected === "approve")) error.count++;
  }
  return {
    attempted: rows.length, approvals, holds, undecided: rows.length - approvals - holds,
    unlabeled, labeled_undecided, labeled_decided: wrong_approvals.of + wrong_holds.of, wrong_approvals, wrong_holds,
    expected_approvals, expected_holds,
    seconds, cost_usd: { measured, missing, total: missing ? null : measured },
  };
}

function scoreFile(file: string) {
  const bytes = boundedEvidenceBytes(file);
  if (!bytes) return null;
  const data = parseOnce(bytes.toString("utf8"), "synthetic observations") as SyntheticSet | null;
  if (data?.schema !== "loki.verify-pr-cases/1" || data.source !== "public_synthetic" ||
      data.label_definition_version !== LABEL_DEFINITION_VERSION || !Array.isArray(data.cases) || !data.cases.length) return null;
  const ids = new Set<string>();
  for (const r of data.cases) {
    if (typeof r?.id !== "string" || !r.id.trim() || ids.has(r.id.trim()) || !risks.includes(r.risk) ||
        (r.expected != null && r.expected !== "approve" && r.expected !== "hold") ||
        !["verified", "failed", "unproven", "stalled", "stale", "blocked"].includes(r.outcome) ||
        !Number.isFinite(r.seconds) || r.seconds < 0 || (r.cost_usd != null && (!Number.isFinite(r.cost_usd) || r.cost_usd < 0))) return null;
    ids.add(r.id.trim());
  }
  const overall = scores(data.cases);
  if (!Number.isFinite(overall.seconds) || !Number.isFinite(overall.cost_usd.measured)) return null;
  return { schema: "loki.verify-pr-score/1", source: data.source, label_definition_version: data.label_definition_version,
    overall, by_risk: risks.map((risk) => ({ risk, ...scores(data.cases.filter((r) => r.risk === risk)) })).filter((g) => g.attempted) };
}

const calibrationMetrics = ["wrong_approvals", "wrong_holds", "good_fixes_not_approved"] as const;
type CalibrationMetric = typeof calibrationMetrics[number];
type CalibrationPolicy = Record<CalibrationMetric, { minimum_cases: number; maximum_upper_95: number }>;
type CalibrationCounts = Record<CalibrationMetric, { count: number; of: number }>;
const cohortClasses = ["approve", "hold", "unlabeled", "excluded", "eligibility_unresolved"] as const;
const undecidedStates = ["blocked", "stalled", "stale", "unproven", "unavailable"] as const;
const authorships = ["human", "agent", "unknown"] as const;
type Authorship = typeof authorships[number];
type Risk = typeof risks[number];
type Classification = typeof cohortClasses[number];
type UndecidedBreakdown = Record<typeof undecidedStates[number], number>;
type CalibrationAggregate = CalibrationCounts & { labeled_incorrect?: number; cohort?: CohortInput;
  undecided_breakdown?: { approve: UndecidedBreakdown; hold: UndecidedBreakdown } };
interface CalibrationInput {
  schema: string;
  source: "rehearsal" | "independent_pilot";
  revision: string;
  scorer: string;
  label_definition_version: number;
  limits: Record<typeof risks[number], CalibrationPolicy>;
  aggregates: Record<Risk, CalibrationAggregate>;
  authorship_aggregates?: Record<Risk, Record<Authorship, CalibrationAggregate>>;
  protocol_sha256?: string;
}
type CohortInput = { screened: number; excluded: number; eligibility_unresolved: number; unlabeled: number };
const sha256Pin = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const keysAre = (row: unknown, keys: readonly string[]): boolean => Boolean(row && typeof row === "object" &&
  !Array.isArray(row) && Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k)));

function boundedEvidenceBytes(file: string) {
  const max = 4 * 1024 * 1024;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return offset === stat.size ? bytes.subarray(0, offset) : null;
  } finally { closeSync(fd); }
}

function cohortAccounting(cohort: CohortInput | undefined, correct: number, incorrect: number,
    wrongHoldsDecided: number, wrongApprovalsDecided: number) {
  if (!cohort || Object.keys(cohort).sort().join(",") !== "eligibility_unresolved,excluded,screened,unlabeled") return null;
  const { screened, excluded, eligibility_unresolved, unlabeled } = cohort;
  if (![screened, excluded, eligibility_unresolved, unlabeled].every(n => Number.isSafeInteger(n) && n >= 0) ||
      excluded > screened || eligibility_unresolved > screened - excluded) return null;
  const eligible = screened - excluded - eligibility_unresolved;
  if (unlabeled > eligible || correct > eligible - unlabeled || incorrect !== eligible - unlabeled - correct) return null;
  const labeled = eligible - unlabeled;
  const labeled_decided = wrongHoldsDecided + wrongApprovalsDecided;
  return { screened, excluded, eligibility_unresolved, eligible, unlabeled, labeled, labeled_decided,
    labeled_undecided: labeled - labeled_decided, labeled_approve: correct, labeled_hold: incorrect,
    undecided_approve: correct - wrongHoldsDecided, undecided_hold: incorrect - wrongApprovalsDecided };
}

/** A separately pinned protocol reconciles declared populations without exposing their identifiers in the report. */
function calibrationProtocol(file: string, pin: string, revision: string, byAuthor: boolean) {
  const bytes = boundedEvidenceBytes(file);
  if (!sha256Pin(pin) || !bytes || createHash("sha256").update(bytes).digest("hex") !== pin) return null;
  const protocol = parseOnce(bytes.toString("utf8"), "calibration protocol") as {
    schema: string; revision: string; label_definition_version: number;
    screened_cases: { case_sha256: string; risk: Risk; classification: Classification; authorship?: Authorship }[];
    development_case_sha256s: string[]; limits: CalibrationInput["limits"];
  } | null;
  if (!protocol || !keysAre(protocol, ["schema", "revision", "label_definition_version", "screened_cases", "development_case_sha256s", "limits"]) ||
      protocol.schema !== (byAuthor ? "loki.verify-pr-protocol/2" : "loki.verify-pr-protocol/1") || protocol.revision !== revision ||
      protocol.label_definition_version !== LABEL_DEFINITION_VERSION || !keysAre(protocol.limits, risks) ||
      !Array.isArray(protocol.screened_cases) || !protocol.screened_cases.length ||
      !Array.isArray(protocol.development_case_sha256s)) return null;
  const development = new Set(protocol.development_case_sha256s);
  if (development.size !== protocol.development_case_sha256s.length || ![...development].every(sha256Pin)) return null;
  const seen = new Set<string>();
  const roster = { low: emptyCohort(), medium: emptyCohort(), high: emptyCohort() };
  const authorGroup = () => ({ human: emptyCohort(), agent: emptyCohort(), unknown: emptyCohort() });
  const authorRoster = { low: authorGroup(), medium: authorGroup(), high: authorGroup() };
  for (const entry of protocol.screened_cases) {
    const keys = byAuthor ? ["case_sha256", "risk", "classification", "authorship"] : ["case_sha256", "risk", "classification"];
    if (!keysAre(entry, keys) || !sha256Pin(entry.case_sha256) ||
        !risks.includes(entry.risk) || !cohortClasses.includes(entry.classification) ||
        seen.has(entry.case_sha256) || development.has(entry.case_sha256) ||
        (byAuthor && (entry.authorship === undefined || !authorships.includes(entry.authorship)))) return null;
    seen.add(entry.case_sha256);
    roster[entry.risk][entry.classification]++;
    if (entry.authorship !== undefined) authorRoster[entry.risk][entry.authorship][entry.classification]++;
  }
  return { roster, authorRoster, limits: protocol.limits, development_cases: development.size };
}

function emptyCohort(): Record<Classification, number> {
  return { approve: 0, hold: 0, unlabeled: 0, excluded: 0, eligibility_unresolved: 0 };
}

function undecidedMatches(row: UndecidedBreakdown, total: number): boolean {
  if (!keysAre(row, undecidedStates)) return false;
  let remaining = total;
  for (const state of undecidedStates) {
    const count = row[state];
    if (!Number.isSafeInteger(count) || count < 0 || count > remaining) return false;
    remaining -= count;
  }
  return remaining === 0;
}

// One-sided 95% Wilson upper bound for a binomial proportion.
function upper95(count: number, of: number): number | null {
  if (of === 0) return null;
  const p = count / of, z = 1.6448536269514722, z2 = z * z;
  return Math.min(1, (p + z2 / (2 * of) + z * Math.sqrt((p * (1 - p) + z2 / (4 * of)) / of)) / (1 + z2 / of));
}

/** Account for every labeled, undecided and excluded case within one declared
 * authorship group. The supplied aggregate must also equal the sum of groups. */
function authorshipCounts(risk: Risk, data: CalibrationInput, protocol: NonNullable<ReturnType<typeof calibrationProtocol>>) {
  const split = data.authorship_aggregates?.[risk], overall = data.aggregates[risk];
  if (!split || !keysAre(split, authorships) || !overall.cohort || !overall.undecided_breakdown) return null;
  const totals = (counts: CalibrationAggregate) => [
    ...calibrationMetrics.flatMap(k => [counts[k].count, counts[k].of]),
    counts.labeled_incorrect!,
    ...(["screened", "excluded", "eligibility_unresolved", "unlabeled"] as const).map(k => counts.cohort![k]),
    ...(["approve", "hold"] as const).flatMap(k => undecidedStates.map(state => counts.undecided_breakdown![k][state])),
  ];
  const remaining = totals(overall), by_authorship = [];
  for (const authorship of authorships) {
    const counts = split[authorship];
    if (!keysAre(counts, [...calibrationMetrics, "labeled_incorrect", "cohort", "undecided_breakdown"])) return null;
    const metrics = [];
    for (const metric of calibrationMetrics) {
      const o = counts[metric];
      if (!keysAre(o, ["count", "of"]) || !Number.isSafeInteger(o.count) || !Number.isSafeInteger(o.of) || o.count < 0 || o.of < o.count) return null;
      metrics.push({ metric, count: o.count, of: o.of, upper_95: upper95(o.count, o.of) });
    }
    const { wrong_approvals: wa, wrong_holds: wh, good_fixes_not_approved: missed, labeled_incorrect: incorrect } = counts;
    if (incorrect === undefined || !Number.isSafeInteger(incorrect) || incorrect < wa.of ||
        missed.of < wh.of || missed.count - wh.count !== missed.of - wh.of) return null;
    const cohort = cohortAccounting(counts.cohort, missed.of, incorrect, wh.of, wa.of);
    const roster = protocol.authorRoster[risk][authorship], breakdown = counts.undecided_breakdown;
    if (!cohort || cohort.labeled_approve !== roster.approve || cohort.labeled_hold !== roster.hold ||
        cohort.unlabeled !== roster.unlabeled || cohort.excluded !== roster.excluded ||
        cohort.eligibility_unresolved !== roster.eligibility_unresolved || !breakdown ||
        !keysAre(breakdown, ["approve", "hold"]) || !undecidedMatches(breakdown.approve, cohort.undecided_approve) ||
        !undecidedMatches(breakdown.hold, cohort.undecided_hold)) return null;
    for (const [i, n] of totals(counts).entries()) {
      if (n > remaining[i]!) return null;
      remaining[i] = remaining[i]! - n;
    }
    by_authorship.push({ authorship, cohort, metrics, undecided_breakdown: breakdown });
  }
  return remaining.every(n => n === 0) ? by_authorship : null;
}

function calibrationFile(file: string, revision: string, evidencePin?: string,
    protocolPin?: { file: string; sha256: string }) {
  const bytes = boundedEvidenceBytes(file);
  if (!bytes) return null;
  const evidence_sha256 = createHash("sha256").update(bytes).digest("hex");
  if (evidencePin !== undefined && (!sha256Pin(evidencePin) || evidencePin !== evidence_sha256)) return null;
  const data = parseOnce(bytes.toString("utf8"), "calibration aggregate") as CalibrationInput | null;
  if (!data || !["loki.verify-pr-calibration/1", "loki.verify-pr-calibration/2"].includes(data.schema) ||
      !["rehearsal", "independent_pilot"].includes(data.source) ||
      data.label_definition_version !== LABEL_DEFINITION_VERSION ||
      !/^[a-f0-9]{40}$/.test(revision) || data.revision !== revision ||
      typeof data.scorer !== "string" || !data.scorer.trim() || data.scorer.length > 256) return null;
  const bound = evidencePin !== undefined;
  const byAuthor = data.schema === "loki.verify-pr-calibration/2";
  if (byAuthor ? !bound || !protocolPin || !keysAre(data.authorship_aggregates, risks) :
      data.authorship_aggregates !== undefined) return null;
  if (bound && (data.source !== "independent_pilot" || !sha256Pin(data.protocol_sha256))) return null;
  if (bound && (!data.limits || !data.aggregates ||
      [data.limits, data.aggregates].some(section => Object.keys(section).sort().join(",") !== "high,low,medium"))) return null;
  const protocol = protocolPin && bound && data.protocol_sha256 === protocolPin.sha256
    ? calibrationProtocol(protocolPin.file, protocolPin.sha256, revision, byAuthor) : null;
  if (protocolPin && !protocol) return null;
  const by_risk = [];
  for (const risk of risks) {
    const limits = data.limits?.[risk], counts = data.aggregates?.[risk];
    if (!limits || !counts) return null;
    const metrics = [];
    if (protocol && !keysAre(protocol.limits[risk], calibrationMetrics)) return null;
    for (const metric of calibrationMetrics) {
      const limit = limits[metric], observation = counts[metric];
      if (!limit || !observation || !Number.isSafeInteger(limit.minimum_cases) || limit.minimum_cases < 1 ||
          !Number.isFinite(limit.maximum_upper_95) || limit.maximum_upper_95 < 0 || limit.maximum_upper_95 > 1 ||
          !Number.isSafeInteger(observation.count) || observation.count < 0 ||
          !Number.isSafeInteger(observation.of) || observation.of < observation.count) return null;
      const fixed = protocol?.limits[risk]?.[metric];
      if (protocol && (!fixed || !keysAre(fixed, ["minimum_cases", "maximum_upper_95"]) ||
          fixed.minimum_cases !== limit.minimum_cases || fixed.maximum_upper_95 !== limit.maximum_upper_95)) return null;
      const upper_95 = upper95(observation.count, observation.of);
      const meets_limit = observation.of >= limit.minimum_cases && upper_95 !== null && upper_95 <= limit.maximum_upper_95;
      metrics.push({ metric, count: observation.count, of: observation.of, upper_95, minimum_cases: limit.minimum_cases,
        maximum_upper_95: limit.maximum_upper_95, meets_limit });
    }
    if (counts.wrong_holds.count > counts.good_fixes_not_approved.count ||
        counts.wrong_holds.of > counts.good_fixes_not_approved.of ||
        counts.good_fixes_not_approved.count - counts.wrong_holds.count !== counts.good_fixes_not_approved.of - counts.wrong_holds.of) return null;
    const totalIncorrect = counts.labeled_incorrect;
    if (totalIncorrect !== undefined && (!Number.isSafeInteger(totalIncorrect) || totalIncorrect < counts.wrong_approvals.of)) return null;
    const cohort = bound && totalIncorrect !== undefined
      ? cohortAccounting(counts.cohort, counts.good_fixes_not_approved.of, totalIncorrect,
        counts.wrong_holds.of, counts.wrong_approvals.of) : null;
    if (bound && !cohort) return null;
    const breakdown = counts.undecided_breakdown;
    if (protocol) {
      const roster = protocol.roster[risk];
      if (!cohort || cohort.labeled_approve !== roster.approve || cohort.labeled_hold !== roster.hold ||
          cohort.unlabeled !== roster.unlabeled || cohort.excluded !== roster.excluded ||
          cohort.eligibility_unresolved !== roster.eligibility_unresolved || !breakdown ||
          !keysAre(breakdown, ["approve", "hold"]) || !undecidedMatches(breakdown.approve, cohort.undecided_approve) ||
          !undecidedMatches(breakdown.hold, cohort.undecided_hold)) return null;
    }
    const author = byAuthor && protocol ? authorshipCounts(risk, data, protocol) : null;
    if (byAuthor && !author) return null;
    by_risk.push({ risk, metrics, ...(author ? { by_authorship: author } : {}), labeled_undecided: {
      correct: counts.good_fixes_not_approved.of - counts.wrong_holds.of,
      incorrect: totalIncorrect === undefined ? null : totalIncorrect - counts.wrong_approvals.of,
    }, ...(cohort ? { cohort } : {}), ...(protocol ? { undecided_breakdown: breakdown } : {}) });
  }
  return { schema: byAuthor ? "loki.verify-pr-calibration-report/2" : "loki.verify-pr-calibration-report/1", source: data.source, revision,
    ...(!bound ? { scorer: data.scorer } : {}),
    evidence: { binding: bound ? "matched_supplied_digest" : "unbound", evidence_sha256,
      ...(bound ? { protocol_sha256: data.protocol_sha256 } : {}),
      protocol_check: protocol ? "declared_roster_and_limits_matched" : "protocol_not_read",
      ...(protocol ? { development_cases: protocol.development_cases, overlap: "no_shared_declared_case_digests" } : {}),
      ...(byAuthor ? { authorship: "predeclared_by_evaluator", comparison: "descriptive_shared_candidate_and_risk_limits" } : {}),
      independence: "requires_external_attestation", qualification: "not_established" },
    label_definition_version: data.label_definition_version, by_risk,
    meets_all_limits: by_risk.every(r => r.metrics.every(m => m.meets_limit)), automatic_actions_authorized: false };
}

const SCORE_USAGE = `Usage: loki verify-pr --history score FILE   score a local public synthetic JSON file offline (up to 4 MiB)
{"schema":"loki.verify-pr-cases/1","source":"public_synthetic","label_definition_version":${LABEL_DEFINITION_VERSION},"cases":[{"id":"a","risk":"high","expected":"hold","outcome":"verified","seconds":1,"cost_usd":null}]}
Use unique case IDs and low, medium or high risk. Expected is approve, hold or null for unlabeled.
Only verified and failed decide. Unproven, blocked, stalled and stale (lowercase) stay undecided.
Error denominators count labeled decisions by expected outcome. Missing cost leaves the total unknown.
Undecided counts by expected outcome appear under expected_approvals and expected_holds.
For expected approvals, not_approved includes both incorrect holds and undecided cases.
`;
export const ASSESS_USAGE = `Usage: loki verify-pr --history assess FILE REVISION [--evidence-sha256 SHA256 [--protocol FILE --protocol-sha256 SHA256]]
Assess a local loki.verify-pr-calibration/1 or /2 aggregate against its supplied limits.
Supply labeled_incorrect per risk to report undecided incorrect cases. If omitted, that count is unknown.
To reconcile an independent cohort, pin the exact aggregate bytes using a digest from the authorized evaluator.
The digest binds supplied evidence. The evaluator's independence requires separate attestation.
Provide a separately pinned protocol to reconcile predeclared labels and limits, test/evaluation digest overlap, and unavailable observations.
Version 2 requires both pins and reports human, agent and unknown authorship across the same risk classes.
REVISION is the full candidate commit. Exit 1 means a limit is unmet, exit 2 means the input is invalid.
See docs/verify-pr.md for the aggregate format.
`;

const USAGE = `Usage: loki verify-pr --history [N] [owner/repo]     start the replay in the background
       loki verify-pr --history status [owner/repo]   how far it is, and the summary so far
       loki verify-pr --history planted [N] [owner/repo]                plant wrong versions of the last N merged pull requests, in the background
       loki verify-pr --history planted status [owner/repo] [--json]    what the tests and the check let through so far
       loki verify-pr --history planted stop [owner/repo]               ask that run to stop
       loki verify-pr --history score FILE            score synthetic JSON offline (omit FILE for the format)
       loki verify-pr --history assess FILE REVISION [--evidence-sha256 SHA256]  assess aggregate calibration counts offline
Replay judges the last N merged pull requests of the repository (this folder's origin when none is named) as the check would have when they were merged, and
writes one result for each. With no N, as many as fit in an hour. Needs Docker and gh, makes no model call, and posts nothing.
`;

/** Runs in the background process: every pull request of the job in `dir`, with the real judge. */
export async function runHistoryJob(dir: string, judge: (ref: PrRef) => VerifyPrResult | Promise<VerifyPrResult>, out: (s: string) => void): Promise<number> {
  const job = readJson<HistoryJob>(join(dir, "job.json"));
  if (!job) return 2;
  const mine = { ...job, pid: process.pid, pid_start: processStartTime(process.pid, "UTC") };
  writeWhole(join(dir, "job.json"), `${JSON.stringify(mine, null, 2)}\n`);
  if ((job.schema as string) === PLANTED_SCHEMA) {
    const planted = await import("./verify_pr_planted.ts");
    const code: unknown = await planted.runPlantedJob(dir, planted.productionPlantedDeps(process.env), out);
    return typeof code === "number" ? code : 0;
  }
  const s = await replay(dir, mine, judge, out);
  out(`${summaryLines(s, false).join("\n")}\n`);
  return 0;
}

export interface HistoryDeps {
  /** `window`: how many of the newest merges need their reviews counted. */
  list(repo: string, limit: number, window?: number): MergedPr[];
  /** Starts the background process for a job folder and returns its process id. */
  start(dir: string): number;
  /** Whether Docker answers on this machine. */
  docker(): boolean;
}
export function productionHistoryDeps(env: NodeJS.ProcessEnv, host: string): HistoryDeps {
  return {
    list: (repo, limit, window = limit) => {
      type Listed = Omit<MergedPr, "others"> & ListedReviews;
      const all = JSON.parse(ghText(["pr", "list", "--repo", repo, "--state", "merged", "--limit", String(limit), "--json", "number,title,body,mergedAt,author,reviews"], env, host)) as Listed[];
      return [...all].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).map(({ author, reviews, ...p }, i): MergedPr =>
        ({ ...p, others: i >= window ? null : reviewsByOthers(repo, p.number, { author, reviews }, env, host) }));
    },
    start: (dir) => {
      const log = openSync(join(dir, "job.log"), "a");
      try {
        const child = spawn(process.execPath, [...SAFE_BUN_FLAGS, process.argv[1] ?? "", "verify-pr", "history-job", dir], { detached: true, stdio: ["ignore", log, log], env });
        child.unref();
        return child.pid ?? 0;
      } finally { closeSync(log); }
    },
    docker: () => spawnSync(dockerBin(env), ["version"], { env: tokenFreeEnv(env), stdio: "ignore" }).status === 0,
  };
}

/** A job that has not ended and whose process is there, or was asked to start less than 30 seconds ago. */
function isRunning(job: { pid: number; pid_start?: string | null; started_at: string; ended_at: string | null } | null): boolean {
  if (job === null || job.ended_at !== null) return false;
  if (!(job.pid > 0)) return Date.now() - Date.parse(job.started_at) < 30_000;
  if (!alive(job.pid)) return false;
  const began = job.pid_start ? processStartTime(job.pid, "UTC") : null; // unread stays running
  return began === null || began === job.pid_start;
}

/** Runs `start` while holding the folder, so two commands cannot both start a job while the pull requests are still being listed. */
function claimed(dir: string, out: (s: string) => void, start: () => number): number {
  const lock = join(dir, "start.lock");
  mkdirSync(dir, { recursive: true });
  const take = (): boolean => {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; return false; }
  };
  let held = take();
  if (!held) {
    let owner = 0;
    try { owner = Number(readFileSync(lock, "utf8")); } catch { /* released in between */ }
    // an owner that is gone left the file behind; one that cannot be read is treated as alive
    if (owner > 0 && !alive(owner)) { rmSync(lock, { force: true }); held = take(); }
  }
  if (!held) return (out(`Another command is starting a job here, so no second one was started. If none is, remove ${lock}\n`), 0);
  try {
    // another command may have started its job between the first check and the claim
    if (isRunning(readJson<HistoryJob>(join(dir, "job.json")))) return (out("A job was just started here, so no second one was started.\n"), 0);
    return start();
  } finally { rmSync(lock, { force: true }); }
}

/** The merged pull requests a new job works on, or the exit code when there is none to work on. */
function pickRecent(repo: string, n: number, deps: HistoryDeps, err: (s: string) => void): ReturnType<typeof pickMerged> | number {
  let picked: ReturnType<typeof pickMerged>;
  try { picked = pickMerged(deps.list(repo, Math.max(100, n * 2), n), n, repo); } catch (e) { return (err(`loki verify-pr: could not list the merged pull requests of ${clean(repo)}: ${clean(String((e as { stderr?: unknown }).stderr || (e as Error).message)).slice(0, 200)}\n`), 2); }
  const window = picked.prs.length + picked.not_judged.length;
  if (!window) return (err(`loki verify-pr: ${clean(repo)} has no merged pull request\n`), 1);
  if (!picked.prs.length) return (err(`loki verify-pr: none of the last ${window} merged pull requests of ${clean(repo)} has a review by somebody else that could be read, so there is nothing to judge\n`), 1);
  return picked;
}

const PLANTED_SCHEMA = "loki.verify-pr-planted/1";
/** job.json of a planted run. How many versions there will be, and so how long it takes, is not known when it starts. */
export type PlantedJob = PlantedRunJob & Pick<HistoryJob, "reverted" | "not_judged"> & { expected_s: number | null };

const plantedFile = (dir: string, n: number): PlantedPr | null => {
  const f = readJson<PlantedPr>(join(dir, `pr-${n}.json`));
  return f && Array.isArray(f.rows) ? f : null;
};

/** Mean seconds of one version over every row kept here; null when none was measured. */
function perVersionSeconds(dir: string): number | null {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return null; }
  const times = names.flatMap((name) => {
    const n = /^pr-(\d+)\.json$/.exec(name)?.[1];
    return n ? (plantedFile(dir, Number(n))?.rows ?? []).map((r) => r.seconds).filter((t): t is number => typeof t === "number" && Number.isFinite(t)) : [];
  });
  return times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
}

/** Whether the signed statement in `dir` is over exactly these rows; null when there is none that can be read. */
function signedOver(dir: string, rows: readonly PlantedRow[]): boolean | null {
  try {
    const envelope = readJson<{ payload: string }>(join(dir, PLANTED_STATEMENT));
    const signed = (JSON.parse(Buffer.from(envelope!.payload, "base64").toString("utf8")) as { subject: { digest: { sha256?: unknown } }[] }).subject[0]!.digest.sha256;
    return typeof signed !== "string" ? null : signed === createHash("sha256").update(canonicalJson(rows.map(({ reason: _reason, seconds: _seconds, ...row }) => row))).digest("hex");
  } catch { return null; }
}

const notJudged = (r: PlantedRow): boolean => r.check == null || r.check === "blocked" || r.check === "stalled" || r.check === "stale";

/** The counts of one planted run as one sentence, and the rows behind each. Only a version known to be wrong is counted as let through or not judged. */
function plantedCounts(rows: readonly PlantedRow[]) {
  const wrong = rows.filter((r) => r.wrong === true);
  const suitePass = wrong.filter((r) => r.suite === "pass"), suiteUnknown = wrong.filter((r) => r.suite !== "pass" && r.suite !== "fail");
  const verified = wrong.filter((r) => r.check === "verified"), unjudged = wrong.filter(notJudged);
  // a count over versions none of which gave a result is unknown, not 0
  const known = (count: number, unknown: number): string => (unknown === wrong.length ? "an unknown number" : String(count));
  const prs = new Set(wrong.map((r) => r.pr)).size;
  const sentence = !wrong.length ? "No planted version is known to be wrong."
    : `Of ${wrong.length} wrong version${wrong.length === 1 ? "" : "s"} from ${prs} pull request${prs === 1 ? "" : "s"}, the repository's tests let through ${known(suitePass.length, suiteUnknown.length)}${suiteUnknown.length && suiteUnknown.length < wrong.length ? ` (no test result for ${suiteUnknown.length} more)` : ""}, the Loki check let through ${known(verified.length, unjudged.length)} and did not judge ${unjudged.length}.`;
  return { sentence, wrong, suitePass, suiteUnknown, verified, unjudged };
}

const rowLine = (r: PlantedRow): string =>
  clean(`    #${r.pr} ${r.id} ${r.kind} ${r.file === null ? "several files" : `${r.file}:${r.lines ?? "unknown"}`}, tests ${r.suite ?? "unknown"}, check ${r.check ?? "unknown"}${r.reason ? `: ${r.reason}` : ""}`).replace(/[\r\n]+/g, " ");

function plantedRun(rest: string[], cwd: string, host: string, deps: HistoryDeps, out: (s: string) => void, err: (s: string) => void): number {
  const verb = rest[0] === "status" || rest[0] === "stop" ? rest.shift() : null;
  const json = verb === "status" && rest.includes("--json");
  if (json) rest.splice(rest.indexOf("--json"), 1);
  const asked = !verb && /^\d+$/.test(rest[0] ?? "") ? Number(rest.shift()) : null;
  const named = rest.shift();
  const ref = named === undefined ? null : parsePrRef(`${named}#1`, host);
  if (rest.length || (named !== undefined && !ref) || (asked !== null && (asked < 1 || asked > HISTORY_MAX))) return (err(asked !== null && !rest.length ? `loki verify-pr: --history takes 1 to ${HISTORY_MAX} pull requests\n${USAGE}` : USAGE), 2);
  const repo = ref?.repo ?? originRepo(cwd);
  if (!repo) return (err(`loki verify-pr: this folder has no GitHub origin; name the repository\n${USAGE}`), 2);
  const dir = resolve(historyDir(cwd, repo, "planted"));
  const job = readJson<PlantedJob>(join(dir, "job.json"));
  const running = isRunning(job), stopFile = join(dir, "stop");
  const none = `no planted run of ${clean(repo)} here; start one with loki verify-pr --history planted`;

  if (verb === "stop") {
    if (!job) return (err(`loki verify-pr: ${none}\n`), 1);
    if (!running) return (out(`No planted run of ${clean(job.repo)} is running.\n`), 0);
    writeFileSync(stopFile, "");
    out(`Asked the planted run of ${clean(job.repo)} to stop. See: loki verify-pr --history planted status\n`);
    return 0;
  }

  if (verb === "status" || running) {
    if (!job && !json) return (err(`loki verify-pr: ${none}\n`), 1);
    const prs = job?.prs ?? [];
    const files = prs.flatMap((n) => plantedFile(dir, n) ?? []);
    const done = files.filter((f) => f.done === true).length;
    const notMade = files.length && files.length === prs.length && files.every((f) => typeof f.not_made === "number") ? files.reduce((a, f) => a + f.not_made!, 0) : null;
    const rows = files.flatMap((f) => f.rows);
    const state = !job ? "none" : running ? (existsSync(stopFile) ? "stopping" : "running") : done === prs.length ? "done" : "stopped";
    const c = plantedCounts(rows);
    const sentence = job ? c.sentence : `No planted run of ${clean(repo)} here.`;
    const over = job && !running ? signedOver(dir, rows) : null, statement = over ? join(dir, PLANTED_STATEMENT) : null;
    if (json) return (out(`${JSON.stringify({ repo: job?.repo ?? repo, state, sentence, prs: prs.length, prs_done: done, not_made: notMade, rows, per_version_s: perVersionSeconds(dir), statement })}\n`), 0);
    const lines = [sentence, `${clean(job!.repo)}: ${state}, ${done} of ${prs.length} pull requests done.`];
    for (const [title, list] of [["Wrong versions", c.wrong], ["Let through by the repository's tests", c.suitePass], ["Let through by the Loki check", c.verified], ["Not judged by the Loki check", c.unjudged]] as const) {
      if (list.length) lines.push(`  ${title}:`, ...list.map(rowLine));
    }
    for (const [title, list] of [["Not known to be wrong: the version behaves as the original", rows.filter((r) => r.wrong === false)], ["Unknown whether wrong", rows.filter((r) => r.wrong !== true && r.wrong !== false)], ["Wrong, with no result from the repository's tests", c.suiteUnknown]] as const) {
      if (list.length) lines.push(`  Apart, ${title.charAt(0).toLowerCase()}${title.slice(1)} (${list.length}):`, ...list.map(rowLine));
    }
    lines.push(`  Apart, versions not made: ${notMade ?? "unknown"}.`);
    if (state === "stopped") lines.push("  The run stopped before its end. Start it again with loki verify-pr --history planted.");
    lines.push("These versions were planted on purpose. These counts are not an accuracy rate.");
    if (statement) lines.push(`Signed record: ${statement}`, checkLine(statement));
    else if (over === false) lines.push("The signed record is older than these rows.");
    out(`${lines.join("\n")}\n`);
    if (verb !== "status") out("A planted run of this repository is already running, so no second one was started.\n");
    return 0;
  }

  if (!deps.docker()) return (err("loki verify-pr: planted runs need Docker, and it does not answer here\n"), 2);
  return claimed(dir, out, () => {
    const picked = pickRecent(repo, asked ?? defaultN(secondsPerPr(historyDir(cwd, repo)).seconds), deps, err);
    if (typeof picked === "number") return picked;
    const per = perVersionSeconds(dir);
    out(`Planting wrong versions of ${picked.prs.length} merged pull request${picked.prs.length === 1 ? "" : "s"} of ${clean(repo)}, each tried in containers on this machine.\n`);
    out(`Time for each version: ${per === null ? "not measured here yet" : `about ${words(per)}, the mean of the versions tried here before`}. How many versions there will be is not known yet.\n`);
    mkdirSync(dir, { recursive: true });
    rmSync(stopFile, { force: true });
    rmSync(join(dir, PLANTED_STATEMENT), { force: true }); // the last run's signed record does not stand for this one, however it ends
    const next: PlantedJob = { schema: PLANTED_SCHEMA, repo, ...(ref?.host ? { host: ref.host } : {}), pid: 0, started_at: new Date().toISOString(), ended_at: null, prs: picked.prs, reverted: picked.reverted, not_judged: picked.not_judged, versions: null, expected_s: null };
    writeWhole(join(dir, "job.json"), `${JSON.stringify(next, null, 2)}\n`);
    const pid = deps.start(dir);
    out(`It runs in the background (process ${pid}). Results: ${dir}\nSee how far it is: loki verify-pr --history planted status\n`);
    return 0;
  });
}

export function runHistory(args: readonly string[], cwd: string, host: string, deps: HistoryDeps, out: (s: string) => void, err: (s: string) => void): number {
  const rest = args.filter((a) => a !== "--history");
  if (rest[0] === "score") {
    if (rest.length !== 2) return (err(SCORE_USAGE), 2);
    let report;
    try { report = scoreFile(resolve(cwd, rest[1]!)); } catch { report = null; }
    if (!report) return (err(`loki verify-pr: unreadable or invalid synthetic cases\n${SCORE_USAGE}`), 2);
    out(`${JSON.stringify(report)}\n`);
    return 0;
  }
  if (rest[0] === "assess") {
    let report;
    try {
      const protocol = rest.length === 9 && rest[5] === "--protocol" && rest[7] === "--protocol-sha256"
        ? { file: resolve(cwd, rest[6]!), sha256: rest[8]! } : undefined;
      const pin = (rest.length === 5 || protocol) && rest[3] === "--evidence-sha256" ? rest[4] : undefined;
      report = rest.length === 3 || pin !== undefined ? calibrationFile(resolve(cwd, rest[1]!), rest[2]!, pin, protocol) : null;
    } catch { report = null; }
    if (!report) return (err(ASSESS_USAGE), 2);
    out(`${JSON.stringify(report)}\n`);
    return report.meets_all_limits ? 0 : 1;
  }
  if (rest[0] === "planted") return plantedRun(rest.slice(1), cwd, host, deps, out, err);
  const status = rest[0] === "status";
  if (status) rest.shift();
  const asked = !status && /^\d+$/.test(rest[0] ?? "") ? Number(rest.shift()) : null;
  const named = rest.shift();
  const ref = named === undefined ? null : parsePrRef(`${named}#1`, host);
  if (rest.length || (named !== undefined && !ref) || (asked !== null && (asked < 1 || asked > HISTORY_MAX))) return (err(asked !== null && !rest.length ? `loki verify-pr: --history takes 1 to ${HISTORY_MAX} pull requests\n${USAGE}` : USAGE), 2);
  const repo = ref?.repo ?? originRepo(cwd);
  if (!repo) return (err(`loki verify-pr: this folder has no GitHub origin; name the repository\n${USAGE}`), 2);
  const dir = resolve(historyDir(cwd, repo));
  const job = readJson<HistoryJob>(join(dir, "job.json"));
  const running = isRunning(job);
  if (status || running) {
    if (!job) return (err(`loki verify-pr: no replay of ${clean(repo)} here; start one with loki verify-pr --history\n`), 1);
    out(`${summaryLines(summarize(job.repo, job.prs.length + (job.not_judged?.length ?? 0), job.reverted, rowsOf(dir, job.prs), job.not_judged ?? []), running).join("\n")}\n`);
    if (!running && job.ended_at === null) out("  The replay stopped before its end. Run the same command again: what is done is kept.\n");
    if (!status) out("A replay of this repository is already running, so no second one was started.\n");
    return 0;
  }
  return claimed(dir, out, () => {
    const per = secondsPerPr(dir);
    const n = asked ?? defaultN(per.seconds);
    const picked = pickRecent(repo, n, deps, err);
    if (typeof picked === "number") return picked;
    const window = picked.prs.length + picked.not_judged.length;
    const expected = picked.prs.length * per.seconds;
    out(`Replaying ${picked.not_judged.length ? `${picked.prs.length} of the last ${window}` : `the last ${window}`} merged pull request${window === 1 ? "" : "s"} of ${clean(repo)}, each in containers on this machine.\n`);
    out(`Expected time: about ${words(expected)} (${words(per.seconds)} each on average: ${per.basis}).\n`);
    mkdirSync(dir, { recursive: true });
    const next: HistoryJob = { schema: "loki.verify-pr-history/1", repo, ...(ref?.host ? { host: ref.host } : {}), pid: 0, started_at: new Date().toISOString(), ended_at: null, prs: picked.prs, reverted: picked.reverted, not_judged: picked.not_judged, expected_s: expected };
    writeWhole(join(dir, "job.json"), `${JSON.stringify(next, null, 2)}\n`);
    const pid = deps.start(dir); // the background process writes its own id into job.json
    out(`It runs in the background (process ${pid}). Results: ${dir}\nSee how far it is: loki verify-pr --history status\n`);
    return 0;
  });
}

/** True when a folder is a replay's or a planted run's own: the hidden background entry acts on nothing else. */
export const isHistoryDir = (dir: string): boolean => existsSync(join(dir, "job.json")) && ["loki.verify-pr-history/1", PLANTED_SCHEMA].includes(readJson<{ schema?: string }>(join(dir, "job.json"))?.schema ?? "");

// Unsteady tests of one repository, kept across runs of verify-pr (#938). The history only says what was seen; nothing reads it to keep or label a test.
export interface FlakeRow { test: string; base: string; head: string; kind: "run" | "order"; pr: number; at: string }
export const flakeFile = (cwd: string, repo: string): string => join(cwd, ".loki", "verify-pr", "flaky", `${repo.replace("/", "__").toLowerCase()}.jsonl`);
export function flakeAdd(cwd: string, repo: string, rows: readonly FlakeRow[]): void {
  if (!rows.length) return;
  const file = flakeFile(cwd, repo);
  try {
    mkdirSync(resolve(file, ".."), { recursive: true });
    appendFileSync(file, rows.map((r) => `${JSON.stringify({ ...r, test: clean(r.test) })}\n`).join("")); // one call per run, whole lines
  } catch { /* a history that cannot be written changes nothing */ }
}
/** For each asked test, on how many distinct base, head and kind it changed result, so a second run on the same code does not add one. */
export function flakeSeen(cwd: string, repo: string, tests: readonly string[]): Map<string, number> {
  const asked = new Map(tests.map((t) => [clean(t), t])), seen = new Map<string, Set<string>>();
  let text = "";
  try { text = readFileSync(flakeFile(cwd, repo), "utf8"); } catch { return new Map(); }
  for (const line of text.split("\n")) {
    let r: Partial<FlakeRow> | null = null;
    try { r = JSON.parse(line) as Partial<FlakeRow>; } catch { continue; } // a cut or mixed line
    const id = typeof r?.test === "string" ? asked.get(r.test) : undefined;
    if (id === undefined || !r?.base || !r.head || !r.kind) continue;
    seen.set(id, (seen.get(id) ?? new Set()).add(`${r.base}/${r.head}/${r.kind}`));
  }
  return new Map([...seen].map(([id, keys]) => [id, keys.size]));
}
export function flakeLine(seen: ReadonlyMap<string, number>): string | null {
  if (!seen.size) return null;
  const all = [...seen].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = all.slice(0, 3).map(([id, n]) => `${clean(id)} (${n} time${n === 1 ? "" : "s"})`);
  if (all.length > 3) shown.push(`and ${all.length - 3} more`);
  return `${all.length} test(s) here changed result on the same code before: ${shown.join(", ")}`;
}
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
/** The same Jest call with its files in the order given, through a sequencer the command writes itself; "" when the call is not one Loki can reorder.
 *  Every character of a file name is written as an escape, so no name in the source reads as a runner to reportedCheck. */
export function jestOtherOrder(cmd: string, files: readonly string[]): string {
  const m = /^(cd .+? && )?(PATH="[^"]*" )jest( --config \S+)? /.exec(cmd);
  if (!m) return "";
  const list = files.map((f) => `"${f.split("").map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`).join(",");
  const source = `const order=[${list}];const at=(t)=>order.findIndex((f)=>t.path===f||t.path.endsWith("/"+f));module.exports=class{sort(t){return [...t].sort((a,b)=>at(a)-at(b))}shard(t){return t}allFailedTests(t){return t}cacheResults(){}};`;
  return `${m[1] ?? ""}printf '%s' ${shellQuote(source)} > /tmp/loki-order.cjs && ${m[2]}jest${m[3] ?? ""} --runInBand --testSequencer=/tmp/loki-order.cjs ${files.map(shellQuote).join(" ")}`;
}
