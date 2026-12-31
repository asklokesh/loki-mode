// D60-5 (INTEL-2): the per-run dollar cap. Resolution order: --max-cost, then LOKI_BUDGET_LIMIT, then loki.yaml budgets.per_run, then the default.
// D82-COSTCAP / NO-DEFAULT-BUDGET (founder 2026-11-18): there is no default dollar cap, with an API key or on a subscription; the run stops when it is done or
// makes no progress. A cost limit the user sets (--max-cost, LOKI_BUDGET_LIMIT, loki.yaml budgets.per_run) is enforced exactly as before, and an unusable one fails closed.
// Enforced in the worker (worker.ts -> machine.ts overCap): once priced cost reaches the cap no further stage starts and the
// run ends BUDGET_STOP (exit 3). Unpriced sessions add no invented dollars. A reserved workspace share needs complete reporting to continue.
import { measuredDollars } from "../util/child_ledger.ts"; import { recordDir, repoId } from "../util/repo_record.ts";
import { hubHeaders, hubUrl } from "../util/credential_env.ts"; import { lokiYamlTexts, yamlKey } from "../util/yaml_key.ts"; import { ledgerSum, loadDefaultMaxCostUsd } from "../runner/budget.ts"; export { ledgerSum };
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"; import { join, resolve } from "node:path"; import { capability } from "../providers/provider_guard.ts";
export const DEFAULT_MAX_COST_USD = loadDefaultMaxCostUsd(); // LM-002: default per-run cap lives in loki-ts/data/model-pricing.json, read by runner/budget.ts
export const SUBSCRIPTION_NOTE = "subscription: no dollar cap; usage counts against your plan limits";
/** The start line of an API-key run with no cost limit set. */
export const NO_COST_LIMIT_NOTE = "no cost limit is set: the run stops when it is done or makes no progress (--max-cost <usd> sets one)";
export type CapSource = "--max-cost" | "env" | "loki.yaml" | "default" | "subscription" | "budget";
/** True when a provider API key variable is set (presence only; the value is never read). */
export function hasApiKey(env: NodeJS.ProcessEnv): boolean { return ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "LOKI_MODEL_API_KEY"].some((k) => (env[k] ?? "") !== ""); }
export function parseCapUsd(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : /^\$?(\d+(\.\d*)?|\.\d+)$/.test(String(raw ?? "").trim()) ? Number(String(raw).trim().replace("$", "")) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}
const isZeroCap = (raw: string): boolean => /^\$?(0+(\.0*)?|\.0+)$/.test(raw.trim()); // 0 stays a valid no-cap value, never an error
// Private child environments are populated by String(number), which uses exponents below 1e-6.
// Keep the external CLI syntax unchanged and never discard a worker's reservation.
const internalUsd = (raw: string | undefined) =>
  raw && /^\d(?:\.\d+)?e[+-]?\d+$/i.test(raw) ? parseCapUsd(Number(raw)) : parseCapUsd(raw);
/** usd 0 means no dollar cap (subscription run). */
export function resolveCap(cli: string | null, repoDir: string, env: NodeJS.ProcessEnv = process.env): { usd: number; source: CapSource } | { error: string } {
  if (cli !== null) { const n = parseCapUsd(cli); return n === null ? { error: "--max-cost must be a positive number of US dollars" } : { usd: n, source: "--max-cost" }; }
  const envRaw = (env.LOKI_BUDGET_LIMIT ?? "").trim(), envCap = parseCapUsd(envRaw); if (envCap !== null) return { usd: envCap, source: "env" };
  if (envRaw !== "" && !isZeroCap(envRaw)) return { error: `LOKI_BUDGET_LIMIT must be a positive number of US dollars (got "${envRaw}")` }; // same variable the bash front end (autonomy/loki) sets for --budget; flag > env > loki.yaml > default
  // budgets.per_run (a two-level read; no YAML dependency). per_run_usd is the older name of the same cap, read only when neither file names per_run.
  const texts = lokiYamlTexts(repoDir), key = texts.some((t) => yamlKey(t, "budgets", "per_run") !== null) ? "per_run" : "per_run_usd";
  for (const text of texts) {
    const raw = yamlKey(text, "budgets", key), n = parseCapUsd(raw);
    if (n !== null) return { usd: n, source: "loki.yaml" };
    if (raw !== null && !isZeroCap(raw)) return { error: `loki.yaml budgets.${key} must be a positive number of US dollars (got "${raw}")` };
  }
  return { usd: 0, source: hasApiKey(env) ? "default" : "subscription" }; // NO-DEFAULT-BUDGET: no default dollar cap (was $100 with an API key)
}
export function capNote(usd: number, source: CapSource): string {
  if (usd <= 0) return source === "default" ? NO_COST_LIMIT_NOTE : "no dollar cap (subscription)";
  return `cap $${usd.toFixed(2)} (${source})`; }
/** Env for group/unit children: the resolved run cap becomes their LOKI_BUDGET_LIMIT, so a flag cap cannot be re-defaulted per unit.
 *  P12-22r: with repoDir, also exports ONE absolute LOKI_BUDGET_LEDGER (kept if already set) so parallel units in separate worktrees share a single cap. */
export function groupEnv(env: NodeJS.ProcessEnv, capUsd: number, repoDir?: string): NodeJS.ProcessEnv {
  env = { ...env, LOKI_BUDGET_GROUP: env.LOKI_BUDGET_GROUP || `group-${process.pid}-${Date.now()}` }; // one hold for all of them (holdSpend)
  if (!(capUsd > 0)) return env;
  const out: NodeJS.ProcessEnv = { ...env, LOKI_BUDGET_LIMIT: String(capUsd) };
  if (repoDir && !out.LOKI_BUDGET_LEDGER) { try { const d = join(resolve(repoDir), ".loki", "runs"); mkdirSync(d, { recursive: true }); out.LOKI_BUDGET_LEDGER = join(d, `group-${process.pid}-${Date.now()}.ledger`); } catch (e) { out.LOKI_BUDGET_LEDGER = join(resolve(repoDir), ".loki", "runs", "unusable", "group.ledger"); /* deliberately unreachable path, used only when mkdir fails */ process.stderr.write(`budget: cannot create the shared ledger dir (${e instanceof Error ? e.message : String(e)}); units will stop, failing closed\n`); } } // P12-22s: a path under a non-directory, so capMeter fails closed on it
  return out;
}
export type CostStop = "cost" | "unpriced" | "ledger" | "share";
export const BUDGET_THRESHOLDS = [0.5, 0.8, 1] as const;
export interface BudgetCrossing { threshold_pct: number; threshold_usd: number; usd_so_far: number; cap_usd: number }
/** Worker side: wraps the emit fn so every cost event feeds the meter; `over` is RunContext.overCap. Emits one `budget` event per 50/80/100 percent threshold of the cap. */
export function capMeter<E extends (type: never, stage: never, data: Record<string, unknown>) => void>(raw: E, env: NodeJS.ProcessEnv, onBudget?: (b: BudgetCrossing) => void, childDelta?: (onMissing?: () => void) => number): { emit: E; over: () => boolean; costStop: () => CostStop | null; remaining: () => number | null } {
  const capUsd = internalUsd(env.LOKI_E10_MAX_COST_USD) ?? 0, seed = Number(env.LOKI_E10_SPENT_USD);
  const share = internalUsd(env.LOKI_PROGRAM_PART_LIMIT);
  const part = costMeter(share ?? 0); // the new reservation excludes earlier spend, even with a large restart seed
  const m = costMeter(capUsd, seed); // LOKI_E10_SPENT_USD: prior spend on this task, so kill-and-rerun cannot reset the cap
  const ledger = env.LOKI_BUDGET_LEDGER ? resolve(env.LOKI_BUDGET_LEDGER) : "";
  let unpriced = false;
  let broken = env.LOKI_PROGRAM_PART_LIMIT !== undefined && (share === null || !ledger); // P12-22r: a set but unusable ledger fails closed (stop), never a private ledger
  if (ledger) { try { appendFileSync(ledger, ""); readFileSync(ledger); } catch { broken = true; } }
  const base = Number.isFinite(seed) && seed > 0 ? seed : 0;
  if (ledger && !broken && base > 0) { try { if (!((ledgerSum(ledger) ?? 0) > 0)) appendFileSync(ledger, JSON.stringify({ pid: process.pid, usd: base, seed: true }) + "\n"); } catch { broken = true; } } // P12-22s: the rerun seed is recorded once in the ledger (first seed line counts), never added on top of spend it already holds
  const sync = (): void => { const d = childDelta?.(() => { if (share !== null) unpriced = true; }) ?? 0; if (!(d > 0)) return; m.add(d); part.add(d); if (ledger) { try { appendFileSync(ledger, JSON.stringify({ pid: process.pid, usd: d }) + "\n"); } catch { broken = true; } } };
  const spent = (): number | null => { sync(); return ledgerSum(ledger); };
  const so_far = (): number => { sync(); const l = ledger && !broken ? spent() : null; return l !== null ? l : m.total(); };
  const fired = new Set<number>(); // each threshold once; a rerun seeded past one does not repeat it
  const crossed = (s: number, t: number): boolean => capUsd > 0 && s >= capUsd * t - 1e-9;
  if (capUsd > 0) for (const t of BUDGET_THRESHOLDS) if (crossed(so_far(), t)) fired.add(t);
  const emit = ((type: string, stage: never, data: Record<string, unknown>) => {
    if (type === "cost") {
      const usd = measuredDollars({ type, data });
      if (share !== null && usd === null) unpriced = true;
      m.add(usd); part.add(usd);
      if (ledger && usd !== null && usd > 0) {
        try { appendFileSync(ledger, JSON.stringify({ pid: process.pid, usd }) + "\n"); } catch { broken = true; }
      }
    }
    (raw as unknown as (...a: unknown[]) => void)(type, stage, data);
    if (type === "cost" && capUsd > 0) for (const t of BUDGET_THRESHOLDS) {
      const s = so_far(); if (fired.has(t) || !crossed(s, t)) continue; fired.add(t);
      const b: BudgetCrossing = { threshold_pct: Math.round(t * 100), threshold_usd: Math.round(capUsd * t * 1e6) / 1e6, usd_so_far: s, cap_usd: capUsd };
      (raw as unknown as (...a: unknown[]) => void)("budget", stage, { ...b });
      try { onBudget?.(b); } catch { /* notification is best-effort */ }
    }
  }) as unknown as E;
  // No dollar stop without a user cap. A missing charge or an unreadable ledger is never proof the total was spent.
  const costStop = (): CostStop | null => {
    if (capUsd <= 0) return null;
    if (!ledger) sync();
    const s = broken ? null : ledger ? spent() : m.total();
    if (s === null || broken) { broken = true; return "ledger"; }
    if (unpriced) return "unpriced";
    if (leftAfter(capUsd, s) === 0) return "cost";
    return part.over() ? "share" : null;
  };
  const remaining = (): number | null => {
    if (capUsd <= 0) return null;
    if (!ledger) { sync(); return broken ? 0 : m.remaining(); }
    const s = broken || unpriced ? null : spent();
    if (s === null || broken || unpriced) return 0;
    return Math.min(leftAfter(capUsd, s), part.remaining() ?? Infinity);
  };
  return { emit, over: () => costStop() !== null, costStop, remaining };
}
/** Ten 0.01 charges can sum just below 0.10. A rounding remainder buys no further call.
 * Scale the tolerance to the cap so a genuine tiny reservation still works. */
const leftAfter = (cap: number, spent: number): number => cap - spent > 16 * Number.EPSILON * cap ? cap - spent : 0;
/** Running priced total for the worker; call with each emitted cost event's usd. */
export function costMeter(capUsd: number, seedUsd = 0): { add(usd: unknown): void; total(): number; over(): boolean; remaining(): number | null } {
  let sum = Number.isFinite(seedUsd) && seedUsd > 0 ? seedUsd : 0;
  return { total: () => sum, add: (u) => { if (typeof u === "number" && Number.isFinite(u) && u > 0) sum += u; }, over: () => capUsd > 0 && leftAfter(capUsd, sum) === 0, remaining: () => (capUsd > 0 ? leftAfter(capUsd, sum) : null) };
}
/** LOKI_BUDGET_LIMIT for one session child: what is left of the cap, floored so a spent cap still reads as a (tiny) limit. null = no dollar cap. */
export function childBudgetLimit(remaining: number | null): string | null { return remaining === null ? null : String(remaining > 0 ? remaining : 0.01); }
/** Legacy runner default: an explicit limit wins, else the same resolveCap answer engine10 uses (env, loki.yaml; no default cap); undefined = no dollar cap. */
export function runnerBudget(explicit: number | undefined, repoDir: string, env: NodeJS.ProcessEnv = process.env): { usd: number | undefined; note: string | null } {
  if (explicit !== undefined) return { usd: explicit, note: null };
  const c = resolveCap(null, repoDir, env);
  if ("error" in c) return { usd: DEFAULT_MAX_COST_USD, note: `${c.error}; falling back to ${capNote(DEFAULT_MAX_COST_USD, "default")}` }; // fail closed: a bad limit never means no cap
  return c.usd <= 0 ? { usd: undefined, note: null } : { usd: c.usd, note: capNote(c.usd, c.source) };
}
/** `--attempts N` shares one total: each attempt gets total/N (cents, min 0.01). undefined = no dollar cap to divide. */
export function perAttemptCap(totalUsd: number | undefined, n: number): number | undefined {
  return totalUsd === undefined || totalUsd <= 0 || n <= 1 ? totalUsd : Math.max(Math.floor((totalUsd / n) * 100) / 100, 0.01);
}

export type BudgetStop = { task: string; cap_usd: number; spent_usd: number; source: CapSource; outcome: "budget_stopped" };
/** Supervisor side: record a BUDGET_STOP at .loki/runs/<id>/budget.json (best effort; never throws into the run). */
export function writeBudgetStop(repoDir: string, runId: string, rec: Omit<BudgetStop, "outcome">): void {
  try { const d = join(repoDir, ".loki", "runs", runId); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "budget.json"), JSON.stringify({ ...rec, outcome: "budget_stopped" }) + "\n"); } catch { /* the stop itself is already in events.jsonl */ }
}
function readBudgetStop(file: string): BudgetStop | null {
  try { const b = JSON.parse(readFileSync(file, "utf8")) as BudgetStop; return b.outcome === "budget_stopped" && typeof b.spent_usd === "number" && typeof b.cap_usd === "number" ? b : null; } catch { return null; }
}
/** Most recent budget-stopped run (run ids sort by time) for this task, or null with no task filter match. Its spent_usd is already cumulative.
 *  A run in a worktree of its own leaves its stop in the repository's record (<record>/runs), not in the folder the next start works in, so both are read. */
export function lastBudgetStop(repoDir: string, task?: string): (BudgetStop & { runId: string }) | null {
  const roots = [join(repoDir, ".loki", "runs")];
  try { roots.push(join(recordDir(repoId(repoDir)), "runs")); } catch { /* no record: this folder only */ }
  const at = new Map<string, string[]>();
  for (const root of roots) { let ids: string[] = []; try { ids = existsSync(root) ? readdirSync(root) : []; } catch { /* unreadable: the other place still counts */ } for (const id of ids) at.set(id, [...(at.get(id) ?? []), root]); }
  for (const id of [...at.keys()].sort().reverse()) for (const root of at.get(id)!) { const b = readBudgetStop(join(root, id, "budget.json")); if (b && (task === undefined || b.task === task.trim())) return { ...b, runId: id }; }
  return null;
}
/** Dollars already spent on this exact task by budget-stopped runs; 0 when none. */
export function priorSpend(repoDir: string, task: string): number { return lastBudgetStop(repoDir, task)?.spent_usd ?? 0; }
/** Start-time warning when a dollar cap is set but the provider reports no cost, so the cap cannot stop anything. null otherwise. */
export function unenforceableNote(provider: string, capUsd: number): string | null {
  return capUsd > 0 && capability(provider)?.cost === "none" ? `warning: ${provider} reports no cost, so the $${capUsd.toFixed(2)} cap cannot be enforced` : null;
}

// B3 BUDGETS AS POLICY. budgetStart is called once, at the one place engine10 starts a run and resolves the per-run cap (engine10/supervisor.ts
// main, on the resolveCap line), before any build session exists. With no policies file that mentions budgets nothing is read but those files
// (no node process, no output) and only the admin's cap is asked for (companyStart). Otherwise: src/policies/check.js --budget-plan lists the budgets that may apply, the
// period usage of each is read from the Control Plane (GET /v1/cost/usage, owner token LOKI_CONTROL_TOKEN), and check.js decides the spend
// action with that usage and records the decision (LOKI_POLICY_RECORD=1, .loki/policy/events.jsonl). A deny stops the start with the reason
// (exit 3). An allow lowers the per-run cap to the smallest dollar headroom left (cents, floored, at least 0.01); running work is never killed.
// LOKI_BUDGET_OFFLINE=1, read here from the environment of the process that starts the run: no usage is read, one stderr line, the decision is
// recorded allowed with every budget unchecked, and run.started carries budget "unmetered" (runIntent), which metering counts.
const POLICY_NAMES = ["policies.json", "policies.yaml"];
/** True when a policies file the engine reads (the repository's, or the data dir's) mentions budgets. A file that cannot be read says no: the
 *  existing gates still judge it exactly as before. */
export function policiesMentionBudgets(repoDir: string, env: NodeJS.ProcessEnv): boolean {
  const dataDir = env.LOKI_DATA_DIR || join(env.HOME ?? "", ".loki");
  for (const d of [join(repoDir, ".loki"), dataDir]) for (const f of POLICY_NAMES) { const p = join(d, f); try { if (existsSync(p) && /budgets/.test(readFileSync(p, "utf8"))) return true; } catch { /* unreadable: not a budget */ } }
  return false;
}
type BudgetStatus = { name: string; state: string; headroom_usd_micros?: number };
type Usage = Record<string, unknown>;
export type BudgetVerdict = null | { deny: string } | { remainingUsd: number | null; offline: boolean; unchecked: string[] };
/** The decision for one run start (see budgetStart). checkJs and fetchImpl are seams for tests. */
export async function budgetGate(repoDir: string, runId: string, env: NodeJS.ProcessEnv, o: { checkJs?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<BudgetVerdict> {
  if (!policiesMentionBudgets(repoDir, env)) return null;
  const { spawnSync } = await import("node:child_process"), { REPO_ROOT } = await import("../util/paths.ts");
  const checkJs = o.checkJs ?? join(REPO_ROOT, "src/policies/check.js"), timeout = o.timeoutMs ?? 30000;
  const scoped: NodeJS.ProcessEnv = { PATH: env.PATH, HOME: env.HOME, LOKI_PROJECT_DIR: repoDir, ...(env.LOKI_DATA_DIR ? { LOKI_DATA_DIR: env.LOKI_DATA_DIR } : {}) };
  const node = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync("node", [checkJs, ...args], { env: { ...scoped, ...extra }, encoding: "utf8", timeout });
  const parse = (out: string | null): Record<string, unknown> | null => { try { const j = JSON.parse(out || ""); return j && typeof j === "object" ? j as Record<string, unknown> : null; } catch { return null; } };
  const p = node(["--budget-plan", "{}"]), plan = parse(p.stdout);
  if (p.error || !plan) return { deny: `budgets could not be read: ${p.error ? `node or ${checkJs} unavailable` : "no budget plan from check.js"} (fail-closed)` };
  if (typeof plan.error === "string") return { deny: `budgets could not be read: ${plan.error}` };
  const budgets = Array.isArray(plan.budgets) ? plan.budgets as Array<{ name: string; scope: Record<string, string>; since: string; until: string; unresolved?: string[] }> : [];
  if (plan.declares !== true || budgets.length === 0) return null;
  const offline = env.LOKI_BUDGET_OFFLINE === "1", runRepo = typeof plan.run_repo === "string" ? plan.run_repo : null, usage: Record<string, Usage> = {};
  if (!offline) {
    let url: string | null = env.LOKI_CONTROL_URL ? hubUrl(env, env.LOKI_CONTROL_URL) : null;
    if (!url) { try { url = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { url = null; } }
    const f = o.fetchImpl ?? fetch;
    for (const b of budgets) {
      if (b.unresolved) continue;
      if (!url) { usage[b.name] = { error: "no Control Plane is reachable (LOKI_CONTROL_URL is unset and no local one is running)" }; continue; }
      const q = new URLSearchParams({ ...b.scope, since: b.since, until: b.until, ...(runRepo ? { run_repo: runRepo } : {}) });
      try {
        const r = await f(`${url.replace(/\/+$/, "")}/v1/cost/usage?${q}`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(5000) });
        const j = (await r.json().catch(() => null)) as Usage | null;
        usage[b.name] = r.ok && j ? { usd_micros: j.measured_usd_micros, tokens: j.tokens, runs: j.runs, unpriced_runs: j.unpriced_runs, ...(j.applies === false ? { applies: false } : {}) }
          : { error: j && typeof j.error === "string" ? j.error : `the Control Plane answered ${r.status}`, ...(j?.not_determinable === true ? { not_determinable: true } : {}) };
      } catch (e) { usage[b.name] = { error: `the Control Plane did not answer (${e instanceof Error ? e.message.split("\n")[0] : String(e)})` }; }
    }
  }
  const d = node(["pre_deployment", JSON.stringify({ action: "spend", subject: runId, usage, ...(offline ? { offline: true } : {}) })], { LOKI_POLICY_RECORD: "1" }), res = parse(d.stdout);
  if (d.error || !res) return { deny: `the spend decision could not be made (${d.error ? "node unavailable or timed out" : "no answer from check.js"}) (fail-closed)` };
  if (d.status !== 0) return { deny: String(res.reason || "spend denied by policy") };
  const st = Array.isArray(res.budgets) ? res.budgets as BudgetStatus[] : [];
  const heads = st.filter((x) => x.state === "ok" && typeof x.headroom_usd_micros === "number").map((x) => x.headroom_usd_micros! / 1e6);
  return { remainingUsd: heads.length ? Math.min(...heads) : null, offline, unchecked: st.filter((x) => x.state === "unchecked").map((x) => x.name) };
}
/** Runs the budget check at the start of one run. Returns an exit code to stop with (3, the reason on stderr) or null to go on, having lowered
 *  cap to min(cap, dollar headroom) when a dollar budget applies. Nothing declared: null, and cap and the environment are untouched. */
type StartOpts = Parameters<typeof budgetGate>[3] & { /** what the run builds with, so its endpoint can be checked */ provider?: string; /** the run asking, so its own holds are not counted against it */ run?: string; /** a waiting run was told to stop */ cancelled?: () => boolean; /** it is about to spend: have the Hub set the grant aside; the run's own limit, 0 for none */ hold?: number; /** a planning hold's session is over and cost this */ spent?: number; sleep?: (ms: number) => Promise<void> };
export async function budgetStart(repoDir: string, runId: string, cap: { usd: number; source: CapSource }, env: NodeJS.ProcessEnv = process.env, o: StartOpts = {}): Promise<number | null> {
  if (env.LOKI_E10_BUDGET_UNMETERED !== undefined) delete env.LOKI_E10_BUDGET_UNMETERED; // set only by this check, never inherited from a parent run
  return await policyStart(repoDir, runId, cap, env, o) ?? await companyStart(repoDir, cap, env, { ...o, run: runId });
}
/** The goal whose parts share one hold: a program's parts carry it as their run owner, a group's children in the environment groupEnv gave them. */
const holdGroup = (env: NodeJS.ProcessEnv): string | undefined => (env.LOKI_RUN_LOCK_OWNER?.startsWith("prog-") ? env.LOKI_RUN_LOCK_OWNER
  : env.LOKI_UNIT_ID || env.LOKI_BUDGET_LEDGER ? env.LOKI_BUDGET_GROUP : undefined) || undefined; // runs that only started together are not one goal
/** Asks what a run may spend (under a limit of its own the Hub sets it aside), by runSupervisor once nothing else can refuse the run: the one point every run that spends passes, and none that
 *  only dispatches, checks or is refused. A part of a goal asks for its own share, and waits while only its goal's running parts stand in the way.
 *  Returns why it may not spend, or null; a smaller grant than asked lowers the limit it came from in `env`. */
export async function holdSpend(repoDir: string, runId: string, env: NodeJS.ProcessEnv, o: StartOpts = {}): Promise<string | null> {
  // the meter counts earlier spend too (LOKI_E10_SPENT_USD); the Hub grants new spend only
  const before = Math.max(0, Number(env.LOKI_E10_SPENT_USD) || 0), whole = parseCapUsd(env.LOKI_E10_MAX_COST_USD), left = whole === null ? null : Math.max(0.01, whole - before);
  const share = parseCapUsd(env.LOKI_PROGRAM_PART_LIMIT), usd = share !== null && (left === null || share < left) ? share : left ?? 0;
  const { githubRepoFromUrl, readOriginUrl } = await import("../util/engine_origin.ts");
  const ask = (): Promise<HubSaid> => askHub(repoDir, githubRepoFromUrl(readOriginUrl(repoDir)) ?? "", env, { ...o, run: runId, hold: usd });
  let hub = await ask();
  if (hub.wait) process.stderr.write("loki: waiting for the other parts of this goal: they hold what the spend cap leaves. It goes on when one reports its cost; stop it as any run, or an admin can release the hold of one that will not report\n");
  // once waiting, a Hub that does not answer is no grant: the wait goes on until it grants, refuses or the run is stopped
  for (let waiting = hub.wait === true; waiting; waiting = hub.wait === true || !hub.answered) {
    if (o.cancelled?.()) return "run not started: it was cancelled while it waited for the spend cap";
    if (hub.ended) return "run not started: the Hub ended this run's login, so its work was cancelled or finished";
    await (o.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms); })))(10_000);
    hub = await ask();
  }
  if (hub.stop !== null) return `run not started: ${hub.stop}`;
  if (!hub.answered && hub.named) process.stderr.write("loki: the Hub did not answer, so nothing was set aside for this run under an admin's spend cap\n");
  if (hub.left !== null) {
    const cap: { usd: number; source: CapSource } = { usd, source: "budget" };
    lowerCap(cap, hub.left);
    if (cap.usd !== usd) {
      if (usd === share) env.LOKI_PROGRAM_PART_LIMIT = String(cap.usd);
      else env.LOKI_E10_MAX_COST_USD = String(before + cap.usd);
    }
  }
  return null;
}
/** A goal's planning spends outside any run: under a limit of its own the Hub sets the grant aside in the goal's group before the session, and `settle`
 *  says what it cost. A cost nobody measured leaves what was set aside held, which with no limit is nothing. `left`: what the goal's own limit leaves; `limit`: what the session may spend, null for no limit. */
export async function planHold(repoDir: string, goalKey: string, env: NodeJS.ProcessEnv, left: number, o: StartOpts = {}): Promise<{ stop: string } | { limit: number | null; settle: (usd: number | null) => Promise<void> }> {
  const run = `plan-${goalKey}-${Date.now().toString(36)}`, held: NodeJS.ProcessEnv = { ...env, LOKI_RUN_LOCK_OWNER: `prog-${goalKey}` };
  delete held.LOKI_PROGRAM_PART_LIMIT;
  delete held.LOKI_E10_SPENT_USD;
  if (Number.isFinite(left)) held.LOKI_E10_MAX_COST_USD = String(left); else delete held.LOKI_E10_MAX_COST_USD;
  const stop = await holdSpend(repoDir, run, held, o);
  if (stop !== null) return { stop };
  const settle = async (usd: number | null): Promise<void> => {
    if (usd === null) return;
    const { githubRepoFromUrl, readOriginUrl } = await import("../util/engine_origin.ts");
    await askHub(repoDir, githubRepoFromUrl(readOriginUrl(repoDir)) ?? "", held, { ...o, run, spent: usd });
  };
  return { limit: parseCapUsd(held.LOKI_E10_MAX_COST_USD), settle };
}
/** What an organisation's admin set in the Hub, asked once before anything is spent. #862: the cap for this person or this project and month (packages/
 *  control-plane db/caps.ts): a reached one stops the start with the Hub's own sentence, a near one is said, and the run may spend at most what is left.
 *  #997: the model endpoints code may be sent to (db/endpoints.ts): a run to any other does not start. With no Hub, or nothing set, nothing is said and
 *  nothing changes. A named Hub (LOKI_CONTROL_URL) that does not answer never stops work over a cap; the endpoints are then the ones it last gave. */
async function companyStart(repoDir: string, cap: { usd: number; source: CapSource }, env: NodeJS.ProcessEnv, o: StartOpts = {}): Promise<number | null> {
  const { hub, refused } = await holdToEndpoints(repoDir, env, o);
  if (refused !== null) { process.stderr.write(`loki: run not started: ${refused}\n`); return 3; }
  if (hub.stop !== null && !hub.wait) { process.stderr.write(`loki: run not started: ${hub.stop}\n`); return 3; }
  for (const w of hub.warnings) process.stderr.write(`loki: ${w}\n`);
  if (hub.left !== null && !hub.wait) lowerCap(cap, hub.left);
  return null;
}
/** Asks the Hub which model endpoints this repository's organisation sends code to, keeps the answer, and holds this process and all it starts to it. `refused`
 *  is one line saying why the model of `o.provider` may not be used, or null. A run's start, `loki verify-pr` and `loki issues run` all ask here before
 *  their first model call; Loki's own loop, like every session, is then held by engine10/session.ts launchSession. */
export async function holdToEndpoints(repoDir: string, env: NodeJS.ProcessEnv = process.env, o: StartOpts = {}): Promise<{ hub: HubSaid; refused: string | null }> {
  const ce = await import("../util/company_endpoints.ts");
  const { githubRepoFromUrl, readOriginUrl } = await import("../util/engine_origin.ts");
  const repo = githubRepoFromUrl(readOriginUrl(repoDir)) ?? "";
  const hub = await askHub(repoDir, repo, env, o);
  if (hub.policy !== null) { try { ce.keepPolicy(repo, hub.policy, env); } catch { /* this command is held to it; the next one asks again */ } }
  const policy = hub.policy ?? (hub.answered ? null : ce.keptPolicy(repo, env));
  ce.setPolicy(env, policy);
  if (hub.policy === null && policy?.hosts) process.stderr.write(`loki: the Hub did not say which model endpoints ${policy.org} allows, so the list it gave last holds\n`);
  else if (!hub.answered && hub.named && !policy?.hosts) {
    if (/^(1|true|yes|on)$/i.test((env.LOKI_ENTERPRISE ?? "").trim())) return { hub, refused: "this is a company install (LOKI_ENTERPRISE) and the Hub did not say which model endpoints code may be sent to" };
    if (env.LOKI_CONTROL !== "0") process.stderr.write("loki: the Hub did not answer, or refused this token, so an admin's spend cap and endpoint list were not checked\n");
  }
  if (!policy?.hosts) return { hub, refused: null };
  const { modelEndpoint } = await import("../runner/providers.ts");
  return { hub, refused: ce.endpointRefusal(modelEndpoint(o.provider ?? "claude", env), env) };
}
/** Whether a Hub said what it knows. 404: an older one has no such route, so there is no list. Any refusal (a token that ended, or one with no right to ask) says
 *  nothing about the list, and must not open what an admin closed. */
const told = (r: Response | null): boolean => r !== null && (r.ok || r.status === 404);
interface HubSaid { /** a Hub was reached and said what it knows, an older one included */ answered: boolean; /** the person named it, or one that was found refused this run's token */ named: boolean; policy: import("../util/company_endpoints.ts").CompanyPolicy | null; stop: string | null; wait?: boolean; /** the token was refused as expired or ended */ ended?: boolean; warnings: string[]; left: number | null }
async function askHub(repoDir: string, repo: string, env: NodeJS.ProcessEnv, o: StartOpts): Promise<HubSaid> {
  const said: HubSaid = { answered: false, named: !!env.LOKI_CONTROL_URL, policy: null, stop: null, warnings: [], left: null };
  try {
    const url = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env);
    if (!url) return said;
    const { actorOf } = await import("../util/run_identity.ts"), { readPolicy } = await import("../util/company_endpoints.ts");
    const get = (path: string, body?: object): Promise<Response | null> => (o.fetchImpl ?? fetch)(`${url.replace(/\/+$/, "")}${path}`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { ...hubHeaders(env, url), ...(body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(5000) }).catch(() => null);
    const goal = holdGroup(env), asked: Record<string, string> = { person: actorOf(repoDir, null, env).who ?? "", repo, ...(o.run ? { run: o.run } : {}), ...(goal ? { goal } : {}) };
    const r = o.spent !== undefined ? await get("/v1/caps/hold", { ...asked, spent: o.spent })
      : o.hold === undefined ? await get(`/v1/caps/check?${new URLSearchParams(asked)}`) : await get("/v1/caps/hold", { ...asked, ...(o.hold > 0 ? { usd: o.hold } : {}) });
    if (r?.status === 403) { // a person's own token reads the list of their organisation, not what others spent
      said.named = true;
      const e = await get("/v1/org/endpoints");
      if (e?.ok) said.policy = readPolicy(((await e.json()) as { policy?: unknown }).policy);
      said.answered = told(e);
      return said;
    }
    if (!r?.ok) {
      said.ended = r?.status === 401;
      said.answered = told(r);
      said.named ||= r !== null;
      return said;
    }
    const c = (await r.json()) as { left_usd?: unknown; stop?: unknown; wait?: unknown; warnings?: unknown; policy?: unknown };
    said.answered = true;
    said.policy = readPolicy(c.policy);
    said.stop = typeof c.stop === "string" ? c.stop : null;
    said.wait = c.wait === true;
    said.warnings = Array.isArray(c.warnings) ? c.warnings.map(String) : [];
    said.left = typeof c.left_usd === "number" ? c.left_usd : null;
  } catch { /* what could not be read is not known, which companyStart says */ }
  return said;
}
/** A run may spend at most `left` dollars: cents, rounded down, and never none (a cap of 0 means no cap). */
function lowerCap(cap: { usd: number; source: CapSource }, left: number): void {
  const usd = Math.max(Math.floor(left * 100) / 100, 0.01);
  if (!(cap.usd > 0) || usd < cap.usd) { cap.usd = usd; cap.source = "budget"; }
}
async function policyStart(repoDir: string, runId: string, cap: { usd: number; source: CapSource }, env: NodeJS.ProcessEnv, o: Parameters<typeof budgetGate>[3]): Promise<number | null> {
  const g = await budgetGate(repoDir, runId, env, o);
  if (g === null) return null;
  if ("deny" in g) { process.stderr.write(`loki: run not started: ${g.deny}\n`); return 3; }
  if (g.offline) { env.LOKI_E10_BUDGET_UNMETERED = "1"; process.stderr.write(`loki: started without reading what was spent, as you set it (${g.unchecked.join(", ") || "no budget"} not checked); the per-run cap is the only limit\n`); return null; }
  if (g.remainingUsd !== null) lowerCap(cap, g.remainingUsd);
  return null;
}
