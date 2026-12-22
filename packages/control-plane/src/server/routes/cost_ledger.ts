// CPE24-P1: the per-checkout cost ledger, ported from dashboard/server.py (/api/cost, /api/cost/timeline). Same on-disk sources:
// <repo>/.loki/metrics/efficiency/iteration-*.json, metrics/budget.json, context/tracking.json, proofs/<run>/proof.json, pricing.json.
// A run works in a worktree of its own by default, so its sessions are not in those files: they are read from the cost events of its log (readRun).
// Honest data: a present record is not a measurement. Anything not measured is null, never a summed 0.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { endedCostUsd, fold, readEvents, runCostUsd } from "../../../../../loki-ts/src/engine10/events.ts";
import { repoRuns, runDirsIn, runHome } from "../../../../../loki-ts/src/util/repo_record.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { PRICING } from "../../../../../loki-ts/src/runner/budget.ts";

type Rec = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export const MEASURED_FIELDS = ["cost_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"] as const;
export const BUDGET_WARN_FRACTION = 0.8;
export const NOT_MEASURED = "not measured";

export function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** One record carries an observed (non-zero numeric) value in at least one measured field; mirrors autonomy/lib/efficiency_cost.py record_is_measured. */
export function recordIsMeasured(rec: unknown, skip?: string): boolean {
  if (!isObj(rec)) return false;
  return MEASURED_FIELDS.some((k) => k !== skip && isNum(rec[k]) && rec[k] !== 0);
}

/** The engine's one price table (loki-ts/data/model-pricing.json), under the run folder's own pricing.json when it has one. */
function pricing(lokiDir: string): Record<string, Rec> {
  const d = readJson(join(lokiDir, "pricing.json"));
  const models = isObj(d) && isObj(d.models) ? (d.models as Record<string, Rec>) : {};
  return { ...(PRICING as unknown as Record<string, Rec>), ...models };
}

/** Token-priced USD with cache tiers, or null for a model the table has no row for (never another model's price). A row with no cache rate uses the input
 *  rate's usual share. */
export function modelCost(table: Record<string, Rec>, model: string, inp: number, out: number, cr = 0, cw = 0): number | null {
  const m = model.toLowerCase(), p = table[m] ?? table[m.replace(/-20\d{6}$/, "")];
  if (!p || !isNum(p.input) || !isNum(p.output)) return null;
  const crr = isNum(p.cache_read) ? p.cache_read : p.input * 0.1;
  const cwr = isNum(p.cache_write) ? p.cache_write : p.input * 1.25;
  return r6((inp * p.input + out * p.output + cr * crr + cw * cwr) / 1e6);
}

/** Parsed iteration-*.json records in filename order (the file set the budget breaker reads). */
export function iterationRecords(lokiDir: string): Rec[] {
  const dir = join(lokiDir, "metrics", "efficiency");
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => /^iteration-.*\.json$/.test(n)).sort(); } catch { return []; }
  const out: Rec[] = [];
  for (const n of names) { const d = readJson(join(dir, n)); if (isObj(d)) out.push(d); }
  return out;
}

/** What one run's own log says of it: where it is, when it began and ended, what it cost, and one record for each session, in the shape of an iteration
 *  record. usd null: not every session had a price, or the log was changed. */
export interface RunRead { phase: string; started_at: string | null; ended_at: string | null; usd: number | null; sessions: Rec[] }
const NOTHING_READ: RunRead = { phase: "", started_at: null, ended_at: null, usd: null, sessions: [] };
const runsRead = new Map<string, { size: number; mtime: number; read: RunRead }>();
/** Read once for each state of the file: a repository can hold hundreds of ended runs, and a page asks for all of them every few seconds. */
export function readRun(dir: string): RunRead {
  const file = join(dir, "events.jsonl");
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) return NOTHING_READ;
  const had = runsRead.get(file);
  if (had && had.size === st.size && had.mtime === st.mtimeMs) return had.read;
  let events: ReturnType<typeof readEvents>;
  try {
    events = readEvents(file);
  } catch {
    return NOTHING_READ;
  }
  const f = fold(events);
  const goesOn = events.findLastIndex((e) => e.type === "run.resumed") > events.findLastIndex((e) => e.type === "run.completed"); // it ended, and a person continued it
  const ended = goesOn ? null : f.run.completed;
  const done = ended?.data.cost_usd;
  const lokiDir = dirname(dirname(dir));
  const summed = (ended ? endedCostUsd : runCostUsd)(events, f.run.tampered, lokiDir);
  const usd = f.run.tampered ? null : isNum(done) ? done : summed; // the total sealed at its end counts helper calls whose records went with the worktree
  const read: RunRead = {
    phase: events.findLast((e) => !!e.stage)?.stage ?? "",
    started_at: f.run.started?.ts ?? null,
    ended_at: ended?.ts ?? null,
    usd: usd === null ? null : r6(usd),
    sessions: f.run.tampered ? [] : events.filter((e) => e.type === "cost").map((e, i) => ({ ...e.data, cost_usd: e.data.usd, stage: e.stage, iteration: i + 1, timestamp: e.ts })),
  };
  runsRead.set(file, { size: st.size, mtime: st.mtimeMs, read });
  return read;
}
/** The sessions of this repository's runs that worked outside this folder. */
export function sessionsElsewhere(repoDir: string): Rec[] {
  const here = join(lokiDirOf(repoDir), "runs");
  return repoRuns(repoDir).filter((r) => dirname(r.dir) !== here).flatMap((r) => readRun(r.dir).sessions);
}
/** The sessions of the newest run when it worked outside this folder. */
function newestElsewhere(repoDir: string): Rec[] | undefined {
  const at = runHome(repoDir);
  return at ? readRun(join(at.loki, "runs", at.runId)).sessions : undefined;
}

const num0 = (v: unknown) => (isNum(v) ? v : 0);
/** One record's dollars: its own figure, else its tokens at its model's price, else null (not measured). A record with no tokens cost nothing. */
const priced = (table: Record<string, Rec>, d: Rec): number | null =>
  d.cost_usd === null || d.cost_usd === undefined
    ? !recordIsMeasured(d) ? 0 : modelCost(table, String(d.model ?? "unknown"), num0(d.input_tokens), num0(d.output_tokens), num0(d.cache_read_tokens), num0(d.cache_creation_tokens))
    : num0(d.cost_usd);

interface Bucket { input_tokens: number; output_tokens: number; cost_usd: number; measured: boolean; tokens_measured: boolean; unpriced?: boolean }

/** `elsewhere`: the sessions of runs that worked outside this folder. */
export function costSnapshot(lokiDir: string, elsewhere: readonly Rec[] = []) {
  const table = pricing(lokiDir);
  let tIn = 0, tOut = 0, tCr = 0, tCw = 0, est = 0;
  let recorded = false, unknownUsd = false;
  const byPhase: Record<string, Bucket> = {}, byModel: Record<string, Bucket> = {};
  for (const d of [...iterationRecords(lokiDir), ...elsewhere]) {
    const measured = recordIsMeasured(d);
    if (measured) recorded = true;
    const tokMeasured = recordIsMeasured(d, "cost_usd");
    const inp = num0(d.input_tokens), out = num0(d.output_tokens), cr = num0(d.cache_read_tokens), cw = num0(d.cache_creation_tokens);
    const model = String(d.model ?? "unknown").toLowerCase();
    const phase = String(d.phase ?? d.stage ?? "unknown");
    tIn += inp; tOut += out; tCr += cr; tCw += cw;
    const cost = priced(table, d);
    if (cost === null) unknownUsd = true;
    est += cost ?? 0;
    for (const [bucket, name] of [[byPhase, phase], [byModel, model]] as const) {
      const b = (bucket[name] ??= { input_tokens: 0, output_tokens: 0, cost_usd: 0, measured: false, tokens_measured: false });
      b.input_tokens += inp; b.output_tokens += out; b.cost_usd += cost ?? 0;
      b.measured ||= measured; b.tokens_measured ||= tokMeasured; b.unpriced ||= cost === null;
    }
  }
  if (tIn === 0 && tOut === 0) {
    const ctx = readJson(join(lokiDir, "context", "tracking.json"));
    const totals = isObj(ctx) && isObj(ctx.totals) ? ctx.totals : {};
    tIn = num0(totals.total_input); tOut = num0(totals.total_output);
    if (tIn > 0 || tOut > 0) {
      recorded = true;
      if (isNum(totals.total_cost_usd)) est = totals.total_cost_usd; else unknownUsd = true;
      const model = String((isObj(ctx) && ctx.provider) || "unknown").toLowerCase();
      const per = isObj(ctx) && Array.isArray(ctx.per_iteration) ? ctx.per_iteration : [];
      for (const it of per) {
        if (!isObj(it)) continue;
        const b = (byModel[model] ??= { input_tokens: 0, output_tokens: 0, cost_usd: 0, measured: false, tokens_measured: true });
        b.input_tokens += num0(it.input_tokens); b.output_tokens += num0(it.output_tokens);
        if (isNum(it.cost_usd)) { b.cost_usd += it.cost_usd; b.measured = true; }
      }
    }
  }
  let limit: number | null = null, used: number | null = null, remaining: number | null = null;
  const bd = readJson(join(lokiDir, "metrics", "budget.json"));
  if (isObj(bd) && isNum(bd.limit)) {
    limit = bd.limit;
    if (recorded && !unknownUsd) { used = est; remaining = Math.max(0, limit - used); }
  }
  const readIn = tIn + tCr;
  const fmt = (m: Record<string, Bucket>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, {
    input_tokens: v.tokens_measured ? v.input_tokens : null, output_tokens: v.tokens_measured ? v.output_tokens : null,
    cost_usd: v.measured && !v.unpriced ? r6(v.cost_usd) : null,
  }]));
  return {
    total_input_tokens: recorded ? tIn : null, total_output_tokens: recorded ? tOut : null,
    total_cache_read_tokens: recorded ? tCr : null, total_cache_creation_tokens: recorded ? tCw : null,
    total_tokens: recorded ? tIn + tOut + tCr + tCw : null,
    cache_hit_ratio: readIn > 0 ? Math.round((tCr / readIn) * 1e4) / 1e4 : null,
    estimated_cost_usd: recorded && !unknownUsd ? r6(est) : null,
    cost_recorded: recorded,
    by_phase: fmt(byPhase), by_model: fmt(byModel),
    budget_limit: limit, budget_used: limit !== null && used !== null ? r6(used) : null, budget_remaining: remaining !== null ? r6(remaining) : null,
    ...(recorded ? {} : { not_measured: NOT_MEASURED }),
  };
}

export function budgetStatus(used: number | null, limit: number | null): "none" | "unknown" | "ok" | "warn" | "exceeded" {
  if (limit === null || limit <= 0) return "none";
  if (used === null) return "unknown";
  if (used >= limit) return "exceeded";
  return used >= BUDGET_WARN_FRACTION * limit ? "warn" : "ok";
}

export function budgetSnapshot(lokiDir: string, elsewhere: readonly Rec[] = []) {
  const table = pricing(lokiDir);
  let total = 0, recorded = false, unmeasured = 0;
  for (const d of [...iterationRecords(lokiDir), ...elsewhere]) {
    const usd = priced(table, d);
    if (recordIsMeasured(d) && usd !== null) recorded = true; else unmeasured++;
    total += usd ?? 0;
  }
  let limit: number | null = null;
  const bd = readJson(join(lokiDir, "metrics", "budget.json"));
  if (isObj(bd)) { const l = bd.limit || bd.budget_limit; limit = isNum(l) ? l : null; }
  if (limit === null && process.env.LOKI_BUDGET_LIMIT) { const e = Number(process.env.LOKI_BUDGET_LIMIT); if (Number.isFinite(e)) limit = e; }
  const used = recorded ? r6(total) : null;
  const ok = limit !== null && limit > 0 && used !== null;
  const status = budgetStatus(used, limit);
  return {
    limit, used, remaining: ok ? r6(Math.max(0, limit! - used!)) : null, percent_used: ok ? Math.round((used! / limit!) * 1e4) / 100 : null,
    status, warn_threshold_percent: Math.round(BUDGET_WARN_FRACTION * 100), exceeded: status === "exceeded", partial: recorded && unmeasured > 0,
  };
}

/** `runs`: every run of the repository, oldest first. `current`: the sessions of the newest run, where it worked outside this folder. `elsewhere`: the
 *  sessions of all that did. */
export function costTimeline(lokiDir: string, o: { runs?: readonly string[]; current?: readonly Rec[]; elsewhere?: readonly Rec[] } = {}) {
  const runDirs = o.runs ?? runDirsIn(join(lokiDir, "runs"));
  const current = o.current ?? iterationRecords(lokiDir);
  const table = pricing(lokiDir);
  const recs = current.map((d, i) => ({ d, i }))
    .sort((a, b) => (num0(Number(a.d.iteration)) - num0(Number(b.d.iteration))) || a.i - b.i).map((x) => x.d);
  const iterations: Rec[] = [];
  let cum = 0, recorded = false, unmeasured = 0;
  for (const d of recs) {
    const measured = recordIsMeasured(d), usd = priced(table, d), dollars = measured && usd !== null;
    if (dollars) recorded = true; else unmeasured++;
    const model = String(d.model ?? "unknown").toLowerCase();
    cum += usd ?? 0;
    iterations.push({
      iteration: d.iteration ?? null, timestamp: d.timestamp ?? null, model: d.model ? model : null, phase: d.phase ?? "unknown", provider: d.provider ?? null,
      input_tokens: measured ? num0(d.input_tokens) : null, output_tokens: measured ? num0(d.output_tokens) : null,
      cost_usd: dollars ? r6(usd) : null, cumulative_usd: dollars ? r6(cum) : null,
    });
  }
  const runs: Rec[] = [];
  let projectTotal = 0, runsMeasured = 0;
  // One row per sealed run receipt; generated_at is when the receipt was written.
  for (const dir of runDirs) {
    const rp = join(dir, "receipt.json");
    let sealed: string | null = null;
    try { sealed = statSync(rp).mtime.toISOString(); } catch { continue; }
    const p = readJson(rp);
    if (!isObj(p)) continue;
    const cost = isObj(p.cost) ? p.cost : {};
    const usd = isNum(cost.usd) ? cost.usd : null;
    if (usd !== null) { projectTotal += usd; runsMeasured++; }
    runs.push({
      run_id: p.run_id ?? basename(dir), generated_at: sealed, model: typeof p.model === "string" ? p.model : null,
      cost_usd: usd !== null ? r6(usd) : null, cost_partial: isNum(cost.measured_sessions) && isNum(cost.total_sessions) && cost.measured_sessions < cost.total_sessions,
      final_verdict: typeof p.verdict === "string" ? p.verdict : null,
    });
  }
  runs.sort((a, b) => String(b.generated_at ?? "").localeCompare(String(a.generated_at ?? "")));
  return {
    current_run: { iterations, total_usd: recorded ? r6(cum) : null, cost_recorded: recorded, partial: recorded && unmeasured > 0, unmeasured_iterations: unmeasured },
    runs, runs_count: runs.length,
    project_total_usd: runsMeasured ? r6(projectTotal) : null, project_total_partial: runsMeasured > 0 && runsMeasured < runs.length,
    budget: budgetSnapshot(lokiDir, o.elsewhere),
    ...(recorded || runsMeasured ? {} : { not_measured: NOT_MEASURED }),
  };
}

export const lokiDirOf = (repoDir: string) => join(repoDir, ".loki");
export const lokiDirExists = (repoDir: string) => existsSync(lokiDirOf(repoDir));

export function mount(ctx: RouteCtx): void {
  // Disk-reading routes: with a token the bearer (tokenGuard) is the gate; without one they are loopback-only, like the probe routes.
  const deny = { error: "loopback only without a token" };
  ctx.app.get("/v1/cost/snapshot", (c) => (probeAllowed(ctx, c) ? c.json(costSnapshot(lokiDirOf(ctx.repoDir), sessionsElsewhere(ctx.repoDir))) : c.json(deny, 403)));
  ctx.app.get("/v1/cost/timeline", (c) => (probeAllowed(ctx, c) ? c.json(costTimeline(lokiDirOf(ctx.repoDir), { runs: repoRuns(ctx.repoDir).map((r) => r.dir), current: newestElsewhere(ctx.repoDir), elsewhere: sessionsElsewhere(ctx.repoDir) })) : c.json(deny, 403)));
}
