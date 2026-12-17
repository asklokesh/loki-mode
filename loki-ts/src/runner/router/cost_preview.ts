// 11.3.0 T1: cost preview. The estimate is read from the existing per-repo, per-shape run history
// (runner/router/history_store.ts); nothing here estimates from the task text or the repo's file
// names (Engine Law L0), except the engine's own size class (COST-SIZE below). No usable history prints "NOT AVAILABLE (<reason>)", never a number.
// RM9: a median is quoted only from finished runs that ran the same steps (the pipeline). The key is the engine's
// own decision, never the task text: the road supervisor.ts runRoad decided once at start (runRoad reads the task
// only inside the engine, as it always did) plus the sessions the configuration starts (the author, and the proof
// writer when implement.ts takes the thin route). A row records the key as observed at seal from the run's own
// session.started events. Under three matching rows the line says so and gives a range, never a median.
// LOKI_COST_PIPELINE_KEY=0 restores the shape-only estimate.
// COST-SIZE: the one exception to L0 is the engine's own size class, never a keyword guess: an issue that features/decompose.ts deliverables() sizes
// large (the same rule plan.ts sizes the run with, no model call) is quoted from the finished large runs of this repository, else at LARGE_ISSUE_FACTOR
// times the quote, and the line says "large issue" (sizeForIssue, applySize).
// Off with LOKI_COST_PREVIEW=0: no start-line text, no receipt block, no history append.
import { repoKey } from "../../engine10/cache.ts";
import { resolveModel } from "../../engine10/session.ts";
import { appendRunOutcome, readRunHistory, shapeKeyForRepo, WALL_KIND, type RunOutcome } from "./history.ts";
import { readOriginUrl } from "../../util/engine_origin.ts";
import { resolveRunProvider } from "../state.ts";
import { REMOVED_PROVIDERS, VALID_PROVIDERS, unsupportedProviderMessage } from "../types.ts";
import { PROVIDER_DEFAULT_MODEL, roleModel } from "../../util/claude_model.ts";
import { thinRoute } from "../../e10ext/context.ts"; import { WORK_ROAD_ENV } from "../../engine10/types.ts";
import { patchEnabled } from "../../features/patch_protocol.ts";
import { proofRerunOn } from "../../engine10/proof_rerun.ts";
import { routerActive } from "./unit_model.ts";
import { presetExecutor, routerPreset } from "./flag.ts";
import { deliverables } from "../../features/decompose.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MIN_RUNS = 3;
const WINDOW = 20;
export const NOT_RECORDED = "NOT RECORDED";

export interface Estimate { shape: string; runs: number; pipeline?: string; usd: [number, number]; usd_mid?: number; wall_s: [number, number] | null; wall_mid_s?: number | null } // wall_s null = no prior run carries a reconciled total (old history is ignored for time)
export interface Prior { usd: [number, number]; usd_mid: number; wall_s: [number, number]; wall_mid_s: number; tier: string; size_class: string }
/** RM9: what the finished runs of a shape cost when fewer than MIN_RUNS of them ran this pipeline. thin = rows of this pipeline (matched 1 or 2); other = rows of the shape that ran other steps (matched 0). Neither carries a median. */
export interface PipelineBand { pipeline: string; matched: number; runs: number; shape: string; usd: [number, number]; wall_s: [number, number] | null }
/** COST-SIZE: the size the quote assumed. history: from `runs` finished runs of that size here; factor: the unsized quote times LARGE_ISSUE_FACTOR. */
export interface SizedAs { size: "large"; why: string; basis: "history" | "factor"; runs?: number; factor?: [number, number]; usual?: string; of?: [number, number] /* a batch quote: [large issues, issues] */ }
export type EstimateResult = ({ ok: true; est: Estimate } | { ok: false; reason: string; prior?: Prior; thin?: PipelineBand; other?: PipelineBand }) & { sized?: SizedAs };
export type Env = Record<string, string | undefined>;

export const previewOn = (env: Env): boolean => env["LOKI_COST_PREVIEW"] !== "0";

export interface PriorOpts { model?: string; env?: Env; pipeline?: string }

/** RM9: LOKI_COST_PIPELINE_KEY=0 restores the shape-only estimate. */
export const pipelineKeyOn = (env: Env): boolean => env["LOKI_COST_PIPELINE_KEY"] !== "0";

/**
 * RM9: the key of the run about to start, pure over the road and the configuration. "<road>: author" plus " + proof writer" exactly when
 * implement.ts (the `thin` gate) starts the prove session: thinRoute (claude, an issue or a text task on the work road with acceptance lines, no plan, not Haiku,
 * LOKI_E10_THIN_WRAP) and no router
 * and no patch call and the proof re-run on. A dev role pin is the model thinRoute sees and lifts the router (implement.ts `routed`).
 * tests/min/outcome-metrics.sh compares this to the gate text in implement.ts for every switch combination.
 */
export function pipelineKey(road: string, provider: string, model: string | undefined, env: Env): string {
  const devPin = roleModel("dev", env as NodeJS.ProcessEnv, provider), routed = routerActive(env) && !devPin;
  const roadEnv = (road === "work" ? { ...env, [WORK_ROAD_ENV]: "1" } : env) as NodeJS.ProcessEnv; // RELEASE A: the work road is a text task the supervisor marks with WORK_ROAD_ENV
  const proofWriter = thinRoute(provider, road === "work" ? "text" : road, 1, null, devPin ?? model, roadEnv) && !routed && !patchEnabled(env as NodeJS.ProcessEnv) && proofRerunOn(env as NodeJS.ProcessEnv);
  return `${road}: author${proofWriter ? " + proof writer" : ""}`;
}

/** RM9: the key a finished run actually ran, from its own session.started events (stage implement = author, stage prove = proof writer). undefined when the events are unreadable or show no author session: such a row never counts. */
export function observedPipeline(road: string | undefined, eventsPath: string): string | undefined {
  if (!road) return undefined;
  let author = false, prover = false;
  try {
    for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
      if (!line.includes('"session.started"')) continue;
      try { const e = JSON.parse(line) as { type?: unknown; stage?: unknown }; if (e.type === "session.started") { if (e.stage === "implement") author = true; else if (e.stage === "prove") prover = true; } } catch { /* not a JSON line */ }
    }
  } catch { return undefined; }
  return author ? `${road}: author${prover ? " + proof writer" : ""}` : undefined;
}

// First-run prior, used only when a shape has no usable history. Keyed by the h2h config the run most resembles; the
// class is never read from task wording. Every number is the nearest-rank p10 / p50 / p90 (sorted[round(p*(n-1))]) of
// cost_usd and seconds over the rows of that config in the committed citable benchmark files below (every outcome
// counted, cost_usd and seconds > 0). tests/min/outcome-metrics.sh recomputes them from these exact files.
export const PRIOR_SOURCES: Record<string, string[]> = {
  "loki-default": ["2026-11-01-e13f3dd72-hard.json"],
  "loki-haiku": ["2026-11-01-e13f3dd72-hard.json", "2026-11-02-0aed07b0f.json", "2026-11-02-4713c5e5b.json", "2026-11-02-5063feb95-replay.json", "2026-11-02-5063feb95.json", "2026-11-02-52904268a-replay.json", "2026-11-02-52904268a.json", "2026-11-02-78fa98c9f.json", "2026-11-02-adf20d7ff.json", "2026-11-04-0972a4f97.json"],
  "loki-haiku-flag": ["2026-11-02-haiku-wall-916ddc95a.json", "2026-11-03-haiku-wall-ae30e6efb.json"],
  "loki-sonnet": ["2026-11-01-e13f3dd72-hard.json"],
  "loki-opus": ["2026-11-01-e13f3dd72-hard.json"],
};
export const PRIOR: Record<"loki-default" | "loki-haiku" | "loki-haiku-flag" | "loki-sonnet" | "loki-opus", { usd: [number, number]; usd_mid: number; wall_s: [number, number]; wall_mid_s: number; n: number }> = {
  "loki-default": { usd: [0.119, 0.394], usd_mid: 0.194, wall_s: [55, 308], wall_mid_s: 82, n: 24 },
  "loki-haiku": { usd: [0.003, 0.032], usd_mid: 0.007, wall_s: [17, 169], wall_mid_s: 31, n: 368 },
  "loki-haiku-flag": { usd: [0.002, 0.035], usd_mid: 0.006, wall_s: [15, 157], wall_mid_s: 26, n: 96 },
  "loki-sonnet": { usd: [0.07, 0.222], usd_mid: 0.149, wall_s: [37, 288], wall_mid_s: 64, n: 24 },
  "loki-opus": { usd: [0.126, 0.411], usd_mid: 0.209, wall_s: [55, 363], wall_mid_s: 84, n: 24 },
};

/** The benchmark config a run is quoted against: the router preset executor, else the provider-default model, else the model family; null when none applies. */
export function quoteConfig(model: string | undefined, env: Env): keyof typeof PRIOR | null {
  if (routerPreset(env) && /haiku/i.test(presetExecutor(env).model)) return "loki-haiku-flag";
  if (model === PROVIDER_DEFAULT_MODEL) return "loki-default";
  return /haiku/i.test(model ?? "") ? "loki-haiku" : /sonnet/i.test(model ?? "") ? "loki-sonnet" : /opus/i.test(model ?? "") ? "loki-opus" : null;
}

export function priorFor(model: string | undefined, env: Env = {}): Prior | null {
  const config = quoteConfig(model, env);
  if (!config) return null;
  const p = PRIOR[config];
  return { usd: [p.usd[0], p.usd[1]], usd_mid: p.usd_mid, wall_s: [p.wall_s[0], p.wall_s[1]], wall_mid_s: p.wall_mid_s, tier: config, size_class: "unplanned" };
}

export function estimateFor(repoDir: string, cacheRoot?: string, opts?: PriorOpts): EstimateResult {
  const key = repoKey(readOriginUrl(repoDir), repoDir);
  // A caller that does not know the road (loki estimate, the issues epic) is quoted for the pipeline this repository ran last, and the line names it.
  const pipeline = opts?.pipeline ?? [...readRunHistory(key, cacheRoot)].reverse().find((r) => r.pipeline !== undefined)?.pipeline;
  return estimateFromHistory(shapeKeyForRepo(repoDir), key, cacheRoot, { ...opts, ...(pipeline !== undefined ? { pipeline } : {}) });
}

export function estimateFromHistory(shape: string | null, key: string, cacheRoot?: string, opts?: PriorOpts): EstimateResult {
  const withPrior = (reason: string): EstimateResult => {
    const prior = opts?.env?.["LOKI_COST_PRIOR"] === "0" ? null : priorFor(opts?.model, opts?.env ?? {});
    return prior ? { ok: false, reason, prior } : { ok: false, reason };
  };
  if (shape === null) return withPrior("no project shape recorded for this repo");
  const finished = readRunHistory(key, cacheRoot).filter((r) => r.shape === shape && (r.verdict === "pass" || r.verdict === "not_proven")); // every finished run of the shape, not only the ones that went well
  const keyed = pipelineKeyOn(opts?.env ?? {}), pipeline = opts?.pipeline;
  const runs = (keyed ? finished.filter((r) => pipeline !== undefined && r.pipeline === pipeline) : finished).slice(-WINDOW); // RM9: only rows that ran the same steps count; a row without the field never does
  if (runs.length < MIN_RUNS) {
    if (keyed && finished.length > 0) { // RM9: rows exist, but too few ran this pipeline: say what is known, never the benchmark prior
      const band = (rs: RunOutcome[], matched: number): PipelineBand => { const w = rs.filter((r) => r.wallKind === WALL_KIND).map((r) => r.wallS), u = rs.map((r) => r.usd); return { pipeline: pipeline ?? "unknown", matched, runs: rs.length, shape, usd: [Math.min(...u), Math.max(...u)], wall_s: w.length > 0 ? [Math.min(...w), Math.max(...w)] : null }; };
      return runs.length > 0
        ? { ok: false, reason: `${runs.length} of ${MIN_RUNS} finished runs of this pipeline`, thin: band(runs, runs.length) }
        : { ok: false, reason: `0 of ${MIN_RUNS} finished runs of this pipeline`, other: band(finished.slice(-WINDOW), 0) };
    }
    return withPrior(`${runs.length} finished run${runs.length === 1 ? "" : "s"} for shape ${shape}, need ${MIN_RUNS}`);
  }
  const usd = runs.map((r) => r.usd), wall = runs.filter((r) => r.wallKind === WALL_KIND).map((r) => r.wallS);
  return { ok: true, est: { shape, runs: runs.length, ...(keyed && pipeline !== undefined ? { pipeline } : {}), usd: [Math.min(...usd), Math.max(...usd)], usd_mid: median(usd), wall_s: wall.length > 0 ? [Math.min(...wall), Math.max(...wall)] : null, wall_mid_s: wall.length > 0 ? median(wall) : null } };
}

const median = (v: number[]): number => { const a = [...v].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2; };
const fmtUsd = (v: number): string => (v < 0.005 ? "<$0.01" : `$${v.toFixed(2)}`);
const minOf = (s: number): number => Math.max(1, Math.round(s / 60));
/** #760 (a): a range whose high end is more than WIDE_RANGE times its low end tells the reader nothing ("range 1-999 min"): the range is dropped and the
 *  line says it is too wide; the median stays. Minutes only: a wide dollar range still says how far a run can cost (the cap warning reads its high end). */
export const WIDE_RANGE = 10;
const tooWide = (lo: number, hi: number, floor: number): boolean => hi > WIDE_RANGE * Math.max(lo, floor);
const timeClause = (mid: number, lo: number, hi: number): string => tooWide(minOf(lo), minOf(hi), 1) ? `about ${minOf(mid)} min (range too wide to quote)` : `about ${minOf(mid)} min (range ${minOf(lo)}-${minOf(hi)} min)`;


/** COST-SIZE: the multiplier on a quote for a large issue when this repository has fewer than MIN_RUNS finished large runs: the range is
 *  [low, high] times the quote's middle and the new middle is mid times it. Measured, n=2 (one large issue, Sonnet, quoted about $2.03 with no
 *  size): v11.212.0 cost $9.95 (4.9x), an older build $14.79 (7.3x). The repository's own finished large runs replace it once there are MIN_RUNS. */
export const LARGE_ISSUE_FACTOR = { low: 4.5, mid: 6, high: 7.5 } as const;
export interface IssueSize { size: "large"; why: string }
/** COST-SIZE: the size class of an issue before any spend, from the issue's own text and labels by the rule the run sizes with (features/decompose.ts
 *  deliverables: structure or an epic label; startIssueEpic reads it the same way). null when that rule does not say large. Pure, no model call. */
export function sizeForIssue(title: string, body: string, labels: readonly string[]): IssueSize | null {
  const d = deliverables([title, body].filter(Boolean).join("\n\n"), labels);
  return d.large ? { size: "large", why: d.reason } : null;
}
const scaleMid = (mid: number): { usd: [number, number]; usd_mid: number } => ({ usd: [mid * LARGE_ISSUE_FACTOR.low, mid * LARGE_ISSUE_FACTOR.high], usd_mid: mid * LARGE_ISSUE_FACTOR.mid });
const scaleBand = (b: PipelineBand): PipelineBand => ({ ...b, usd: [b.usd[0] * LARGE_ISSUE_FACTOR.low, b.usd[1] * LARGE_ISSUE_FACTOR.high] });
/** COST-SIZE: the quote for a task of this size: from the finished runs of that size here when there are MIN_RUNS (rows from rowsFromReceipts), else
 *  the given quote times LARGE_ISSUE_FACTOR, which keeps the unsized line it was made from. An unsized task, or a quote already sized, is returned as is. */
export function applySize(r: EstimateResult, sz: IssueSize | null, rows: readonly SizedRow[]): EstimateResult {
  if (!sz || r.sized) return r;
  const same = rows.filter((x) => x.size === sz.size);
  if (same.length >= MIN_RUNS) {
    const usd = same.map((x) => x.usd), wall = same.map((x) => x.wallS);
    return { ok: true, est: { shape: `${sz.size} issue`, runs: same.length, usd: [Math.min(...usd), Math.max(...usd)], usd_mid: median(usd), wall_s: [Math.min(...wall), Math.max(...wall)], wall_mid_s: median(wall) }, sized: { ...sz, basis: "history", runs: same.length } };
  }
  const sized: SizedAs = { ...sz, basis: "factor", factor: [LARGE_ISSUE_FACTOR.low, LARGE_ISSUE_FACTOR.high], usual: startBase(r).slice(UNSIZED_LEAD.length) };
  if (r.ok) return { ok: true, est: { ...r.est, ...scaleMid(r.est.usd_mid ?? (r.est.usd[0] + r.est.usd[1]) / 2) }, sized };
  const { sized: _s, ...rest } = r;
  return { ...rest, ...(r.prior ? { prior: { ...r.prior, ...scaleMid(r.prior.usd_mid) } } : {}), ...(r.thin ? { thin: scaleBand(r.thin) } : {}), ...(r.other ? { other: scaleBand(r.other) } : {}), sized };
}
const UNSIZED_LEAD = "estimate: ";
/** COST-SIZE: the start line of a sized quote names the size in plain words, and a multiplied quote says by how much and what it multiplied. */
function sizedBase(r: EstimateResult, s: SizedAs): string {
  if (s.of && s.of[1] > 1) { const u = r.ok ? r.est : r.prior; if (u) return `estimate per issue, ${s.of[0]} of ${s.of[1]} issues large (each large one quoted ${s.basis === "history" ? "from finished large runs here" : `at ${s.factor?.[0]}x-${s.factor?.[1]}x the usual quote`}): about ${fmtUsd(u.usd_mid ?? u.usd[0])} (range ${fmtUsd(u.usd[0])}-${fmtUsd(u.usd[1])}), time not estimated; usual run: ${s.usual ?? "NOT RECORDED"}`; }
  if (s.basis === "history" && r.ok) { const e = r.est; return `estimate for a ${s.size} issue: about ${fmtUsd(e.usd_mid ?? e.usd[0])} (range ${fmtUsd(e.usd[0])}-${fmtUsd(e.usd[1])}), ${e.wall_s ? timeClause(e.wall_mid_s ?? e.wall_s[0], e.wall_s[0], e.wall_s[1]) : "time NOT RECORDED"}, from ${s.runs} finished ${s.size} runs in this repository`; }
  const usual = s.usual ?? "NOT RECORDED", f = `${s.factor?.[0]}x-${s.factor?.[1]}x`;
  const usd = r.ok ? r.est : r.prior ? r.prior : null, band = !r.ok ? r.thin ?? r.other : undefined;
  if (usd) return `estimate for a ${s.size} issue: about ${fmtUsd(usd.usd_mid ?? usd.usd[0])} (range ${fmtUsd(usd.usd[0])}-${fmtUsd(usd.usd[1])}), ${f} the quote for a usual run here, time not estimated; usual run: ${usual}`;
  if (band) return `estimate for a ${s.size} issue: no median, ${fmtUsd(band.usd[0])}-${fmtUsd(band.usd[1])} (${f} the runs below), time not estimated; usual run: ${usual}`;
  return `estimate for a ${s.size} issue: ${usual}`;
}
export function startText(r: EstimateResult, capUsd = 0): string {
  const base = startBase(r), high = r.ok ? r.est.usd[1] : r.thin ? r.thin.usd[1] : r.other ? undefined : r.prior?.usd[1]; // RM9: a range warns only when it comes from matching rows
  return capUsd > 0 && high !== undefined && high > capUsd ? `${base}; WARNING estimate high $${high.toFixed(2)} exceeds cap $${capUsd.toFixed(2)}` : base;
}

/** Why the benchmark prior was quoted, short enough for a header line (PR-BASE: at most 130 characters): the count of this shape's finished runs, or the reason as is. */
const priorWhy = (reason: string): string => { const m = /^(\d+) finished runs? for shape .+, need (\d+)$/.exec(reason); return m ? `${m[1]} of ${m[2]} runs of this shape here` : reason === "no project shape recorded for this repo" ? "no project shape here" : reason; };
const bandTime = (b: PipelineBand): string => (b.wall_s ? (tooWide(minOf(b.wall_s[0]), minOf(b.wall_s[1]), 1) ? "minutes range too wide to quote" : `${minOf(b.wall_s[0])}-${minOf(b.wall_s[1])} min`) : "time NOT RECORDED");

function startBase(r: EstimateResult): string {
  if (r.sized) return sizedBase(r, r.sized);
  if (!r.ok && r.thin) { const b = r.thin; return `estimate: no median yet, ${b.matched} of ${MIN_RUNS} finished runs of this pipeline (${b.pipeline}): ${fmtUsd(b.usd[0])}-${fmtUsd(b.usd[1])}, ${bandTime(b)}`; }
  if (!r.ok && r.other) { const b = r.other; return `estimate: NOT AVAILABLE for this pipeline (${b.pipeline}): 0 of ${MIN_RUNS} finished runs; ${b.runs} earlier run${b.runs === 1 ? "" : "s"} of shape ${b.shape} ran other steps and cost ${fmtUsd(b.usd[0])}-${fmtUsd(b.usd[1])}, ${bandTime(b)}`; }
  if (!r.ok && r.prior) { const p = r.prior; return `estimate: about ${fmtUsd(p.usd_mid)} (range ${fmtUsd(p.usd[0])}-${fmtUsd(p.usd[1])}), ${timeClause(p.wall_mid_s, p.wall_s[0], p.wall_s[1])}, prior (${p.tier}): ${priorWhy(r.reason)}`; } // #694: a prior says it is one and what history it found, never "first run in this repo"
  if (!r.ok) return `estimate: NOT AVAILABLE (${r.reason})`;
  const { est: e } = r, mid = e.usd_mid ?? (e.usd[0] + e.usd[1]) / 2;
  const time = e.wall_s ? timeClause(e.wall_mid_s ?? (e.wall_s[0] + e.wall_s[1]) / 2, e.wall_s[0], e.wall_s[1]) : "time NOT RECORDED";
  return `estimate: about ${fmtUsd(mid)} (range ${fmtUsd(e.usd[0])}-${fmtUsd(e.usd[1])}), ${time}, from ${e.runs} finished runs of ${e.pipeline !== undefined ? `this pipeline (${e.pipeline}) and ` : ""}shape ${e.shape}`;
}

/** The estimate as carried from the supervisor to the sealing worker, or null when the preview is off. */
export function encodeEstimate(env: Env, repoDir: string, cacheRoot?: string, model?: string, run?: { road: string; provider: string }, issue?: { title: string; body: string; labels: readonly string[] }): string | null {
  if (!previewOn(env)) return null;
  const pipeline = run ? pipelineKey(run.road, run.provider, model, env) : undefined; // RM9: the road travels with the estimate so seal can record the row's key
  const est = estimateFor(repoDir, cacheRoot, { model, env, ...(pipeline !== undefined ? { pipeline } : {}) });
  return JSON.stringify({ ...issueEstimate(est, repoDir, issue), ...(run ? { road: run.road } : {}) });
}
/** COST-SIZE: the per-issue quote of a batch (loki issues run): each issue quoted at its own size, then the per-issue mean, so the caller's per-issue quote
 *  times the count is the sum of the issues' own quotes. No issue sized large: the estimate as is; one issue: its own quote. A quote with no dollar band
 *  (thin, other, NOT AVAILABLE) is the first large issue's own quote, whose text still names the size. */
export function issuesEstimate(est: EstimateResult, repoDir: string, issues?: readonly { title: string; body: string; labels: readonly string[] }[]): EstimateResult {
  if (!issues || issues.length === 0) return est;
  const each = issues.map((i) => issueEstimate(est, repoDir, i)), large = each.filter((e) => e.sized);
  if (large.length === 0) return est;
  if (each.length === 1) return each[0]!;
  const band = (e: EstimateResult): { usd: [number, number]; usd_mid: number } | null => e.ok ? { usd: e.est.usd, usd_mid: e.est.usd_mid ?? (e.est.usd[0] + e.est.usd[1]) / 2 } : e.prior ? { usd: e.prior.usd, usd_mid: e.prior.usd_mid } : null;
  const bands = each.map(band), first = large[0]!;
  if (bands.some((b) => b === null) || !(est.ok || est.prior)) return first;
  const mean = (f: (b: { usd: [number, number]; usd_mid: number }) => number): number => bands.reduce((t, b) => t + f(b!), 0) / bands.length;
  const avg = { usd: [mean((b) => b.usd[0]), mean((b) => b.usd[1])] as [number, number], usd_mid: mean((b) => b.usd_mid) };
  const sized: SizedAs = { ...first.sized!, why: `${large.length} of ${each.length} issues sized large`, of: [large.length, each.length], usual: startBase(est).slice(UNSIZED_LEAD.length) };
  return est.ok ? { ok: true, est: { ...est.est, ...avg }, sized } : { ...est, prior: { ...est.prior!, ...avg }, sized };
}
/** COST-SIZE: an estimate sized by the issue it is for (sizeForIssue, then applySize over this repository's finished runs); no issue, the estimate as is. */
export function issueEstimate(est: EstimateResult, repoDir: string, issue?: { title: string; body: string; labels: readonly string[] }): EstimateResult {
  const sz = issue ? sizeForIssue(issue.title, issue.body, issue.labels) : null;
  return sz ? applySize(est, sz, rowsFromReceipts(join(repoDir, ".loki", "runs"))) : est;
}

/** Receipt block: estimate (as printed at start) against actual. Missing actuals are NOT RECORDED, never 0. */
export function receiptBlock(env: Env, usd: number | null, unmetered: boolean, wallS: number | null): { cost_preview?: Record<string, unknown> } {
  if (!previewOn(env)) return {};
  let r: EstimateResult = { ok: false, reason: "no estimate carried from the run start" };
  try { const raw = env["LOKI_E10_COST_ESTIMATE"]; if (raw) r = JSON.parse(raw) as EstimateResult; } catch { /* keep the NOT AVAILABLE default */ }
  const band = r.ok === true ? null : r.thin ?? r.other ?? null;
  const source = r.ok === true ? "history" : r.thin ? "history_thin" : r.other ? "history_other_pipeline" : r.prior ? "rough_prior" : null;
  return { cost_preview: {
    ...(source ? { estimate_source: source } : {}),
    estimate: band ? { usd_low: band.usd[0], usd_high: band.usd[1], wall_low_s: band.wall_s?.[0] ?? NOT_RECORDED, wall_high_s: band.wall_s?.[1] ?? NOT_RECORDED, pipeline: band.pipeline, matched_runs: band.matched, shape: band.shape } : !r.ok && r.prior ? { usd_low: r.prior.usd[0], usd_high: r.prior.usd[1], usd_mid: r.prior.usd_mid, wall_low_s: r.prior.wall_s[0], wall_high_s: r.prior.wall_s[1], wall_mid_s: r.prior.wall_mid_s, tier: r.prior.tier, size_class: r.prior.size_class } : r.ok === true ? { usd_low: r.est.usd[0], usd_high: r.est.usd[1], ...(r.est.usd_mid !== undefined ? { usd_mid: r.est.usd_mid } : {}), ...(r.est.wall_mid_s != null ? { wall_mid_s: r.est.wall_mid_s } : {}), wall_low_s: r.est.wall_s?.[0] ?? NOT_RECORDED, wall_high_s: r.est.wall_s?.[1] ?? NOT_RECORDED, prior_runs: r.est.runs, shape: r.est.shape, ...(r.est.pipeline !== undefined ? { pipeline: r.est.pipeline } : {}) } : `NOT AVAILABLE (${r.reason ?? "unreadable estimate"})`,
    actual: { usd: usd === null || unmetered ? NOT_RECORDED : usd, wall_s: wallS === null || wallS <= 0 ? NOT_RECORDED : wallS },
  } };
}

/**
 * The history row for a sealed run, or null when none is recorded. VERIFIED is an accepted pass and PARTIAL a not_proven row (the estimator reads both, so the quote counts every finished run).
 * FAILED is a code-owned loss (router evidence for expectedCost). A not_proven row never counts for the route (isCodeLoss, routeScore, haikuFloorExecutor skip it). SPEC_CONFLICT and ALREADY_SATISFIED get no history row.
 */
export function outcomeFor(shape: string, model: string, verdict: string, usd: number, wallS: number): RunOutcome | null {
  const executor = /haiku/i.test(model) ? "haiku" : "sonnet";
  if (verdict === "VERIFIED") return { shape, executor, verdict: "pass", owner: null, escalated: false, usd, wallS, wallKind: WALL_KIND };
  if (verdict === "FAILED") return { shape, executor, verdict: "fail", owner: "code", escalated: false, usd, wallS, wallKind: WALL_KIND };
  if (verdict === "PARTIAL") return { shape, executor, verdict: "not_proven", owner: null, escalated: false, usd, wallS, wallKind: WALL_KIND };
  return null;
}

/** The model the run ended on: the last fix round's model (the final rung), else implement's routed model, else its recorded model, else the run model. History is keyed on this, not the run model, so an escalated run records once under its final rung (reader/writer key contract). */
export function ranModel(implement: Record<string, unknown> | undefined, runModel: string, fix?: Record<string, unknown>): string {
  const f = fix?.["model"];
  const m = typeof f === "string" && f.length > 0 ? f : implement?.["route_model"] ?? implement?.["model"];
  return typeof m === "string" && m.length > 0 ? m : runModel;
}

/** RM9: the steps the run ran (the road carried from start in the estimate, the sessions seen in the run's own events) and its id, written onto the history row. No key is set when either is unknown. */
export function stampRun(row: RunOutcome, env: Env, ident: { runDir: string; runId: string }): RunOutcome {
  let road: unknown; try { road = (JSON.parse(env["LOKI_E10_COST_ESTIMATE"] ?? "null") as { road?: unknown } | null)?.road; } catch { /* no carried estimate: no key */ }
  const pipeline = observedPipeline(typeof road === "string" ? road : undefined, join(ident.runDir, "events.jsonl"));
  if (pipeline !== undefined) row.pipeline = pipeline;
  row.run = ident.runId;
  return row;
}

/** Feed the history this estimator and the router read: a VERIFIED pass or a FAILED code-owned loss, with measured cost only. */
export function recordRun(env: Env, repoDir: string, model: string, verdict: string, usd: number | null, unmetered: boolean, wallS: number | null, cacheRoot?: string, ident?: { runDir: string; runId: string }): boolean {
  if (!previewOn(env) || usd === null || unmetered || wallS === null || wallS <= 0) return false; // wallS null = the receipt time block did not reconcile: no history row
  const shape = shapeKeyForRepo(repoDir);
  if (shape === null) return false;
  const row = outcomeFor(shape, model, verdict, usd, wallS);
  if (row !== null && ident) stampRun(row, env, ident);
  return row !== null && appendRunOutcome(repoKey(readOriginUrl(repoDir), repoDir), row, cacheRoot);
}

export interface QuoteAccuracy { n: number; within_range: number; median_abs_pct_error: number | null; by_source: { history: number; rough_prior: number; history_thin: number; history_other_pipeline: number } }

/** How accurate the start quote was over the newest `last` sealed runs (receipt.json cost_preview). Receipts with no numeric estimate or no metered actual are skipped, never counted as 0. Capped runs have no receipt and are not covered. */
export function quoteAccuracy(runsDir: string, last = 50): QuoteAccuracy {
  const res: QuoteAccuracy = { n: 0, within_range: 0, median_abs_pct_error: null, by_source: { history: 0, rough_prior: 0, history_thin: 0, history_other_pipeline: 0 } };
  let ids: string[];
  try { ids = readdirSync(runsDir).sort().slice(-last); } catch { return res; }
  const errs: number[] = [];
  for (const id of ids) {
    let cp: Record<string, unknown> | undefined;
    try { cp = (JSON.parse(readFileSync(join(runsDir, id, "receipt.json"), "utf8")) as { cost_preview?: Record<string, unknown> }).cost_preview; } catch { continue; }
    const est = cp?.["estimate"] as Record<string, unknown> | undefined, actual = (cp?.["actual"] as Record<string, unknown> | undefined)?.["usd"];
    if (!est || typeof est !== "object") continue;
    const lo = est["usd_low"], hi = est["usd_high"], mid = typeof est["usd_mid"] === "number" ? est["usd_mid"] : null;
    if (typeof lo !== "number" || typeof hi !== "number" || typeof actual !== "number" || !(actual > 0)) continue;
    res.n++;
    if (lo <= actual && actual <= hi) res.within_range++;
    const src = cp?.["estimate_source"];
    if (src !== "history_thin" && src !== "history_other_pipeline") errs.push(Math.abs(actual - (mid ?? (lo + hi) / 2)) / actual); // RM9: a range with no median has no median error
    if (src === "history" || src === "rough_prior" || src === "history_thin" || src === "history_other_pipeline") res.by_source[src]++;
  }
  if (errs.length > 0) res.median_abs_pct_error = median(errs);
  return res;
}

export interface SizedRow { usd: number; wallS: number; size?: string }

/** Finished runs (VERIFIED or PARTIAL receipts with a metered cost and a reconciled total time) of the newest `last` run directories, each tagged with the size its first `variant` event recorded. Unreadable directories are skipped; never throws. */
export function rowsFromReceipts(runsDir: string, last = 50): SizedRow[] {
  let ids: string[];
  try { ids = readdirSync(runsDir).sort().slice(-last); } catch { return []; }
  const rows: SizedRow[] = [];
  for (const id of ids) {
    try {
      const r = JSON.parse(readFileSync(join(runsDir, id, "receipt.json"), "utf8")) as { verdict?: unknown; cost?: { usd?: unknown }; time?: { total_s?: unknown } };
      const usd = r.cost?.usd, wallS = r.time?.total_s;
      if ((r.verdict !== "VERIFIED" && r.verdict !== "PARTIAL") || typeof usd !== "number" || !(usd > 0) || typeof wallS !== "number" || !(wallS > 0)) continue;
      rows.push({ usd, wallS, size: sizeOfRun(join(runsDir, id, "events.jsonl")) });
    } catch { /* unreadable run directory: skipped */ }
  }
  return rows;
}

function sizeOfRun(eventsPath: string): string | undefined {
  try {
    for (const line of readFileSync(eventsPath, "utf8").split("\n", 200)) {
      try { const e = JSON.parse(line) as { type?: unknown; data?: { size?: unknown } }; if (e.type === "variant") return typeof e.data?.size === "string" && e.data.size !== "" ? e.data.size : undefined; } catch { /* not a JSON line */ }
    }
  } catch { /* no events file */ }
  return undefined;
}

/** #694: a run prints ONE estimate. With no finished run on record here the start line quotes it (history or the benchmark prior, and says which);
 *  with finished runs on record the start line holds it back and the run quotes once it has sized its task (sizedText). LOKI_COST_CONFIRM=1 keeps
 *  the start-line quote, since its question needs a number before any spend. */
export const quoteAfterSizing = (env: Env, runsDir: string): boolean => previewOn(env) && env["LOKI_COST_CONFIRM"] !== "1" && rowsFromReceipts(runsDir).length > 0;

/** The one estimate of a run whose repository has finished runs, printed once the run has sized its task: from the finished runs of that size when
 *  there are MIN_RUNS of them (median and range), else the quote carried from the start (history or the benchmark prior, and it says which) with
 *  the count of finished runs of that size. "" when no finished run is on record (the start line quoted then). */
export function sizedText(rows: readonly SizedRow[], size: string, carried?: EstimateResult, capUsd = 0): string {
  const same = rows.filter((r) => r.size === size);
  if (same.length >= MIN_RUNS) {
    const usd = same.map((r) => r.usd), wall = same.map((r) => r.wallS), high = Math.max(...usd);
    const base = `estimate: about ${fmtUsd(median(usd))} (range ${fmtUsd(Math.min(...usd))}-${fmtUsd(high)}), ${timeClause(median(wall), Math.min(...wall), Math.max(...wall))}, from ${same.length} finished ${size} runs in this repository`;
    return capUsd > 0 && high > capUsd ? `${base}; WARNING estimate high $${high.toFixed(2)} exceeds cap $${capUsd.toFixed(2)}` : base;
  }
  if (rows.length === 0) return "";
  const count = `${same.length} finished ${size} run${same.length === 1 ? "" : "s"} in this repository, ${MIN_RUNS} needed for a ${size} estimate`;
  const base: EstimateResult = carried ?? { ok: false, reason: "no estimate carried from the run start" };
  return `${startText(size === "large" ? applySize(base, { size: "large", why: "sized large by the run" }, rows) : base, capUsd)}; ${count}`; // COST-SIZE: a run sized large after its start quote was unsized is quoted large here
}

/** #760 (e): a run that holds its quote back for sizing (quoteAfterSizing) and reaches its first stage after sizing with no sized variant event
 *  prints the estimate carried from the start, so it never ends with no estimate at all. "" with the preview off, under --json, or with nothing carried. */
export function carriedQuoteLine(env: Env, json: boolean, carriedRaw?: string, capUsd = 0): string {
  if (!previewOn(env) || json || !carriedRaw) return "";
  try { return `${startText(JSON.parse(carriedRaw) as EstimateResult, capUsd)}; the run did not size its task`; } catch { return ""; }
}
/** The line to print when a worker event is a `variant` carrying a size: once per run, only with the preview on and not under --json, and "" when there is nothing to say.
 *  carriedRaw is the start estimate as encodeEstimate wrote it (LOKI_E10_COST_ESTIMATE); unreadable reads as no estimate. */
export function sizedQuoteLine(env: Env, json: boolean, alreadyPrinted: boolean, eventType: unknown, size: unknown, runsDir: string, carriedRaw?: string, capUsd = 0): string {
  if (!previewOn(env) || json || alreadyPrinted || eventType !== "variant" || typeof size !== "string" || size === "") return "";
  let carried: EstimateResult | undefined; try { if (carriedRaw) carried = JSON.parse(carriedRaw) as EstimateResult; } catch { /* no carried estimate */ }
  return sizedText(rowsFromReceipts(runsDir), size, carried, capUsd);
}

export const ESTIMATE_HELP = `loki estimate - Show what a run is likely to cost

Usage: loki estimate [--model M] [--provider P] [--json]

Prints the same quote "loki start" prints before a run: "about $X (range $lo-$hi),
about N min (range a-b min)" from this repo's finished runs (verified or not proven) of the same project
shape that ran the same steps (the pipeline, named in the line). With one or two such runs it prints "no median yet"
and their range; when only runs of other steps exist it prints NOT AVAILABLE for this pipeline with what those cost.
LOKI_COST_PIPELINE_KEY=0 goes back to counting every run of the shape. With no finished run of the shape it prints the benchmark prior for the model
(measured p10 / p50 / p90 of citable runs in benchmarks/h2h/results, files listed in
PRIOR_SOURCES in runner/router/cost_preview.ts), or NOT AVAILABLE (reason) when the
model has no benchmark row (for example an opencode model). LOKI_ROUTER=auto and
"loki start --haiku" quote the haiku-flag band; the line reads "prior (<config>)" and says what history it found. LOKI_COST_PRIOR=0 drops the
prior. It reads no task text, except for an issue: an issue the run's own sizing rule calls large (its structure or an
epic label) is quoted "for a large issue", from three finished large runs here, else at 4.5x-7.5x this quote. A repository with finished runs gets its one start estimate after the run has
sized the task, from the finished runs of that size (or this quote and their count when there are fewer than three). "loki stats --outcomes" reports how accurate
the quote was over the last 50 sealed runs.

Options:
  --model M      Model whose first-run prior to use when there is no history (default: the start model, or the provider default)
  --provider P   Provider whose default model is used (default: LOKI_PROVIDER or claude)
  --json         Machine-readable output (the estimate result object)
  --help, -h     Show this help

Changed: --iterations is removed. The old iteration-based projection (tools/estimate-run.py)
is replaced by this single estimator. LOKI_COST_PREVIEW=0 turns the estimate off.
The time range is the benchmark or history wall time, in whole minutes (minimum 1).

Examples:
  loki estimate
  loki estimate --json

See also: loki cost --detail (what a run ALREADY spent)
`;

// Provider list: runner/types.ts (shared with `loki start` and the control plane). Only claude has a closed model vocabulary; opencode takes free-form provider/model ids.
const CLAUDE_MODEL_RE = /^(claude-[A-Za-z0-9._-]+|opus|sonnet|haiku|small|medium|high)$/i;

/** `loki estimate`: one estimator, the one `loki start` prints. resolve maps a provider to its start model. */
export function runEstimate(args: readonly string[], d: { repoDir: string; env: Env; resolve?: (provider: string) => string; cacheRoot?: string; out?: (s: string) => void; err?: (s: string) => void }): number {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  let json = false, model: string | undefined, provider: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") { out(ESTIMATE_HELP); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--model" || a === "--provider") { const v = args[++i]; if (!v || v.startsWith("-")) { err(`loki estimate: ${a} needs a value\n`); return 1; } if (a === "--model") model = v; else provider = v; }
    else if (a.startsWith("--model=") || a.startsWith("--provider=")) {
      const name = a.startsWith("--model=") ? "--model" : "--provider", v = a.slice(name.length + 1);
      if (!v || v.startsWith("-")) { err(`loki estimate: ${name} needs a value\n`); return 1; }
      if (name === "--model") model = v; else provider = v;
    }
    else if (a === "--iterations" || a.startsWith("--iterations=")) { err("loki estimate: --iterations was removed; the estimate now comes from this repo's run history (same as 'loki start'). Run 'loki estimate --help'.\n"); return 1; }
    else { err(`Unknown option: ${a}\nRun 'loki estimate --help' for usage.\n`); return 1; }
  }
  const rp = resolveRunProvider(provider, d.env, d.repoDir); provider = rp.provider; // flag, LOKI_PROVIDER, the saved project choice, else claude
  if (rp.refusal) { err(rp.refusal); return 2; }
  if (!VALID_PROVIDERS.has(provider)) { err(unsupportedProviderMessage("loki estimate", "--provider", provider)); return REMOVED_PROVIDERS.has(provider) ? 2 : 1; }
  if (model !== undefined && provider === "claude" && !CLAUDE_MODEL_RE.test(model)) { err(`loki estimate: unknown --model '${model}' for provider claude (use a claude-* model id or opus, sonnet, haiku)\n`); return 1; }
  if (!previewOn(d.env)) { out(json ? '{"ok":false,"reason":"cost preview is off (LOKI_COST_PREVIEW=0)"}\n' : "estimate: OFF (LOKI_COST_PREVIEW=0)\n"); return 0; }
  const r = estimateFor(d.repoDir, d.cacheRoot, { model: model ?? (d.resolve ?? resolveModel)(provider), env: d.env });
  out(json ? `${JSON.stringify(r)}\n` : `${startText(r)}\n`);
  return 0;
}
