// loki-ts/src/metrics/trust.ts -- `loki trust` trajectory derivation.
//
// Shows whether the agent is EARNING autonomy on THIS repo over time, read
// from the signed receipt every Loki 10 run seals at
// .loki/runs/<run_id>/receipt.json. No new run-time instrumentation; pure
// read-and-aggregate.
//
// What a receipt holds and this module uses: verdict (VERIFIED, NOT PROVEN,
// ALREADY_SATISFIED, SPEC_CONFLICT, FAILED), checks[].result (pass, fail,
// not_run), cost.usd with its measured/total session counts, and time.total_s.
// The run start time comes from the run id (e10-YYYYMMDDTHHMMSSZ-xxxx). A run
// that stopped before seal has no receipt and is not counted (reported in notes).
//
// Honest-data rule: with fewer than 2 receipts the trajectory is "insufficient"
// and no direction is invented. A missing value is null, never a misleading 0:
// a receipt with no checks has no check pass rate, and an unmeasured or
// unmetered cost is not summed.
//
// Public API:
//   computeTrajectory(lokiDir, currentLevel) -> TrustTrajectory
//   formatTrajectoryHuman(traj) -> string
//   formatTrajectoryJson(traj) -> string
//   writeTrajectoryCache(lokiDir, traj) -> string | null
//   graduationAdvice(traj, currentLevel) -> GraduationAdvice (advisory only)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { byLabelVersion, currentLabel, labelVersionOf, labelVersionWords } from "../engine10/types.ts";

export const SCHEMA_VERSION = 2 as const;

/** Runs in the "recent" window of the label counts. */
export const RECENT_WINDOW = 10;

export type AxisKey = "verified_rate" | "check_pass_rate";

const AXIS_ORDER: AxisKey[] = ["verified_rate", "check_pass_rate"];

const AXIS_LABELS: Record<AxisKey, string> = {
  verified_rate: "VERIFIED rate",
  check_pass_rate: "Check pass rate",
};

const AXIS_EPSILON = 0.01;

export type AxisDirection = {
  axis: AxisKey;
  label: string;
  available: boolean;
  higher_is_better: boolean;
  note?: string;
  data_points?: number;
  latest?: number;
  direction?: "up" | "down" | "flat";
  improving?: boolean | null;
  delta?: number;
  earlier_mean?: number;
  later_mean?: number;
  insufficient?: boolean;
};

export type TrustRun = {
  run_id: string;
  /** Start time decoded from the run id, or null when the id has another shape. */
  started_at: string | null;
  /** receipt.verdict as sealed, or null when the receipt carries none. */
  verdict: string | null;
  /** The definition that verdict was decided under; 0 for a receipt from before the labels had a version. */
  label_definition_version: number;
  checks_passed: number;
  checks_failed: number;
  checks_not_run: number;
  /** passed / (passed + failed + not_run), or null when the receipt lists no check. */
  check_pass_rate: number | null;
  /** receipt.cost.usd, or null when unmeasured (null usd, or a recorded 0 from an unmetered CLI). */
  cost_usd: number | null;
  /** true when cost_usd is set but some sessions of the run were not priced (measured_sessions < total_sessions): a lower bound. */
  cost_partial: boolean;
  /** receipt.time.total_s (else wall_s), or null when absent. */
  total_s: number | null;
};

export type LabelCounts = Record<string, number>;

export type OutcomeEffort = {
  runs: number;
  accepted: number;
  cost_per_accepted_usd: number | null;
  cost_note: string | null;
};

export type TrustTrajectory = {
  schema_version: 2;
  generated_at: string;
  loki_dir: string;
  source: string;
  runs_count: number;
  /** Run folders under .loki/runs with no readable receipt.json (stopped before seal); not counted. */
  runs_without_receipt: number;
  insufficient: boolean;
  labels: LabelCounts;
  recent_labels: LabelCounts;
  recent_window: number;
  axes: Record<AxisKey, AxisDirection>;
  improving_count: number;
  regressing_count: number;
  improving_axes: AxisKey[];
  regressing_axes: AxisKey[];
  series: TrustRun[];
  /** Receipts of older label definitions, each counted by itself; absent when every receipt has the same one. Nothing above includes them. */
  older_label_versions?: { label_definition_version: number; runs: number; labels: LabelCounts }[];
  notes: string[];
  outcome_effort: OutcomeEffort;
  /** Advisory earned-autonomy verdict. Never written to the policy file. */
  graduation: GraduationAdvice;
};

export type AutonomyLevel = "propose" | "execute" | "operate";
const LEVEL_ORDER: AutonomyLevel[] = ["propose", "execute", "operate"];
export const GRADUATION_MIN_RUNS = 10;

export type GraduationAdvice = {
  current_level: AutonomyLevel | null;
  next_level: AutonomyLevel | null;
  eligible: boolean;
  runs: number;
  runs_with_verdict: number;
  verified: number;
  missing: string[];
  summary: string;
};

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function mean(values: number[]): number {
  return values.reduce((s, v) => s + v, 0) / values.length;
}

const RUN_ID_TIME = /^e10-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/;

function startedAt(runId: string): string | null {
  const m = RUN_ID_TIME.exec(runId);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

function nonNegNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function runFromReceipt(name: string, r: Record<string, unknown>): TrustRun {
  const runId = typeof r["run_id"] === "string" && r["run_id"] ? (r["run_id"] as string) : name;
  const v = currentLabel(String(r["verdict"] ?? "").trim().toUpperCase());
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  const checks = Array.isArray(r["checks"]) ? (r["checks"] as unknown[]) : [];
  for (const c of checks) {
    const res = obj(c)["result"];
    if (res === "pass") passed++;
    else if (res === "fail") failed++;
    else if (res === "not_run") notRun++;
  }
  const total = passed + failed + notRun;
  const cost = obj(r["cost"]);
  const unmetered = cost["source"] === "cli-invoker-unmetered";
  const usd = unmetered ? null : nonNegNumber(cost["usd"]);
  const ms = cost["measured_sessions"];
  const ts = cost["total_sessions"];
  const partial = usd !== null && typeof ms === "number" && typeof ts === "number" && ms < ts;
  const time = obj(r["time"]);
  return {
    run_id: runId,
    started_at: startedAt(runId),
    verdict: v ? v : null,
    label_definition_version: labelVersionOf(r),
    checks_passed: passed,
    checks_failed: failed,
    checks_not_run: notRun,
    check_pass_rate: total > 0 ? round4(passed / total) : null,
    cost_usd: usd,
    cost_partial: partial,
    total_s: nonNegNumber(time["total_s"]) ?? nonNegNumber(time["wall_s"]),
  };
}

function loadRuns(lokiDir: string): { runs: TrustRun[]; without: number } {
  const runsDir = join(lokiDir, "runs");
  const runs: TrustRun[] = [];
  let without = 0;
  let names: string[];
  try {
    names = readdirSync(runsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return { runs, without };
  }
  for (const name of names) {
    let r: unknown;
    try {
      r = JSON.parse(readFileSync(join(runsDir, name, "receipt.json"), "utf8"));
    } catch {
      without++;
      continue;
    }
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      without++;
      continue;
    }
    runs.push(runFromReceipt(name, r as Record<string, unknown>));
  }
  // Oldest first by start time; ids without a decodable time sort last, by id.
  runs.sort((a, b) => {
    const an = a.started_at === null ? 1 : 0;
    const bn = b.started_at === null ? 1 : 0;
    if (an !== bn) return an - bn;
    return (a.started_at ?? "").localeCompare(b.started_at ?? "") || a.run_id.localeCompare(b.run_id);
  });
  return { runs, without };
}

function axisValue(axis: AxisKey, r: TrustRun): number | null {
  if (axis === "verified_rate") return r.verdict === null ? null : r.verdict === "VERIFIED" ? 1 : 0;
  return r.check_pass_rate;
}

function directionForAxis(axis: AxisKey, orderedValues: (number | null)[]): AxisDirection {
  const label = AXIS_LABELS[axis];
  const pts = orderedValues.filter((v): v is number => v !== null);
  const n = pts.length;
  if (n === 0) {
    return { axis, label, available: false, higher_is_better: true, note: "no receipt recorded this value" };
  }
  if (n < 2) {
    return {
      axis, label, available: true, higher_is_better: true, data_points: n,
      latest: round4(pts[0]!), direction: "flat", improving: null, delta: 0,
      earlier_mean: round4(pts[0]!), later_mean: round4(pts[0]!), insufficient: true,
      note: "not enough history yet (need 2+ receipts with this value)",
    };
  }
  // Median half-split: mean of the earlier half against the later half.
  const half = Math.floor(n / 2);
  const earlierMean = mean(pts.slice(0, half));
  const laterMean = mean(pts.slice(n - half));
  const delta = laterMean - earlierMean;
  const direction: "up" | "down" | "flat" = Math.abs(delta) <= AXIS_EPSILON ? "flat" : delta > 0 ? "up" : "down";
  return {
    axis, label, available: true, higher_is_better: true, data_points: n,
    latest: round4(pts[n - 1]!), direction, improving: direction === "flat" ? null : direction === "up",
    delta: round4(delta), earlier_mean: round4(earlierMean), later_mean: round4(laterMean), insufficient: false,
  };
}

function countLabels(runs: TrustRun[]): LabelCounts {
  const out: LabelCounts = {};
  for (const r of runs) {
    const k = r.verdict ?? "NO VERDICT";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Pure, advisory. Eligible for the next level only when: >= 10 VERIFIED
 * receipts, no receipt with another verdict, and no regressing axis.
 */
export function graduationAdvice(
  traj: Pick<TrustTrajectory, "series" | "regressing_axes">,
  currentLevel: AutonomyLevel | null,
): GraduationAdvice {
  const runs = traj.series.length;
  const withVerdict = traj.series.filter((r) => r.verdict !== null).length;
  const passing = traj.series.filter((r) => r.verdict === "VERIFIED").length;
  const nonPassing = withVerdict - passing;
  const idx = currentLevel === null ? -1 : LEVEL_ORDER.indexOf(currentLevel);
  const next = idx + 1 < LEVEL_ORDER.length ? LEVEL_ORDER[idx + 1]! : null;
  const base = { current_level: currentLevel, next_level: next, runs, runs_with_verdict: withVerdict, verified: passing };
  if (next === null) {
    return { ...base, eligible: false, missing: [], summary: "already at the highest level (operate); nothing to graduate to" };
  }
  const missing: string[] = [];
  if (passing < GRADUATION_MIN_RUNS) {
    missing.push(
      runs < GRADUATION_MIN_RUNS
        ? `need ${GRADUATION_MIN_RUNS}+ receipts, have ${runs}`
        : `need ${GRADUATION_MIN_RUNS}+ VERIFIED receipts, have ${passing}`,
    );
  }
  if (nonPassing > 0) missing.push(`${nonPassing} receipt(s) with a verdict other than VERIFIED`);
  if (traj.regressing_axes.length > 0) missing.push(`regressing: ${traj.regressing_axes.join(", ")}`);
  const eligible = missing.length === 0;
  const stats = `${runs} receipts, ${passing} VERIFIED`;
  const summary = eligible
    ? `eligible for ${next}: ${stats}`
    : `not yet eligible for ${next}: ${missing.join("; ")} (${stats})`;
  return { ...base, eligible, missing, summary };
}

export function outcomeEffort(series: TrustRun[]): OutcomeEffort {
  const accepted = series.filter((r) => r.verdict === "VERIFIED").length;
  const unmeasured = series.filter((r) => r.cost_usd === null).length;
  const partial = series.filter((r) => r.cost_partial).length;
  let cost: number | null = null;
  let note: string | null = null;
  if (series.length === 0) note = "no receipts";
  else if (accepted === 0) note = "no VERIFIED receipt, cost per accepted is undefined";
  else if (unmeasured > 0) note = `cost unmeasured for ${unmeasured} of ${series.length} receipts, a partial sum is not a total`;
  else if (partial > 0) note = `cost partial for ${partial} of ${series.length} receipts, a lower bound is not a total`;
  else cost = Math.round((series.reduce((s, r) => s + (r.cost_usd ?? 0), 0) / accepted) * 1e6) / 1e6;
  return { runs: series.length, accepted, cost_per_accepted_usd: cost, cost_note: note };
}

export function computeTrajectory(lokiDir: string, currentLevel: AutonomyLevel | null = null): TrustTrajectory {
  const { runs: every, without } = loadRuns(lokiDir);
  const versions = byLabelVersion(every, (r) => r.label_definition_version);
  const runs = versions[0]?.rows ?? [];
  const older = versions.slice(1).map((g) => ({ label_definition_version: g.version, runs: g.rows.length, labels: countLabels(g.rows) }));
  const axes = {} as Record<AxisKey, AxisDirection>;
  for (const axis of AXIS_ORDER) axes[axis] = directionForAxis(axis, runs.map((r) => axisValue(axis, r)));
  const insufficient = runs.length < 2;
  const improvingAxes = AXIS_ORDER.filter((a) => axes[a].available && axes[a].improving === true);
  const regressingAxes = AXIS_ORDER.filter((a) => axes[a].available && axes[a].improving === false);
  const notes: string[] = [];
  if (insufficient) notes.push(`not enough history yet: ${runs.length} receipt(s), need 2+ to show a trend`);
  if (without > 0) notes.push(`${without} run folder(s) have no readable receipt.json (stopped before seal) and are not counted`);
  for (const o of older) notes.push(`${o.runs} receipt(s) ${labelVersionWords(o.label_definition_version)} are counted apart: ${fmtLabels(o.labels)}`);
  return {
    schema_version: SCHEMA_VERSION,
    ...(older.length > 0 ? { older_label_versions: older } : {}),
    generated_at: new Date().toISOString(),
    loki_dir: lokiDir,
    source: join(lokiDir, "runs", "*", "receipt.json"),
    runs_count: runs.length,
    runs_without_receipt: without,
    insufficient,
    labels: countLabels(runs),
    recent_labels: countLabels(runs.slice(-RECENT_WINDOW)),
    recent_window: Math.min(RECENT_WINDOW, runs.length),
    axes,
    improving_count: improvingAxes.length,
    regressing_count: regressingAxes.length,
    improving_axes: improvingAxes,
    regressing_axes: regressingAxes,
    series: runs,
    notes,
    outcome_effort: outcomeEffort(runs),
    graduation: graduationAdvice({ series: runs, regressing_axes: regressingAxes }, currentLevel),
  };
}

export function formatTrajectoryJson(traj: TrustTrajectory): string {
  return JSON.stringify(traj, null, 2);
}

// Persist the derived trajectory to .loki/metrics/trust-trajectory.json.
// Best-effort: returns the path on success, null on failure. Always
// recomputable from the receipts, so a write failure is non-fatal.
export function writeTrajectoryCache(lokiDir: string, traj: TrustTrajectory): string | null {
  const outDir = join(lokiDir, "metrics");
  const outPath = join(outDir, "trust-trajectory.json");
  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(traj, null, 2));
    return outPath;
  } catch {
    return null;
  }
}

function fmtLabels(c: LabelCounts): string {
  const keys = Object.keys(c).sort();
  return keys.length === 0 ? "none" : keys.map((k) => `${k} ${c[k]}`).join(", ");
}

function fmtAxisLine(ax: AxisDirection): string {
  if (!ax.available) return `  ${(ax.label + ":").padEnd(18)} no data`;
  let tag: string;
  if (ax.insufficient) tag = "(need 2+ receipts)";
  else if (ax.improving === true) tag = "improving";
  else if (ax.improving === false) tag = "regressing";
  else tag = "stable";
  const pct = (n: number | undefined): string => (n === undefined ? "n/a" : `${Math.round(n * 1000) / 10}%`);
  return `  ${(ax.label + ":").padEnd(18)} ${(ax.direction ?? "flat").padEnd(5)} earlier ${pct(ax.earlier_mean).padEnd(6)} later ${pct(ax.later_mean).padEnd(6)} ${tag}`;
}

function fmtTotals(traj: TrustTrajectory): string[] {
  const s = traj.series;
  const passed = s.reduce((n, r) => n + r.checks_passed, 0);
  const failed = s.reduce((n, r) => n + r.checks_failed, 0);
  const notRun = s.reduce((n, r) => n + r.checks_not_run, 0);
  const costed = s.filter((r) => r.cost_usd !== null);
  const sum = costed.reduce((n, r) => n + (r.cost_usd ?? 0), 0);
  const e = traj.outcome_effort;
  const L: string[] = [];
  L.push(`Checks across receipts: ${passed} passed, ${failed} failed, ${notRun} not run`);
  L.push(
    `Recorded cost: ${costed.length === 0 ? "not measured on any receipt" : `$${sum.toFixed(2)} over ${costed.length} of ${s.length} receipts`}${s.some((r) => r.cost_partial) ? " (some runs partly unpriced, a lower bound)" : ""}`,
  );
  L.push(`Cost per VERIFIED run: ${e.cost_per_accepted_usd === null ? `n/a (${e.cost_note ?? "unmeasured"})` : "$" + e.cost_per_accepted_usd.toFixed(2)}`);
  return L;
}

export function formatTrajectoryHuman(traj: TrustTrajectory): string {
  const lines: string[] = [];
  lines.push(`Loki Mode Trust Trajectory  (snapshot at ${traj.generated_at})`);
  lines.push(`Source: ${traj.source}`);
  lines.push(`Receipts analyzed: ${traj.runs_count}`);
  lines.push(``);
  if (traj.runs_count > 0) {
    lines.push(`Labels, all receipts: ${fmtLabels(traj.labels)}`);
    lines.push(`Labels, last ${traj.recent_window}: ${fmtLabels(traj.recent_labels)}`);
    lines.push(...fmtTotals(traj));
    lines.push(``);
  }
  if (traj.insufficient) {
    lines.push(`Not enough history yet: a trend needs 2+ receipts.`);
    lines.push(`Each \`loki start\` run that reaches seal writes .loki/runs/<run id>/receipt.json; come back after the next run.`);
  } else {
    lines.push(`Is the agent earning autonomy on this repo? (earlier half of receipts against the later half)`);
    for (const axis of AXIS_ORDER) lines.push(fmtAxisLine(traj.axes[axis]));
    const imp = traj.improving_count;
    const reg = traj.regressing_count;
    if (imp && !reg) lines.push(`Overall: trending more trustworthy (${imp} improving).`);
    else if (reg && !imp) lines.push(`Overall: trust regressing (${reg} regressing). Review recent runs.`);
    else if (imp || reg) lines.push(`Overall: mixed (${imp} improving / ${reg} regressing).`);
    else lines.push(`Overall: stable.`);
  }
  lines.push(`Autonomy advice (advisory, never changes policy): ${traj.graduation.summary}`);
  if (traj.notes.length > 0) {
    lines.push(``);
    lines.push(`Notes`);
    for (const n of traj.notes) lines.push(`  - ${n}`);
  }
  return lines.join("\n");
}
