// Loki 10 worker (P2, ENGINE.md 6): the token-withheld process that runs intake..seal. It never writes events.jsonl; each event is one JSON line {type, stage, data} on stdout, and the supervisor validates, stamps seq and appends. Its own diagnostics go to stderr.
import { setStepSink } from "../util/steps.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEvents, readEvents } from "./events.ts";
import { eventsRelPath } from "../util/engine_origin.ts";
import { closeProcView, GITHUB_TOKEN_VARS, SENTINEL_PREFIX } from "../util/credential_env.ts";
import { costTotalsOf, liveArchivedCosts, sumRunCosts, UNMETERED } from "./cost.ts"; import { childSpendDelta, sealedRunCost, withChildBudget } from "../util/child_ledger.ts";
import { capMeter, type BudgetCrossing, type CostStop } from "../e10ext/budget_cap.ts";
import { resizeCap } from "../util/run_cap.ts"; import { loadProjectApi } from "../project_model/resolve.ts"; import { parseCapUsd } from "../e10ext/budget_cap.ts";
import { FLOW, runMachine } from "./machine.ts";
import { withFailover, type FailoverRecord } from "../runner/provider_failover.ts";
import { holdHubToken } from "../runner/container_network.ts";
import { standInHost } from "../runner/providers.ts";
import { MODEL_POLICY_ENV, policyInForce, standInFor } from "../runner/router/policy.ts";
import { saidYesFor } from "../util/company_endpoints.ts";
import { cancelSessions, createSessionRunner, resolveModel, type EmitFn } from "./session.ts";
import { RealTestMapProvider } from "./testmap.ts";
import { budgetsOn, deepCapS, DEFAULT_CAP_S, envCapS, type EventType, type RunContext, type StageName } from "./types.ts";
import { safeGit } from "../util/safe_git.ts";
import { closeRecords } from "../util/withheld.ts";
import { watchParent } from "../util/run_control.ts";
import { endPlainly, plainOf } from "../runner/crash.ts";
import { cancelProve } from "./stages/prove.ts"; import { cancelReviews } from "./stages/xreview.ts";
export type WorkerEmit = (type: EventType, stage: StageName | null, data: Record<string, unknown>) => void;
/** The stage driver; `main` below passes machine.ts. */
export type WorkerDrive = (emit: WorkerEmit) => Promise<void>;
/** Fail closed: the worker refuses to start while it can see a real GitHub token. */
export function assertWorkerEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env.LOKI_ALLOW_AGENT_GITHUB_TOKEN === "1") return; // operator opt-out, warned by withholdGithubTokens
  for (const v of GITHUB_TOKEN_VARS) {
    const val = env[v] ?? "";
    if (val !== "" && !val.startsWith(SENTINEL_PREFIX)) {
      throw new Error(`engine10 worker: ${v} holds a real token; the worker must run with withheld credentials`);
    }
  }
}
export async function runWorker(
  drive: WorkerDrive,
  opts: { env?: NodeJS.ProcessEnv; write?: (line: string) => void } = {},
): Promise<void> {
  assertWorkerEnv(opts.env ?? process.env);
  await closeProcView(); // the sign-in of a provider this run does not use is no session's to read
  const write = opts.write ?? ((line: string) => { process.stdout.write(line); });
  await drive((type, stage, data) => write(JSON.stringify({ type, stage, data }) + "\n"));
}
/** P12-07l: deep honors the same cap env as fast (remaining cap on resume; the supervisor sets the full cap otherwise). */
export function workerCapS(deep: boolean, env: NodeJS.ProcessEnv): number { return envCapS(env.LOKI_E10_CAP_S) ?? (deep ? deepCapS(env) : budgetsOn(env) ? DEFAULT_CAP_S : Infinity); } // NO-DEFAULT-BUDGET: unset means no time limit (types.ts budgetsOn)

/** The receipt's cost reader: files for tokens and records, the run's cost events (runCost, the number shown everywhere) for dollars. */
export const workerCostReader = (runId: string, events: () => { type: string; data: Record<string, unknown> }[] = () => []): RunContext["cost"] => ({ read: (dir, ids) => { const l = join(dir, ".loki"); return costTotalsOf(sealedRunCost(sumRunCosts(l, liveArchivedCosts(l, ids, UNMETERED), [], runId), events().map((e) => ({ ...e, run: runId })), l)); } });

/** Keeps each cost event the worker emits for the receipt's cost reader; a resume starts from the log's earlier cost events (read before any new emit, so nothing is counted twice). */
export function costCapture(rawEmit: WorkerEmit, runId: string, repoDir: string, env: NodeJS.ProcessEnv = process.env): { emit: WorkerEmit; cost: RunContext["cost"] } {
  const kept: { type: string; data: Record<string, unknown> }[] = env.LOKI_E10_RESUME === "1" ? readEvents(join(repoDir, eventsRelPath(runId))).filter((e) => e.type === "cost") : [];
  return { emit: (t, s, d) => { if (t === "cost") kept.push({ type: t, data: d }); rawEmit(t, s, d); }, cost: workerCostReader(runId, () => kept) };
}

/** The worker's one emit composition (main uses only this): the cap meter wraps the cost capture, so each cost event feeds the meter and the receipt's reader. */
export function workerEmits(rawEmit: WorkerEmit, runId: string, repoDir: string, lokiRoot: string, env: NodeJS.ProcessEnv = process.env, onBudget?: (b: BudgetCrossing) => void): { emit: WorkerEmit; over: () => boolean; costStop: () => CostStop | null; remaining: () => number | null; cost: RunContext["cost"] } { const c = costCapture(rawEmit, runId, repoDir, env); return { ...capMeter(c.emit, env, onBudget, childSpendDelta(lokiRoot, runId)), cost: c.cost }; }
/** `engine10 worker <run-id> <provider> <model> <fast|deep>`, spawned by the supervisor through cli.ts. */
export async function main(args: string[]): Promise<number> {
  holdHubToken(); // before anything is started: a check or a session inherits this environment
  const [runId, provider = "claude", model = resolveModel(provider), mode = "fast"] = args;
  if (!runId) { process.stderr.write("engine10 worker: missing run id\n"); return 2; }
  const repoDir = process.cwd();
  const lokiRoot = join(repoDir, ".loki"); process.env["LOKI_E10_RUN_ID"] = runId; // child-ledger lines carry the run id
  process.env["LOKI_E10_RUN_DIR"] = join(lokiRoot, "runs", runId); // RELEASE B2: proof_rerun.ts fallbackLines reads the run's promise.json from here
  const deep = mode === "deep";
  // Supervisor cancel (SIGINT/SIGTERM): stop every live session so each records its partial usage, then exit.
  (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = true; // cli.ts's blanket exit(130/143) stands down: the handler below owns the stop
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => { cancelProve(); cancelReviews(); void cancelSessions().finally(() => process.exit(sig === "SIGINT" ? 130 : 143)); }); // Q1 PROVE: a live prove pass gets its teardown, its group killed and its recorded ids stopped first
  // A supervisor that is gone leaves no one to read this worker's events: end the session's group the way a stop does, and exit without another event
  watchParent(() => { cancelProve(); cancelReviews(); void cancelSessions().finally(() => process.exit(143)); });
  const work = runWorker(async (rawEmit) => {
    const { emit, over, costStop, remaining, cost } = workerEmits(rawEmit, runId, repoDir, lokiRoot, process.env, (b) => { void import("../util/slack_events.ts").then((m) => m.notifyEvent(process.env, "budget", { cost: `$${b.usd_so_far.toFixed(2)} of $${b.cap_usd.toFixed(2)} (${b.threshold_pct}% of cap)`, cap: `$${b.cap_usd.toFixed(2)}`, summary: `Budget: ${b.threshold_pct}% of the $${b.cap_usd.toFixed(2)} cap reached ($${b.usd_so_far.toFixed(2)} spent)` })).catch(() => {}); });
    const base = createSessionRunner({ provider, model, emit: emit as EmitFn, lokiRoot, remaining });
    const failovers: FailoverRecord[] = [];
    const sessions = withFailover({
      provider, base,
      makeRunner: (p) => createSessionRunner({ provider: p, model: resolveModel(p), emit: emit as EmitFn, lokiRoot, remaining }),
      onFailover: (rec) => { failovers.push(rec); emit("provider.failover", rec.stage as StageName, { ...rec }); },
      // Only a build list the person wrote in the policy file names who steps in; Loki's own list keeps the provider order.
      standIn: (stage, named) => {
        const policy = policyInForce(provider, model);
        if (policy.source !== "file" || (stage !== "implement" && stage !== "fix")) return null;
        const from = named ?? model;
        return { role: "build", from, to: standInFor(policy, "build", from) };
      },
      makeModelRunner: (m) => createSessionRunner({ provider, model: m, emit: emit as EmitFn, lokiRoot, remaining }),
      endpointOf: (m) => standInHost(provider, m),
      saidYes: (host) => saidYesFor(host),
    });
    const externalPatch = process.env.LOKI_E10_SEAL_EXISTING_PATCH || undefined; // CW-12 B2: only the implement stage may see the diff path; take it here and remove it so no session, check or child inherits it
    delete process.env.LOKI_E10_SEAL_EXISTING_PATCH;
    const ctx: RunContext = {
      externalPatch, runId, repoDir, runDir: join(lokiRoot, "runs", runId), branch: `loki/${runId}`, provider, model, deep,
      baseSha: safeGit(repoDir, ["rev-parse", "HEAD"]).trim(),
      capS: workerCapS(deep, process.env),
      emit, overCap: over, costStop,
      sessions, failovers: () => failovers,
      tests: new RealTestMapProvider(),
      cost,
      clock: { now: () => Date.now() },
      outputs: () => ({}), // replaced by the machine
    };
    if (!deep) setStepSink((s) => emit("step", null, { ...s })); // the deep check runs after the run's last seal
    if (process.env.LOKI_E10_RESUME === "1") { // a run that goes on keeps the model policy it started under
      const policy = readEvents(join(repoDir, eventsRelPath(runId))).find((e) => e.type === "run.started")?.data["model_policy"];
      if (policy) process.env[MODEL_POLICY_ENV] = JSON.stringify(policy);
      else delete process.env[MODEL_POLICY_ENV];
    }
    // Rule of Two: pr is never loaded here; the supervisor runs it after this process exits.
    const resize = deep || !Number.isFinite(ctx.capS) ? undefined : (): number => resizeCap(ctx.runDir, loadProjectApi(repoDir), !(Number(parseCapUsd(process.env.LOKI_E10_MAX_COST_USD)) > 0), Number(process.env.LOKI_E10_CAP_FIXED_S) || undefined); // FC-21b: one resize after plan||wall; the machine never shrinks the cap
    let flow = FLOW.filter((s) => s !== "pr"), restored: Partial<Record<StageName, Record<string, unknown>>> | undefined;
    if (process.env.LOKI_E10_RESUME === "1") { // P12-07i: seed ctx from the durable log, then run only the unsettled stages; refuse (fail closed) on an invalid resume point
      const raw = readFileSync(join(repoDir, eventsRelPath(runId)), "utf8"), events = parseEvents(raw);
      const r = (await import("../util/run_outputs.ts")).resumeMachineOpts(ctx as never, events, raw, flow);
      if (!r.ok) { emit("escalated", null, { stop: `resume refused: ${r.reason}` }); return; }
      if (events.some(e => e.stage === "fix" && (e.type === "stage.started" || e.type === "loop.repeat")))
        (await import("./proof_rerun.ts")).discardRepairMeasurements(ctx.runDir);
      flow = r.flow as typeof flow; const rs = r.restored as NonNullable<typeof restored>; restored = rs; const b = rs.intake?.["base_sha"]; if (typeof b === "string") ctx.baseSha = b;
      // BACKSTOP-SEAL: the supervisor's seal pass after a backstop kill runs only commit and seal on the tree as it is; an implement the kill interrupted reads as limit-killed
      if (process.env.LOKI_E10_SEAL_ONLY === "1") { flow = (["commit", "seal"] as const).filter((st) => (flow as readonly unknown[]).some((f) => f === st || (Array.isArray(f) && f.includes(st)))) as unknown as typeof flow; if (!rs.implement) rs.implement = { exit: "killed", limit_s: Number(process.env.LOKI_E10_CAP_S) || 0, summary_tail: "" }; }
    }
    process.env["LOKI_E10_BASE_SHA"] = ctx.baseSha; // READ PATH (ADR-0007 section 5): every session reads CLAUDE.md and the rules files at this base (runner/providers.ts projectGuidanceRead), never the run branch
    const rr = await import("../util/repo_record.ts"), record = ((): string | null => { try { return rr.recordDir(rr.repoId(repoDir)); } catch { return null; } })();
    closeRecords(repoDir, runId, record);
    const { stopped, usageLimit } = await withChildBudget(remaining, () => runMachine(ctx, { flow, ...(restored ? { restored } : {}), ...(resize ? { resize } : {}) }));
    if (stopped) emit("escalated", null, { stop: stopped, ...(usageLimit ? { usage_limit: { ...usageLimit } } : {}) }); // A-110: the supervisor maps the stop reason to an outcome; USAGE-LIMIT: the limit rides on the stop
  });
  try { await work; } catch (e) {
    await cancelSessions().catch(() => {}); process.stdout.write(JSON.stringify({ type: "engine.ended", stage: null, data: { why: plainOf(e).what } }) + "\n"); // the record's own words for the ending
    return endPlainly(e, "the run"); } // one plain sentence, never a stack; non-zero, so the supervisor never reads it as done
  return 0;
}
