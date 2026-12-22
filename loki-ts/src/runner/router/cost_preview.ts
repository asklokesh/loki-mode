// What a run is likely to cost, said before it spends: the lowest, the typical (median) and the highest cost of the runs that finished in this repository, failed
// and stopped ones included, because those cost money too. Nothing else is quoted: with no finished run of a measured cost here the line says so. Once the run's one size is
// known the band is that size's, when enough runs of it finished (SIZE_RUNS). LOKI_COST_PREVIEW=0 turns every quote off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoKey } from "../../engine10/cache.ts";
import { readEvents } from "../../engine10/events.ts";
import { sumOddInput } from "../../util/child_ledger.ts";
import { readOriginUrl } from "../../util/engine_origin.ts";
import { repoRuns } from "../../util/repo_record.ts";
import { resolveRunProvider } from "../state.ts";
import { REMOVED_PROVIDERS, VALID_PROVIDERS, unsupportedProviderMessage } from "../types.ts";
import { appendRunOutcome, shapeKeyForRepo, WALL_KIND, type RunOutcome } from "./history.ts";

/** A band of one size is quoted from at least this many finished runs of that size; with fewer, every finished run is. */
export const SIZE_RUNS = 3;
const WINDOW = 50;
/** #795: a quote built from fewer finished runs than this, or one whose recent quotes mostly missed, says it is a guess (three of three real quotes missed the real cost on 2026-12-10). */
export const GUESS_RUNS = 5, TRACK_LAST = 5, TRACK_MIN = 3;
export const NOT_RECORDED = "NOT RECORDED";
export type Env = Record<string, string | undefined>;
export interface Estimate { /** finished runs left out because one of their calls reported input tokens its characters cannot hold (oddInput); absent when none */ odd_left_out?: number; runs: number; usd: [number, number]; usd_mid: number; wall_s: [number, number] | null; wall_mid_s: number | null } // wall_s null: no run carries a time that can be trusted
/** by_size and size travel with the estimate from the start to the plan stage and the seal, so every surface quotes the same runs. */
export type EstimateResult = { by_size?: Record<string, Estimate>; size?: string; track?: { n: number; within: number } /* #795: how many of the last quotes in this repository held */ } & ({ ok: true; est: Estimate } | { ok: false; reason: string });
export const previewOn = (env: Env): boolean => env["LOKI_COST_PREVIEW"] !== "0";

export interface FinishedRun { run: string; usd: number | null /* not measured */; wallS: number | null; size?: string; /** the receipt names an odd input count (cost.odd_input): its cost stays out of the quote */ odd?: true }
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
/** One run folder as a finished run; null when it did not end, or ended because the work was already there: it built nothing, so it says nothing about a build. Its cost is the
 *  receipt's, else the one its last event carries (a stopped run has no receipt); both count the child calls, and neither holds a partial sum. Never throws. */
export function finishedRun(dir: string): FinishedRun | null {
  try {
    const ev = readEvents(join(dir, "events.jsonl")), start = ev.find((e) => e.type === "run.started"), end = ev.findLast((e) => e.type === "run.completed");
    if (!start || !end || (ev.some((e) => e.data["already_satisfied"] === true) && !ev.some((e) => e.type === "session.started" && e.stage === "implement"))) return null;
    if (ev.some((e) => e.type === "variant" && e.data["checks_only"] === true) && !ev.some((e) => e.type === "session.started")) return null; // it only ran checks again
    const r = ((): { cost?: { usd?: unknown; odd_input?: unknown }; time?: { total_s?: unknown } } | null => { try { return JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")); } catch { return null; } })(); // a stopped run has none
    const usd = num(r?.cost?.usd) ?? num(end.data["cost_usd"]), size = ev.findLast((e) => e.type === "variant" && typeof e.data["size"] === "string")?.data["size"] as string | undefined;
    return { run: start.run, usd, wallS: num(r?.time?.total_s) ?? (ev.some((e) => e.type === "run.resumed") ? null : num((Date.parse(end.ts) - Date.parse(start.ts)) / 1000)), ...(size ? { size } : {}), ...(r?.cost?.odd_input ? { odd: true as const } : {}) };
  } catch { return null; }
}
/** The newest finished runs of a repository, those that worked in a worktree of their own included. */
export function finishedRuns(repoDir: string, env: Env = process.env): FinishedRun[] {
  return repoRuns(repoDir, undefined, env as NodeJS.ProcessEnv).slice(-WINDOW).flatMap((r) => finishedRun(r.dir) ?? []);
}
const median = (v: number[]): number => { const a = [...v].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2; };
export function bandOf(all: readonly FinishedRun[]): Estimate | null {
  const runs = all.filter((r) => !r.odd), left = all.length - runs.length, priced = runs.filter((r) => r.usd !== null), usd = priced.map((r) => r.usd!), wall = priced.flatMap((r) => r.wallS ?? []);
  if (!usd.length) return null;
  return { ...(left > 0 ? { odd_left_out: left } : {}), runs: usd.length, usd: [Math.min(...usd), Math.max(...usd)], usd_mid: median(usd), wall_s: wall.length ? [Math.min(...wall), Math.max(...wall)] : null, wall_mid_s: wall.length ? median(wall) : null };
}
export function estimateFrom(runs: readonly FinishedRun[]): EstimateResult {
  const est = bandOf(runs); if (!est) return { ok: false, reason: runs.length ? "no finished run here has a measured cost yet" : "no run has finished a build yet" };
  const by_size: Record<string, Estimate> = {}; for (const size of new Set(runs.flatMap((r) => r.size ?? []))) { const b = bandOf(runs.filter((r) => r.size === size)); if (b) by_size[size] = b; }
  return { ok: true, est, by_size };
}
export function estimateFor(repoDir: string): EstimateResult {
  const r = estimateFrom(finishedRuns(repoDir)), t = quoteAccuracy(repoRuns(repoDir).map((x) => x.dir), TRACK_LAST);
  return r.ok && t.n >= TRACK_MIN ? { ...r, track: { n: t.n, within: t.within_range } } : r;
}
/** Why a quote is a guess, or null when it is not: too few finished runs behind it, or the last quotes here mostly missed the real cost. */
export function guessReason(b: Estimate, track?: { n: number; within: number }): string | null {
  if (b.runs < GUESS_RUNS) return `only ${b.runs} finished run${b.runs === 1 ? "" : "s"} behind it, and the next run can cost more than the highest`;
  return track && track.n >= TRACK_MIN && track.within * 5 < track.n * 4 ? `the last ${track.n} quotes here held for ${track.within}` : null;
}

const fmtUsd = (v: number): string => (v < 0.005 ? "<$0.01" : `$${v.toFixed(2)}`), minutes = (s: number): number => Math.max(1, Math.round(s / 60));
/** The band in force: the run's size's when SIZE_RUNS of it finished, else every run's; null with no history. */
const bandFor = (r: EstimateResult): { band: Estimate; size: string | null } | null => { if (!r.ok) return null; const s = r.size ? r.by_size?.[r.size] : undefined; return s && s.runs >= SIZE_RUNS ? { band: s, size: r.size! } : { band: r.est, size: null }; };
const guessNote = (b: Estimate, track?: { n: number; within: number }): string => { const g = guessReason(b, track); return g ? `; this is a guess: ${g}` : ""; };
export function startText(r: EstimateResult, capUsd = 0): string {
  const f = bandFor(r); if (!r.ok || !f) return `estimate: no history here${r.ok ? "" : `: ${r.reason}`}, so the cost is not known${capUsd > 0 ? "" : "; --max-cost <usd> sets a limit"}`;
  const { band: b, size } = f, few = r.size && !size ? `; ${r.by_size?.[r.size]?.runs ?? 0} of them ${r.size}, like this one` : "", w = b.wall_s;
  const span = (lo: string, hi: string, mid: string, unit = ""): string => (lo === hi ? `${lo}${unit}` : `${lo} to ${hi}${unit}, typically ${mid}`);
  const time = w ? `, in ${span(String(minutes(w[0])), String(minutes(w[1])), String(minutes(b.wall_mid_s ?? w[0])), " min")}` : "";
  return `estimate: ${size ? `${size} ` : ""}runs here cost ${span(fmtUsd(b.usd[0]), fmtUsd(b.usd[1]), fmtUsd(b.usd_mid))}${time} (${b.runs} finished run${b.runs === 1 ? "" : "s"}, failed and stopped ones included${few}${b.odd_left_out ? `; ${b.odd_left_out} left out: a call reported input tokens its characters cannot hold` : ""})${guessNote(b, r.track)}${capUsd > 0 && b.usd[1] > capUsd ? `; WARNING the highest is above your cap of $${capUsd.toFixed(2)}` : ""}`;
}

/** The estimate as carried from the supervisor to the worker (LOKI_E10_COST_ESTIMATE), or null when the preview is off. */
export const encodeEstimate = (env: Env, repoDir: string): string | null => (previewOn(env) ? JSON.stringify(estimateFor(repoDir)) : null);
const carriedEstimate = (raw: string | undefined): EstimateResult | null => { try { return raw ? JSON.parse(raw) as EstimateResult : null; } catch { return null; } };
/** The plan stage's one size, written onto the carried estimate: the spend events and the receipt then read the quote the person was shown. */
export function sizeEstimate(env: Env, size: string): void { const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]); if (r) env["LOKI_E10_COST_ESTIMATE"] = JSON.stringify({ ...r, size }); }
/** The top of the quote this run was given, null when it was given none. */
export const quotedUsd = (env: Env): number | null => { const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]); return (r && previewOn(env) ? bandFor(r)?.band.usd[1] : null) ?? null; };

/** Receipt block: what was quoted against what it cost. A missing actual is NOT RECORDED, never 0. */
export function receiptBlock(env: Env, usd: number | null, unmetered: boolean, wallS: number | null): { cost_preview?: Record<string, unknown> } {
  if (!previewOn(env)) return {};
  const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]) ?? { ok: false as const, reason: "no estimate carried from the run start" }, f = bandFor(r);
  return { cost_preview: {
    estimate: f ? { runs: f.band.runs, ...(f.size ? { size: f.size } : {}), usd_low: f.band.usd[0], usd_high: f.band.usd[1], usd_mid: f.band.usd_mid, wall_low_s: f.band.wall_s?.[0] ?? NOT_RECORDED, wall_high_s: f.band.wall_s?.[1] ?? NOT_RECORDED, wall_mid_s: f.band.wall_mid_s ?? NOT_RECORDED, ...(guessReason(f.band, r.ok ? r.track : undefined) ? { guess: guessReason(f.band, r.ok ? r.track : undefined) } : {}) } : `NOT AVAILABLE (${r.ok ? "" : r.reason})`,
    actual: { usd: usd === null || unmetered ? NOT_RECORDED : usd, wall_s: wallS === null || wallS <= 0 ? NOT_RECORDED : wallS },
  } };
}

/**
 * The history row for a sealed run, or null when none is recorded. VERIFIED is an accepted pass and NOT PROVEN a not_proven row (the estimator reads both, so the quote counts every finished run).
 * FAILED is a code-owned loss (router evidence for expectedCost). A not_proven row never counts for the route (isCodeLoss, routeScore, haikuFloorExecutor skip it). SPEC_CONFLICT and ALREADY_SATISFIED get no history row.
 */
export function outcomeFor(shape: string, model: string, verdict: string, usd: number, wallS: number): RunOutcome | null {
  const executor = /haiku/i.test(model) ? "haiku" : "sonnet";
  if (verdict === "VERIFIED") return { shape, executor, verdict: "pass", owner: null, escalated: false, usd, wallS, wallKind: WALL_KIND };
  if (verdict === "FAILED") return { shape, executor, verdict: "fail", owner: "code", escalated: false, usd, wallS, wallKind: WALL_KIND };
  if (verdict === "NOT_PROVEN") return { shape, executor, verdict: "not_proven", owner: null, escalated: false, usd, wallS, wallKind: WALL_KIND };
  return null;
}

/** The model the run ended on: the last fix round's model (the final rung), else implement's routed model, else its recorded model, else the run model. History is keyed on this, not the run model, so an escalated run records once under its final rung (reader/writer key contract). */
export function ranModel(implement: Record<string, unknown> | undefined, runModel: string, fix?: Record<string, unknown>): string {
  const f = fix?.["model"];
  const m = typeof f === "string" && f.length > 0 ? f : implement?.["route_model"] ?? implement?.["model"];
  return typeof m === "string" && m.length > 0 ? m : runModel;
}

/** Feeds the router's history (history_store.ts): a sealed run with a measured cost only. The quotes above read the run folders, not this. */
export function recordRun(env: Env, repoDir: string, model: string, verdict: string, usd: number | null, unmetered: boolean, wallS: number | null, cacheRoot?: string, ident?: { runDir: string; runId: string }): boolean {
  if (!previewOn(env) || usd === null || unmetered || wallS === null || wallS <= 0) return false; // wallS null = the receipt time block did not reconcile: no history row
  const shape = shapeKeyForRepo(repoDir), row = shape === null ? null : outcomeFor(shape, model, verdict, usd, wallS);
  const odd = ident ? sumOddInput(join(repoDir, ".loki"), ident.runId) !== null : false; // a run with a call whose input tokens its characters cannot hold is marked, so the estimate leaves it out
  return row !== null && appendRunOutcome(repoKey(readOriginUrl(repoDir), repoDir), { ...row, ...(ident ? { run: ident.runId } : {}), ...(odd ? { odd_input: true } : {}) } as RunOutcome, cacheRoot);
}

export interface QuoteAccuracy { n: number; within_range: number; median_abs_pct_error: number | null }
/** How accurate the quote was over the last `last` of these run folders (receipt.json cost_preview). Receipts with no numeric estimate or no metered actual are skipped, never counted as 0. */
export function quoteAccuracy(runDirs: readonly string[], last = 50): QuoteAccuracy {
  const res: QuoteAccuracy = { n: 0, within_range: 0, median_abs_pct_error: null }, errs: number[] = [];
  for (const dir of runDirs.slice(-last)) {
    let cp: Record<string, unknown> | undefined;
    try { cp = (JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")) as { cost_preview?: Record<string, unknown> }).cost_preview; } catch { continue; }
    const est = cp?.["estimate"] as Record<string, unknown> | undefined, actual = (cp?.["actual"] as Record<string, unknown> | undefined)?.["usd"], lo = est?.["usd_low"], hi = est?.["usd_high"], mid = est?.["usd_mid"];
    if (typeof lo !== "number" || typeof hi !== "number" || typeof actual !== "number" || !(actual > 0)) continue;
    res.n++;
    if (lo <= actual && actual <= hi) res.within_range++;
    errs.push(Math.abs(actual - (typeof mid === "number" ? mid : (lo + hi) / 2)) / actual);
  }
  if (errs.length > 0) res.median_abs_pct_error = median(errs);
  return res;
}

/** The quote of a run, printed once, when its size is known: what the runs of that size cost, when enough of them finished, else what every run here cost. */
export function sizedQuoteLine(carriedRaw: string | undefined, size: unknown, capUsd = 0): string | null {
  const r = carriedEstimate(carriedRaw); return r ? startText(typeof size === "string" && size !== "" ? { ...r, size } : r, capUsd) : null;
}

export const ESTIMATE_HELP = `loki estimate - Show what a run is likely to cost

Usage: loki estimate [--provider P] [--json]

Prints the quote "loki start" prints: the lowest, the typical and the highest cost and time of the runs that finished in this
repository, failed and stopped ones included. With no measured run it says so and quotes nothing. A run quotes the runs of its own
size once it knows its size and ${SIZE_RUNS} of that size have finished. "loki stats --outcomes" reports how often the quote held.

Options:
  --provider P   Provider the run would use (default: LOKI_PROVIDER or claude)
  --json         Machine-readable output (the estimate result object)
  --help, -h     Show this help

LOKI_COST_PREVIEW=0 turns the estimate off.

See also: loki cost --detail (what a run ALREADY spent)
`;

/** `loki estimate`: the one estimator, the one `loki start` prints. */
export function runEstimate(args: readonly string[], d: { repoDir: string; env: Env; out?: (s: string) => void; err?: (s: string) => void }): number {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  let json = false, provider: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") { out(ESTIMATE_HELP); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--provider" || a.startsWith("--provider=")) { provider = a === "--provider" ? args[++i] : a.slice(11); if (!provider || provider.startsWith("-")) { err("loki estimate: --provider needs a value\n"); return 1; } }
    else { err(`Unknown option: ${a}\nRun 'loki estimate --help' for usage.\n`); return 1; }
  }
  const rp = resolveRunProvider(provider, d.env, d.repoDir); provider = rp.provider; // flag, LOKI_PROVIDER, the saved project choice, else claude
  if (rp.refusal) { err(rp.refusal); return 2; }
  if (!VALID_PROVIDERS.has(provider)) { err(unsupportedProviderMessage("loki estimate", "--provider", provider)); return REMOVED_PROVIDERS.has(provider) ? 2 : 1; }
  if (!previewOn(d.env)) { out(json ? '{"ok":false,"reason":"cost preview is off (LOKI_COST_PREVIEW=0)"}\n' : "estimate: OFF (LOKI_COST_PREVIEW=0)\n"); return 0; }
  const r = estimateFor(d.repoDir);
  out(json ? `${JSON.stringify(r)}\n` : `${startText(r)}\n`);
  return 0;
}
