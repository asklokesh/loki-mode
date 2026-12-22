// What a run is likely to cost, said before it spends: the lowest, the typical (median) and the highest cost of the runs that finished in this repository, failed
// and stopped ones included, because those cost money too. Nothing else is quoted: with no finished run of a measured cost here the line says so. Once the run's one size is
// known the band is that size's, when enough runs of it finished (SIZE_RUNS). With no finished run here, the row of that size in data/run-costs.json is quoted, as "from N runs
// of this size in other projects"; with no such row, or when the last quotes here mostly missed the real cost, no number is quoted and the line says so. LOKI_COST_PREVIEW=0 turns every quote off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoKey } from "../../engine10/cache.ts";
import { readEvents } from "../../engine10/events.ts";
import { sumOddInput } from "../../util/child_ledger.ts";
import { readOriginUrl } from "../../util/engine_origin.ts";
import { repoRuns } from "../../util/repo_record.ts";
import { resolveRunProvider } from "../state.ts";
import { REMOVED_PROVIDERS, VALID_PROVIDERS, unsupportedProviderMessage } from "../types.ts";
import runCosts from "../../../data/run-costs.json" with { type: "json" };
import { appendRunOutcome, shapeKeyForRepo, WALL_KIND, type RunOutcome } from "./history.ts";

/** A band of one size is quoted from at least this many finished runs of that size; with fewer, every finished run is. */
export const SIZE_RUNS = 3;
const WINDOW = 50;
/** A quote built from fewer finished runs than GUESS_RUNS says it is a guess. With TRACK_LAST past quotes here, a number is quoted only when TRACK_HELD of them held (#795: three of three real quotes missed on 2026-12-10). */
export const GUESS_RUNS = 5, TRACK_LAST = 5, TRACK_HELD = 4;
export const NOT_RECORDED = "NOT RECORDED";
export type Env = Record<string, string | undefined>;
export interface Estimate { /** finished runs left out because one of their calls reported input tokens its characters cannot hold (oddInput); absent when none */ odd_left_out?: number; from: "here" | "other-projects"; runs: number; usd: [number, number]; usd_mid: number; wall_s: [number, number] | null; wall_mid_s: number | null } // wall_s null: no run carries a time that can be trusted
/** by_size and size travel with the estimate from the start to the plan stage and the seal, so every surface quotes the same runs. */
export type EstimateResult = { by_size?: Record<string, Estimate> /* here: the bands of this repository; ok false with no run here: the rows of other projects */; size?: string; track?: { n: number; within: number } /* #795: how many of the last quotes in this repository held */ } & ({ ok: true; est: Estimate } | { ok: false; reason: string; why: "no-runs" | "quotes-missed" | "no-row" });
/** One row of data/run-costs.json: copied from measured costs stored in this repository (source names the file); no row is written for a size with fewer than OTHER_MIN runs. */
export interface CostRow { size: string; runs: number; usd: [number, number]; wall_s: [number, number] | null; source: string }
export const OTHER_MIN = 5;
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
  return { from: "here", ...(left > 0 ? { odd_left_out: left } : {}), runs: usd.length, usd: [Math.min(...usd), Math.max(...usd)], usd_mid: median(usd), wall_s: wall.length ? [Math.min(...wall), Math.max(...wall)] : null, wall_mid_s: wall.length ? median(wall) : null };
}
const SIZES = new Set(["small", "normal", "large"]);
const pair = (v: unknown): [number, number] | null => (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number" && Number.isFinite(x) && x > 0) && (v[0] as number) <= (v[1] as number) ? [v[0] as number, v[1] as number] : null);
/** The rows of other projects as bands by size; a row that is not whole, or has fewer than OTHER_MIN runs, is left out, never repaired. */
export function otherBands(rows: readonly unknown[] = (runCosts as { rows: unknown[] }).rows): Record<string, Estimate> {
  const out: Record<string, Estimate> = {};
  for (const x of rows) {
    const r = x as Partial<CostRow> | null, usd = pair(r?.usd), wall = r?.wall_s === null ? null : pair(r?.wall_s);
    if (!r || typeof r.size !== "string" || !SIZES.has(r.size) || typeof r.runs !== "number" || !(r.runs >= OTHER_MIN) || !usd || typeof r.source !== "string" || r.source === "" || (r.wall_s !== null && !wall)) continue;
    out[r.size] = { from: "other-projects", runs: r.runs, usd, usd_mid: (usd[0] + usd[1]) / 2, wall_s: wall, wall_mid_s: wall ? (wall[0] + wall[1]) / 2 : null };
  }
  return out;
}
export interface QuoteTrack { n: number; within: number }
/** Pure: the quote from the finished runs here and how the last quotes held. No priced run here: the rows of other projects ride along, for the size the plan step gives. */
export function estimateOf(runs: readonly FinishedRun[], track: QuoteTrack, rows?: readonly unknown[]): EstimateResult {
  const est = bandOf(runs);
  if (!est) return { ok: false, why: "no-runs", reason: runs.length ? "no finished run here has a measured cost yet" : "no run has finished a build yet", by_size: otherBands(rows) };
  if (track.n >= TRACK_LAST && track.within < TRACK_HELD) return { ok: false, why: "quotes-missed", reason: `the last ${track.n} quotes here held for ${track.within}`, track };
  const by_size: Record<string, Estimate> = {}; for (const size of new Set(runs.flatMap((r) => r.size ?? []))) { const b = bandOf(runs.filter((r) => r.size === size)); if (b) by_size[size] = b; }
  return { ok: true, est, by_size, ...(track.n >= TRACK_LAST ? { track } : {}) };
}
export const estimateFrom = (runs: readonly FinishedRun[]): EstimateResult => estimateOf(runs, { n: 0, within: 0 });
export function estimateFor(repoDir: string, o: { rows?: readonly unknown[] } = {}): EstimateResult {
  return estimateOf(finishedRuns(repoDir), quoteTrack(repoRuns(repoDir).map((x) => x.dir)), o.rows);
}
/** Why a quote is a guess, or null when it is not: too few finished runs behind it. (A quote that missed is no number at all, see estimateOf.) */
export function guessReason(b: Estimate): string | null {
  return b.from === "here" && b.runs < GUESS_RUNS ? `only ${b.runs} finished run${b.runs === 1 ? "" : "s"} behind it, and the next run can cost more than the highest` : null;
}

const fmtUsd = (v: number): string => (v < 0.005 ? "<$0.01" : `$${v.toFixed(2)}`), minutes = (s: number): number => Math.max(1, Math.round(s / 60));
/** The band in force, null when no number is quoted. A result with runs here: the run's size's when SIZE_RUNS of it finished, else every run's. With none here: the row of other projects for the run's size. */
export const bandFor = (r: EstimateResult): { band: Estimate; size: string | null } | null => {
  const s = r.size ? r.by_size?.[r.size] : undefined;
  if (!r.ok) return r.why !== "quotes-missed" && s ? { band: s, size: r.size! } : null;
  return s && s.runs >= SIZE_RUNS ? { band: s, size: r.size! } : { band: r.est, size: null };
};
/** The sentence that stands where no number is quoted, null when one is. */
export function noNumber(r: EstimateResult): string | null {
  if (bandFor(r)) return null;
  return !r.ok && r.why === "quotes-missed" ? `No number: the last ${r.track?.n ?? TRACK_LAST} quotes here held for ${r.track?.within ?? 0}.` : "No number yet for a first run of this size.";
}
const guessNote = (b: Estimate): string => { const g = guessReason(b); return g ? `; this is a guess: ${g}` : ""; };
export function startText(r: EstimateResult, capUsd = 0): string {
  const f = bandFor(r), none = noNumber(r); if (!f) return `estimate: ${none}`;
  const { band: b, size } = f, few = r.size && !size && b.from === "here" ? `; ${r.by_size?.[r.size]?.runs ?? 0} of them ${r.size}, like this one` : "", w = b.wall_s;
  const span = (lo: string, hi: string, mid: string, unit = ""): string => (lo === hi ? `${lo}${unit}` : b.from === "here" ? `${lo} to ${hi}${unit}, typically ${mid}` : `${lo} to ${hi}${unit}`);
  const time = w ? `, in ${span(String(minutes(w[0])), String(minutes(w[1])), String(minutes(b.wall_mid_s ?? w[0])), " min")}` : "";
  const behind = b.from === "here" ? `${b.runs} finished run${b.runs === 1 ? "" : "s"}, failed and stopped ones included${few}${b.odd_left_out ? `; ${b.odd_left_out} left out: a call reported input tokens its characters cannot hold` : ""}` : `from ${b.runs} runs of this size in other projects`;
  return `estimate: ${size ? `${size} ` : ""}runs ${b.from === "here" ? "here " : ""}cost ${span(fmtUsd(b.usd[0]), fmtUsd(b.usd[1]), fmtUsd(b.usd_mid))}${time} (${behind})${guessNote(b)}${capUsd > 0 && b.usd[1] > capUsd ? `; WARNING the highest is above your cap of $${capUsd.toFixed(2)}` : ""}`;
}

/** The estimate as carried from the supervisor to the worker (LOKI_E10_COST_ESTIMATE), or null when the preview is off. */
export const encodeEstimate = (env: Env, repoDir: string): string | null => (previewOn(env) ? JSON.stringify(estimateFor(repoDir)) : null);
const carriedEstimate = (raw: string | undefined): EstimateResult | null => { try { return raw ? JSON.parse(raw) as EstimateResult : null; } catch { return null; } };
/** The plan stage's one size, written onto the carried estimate: the spend events and the receipt then read the quote the person was shown. */
export function sizeEstimate(env: Env, size: string): void { const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]); if (r) env["LOKI_E10_COST_ESTIMATE"] = JSON.stringify({ ...r, size }); }
/** The top of the quote this run was given, null when it was given none. */
export const quotedUsd = (env: Env): number | null => { const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]); return (r && previewOn(env) ? bandFor(r)?.band.usd[1] : null) ?? null; };

/** The band a run was quoted, from the quote its start event holds (run.started data.quote) and the size it was given; null when it was quoted no number. Old quotes carry no `from`: they are this repository's. */
export function quotedBand(quote: unknown, size?: string | null): { usd_low: number; usd_high: number; from: "here" | "other-projects"; runs: number; minutes: number | null } | null {
  if (!quote || typeof quote !== "object") return null;
  const f = bandFor({ ...(quote as EstimateResult), ...(size ? { size } : {}) }); if (!f) return null;
  return { usd_low: f.band.usd[0], usd_high: f.band.usd[1], from: f.band.from ?? "here", runs: f.band.runs, minutes: f.band.wall_mid_s === null ? null : minutes(f.band.wall_mid_s) };
}
/** "quoted $A to $B" for the statement's cost line, null when the run was quoted no number. */
export function quotedLine(env: Env): string | null {
  const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]), f = r && previewOn(env) ? bandFor(r) : null;
  return f ? `quoted ${fmtUsd(f.band.usd[0])} to ${fmtUsd(f.band.usd[1])}` : null;
}

/** Receipt block: what was quoted against what it cost. A missing actual is NOT RECORDED, never 0. */
export function receiptBlock(env: Env, usd: number | null, unmetered: boolean, wallS: number | null): { cost_preview?: Record<string, unknown> } {
  if (!previewOn(env)) return {};
  const r = carriedEstimate(env["LOKI_E10_COST_ESTIMATE"]) ?? { ok: false as const, why: "no-runs" as const, reason: "no estimate carried from the run start" }, f = bandFor(r);
  return { cost_preview: {
    estimate: f ? { from: f.band.from, runs: f.band.runs, ...(f.size ? { size: f.size } : {}), usd_low: f.band.usd[0], usd_high: f.band.usd[1], usd_mid: f.band.usd_mid, wall_low_s: f.band.wall_s?.[0] ?? NOT_RECORDED, wall_high_s: f.band.wall_s?.[1] ?? NOT_RECORDED, wall_mid_s: f.band.wall_mid_s ?? NOT_RECORDED, ...(guessReason(f.band) ? { guess: guessReason(f.band) } : {}) } : `NOT AVAILABLE (${r.ok ? "" : r.reason})`,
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
/** What one run folder's receipt says it was quoted and what it cost; null when it has no numeric quote or no metered actual (never counted as 0). */
function quoteOf(dir: string): { lo: number; hi: number; mid: number; actual: number } | null {
  let cp: Record<string, unknown> | undefined;
  try { cp = (JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")) as { cost_preview?: Record<string, unknown> }).cost_preview; } catch { return null; }
  const est = cp?.["estimate"] as Record<string, unknown> | undefined, actual = (cp?.["actual"] as Record<string, unknown> | undefined)?.["usd"], lo = est?.["usd_low"], hi = est?.["usd_high"], mid = est?.["usd_mid"];
  if (typeof lo !== "number" || typeof hi !== "number" || typeof actual !== "number" || !(actual > 0)) return null;
  return { lo, hi, mid: typeof mid === "number" ? mid : (lo + hi) / 2, actual };
}
/** How accurate the quote was over the last `last` of these run folders (receipt.json cost_preview). Receipts with no numeric estimate or no metered actual are skipped, never counted as 0. */
export function quoteAccuracy(runDirs: readonly string[], last = 50): QuoteAccuracy {
  const res: QuoteAccuracy = { n: 0, within_range: 0, median_abs_pct_error: null }, errs: number[] = [];
  for (const dir of runDirs.slice(-last)) {
    const q = quoteOf(dir); if (!q) continue;
    res.n++;
    if (q.lo <= q.actual && q.actual <= q.hi) res.within_range++;
    errs.push(Math.abs(q.actual - q.mid) / q.actual);
  }
  if (errs.length > 0) res.median_abs_pct_error = median(errs);
  return res;
}
/** How the newest `k` real quotes here held, walking back from the newest run folder until k runs that carry a quote and a real cost are found (a folder with none is passed over). */
export function quoteTrack(runDirs: readonly string[], k = TRACK_LAST): QuoteTrack {
  const t: QuoteTrack = { n: 0, within: 0 };
  for (let i = runDirs.length - 1; i >= 0 && t.n < k; i--) { const q = quoteOf(runDirs[i]!); if (!q) continue; t.n++; if (q.lo <= q.actual && q.actual <= q.hi) t.within++; }
  return t;
}

/** The quote of a run, printed once, when its size is known: what the runs of that size cost, when enough of them finished, else what every run here cost. */
export function sizedQuoteLine(carriedRaw: string | undefined, size: unknown, capUsd = 0): string | null {
  const r = carriedEstimate(carriedRaw); return r ? startText(typeof size === "string" && size !== "" ? { ...r, size } : r, capUsd) : null;
}

export const ESTIMATE_HELP = `loki estimate - Show what a run is likely to cost

Usage: loki estimate [--provider P] [--json]

Prints the quote "loki start" prints: the lowest, the typical and the highest cost and time of the runs that finished in this
repository, failed and stopped ones included. With no measured run here, a first run is quoted from runs of its size in other
projects when that is known, else no number is quoted. With five past quotes here, a number is quoted only when four of the last five
held. A run quotes the runs of its own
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
