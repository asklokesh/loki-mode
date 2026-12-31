// CPE24-P1: the per-checkout cost ledger, ported from dashboard/server.py (/api/cost, /api/cost/timeline). Same on-disk sources:
// <repo>/.loki/metrics/efficiency/iteration-*.json, metrics/budget.json, context/tracking.json, proofs/<run>/proof.json, pricing.json.
// A run works in a worktree of its own by default, so its sessions are not in those files: they are read from the cost events of its log (readRun).
// Honest data: a present record is not a measurement. Anything not measured is null, never a summed 0.
import { readState } from "../../../../../loki-ts/src/util/atomic.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { endedCostUsd, fold, readEvents, runCostUsd } from "../../../../../loki-ts/src/engine10/events.ts";
import { repoRuns, runDirsIn, runHome } from "../../../../../loki-ts/src/util/repo_record.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { PRICING } from "../../../../../loki-ts/src/runner/budget.ts";
import { outcomeOf } from "../../../../../loki-ts/src/features/receipt_dsse.ts";
import { quotedBand } from "../../../../../loki-ts/src/runner/router/cost_preview.ts";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/migrate.ts";
import { events, prState, runs } from "../../db/schema.ts";
import { within, type View } from "../../db/company.ts";
import { askedView } from "../auth.ts";
import { resultLines } from "../result_lines.ts";
import { factsOf } from "../montrics_facts.ts";
import type { Row } from "../../../../../loki-ts/src/measures/types.ts";
import { scoped } from "../../../../../loki-ts/src/measures/compute.ts";
import { inPeriod } from "../../../../../loki-ts/src/measures/defs.ts";
import { costUsdOf, measuredDollars } from "../../../../../loki-ts/src/util/child_ledger.ts";
import { loadEvents } from "../runs.ts";

type Rec = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export const MEASURED_FIELDS = ["cost_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"] as const;
export const BUDGET_WARN_FRACTION = 0.8;
export const NOT_MEASURED = "not measured";

export const readJson = (path: string): unknown => readState(path).value;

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
  const usd = f.run.tampered ? null : isNum(done) ? done : done === null ? null : summed; // the total sealed at its end counts helper calls whose records went with the worktree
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
/** One record's dollars: its own figure, else its tokens at its model's price, else null (not measured). A record with no figure and no token count at all
 *  is a session whose usage was never read, so it is not measured; one that counted zero tokens cost nothing. */
const priced = (table: Record<string, Rec>, d: Rec): number | null =>
  d.cost_usd === null || d.cost_usd === undefined
    ? !recordIsMeasured(d) ? (MEASURED_FIELDS.some((k) => isNum(d[k])) ? 0 : null) : modelCost(table, String(d.model ?? "unknown"), num0(d.input_tokens), num0(d.output_tokens), num0(d.cache_read_tokens), num0(d.cache_creation_tokens))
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
      final_verdict: typeof p.verdict === "string" ? outcomeOf(p) : null,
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

// ---- GET /v1/cost/run: what one run has cost, what it is on the way to, and what it bought ----
// Every figure is the run's stored cost (runs.cost_usd, else its priced part), the one the Spent measure reads per try (measures/defs.ts sessionRow) and the ledger sums.
// A run with no stored cost answers null, never 0. Nothing here stops, caps or refuses a run.
const micros = (n: number): number => Math.round(n * 1e6) / 1e6;
const usdText = (n: number): string => (n > 0 && n < 0.005 ? "<$0.01" : `$${n.toFixed(2)}`);
type CostRow = Pick<typeof runs.$inferSelect, "costUsd" | "partialUsd" | "tampered" | "conflict">;
/** One try's money as Spent counts it: its price, else its priced part; null when nothing was priced or the record was edited. */
export function storedCost(r: CostRow): number | null {
  if (r.tampered || r.conflict) return null;
  const usd = r.costUsd ?? (r.partialUsd > 0 ? r.partialUsd : null);
  return isNum(usd) && usd >= 0 ? micros(usd) : null;
}
type ChargeLog = Pick<ReturnType<typeof loadEvents>[number], "type" | "stage" | "data">[];
type ChargeScope = { org: string | null; repo: string | null; source: string; run: string };
type ChargeBill = { usd: number | null; stage: string; disputed: boolean };
const readCharges = (db: Db) => db.select({ type: events.type, stage: events.stage, data: events.data }).from(events)
  .where(and(eq(events.sourceId, sql.placeholder("source")), eq(events.runId, sql.placeholder("run")),
    inArray(events.type, ["cost", "review.cost", "run.completed"]))).orderBy(asc(events.seq)).prepare();

/** Count one attempt against the caller's invoice ledger. A retry without a
 * durable charge identity remains a separate observed cost. */
function accountAttempt(row: CostRow, log: ChargeLog, scope: ChargeScope, bills: Map<string, ChargeBill>,
    accumulate: (stage: string, usd: number | null) => void): void {
  let missing = false;
  const add = (stage: string, usd: number | null) => { if (usd === null) missing = true; accumulate(stage, usd); };
  const costs = log.filter((e) => e.type === "cost");
  const reviews = log.filter((e) => e.type === "review.cost");
  if (!log.length) { add("Run", null); return; }
  if (!costs.length && !reviews.length) {
    add("Run", isNum(row.costUsd) && row.costUsd >= 0 ? row.costUsd : null);
    if (row.costUsd === null && row.partialUsd > 0) add("Run", row.partialUsd);
    return;
  }
  // A review split can describe the same iteration as a cost event. Session ids alone
  // cannot identify invoices: quota retries reuse them.
  const reviewed = new Set(reviews.map((e) => e.data.cost_iteration).filter(Boolean));
  const sessions = new Map(costs.map((e) => [e.data.session_id, e]));
  let raw = 0, split = 0, duplicate = 0;
  for (const e of [...costs, ...reviews]) {
    const review = e.type === "review.cost";
    const id = review ? e.data.cost_iteration : e.data.session_id;
    if (review && id && sessions.has(id)) {
      const match = sessions.get(id);
      if (match && measuredDollars(match) !== measuredDollars(e)) add("Review", null);
      continue;
    }
    const stage = review || reviewed.has(id) ? "Review" : e.stage === "fix" ? "Repair" : e.stage || "Run";
    const usd = measuredDollars(e);
    if (review) split += usd ?? 0;
    else raw += usd ?? 0;
    const invoice = e.data.invoice_id ?? e.data.charge_id ?? e.data.event_id;
    if (invoice !== undefined || review) {
      const ref = invoice ?? id;
      if (typeof ref !== "string" || !ref.trim()) { add(stage, null); continue; }
      const key = JSON.stringify([scope.org, scope.repo, invoice === undefined ? [scope.source, scope.run] : null, ref]);
      const prior = bills.get(key);
      if (prior) {
        if (!review) duplicate += usd ?? 0;
        if (prior.usd !== usd && !prior.disputed) {
          if (prior.usd !== null) accumulate(prior.stage, -prior.usd);
          prior.disputed = true;
          add(stage, null);
        } else if (prior.disputed) missing = true;
        continue;
      }
      bills.set(key, { usd, stage, disputed: false });
    }
    add(stage, usd);
  }
  // The sealed figure may also cover helpers. Never add a whole run on top of its events.
  const stored = row.costUsd ?? row.partialUsd;
  const extra = micros(stored - raw - split);
  if (extra > 0) add("Other work", extra);
  if (row.costUsd === null && !missing) add("Run", null);
  if (row.costUsd !== null && micros(raw - duplicate) > micros(row.costUsd)) add("Run", null);
}

/** The number of acceptance lines the run proved, read from the sentence resultLines gives (the engine's own words: "all 3 things asked for are proven", or "passed their checks" below a pass); null when the run recorded no list. */
export function linesThatHold(done: string | null | undefined): number | null {
  const d = done ?? "";
  if (/^the one thing asked for (?:is proven|passed its checks)/.test(d)) return 1;
  if (/^(?:the one thing|none of the \d+ things) asked for (?:did not pass|passed) its checks/.test(d)) return 0;
  const all = /^all (\d+) things asked for (?:are proven|passed their checks)/.exec(d);
  if (all) return Number(all[1]);
  const some = /^(\d+) of \d+ things asked for (?:(?:is|are) proven|passed (?:its|their) checks)/.exec(d);
  return some ? Number(some[1]) : null;
}
export interface RunCostView {
  ok: true; running: boolean; spent_usd: number | null; minutes: number | null;
  spend_coverage: "complete" | "partial" | "unknown"; spend_reason: string | null;
  quoted: { usd_low: number; usd_high: number; from: "here" | "other-projects"; runs: number } | null;
  pace: { usd: number | null; say: string } | null;
  bought: { lines_done: number | null; per_line_usd: number | null; merged: boolean | null; tries: number; per_merged_usd: number | null; own_retries_usd: number | null; say: string } | null;
}
/** Every run of the Change a run belongs to, within its organisation and repository. */
const runsOfChange = (db: Db, row: Pick<typeof runs.$inferSelect, "sourceId" | "orgId" | "originRepo" | "changeId">, view?: View) =>
  db.select().from(runs).where(and(
    eq(runs.changeId, row.changeId!),
    row.orgId === null ? isNull(runs.orgId) : eq(runs.orgId, row.orgId),
    row.originRepo === null ? and(isNull(runs.originRepo), eq(runs.sourceId, row.sourceId)) : eq(runs.originRepo, row.originRepo),
    view ? within(view, runs.orgId, runs.originRepo) : undefined,
  )).all();
/** Null when the run is unknown or outside `view` (the caller's organisation and the repositories they are held to). */
export function runCostOf(db: Db, source: string, run: string, view?: View, nowMs: number = Date.now()): RunCostView | null {
  const row = db.select().from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run), view ? within(view, runs.orgId, runs.originRepo) : undefined)).get();
  if (!row) return null;
  const running = !row.endedAt, stored = storedCost(row);
  const partial = row.costUsd === null && !row.tampered && !row.conflict && (stored !== null || row.measuredSessions > 0);
  const spent = stored;
  const spend_coverage = partial ? "partial" : spent === null ? "unknown" : "complete";
  const spend_reason = partial ? spent === null ? "Some sessions have no confirmed price. No subtotal is available."
    : "Some sessions have no confirmed price. The amount includes only known charges."
    : row.tampered || row.conflict ? "The cost records are conflicting or could not be trusted." : null;
  const t0 = row.startedAt ? Date.parse(row.startedAt) : NaN, t1 = row.endedAt ? Date.parse(row.endedAt) : nowMs;
  const mins = Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? Math.max(0, Math.round((t1 - t0) / 60000)) : null;
  const evs = loadEvents(db, source, run);
  const q = quotedBand(evs.find((e) => e.type === "run.started")?.data["quote"], row.size);
  const quoted = q ? { usd_low: q.usd_low, usd_high: q.usd_high, from: q.from, runs: q.runs } : null;
  let pace: RunCostView["pace"];
  if (spent === null) pace = { usd: null, say: spend_reason ?? (running ? "Nothing measured yet." : "Not measured: this run has no stored cost.") };
  else if (partial) pace = { usd: null, say: `Known charges so far: ${usdText(spent)}. ${spend_reason}` };
  else {
    const at = running && q?.minutes != null && mins !== null && mins >= 1 && q.minutes > mins ? micros(spent * q.minutes / mins) : null;
    pace = at !== null ? { usd: at, say: `Has cost ${usdText(spent)} in ${mins} minutes; at this pace about ${usdText(at)}` } : { usd: null, say: mins === null ? `Has cost ${usdText(spent)}` : `Has cost ${usdText(spent)} in ${mins} minute${mins === 1 ? "" : "s"}` };
  }
  let bought: RunCostView["bought"] = null;
  if (!running) {
    const rl = resultLines(db, source, run), lines = linesThatHold(rl?.done);
    const perLine = !partial && spent !== null && lines !== null && lines > 0 ? micros(spent / lines) : null;
    const pr = row.prUrl ? db.select({ state: prState.state }).from(prState).where(eq(prState.prUrl, row.prUrl)).get()?.state ?? null : null;
    const merged = pr === "merged" ? true : pr === "open" || pr === "closed" ? false : null;
    // Change IDs recur in different checkouts. A personal run also has to
    // stay separate from every tenant, even for an unfiltered owner.
    const same = row.changeId ? runsOfChange(db, row, view) : [row];
    let perMerged: number | null = null;
    if (merged === true && same.length > 0 && same.every(t => t.endedAt && !t.tampered && !t.conflict && t.costUsd !== null)) {
      const charges = readCharges(db), bills = new Map<string, ChargeBill>();
      let measured = 0, unpriced = false;
      for (const t of same) {
        const ids = { source: t.sourceId, run: t.runId };
        accountAttempt(t, charges.all(ids) as ChargeLog, { org: t.orgId, repo: t.originRepo, ...ids }, bills, (_stage, usd) => {
          if (usd === null) unpriced = true;
          else measured += usd;
        });
      }
      if (!unpriced) perMerged = micros(measured);
    }
    const costEvents = evs.filter((e) => e.type === "cost");
    const fixed = costEvents.filter(e => e.stage === "fix");
    const billed = costUsdOf(costEvents);
    // The run may have a partial price even when individual fixes look fully priced.
    const retries = spent === null || row.costUsd === null || billed === null || micros(billed) !== spent ||
      fixed.length !== row.fixRounds ? null : fixed.length ? micros(costUsdOf(fixed)!) : 0;
    const say = [
      partial ? "Cost per finished line is unavailable because the run total is incomplete."
        : spent === null ? spend_reason ?? "This run has no stored cost, so nothing is priced per line." : lines === null ? `This run cost ${usdText(spent)}; it recorded no list of lines to count.` : lines === 0 ? `This run cost ${usdText(spent)} and none of its lines hold.` : `This run cost ${usdText(spent)} for ${lines} line${lines === 1 ? " that holds" : "s that hold"}, ${usdText(perLine!)} a line.`,
      merged === true ? (perMerged !== null ? `The change merged; with ${same.length === 1 ? "its one try" : `all ${same.length} tries, failed ones included,`} it cost ${usdText(perMerged)}.` : "The change merged. Its full cost is unavailable because at least one attempt has incomplete or conflicting records.") : merged === false ? "The change has not merged." : "Whether the change merged is not known.",
      retries !== null && retries > 0 ? `${usdText(retries)} of this run went into retries.` : retries === 0 ? "None of it went into retries." : "",
    ].filter((x) => x !== "").join(" ");
    bought = { lines_done: lines, per_line_usd: perLine, merged, tries: same.length, per_merged_usd: perMerged, own_retries_usd: retries, say };
  }
  return { ok: true, running, spent_usd: spent, spend_coverage, spend_reason, minutes: mins, quoted, pace, bought };
}

/** The one definition of "Cost per accepted change", said in the list of its rows and in the CSV. */
export const ACCEPTED_COST = { id: "accepted_cost", name: "Cost per accepted change",
  say: "Every try of each change merged in the period, failed tries included. The full cost of these tries over the number of merged changes. One row per try.",
  rule: "Changes are pull requests merged in the period. Their cost is every charge of every try of the piece and of its Change, each charged once, divided by the number of merged changes. When any charge is missing there is no figure." } as const;

// Select by merge date, then read the entire history of each accepted piece. rows: one per try counted, so the list behind the number is the same run set.
export function acceptedCost(db: Db, view: View | undefined, q: Record<string, string | undefined> & { from: string; to: string }): { summary: AcceptedSummary; rows: Row[] } {
  const facts = scoped(factsOf(db, view), { org: q.org, repo: q.repo?.toLowerCase(), team: q.team, goal: q.goal });
  const changes = new Map<string, typeof facts.pieces>();
  for (const p of facts.pieces) {
    if (p.pr?.state !== "merged" || !inPeriod(p.pr.merged_at, { from: q.from, to: q.to })) continue;
    const key = JSON.stringify([p.org, p.repo, p.pr.url]);
    const group = changes.get(key) ?? [];
    group.push(p);
    changes.set(key, group);
  }
  const stages = new Map<string, { known_usd: number; missing: number }>();
  const bills = new Map<string, ChargeBill>();
  let known = 0, missing = 0, tries = 0;
  const add = (stage: string, usd: number | null) => {
    const part = stages.get(stage) ?? { known_usd: 0, missing: 0 };
    if (usd === null) { missing++; part.missing++; }
    else { known += usd; part.known_usd += usd; }
    stages.set(stage, part);
  };
  const lookup = db.select({ sourceId: runs.sourceId, orgId: runs.orgId, originRepo: runs.originRepo, changeId: runs.changeId, org: runs.orgId, tampered: runs.tampered, conflict: runs.conflict, endedAt: runs.endedAt, costUsd: runs.costUsd, partialUsd: runs.partialUsd })
    .from(runs).where(and(eq(runs.sourceId, sql.placeholder("source")), eq(runs.runId, sql.placeholder("run")),
      view ? within(view, runs.orgId, runs.originRepo) : undefined)).prepare();
  const charges = readCharges(db);
  // One list for every accepted piece: two pull requests can share a Change, and each run is charged once. A disputed record is never replaced by a trusted one.
  type Piece = typeof facts.pieces[number];
  const attempts = new Map<string, { p: Piece; ids: { source: string; run: string } }>();
  const put = (p: Piece, source: string, run: string) => {
    const key = JSON.stringify([source, run]);
    if (!attempts.has(key) || p.distrusted) attempts.set(key, { p, ids: { source, run } });
  };
  for (const group of changes.values()) for (const p of group) for (const t of p.tries) put(p, t.source_id, t.run_id);
  // A run with a conflicting record leaves its issue's piece (routes/work.ts issueScope). Its Change still paid for it.
  const expanded = new Set<string>(); // several tries share one Change: its runs are read once
  for (const { p, ids } of [...attempts.values()]) {
    const row = lookup.get(ids);
    const change = row?.changeId ? JSON.stringify([row.changeId, row.orgId, row.originRepo, row.originRepo === null ? row.sourceId : null]) : null;
    if (row && change && !expanded.has(change) && expanded.add(change)) for (const other of runsOfChange(db, row, view)) if (!attempts.has(JSON.stringify([other.sourceId, other.runId]))) put(p, other.sourceId, other.runId);
  }
  const rows: Row[] = [];
  for (const { p, ids } of attempts.values()) {
    tries++;
    let own = 0, priced = true, any = false;
    const count = (stage: string, usd: number | null) => {
      if (usd === null) priced = false; else { own += usd; any = true; }
      add(stage, usd);
    };
    const row = lookup.get(ids);
    if (!row || row.org !== p.org || row.tampered !== 0 || row.conflict !== 0 || p.distrusted || !row.endedAt) count("Run", null);
    else accountAttempt(row, charges.all(ids) as ChargeLog, { org: p.org, repo: p.repo, ...ids }, bills, count);
    const t = p.tries.find((x) => x.source_id === ids.source && x.run_id === ids.run);
    rows.push({ kind: "session", id: `${ids.source}/${ids.run}`, piece_id: p.id, title: p.title, org: p.org, repo: p.repo, result: t?.label ?? "a try of the same Change", tries: p.tries.length, n: t?.n ?? null,
      usd: any || priced ? micros(own) : null, priced, at: t?.started_at ?? null, source_id: ids.source, run_id: ids.run, trace_id: t?.trace_id ?? null, pr_url: p.pr?.url ?? null, ms: null });
  }
  rows.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id));
  const accepted = changes.size;
  const total = accepted && !missing ? micros(known) : null;
  return { rows, summary: {
    accepted, tries, known_usd: micros(known), missing, total_usd: total,
    per_accepted_usd: total === null ? null : micros(total / accepted),
    stages: Array.from(stages, ([stage, part]) => ({ stage, ...part, known_usd: micros(part.known_usd) })),
  } };
}
export interface AcceptedSummary { accepted: number; tries: number; known_usd: number; missing: number; total_usd: number | null; per_accepted_usd: number | null; stages: { stage: string; known_usd: number; missing: number }[] }

export const lokiDirOf = (repoDir: string) => join(repoDir, ".loki");
export const lokiDirExists = (repoDir: string) => existsSync(lokiDirOf(repoDir));

export function mount(ctx: RouteCtx): void {
  // Disk-reading routes: with a token the bearer (tokenGuard) is the gate; without one they are loopback-only, like the probe routes.
  const deny = { error: "loopback only without a token" };
  ctx.app.get("/v1/montrics/accepted-cost", (c) => {
    c.header("Cache-Control", "no-store");
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const q = c.req.query();
    const { from, to } = q;
    if (!from || !to || !(Date.parse(from) < Date.parse(to))) return c.json({ error: "A valid period is required" }, 400);
    // the address of the rows behind this number, with the same period and scope
    const list = new URLSearchParams({ measure: ACCEPTED_COST.id, from, to });
    for (const k of ["org", "team", "repo", "goal"]) if (q[k]) list.set(k, q[k]!);
    return c.json({ ...acceptedCost(ctx.db, asked.view, { ...q, from, to }).summary, rows: `/v1/montrics/rows?${list}` });
  });
  ctx.app.get("/v1/cost/run", (c) => {
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const source = (c.req.query("source") ?? "").slice(0, 128), run = (c.req.query("run") ?? "").slice(0, 128);
    if (!source || !run) return c.json({ error: "source and run are both needed", code: "bad_query" }, 400);
    const v = runCostOf(ctx.db, source, run, asked.view);
    return v ? c.json(v) : c.json({ error: "no such run", code: "not_found" }, 404);
  });
  ctx.app.get("/v1/cost/snapshot", (c) => (probeAllowed(ctx, c) ? c.json(costSnapshot(lokiDirOf(ctx.repoDir), sessionsElsewhere(ctx.repoDir))) : c.json(deny, 403)));
  ctx.app.get("/v1/cost/timeline", (c) => (probeAllowed(ctx, c) ? c.json(costTimeline(lokiDirOf(ctx.repoDir), { runs: repoRuns(ctx.repoDir).map((r) => r.dir), current: newestElsewhere(ctx.repoDir), elsewhere: sessionsElsewhere(ctx.repoDir) })) : c.json(deny, 403)));
}
