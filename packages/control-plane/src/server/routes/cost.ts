// CPE-13: GET /v1/stats/cost?group=day,model,repo,provider&since=. Computed from the runs table only.
// Measured = every session priced (cost_usd set). Partial = some sessions priced, run total unknown (partial_usd counts only the priced ones).
// Unmeasured = no priced session (subscription or local provider): never summed as 0.
import { and, gte, lt, sql, type SQL } from "drizzle-orm";
import type { Db } from "../../db/migrate.ts";
import { projectRepos, runs, teamRepos } from "../../db/schema.ts";
import { orgRepos, teamRepoList } from "../../db/tenancy.ts";
import type { RouteCtx } from "./index.ts";
import { costPerVerified, labelVersions } from "./stats.ts";

// B3 BUDGETS AND METERING. Period usage for a budget check (GET /v1/cost/usage) and a metering statement (GET /v1/cost/metering), both from the
// runs table by SQL aggregates over a started_at range (index runs_started), never by loading the rows: at 5000 runs in a period, one range scan
// of 5000 rows plus one primary-key probe per run for its run.started event. A run belongs to the period its started_at falls in (since
// inclusive, until exclusive; UTC ISO times ending in Z); a row with no started_at is in no period. Dollars are summed as whole micro-dollars
// (each run's cost_usd rounded half away from zero to 1e-6 USD first), so every sum adds exactly and the repositories sum to their organisation.
// Organisation and team membership come only from the owner-written project_repos and team_repos rows (lesson 1), never from a checkout.
// Owner only in this release: both routes are `machine` in auth.ts ROUTE_SCOPES (not filtered by organisation for scoped tokens).
const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
export const METER_BY = ["org", "team", "repo", "change"] as const;
type MeterBy = (typeof METER_BY)[number];
const USAGE_COLS = {
  runs: sql<number>`count(*)`,
  unpriced: sql<number>`coalesce(sum(case when ${runs.costUsd} is null then 1 else 0 end), 0)`,
  pricedMicros: sql<number>`coalesce(sum(case when ${runs.costUsd} is not null then cast(round(${runs.costUsd} * 1000000) as integer) else 0 end), 0)`,
  partialMicros: sql<number>`coalesce(sum(case when ${runs.costUsd} is null then cast(round(${runs.partialUsd} * 1000000) as integer) else 0 end), 0)`,
  input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)`, output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)`,
  cacheRead: sql<number>`coalesce(sum(${runs.cacheReadTokens}), 0)`, cacheCreation: sql<number>`coalesce(sum(${runs.cacheCreationTokens}), 0)`,
  sessions: sql<number>`coalesce(sum(${runs.totalSessions}), 0)`, measured: sql<number>`coalesce(sum(${runs.measuredSessions}), 0)`,
  // runs whose run.started (seq 0 of the signed log; the outer columns are written qualified, since drizzle leaves them bare and they would bind to e) says the start was allowed with LOKI_BUDGET_OFFLINE=1 and no usage read
  unmetered: sql<number>`coalesce(sum(case when exists (select 1 from events e where e.source_id = "runs"."source_id" and e.run_id = "runs"."run_id" and e.seq = 0 and e.type = 'run.started' and json_extract(e.data, '$.budget') = 'unmetered') then 1 else 0 end), 0)`,
};
type UsageAgg = { runs: number; unpriced: number; pricedMicros: number; partialMicros: number; input: number; output: number; cacheRead: number; cacheCreation: number; sessions: number; measured: number; unmetered: number };
const ZERO: UsageAgg = { runs: 0, unpriced: 0, pricedMicros: 0, partialMicros: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, sessions: 0, measured: 0, unmetered: 0 };
const addAgg = (a: UsageAgg, b: UsageAgg): UsageAgg => Object.fromEntries(Object.keys(ZERO).map((k) => [k, a[k as keyof UsageAgg] + Number(b[k as keyof UsageAgg] ?? 0)])) as UsageAgg;
const inPeriod = (since: string, until: string): SQL => and(gte(runs.startedAt, since), lt(runs.startedAt, until))!;
const repoIn = (list: readonly string[]): SQL => (list.length ? sql`lower(${runs.originRepo}) in (${sql.join(list.map((r) => sql`${r}`), sql`, `)})` : sql`0`);

/** The UTC calendar period (day, week from Monday, month) holding `at`; the same windows src/policies/engine.js periodWindow uses. */
export function meterPeriod(period: string, at: number): { since: string; until: string } | null {
  const d = new Date(at), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate(), back = (d.getUTCDay() + 6) % 7;
  const w = period === "day" ? [Date.UTC(y, m, day), Date.UTC(y, m, day + 1)] : period === "week" ? [Date.UTC(y, m, day - back), Date.UTC(y, m, day - back + 7)] : period === "month" ? [Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1)] : null;
  return w ? { since: new Date(w[0]!).toISOString(), until: new Date(w[1]!).toISOString() } : null;
}
/** since/until from the query: both given (UTC ISO, ending in Z), or period (day|week|month, default month) at `at` (default now). */
export function windowOf(q: (k: string) => string | undefined, nowMs: number = Date.now()): { since: string; until: string; period: string | null } | { error: string } {
  const since = q("since"), until = q("until");
  if (since !== undefined || until !== undefined) {
    if (!since || !until || !ISO_Z.test(since) || !ISO_Z.test(until) || !(Date.parse(since) < Date.parse(until))) return { error: "since and until must both be UTC ISO times ending in Z, since before until" };
    return { since, until, period: null };
  }
  const period = q("period") ?? "month", atRaw = q("at"), at = atRaw === undefined ? nowMs : Date.parse(atRaw);
  if (Number.isNaN(at)) return { error: "at must be an ISO time" };
  const w = meterPeriod(period, at);
  return w ? { ...w, period } : { error: "period must be day, week or month" };
}
const usageOf = (db: Db, where: SQL): UsageAgg => db.select(USAGE_COLS).from(runs).where(where).get() ?? ZERO;

/** One metering row: dollars only when every run is priced (else null, "not priced"), the measured dollars as a stated lower bound, tokens, sessions. */
export function meterRow(a: UsageAgg) {
  return {
    runs: a.runs, priced_runs: a.runs - a.unpriced, unpriced_runs: a.unpriced, unmetered_runs: a.unmetered,
    usd: a.unpriced === 0 ? a.pricedMicros / 1e6 : null, ...(a.unpriced > 0 ? { usd_note: "not priced" } : {}),
    usd_micros: a.unpriced === 0 ? a.pricedMicros : null, measured_usd_micros: a.pricedMicros + a.partialMicros,
    input_tokens: a.input, output_tokens: a.output, cache_read_tokens: a.cacheRead, cache_creation_tokens: a.cacheCreation, tokens: a.input + a.output + a.cacheRead + a.cacheCreation,
    sessions: a.sessions, measured_sessions: a.measured, measured_share: a.sessions > 0 ? Math.round((a.measured / a.sessions) * 1e4) / 1e4 : null,
  };
}
export const METER_DEFINITIONS = {
  runs: "runs whose started_at is in [since, until); denominator of every other figure in the row",
  usd: "sum of the runs' cost_usd, each rounded half away from zero to a micro-dollar; null (not priced) when any run in the row is unpriced, never a partial sum shown as a total",
  measured_usd_micros: "dollars actually priced, in micro-dollars: priced runs' cost plus the priced sessions of unpriced runs; a lower bound when unpriced_runs > 0",
  tokens: "input (uncached) + output + cache_read + cache_creation tokens, as each run's cost events reported them",
  sessions: "cost events (one per model session) of the runs; measured_sessions are those that carried a price",
  measured_share: "measured_sessions / sessions (null with no sessions)",
  unmetered_runs: "runs started with LOKI_BUDGET_OFFLINE=1: allowed with no usage read, under the per-run cap only",
};
const NONE_KEY: Record<MeterBy, string> = { org: "(no organisation)", team: "(no team)", repo: "(no repository)", change: "(no change)" };
const SHARED_NOTE: Partial<Record<MeterBy, string>> = {
  org: "a repository in several organisations is counted in each, so organisation rows can sum to more than the total",
  team: "a repository in several teams is counted in each, so team rows do not sum to the organisation figure or the total",
};

/** The metering statement for one period grouped by org, team, repo or change. org and team fold the per-repository aggregates through
 *  project_repos and team_repos, so a group's figure is the exact sum of its repositories' (integers). `totals` is every run in the period. */
export function metering(db: Db, by: MeterBy, since: string, until: string) {
  const where = inPeriod(since, until);
  const rows = new Map<string, UsageAgg>();
  if (by === "change") {
    for (const r of db.select({ k: runs.changeId, ...USAGE_COLS }).from(runs).where(where).groupBy(runs.changeId).all()) rows.set(r.k ?? NONE_KEY.change, addAgg(rows.get(r.k ?? NONE_KEY.change) ?? ZERO, r));
  } else {
    const perRepo = db.select({ k: sql<string>`lower(coalesce(${runs.originRepo}, ''))`, ...USAGE_COLS }).from(runs).where(where).groupBy(sql`lower(coalesce(${runs.originRepo}, ''))`).all();
    const groupsOf = new Map<string, Set<string>>(), put = (repo: string, g: string) => { const k = repo.toLowerCase(); if (!groupsOf.has(k)) groupsOf.set(k, new Set()); groupsOf.get(k)!.add(g); };
    if (by === "org") for (const x of db.select().from(projectRepos).all()) put(x.repo, x.orgId);
    if (by === "team") for (const x of db.select().from(teamRepos).all()) put(x.repo, `${x.orgId}/${x.teamId}`);
    for (const r of perRepo) {
      const keys = by === "repo" ? [r.k || NONE_KEY.repo] : [...(groupsOf.get(r.k) ?? [NONE_KEY[by]])];
      for (const k of keys) rows.set(k, addAgg(rows.get(k) ?? ZERO, r));
    }
  }
  const out = [...rows.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([k, a]) => ({ [by]: k, ...meterRow(a) }));
  const note = SHARED_NOTE[by];
  const totals = meterRow(usageOf(db, where));
  return { by, since, until, rows: out, totals, unmetered: `${totals.unmetered_runs} runs started unmetered`, ...(note ? { note } : {}), definitions: METER_DEFINITIONS };
}
const csvCell = (v: unknown): string => { const t = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
export const METER_CSV_COLS = ["runs", "priced_runs", "unpriced_runs", "unmetered_runs", "usd", "measured_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "tokens", "sessions", "measured_sessions", "measured_share"] as const;
/** CSV of a metering statement: one line per group and a TOTAL line; usd is empty and usd_note reads "not priced" when any run is unpriced. */
export function meteringCsv(m: ReturnType<typeof metering>): string {
  const line = (key: string, r: ReturnType<typeof meterRow>) => [key, m.since, m.until, ...METER_CSV_COLS.map((c) => c === "usd" ? (r.usd_micros === null ? "" : (r.usd_micros / 1e6).toFixed(6)) : c === "measured_usd" ? (r.measured_usd_micros / 1e6).toFixed(6) : r[c]), r.usd_micros === null ? "not priced" : ""].map(csvCell).join(",");
  return [[m.by, "since", "until", ...METER_CSV_COLS, "usd_note"].join(","), ...m.rows.map((r) => line(String((r as Record<string, unknown>)[m.by]), r)), line("TOTAL", m.totals)].join("\n") + "\n";
}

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
  // B3: the period usage one budget is checked against. Exactly one scope: repo=owner/repo, org=ID, or org=ID&team=ID. run_repo=owner/repo
  // (the run about to start) is answered with applies: whether that repository is in the scope by this server's own lists (lesson 1: a
  // checkout's declared scope never decides it). An organisation or team with no repositories here is 404 not_determinable, never a zero.
  ctx.app.get("/v1/cost/usage", (c) => {
    const w = windowOf((k) => c.req.query(k));
    if ("error" in w) return c.json({ error: w.error }, 400);
    const repo = c.req.query("repo")?.trim().toLowerCase(), org = c.req.query("org")?.trim(), team = c.req.query("team")?.trim(), runRepo = c.req.query("run_repo")?.trim().toLowerCase();
    if ((repo ? 1 : 0) + (org ? 1 : 0) !== 1 || (team && !org)) return c.json({ error: "name exactly one scope: repo, org, or org with team" }, 400);
    const list = repo ? [repo] : team ? teamRepoList(ctx.db, org!, team) : orgRepos(ctx.db, org!);
    if (list.length === 0) return c.json({ error: `usage not determinable: ${team ? `team ${org}/${team}` : `organisation ${org}`} has no repositories in this Control Plane (loki control tenancy ${team ? `team repos ${org} ${team} owner/repo` : `org repos ${org} --add owner/repo`})`, not_determinable: true }, 404);
    const a = usageOf(ctx.db, and(inPeriod(w.since, w.until), repoIn(list))!);
    return c.json({ scope: repo ? { repo } : team ? { org, team } : { org }, since: w.since, until: w.until, repositories: list.length, ...(runRepo !== undefined ? { applies: list.includes(runRepo) } : {}), ...meterRow(a) });
  });
  // B3: the metering statement, JSON or CSV (format=csv), grouped by org, team, repo or change (by=, default org) for one period.
  ctx.app.get("/v1/cost/metering", (c) => {
    const w = windowOf((k) => c.req.query(k));
    if ("error" in w) return c.json({ error: w.error }, 400);
    const by = (c.req.query("by") ?? "org") as MeterBy;
    if (!METER_BY.includes(by)) return c.json({ error: `by must be one of ${METER_BY.join(", ")}` }, 400);
    const m = { ...metering(ctx.db, by, w.since, w.until), period: w.period };
    return c.req.query("format") === "csv" ? c.body(meteringCsv(m), 200, { "content-type": "text/csv; charset=utf-8" }) : c.json(m);
  });
  // B8: per-repo breakdown. total_usd sums measured runs only (never invents a zero); avg_usd is over measured runs.
  // L002: verified_runs and usd_per_verified come from stats.ts costPerVerified, the one cost-per-VERIFIED definition (plain VERIFIED only, finished priced runs).
  ctx.app.get("/v1/cost/repos", (c) => {
    const g = new Map<string, Run[]>();
    for (const r of labelVersions(ctx.db, ctx.db.select().from(runs).all())) {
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
