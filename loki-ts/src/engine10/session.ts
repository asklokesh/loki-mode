// E-07: SessionRunner. Runs one provider session in its own OS process group so the whole tree can be killed together at limitS (ENGINE.md 10). E-32: the child re-enters via cli.ts's `engine10 session` route.
import { IMAGE_ROOT, REPO_ROOT } from "../util/paths.ts";
import { maskCaptured, maskForModel, maskTokens } from "../util/redact.ts";
import { coldFields, readRunning, RUNNING_STALE_S, runningFilePath, runningNow, type RunningCommand } from "../runner/sdk_stream_parser.ts";
import { createWatchdog, sessionKillsS, stallThresholdS } from "../runner/watchdog.ts";
import { classifyExitCause, hangGuard, SAFE_BUN_FLAGS, setWatchSink } from "../runner/worker_proc.ts"; export { classifyExitCause }; // exit-code table lives with MAX_TURNS_EXIT in worker_proc.ts
import { limitMarkerTail, neutralizeEngineMarkers, sdkAuthCause } from "../runner/retry_class.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { diffShortstat, diffSignature, untrackedList } from "../util/anti_loop.ts"; export { diffShortstat, diffSignature, untrackedList }; // watchdog diff signature lives with the other tree-change detectors
import { cancelSessions, sessionsCancelled, trackSession } from "../util/run_pid.ts"; export { cancelSessions }; // one registry covers every provider child (docs/cost-controls.md)
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { CLOSED_PATHS_ENV, closedBy, closedToSessions, OWN_FOLDER_ENV, setAside, transcriptsOf, withheldPath } from "../util/withheld.ts";
import { dirname, join, resolve } from "node:path"; import { tmpdir } from "node:os"; import { createHash, randomUUID } from "node:crypto";
import { archivePriorCosts, readProviderCost, writeProviderCost, writeReportedCost, type UsageEvent } from "../providers/provider_cost.ts";
import { MODEL_ROUTES, modelRouteModel, routeSpecFromEnv } from "../providers/model_routes.ts";
import { ownedTempDir, providerAuthName, untrackedSecretFiles, withholdSessionSecrets, sessionSecretsOf, takeKeepHint, userKeepsName, secretShapedName } from "../util/credential_env.ts";
import { claudeEffortLevels, noteRoleModel, PROVIDER_DEFAULT_MODEL, roleModel, stageRole } from "../util/claude_model.ts";
import { passedTwice, recordSessionCost, resultCostPath, spendNow, tokensUnmeasured, UNMETERED } from "./cost.ts"; import { readEvents } from "./events.ts"; import { runIsolation } from "../providers/claude_flags.ts"; import { quotedUsd } from "../runner/router/cost_preview.ts";
import { hooks, outer } from "./hooks.ts";
import { agentIdOf, roleOfStage } from "../util/agent_identity.ts";
import { actorOf, accountName } from "../util/run_identity.ts";
import { outsideRoot, type EgressLine, type SessionEnd, type SessionSeat } from "../util/safe_types.ts";
import { readSessionId, writeSessionId } from "../runner/session_resume.ts";
import { agentModelVar, type AdapterEvent, type AdapterSandbox } from "../runner/types.ts";
import { egressDown, egressLog, egressPlan, egressUp, modelAddress, registryEnv } from "../runner/container_network.ts";
import { boxDriverName, boxEndMinutes } from "../runner/box/open.ts"; import { boxPulseFile, boxRowsFile, type BoxSessionPlan } from "../runner/box/session_box.ts";
import { borrowedTrees, dockerClientEnv, extraLabelArgs, runLabel } from "../runner/container_check.ts";
import { endpointRefusal } from "../util/company_endpoints.ts";
import { routerEnabled } from "../runner/router/flag.ts";
import { exitKind, routedCostFields, routerMarkers } from "../runner/router/session_route.ts";
import type { SessionMarkers, SessionResult, SessionRunner, SessionRunOptions, SpendNowData } from "./types.ts";
import { ARGV_PROMPT_MAX, armTimer, hangSampleS, hangWatchS, SESSION_MODE_ENV } from "./types.ts";
import { cmpVersion, sessionBinaryVersion } from "../commands/doctor.ts"; import { BOUNDED_SHELL, BOUNDS_LOG_ENV, boundsHit, commandBoundsEnv, bareBashMaxMs, bareBashTimeoutEnv, clampBashTimeoutEnv, retryWatchdogEnv, envWithPwd, pinBashShellEnv, BOX_KILL_GRACE_MS, killGroupWithGrace, reapLiveGroup } from "../runner/worker_proc.ts"; import { modelEndpoint, BARE_SESSION_ENV, containerAccess, containerNeeded, engine10StaticPrefix, IN_SESSION_CONTAINER_ENV, isolationTier, parseIsolation, sandboxHardeningFlags, sandboxImage, sessionIsolationTier, userAuthSettings, sessionPinModel, ULTRACODE_MIN_CLAUDE_CODE, ULTRACODE_SESSION_ENV, ultracodeOn, engine10CacheTtlEnv } from "../runner/providers.ts"; export { sessionPinModel }; import { capToSessionPin } from "../runner/model_rank.ts"; import { idleGapMs, prefixParts, prefixSha } from "../util/cost_breakdown.ts";
import { maskOutbound } from "../util/redact.ts";
import { allowFor, appendFence, conflictNamed, createdOf, markCreated, fenceEnabled, fenceTask, HARNESS_OUTPUTS_ENV, healRecord, mergeDenials, restoreFenced, snapshotFenced } from "../util/config_fence.ts"; // E1: config and lockfile write fence
import { beginGuard, finishGuard, isGuarded, watchBudget } from "../providers/provider_guard.ts"; // PARITY-ENFORCE: non-Claude guardrails
import { openFolder, recordKnowledgeRead, takeNotes } from "../e10ext/knowledge_facts.ts";
import { recordStashBaseline, recoverRunWork } from "../util/base_guard.ts"; // WORK-RECOVERY: a session's set-aside work goes back on the tree when it ends
import { calculateCostFromRecords, partialStreamCost, partialUsagePath, readEfficiencyDir, recordPartialStreamCost } from "../runner/budget.ts"; import { childBudgetLimit, parseCapUsd } from "../e10ext/budget_cap.ts";
const STDERR_TAIL_BYTES = 64 * 1024; // E-61: kept for stage.failed diagnostics, tail only
/** The harness stop a stage session reported on its output tail ("[sdk-loop stop: <rule> limit N at turn T, K new tokens]", written by providers.ts), or null. */
/** The last line of what a failed session's provider printed that says an error, redacted and cut short; null when none does. */
export function errorLineOf(stderr: string, printed: string): string | null {
  const said = (t: string): string | undefined => t.slice(-4096).split("\n").findLast((l) => /\b(API Error|error|failed|refused|denied|overloaded|timed? ?out|not found|rate limit|quota)\b/i.test(l));
  const l = said(stderr) ?? said(printed);
  return l ? maskOutbound(l.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim()).slice(0, 160) : null;
}

export function capStopOf(summary: string | undefined): string | null { const m = /\[sdk-loop stop: ([^\]\n]{1,160})\]/.exec(summary ?? ""); return m ? m[1]! : null; }
export const HEARTBEAT_MS_DEFAULT = 30_000; // E-68 (augmentiq #52 P0): a provider call emits progress at least every 30s
/** CH-02: stages Opus marks for the advisor. Wall is never marked (Rule of Two). */
const ADVISOR_MARKED_STAGES: ReadonlySet<string> = new Set(["plan", "fix"]);
export type EmitFn = (type: string, stage: string | null, data: Record<string, unknown>) => void;
// provider, model and emit are bound per run on this factory config, since SessionRunOptions carries only per-call fields.
export interface SessionRunnerConfig {
  provider: string; // "claude" is special-cased; anything else is generic
  model?: string;
  emit?: EmitFn; // ENGINE.md section 5: heartbeat, session.started, session.ended
  heartbeatMs?: number; // default 30_000 (E-68: at least every 30s); tests use a smaller value
  childCommand?: [string, string[]]; // test-only: replaces the self-respawn
  lokiRoot?: string; remaining?: () => number | null; // lokiRoot: where efficiency records and result-cost files live (the repo's .loki); remaining: dollars left under the run cap, null or absent = no cap
}
/** Recorded when a claude run has no configured model: the provider CLI runs its own default, exactly like raw `claude -p` (L1). */
export { PROVIDER_DEFAULT_MODEL }; // label lives in util/claude_model.ts (a leaf the runner can import without a cycle)
/** The model a session really runs: the override, else the session pin, else a configured pin, else the provider's own default (no --model flag, L1 never below raw). */
export function resolveModel(provider: string): string {
  const e = process.env;
  if (e.LOKI_MODEL_OVERRIDE) return e.LOKI_MODEL_OVERRIDE;
  const routed = provider === "claude" ? modelRouteModel(e) : null; // OC-MODELS: a model route names the real model
  if (routed) return routed;
  const pinned = provider === "claude" ? sessionPinModel(e) : undefined; // LOKI_SESSION_MODEL: the whole-run pin, ahead of the per-tier vars
  if (pinned) return pinned;
  const own = agentModelVar(provider); if (own) return (e[own] ?? "").trim() || `${provider} default (unreported)`; // an agent other than Claude Code takes its model from its own variable only
  if (provider !== "claude") return `${provider} (model not recorded)`;
  return e.LOKI_CLAUDE_MODEL_DEVELOPMENT || e.LOKI_MODEL_DEVELOPMENT || PROVIDER_DEFAULT_MODEL;
}
/** ROLE-MODELS: the call's options with its role's model applied. The role is opts.role, else the stage's (stageRole). A model an older per-call
 *  variable chose (pinSource "specific") wins. roleModel on the result marks a role pin: childEnv then pins it past the session pin
 *  and the provider's tier mapping (LOKI_E10_ROLE_MODEL), and on opencode passes it as LOKI_OPENCODE_MODEL. Every started model is noted per role. */
export function withRoleModel(opts: SessionRunOptions, provider: string): SessionRunOptions {
  if (opts.pinSource === "policy" && opts.model) return { ...opts, roleModel: opts.model }; // the model policy already read the roles
  const role = opts.role ?? stageRole(opts.stage), m = opts.pinSource === "specific" ? undefined : roleModel(role, process.env, provider);
  const out = m === undefined ? opts : { ...opts, model: m, roleModel: m };
  return out;
}
/** ROLE-MODELS: the model a started session runs, for the receipt: its pin when it has one, else what its tier resolves to in childEnv (the override,
 *  then the session pin, then the tier's own variable, then the default), so an unpinned fast-tier plan session is not named by the development tier. */
export function startedModelOf(opts: SessionRunOptions, provider: string, e: NodeJS.ProcessEnv = process.env): string { // the runner's cfg.model is the run model, never sent to the child, so it is not read here
  if (opts.model) return opts.model;
  if (provider !== "claude") return resolveModel(provider);
  const forced = e["LOKI_MODEL_OVERRIDE"] || sessionPinModel(e), T = String(opts.tier).toUpperCase();
  if (forced) return forced;
  return e[`LOKI_CLAUDE_MODEL_${T}`] || e[`LOKI_MODEL_${T}`] || (opts.tier === "fast" ? (e["LOKI_ALLOW_HAIKU"] === "true" ? "haiku" : "sonnet") : resolveModel(provider));
}
/** Multi-agent sessions (Claude Code's ultracode, runner/providers.ts ultracodeCall), decided once here: only when the person named them with LOKI_E10_ULTRACODE=1,
 *  never by the size of the work. null: not asked for (the session is unchanged). An ask the model or the Claude Code version cannot serve runs plain, with a note. */
export function ultracodeDecision(opts: Pick<SessionRunOptions, "stage" | "sessionEnv" | "model" | "tier">, cfg: Pick<SessionRunnerConfig, "provider">, env: NodeJS.ProcessEnv = process.env): { on: true } | { on: false; note: string } | null {
  if (cfg.provider !== "claude" || !ultracodeOn(env)) return null;
  const model = startedModelOf(opts as SessionRunOptions, cfg.provider, env);
  if (!(claudeEffortLevels(model) ?? []).includes("xhigh")) return { on: false, note: `ultracode not used: the model ${model} does not support it (no xhigh effort in its catalog entry)` };
  const v = sessionBinaryVersion(env);
  if (v && cmpVersion(v, ULTRACODE_MIN_CLAUDE_CODE) < 0) return { on: false, note: `ultracode not used: Claude Code ${v} is older than ${ULTRACODE_MIN_CLAUDE_CODE}` };
  return { on: true };
}
/** What the start line and the receipt say of it; null when it is off. */
export const multiAgentLine = (env: NodeJS.ProcessEnv = process.env): string | null => (ultracodeOn(env) ? "Multi-agent sessions: on (LOKI_E10_ULTRACODE=1); a session may start its own agents, and their cost is the run's" : null);
/** ULTRACODE record on session.ended: "used" only when the session's own stream showed a nested agent or workflow task (a session whose Workflows are off
 *  stays "requested"); nested_tasks as counted; cost_note when nested tasks ran but Claude Code reported no total for the session (a kill, a crash): the
 *  dollars are then priced from the streamed usage of the main agent only, so they may exclude nested agents. With a reported total the dollars include
 *  them (sdk.d.ts: total_cost_usd covers the same calls as modelUsage, Workflow agents included); the token counts are the main agent's only either way. */
export const ULTRACODE_COST_NOTE = "cost may exclude nested agents: the session ended before Claude Code reported its total, so its dollars are priced from the main agent's streamed usage only";
export function ultracodeEnded(nested: { started: number; done: number } | undefined, reportedTotal: boolean): Record<string, unknown> {
  const used = !!nested && nested.started + nested.done > 0;
  return { ultracode: used ? "used" : "requested", ...(nested ? { nested_tasks: { started: nested.started, done: nested.done } } : {}), ...(used && !reportedTotal ? { cost_note: ULTRACODE_COST_NOTE } : {}) };
}
/** The longest commands a session waited on, one row per call, from what each heartbeat saw running. A call is told apart by when it began: the same command
 *  seen at 30 s and again at 60 s is one call with 60 s, and the same command run twice is two. `recorded` is the stream parser's list, which holds a row per
 *  progress frame: it only lengthens a call's time to the one the session reported, and adds a command too short for a heartbeat to see, once. Pure. */
export function longestCommands(seen: readonly { at: number; tool: string; elapsed_s: number; what?: string }[], recorded: readonly RunningCommand[] = [], n = 5): RunningCommand[] {
  const calls: (RunningCommand & { began: number })[] = [];
  for (const s of seen) {
    const began = s.at - s.elapsed_s * 1000, call = calls.findLast((c) => c.tool === s.tool && (c.what === s.what || !c.what || !s.what) && Math.abs(c.began - began) < 10_000); // any call, not the last one: two can run side by side
    if (call) { call.seconds = Math.max(call.seconds, s.elapsed_s); call.began = began; if (s.what) call.what = s.what; }
    else calls.push({ tool: s.tool, seconds: s.elapsed_s, ...(s.what ? { what: s.what } : {}), began });
  }
  calls.sort((a, b) => b.seconds - a.seconds);
  for (const c of recorded) { const call = calls.find((x) => x.tool === c.tool && x.what === c.what); if (call) call.seconds = Math.max(call.seconds, c.seconds); else calls.push({ ...c, began: 0 }); }
  return calls.sort((a, b) => b.seconds - a.seconds).slice(0, n).map(({ began: _b, ...c }) => c);
}
/** Sessions running now in this process, by id, with the .loki folder each streams its usage to: their dollars so far join the run's total. */
const liveUsage = new Map<string, string>();
/** spend.now, with every heartbeat: the run's dollars so far, the running sessions' included, against the top of the quote. Passing twice the quote is said once,
 *  on stderr, and stops nothing: only a limit the person set does. */
function emitSpend(cfg: SessionRunnerConfig, stage: string): void {
  const runId = process.env["LOKI_E10_RUN_ID"]; if (!cfg.lokiRoot || !runId || !cfg.emit) return;
  try {
    const before = readEvents(join(cfg.lokiRoot, "runs", runId, "events.jsonl")), quoted = quotedUsd(process.env), now = spendNow(before, quoted, { lokiRoot: cfg.lokiRoot, live: [...liveUsage].map(([id, root]) => partialStreamCost(root, id).usd) });
    if (passedTwice(now) && !before.some((e) => e.type === "spend.now" && passedTwice(e.data as unknown as SpendNowData))) process.stderr.write(`loki: this run has cost $${now.usd!.toFixed(2)} so far, more than twice the most it was quoted ($${quoted!.toFixed(2)}). It goes on; loki stop ends it and keeps the work.\n`);
    cfg.emit("spend.now", stage, { ...now });
  } catch { /* a report of the spend never stops a session */ }
}
// ER-05 / g09-47: effort is part of the cached prefix key, so a resumed session keeps the effort it was created with unless the stage
// escalates. Per-message effort (mid-conversation output_config) is not exposed by the SDK; revisit when it is, instead of adding a new path.
const EFFORT_RANK = ["low", "medium", "high", "xhigh", "max"];
const sessionEffort = new Map<string, string>(); export const rememberSessionEffort = (sessionId: string, effort: string): void => { sessionEffort.set(sessionId, effort); }; // provider session id -> effort it ran with, filled when a session closes
/** Effort a call really runs at. A resumed session never drops below its recorded effort; a user LOKI_E10_EFFORT is explicit and always wins. */
export function sessionEffortFor(opts: SessionRunOptions): { effort: string | undefined; escalated?: { from: string; to: string } } {
  const resolved = (hooks.effort?.resolve(opts.stage, opts.effort) ?? opts.effort);
  const prior = opts.resumeSessionId ? sessionEffort.get(opts.resumeSessionId) : undefined;
  if (!prior || process.env["LOKI_E10_EFFORT"]) return { effort: resolved };
  const pr = EFFORT_RANK.indexOf(prior), rr = resolved ? EFFORT_RANK.indexOf(resolved) : -1;
  if (resolved && rr > pr && pr >= 0) return { effort: resolved, escalated: { from: prior, to: resolved } }; // escalation is allowed; it resets the cache
  if (resolved && rr < 0) return { effort: resolved }; // unknown level: pass through untouched
  return { effort: prior };
}
/** On by default; LOKI_E10_FULL_SESSION=0 puts the implement session back on the six-tool lean profile. */
export const fullSessionOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_FULL_SESSION"] ?? "").trim());
/** Connection settings a session that runs the product must not inherit (it starts its own throwaway services under its scratch directory). */
export const CONNECTION_ENV = /^(DATABASE_UR[LI]|DB_(URL|URI|HOST|PORT|USER|USERNAME|PASSWORD|PASS|NAME|DATABASE)|REDIS_(URL|URI|HOST|PORT|PASSWORD)|MONGO(DB)?_(URL|URI|HOST)|PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|SERVICE|SERVICEFILE|PASSFILE)|MYSQL_(HOST|TCP_PORT|PWD|USER|PASSWORD|DATABASE)|POSTGRES(QL)?_(URL|URI|HOST|PORT|USER|PASSWORD|DB|DATABASE)|ELASTICSEARCH_(URL|HOST)|AMQP_URL|RABBITMQ_URL)$/;
/** STASH-GUARD: the sessions that write code (implement, fix and prove, and every resume of one) carry a deny rule for `git stash` on top of whatever the stage denies.
 *  A session stopped between the stash and the pop left its whole change in the stash (opencode 63310). The rule is the second layer: the command guard
 *  (runner/host_guard.ts, validate-bash.sh git_stash) is the one that reads compound commands. Reviewer sessions already deny it (REVIEW_GUARD_DENYLIST). */
export const WRITER_STAGES: ReadonlySet<string> = new Set(["implement", "fix", "prove"]), STASH_DENY_RULE = "Bash(git stash:*)";
/** The sessions whose work a build session may not see: the ones that write independent tests and the independent proof. */
export const BLIND_STAGES: ReadonlySet<string> = new Set(["wall", "prove"]);
export const writerDenyList = (stage: string, stageDeny: string | undefined): string => [...new Set([...(stageDeny ?? "").split(",").filter(Boolean), ...(WRITER_STAGES.has(stage) ? [STASH_DENY_RULE] : [])])].join(",");
/** BARE-SESSION: the one predicate for a bare call: claude, stage implement, the run scratch in the call's sessionEnv (the implement session, every resume that
 *  spreads it, the failed-resume retry, the router redo and the prove stage's repair round), and the run-level mode bare. Prover sessions (stage prove) and calls
 *  without the scratch (extra attempts, modernize) are never bare. */
export const bareSession = (opts: Pick<SessionRunOptions, "stage" | "sessionEnv">, cfg: Pick<SessionRunnerConfig, "provider">, env: NodeJS.ProcessEnv = process.env): boolean =>
  cfg.provider === "claude" && opts.stage === "implement" && !!opts.sessionEnv?.["LOKI_SCRATCH"] && env[SESSION_MODE_ENV] === "bare";
/** BARE-SESSION C3: the no-tree-change kill of a session. A bare session's one Bash call may run up to its maximum (runner/worker_proc.ts bareBashMaxMs) with no
 *  tree change, so that maximum is added to the default; a set LOKI_E10_LOOP_KILL_S wins, and 0 (no loop kill) stays 0. */
export const loopKillFor = (loopS: number, bare: boolean, limitS: number, env: NodeJS.ProcessEnv = process.env): number =>
  bare && loopS > 0 && (env["LOKI_E10_LOOP_KILL_S"] ?? "").trim() === "" ? loopS + bareBashMaxMs(limitS, env) / 1000 : loopS;
/** What session.started says of the cache: the lifetime, why it is not the plain five minutes, and the wait a resume came back from. */
function cacheStarted(env: NodeJS.ProcessEnv): { cache_ttl: "5m" | "1h"; cache_ttl_by?: "setting" | "wait"; resume_wait_s?: number } {
  const ttl = { ...env, ...engine10CacheTtlEnv(env) }["FORCE_PROMPT_CACHING_5M"] ? "5m" : "1h";
  const wait = env["LOKI_E10_CACHE_GAP_MS"];
  const by = env["LOKI_E10_CACHE_TTL"] ? "setting" : wait && ttl === "1h" ? "wait" : null;
  return { cache_ttl: ttl, ...(by ? { cache_ttl_by: by } : {}), ...(wait ? { resume_wait_s: Math.round(Number(wait) / 1000) } : {}) };
}

export function childEnv(opts: SessionRunOptions, cfg: SessionRunnerConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const bare = bareSession(opts, cfg);
  if (bare) env[BARE_SESSION_ENV] = "1"; else delete env[BARE_SESSION_ENV]; // BARE-SESSION F5: set only for a bare call, deleted for every other call and provider
  delete env[IN_SESSION_CONTAINER_ENV]; // only the container executor says so
  delete env["LOKI_E10_SEAL_EXISTING_PATCH"]; // CW-12 B2: defense in depth, no session env ever carries the external diff path
  env["LOKI_ITERATION"] = opts.iterationId;
  env["LOKI_E10_STAGE"] = opts.stage;
  // #827: a brief over ARGV_PROMPT_MAX bytes reaches the session child as a file next to its iteration log, never as one environment string (Linux caps one
  // at 128 KiB); a smaller one stays in LOKI_E10_BRIEF, as before.
  delete env["LOKI_E10_BRIEF_FILE"];
  const brief = maskForModel(opts.brief); // #741: the one gate every session's text passes, whatever the agent
  if (Buffer.byteLength(brief) > ARGV_PROMPT_MAX) {
    const f = join(opts.cwd ?? process.cwd(), ".loki", `iteration-${opts.iterationId}.brief`);
    mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, brief, { mode: 0o600 });
    delete env["LOKI_E10_BRIEF"]; env["LOKI_E10_BRIEF_FILE"] = f;
  } else env["LOKI_E10_BRIEF"] = brief;
  delete env["LOKI_SCRATCH"]; delete env["LOKI_SCRATCH_SINCE"]; delete env["LOKI_E10_TASK_MEMORY_DIR"]; delete env["LOKI_E10_TASK_CARD"]; delete env["LOKI_E10_CARD_BASE"]; delete env["LOKI_E10_CARD_RUN_DIR"]; // Q1 RUN-SCRATCH: never inherited, so a user's own value can never relax the host guard; TASK MEMORY: only the implement stage's sessionEnv names a memory directory
  delete env[OWN_FOLDER_ENV]; delete env[CLOSED_PATHS_ENV];
  if (opts.sessionEnv) for (const [k, v] of Object.entries(opts.sessionEnv)) env[k] = v;
  if (opts.stage !== "implement" && opts.stage !== "fix") delete env["LOKI_TOOL_DOOR_URL"]; // only a building session may reach the company tools
  const closed = env[OWN_FOLDER_ENV] ? [] : closedToSessions();
  if (closed.length > 0) env[CLOSED_PATHS_ENV] = JSON.stringify(closed);
  if (ultracodeDecision(opts, cfg)?.on) env[ULTRACODE_SESSION_ENV] = "1"; else delete env[ULTRACODE_SESSION_ENV]; // ULTRACODE: the one decision; an inherited or sessionEnv value never decides it
  let connWithheld = 0; // SESSION-KEEP: a connection setting the person listed (session.keep_env) is kept; a secret-shaped one removed here counts as withheld
  if (opts.sessionEnv?.["LOKI_SCRATCH"]) for (const k of Object.keys(env)) if (CONNECTION_ENV.test(k) && !userKeepsName(k)) { if (secretShapedName(k, env[k])) connWithheld++; delete env[k]; } // an issue run's implement session is told to start its own database and apply migrations: it must never inherit settings that point at the user's
  if (opts.pathAppend?.length) env["PATH"] = [...(env["PATH"] ?? "").split(":").filter(Boolean), ...opts.pathAppend].join(":"); // candidate 1 env card: append only
  const wait = opts.sessionEnv?.["LOKI_E10_CACHE_GAP_MS"]; // the wait this resume came back from (conflict_resume.ts); an inherited value never decides the cache
  if (!wait || !(Number(wait) >= 0 && Number.isFinite(Number(wait)))) delete env["LOKI_E10_CACHE_GAP_MS"];
  env["LOKI_E10_TIER"] = opts.tier; if (opts.stopChecks?.checks.length) env["LOKI_E10_STOP_CHECKS"] = JSON.stringify(opts.stopChecks); else delete env["LOKI_E10_STOP_CHECKS"]; // in-session fix rounds, every provider: only the per-call option sets it
  env["LOKI_E10_PROVIDER"] = cfg.provider;
  const deny = writerDenyList(opts.stage, opts.disallowedTools); if (deny) env["LOKI_E10_DISALLOWED_TOOLS"] = deny; else delete env["LOKI_E10_DISALLOWED_TOOLS"];
  if (opts.outputs?.length) env[HARNESS_OUTPUTS_ENV] = JSON.stringify(opts.outputs.map((p) => resolve(opts.cwd ?? process.cwd(), p))); else delete env[HARNESS_OUTPUTS_ENV]; // HARNESS-OUTPUTS: only the per-call option sets it
  if (opts.suiteCmds?.length) env["LOKI_E10_SUITE_CMDS"] = JSON.stringify(opts.suiteCmds); else delete env["LOKI_E10_SUITE_CMDS"]; if (opts.resumeSessionId) env["LOKI_E10_RESUME_SESSION"] = opts.resumeSessionId; else delete env["LOKI_E10_RESUME_SESSION"]; // MW-2: only the per-call option sets it
  // Only ever ADD variables here; never blank an inherited var for a non-claude provider (LOKI_HOST_GUARD gates resolveAdapter's fail-closed throw).
  if (cfg.provider === "claude") {
    // LOKI_E10_INVOKER=cli selects the claude CLI invoker (falls back to "legacy" when LOKI_SDK_LOOP is unset).
    if (process.env["LOKI_E10_INVOKER"] === "cli") delete env["LOKI_SDK_LOOP"];
    else env["LOKI_SDK_LOOP"] = "1";
    env["LOKI_HOST_GUARD"] = "1";
    if (env[ULTRACODE_SESSION_ENV] === "1") delete env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"]; else env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"] = "1"; // an engine stage never needs background work; a Bash at its timeout stops instead of auto-backgrounding and pinning a finished session. ULTRACODE: a Workflow runs as a background task (sdk-tools.d.ts WorkflowOutput: status async_launched, taskType local_workflow), and with this variable set Claude Code does not keep the session for a background agent after its reply, so an ultracode session runs without it; the watchdog reads its nested task frames
    if (process.env["LOKI_E10_STAGE"]) delete env["LOKI_E10_MAX_TURNS"]; (bare ? bareBashTimeoutEnv : clampBashTimeoutEnv)(env, opts.limitS); retryWatchdogEnv(env, opts.limitS, env["LOKI_RETRY_WATCHDOG"] === "0" ? null : sessionBinaryVersion(process.env)); if (opts.maxTurns && opts.maxTurns > 0) env["LOKI_E10_MAX_TURNS"] = String(Math.min(Number(env["LOKI_E10_MAX_TURNS"]) || opts.maxTurns, opts.maxTurns)); pinBashShellEnv(env); if (opts.maxOutputTokens) env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = String(opts.maxOutputTokens); // a nested run inside a stage session inherits the derived cap, never an explicit user value; Wall author output bound, other stages keep the inherited value
    if (opts.sessionEnv?.["LOKI_SCRATCH"] && fullSessionOn(process.env)) { env["LOKI_E10_FULL_SESSION"] = "1"; /* background tasks stay off: a headless session that starts its proof as a background task ends its turn "waiting for the completion notification", which never comes (Haiku did this in 4 of 9 runs; those sessions were unfinished and unpriced). Servers still start from the shell with & or nohup; a foreground command has the 600s Bash limit, the same limit Loki gives its own proof run */ if (process.env["LOKI_E10_PREFIX"] === undefined) env["LOKI_E10_PREFIX"] = "off"; } else delete env["LOKI_E10_FULL_SESSION"]; // FULL SESSION: an issue run's implement session and its resumes run as plain Claude Code does (own system prompt, all tools, background shells); every other stage stays lean
    if (env["LOKI_E10_PREFIX"] === undefined) env["LOKI_E10_PREFIX"] = "lean"; // TEN-COST-13: lean cache-stable prefix by default; an explicit user value (including off) wins
    const forced = process.env["LOKI_MODEL_OVERRIDE"] || sessionPinModel(process.env); // the override, else the session pin (after the override, ahead of the per-tier vars; throws on an unrecognized pin)
    if (forced) for (const t of ["PLANNING", "DEVELOPMENT", "FAST"]) env[`LOKI_CLAUDE_MODEL_${t}`] = forced;
  }
  if (cfg.provider === "claude" && (!opts.model || opts.model === PROVIDER_DEFAULT_MODEL) && resolveModel("claude") === PROVIDER_DEFAULT_MODEL) env["LOKI_E10_MODEL_DEFAULT"] = "1"; // providers.ts then omits --model
  commandBoundsEnv(env, { provider: cfg.provider, limitS: opts.limitS, root: REPO_ROOT, log: join(opts.cwd ?? process.cwd(), ".loki", `bounds-${opts.iterationId}.jsonl`) }); // after pinBashShellEnv above: the bounded shell runs /bin/bash itself
  const { effort, escalated } = sessionEffortFor(opts); // ER-01: a user LOKI_E10_EFFORT (already in env) wins over opts and the policy; ER-05: a resumed session keeps its effort
  if (escalated) cfg.emit?.("effort_escalation_cache_reset", opts.stage, { session_id: opts.iterationId, resume_session_id: opts.resumeSessionId, ...escalated });
  const lim = childBudgetLimit(cfg.remaining?.() ?? null); if (lim !== null) env["LOKI_BUDGET_LIMIT"] = lim; if (effort) env["LOKI_E10_EFFORT"] = effort; // lim: the SDK maxBudgetUsd (claude_flags.ts) then caps this one call at what is left
  if (routerEnabled() && !ADVISOR_MARKED_STAGES.has(opts.stage)) env["LOKI_ADVISOR_SCOPE"] = "off"; else delete env["LOKI_ADVISOR_SCOPE"]; // CH-02: only with the router on, so router-off envs stay byte-identical
  delete env["LOKI_E10_ROLE_MODEL"]; // ROLE-MODELS: never inherited; only a role pin on this call sets it
  const modelVar = agentModelVar(cfg.provider);
  if (opts.roleModel && modelVar) env[modelVar] = opts.roleModel; // an agent other than Claude Code takes its model from its own variable only
  else if (opts.roleModel) env["LOKI_E10_ROLE_MODEL"] = opts.roleModel; // providers.ts claudeModelFor returns it first: exact, past the tier mapping, LOKI_MAX_TIER and the override
  const pin = opts.roleModel ?? opts.model;
  if (pin && pin !== PROVIDER_DEFAULT_MODEL) { // the label is a record, never a --model value
    const t = String(opts.tier).toUpperCase(); // E-45: pin wins over any inherited tier model
    env[`LOKI_CLAUDE_MODEL_${t}`] = pin;
    env[`LOKI_MODEL_${t}`] = pin;
  }
  const caps = cfg.provider === "claude" && env["LOKI_E10_FULL_SESSION"] !== "1" && !bare ? hooks.effort?.caps?.(opts.stage, opts.roleModel || process.env["LOKI_MODEL_OVERRIDE"] || sessionPinModel(process.env) || (pin && pin !== PROVIDER_DEFAULT_MODEL ? pin : "") || opts.model || cfg.model || resolveModel(cfg.provider)) : undefined; // A whole-issue session (LOKI_E10_FULL_SESSION, set above) has no turn or token cap on any model: the 45-turn Haiku cap was sized from small bench tasks and cut every Haiku issue run off mid-work. E5: the model the call really runs on (override, session pin, router pin, then the run model); Haiku implement and fix sessions stop at a turn and token cap, and a fix with no product edit
  if (caps) env["LOKI_E10_STOP_RULES"] = JSON.stringify(caps); else delete env["LOKI_E10_STOP_RULES"];
  // SESSION-SECRETS (#827, fleet lane 3): last, so nothing above re-adds one. Secret-shaped names leave the session's environment except the
  // provider's own auth (and a configured model route's token); everything else, toolchain and proxy variables included, is kept. Counts, plus the names the person kept (session.keep_env), never a value.
  // Names Loki put in this call's sessionEnv are its own and kept; the Bedrock, Vertex and Foundry switches may live in ~/.claude/settings.json, so they are read there too.
  const routeVars = cfg.provider === "claude" && routeSpecFromEnv(env) !== "" ? [...Object.values(MODEL_ROUTES).flatMap((r) => (r.tokenVar ? [r.tokenVar] : [])), "LOKI_MODEL_API_KEY"] : [];
  const own = new Set(Object.keys(opts.sessionEnv ?? {})), authEnv = cfg.provider === "claude" ? { ...userAuthSettings(env).env, ...env } : env;
  secretsWithheld.set(env, withholdSessionSecrets(env, (k) => own.has(k) || providerAuthName(k, cfg.provider, authEnv, routeVars), undefined, connWithheld));
  for (const k of outer.outerOnlyEnv) delete env[k];
  return env;
}
const secretsWithheld = new WeakMap<NodeJS.ProcessEnv, { withheld: number; registryKept: number }>();
/** How many secret-shaped names childEnv withheld from this env (0 for an env it did not build). */
export const secretsWithheldFrom = (env: NodeJS.ProcessEnv): number => secretsWithheld.get(env)?.withheld ?? 0;
/** How many package-registry credentials childEnv kept in this env (credential_env.ts REGISTRY_CREDENTIALS; 0 for an env it did not build). */
export const registryCredentialsKeptIn = (env: NodeJS.ProcessEnv): number => secretsWithheld.get(env)?.registryKept ?? 0;
/** FLEET EXECUTOR (#827, fleet lane 3): the one place a session's process is launched under an isolation tier. "process": a process on this machine,
 *  in its own process group (detached) so the whole tree is killed together; the OS sandbox inside it is Claude Code's own (providers.ts
 *  isolationTier). "container" (#828, fleet lane 7): the same session child, started inside a fresh container (containerRunArgv) and removed when the
 *  session ends. A microVM executor (a later lane) is a new case here, and nothing else in the session runner changes. */
export type SessionExecutor = "process" | "container" | "box";
/** "box": LOKI_BOX_DRIVER=container and LOKI_ISOLATION does not name host; the session runs in a box made through the driver (runner/box/session_box.ts).
 *  kubernetes keeps today's value: a cluster box has no gate of its own yet, so a session there would carry the model key; said once per process. */
let kubernetesSaid = false;
export const sessionExecutor = (env: NodeJS.ProcessEnv = process.env, provider = "claude"): SessionExecutor => {
  const driver = boxDriverName(env), iso = parseIsolation((env["LOKI_ISOLATION"] ?? "").trim());
  if (driver === "container" && !("error" in iso) && !iso.host) return "box";
  if (driver === "kubernetes" && !kubernetesSaid) {
    kubernetesSaid = true;
    process.stderr.write("loki: sessions stay in this process: a cluster box has no gate of its own yet, so a session there would carry the model key\n");
  }
  return containerNeeded(provider, env) ? "container" : "process";
};
/** entry: what the container runs instead of its own session child (the conformance suite's); extra: more files it sees, read-only. */
export function launchSession(executor: SessionExecutor, cmd: string, args: string[], o: { cwd?: string; env: NodeJS.ProcessEnv; sessionId?: string; provider?: string; entry?: string[]; extra?: ContainerMount[]; runDir?: string | null; onRow?: (row: { type: string; data: Record<string, unknown> }) => void }): ChildProcess {
  const refused = endpointRefusal(modelEndpoint(o.provider ?? "claude", { ...process.env, ...o.env })); // #997: a call may name another model than the run started with
  if (refused !== null) throw new Error(`session refused: ${refused}`);
  switch (executor) {
    case "process": return spawn(cmd, args, { cwd: o.cwd, env: envWithPwd(o.env, o.cwd), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    case "container": { // cmd and args name this machine's bun and Loki; the container runs the image's own (CONTAINER_LOKI), the same version (the run start checked the label)
      const cwd = resolve(o.cwd ?? process.cwd()), flags = sandboxHardeningFlags();
      if (typeof flags === "string") throw new Error(`container session refused: ${flags}`); // the run start refused this already; never started with less
      const name = `loki-session-${(o.sessionId ?? "s").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40)}-${randomUUID().slice(0, 8)}`, provider = o.provider ?? "claude", image = sandboxImage(o.env);
      const modelVar = agentModelVar(provider), access = containerAccess(provider, provider === "claude" ? o.env : { ...process.env, ...(modelVar ? { [modelVar]: o.env[modelVar] } : {}) }); // the person's own settings, for the model this call runs
      if ("why" in access) throw new Error(`container session refused: ${access.why}`);
      const plan = egressPlan(access, cwd), egress = egressUp(name, plan, image), logins = plan.logins;
      const model = access.gateway && access.addressIn ? access.addressIn(modelAddress(egress.proxy)) : {};
      let child: ChildProcess;
      try {
        const masks = ownedTempDir("loki-mask-", o.env);
        if (!masks) throw new Error("container session refused: no private folder for the files it must not see");
        const run = containerRunArgv({ image, name, cwd, uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, hardening: flags, mounts: [...containerMounts(cwd, o.env), ...containerMasks(cwd, masks, closedBy(o.env)), ...(o.extra ?? [])], env: { ...gitIdentity(cwd, o.env), ...o.env }, provider,
          given: { ...access.env, ...model, ...registryEnv(logins, egress.proxy), LOKI_ISOLATION: "container", ...(o.env[BOUNDS_LOG_ENV] ? { SHELL: `${IMAGE_ROOT}/${BOUNDED_SHELL}` } : {}) }, network: egress.args, ...(o.entry ? { entry: o.entry } : {}) });
        child = spawn("docker", run.argv, { env: run.clientEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        if (run.dropped.length > 0) containerDropped.set(child, run.dropped);
        // killGroupWithGrace signals the docker client, which passes the signal on; a client killed outright would leave the container, so every end removes
        // it by name, synchronously: this listener runs before the runner's own "close", so the fence restore and work recovery never race a live container
        child.on("exit", () => {
          spawnSync("docker", ["rm", "-f", name], { env: run.clientEnv, stdio: "ignore", timeout: 30000 });
          containerRequests.set(child, egressLog(name));
          containerRefused.set(child, egressDown(name));
          rmSync(masks, { recursive: true, force: true });
        });
      } catch (e) {
        egressDown(name);
        throw e;
      }
      return child;
    }
    case "box": { // the same gate, limits and hidden files as the container case, then one box through the driver; its work comes back as a bundle (runner/box/session_box.ts)
      const flags = sandboxHardeningFlags();
      if (typeof flags === "string") throw new Error(`container session refused: ${flags}`);
      const cwd = resolve(o.cwd ?? process.cwd()), provider = o.provider ?? "claude", image = sandboxImage(o.env), name = `loki-session-${(o.sessionId ?? "s").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40)}-${randomUUID().slice(0, 8)}`;
      const modelVar = agentModelVar(provider), access = containerAccess(provider, provider === "claude" ? o.env : { ...process.env, ...(modelVar ? { [modelVar]: o.env[modelVar] } : {}) });
      if ("why" in access) throw new Error(`container session refused: ${access.why}`);
      const plan = egressPlan(access, cwd), egress = egressUp(name, plan, image), logins = plan.logins;
      const model = access.gateway && access.addressIn ? access.addressIn(modelAddress(egress.proxy)) : {};
      const dir = ownedTempDir("loki-box-plan-", o.env);
      let child: ChildProcess;
      try {
        if (!dir) throw new Error("container session refused: no private folder for the box plan");
        const names = containerRunArgv({ image, name, cwd, uid: 0, gid: 0, hardening: [], mounts: containerMounts(cwd, o.env), env: { ...gitIdentity(cwd, o.env), ...o.env }, provider,
          given: { ...access.env, ...model, ...registryEnv(logins, egress.proxy), LOKI_ISOLATION: "container", ...(o.env[BOUNDS_LOG_ENV] ? { SHELL: `${IMAGE_ROOT}/${BOUNDED_SHELL}` } : {}) } }); // its argv is not used: the env rules are
        const env: Record<string, string> = {};
        for (const k of names.names) { const v = names.clientEnv[k]; if (typeof v === "string") env[k] = v; }
        env["HOME"] = CONTAINER_TMP; env["TMPDIR"] = env["LOKI_SCRATCH"] ?? CONTAINER_TMP; env[IN_SESSION_CONTAINER_ENV] = "1";
        for (let i = 0; i + 1 < egress.args.length; i++) { // the gate's own fragments: --network=<name> and --env K=V pairs
          if (egress.args[i] === "--env") { const kv = egress.args[i + 1]!, at = kv.indexOf("="); if (at > 0) env[kv.slice(0, at)] = kv.slice(at + 1); }
        }
        const gate = egress.args.find((a) => a.startsWith("--network="))?.slice("--network=".length) ?? "";
        const run = o.env["LOKI_E10_RUN_ID"] || `pid-${process.pid}`, runDir = o.runDir ?? null, rows = runDir ? boxRowsFile(runDir) : null;
        const planFile = join(dir, "plan.json");
        const bp: BoxSessionPlan = { run, attempt: "0", org: "local", sessionId: o.sessionId ?? "s", image, workDir: cwd, runDir, command: ["bun", ...SAFE_BUN_FLAGS, ...(o.entry ?? [CONTAINER_LOKI, "engine10", "session"])], env, network: { gate }, endMinutes: boxEndMinutes(process.env), checkpointEveryMs: 15 * 60_000, ...boxLimitsOf(flags), hide: [...closedBy(o.env).filter((p) => within(p, cwd)), ...untrackedSecretFiles(cwd)] };
        writeFileSync(planFile, JSON.stringify(bp), { mode: 0o600 });
        const seen = rows && existsSync(rows) ? statSync(rows).size : 0;
        const entry = args.length > 0 && args[args.length - 1] === "session" ? [...args.slice(0, -1), "box-session"] : args;
        child = spawn(cmd, entry, { env: { ...process.env, LOKI_BOX_PLAN_FILE: planFile, LOKI_BOX_DRIVER: "container" }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        if (names.dropped.length > 0) containerDropped.set(child, names.dropped);
        child.on("exit", () => {
          containerRequests.set(child, egressLog(name));
          containerRefused.set(child, egressDown(name));
          try {
            let open: string | null = null;
            if (rows && o.onRow && existsSync(rows)) for (const line of readFileSync(rows).subarray(seen).toString("utf8").split("\n")) {
              if (!line.trim()) continue;
              try {
                const r = JSON.parse(line) as { type?: unknown; session?: unknown; data?: unknown };
                if (r.session !== bp.sessionId || typeof r.type !== "string" || !r.data || typeof r.data !== "object") continue; // another session of this run writes the same file
                const data = r.data as Record<string, unknown>;
                if (r.type === "box.created") open = String(data["box"] ?? "");
                if (r.type === "box.ended") open = null;
                o.onRow({ type: r.type, data });
              } catch { /* a torn line is skipped */ }
            }
            if (open !== null) o.onRow?.({ type: "box.ended", data: { box: open, state: "lost", exit: null } }); // its watcher was killed before it could say so
          } catch { /* the rows stay in box.jsonl */ }
          rmSync(dir, { recursive: true, force: true });
        });
      } catch (e) {
        egressDown(name);
        if (dir) rmSync(dir, { recursive: true, force: true });
        throw e;
      }
      return child;
    }
  }
}
/** The shared hardening list as a box spec: cpu and memory for the box, the rest for the driver (runner/box/container.ts BoxLimits). */
function boxLimitsOf(flags: readonly string[]): Pick<BoxSessionPlan, "size" | "limits"> {
  const of = (k: string): string | undefined => flags.find((f) => f.startsWith(`${k}=`))?.slice(k.length + 1);
  const m = /^(\d+)([bkmg]?)$/i.exec(of("--memory") ?? ""), unit = { b: 1 / 1048576, k: 1 / 1024, m: 1, g: 1024 }[(m?.[2] || "b").toLowerCase() as "b" | "k" | "m" | "g"];
  const cpu = Number(of("--cpus")), pids = Number(of("--pids-limit")), swap = of("--memory-swap"), seccomp = flags.find((f) => f.startsWith("seccomp="));
  return { size: { cpu: cpu > 0 ? cpu : 2, memory_mb: m ? Math.max(6, Math.floor(Number(m[1]) * unit)) : 4096 }, limits: { ...(seccomp ? { seccomp } : {}), ...(pids > 0 ? { pids } : {}), ...(swap ? { swap } : {}) } };
}
/** The names a container session did not get because their value is a path the container cannot see (session.started env_not_in_container). */
export const containerDropped = new WeakMap<ChildProcess, string[]>();
/** The host:port pairs a container session asked for and its proxy refused (session.ended network_refused). */
export const containerRefused = new WeakMap<ChildProcess, string[]>();
/** What a container session's proxy logged (host, port, bytes), read before the proxy is taken down: the outside record of its network use. */
export const containerRequests = new WeakMap<ChildProcess, EgressLine[]>();
/** The person's git identity for a container session that has none in its environment: the container sees no ~/.gitconfig, so `git config user.name`
 *  and `user.email` are read here, in the session's folder, and passed as the author and committer names (a managed worktree run already sets them). */
function gitIdentity(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env["GIT_AUTHOR_NAME"] && env["GIT_AUTHOR_EMAIL"]) return {};
  const get = (k: string): string => { const r = spawnSync("git", ["-C", cwd, "config", k], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }); return r.status === 0 ? r.stdout.trim() : ""; };
  const n = get("user.name"), e = get("user.email");
  return n && e ? { GIT_AUTHOR_NAME: n, GIT_AUTHOR_EMAIL: e, GIT_COMMITTER_NAME: n, GIT_COMMITTER_EMAIL: e } : {};
}
export const CONTAINER_LOKI = `${IMAGE_ROOT}/loki-ts/dist/loki.js`; // docker/Dockerfile.sandbox: COPY loki-ts/dist to /opt/loki-mode/loki-ts/dist
const CONTAINER_TMP = "/tmp"; // a tmpfs in the container: HOME and TMPDIR (Claude Code's own state, caches); gone with the container
/** The names a container session receives (a strict allowlist at this tier, on top of childEnv's secret filter): Loki's own settings, Claude Code's
 *  settings and login, git identity, locale and terminal. Never PATH, HOME or TMPDIR from this machine, never a toolchain variable that names a host
 *  path, and never a package-registry credential (the proxy outside adds those, container_network.ts). A LOKI_ value that is a
 *  path outside every mount is dropped: the container cannot see it. */
const CONTAINER_ENV = /^(LOKI_[A-Z0-9_]+|CLAUDE_CODE_[A-Z0-9_]+|MAX_THINKING_TOKENS|MAX_MCP_OUTPUT_TOKENS|BASH_(DEFAULT|MAX)_TIMEOUT_MS|DISABLE_[A-Z0-9_]+|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|TRACEPARENT|LANG|LC_ALL|LC_CTYPE|TERM|NO_COLOR|FORCE_COLOR|TZ)$/;
export type ContainerMount = { src: string; dst: string; ro: boolean };
/** What a container session sees of this machine, each at the same absolute path so every path the session env carries still resolves: the session's
 *  working folder (read-write), the run's scratch and the config-fence deny log (read-write), and, when the folder is a git checkout or worktree, the
 *  repository's common git dir read-write so `git add`, `git commit` and `git stash` work, with what host git would later EXECUTE from it laid
 *  read-only on top: config and hooks and info of the common dir, the admin folders of every other worktree, this worktree's own commondir and gitdir
 *  pointers and its .git file. Nothing else from the home directory is mounted (no ~/.ssh, ~/.aws, ~/.loki, ~/.claude, Hub token). git: the probe
 *  (tests replace it). */
export function containerMounts(cwd: string, env: NodeJS.ProcessEnv, git: (args: string[]) => string | null = (args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }); return r.status === 0 ? r.stdout.trim() : null;
}, exists: (p: string) => boolean = existsSync): ContainerMount[] {
  const out: ContainerMount[] = [{ src: cwd, dst: cwd, ro: false }], rw = (p: string): void => { out.push({ src: p, dst: p, ro: false }); }, ro = (p: string): void => { if (exists(p)) out.push({ src: p, dst: p, ro: true }); };
  const scratch = env["LOKI_SCRATCH"]; if (scratch && scratch.startsWith("/") && exists(scratch) && !within(scratch, cwd)) rw(scratch);
  const deny = env["LOKI_E10_FENCE_DENYLOG"]; if (deny && deny.startsWith("/")) { try { if (!exists(deny)) writeFileSync(deny, "", { mode: 0o600 }); rw(deny); } catch { /* the denial record is lost, the restore after the session still runs */ } }
  for (const top of borrowedTrees([cwd])) ro(join(top, "node_modules")); // an attempt's worktree has the run's packages linked in (features/attempts.ts)
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]), own = git(["rev-parse", "--absolute-git-dir"]);
  if (common && own) {
    rw(common); // its own mount even inside the folder: a mount point cannot be renamed, so a session cannot swap in a .git of its own for host git
    for (const f of ["config", "hooks", "info", "modules"]) ro(join(common, f));
    if (own !== common) { ro(join(common, "worktrees")); rw(own); ro(join(own, "commondir")); ro(join(own, "gitdir")); ro(join(own, "config.worktree")); ro(join(cwd, ".git")); }
  }
  return out;
}
/** What a container session must not see inside the folders it does see: the paths closed to it (util/withheld.ts) and the checkout's untracked secret files (.env and the like) read as empty, and a
 *  repository config that carries a login (a user:password in a remote, an Authorization header) reads without it. dir: a private folder for the stand-ins. */
export function containerMasks(cwd: string, dir: string, closed: readonly string[] = []): ContainerMount[] {
  const out: ContainerMount[] = [], empty = join(dir, "empty"), none = join(dir, "none");
  writeFileSync(empty, "", { mode: 0o444 });
  mkdirSync(none, { mode: 0o555 });
  for (const p of closed) {
    if (!within(p, cwd) || !existsSync(p)) continue;
    out.push({ src: statSync(p).isDirectory() ? none : empty, dst: p, ro: true });
  }
  for (const f of untrackedSecretFiles(cwd)) out.push({ src: empty, dst: f, ro: true });
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }), config = join(r.stdout?.trim() ?? "", "config");
  if (r.status !== 0 || !existsSync(config)) return out;
  const text = readFileSync(config, "utf8"), clean = text.replace(/^\s*extraheader\s*=.*$/gim, "").replace(/(:\/\/)[^/\s@]+@/g, "$1");
  if (clean === text) return out;
  writeFileSync(join(dir, "git-config"), clean, { mode: 0o444 });
  return [...out, { src: join(dir, "git-config"), dst: config, ro: true }];
}
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
/** The `docker run` argv for one container session, and the environment of the docker client itself (pure; containerMounts and the hardening flags
 *  are inputs). Values never appear in argv: every passed name is `--env NAME` and its value sits in the client's environment, which docker reads.
 *  Fixed: --rm, --init (signals reach the session child, zombies are reaped), a unique --name and the loki.session label, no tty, stdin closed, the
 *  shared hardening flags, a read-only root with a tmpfs at /tmp (HOME and TMPDIR), the person's own uid and gid (files stay theirs), no Docker socket and
 *  no home mount. network: container_network.ts, an internal network whose only way out is the filtering proxy; none when it is not given. given: what the
 *  agent needs to reach its model (providers.ts containerAccess), over anything of the same name in the environment; no agent gets another's login. */
export function containerRunArgv(o: { image: string; name: string; cwd: string; uid: number; gid: number; hardening: string[]; mounts: ContainerMount[]; env: NodeJS.ProcessEnv; provider?: string; given?: Record<string, string>; network?: string[]; entry?: string[] }): { argv: string[]; clientEnv: NodeJS.ProcessEnv; names: string[]; dropped: string[] } {
  const inMount = (v: string): boolean => o.mounts.some((m) => within(v, m.dst)), names: string[] = [], dropped: string[] = [];
  const claude = (o.provider ?? "claude") === "claude", auth: NodeJS.ProcessEnv = { ...(claude ? userAuthSettings(o.env).env : {}), ...o.env, ...o.given };
  for (const [k, v] of Object.entries(auth)) {
    const passed = k in (o.given ?? {}) || (CONTAINER_ENV.test(k) && (claude || !k.startsWith("CLAUDE_CODE_"))) || (claude && providerAuthName(k, "claude", auth)) || (userKeepsName(k) && k in o.env);
    if (v === undefined || !passed) continue; // SESSION-KEEP: a name the person listed (and childEnv kept) reaches a container session too
    if (/^(LOKI_SDK_NODE_MODULES|LOKI_CLAUDE_CLI)$/.test(k) || (k.startsWith("LOKI_") && v.startsWith("/") && !v.includes(":") && !inMount(v))) { dropped.push(k); continue; } // a host path or host binary the container cannot see
    names.push(k);
  }
  names.sort();
  const clientEnv = dockerClientEnv();
  for (const k of names) clientEnv[k] = auth[k];
  for (const m of o.mounts) if (/[,\n]/.test(m.src)) throw new Error(`container session refused: a mounted path holds a comma or newline: ${m.src}`);
  const argv = ["run", "--rm", "--init", "--name", o.name, "--label", "loki.session=1", "--label", runLabel(o.env), ...extraLabelArgs("box"), ...o.hardening, "--read-only", "--tmpfs", `${CONTAINER_TMP}:rw,exec,nosuid,nodev,size=2g,mode=1777`,
    "--user", `${o.uid}:${o.gid}`, ...(o.network ?? ["--network", "none"]), "--workdir", o.cwd,
    ...o.mounts.flatMap((m) => ["--mount", `type=bind,src=${m.src},dst=${m.dst}${m.ro ? ",readonly" : ""}`]),
    "--env", `HOME=${CONTAINER_TMP}`, "--env", `TMPDIR=${o.env["LOKI_SCRATCH"] && inMount(o.env["LOKI_SCRATCH"]) ? o.env["LOKI_SCRATCH"] : CONTAINER_TMP}`, "--env", `${IN_SESSION_CONTAINER_ENV}=1`, ...names.flatMap((k) => ["--env", k]),
    "--entrypoint", "bun", o.image, ...SAFE_BUN_FLAGS, ...(o.entry ?? [CONTAINER_LOKI, "engine10", "session"])];
  return { argv, clientEnv, names, dropped };
}
/** S1b FINISH-LINE: the finish line of the session's final text: the last non-empty line, when it is a literal LOKI_DONE, LOKI_ALREADY_DONE: or
 *  LOKI_SPEC_CONFLICT: line ("done", "already_done", "spec_conflict"); null otherwise. A finish line quoted earlier in the session, or any other LOKI_ token
 *  (LOKI_BLOCKED), is never one. FireLater#24 Haiku: a compacted implement session ended "**Result:** LOKI_BLOCKED: ... still outstanding" and sealed VERIFIED. */
export function finishLineOf(text: string): SessionMarkers["finishLine"] {
  const last = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  if (/^\W*LOKI_DONE\W*$/.test(last)) return "done";
  if (/^\W*LOKI_ALREADY_DONE:\s*\S/.test(last)) return "already_done";
  if (/^\W*LOKI_SPEC_CONFLICT:\s*\S/.test(last)) return "spec_conflict";
  return null;
}
function parseMarkers(stdout: string): SessionMarkers {
  // Line-anchored, so prose that merely names a marker (or an echoed brief) never counts.
  const doneMatch = /^\W*LOKI_ALREADY_DONE:\s*(.+)$/m.exec(stdout);
  const conflictMatch = /^\W*LOKI_SPEC_CONFLICT:\s*(.+)$/m.exec(stdout);
  return routerMarkers(stdout, { done: !doneMatch && !conflictMatch, alreadyDone: doneMatch ? doneMatch[1]!.trim() : null, specConflict: conflictMatch ? conflictMatch[1]!.trim() : null, finishLine: finishLineOf(stdout) });
}
/** The models that answered a session, as its result-cost file has them (the stream's own messages); [] when the agent does not say. model on the same
 *  event is the one that was asked for: the provider can answer with another (a refusal or a safeguard moves a request to an older model). */
export function answeredBy(costFile: string): string[] {
  try {
    const by = (JSON.parse(readFileSync(costFile, "utf8")) as { answered_by?: unknown }).answered_by;
    return Array.isArray(by) ? by.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}
const lastStageEnd = new WeakMap<SessionRunnerConfig, Map<string, number>>(); // per run: runner config -> stage -> last session end (epoch ms)
/** Efficiency record plus cost event for one session; a run in another cwd (wall's temp dir) has its result-cost file copied into lokiRoot first, so seal can price it after that dir is gone. */
export function recordCost(cfg: SessionRunnerConfig, opts: SessionRunOptions, status: string, durationS: number, outText = ""): void {
  if (!cfg.lokiRoot) return;
  const ownRoot = join(opts.cwd ?? process.cwd(), ".loki");
  const own = resultCostPath(ownRoot, opts.iterationId), dest = resultCostPath(cfg.lokiRoot, opts.iterationId);
  if (own !== dest && existsSync(own)) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(own, dest); }
  const ownPartial = partialUsagePath(ownRoot, opts.iterationId), destPartial = partialUsagePath(cfg.lokiRoot, opts.iterationId); // E-98e: killed session's partial-usage snapshot, same copy
  if (ownPartial !== destPartial && existsSync(ownPartial)) { mkdirSync(dirname(destPartial), { recursive: true }); copyFileSync(ownPartial, destPartial); }
  const model = opts.model ?? cfg.model ?? resolveModel(cfg.provider); // opts.model (E-45/E-64 pin) wins, matching session.started's precedence
  if (process.env["LOKI_E10_INVOKER"] === "cli" && cfg.provider === "claude" && status !== "killed" && !existsSync(dest)) { // D48: the CLI invoker (stub) reports no cost; record 0 with a marker, never null
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, JSON.stringify({ total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, model, source: UNMETERED }));
  }
  const pcost = existsSync(dest) ? readProviderCost(dest) : writeProviderCost(dest, cfg.provider, model, opts.brief, outText); // PARITY-COST: opencode priced from prompt/response sizes, estimated=true; feeds the same cap path
  const effort = sessionEffortFor(opts).effort;
  // #306: hash the whole cached prefix (system text, tool list incl. per-session denials, thinking, effort, brief), from the function providers.ts builds it with.
  const penv = { ...process.env, ...(cfg.provider === "claude" && process.env["LOKI_E10_PREFIX"] === undefined ? { LOKI_E10_PREFIX: "lean" } : {}),
    [BARE_SESSION_ENV]: bareSession(opts, cfg) ? "1" : undefined }, sp = engine10StaticPrefix(penv); // BARE-SESSION F5: from the call, never the inherited value
  const pparts = opts.brief ? prefixParts({ system: `${sp.systemPrompt ?? "preset"}|dyn=${sp.excludeDynamic}`, tools: [...sp.tools, ...(opts.disallowedTools ? [`-${opts.disallowedTools}`] : [])], thinking: process.env["MAX_THINKING_TOKENS"], effort, brief: opts.brief }) : undefined;
  const endedAt = Date.now(), ends = lastStageEnd.get(cfg) ?? new Map<string, number>(), prev = ends.get(opts.stage); // #244: gap to this run's previous call of the stage
  ends.set(opts.stage, endedAt); lastStageEnd.set(cfg, ends);
  const info = { status, durationMs: Math.round(durationS * 1000), model, stage: opts.stage, ...(prev !== undefined ? { gapMs: idleGapMs(endedAt, Math.round(durationS * 1000), prev) } : {}) };
  // No `result` ever arrived: price streamed usage instead of leaving cost_usd null.
  const c = (status === "killed" || capStopOf(outText) !== null) && !existsSync(dest) ? recordPartialStreamCost(cfg.lokiRoot, opts.iterationId, info) : recordSessionCost(cfg.lokiRoot, opts.iterationId, info);
  const ambiguous = c.records?.resume === "ambiguous"; // FIX-RESUME: this resumed session's total may include its predecessor, so its figures are not emitted (NOT RECORDED), never summed on trust
  const unmeasured = tokensUnmeasured(c); // the predicate writeEfficiencyRecord shares: a session without usage emits no token keys, so the control plane never reads a missing session as 0
  cfg.emit?.("cost", opts.stage, {
    session_id: opts.iterationId, model, ...(answeredBy(dest).length > 0 ? { answered_by: answeredBy(dest) } : {}), usd: c.usd, duration_ms: Math.round(durationS * 1000), ...(ambiguous ? { resume: "ambiguous" } : {}), ...(unmeasured ? {} : { input_tokens: c.input_tokens, output_tokens: c.output_tokens,
    cache_read_tokens: c.cache_read_tokens, cache_creation_tokens: c.cache_creation_tokens }), ...(pparts ? { prefix_sha: prefixSha(pparts), prefix_parts: pparts } : {}), source: c.unmetered ? UNMETERED : c.source || "not measured", ...(pcost?.estimated ? { estimated: true, cost_basis: pcost.cost_basis } : {}), ...(pcost?.unmeasured_reason ? { unmeasured_reason: pcost.unmeasured_reason, cost_basis: pcost.cost_basis } : {}), ...(effort ? { effort } : {}), ...routedCostFields(dest), ...coldFields(dest),
  });
}
const boundarySaid = new Set<string>(); // the refusals this process has already printed
const liveInRepo = new Map<string, number>(); // WORK-RECOVERY: sessions running in a run's repository right now; work is restored only when none is (a live session may be between its own stash and pop)
const physical = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
const folderFault = (e: unknown): string => maskOutbound(e instanceof Error ? e.message : String(e)).slice(0, 200);
/** WORK-RECOVERY: the run whose repository this session works in (its cwd is the run's repository, not a Wall or attempt directory), or null. */
export function workRunOf(cfg: SessionRunnerConfig, cwd: string, env: NodeJS.ProcessEnv = process.env): { repoDir: string; runDir: string; branch: string } | null {
  const runId = env["LOKI_E10_RUN_ID"];
  if (!cfg.lokiRoot || !runId || !/^e10-[A-Za-z0-9-]+$/.test(runId)) return null;
  const repoDir = dirname(cfg.lokiRoot);
  return physical(cwd) === physical(repoDir) ? { repoDir, runDir: join(cfg.lokiRoot, "runs", runId), branch: `loki/${runId}` } : null;
}
/** WORK-RECOVERY: restores what the run's sessions set aside (util/base_guard.ts recoverRunWork) and emits work.recovered / work.kept. Skipped while another session runs in the repository. */
export function recoverSessionWork(cfg: SessionRunnerConfig, run: { repoDir: string; runDir: string; branch: string } | null, stage: string, sessionId: string, when: "start" | "end"): void {
  if (!run || (liveInRepo.get(run.runDir) ?? 0) > 0 || /^(0|off|false|no)$/i.test((process.env["LOKI_E10_SESSION_RECOVERY"] ?? "").trim())) return; // =0: only the commit stage and the run end restore (the label is then held at NOT PROVEN for files no check saw)
  const r = recoverRunWork({ ...run, stage, where: "session" });
  if (r.recovered.length > 0) cfg.emit?.("work.recovered", stage, { session_id: sessionId, files: r.recovered.reduce((n, x) => n + x.files, 0), stashes: r.recovered.map((x) => x.sha), from: "stash", when: `session ${when}` });
  if (r.kept.length > 0) cfg.emit?.("work.kept", stage, { session_id: sessionId, stashes: r.kept.map((x) => ({ ref: x.sha, reason: x.reason })) });
}
// A key block in a kept file: maskCaptured takes everything from a BEGIN line to its END line, or to the end of the text, so a script that only greps for the
// BEGIN line would lose the rest of itself. Here a block is masked by its body (a run of 24 or more key characters), and a BEGIN line with none stays.
const KEY_BEGIN = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)/, KEY_SEP = String.raw`(?:\s|\\+[nr]|\\*["'][\s+\\,]+["'])`;
const KEY_BODY = new RegExp(String.raw`^${KEY_SEP}*(?:(?:Proc-Type|DEK-Info): [^\n\\]*${KEY_SEP}+)*[A-Za-z0-9][A-Za-z0-9+/=]{23,}(?:${KEY_SEP}+[A-Za-z0-9+/=]+(?![^\s"'\\<]))*(?:${KEY_SEP}*-----END [A-Z ]*PRIVATE KEY-----)?`);
/** A session's text Loki keeps, masked as captured output is; maskKeptScript does it for a script that runs again. A second pass changes nothing. */
export const maskKeptScript = (text: string): string => maskKeptText(text, maskTokens);
function maskKeptText(text: string, mask: (s: string) => string = maskCaptured): string {
  const parts = text.split(KEY_BEGIN);
  let out = mask(parts[0]!);
  for (let i = 1; i < parts.length; i += 2) {
    const rest = parts[i + 1]!, key = KEY_BODY.exec(rest);
    out += key ? `[REDACTED:PRIVATE_KEY]${mask(rest.slice(key[0].length))}` : parts[i]! + mask(rest);
  }
  return out;
}
const maskValue = (v: unknown): unknown => typeof v === "string" ? maskKeptText(v) : Array.isArray(v) ? v.map(maskValue) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [maskKeptText(k), maskValue(x)])) : v;
/** One JSON text masked value by value, so it stays JSON; null when it is not JSON. */
function maskJson(s: string): string | null {
  if (!/^\s*[{[]/.test(s)) return null;
  try { const v = JSON.parse(s) as unknown, was = JSON.stringify(v), now = JSON.stringify(maskValue(v)); return now === was ? s : now; } catch { return null; }
}
/** Masks each regular text file below a folder of session files, in place: a line that is JSON by its values, the text between such lines whole. A file that
 *  cannot be masked is not kept. */
export function maskFilesIn(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) { maskFilesIn(f); continue; }
    if (!e.isFile()) continue;
    try {
      const bytes = readFileSync(f); if (bytes.includes(0)) continue;
      const text = bytes.toString("utf8"), out: string[] = []; let plain: string[] = [], masked = maskJson(text);
      if (masked === null) {
        const flush = (): void => { if (plain.length) out.push(maskKeptText(plain.join("\n"))); plain = []; };
        for (const l of text.split("\n")) { const j = maskJson(l); if (j === null) plain.push(l); else { flush(); out.push(j); } }
        flush(); masked = out.join("\n");
      }
      if (masked !== text) writeFileSync(f, masked);
    } catch { rmSync(f, { force: true }); }
  }
}
/** What a session of BLIND_STAGES left behind, put with the run's withheld files: its reply, its brief, the commands it ran, and the agent's own
 *  transcript of it, however the session ended (one that ended in an error may have written tests that are used). A proof session's transcript goes later
 *  (stages/implement.ts thinProof, stages/prove.ts): that session is resumed. What is kept here is masked: nothing reads it back into a session. */
export function keepAway(opts: Pick<SessionRunOptions, "stage" | "iterationId" | "cwd">, runDir: string | null, log: string): void {
  const cwd = opts.cwd ?? process.cwd(), left = [log, join(dirname(log), `iteration-${opts.iterationId}.brief`), runningFilePath(cwd, opts.iterationId)];
  if (opts.stage === "wall") left.push(...transcriptsOf(readSessionId(cwd, opts.iterationId)));
  try {
    if (runDir === null) throw new Error("no run folder");
    const into = withheldPath(runDir, join("sessions", opts.iterationId));
    setAside(left, into);
    if (existsSync(into)) maskFilesIn(into);
  } catch {
    for (const f of left) rmSync(f, { recursive: true, force: true });
  }
}
export function createSessionRunner(cfg: SessionRunnerConfig): SessionRunner {
  let actsFor: string | undefined; // the person this runner's sessions act for
  let allowOnce: string[] = []; // E1: config paths a spec conflict named, editable by the very next session only (the resume)
  return {
    run(opts: SessionRunOptions): Promise<SessionResult & { stderrTail: string }> {
      opts = withRoleModel(opts, cfg.provider); // ROLE-MODELS: a set role replaces the call's model exactly (never capped, never dropped on opencode); unset, nothing changes
      if (opts.roleModel === undefined) { if (cfg.provider !== "claude" && opts.model) opts = { ...opts, model: undefined }; else if (cfg.provider === "claude" && opts.model) opts = { ...opts, model: capToSessionPin(opts.model) }; } // a stage pin (Wall's claude tier) cannot reach opencode; a LOKI_SESSION_MODEL run never starts a session above its pin (runner/model_rank.ts)
      const start = Date.now();
      // A signal aborted before run() never fires the listener below, so it never spawns.
      if (opts.signal.aborted || sessionsCancelled()) return Promise.resolve({ exit: null, markers: { done: false, alreadyDone: null, specConflict: null }, durationS: 0, killed: true, stderrTail: "" });
      const refused = (why: string): SessionResult & { stderrTail: string } => { // #897: never started with less than its boundary; one line, and nothing is run
        if (!boundarySaid.has(why)) process.stderr.write(`loki: ${why}\n`);
        boundarySaid.add(why);
        return { exit: 1, markers: { done: false, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: why };
      };
      const boundary = cfg.childCommand || cfg.provider === "claude" ? undefined : isolationTier(cfg.provider, process.env).refuse;
      if (boundary) return Promise.resolve(refused(boundary));
      const env = childEnv(opts, cfg);
      const seatRunId = process.env["LOKI_E10_RUN_ID"] ?? "", seatCwd = opts.cwd ?? process.cwd(), seatRepo = cfg.lokiRoot ? dirname(resolve(cfg.lokiRoot)) : seatCwd; // the run's repository: a Wall or attempt session works in another folder
      if (actsFor === undefined) { // both read once, before the first session: nothing a session writes into the git config changes who it acts for or where its record is kept
        actsFor = actorOf(seatRepo, null).who ?? accountName();
        if (seatRunId) outsideRoot(seatRepo);
      }
      const seat: SessionSeat = { runId: seatRunId, sessionId: opts.iterationId, stage: opts.stage, provider: cfg.provider, role: roleOfStage(opts.stage), agentId: agentIdOf(seatRunId, opts.iterationId), forPerson: actsFor, repoDir: seatRepo, runDir: cfg.lokiRoot && seatRunId ? join(cfg.lokiRoot, "runs", seatRunId) : null, cwd: seatCwd, box: cfg.childCommand ? "process" : sessionExecutor(process.env, cfg.provider) === "process" ? "process" : "container" };
      for (const f of outer.sessionEnv) Object.assign(env, f(seat, process.env));
      const fenceCwd = opts.cwd ?? process.cwd(), fenceOn = fenceEnabled(opts.stage, process.env); // E1
      const fenceRunId = process.env["LOKI_E10_RUN_ID"], fenceRunDir = fenceRunId ? join(cfg.lokiRoot ?? join(fenceCwd, ".loki"), "runs", fenceRunId) : null;
      const fenceDenyLog = join(tmpdir(), `loki-fence-${randomUUID()}.jsonl`); // private to this session: outside the repo, and not in the model's own environment
      const fenceSnap = fenceOn ? snapshotFenced(fenceCwd) : null, fenceTaskText = fenceOn ? fenceTask(process.env, fenceRunDir ?? undefined) : "", fenceCreated = fenceOn && fenceRunDir ? createdOf(fenceRunDir) : [], fenceAllow = allowFor(fenceTaskText, [...allowOnce, ...fenceCreated]); // a config-named test file an earlier session of this run created (held in this process) stays editable
      if (fenceOn) { env["LOKI_E10_FENCE_TASK"] = fenceTaskText; env["LOKI_E10_FENCE_ALLOW"] = JSON.stringify([...allowOnce, ...fenceCreated]); env["LOKI_E10_FENCE_DENYLOG"] = fenceDenyLog; } else { for (const k of ["LOKI_E10_FENCE_TASK", "LOKI_E10_FENCE_ALLOW", "LOKI_E10_FENCE_DENYLOG"]) delete env[k]; }
      if (fenceSnap?.error && fenceRunDir) appendFence(fenceRunDir, { k: "failure", text: `config fence inactive for this session: ${fenceSnap.error}` });
      archivePriorCosts(cfg.lokiRoot, opts.cwd, opts.iterationId);
      const workRun = workRunOf(cfg, fenceCwd); // WORK-RECOVERY: the stash list at run start is recorded once; what an earlier, killed process of this run left set aside is restored before this session reads the tree
      if (workRun) { recordStashBaseline(workRun.repoDir, workRun.runDir); recoverSessionWork(cfg, workRun, opts.stage, opts.iterationId, "start"); liveInRepo.set(workRun.runDir, (liveInRepo.get(workRun.runDir) ?? 0) + 1); }
      if (seatRunId) { // KNOWLEDGE FOLDER: laid into the run's checkout before the session reads it; a failure here never fails a session
        let laid = 0;
        try {
          laid = openFolder(seatRepo, seatRunId).files;
        } catch (e) {
          cfg.emit?.("knowledge.folder", opts.stage, { session_id: opts.iterationId, step: "open", reason: folderFault(e) });
        }
        if (opts.stage === "implement" && seat.runDir) recordKnowledgeRead(seat.runDir, laid);
      }
      const [cmd, args] = cfg.childCommand ?? [
        process.execPath,
        // Through the cli `engine10 session` route: import.meta.path is dist/loki.js in a bundle, session.ts from source.
        [...SAFE_BUN_FLAGS, import.meta.path.endsWith("session.ts") ? `${import.meta.dir}/../cli.ts` : import.meta.path, "engine10", "session"],
      ];
      const sessionId = opts.iterationId;
      // stderr is piped and kept (tail only, E-61) for stage.failed diagnostics; always drained via the "data" listener below so a full pipe can never stall the child.
      const guardSnap = isGuarded(cfg.provider) && cfg.lokiRoot ? beginGuard(opts.cwd ?? process.cwd(), cfg.lokiRoot) : null; // PARITY-ENFORCE
      const executor = cfg.childCommand ? "process" : sessionExecutor(process.env, cfg.provider);
      let child: ChildProcess;
      try {
        child = launchSession(executor, cmd, args, { cwd: opts.cwd, env, sessionId, provider: cfg.provider, runDir: seat.runDir, onRow: (r) => cfg.emit?.(r.type, opts.stage, r.data) }); // #828, #897: a container per session when the run asked for one or its agent needs one; childCommand: a test's own child
      } catch (e) {
        if (workRun) liveInRepo.set(workRun.runDir, Math.max(0, (liveInRepo.get(workRun.runDir) ?? 1) - 1));
        return Promise.resolve(refused(e instanceof Error ? e.message : String(e)));
      }
      const pgid = child.pid;
      let stdout = "";
      child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      // ponytail: re-concats on every chunk, fine for a CLI session's stderr volume; switch to a ring buffer if that stops holding.
      let stderrTail = Buffer.alloc(0), errBytes = 0;
      child.stderr?.on("data", (d: Buffer) => {
        errBytes += d.length; stderrTail = Buffer.concat([stderrTail, d]);
        if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
      });
      let killed = false, dogCause: "stalled" | "looping" | undefined; // dogCause: which watchdog kill fired, on the result (SessionResult.killCause); the event keeps "stalled" for both
      // Which kill fired, from the engine's own point of view -- never guessed from the child's exit code. First one wins: the limit timer and an external abort cannot both be the cause of the same kill.
      let killCause: "limit" | "aborted" | "stalled" | null = null;
      const kill = (cause: "limit" | "aborted" | "stalled") => {
        if (killed) return;
        killed = true;
        killCause = cause;
        killGroupWithGrace(pgid, executor === "box" ? BOX_KILL_GRACE_MS : undefined);
      };
      const uc = ultracodeDecision(opts, cfg), ultra = uc?.on === true; const ranNow: Parameters<typeof longestCommands>[0][number][] = []; // ULTRACODE: the decision childEnv made
      const startedRole = opts.role ?? stageRole(opts.stage); noteRoleModel(startedRole, startedModelOf(opts, cfg.provider)); // ROLE-MODELS: the receipt's models_by_role
      cfg.emit?.("session.started", opts.stage, { session_id: sessionId, agent_id: seat.agentId, role: seat.role, acts_for: seat.forPerson, provider: cfg.provider, model: opts.model ?? cfg.model ?? null, pgid: pgid ?? null, ...runIsolation({ ...env, LOKI_PROVIDER: cfg.provider }), secrets_withheld: secretsWithheldFrom(env), registry_credentials_kept: registryCredentialsKeptIn(env), secrets_kept_by_user: sessionSecretsOf(env)?.keptByUser ?? 0, ...(sessionSecretsOf(env)?.keptByUserNames.length ? { secrets_kept_by_user_names: sessionSecretsOf(env)!.keptByUserNames } : {}), ...((h) => (h ? { secrets_hint: h } : {}))(takeKeepHint(env)), ...(containerDropped.has(child) ? { env_not_in_container: containerDropped.get(child) } : {}), ...(opts.roleModel ? { model_role: startedRole } : {}), ...(cfg.provider === "claude" ? cacheStarted(env) : {}), ...(uc ? { ultracode: uc.on ? "requested" : false, ...(uc.on ? {} : { ultracode_note: uc.note }) } : {}) }); // ULTRACODE: only when it was asked for, so every other session's event is unchanged; "requested" until the session's own stream shows a nested task (session.ended)
      const onAbort = () => kill("aborted");
      const limitTimer = armTimer(() => kill("limit"), opts.limitS * 1000); // NO-DEFAULT-BUDGET: limitS Infinity (no time limit) arms nothing
      const capUsd = parseCapUsd(process.env["LOKI_E10_MAX_COST_USD"]), effDir = cfg.lokiRoot ? join(cfg.lokiRoot, "metrics", "efficiency") : null, effBase = effDir !== null && capUsd !== null ? calculateCostFromRecords(readEfficiencyDir(effDir)) : 0; const stopBudgetWatch = isGuarded(cfg.provider) && capUsd !== null ? watchBudget(() => (cfg.remaining?.() ?? 1) <= 0 || (effDir !== null && calculateCostFromRecords(readEfficiencyDir(effDir)) - effBase >= capUsd), () => { cfg.emit?.("guard.budget_stop", opts.stage, { provider: cfg.provider }); kill("limit"); }) : () => {}; // PARITY-ENFORCE: live kill on the run cap (LOKI_E10_MAX_COST_USD), not the unset BUDGET_LIMIT
      const watchdog = createWatchdog(Date.now), { stallS: stallKill, loopS: loopKill0 } = sessionKillsS(opts.limitS), bare = bareSession(opts, cfg); // FC-17: 0 (default) never kills; NO-DEFAULT-BUDGET: a session with no time limit ends on silence (1800 s) or on output with no tree change (3600 s)
      const loopKill = loopKillFor(loopKill0, bare, opts.limitS); // FC-17: 0 (default) never kills; NO-DEFAULT-BUDGET: a session with no time limit ends on silence (1800 s) or on output with no tree change (3600 s)
      // HUNG-NOT-SLOW: the session's own process tree is read by the hang judge. The stall stop below does not fire while the tree works (a tool command that computes, a build that prints
      // nothing); it fires as before when the tree is hung or cannot be read. Loki stops nothing inside the session: the tool's shell is not a group it recorded. One session.command_idle event per tool command.
      let idleAt = 0, idleWait: string | null = null, stopTree = (): void => {}, treeOn = executor !== "box"; const idleFresh = (): boolean => Date.now() - idleAt < (hangWatchS() + 3 * hangSampleS()) * 1000;
      const armTree = (): void => { if (!treeOn) return; stopTree = hangGuard({ pgid, bytes: () => stdout.length + errBytes, onHung: (v) => { idleAt = Date.now(); idleWait = v.waiting_on; setTimeout(armTree, 0); }, onUnsure: (w) => { idleAt = Date.now(); idleWait = w; } }); };
      armTree(); setWatchSink((w) => cfg.emit?.("command.watch_unsure", opts.stage, { waiting_on: w })); let idleCmd: { tool: string; start: number } | null = null;
      liveUsage.set(sessionId, join(opts.cwd ?? process.cwd(), ".loki"));
      const blind = BLIND_STAGES.has(opts.stage), said = <T extends { what?: string }>(r: T): Omit<T, "what"> => { const { what, ...rest } = r; return blind || what === undefined ? rest : r; }; // what such a session runs is not in the event log
      const pulseOf = (): string => { if (executor !== "box" || !seat.runDir) return ""; try { return ` box ${readFileSync(boxPulseFile(seat.runDir, sessionId), "utf8")}`; } catch { return ""; } }; // the folder here stays still while a box works
      const heartbeatTimer = setInterval(() => {
        const rs = readRunning(opts.cwd ?? process.cwd(), opts.iterationId), running = rs ? runningNow(rs, Date.now()) : null; // RM5: the tool the session is waiting on; progress keeps its value so every reader is unchanged
        if (running) ranNow.push({ at: Date.now(), ...running });
        const nest = ultra ? rs?.nested : undefined, nestFresh = !!nest && Date.now() - nest.at <= RUNNING_STALE_S * 1000;
        const un = untrackedList(opts.cwd), diff = diffShortstat(opts.cwd, un), sig = diffSignature(opts.cwd, diff, un), w = watchdog.tick(stdout.length + errBytes, sig + pulseOf(), (bare || ultra) && (running !== null || nestFresh), running !== null && treeOn && !idleFresh()); // one ls-files per tick, shared (TEN-SPEED-21); a command that works is not a stall; BARE-SESSION C3: a bare session waiting on a tool with fresh frames is alive (a dead one sends none); ULTRACODE: so is one whose nested agents send fresh task frames (silence clock only)
        const live = readSessionId(opts.cwd ?? process.cwd(), opts.iterationId); // mirrors the provider session id into the append-only log so a SIGKILL cannot lose it; key absent until known
        cfg.emit?.("heartbeat", opts.stage, { waiting_on: opts.stage, elapsed_s: (Date.now() - start) / 1000, diff, progress: w.cls, ...(live ? { provider_session_id: live } : {}), ...(running ? { running: { ...said(running), tree: createHash("sha256").update(sig).digest("hex").slice(0, 12) } } : {}) });
        emitSpend(cfg, opts.stage);
        if (w.stalledNow) cfg.emit?.("session.stalled", opts.stage, { session_id: sessionId, idle_s: w.idleS, threshold_s: stallThresholdS() }); if (running && running.elapsed_s >= hangWatchS() && idleFresh()) { const start = Date.now() - running.elapsed_s * 1000; if (!idleCmd || idleCmd.tool !== running.tool || Math.abs(idleCmd.start - start) > 5000) { idleCmd = { tool: running.tool, start }; cfg.emit?.("session.command_idle", opts.stage, { session_id: sessionId, tool: running.tool, seconds: Math.round(running.elapsed_s), waiting_on: idleWait }); } }
        if (stallKill > 0 && w.idleS >= stallKill && !(treeOn && !idleFresh())) { if (!killed) dogCause = "stalled"; kill("stalled"); } else if (loopKill > 0 && w.diffIdleS >= loopKill) { cfg.emit?.("session.looping", opts.stage, { session_id: sessionId, no_tree_change_s: Math.round(w.diffIdleS), threshold_s: loopKill }); if (!killed) dogCause = "looping"; kill("stalled"); }
      }, cfg.heartbeatMs ?? HEARTBEAT_MS_DEFAULT);
      opts.signal.addEventListener("abort", onAbort, { once: true });
      const untrack = trackSession(() => kill("aborted"));
      return new Promise<SessionResult & { stderrTail: string }>((resolve) => {
        // A background grandchild holding the stdout pipe delays "close" indefinitely: on "exit" reap the session's own group.
        child.on("exit", () => reapLiveGroup(pgid, () => cfg.emit?.("session.group_reaped", opts.stage, { session_id: sessionId, pgid })));
        // "close", not "exit": stdout may still be draining, and the marker is usually last.
        child.on("close", (code) => {
          limitTimer.clear();
          clearInterval(heartbeatTimer); treeOn = false; stopTree(); liveUsage.delete(sessionId);
          stopBudgetWatch();
          if (workRun) { liveInRepo.set(workRun.runDir, Math.max(0, (liveInRepo.get(workRun.runDir) ?? 1) - 1)); recoverSessionWork(cfg, workRun, opts.stage, sessionId, "end"); } // WORK-RECOVERY: every way a session ends (its own exit, a stop rule, the stage limit, the run cap, the watchdog, a cancel) passes here; before the guard and the fence judge the tree
          if (seatRunId && WRITER_STAGES.has(opts.stage)) { // KNOWLEDGE FOLDER: the notes it left are kept, however it ended
            try {
              takeNotes(seatRepo, seatRunId);
            } catch (e) {
              cfg.emit?.("knowledge.folder", opts.stage, { session_id: sessionId, step: "take", reason: folderFault(e) });
            }
          }
          const guard = finishGuard(guardSnap); // PARITY-ENFORCE: revert destructive changes, fail the iteration
          if (!guard.ok) cfg.emit?.("guard.violation", opts.stage, { provider: cfg.provider, violations: guard.violations, reverted: guard.reverted });
          opts.signal.removeEventListener("abort", onAbort);
          if (fenceSnap) { // E1: put back any config or lockfile the session changed (Bash, a tool the hook does not see, the in-session checks), then record it
            try {
              const r = restoreFenced(fenceCwd, fenceSnap, fenceAllow);
              if (r.restored.length > 0) { cfg.emit?.("config_fence.restored", opts.stage, { session_id: sessionId, paths: r.restored }); if (fenceRunDir) appendFence(fenceRunDir, ...r.restored.map((path) => ({ k: "restored", path, stage: opts.stage, session: sessionId }))); }
              if (r.created.length > 0 && fenceRunDir) markCreated(fenceRunDir, r.created);
              const failures = [...r.failed.map((f) => `could not restore ${f.path} (${f.reason})`), ...(r.error && !fenceSnap.error ? [r.error] : [])];
              if (failures.length > 0) { cfg.emit?.("config_fence.failed", opts.stage, { session_id: sessionId, failures }); if (fenceRunDir) appendFence(fenceRunDir, ...failures.map((text) => ({ k: "failure", text }))); }
            } catch (e) { if (fenceRunDir) appendFence(fenceRunDir, { k: "failure", text: `restore crashed (${e instanceof Error ? e.message.slice(0, 120) : "error"})` }); } // a fence bug never fails the session
            allowOnce = []; // consumed by this session
          }
          let fenceDenied: { what: string; why: string }[] = []; try { fenceDenied = readFileSync(fenceDenyLog, "utf8").split("\n").flatMap((l) => { try { const d = JSON.parse(l) as { path?: unknown }; return typeof d.path === "string" ? [{ what: d.path, why: "config fence" }] : []; } catch { return []; } }); } catch { /* unreadable: none */ }
          if (fenceRunDir) { mergeDenials(fenceRunDir, fenceDenyLog); healRecord(fenceRunDir); } // the ledger is the record: whatever the session did to the run file is undone
          // The CLI invoker writes only to its iteration log, never stdout.
          const log = join(opts.cwd ?? process.cwd(), ".loki", `iteration-${sessionId}.log`);
          const logText = existsSync(log) ? readFileSync(log, "utf8") : ""; const markers = parseMarkers(stdout + logText);
          if (fenceSnap && markers.specConflict) { // E1: a conflict naming a config file allowlists that path for the next session; the receipt shows it and it blocks VERIFIED
            const named = conflictNamed(markers.specConflict, fenceSnap.files.keys(), fenceAllow);
            if (named.length > 0) { allowOnce = named; cfg.emit?.("config_fence.allowlisted", opts.stage, { session_id: sessionId, paths: named }); if (fenceRunDir) appendFence(fenceRunDir, ...named.map((path) => ({ k: "allowlisted", path, session: sessionId }))); }
          }
          const durationS = (Date.now() - start) / 1000, authCause = code === 0 ? null : sdkAuthCause(logText); // FC-AUTH-CAUSE-ONLY-IN-IMPL-LOG: the provider text rides the event so the Reason line can name it
          cfg.emit?.("session.ended", opts.stage, {
            session_id: sessionId, agent_id: seat.agentId, role: seat.role, acts_for: seat.forPerson, exit: exitKind(guard.ok ? code : 1, killed, markers), cause: classifyExitCause(code, killed, killCause ?? undefined), ...(containerRefused.get(child)?.length ? { network_refused: containerRefused.get(child) } : {}), ...((hit) => (hit.length > 0 ? { bounds_hit: hit } : {}))(boundsHit(env[BOUNDS_LOG_ENV])), ...(authCause !== null ? { provider_error: authCause } : {}), ...((line) => (line ? { error_line: line } : {}))(code === 0 || killed || blind ? null : errorLineOf(stderrTail.toString("utf8"), stdout + logText)), duration_s: durationS, ...(killCause === "stalled" ? { reason: "stalled" } : {}), ...(ultra ? ultracodeEnded(readRunning(opts.cwd ?? process.cwd(), opts.iterationId)?.nested, existsSync(resultCostPath(join(opts.cwd ?? process.cwd(), ".loki"), opts.iterationId))) : {}),
          });
          const longest = longestCommands(ranNow, readRunning(opts.cwd ?? process.cwd(), opts.iterationId)?.commands); if (longest.length > 0) cfg.emit?.("session.commands", opts.stage, { session_id: sessionId, commands: longest.map(said) });
          if (outer.sessionEnded.length > 0) { // the outside record of this session: what the proxy logged, what the stream reported, what Loki's guards refused
            const end: SessionEnd = { exit: exitKind(guard.ok ? code : 1, killed, markers), requests: containerRequests.get(child) ?? [], commands: longest.map((c) => ({ tool: c.tool, what: blind ? "" : c.what ?? "", elapsed_s: c.seconds })), denied: [...(guard.ok ? [] : guard.violations.map((v) => ({ what: blind ? "kept away: a session that writes independent tests" : v.detail, why: v.kind }))), ...boundsHit(env[BOUNDS_LOG_ENV]).map((b) => ({ what: b.bound, why: `limit ${b.limit} s reached after ${b.after_s} s` })), ...(blind ? fenceDenied.map((x) => ({ ...x, what: "kept away: a session that writes independent tests" })) : fenceDenied)] };
            for (const f of outer.sessionEnded) { try { f(seat, end, (t, d) => cfg.emit?.(t, opts.stage, d)); } catch { /* a record never fails a session */ } }
          }
          if (blind) keepAway(opts, fenceRunDir, log);
          const psid = readSessionId(opts.cwd ?? process.cwd(), opts.iterationId), ran = sessionEffortFor(opts).effort; if (psid && ran) rememberSessionEffort(psid, ran); // ER-05: what the next resume of this session must keep
          recordCost(cfg, opts, killed ? "killed" : code === 0 ? "completed" : "failed", durationS, stdout + logText);
          untrack();
          resolve({ exit: guard.ok ? code : 1, markers, durationS, killed, ...(dogCause ? { killCause: dogCause } : {}), summary: (stdout + logText).trim().slice(-4096), stderrTail: (guard.ok ? "" : `guard violation: ${guard.violations.map((v) => v.detail).join("; ")}\n`) + stderrTail.toString("utf8") + limitMarkerTail(logText) }); // only provider-written text is classified: child stderr and the SDK error line, never the agent transcript (A-113). The child echoes the provider's in-memory stderr (A-113b); only the claude CLI invoker returns one, since opencode may print session activity on stderr (unmeasured)
        });
      });
    },
  };
}
// Child role: the real provider call, inside the own-process-group child.
export async function sessionChildMain(): Promise<never> {
  const { resolveAdapter } = await import("../runner/providers.ts");
  const provider = (process.env["LOKI_E10_PROVIDER"] ?? "claude") as Parameters<typeof resolveAdapter>[0];
  const iteration = process.env["LOKI_ITERATION"] ?? "0", cwd = process.cwd();
  const adapter = await resolveAdapter(provider);
  const brief = process.env["LOKI_E10_BRIEF_FILE"] ? readFileSync(process.env["LOKI_E10_BRIEF_FILE"], "utf8") : process.env["LOKI_E10_BRIEF"] ?? "";
  const session = await adapter.start(cwd, brief, [], { tier: process.env["LOKI_E10_TIER"] ?? "development", mainLoop: true }, sandboxOfThisProcess());
  let end: Extract<AdapterEvent, { type: "ended" }> | null = null;
  const used: UsageEvent[] = [];
  for await (const e of adapter.events(session)) {
    if (e.type === "usage") used.push(e);
    if (e.type === "ended") end = e;
  }
  const log = join(cwd, ".loki", `iteration-${iteration}.log`);
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, end?.output ?? "");
  if (session.id) writeSessionId(cwd, iteration, { sessionId: session.id });
  if (used.length > 0) writeReportedCost(resultCostPath(join(cwd, ".loki"), iteration), provider, resolveModel(provider), used);
  if (end?.stderr) writeSync(2, neutralizeEngineMarkers(end.stderr)); // the CLI turn's own in-memory stderr, never a file the agent can write
  process.exit(end?.exitCode ?? 1);
}
/** The boundary this session process is in, as its adapter's start() is told it. */
function sandboxOfThisProcess(env: NodeJS.ProcessEnv = process.env): AdapterSandbox {
  if (env[IN_SESSION_CONTAINER_ENV] === "1") return "container";
  const tier = (env["LOKI_E10_PROVIDER"] ?? "claude") === "claude" ? sessionIsolationTier("claude", env) : "process";
  return tier === "process with OS sandbox" ? "os-sandbox" : "process";
}
// cli.ts routes `engine10 session` here (section 11); it exits the process itself.
export const main = sessionChildMain;
