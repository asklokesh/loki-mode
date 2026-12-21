// Loki Mode `stats` command -- TypeScript port of autonomy/loki cmd_stats().
//
// Aggregates session statistics from $LOKI_DIR/state, $LOKI_DIR/metrics, and
// $LOKI_DIR/quality. Supports text (default) and JSON modes plus an
// --efficiency flag that adds per-iteration breakdown.
//
// Implementation choice: reimplements the inline Python aggregator in
// TypeScript rather than shelling out via util/python.runInline. This keeps
// the command hermetic (no python3 dependency for stats), simplifies testing,
// and matches Bun's strengths. The JSON shape and text output match the bash
// version byte-for-byte (with one rounding deviation noted below).

import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { lokiDir } from "../util/paths.ts";
import { isGroupCostRecord } from "../metrics/kpis.ts";
import { BOLD, YELLOW, NC } from "../util/colors.ts";
import { readEvents } from "../engine10/events.ts";
import { labelVersionOf, labelVersionWords } from "../engine10/types.ts";
import { contextRecallMedian } from "../util/context_pack.ts";
import { quoteAccuracy } from "../runner/router/cost_preview.ts";
import { projectRun } from "../../../packages/control-plane/src/server/runs.ts";
import { cacheReadShare, computeOutcomes, outcomesReport } from "../../../packages/control-plane/src/server/routes/stats.ts";
import { effectiveVerdict } from "../../../packages/control-plane/src/server/integrity.ts";

// ---- Types ----

type IterationMetric = {
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  duration_seconds?: number;
  tokens_measured?: boolean;
};

type GateValue = boolean | { passed?: boolean; status?: string } | unknown;

type ReviewFile = {
  verdict?: string;
  approved?: boolean;
  reviewers?: unknown;
};

type StatsJson = {
  session: { iterations: number; duration_seconds: number; phase: string };
  tokens: { input: number | null; output: number | null; total: number | null; cost_usd: number | null; unmeasured_iterations?: number };
  quality: {
    gates_passed: number;
    gates_total: number;
    reviews_total: number;
    reviews_approved: number;
    reviews_revision: number;
    gate_failures: Record<string, number>;
  };
  efficiency: {
    avg_tokens_per_iteration: number | null;
    avg_cost_per_iteration: number | null;
    avg_duration_per_iteration: number;
  };
  budget: { used: number; limit: number; percent: number };
  iterations?: Array<{
    number: number;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_usd: number | null;
    duration_seconds: number;
  }>;
};

// ---- Helpers ----

function safeReadJson<T = unknown>(path: string): T | null {
  try {
    if (!statSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listIterationFiles(effDir: string): string[] {
  if (!isDir(effDir)) return [];
  try {
    const names = readdirSync(effDir).filter(
      (n) => n.startsWith("iteration-") && n.endsWith(".json"),
    );
    names.sort(); // mirror Python sorted(glob(...))
    return names.map((n) => join(effDir, n));
  } catch {
    return [];
  }
}

// Format integer with thousand separators -- equivalent to Python `f'{n:,}'`.
function fmtNumber(n: number): string {
  return Math.trunc(n).toLocaleString("en-US");
}

// Format duration as "Hh MMm" or "Mm SSs" or "Ns".
// Mirrors Python fmt_duration in cmd_stats.
function fmtDuration(secsRaw: number): string {
  const secs = Math.trunc(secsRaw);
  if (secs < 60) return `${secs}s`;
  const hours = Math.trunc(secs / 3600);
  const mins = Math.trunc((secs % 3600) / 60);
  const rem = secs % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

// Round half-away-from-zero like Python 3's round() for typical positive values
// would actually be banker's rounding, but bash uses round() which is banker's.
// For non-negative aggregates we use Math.round (half-up) which matches the
// observed bash behavior for the values seen in iteration files. Documented
// deviation: when the fractional part is exactly .5 with an even integer part,
// Python rounds down (banker's) whereas Math.round rounds up. Token counts and
// costs computed from sums almost never hit exact .5 cases.
function pyRound(n: number, digits = 0): number {
  const m = Math.pow(10, digits);
  return Math.round(n * m) / m;
}

// Format a float to fixed decimals (matches Python f-string `{x:.2f}`).
function fmtFixed(n: number, digits: number): string {
  return n.toFixed(digits);
}

// Pad a string to a given width on the right (left-justify), mirrors Python `{x:<10}`.
function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

// ---- Aggregation ----

type Aggregated = {
  phase: string;
  iterationCount: number;
  iterations: IterationMetric[];
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
  totalCost: number;
  costMeasured: boolean;
  unmeasuredIterations: number;
  totalDuration: number;
  budgetLimit: number;
  budgetUsed: number;
  gatesPassed: number;
  gatesTotal: number;
  gateFailures: Record<string, number>;
  reviewsTotal: number;
  reviewsApproved: number;
  reviewsRevision: number;
};

function aggregate(loki: string): Aggregated {
  // Session state (orchestrator)
  let phase = "N/A";
  let iterationCount = 0;
  const orch = safeReadJson<{ currentPhase?: string; currentIteration?: number }>(
    join(loki, "state", "orchestrator.json"),
  );
  if (orch && typeof orch === "object") {
    if (typeof orch.currentPhase === "string") phase = orch.currentPhase;
    if (typeof orch.currentIteration === "number") iterationCount = orch.currentIteration;
  }

  // Per-iteration metrics
  const effDir = join(loki, "metrics", "efficiency");
  const iterPaths = listIterationFiles(effDir);
  const iterations: IterationMetric[] = [];
  for (const p of iterPaths) {
    const obj = safeReadJson<IterationMetric>(p);
    if (obj && typeof obj === "object") iterations.push(obj);
  }

  if (iterations.length > 0) {
    iterationCount = Math.max(iterationCount, iterations.filter((it) => !isGroupCostRecord(it)).length);
  }

  const unmeasuredIterations = iterations.filter((it) => it.tokens_measured === false).length;
  const totalInput = iterations.reduce((s, it) => s + (it.input_tokens ?? 0), 0);
  const totalOutput = iterations.reduce((s, it) => s + (it.output_tokens ?? 0), 0);
  const totalTokens = totalInput + totalOutput;
  const totalCost = iterations.reduce((s, it) => s + (it.cost_usd ?? 0), 0);
  const costMeasured = unmeasuredIterations === 0 && iterations.some((it) => it.cost_usd !== undefined && it.cost_usd !== null);
  const totalDuration = iterations.reduce((s, it) => s + (it.duration_seconds ?? 0), 0);

  // Budget
  let budgetLimit = 0;
  let budgetUsed = 0;
  const bd = safeReadJson<{ budget_limit?: number; budget_used?: number }>(
    join(loki, "metrics", "budget.json"),
  );
  if (bd && typeof bd === "object") {
    if (typeof bd.budget_limit === "number") budgetLimit = bd.budget_limit;
    if (typeof bd.budget_used === "number") budgetUsed = bd.budget_used;
  }

  // Quality gates
  let gatesPassed = 0;
  let gatesTotal = 0;
  const gates = safeReadJson<unknown>(join(loki, "state", "quality-gates.json"));
  if (gates && typeof gates === "object") {
    if (Array.isArray(gates)) {
      for (const g of gates as GateValue[]) {
        gatesTotal += 1;
        if (g === true) {
          gatesPassed += 1;
        } else if (g && typeof g === "object") {
          const obj = g as { passed?: unknown; status?: unknown };
          if (obj.passed === true || obj.status === "passed") gatesPassed += 1;
        }
      }
    } else {
      for (const v of Object.values(gates as Record<string, GateValue>)) {
        if (typeof v === "boolean") {
          gatesTotal += 1;
          if (v) gatesPassed += 1;
        } else if (v && typeof v === "object") {
          gatesTotal += 1;
          const obj = v as { passed?: unknown; status?: unknown };
          if (obj.passed === true || obj.status === "passed") gatesPassed += 1;
        }
      }
    }
  }

  // Gate failures
  let gateFailures: Record<string, number> = {};
  const gf = safeReadJson<unknown>(join(loki, "quality", "gate-failure-count.json"));
  if (gf && typeof gf === "object" && !Array.isArray(gf)) {
    // Coerce values to numbers, drop non-numeric entries to stay defensive.
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(gf as Record<string, unknown>)) {
      if (typeof v === "number") out[k] = v;
    }
    gateFailures = out;
  }

  // Code reviews
  let reviewsTotal = 0;
  let reviewsApproved = 0;
  let reviewsRevision = 0;
  const qDir = join(loki, "quality");
  if (isDir(qDir)) {
    let names: string[] = [];
    try {
      names = readdirSync(qDir);
    } catch {
      names = [];
    }
    for (const fname of names) {
      if (!fname.endsWith(".json") || fname === "gate-failure-count.json") continue;
      const rev = safeReadJson<ReviewFile>(join(qDir, fname));
      if (!rev || typeof rev !== "object") continue;
      const hasMarker = "verdict" in rev || "approved" in rev || "reviewers" in rev;
      if (!hasMarker) continue;
      reviewsTotal += 1;
      const verdict = (rev.verdict ?? "").toString().toLowerCase();
      if (rev.approved === true || ["approved", "approve", "pass"].includes(verdict)) {
        reviewsApproved += 1;
      } else if (["revision", "revise", "changes_requested", "reject"].includes(verdict)) {
        reviewsRevision += 1;
      }
    }
  }

  return {
    phase,
    iterationCount,
    iterations,
    totalInput,
    totalOutput,
    totalTokens,
    totalCost,
    costMeasured,
    unmeasuredIterations,
    totalDuration,
    budgetLimit,
    budgetUsed,
    gatesPassed,
    gatesTotal,
    gateFailures,
    reviewsTotal,
    reviewsApproved,
    reviewsRevision,
  };
}

// ---- Output renderers ----

function renderJson(a: Aggregated, showEfficiency: boolean): string {
  const ic = a.iterationCount;
  const json: StatsJson = {
    session: { iterations: ic, duration_seconds: a.totalDuration, phase: a.phase },
    tokens: {
      // FC-44: one unrecorded session makes the sums NOT RECORDED (null), never a partial total. Absent key on a complete run.
      input: a.unmeasuredIterations > 0 ? null : a.totalInput,
      output: a.unmeasuredIterations > 0 ? null : a.totalOutput,
      total: a.unmeasuredIterations > 0 ? null : a.totalTokens,
      cost_usd: a.unmeasuredIterations > 0 ? null : pyRound(a.totalCost, 2),
      ...(a.unmeasuredIterations > 0 ? { unmeasured_iterations: a.unmeasuredIterations } : {}),
    },
    quality: {
      gates_passed: a.gatesPassed,
      gates_total: a.gatesTotal,
      reviews_total: a.reviewsTotal,
      reviews_approved: a.reviewsApproved,
      reviews_revision: a.reviewsRevision,
      gate_failures: a.gateFailures,
    },
    efficiency: {
      avg_tokens_per_iteration: a.unmeasuredIterations > 0 ? null : ic > 0 ? pyRound(a.totalTokens / ic, 0) : 0,
      avg_cost_per_iteration: a.unmeasuredIterations > 0 ? null : ic > 0 ? pyRound(a.totalCost / ic, 2) : 0,
      avg_duration_per_iteration: ic > 0 ? pyRound(a.totalDuration / ic, 1) : 0,
    },
    budget: {
      used: pyRound(a.budgetUsed, 2),
      limit: a.budgetLimit,
      percent: a.budgetLimit > 0 ? pyRound((a.budgetUsed / a.budgetLimit) * 100, 1) : 0,
    },
  };
  if (showEfficiency) {
    json.iterations = a.iterations.map((it, i) => ({
      number: i + 1,
      input_tokens: it.tokens_measured === false ? null : (it.input_tokens ?? 0),
      output_tokens: it.tokens_measured === false ? null : (it.output_tokens ?? 0),
      cost_usd: it.tokens_measured === false ? null : pyRound(it.cost_usd ?? 0, 2),
      duration_seconds: it.duration_seconds ?? 0,
    }));
  }
  // Python's json.dumps preserves float-ness of values produced by round(x, n)
  // (e.g. 1280.0 -> "1280.0", 10.0 -> "10.0"). JS `JSON.stringify(10.0)` emits
  // `10`. Match Python by suffixing `.0` to integral floats in known
  // float-typed fields. Bash falls back to int 0 when the divisor is zero
  // (json.dumps emits `0`), so we skip the substitution in those cases.
  let out = JSON.stringify(json, null, 2);
  function forceFloat(field: string, when: boolean) {
    if (!when) return;
    const re = new RegExp(`("${field}": )(-?\\d+)(,?)$`, "m");
    out = out.replace(re, (_m, p1: string, p2: string, p3: string) => `${p1}${p2}.0${p3}`);
  }
  forceFloat("avg_duration_per_iteration", ic > 0 && Number.isInteger(json.efficiency.avg_duration_per_iteration));
  forceFloat("percent", a.budgetLimit > 0 && Number.isInteger(json.budget.percent));
  // tokens.cost_usd is `round(totalCost, 2)` -- always a float when iterations exist.
  forceFloat("cost_usd", ic > 0 && Number.isInteger(json.tokens.cost_usd));
  // Per-iteration cost_usd entries (when --efficiency): replace each integral one.
  if (showEfficiency) {
    out = out.replace(
      /("cost_usd": )(-?\d+)(,?)$/gm,
      (_m, p1: string, p2: string, p3: string) => `${p1}${p2}.0${p3}`,
    );
  }
  return out;
}

function renderText(a: Aggregated, showEfficiency: boolean): string {
  const lines: string[] = [];
  lines.push("Loki Mode Session Statistics");
  lines.push("============================");
  lines.push("");

  // Session
  lines.push("Session");
  lines.push(`  Iterations completed: ${a.iterationCount}`);
  lines.push(`  Duration: ${fmtDuration(a.totalDuration)}`);
  lines.push(`  Current phase: ${a.phase}`);
  lines.push("");

  // Token Usage
  lines.push("Token Usage");
  if (a.iterations.length > 0) {
    const unrec = a.unmeasuredIterations > 0 ? `NOT RECORDED (${a.unmeasuredIterations} of ${a.iterations.length} sessions have no usage)` : null;
    lines.push(`  Input tokens:  ${unrec ?? fmtNumber(a.totalInput)}`);
    lines.push(`  Output tokens: ${unrec ?? fmtNumber(a.totalOutput)}`);
    lines.push(`  Total tokens:  ${unrec ?? fmtNumber(a.totalTokens)}`);
    lines.push(a.costMeasured ? `  Estimated cost: $${fmtFixed(a.totalCost, 2)}` : "  Estimated cost: unmeasured");
  } else {
    lines.push("  N/A (no iteration metrics found)");
  }
  lines.push("");

  // Quality Gates
  lines.push("Quality Gates");
  if (a.gatesTotal > 0) {
    const pct = Math.round((a.gatesPassed / a.gatesTotal) * 100);
    lines.push(`  Gates passed: ${a.gatesPassed}/${a.gatesTotal} (${pct}%)`);
  } else {
    lines.push("  Gates passed: N/A");
  }
  if (a.reviewsTotal > 0) {
    const parts: string[] = [];
    if (a.reviewsApproved > 0) parts.push(`${a.reviewsApproved} approved`);
    if (a.reviewsRevision > 0) parts.push(`${a.reviewsRevision} revision requested`);
    const detail = parts.length > 0 ? parts.join(", ") : "N/A";
    lines.push(`  Code reviews: ${a.reviewsTotal} (${detail})`);
  }
  if (Object.keys(a.gateFailures).length > 0) {
    const failureParts = Object.entries(a.gateFailures)
      .filter(([, v]) => v > 0)
      .map(([k, v]) => `${k} (${v})`);
    if (failureParts.length > 0) {
      lines.push(`  Gate failures: ${failureParts.join(", ")}`);
    }
  }
  lines.push("");

  // Efficiency
  lines.push("Efficiency");
  if (a.iterationCount > 0 && a.iterations.length > 0) {
    const avgTokens = Math.round(a.totalTokens / a.iterationCount);
    const avgCost = a.totalCost / a.iterationCount;
    const avgDur = a.totalDuration / a.iterationCount;
    lines.push(`  Avg tokens/iteration: ${a.unmeasuredIterations > 0 ? "NOT RECORDED" : fmtNumber(avgTokens)}`);
    lines.push(a.unmeasuredIterations > 0 ? "  Avg cost/iteration: NOT RECORDED" : `  Avg cost/iteration: $${fmtFixed(avgCost, 2)}`);
    lines.push(`  Avg duration/iteration: ${fmtDuration(avgDur)}`);
  } else {
    lines.push("  N/A (no iteration metrics found)");
  }
  lines.push("");

  // Budget
  lines.push("Budget");
  if (a.budgetLimit > 0) {
    // Python prints round(x, 1) as a float repr (e.g. 4.0 -> "4.0", 12.5 -> "12.5").
    const pctNum = pyRound((a.budgetUsed / a.budgetLimit) * 100, 1);
    const pct = Number.isInteger(pctNum) ? `${pctNum}.0` : `${pctNum}`;
    lines.push(
      `  Used: $${fmtFixed(a.budgetUsed, 2)} / $${fmtFixed(a.budgetLimit, 2)} (${pct}%)`,
    );
  } else if (a.budgetUsed > 0) {
    lines.push(`  Used: $${fmtFixed(a.budgetUsed, 2)} (no limit set)`);
  } else {
    lines.push("  N/A");
  }

  // Per-iteration breakdown
  if (showEfficiency && a.iterations.length > 0) {
    lines.push("");
    lines.push("Per-Iteration Breakdown");
    a.iterations.forEach((it, idx) => {
      const i = idx + 1;
      const unm = it.tokens_measured === false;
      const inp = padRight(unm ? "NOT RECORDED" : fmtNumber(it.input_tokens ?? 0), 10);
      const out = padRight(unm ? "NOT RECORDED" : fmtNumber(it.output_tokens ?? 0), 10);
      const cost = it.cost_usd ?? 0;
      const dur = fmtDuration(it.duration_seconds ?? 0);
      const idxStr = padRight(`${i}`, 3);
      lines.push(
        `  #${idxStr} input: ${inp} output: ${out} cost: ${unm ? "NOT RECORDED" : `$${fmtFixed(cost, 2)}`}  time: ${dur}`,
      );
    });
  }

  return lines.join("\n");
}

// ---- Outcomes (L002): engine10 runs, read from .loki/runs/<id>/events.jsonl ----
//
// Each run goes through the control plane's own projection (runs.ts projectRun)
// and metrics (routes/stats.ts computeOutcomes), so these numbers equal what
// GET /v1/stats/outcomes reports for the same runs.

type Outcome = ReturnType<typeof computeOutcomes>;
type LocalRun = ReturnType<typeof projectRun> & { labelVersion: number };

function localRuns(loki: string, since: string | null): LocalRun[] {
  const dir = join(loki, "runs");
  if (!isDir(dir)) return [];
  const out: LocalRun[] = [];
  for (const id of readdirSync(dir).sort()) {
    const evs = readEvents(join(dir, id, "events.jsonl"));
    if (evs.length === 0) continue;
    const row = projectRun(evs, "local", id);
    if (since === null || (row.startedAt !== null && row.startedAt >= since)) out.push({ ...row, labelVersion: labelVersionOf(evs.find((e) => e.type === "run.started")?.data) });
  }
  return out;
}

const nm = "not measured";
const fmtPct = (v: number | null): string => (v === null ? nm : `${(v * 100).toFixed(1)}%`);
const fmtNum = (v: number | null, unit = ""): string => (v === null ? nm : `${v}${unit}`);

function outcomeLines(o: Outcome, indent: string): string[] {
  const c = o.cost_per_verified_usd, w = o.wall_s.all;
  const row = (k: string, v: string, n: string) => `${indent}${padRight(k, 24)}${padRight(v, 22)}${n}`;
  const lines = [
    row("Cost per VERIFIED run", c.value === null ? nm : `$${c.value}`, `n=${c.n} verified priced runs (${c.priced_runs} priced, ${c.unpriced_runs} unpriced)`),
    row("First-pass rate", fmtPct(o.first_pass_rate.value), `n=${o.first_pass_rate.n} verifiable runs`),
    row("Sessions p50 / p90", o.sessions.n ? `${o.sessions.p50} / ${o.sessions.p90}` : nm, `n=${o.sessions.n}`),
    row("Fix rounds", o.fix_rounds.n ? `${o.fix_rounds.total} (mean ${o.fix_rounds.mean})` : nm, `n=${o.fix_rounds.n}`),
    row("Escalations", o.escalations.n ? `${o.escalations.total} (mean ${o.escalations.mean})` : nm, `n=${o.escalations.n}`),
    row("Cache-read share", fmtPct(o.cache_read_share.value), `n=${o.cache_read_share.n}`),
    row("Wall time p50 / p95", w.n ? `${fmtNum(w.p50, "s")} / ${fmtNum(w.p95, "s")}` : nm, `n=${w.n}`),
  ];
  for (const [size, s] of Object.entries(o.wall_s.by_size)) lines.push(row(`  ${size}`, `${fmtNum(s.p50, "s")} / ${fmtNum(s.p95, "s")}`, `n=${s.n}`));
  if (o.runs_tampered) lines.push(`${indent}${o.runs_tampered} tampered run(s) count only as failures.`);
  return lines;
}

function renderOutcomes(rows: LocalRun[], json: boolean, loki: string): string {
  const report = outcomesReport(rows);
  const cr = contextRecallMedian(join(loki, "runs")); // L022: how often the brief named the files the run changed
  const qa = quoteAccuracy(join(loki, "runs")); // FR09: how accurate the start-line quote was
  if (json) {
    const runs = rows.map((r) => ({
      run_id: r.runId, origin_repo: r.originRepo, status: r.endedAt ? "completed" : "running",
      verdict: effectiveVerdict({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1 }),
      size: r.size, sessions: r.totalSessions, fix_rounds: r.fixRounds, escalations: r.escalations,
      input_tokens: r.inputTokens, cache_read_tokens: r.cacheReadTokens, cache_creation_tokens: r.cacheCreationTokens, cache_read_share: cacheReadShare(r),
      cost_usd: r.costUsd, wall_s: r.wallS,
    }));
    return JSON.stringify({ source: "events.jsonl", runs_total: rows.length, ...report, context_recall: { median: cr.median, n: cr.n, last_sealed_runs: cr.runs_considered }, quote_accuracy: qa, runs }, null, 2);
  }
  const lines = [`${BOLD}Loki Mode -- run outcomes${NC} (${rows.length} runs, ${report.runs_finished} finished, from .loki/runs/*/events.jsonl)`, ""];
  lines.push(...outcomeLines(report, "  "));
  lines.push(`  ${padRight("Context recall (median)", 24)}${padRight(cr.median === null ? nm : `${(cr.median * 100).toFixed(1)}%`, 22)}n=${cr.n} of the last ${cr.runs_considered} sealed runs`);
  lines.push(`  ${padRight("Quote accuracy", 24)}${padRight(qa.n === 0 ? nm : `${qa.within_range} of ${qa.n} in range, median error ${Math.round((qa.median_abs_pct_error ?? 0) * 100)}%`, 22)}n=${qa.n} of the last 50 sealed runs`);
  const apart = "by_label_version" in report ? Object.entries(report.by_label_version ?? {}).sort(([a], [b]) => Number(b) - Number(a)).slice(1) : [];
  for (const [v, o] of apart) lines.push(`  Counted apart, ${labelVersionWords(Number(v))}: ${o.runs_finished} finished, cost per VERIFIED run ${o.cost_per_verified_usd.value === null ? nm : `$${o.cost_per_verified_usd.value}`}`);
  const repos = Object.entries(report.by_repo);
  if (repos.length > 1) for (const [repo, o] of repos) lines.push("", `${BOLD}${repo}${NC}`, ...outcomeLines(o, "  "));
  return lines.join("\n");
}

// ---- Entry point ----

export type StatsResult = {
  exitCode: number;
  stdout: string;
  stderr?: string;
};

const STATS_HELP = [
  `${BOLD}Loki Mode -- session statistics${NC}`,
  "",
  "Usage: loki stats [options]",
  "",
  "Prints session-level statistics: tasks completed, iterations,",
  "tokens used, cost, council votes, gate verdicts.",
  "",
  "Options:",
  "  --json          JSON output (machine-readable)",
  "  --efficiency    Include cost/token efficiency breakdown",
  "  --outcomes      Outcomes of this repo's runs (.loki/runs): cost per VERIFIED run,",
  "                  first-pass rate, sessions, fix rounds, escalations, cache-read",
  "                  share, wall time percentiles, median context recall and quote accuracy",
  "                  (how often the start-line cost quote held, last 50 sealed runs), each with its n",
  "  --since <ISO>   With --outcomes: only runs started at or after this date",
  "  --metering      Usage per organisation, team, repository or Change for one UTC period, read from",
  "                  the Control Plane (owner token): runs, dollars (empty and \"not priced\" when any run",
  "                  is unpriced), tokens, sessions, measured share, runs started unmetered. CSV, or --json.",
  "                  --by org|team|repo|change (default org), --period day|week|month (default month),",
  "                  --at <ISO> (default now), or --since <ISO> --until <ISO>",
  "  --help, -h      Show this help and exit",
  "",
  "See also: loki kpis, loki status",
].join("\n");

export function computeStats(argv: readonly string[]): StatsResult {
  let showJson = false;
  let showEfficiency = false;
  let showOutcomes = false;
  let since: string | null = null;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return { exitCode: 0, stdout: STATS_HELP };
    }
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") showJson = true;
    else if (arg === "--efficiency") showEfficiency = true;
    else if (arg === "--outcomes") showOutcomes = true;
    else if (arg === "--since" || arg.startsWith("--since=")) {
      const v = arg === "--since" ? argv[++i] : arg.slice("--since=".length);
      if (v === undefined || !/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(Date.parse(v))) {
        return { exitCode: 2, stdout: "", stderr: "--since needs an ISO date or timestamp (see: loki stats --help)" };
      }
      since = new Date(v).toISOString();
    } else {
      return {
        exitCode: 2,
        stdout: "",
        stderr: `Unknown option: ${arg} (see: loki stats --help)`,
      };
    }
  }

  if (since !== null && !showOutcomes) {
    return { exitCode: 2, stdout: "", stderr: "--since works with --outcomes (see: loki stats --help)" };
  }
  const loki = lokiDir();
  if (showOutcomes) return { exitCode: 0, stdout: renderOutcomes(localRuns(loki, since), showJson, loki) };
  if (!isDir(loki)) {
    if (showJson) {
      return { exitCode: 0, stdout: '{"error": "No active session"}' };
    }
    const msg = `${YELLOW}No active session found.${NC}\nStart a session with: loki start <prd>`;
    return { exitCode: 0, stdout: msg };
  }

  const a = aggregate(loki);
  const out = showJson ? renderJson(a, showEfficiency) : renderText(a, showEfficiency);
  return { exitCode: 0, stdout: out };
}

/** B3 metering: `loki stats --metering [--by org|team|repo|change] [--period day|week|month] [--at ISO | --since ISO --until ISO] [--json]`.
 *  Reads GET /v1/cost/metering from the Control Plane (LOKI_CONTROL_URL, else a running local one; the owner token from hubHeaders) and
 *  prints its CSV (default) or JSON. The figures are the server's; nothing is computed here. Exit 0, 1 when the server cannot answer, 2 usage. */
export async function runMetering(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<StatsResult> {
  const q = new URLSearchParams(); let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, key = ({ "--by": "by", "--period": "period", "--at": "at", "--since": "since", "--until": "until" } as Record<string, string>)[a];
    if (a === "--metering") continue;
    if (a === "--json") { json = true; continue; }
    if (a === "--csv") continue;
    if (key && argv[i + 1] !== undefined) { q.set(key, argv[++i]!); continue; }
    return { exitCode: 2, stdout: "", stderr: `${key ? `${a} needs a value` : `Unknown option with --metering: ${a}`} (see: loki stats --help)` };
  }
  if (!json) q.set("format", "csv");
  let url: string | null = env.LOKI_CONTROL_URL ? hubUrl(env, env.LOKI_CONTROL_URL) : null;
  if (!url) { try { url = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { url = null; } }
  if (!url) return { exitCode: 1, stdout: "", stderr: "loki stats --metering: no Control Plane is reachable (set LOKI_CONTROL_URL or run `loki control serve`)" };
  try {
    const r = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/cost/metering?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(15000) });
    const body = await r.text();
    if (!r.ok) return { exitCode: r.status === 400 ? 2 : 1, stdout: "", stderr: `loki stats --metering: the Control Plane answered ${r.status}: ${body.slice(0, 300)}` };
    return { exitCode: 0, stdout: body.replace(/\n$/, "") };
  } catch (e) { return { exitCode: 1, stdout: "", stderr: `loki stats --metering: the Control Plane did not answer (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` }; }
}

export async function runStats(argv: readonly string[]): Promise<number> {
  if (argv.includes("--metering") && !argv.some((a) => a === "--help" || a === "-h")) { const m = await runMetering(argv); if (m.stdout) console.log(m.stdout); if (m.stderr) console.error(m.stderr); return m.exitCode; } // B3: no deprecation pointer (no report session form)
  // CLI consolidation (Phase A): `stats` is a deprecated alias of
  // `report session`. `stats` is Bun-native, so the deprecation pointer must
  // fire here to stay identical with the bash route (autonomy/loki `stats)`
  // arm). `report` is bash-only, so `report session` never reaches Bun --
  // emitting on the bare `stats` token cannot double-fire. Suppressed under
  // --json/-q/--quiet by the shared helper. `stats --outcomes` has no
  // `report session` form (that is the legacy session panel), so it prints no pointer.
  const { emitDeprecatedAlias } = await import("../util/deprecated_alias.ts");
  if (!argv.includes("--outcomes")) emitDeprecatedAlias("stats", "report session", argv);
  const r = computeStats(argv);
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  return r.exitCode;
}
