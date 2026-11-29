// CPE-13: GET /v1/stats/cost?group=day,model,repo,provider&since=. Computed from the runs table only.
// Measured = every session priced (cost_usd set). Partial = some sessions priced, run total unknown (partial_usd counts only the priced ones).
// Unmeasured = no priced session (subscription or local provider): never summed as 0.
import { gte } from "drizzle-orm";
import { runs } from "../../db/schema.ts";
import type { RouteCtx } from "./index.ts";
import { costPerVerified } from "./stats.ts";

export const COST_DIMS = ["day", "model", "repo", "provider"] as const;
type CostDim = (typeof COST_DIMS)[number];

/** NO-DEFAULT-BUDGET: no run has a default dollar cap, API key or subscription (loki-ts/src/e10ext/budget_cap.ts resolveCap); --max-cost, LOKI_BUDGET_LIMIT and loki.yaml budgets.per_run set one. */
export const DEFAULT_API_KEY_CAP_USD: number | null = null;

const NONE = "unknown";
type Run = typeof runs.$inferSelect;
type Acc = { key: Record<string, string>; runs: number; measured_runs: number; partial_runs: number; unmeasured_runs: number; measured_usd: number; partial_usd: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; tk: number; tn: number };
const mk = (key: Record<string, string>): Acc => ({ key, runs: 0, measured_runs: 0, partial_runs: 0, unmeasured_runs: 0, measured_usd: 0, partial_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, tk: 0, tn: 0 });
const add = (a: Acc, r: Run) => {
  a.runs++;
  if (r.costUsd !== null) { a.measured_runs++; a.measured_usd += r.costUsd; }
  else if (r.measuredSessions > 0) { a.partial_runs++; a.partial_usd += r.partialUsd; }
  else a.unmeasured_runs++;
  a.input_tokens += r.inputTokens; // L002: uncached input; cache reads and writes are summed apart
  a.output_tokens += r.outputTokens;
  a.cache_read_tokens += r.cacheReadTokens;
  a.cache_creation_tokens += r.cacheCreationTokens;
  if (r.tokenSessions !== null) { a.tk += r.tokenSessions; a.tn += r.totalSessions; } // FC-44: sessions that carried usage, of all cost events
};
const dimVal = (d: CostDim, r: Run): string =>
  d === "day" ? (r.startedAt ? r.startedAt.slice(0, 10) : NONE) : d === "model" ? (r.model ?? NONE) : d === "provider" ? (r.provider ?? NONE) : (r.originRepo ?? NONE);
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const out = (a: Acc) => ({ ...a.key, runs: a.runs, measured_runs: a.measured_runs, partial_runs: a.partial_runs, unmeasured_runs: a.unmeasured_runs, measured_usd: round(a.measured_usd), partial_usd: round(a.partial_usd), input_tokens: a.input_tokens, output_tokens: a.output_tokens, cache_read_tokens: a.cache_read_tokens, cache_creation_tokens: a.cache_creation_tokens, ...(a.tk < a.tn ? { token_sessions: a.tk, token_sessions_total: a.tn } : {}) });

export function mount(ctx: RouteCtx): void {
  // B8: per-repo breakdown. total_usd sums measured runs only (never invents a zero); avg_usd is over measured runs.
  // L002: verified_runs and usd_per_verified come from stats.ts costPerVerified, the one cost-per-VERIFIED definition (plain VERIFIED only, finished priced runs).
  ctx.app.get("/v1/cost/repos", (c) => {
    const g = new Map<string, Run[]>();
    for (const r of ctx.db.select().from(runs).all()) {
      const k = r.originRepo ?? "(unknown)";
      g.set(k, [...(g.get(k) ?? []), r]);
    }
    const rows = [...g.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([repo, rs]) => {
      const priced = rs.filter((r) => r.costUsd !== null), usd = priced.reduce((t, r) => t + r.costUsd!, 0), cpv = costPerVerified(rs);
      return {
        repo, runs: rs.length, total_usd: round(usd), avg_usd: priced.length ? round(usd / priced.length) : null,
        verified_runs: cpv.verified_runs, usd_per_verified: cpv.value, usd_per_verified_n: cpv.n,
      };
    });
    return c.json({ rows });
  });
  ctx.app.get("/v1/stats/cost", (c) => {
    const dims = (c.req.query("group") ?? "day").split(",").map((s) => s.trim()).filter(Boolean) as CostDim[];
    if (dims.length === 0 || dims.some((d) => !COST_DIMS.includes(d))) {
      return c.json({ error: `group must be a comma list of ${COST_DIMS.join(", ")}` }, 400);
    }
    const since = c.req.query("since");
    if (since !== undefined && Number.isNaN(Date.parse(since))) return c.json({ error: "since must be an ISO date" }, 400);
    const q = ctx.db.select().from(runs);
    const all = since ? q.where(gte(runs.startedAt, since)).all() : q.all();

    const groups = new Map<string, Acc>();
    const total = mk({});
    let priced = 0, unpriced = 0;
    for (const r of all) {
      const key: Record<string, string> = {};
      for (const d of dims) key[d] = dimVal(d, r);
      const id = dims.map((d) => key[d]).join("\u0000");
      let g = groups.get(id);
      if (!g) { g = mk(key); groups.set(id, g); }
      add(g, r);
      add(total, r);
      if (r.measuredSessions > 0) priced++; else unpriced++;
    }
    const rows = [...groups.values()].map(out).sort((a, b) => {
      for (const d of dims) {
        const x = (a as Record<string, unknown>)[d] as string, y = (b as Record<string, unknown>)[d] as string;
        if (x !== y) return d === "day" ? y.localeCompare(x) : x.localeCompare(y);
      }
      return 0;
    });
    const { runs: n, ...rest } = out(total);
    return c.json({
      group: dims, since: since ?? null, rows,
      totals: { runs: n, ...rest },
      // A run with at least one priced session ran on an API key; one with none ran on a subscription or local provider.
      budget: { api_key_default_cap_usd: DEFAULT_API_KEY_CAP_USD, subscription_cap: null, api_key_runs: priced, subscription_runs: unpriced },
    });
  });
}
