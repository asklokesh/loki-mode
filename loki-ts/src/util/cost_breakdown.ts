// loki-ts/src/util/cost_breakdown.ts
//
// P12-21 (E03): per-stage and retry attribution over the same result-cost records sumResultCosts reads.
// Logic lives here because engine10/cost.ts is at the core line cap. Fails closed: a record whose dollar figure is
// missing, non-finite, negative or all-zero-usage (E-69, same rule as sumResultCosts) makes its stage's usd (and the total) null, never a silent 0.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UNMETERED } from "../providers/provider_cost.ts"; // IMPLEMENT-COST: the CLI invoker's placeholder marker
import pricingJson from "../../data/model-pricing.json" with { type: "json" };
export interface StageCost {
  usd: number | null;
  sessions: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cache_hit_ratio: number | null; // read / (read + creation); null when both are 0, never 0
}
export interface CostBreakdown {
  usd: number | null; // per_stage usd plus children_usd; null when any session's dollars are unknown
  children_usd?: number | null; // this run's child sessions, when it had any; per_stage, retry_usd and savings_usd cover STAGE sessions only
  per_stage: Record<string, StageCost>;
  retry_usd: number | null; // dollars spent in retry sessions (a subset of usd, not added on top)
  retry_sessions: number;
  savings_usd: number | null; // #409: same tokens at the top Claude tier minus actual usd; null when any session's dollars or tokens are unmeasured
}

type Rate = { input: number; output: number; read: number; write: number };
let topRate: Rate | null | undefined;
/** #409: the top Claude tier's per-MTok rates, derived from data/model-pricing.json (highest output rate among non-gpt rows), never a hardcoded id.
 *  null when the table is unreadable: savings then reads "not measured". */
export function topTierRate(): Rate | null {
  if (topRate !== undefined) return topRate;
  let best: Rate | null = null;
  for (const [k, v] of Object.entries(pricingJson.pricing as Record<string, Record<string, unknown>>)) {
    const n = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
    if (k.startsWith("gpt-") || !n(v["input"]) || !n(v["output"])) continue;
    if (!best || v["output"] > best.output) best = { input: v["input"], output: v["output"], read: n(v["cache_read"]) ? v["cache_read"] : v["input"], write: n(v["cache_write_5m"]) ? v["cache_write_5m"] : n(v["cache_write"]) ? v["cache_write"] : v["input"] };
  }
  return (topRate = best);
}
const TOKEN_KEYS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"] as const;
/** Savings = cost of every session's tokens at the top tier minus the actual dollars. null (never 0) when any session lacks a valid dollar figure
 *  or any of the four token counts, or the pricing table gives no top tier. Rounded to 4 places. */
export function savingsUsd(rows: { usd: unknown; tokens: Record<string, unknown>; unmetered?: boolean }[]): number | null {
  const r = topTierRate();
  if (!r || rows.length === 0) return null;
  let actual = 0, cf = 0;
  for (const { usd, tokens, unmetered } of rows) {
    if (unmetered || !validUsd(usd) || TOKEN_KEYS.some((k) => typeof tokens[k] !== "number" || !Number.isFinite(tokens[k]) || (tokens[k] as number) < 0)) return null;
    const t = (k: (typeof TOKEN_KEYS)[number]): number => tokens[k] as number;
    actual += usd;
    cf += (t("input_tokens") * r.input + t("output_tokens") * r.output + t("cache_read_tokens") * r.read + t("cache_creation_tokens") * r.write) / 1_000_000;
  }
  return Math.round((cf - actual) * 1e4) / 1e4;
}

/** #306: the components of the cached prefix. prefixParts hashes each one; prefixSha is the hash of all of them, so a change to ANY component moves it
 *  so a reader can name which one moved. Add a component here and it is covered everywhere (emit, key, label). */
export const PREFIX_COMPONENTS = ["system", "tools", "thinking", "effort", "brief"] as const;
export type PrefixComponent = (typeof PREFIX_COMPONENTS)[number];
export type PrefixParts = Record<PrefixComponent, string>;
const h12 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);
export const prefixParts = (i: { system?: string; tools: readonly string[]; thinking?: string; effort?: string; brief: string }): PrefixParts => ({
  system: h12(i.system ?? ""), tools: h12(i.tools.join(",")), thinking: h12(i.thinking ?? ""), effort: h12(i.effort ?? ""), brief: h12(i.brief.slice(0, 2048)),
});
/** Hash of every prefix component. Compared across a stage's calls so a reader can name which one moved. */
export const prefixSha = (parts: PrefixParts): string => h12(PREFIX_COMPONENTS.map((c) => `${c}=${parts[c]}`).join(";"));
const UNATTRIBUTED = "unattributed";
const validUsd = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const tok = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
// E-69: a dollar figure with all-zero usage is a session that never ran (unless explicitly unmetered), so unknown, not $0
const noUsage = (r: Record<string, unknown>): boolean => r["source"] !== "cli-invoker-unmetered" && ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"].every((k) => tok(r[k]) === 0);
const isRetry = (r: Record<string, unknown>): boolean => r["retry"] === true; // the per-record attempt number is no longer written
const add = (a: number | null, c: number | null): number | null => (a === null || c === null ? null : a + c);

/** `missing` are the run's iterations without a usable dollar figure (absent file, ambiguous resume): any one makes every total unknown. */
export function costBreakdown(recs: { iter: string; rec: Record<string, unknown> }[], missing: string[] = []): CostBreakdown {
  const out: CostBreakdown = { usd: missing.length > 0 ? null : 0, per_stage: {}, retry_usd: missing.length > 0 ? null : 0, retry_sessions: 0, savings_usd: null };
  for (const { rec } of recs) {
    const stage = typeof rec["stage"] === "string" && rec["stage"] ? rec["stage"] : UNATTRIBUTED;
    const s = (out.per_stage[stage] ??= { usd: 0, sessions: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cache_hit_ratio: null });
    const c = validUsd(rec["total_cost_usd"]) && !noUsage(rec) ? rec["total_cost_usd"] : null;
    s.sessions++;
    s.cache_read_tokens += Math.max(0, tok(rec["cache_read_tokens"]));
    s.cache_creation_tokens += Math.max(0, tok(rec["cache_creation_tokens"]));
    const cacheTotal = s.cache_read_tokens + s.cache_creation_tokens;
    s.cache_hit_ratio = cacheTotal > 0 ? s.cache_read_tokens / cacheTotal : null;
    s.usd = add(s.usd, c);
    out.usd = add(out.usd, c);
    if (isRetry(rec)) {
      out.retry_sessions++;
      out.retry_usd = add(out.retry_usd, c);
    }
  }
  if (missing.length === 0) out.savings_usd = savingsUsd(recs.map(({ rec }) => ({ usd: validUsd(rec["total_cost_usd"]) && !noUsage(rec) ? rec["total_cost_usd"] : null, tokens: rec, unmetered: rec["source"] === "cli-invoker-unmetered" })));
  return out;
}

export const CACHE_TTL_5M_MS = 5 * 60_000;
export const CACHE_TTL_1H_MS = 60 * 60_000;
/** Idle time between two same-stage sessions: this session's start (end minus its own runtime) minus the previous session's end. Never negative. */
export const idleGapMs = (endedAtMs: number, durationMs: number, prevEndedAtMs: number): number => Math.max(0, (endedAtMs - durationMs) - prevEndedAtMs);
/** The one TTL rule: 1h only when the wait is over 5m (a 5m cache expires between calls) and under 60m (past that neither TTL hits). */
export const cacheTtlFor = (waitMs: number): "5m" | "1h" => (waitMs > CACHE_TTL_5M_MS && waitMs < CACHE_TTL_1H_MS ? "1h" : "5m");

/** IMPLEMENT-COST: the implement stage's cost split by phase, from each session's own record (<lokiRoot>/metrics/result-cost-<id>.json) and the stage's
 *  tool-less calls. A number a session or route did not record is null, never a guess: the CLI invoker writes an unmetered placeholder (usd, tokens,
 *  turns, tool counts all null), and a phase sums a field only when every one of its sessions has it. `total_usd` is null when any phase is (`measured_usd` sums only the phases that were measured); `unattributed`
 *  lists session ids whose phase could not be named (never priced into another phase). Never throws. */
export interface CostPhaseRow { phase: string; sessions: number; items: number; usd: number | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; turns: number | null; tool_calls: number | null; compactions: number | null; re_reads: number | null }
export function implementCostSplit(lokiRoot: string, sessions: readonly { id: string; phase: string; items?: number }[], calls: readonly { phase: string; usd: number | null }[] = []): { phases: CostPhaseRow[]; total_usd: number | null; measured_usd: number; unattributed: string[] } {
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const rows = new Map<string, CostPhaseRow>(), add = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);
  const row = (phase: string): CostPhaseRow => { const r = rows.get(phase) ?? { phase, sessions: 0, items: 0, usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, turns: 0, tool_calls: 0, compactions: 0, re_reads: 0 }; rows.set(phase, r); return r; };
  for (const s of sessions) {
    let rec: Record<string, unknown> | null = null; try { rec = JSON.parse(readFileSync(join(lokiRoot, "metrics", `result-cost-${s.id}.json`), "utf8")) as Record<string, unknown>; } catch { rec = null; }
    const metered = !!rec && rec["source"] !== UNMETERED && num(rec["total_cost_usd"]) !== null;
    const r = row(s.phase); r.sessions++; r.items += s.items ?? 0;
    r.usd = add(r.usd, metered ? num(rec!["total_cost_usd"]) : null);
    for (const k of ["input_tokens", "output_tokens", "cache_read_tokens"] as const) r[k] = add(r[k], metered ? num(rec![k]) : null);
    r.turns = add(r.turns, num(rec?.["num_turns"])); r.tool_calls = add(r.tool_calls, num(rec?.["tool_calls"])); r.compactions = add(r.compactions, num(rec?.["compactions"])); r.re_reads = add(r.re_reads, num(rec?.["re_reads"]));
  }
  for (const c of calls) { const r = row(c.phase); r.sessions++; r.usd = add(r.usd, c.usd); for (const k of ["input_tokens", "output_tokens", "cache_read_tokens", "turns", "tool_calls", "compactions", "re_reads"] as const) r[k] = null; }
  const phases = [...rows.values()];
  return { phases, total_usd: phases.reduce<number | null>((a, r) => add(a, r.usd), 0), measured_usd: Math.round(phases.reduce((a, r) => a + (r.usd ?? 0), 0) * 1e6) / 1e6, unattributed: sessions.filter((s) => s.phase === "unattributed").map((s) => s.id) };
}
