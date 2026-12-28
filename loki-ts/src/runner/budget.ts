// Budget pricing and rate-limit detection for the autonomous loop.
// Ported from the bash autonomy/run.sh (removed in v11.232.0; "bash" below means
// that former code, and this module is now the only implementation):
//   - the check_budget_limit() cost calculation
//   - is_rate_limited
//   - parse_retry_after
//   - calculate_rate_limit_backoff
// Spec: loki-ts/docs/phase4-research/checkpoint_budget.md sections 6-9.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pricingJson from "../../data/model-pricing.json" with { type: "json" };
import { inferenceGeoMultiplier } from "../providers/model_routes.ts";
import { type CostResult, type EfficiencySessionInfo, num, writeEfficiencyRecord } from "../engine10/cost.ts";

// LM-002: the default per-run cap (default_max_cost_usd) lives in loki-ts/data/model-pricing.json.
// Read from the imported JSON (bundled at build time, so it cannot be missing at run time).
export function loadDefaultMaxCostUsd(): number {
  const v: unknown = pricingJson.default_max_cost_usd;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  throw new Error("loki-ts/data/model-pricing.json: default_max_cost_usd must be a positive number");
}

// The one price table: loki-ts/data/model-pricing.json, imported so the bundle carries it. A runtime read
// resolved ../../data from dist/loki.js, a path that does not exist, so every shipped build priced from a
// hand-copied fallback table that had drifted from the JSON (no gpt-5.6 or claude-fable-5 rows).
// autonomy/lib/efficiency_cost.py reads the same file at run time.
type PricingEntry = {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  // Explicit write tiers (cache_write stays the 5m rate for legacy readers).
  cache_write_5m?: number;
  cache_write_1h?: number;
  // Rates for a prompt over 100,000 tokens (Haiku 5.5 only). Carried so
  // callers that know per-request size can price the tier; the aggregate
  // record paths cannot see request size and use the base rates.
  over_100k?: { input: number; output: number; cache_read?: number; cache_write?: number; cache_write_5m?: number; cache_write_1h?: number };
};
type PricingMap = Record<string, PricingEntry>;

// Carry the cache tiers through: copying only input/output made the `?? p.input` fallback in the cost loop
// charge cache reads at the full input rate, a 10x overcharge on the term that dominates real traffic.
function pricingFromJson(pricing: Record<string, unknown>): PricingMap {
  const out: PricingMap = {};
  for (const [key, value] of Object.entries(pricing)) {
    const e = value as PricingEntry | null;
    if (e === null || typeof e !== "object" || typeof e.input !== "number" || typeof e.output !== "number") continue;
    out[key] = {
      input: e.input,
      output: e.output,
      ...(typeof e.cache_read === "number" ? { cache_read: e.cache_read } : {}),
      ...(typeof e.cache_write === "number" ? { cache_write: e.cache_write } : {}),
      ...(typeof e.cache_write_5m === "number" ? { cache_write_5m: e.cache_write_5m } : {}),
      ...(typeof e.cache_write_1h === "number" ? { cache_write_1h: e.cache_write_1h } : {}),
      ...(e.over_100k && typeof e.over_100k.input === "number" && typeof e.over_100k.output === "number" ? { over_100k: e.over_100k } : {}),
    };
  }
  return out;
}

export const PRICING: Readonly<Record<string, PricingEntry>> = Object.freeze(pricingFromJson(pricingJson.pricing));

const DEFAULT_PRICING_KEY = "sonnet";

// Per-iteration efficiency record produced elsewhere (providers/provider_cost.ts writeEfficiencyRecord).
// Either cost_usd is present (use directly) or input/output_tokens + model.
export interface EfficiencyRecord {
  cost_usd?: number;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  // Cache tiers. Writers have emitted these since v6.82.0 (the former run.sh check_budget_limit() cost calc) and
  // they dominate real traffic -- a measured iteration shows 797,496 cache-read
  // against 10,272 plain input tokens. Omitting them from this type is what
  // made the fallback price them at zero.
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
}

// ---------------------------------------------------------------------------
// Cost calculation
// ---------------------------------------------------------------------------

// Round to 4 decimals (matches Python `round(total, 4)` in the former run.sh check_budget_limit()).
// Uses Number.EPSILON-style rounding via toFixed for consistency.
function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

// Resolve pricing for a model name, defaulting to sonnet (as the former run.sh check_budget_limit() did). The default serves
// the spend limit only, which must not read an unknown model as free; a figure that is shown is for a pricedModel.
function pricingFor(model: string | undefined): {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
} {
  const key = (model ?? DEFAULT_PRICING_KEY).toLowerCase();
  return PRICING[key] ?? PRICING[exactIdKey(key) ?? ""] ?? PRICING[DEFAULT_PRICING_KEY]!;
}

// The row of a model: its own key (a bare family alias has one), or the versioned id a
// dated id like claude-haiku-5-5-20261006 carries. Nothing else: claude-opus-5-7 is not
// claude-opus-5, and an id with no row has no price.
function exactIdKey(m: string): string | undefined {
  if (Object.hasOwn(PRICING, m)) return m;
  const undated = m.replace(/-20\d{6}$/, "");
  return undated !== m && Object.hasOwn(PRICING, undated) ? undated : undefined;
}
/** True when the price table has a row for this model. A caller that shows a figure asks first: without one the cost is not measured. */
export const pricedModel = (model: string | null | undefined): boolean => exactIdKey((model ?? "").toLowerCase()) !== undefined;

// Calculate total cost from a list of efficiency records.
// Ported from the former run.sh check_budget_limit() Python block.
export function calculateCostFromRecords(records: readonly EfficiencyRecord[], env: Record<string, string | undefined> = process.env): number {
  let total = 0;
  // LOKI_INFERENCE_GEO=us bills 1.1x. Applies to token-priced records only; a recorded cost_usd is the provider's own figure.
  const geo = inferenceGeoMultiplier(env);
  for (const d of records) {
    if (typeof d.cost_usd === "number" && Number.isFinite(d.cost_usd)) {
      total += d.cost_usd;
      continue;
    }
    const p = pricingFor(d.model);
    const inp = typeof d.input_tokens === "number" ? d.input_tokens : 0;
    const out = typeof d.output_tokens === "number" ? d.output_tokens : 0;
    const cRead = typeof d.cache_read_tokens === "number" ? d.cache_read_tokens : 0;
    const cWrite =
      typeof d.cache_creation_tokens === "number" ? d.cache_creation_tokens : 0;
    // Cache tiers fall back to the input rate when a pricing entry predates
    // them. That over-estimates rather than under-estimates: this is a BUDGET
    // circuit breaker, and the safe direction for an unknown rate is to stop
    // sooner, never to keep spending because a table row was missing.
    const readRate = p.cache_read ?? p.input;
    const writeRate = p.cache_write ?? p.input;
    total +=
      ((inp / 1_000_000) * p.input +
        (out / 1_000_000) * p.output +
        (cRead / 1_000_000) * readRate +
        (cWrite / 1_000_000) * writeRate) * geo;
  }
  return round4(total);
}

/**
 * Cache read tokens and the dollars they saved versus billing them at the plain input rate
 * (tokens times the model's input minus cache_read price, from model-pricing.json). Returns null
 * unless EVERY record carries a numeric cache_read_tokens and names a model with a price: a missing key is unmeasured, never 0,
 * and a partial sum is not the run total. A measured 0 returns {0, 0}.
 */
export function cacheSavings(records: readonly Pick<EfficiencyRecord, "model" | "cache_read_tokens">[]): { readTokens: number; savedUsd: number } | null {
  if (records.length === 0) return null;
  let readTokens = 0;
  let saved = 0;
  for (const d of records) {
    const t = d.cache_read_tokens;
    if (typeof t !== "number" || !Number.isFinite(t) || (t > 0 && !pricedModel(d.model))) return null;
    const p = pricingFor(d.model);
    readTokens += t;
    saved += (t / 1_000_000) * (p.input - (p.cache_read ?? p.input));
  }
  return { readTokens, savedUsd: round4(saved) };
}

// Read all .loki/metrics/efficiency/*.json files; bad files are skipped
// (matches Python `except: pass` in the former run.sh check_budget_limit()). Pass `stats` to learn how
// many were skipped.
export function readEfficiencyDir(dir: string, stats?: { skipped: number }): EfficiencyRecord[] {
  if (!existsSync(dir)) return [];
  const records: EfficiencyRecord[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  for (const f of entries) {
    if (!f.endsWith(".json")) continue;
    const fp = join(dir, f);
    try {
      const raw = readFileSync(fp, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        records.push(parsed as EfficiencyRecord);
      } else if (stats) {
        stats.skipped++;
      }
    } catch {
      if (stats) stats.skipped++;
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Rate-limit detection
// ---------------------------------------------------------------------------

// Generic patterns from the former run.sh detect_rate_limit() (case-insensitive grep -E).
const RATE_LIMIT_PATTERN = /(\b429\b|rate.?limit|too many requests|quota exceeded|request limit|retry.?after)/i; // \b429\b: a bare 429 inside a hash, run id or cost figure (sha256:...a429f..., $0.0429) is not a rate limit
// Claude-specific reset format (from the former run.sh parse_claude_reset_time()).
const CLAUDE_RESET_PATTERN = /resets [0-9]+[ap]m/;
// Retry-After header (case-insensitive).
const RETRY_AFTER_PATTERN = /retry.?after:?\s*([0-9]+)/gi;

// Test stdout/stderr text for any rate-limit indicator. Mirrors is_rate_limited
// (the former run.sh detect_rate_limit()). Accepts a single string or an array (we'll concat).
export function isRateLimited(text: string | readonly string[]): boolean {
  const haystack = Array.isArray(text) ? text.join("\n") : (text as string);
  if (!haystack) return false;
  if (RATE_LIMIT_PATTERN.test(haystack)) return true;
  if (CLAUDE_RESET_PATTERN.test(haystack)) return true;
  return false;
}

// Parse Retry-After value (seconds) from log text (from the former run.sh parse_retry_after()).
// Returns the LAST match (bash uses `tail -1`).
export function parseRetryAfter(text: string): number {
  if (!text) return 0;
  RETRY_AFTER_PATTERN.lastIndex = 0;
  let last: number = 0;
  let m: RegExpExecArray | null;
  while ((m = RETRY_AFTER_PATTERN.exec(text)) !== null) {
    const grp = m[1];
    if (grp !== undefined) {
      const n = Number.parseInt(grp, 10);
      if (Number.isFinite(n)) last = n;
    }
  }
  return last;
}

// Calculate fallback backoff from provider RPM (from the former run.sh calculate_rate_limit_backoff()).
// Formula: (120 * 60) / rpm, clamped to [60, 300] seconds.
export function calculateRateLimitBackoff(retryAfter?: number, providerRpm?: number): number {
  // If a retry-after value was supplied and is positive, prefer it directly.
  if (typeof retryAfter === "number" && retryAfter > 0) {
    return retryAfter;
  }
  const rpm = typeof providerRpm === "number" && providerRpm > 0 ? providerRpm : 50;
  let wait = Math.floor((120 * 60) / rpm);
  if (wait < 60) wait = 60;
  if (wait > 300) wait = 300;
  return wait;
}

// E-98e: streamed running usage total for a possibly-killed session; never `result-cost-*` (nothing globs that prefix).
export function partialUsagePath(lokiRoot: string, iteration: string): string {
  return join(lokiRoot, "metrics", `partial-usage-${iteration}.json`);
}

// E-98e: prices a running or killed session's streamed usage, same table a normal record uses; an unmatched model id leaves usd null, never a guess.
export function partialStreamCost(lokiRoot: string, iterationId: string): CostResult {
  const out: CostResult = { usd: null, partialUsd: 0, measuredCount: 0, totalCount: 1, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, model: null, source: "", missing: [iterationId] };
  try {
    const p = partialUsagePath(lokiRoot, iterationId);
    const u = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    out.input_tokens = num(u["input_tokens"]); out.output_tokens = num(u["output_tokens"]);
    out.cache_read_tokens = num(u["cache_read_tokens"]); out.cache_creation_tokens = num(u["cache_creation_tokens"]);
    out.model = typeof u["model"] === "string" ? u["model"] : null;
    out.source = p; out.missing = [];
    const m = out.model?.toLowerCase() ?? "";
    const key = exactIdKey(m);
    if (key) {
      out.usd = calculateCostFromRecords([{ model: key, input_tokens: out.input_tokens, output_tokens: out.output_tokens, cache_read_tokens: out.cache_read_tokens, cache_creation_tokens: out.cache_creation_tokens }]);
      out.partialUsd = out.usd; out.measuredCount = 1;
    }
  } catch { /* no partial file, or unreadable: usd stays null (E-69 semantics) */ }
  if (out.missing.length > 0) out.tokens_measured = { k: 0, n: 1 }; // no usage was read: the record and cost event carry no token keys, never a measured zero (FC-44)
  return out;
}
export function recordPartialStreamCost(lokiRoot: string, iterationId: string, info: EfficiencySessionInfo): CostResult { const out = partialStreamCost(lokiRoot, iterationId); writeEfficiencyRecord(lokiRoot, info, out, "partial-stream"); return out; }

/** P12-22r: shared ledger. One JSON line per priced cost, written with a single O_APPEND write (atomic for small lines). Sum = spend of every unit. */
export function ledgerSum(path: string): number | null {
  try {
    let sum = 0, seeded = false;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      const { usd, seed } = JSON.parse(line) as { usd?: unknown; seed?: unknown };
      if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
      if (seed === true) { if (seeded) continue; seeded = true; }
      sum += usd;
      if (!Number.isFinite(sum)) return null;
    }
    return sum;
  } catch { return null; }
}
