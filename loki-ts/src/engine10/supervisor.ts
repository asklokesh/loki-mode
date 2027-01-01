// Loki 10 supervisor (P0, docs/v10/ENGINE.md sections 5, 6, 10): eval marker first, origin pinned once, worker spawned with withheld tokens; single writer of events.jsonl (seq, hash, tamper refusal) id; post-PR: detached deep verify, then Slack notify.
import { usdText } from "../measures/compute.ts";
import { firstLabelLine, firstRunStep, refusalText, startFirstRunClock } from "../util/first_label.ts";
import { endDeadLooks, endLook } from "../features/visual_evidence.ts";
import { cleanupScratchRecord, cleanupStaleScratches, readExitCleanup } from "../runner/worker_proc.ts";
import { spawnSync } from "node:child_process"; import { currentBranch, restoreBranch } from "../e10ext/stop_restore.ts";
import { createHash, createPublicKey, sign, type Hash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { outer, settleWithin } from "./hooks.ts"; import { traceIdFor, traceIdOfLog } from "../trace/ids.ts"; import { noteCalls } from "../trace/record.ts";
import { diffAgainstBase } from "../util/safe_git.ts"; import { redactEventData } from "../util/redact.ts"; import { deadlineCapS, localBranchNote, parseDurationS, resolveRunCapS, TIME_FLAGS } from "../util/run_cap.ts"; import { safeGit } from "../util/safe_git.ts";
import { taskTitle, terminalWidth } from "../util/term_width.ts"; import { ROLE_FLAG_ENV } from "../util/claude_model.ts";
import { dashboardLink, diffStat, runHead, writeHandoff } from "../util/run_summary.ts";
import { commitUnsealedWork, deepAfterPr, deliverAsDraft, guardedBackstop, validBase } from "../e10ext/commit_filter.ts";
import { kidOf, loadSigningKey, secretPushLine, secretPushRefusal } from "./stages/seal.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"; import { homedir } from "node:os";
import { ISSUE_LABELS_ENV, issueWholeFirst } from "../features/decompose.ts"; import { blindWritersAfterRun, SPLIT_PART_ENV } from "./sizing.ts"; import { MODEL_POLICY_ENV, policyLines, resolveModelPolicy, startSettings } from "../runner/router/policy.ts";
import { permissionPolicyMode } from "../providers/claude_flags.ts"; import { adapterIdentity, containerAsked, HOST_REASON_ENV, parseIsolation } from "../runner/providers.ts";
import { basename, dirname, join, relative, resolve, sep } from "node:path"; import { writeRunState } from "../util/seal_drift.ts";
import { checkInputs, receiptNumbers, resumeModelInputs } from "../util/run_outputs.ts";
import { loadSpecFile, specRequest, specTaskText, type LoadedSpec } from "../util/spec_file.ts";
import { eventsRelPath, githubRepoFromUrl, readOriginUrl, runOriginHost, writeEngineMarker } from "../util/engine_origin.ts";
import { cleanHost, ghHost, loginCommand } from "../util/code_host.ts";
export { eventsRelPath, githubRepoFromUrl, readOriginUrl, writeEngineMarker }; // re-exported: callers and tests import these from here
import { withholdGithubTokens } from "../runner/github_token.ts"; import { closeProcView } from "../util/credential_env.ts"; import { outcomesOn, refreshOutcomes } from "../util/receipt_record.ts"; import { unsignedNote } from "../util/receipt_signer.ts"; import { saidByWorker } from "../runner/crash.ts"; import { ALIVE_BEAT_MS, claimFolder, folderBusyLine, readAliveBeat, RUN_OWNER_ENV, writeAliveBeat, writeRunPid } from "../util/run_pid.ts";
import { writeStandardsStartLines } from "../util/knowledge.ts";
import { EventLog, changeIdFor, changeLinkFromEnv, fold, partialCost, recordChangeEvent, endedCostUsd, summaryCost, readEvents, tail } from "./events.ts"; import { verifiedHeader, verifiedOn } from "./closure.ts";
import { disclosureLine } from "../providers/provider_guard.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { budgetStart, capNote, groupEnv, holdSpend, parseCapUsd, priorSpend, resolveCap, SUBSCRIPTION_NOTE, unenforceableNote, writeBudgetStop } from "../e10ext/budget_cap.ts";
import { fetchIssueToFile } from "./fetch_issue.ts";
import { fetchTrackerIssueToFile, parseTrackerRef } from "../features/tracker_intake.ts";
import { COPY_FAILED_ENV } from "../util/engine_copy.ts";
import { getVersion } from "../version.ts";
import { clearRunControl, readRunControl, readStopOrder, stopWords } from "../util/run_control.ts";
import { costText, currentAttempt, stopDetail, endOfRun, NO_MODEL_COST, EXIT, exitCodeOf, formatHeartbeatLine, formatStageLine, keptLines, longestPartLine, mergeLine, modelsLineOf, notOpenedNote, NOTHING_CHANGED, PR_NOT_OPENED, outcomeOf, preModelTiming, prFailureOf, shownOutcome, spendSoFar, usageLimitOfRun, type Outcome } from "./output.ts"; import { leftLine, readReceiptJson, RESULT_FILE, ADVICE_FILE, type RunResult } from "./hold_labels.ts"; import { spendNow } from "./cost.ts";
import { CandidateView, LiveLine } from "../e10ext/liveline.ts"; import { consoleOn, holdConsoles, LiveConsole } from "../e10ext/console.ts";
import { SAFE_BUN_FLAGS, killGroup, spawnDetached, spawnWorker, ulimitArgv } from "../runner/worker_proc.ts";
import { askQuestions, type AskQuestion, confirmRequested, CONSOLE_ACCEPTANCE_ENV } from "../util/intent_card.ts";
import { assertPreflight, PreflightError } from "./preflight.ts"; import { noteRefusal, noteRefusalFromEvents, noteRunStarted, noteRunSealed, noteRunStop, type PreflightBlocker } from "../util/funnel.ts";
import { multiAgentLine, resolveModel, sessionExecutor } from "./session.ts";
import { cleanTreeId, failedCheckNames, recordFingerprints } from "../util/failure_memory.ts";
import { modelDowngrades } from "../runner/model_downgrades.ts";
import { runIdentity } from "../util/run_identity.ts";
import { usedWithdrawn, withdrawnNote } from "../util/provenance.ts";
import type { PrContext } from "./stages/pr.ts";
import { reachSection, recordReach } from "../ship/change_reach.ts";
import { LABEL_DEFINITION_VERSION, PR_STAGE_EVENTS, type EventEnvelope, type PushEnv, type PushRefusal, type StageName, type Verdict, type WorkStepData, backstopS, BACKSTOP_GRACE_S, budgetsOn, deepCapS, DEFAULT_CAP_S, envCapS, hangSilenceS, issueRunBrief, proveByRunningOn, STAGE_BUDGETS, WORK_ROAD_ENV } from "./types.ts";
import { baseLine, finishRunBranch, prBasePlan, worktreeCommand } from "../util/base_guard.ts";
import { identityLine, noticeOf, outcomeData, policyGate, prGate, ranUnder, resultFrom, resultOfRun, runBaseOverride, settleResult, summaryCache, summaryTokens, type PolicyGate } from "../util/run_outputs.ts";

export { backstopS, BACKSTOP_GRACE_S }; // re-exported: callers import the backstop math from here, its home before r4
import { createStuckWatch, stuckMinutes } from "../util/slack_events.ts"; import { agentModelVar, isProtocolProvider, LOOP_PROVIDER, VALID_PROVIDERS } from "../runner/types.ts";
import { encodeEstimate, quotedLine, sizedQuoteLine } from "../runner/router/cost_preview.ts";
export const START_LINE = "Loki 10 engine";
export const TAMPER_NOT_PROVEN = "event log modified outside the engine";
async function slackEvent(...a: Parameters<typeof import("../util/slack_events.ts").notifyEvent>): Promise<void> { try { await (await import("../util/slack_events.ts")).notifyEvent(...a); } catch { /* best-effort */ } }
const SUPERVISOR_ONLY = new Set(["watchdog.silent", "run.started", "run.completed", "tamper.detected", "run.resumed", "pr.opened", "log.sealed", "deep.started", "policy.decided", "approval.recorded", "deploy.recorded", "change.linked", "work.step", "outcome", "model.call", "act.intent", "act.result"]); // types only the supervisor may write; same types from the worker are dropped
/** WATCHDOG (LOKI_E10_WATCHDOG_SILENT_S, default 120; 0 turns it off): after this many seconds with no worker event, the supervisor records one watchdog.silent
 *  event, and another each further interval of silence, with the last stage and event type and the names (executable basenames, never arguments) of every
 *  process under the supervisor. A silence the worker's own heartbeats cannot report (a step outside any session, or a blocked event loop) then names its step. */
export const watchdogSilentS = (env: NodeJS.ProcessEnv = process.env): number => { const raw = (env["LOKI_E10_WATCHDOG_SILENT_S"] ?? "").trim(); if (raw === "") return 120; const v = Number(raw); return Number.isFinite(v) && v >= 0 ? v : 120; };
export function silenceWatch(intervalS: number, startMs: number): { event: (stage: string | null, type: string, nowMs: number) => void; due: (nowMs: number) => { stage: string | null; lastType: string; silentS: number } | null } {
  let last = startMs, stage: string | null = null, lastType = "run.started", next = startMs + intervalS * 1000;
  return {
    event: (st, ty, now) => { last = now; next = now + intervalS * 1000; if (st) stage = st; lastType = ty; },
    due: (now) => { if (intervalS <= 0 || now < next) return null; next = now + intervalS * 1000; return { stage, lastType, silentS: Math.round((now - last) / 1000) }; },
  };
}
/** Executable basenames of every process under `rootPid` (ps pid, ppid and comm only: no argument ever leaves the process table), at most 40. Empty on any error. */
export function descendantNames(rootPid: number): string[] {
  try {
    const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5000 }).stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!.trim().split("/").pop() ?? "" }));
    const out: string[] = []; let frontier = [rootPid];
    for (let depth = 0; frontier.length && depth < 12; depth++) { const kids = rows.filter((r) => frontier.includes(r.ppid)); out.push(...kids.map((k) => k.name)); frontier = kids.map((k) => k.pid); }
    return out.slice(0, 40);
  } catch { return []; }
}
/** The poster's argv from the deep worker's: the same runtime and CLI, subcommand deep-post, then run id, the worker pid and the pinned origin. Null when the worker argv has no deep-worker subcommand. */
export function deepPostArgv(deepArgv: readonly string[], origin: string, pid: number): string[] | null {
  const k = deepArgv.indexOf("deep-worker"), runId = k >= 0 ? deepArgv[k + 1] : undefined;
  return k > 0 && runId ? [...deepArgv.slice(0, k), "deep-post", runId, String(pid), origin] : null;
}
/** E-48 + DEEP-POST: starts the last check, detached: the deep worker (withheld credentials) and, beside it, the process that waits for it and settles the
 *  run's result with the supervisor's own env. Both or neither: a worker nobody waits for is stopped at once, so a result never waits for a check that will
 *  not end it. deep.started is recorded for the worker, then for the other (last, so deepPid follows the process that ends last). Returns why it could not
 *  start, or null. */
export function spawnDeep(deepArgv: readonly string[], origin: string, o: { workerEnv: NodeJS.ProcessEnv; env: NodeJS.ProcessEnv; repoDir: string; append: (e: { type: string; data: Record<string, unknown> }) => void; spawn?: typeof spawnDetached; kill?: typeof killGroup }): string | null {
  const spawn = o.spawn ?? spawnDetached; let argv: string[]; try { argv = ulimitArgv([...deepArgv, origin], o.workerEnv); } catch (e) { return (e as Error).message; }
  const pid = spawn(argv[0]!, argv.slice(1), { cwd: o.repoDir, env: o.workerEnv }); if (!pid) return "its process did not start";
  const pArgv = deepPostArgv(deepArgv, origin, pid), ppid = pArgv ? spawn(pArgv[0]!, pArgv.slice(1), { cwd: o.repoDir, env: o.env }) : null;
  if (!ppid) { (o.kill ?? killGroup)(pid, "SIGKILL"); return "the process that waits for its result did not start"; }
  o.append({ type: "deep.started", data: { pid } }); o.append({ type: "deep.started", data: { pid: ppid, poster: true } });
  return null;
}
const VERDICTS = new Set<string>(["VERIFIED", "NOT_PROVEN", "ALREADY_SATISFIED", "SPEC_CONFLICT", "FAILED"]);
const SESSION_EXITS = new Set(["done", "already_done", "spec_conflict", "killed", "error"]);
export const BACKSTOP_NOT_PROVEN = "worker killed by the supervisor backstop (cap minus grace)";
export const HANG_NOT_PROVEN = "worker stopped by the supervisor: no event and no running process for the hang window (LOKI_E10_HANG_SILENCE_S)", HANG_SEALED_NOTE = "the worker made no progress (no event and no running process for the hang window) and was stopped; the current tree was sealed by a seal pass";
export const BACKSTOP_SEALED_NOTE = "time ran out: the worker was stopped at its time limit and the current tree was sealed by a seal pass";
export const backstopSealOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_BACKSTOP_SEAL"] ?? "").trim());
export const BACKSTOP_SEAL_MAX_MS = 45_000, BACKSTOP_SEAL_MIN_MS = 10_000, BACKSTOP_SEAL_MARGIN_S = 25; // the deadline margin is 30 s (util/run_cap.ts DEADLINE_MARGIN_S): stay 5 s inside it

const isRev = (r: unknown): boolean => typeof r === "object" && r !== null && Number.isInteger((r as { rev?: unknown }).rev) && nonNegNum((r as { at?: unknown }).at);
const nonNegNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
function dataOk(type: string, d: Record<string, unknown>): boolean { // per-type data checks for events the supervisor itself acts on (section 7 table)
  if (type === "session.ended") {
    return typeof d.session_id === "string" && SESSION_EXITS.has(d.exit as string) && nonNegNum(d.duration_s);
  }
  if (type === "stage.started" && d.start_ms !== undefined) return nonNegNum(d.start_ms) && (d.start_ms as number) <= Date.now() + 1000; // P12-07d: a forged far-future Wall start is dropped
  if (type === "intent.revised") return Array.isArray(d.revisions) && d.revisions.every(isRev);
  if (type === "cost") return typeof d.session_id === "string" && (d.usd === null || nonNegNum(d.usd));
  return true;
}
export interface PrOutcome { url: string | null; draft: boolean; existing: boolean | null; notProven?: string[]; refused?: PushRefusal /* PUSH-SCAN: the scan before the push matched a secret */; policy?: Record<string, unknown> } // local types (not in types.ts): the PR hook E-11 (stages/pr.ts) plugs into, and the result; policy is the PR gate's decision record, appended as policy.decided
export type PrStep = (p: {
  env: NodeJS.ProcessEnv; // the supervisor's own credentialed env (read-only by contract)
  pushEnv: PushEnv; // origin pin from memory, never from the log
  recordAct?: (type: string, data: Record<string, unknown>) => void; // the events of the pull request stage (PR_STAGE_EVENTS), written by the supervisor
  recordScan?: (check: Record<string, unknown>) => void; // PUSH-SCAN: the pr stage hands over the security scan it ran on the pushed commit, recorded as a test.result of stage pr
  runId: string; repoDir: string; verdict: Verdict;
  notProven: string[]; // accumulated so far (backstop/tamper included): the only place the PR body learns why when a killed worker never sealed a receipt
}) => Promise<PrOutcome | null>;
export type StatusStep = (r?: RunResult) => Promise<{ argv: string[]; ok: boolean; skipped?: boolean } | null>; // FV-gh-steer-3: upserts the one comment Loki keeps on the issue: that it is working, or the result
export interface SupervisorOptions {
  /** Private assignment provenance, removed from the process environment at CLI intake. */
  localHubOriginItem?: string;
  runId: string;
  repoDir: string;
  workerArgv: string[]; // argv of the worker process, e.g. [bun, cli, "engine10", "worker", ...] (wired by E-12)
  env?: NodeJS.ProcessEnv; // defaults to process.env; never mutated
  started?: Record<string, unknown>; // extra run.started data (task_source, provider, model, issue_ref, ...)
  pr?: PrStep; deepArgv?: string[]; // pr absent means no PR; deepArgv absent means no detached deep verify after pr.opened
  status?: StatusStep; // issue runs: the one comment on the issue
  capCeilingS?: number; // FC-21b: the backstop is set here (the most the worker's resized cap can reach), not at the initial cap
  capS?: number; // global cap in seconds (default LOKI_E10_CAP_S, else DEFAULT_CAP_S); the backstop fires at cap minus grace
  graceS?: number; // default BACKSTOP_GRACE_S
  restoreBranch?: string | null; // P12-07i: the user's branch before a resume checkout, restored on stop instead of the run branch
  talks?: boolean; // a person reads along (not --json, not --quiet): the one-time hints and the quote of the run's size are printed
  noPrReason?: string; // #801: why pr is absent when Loki turned pull requests off itself (gh not signed in); the rungs event records it instead of "no pull request was asked for"
  work?: WorkStepData | null; // what the start decided over the work record, recorded as work.step
  resume?: boolean; // P12-07i: re-enter an interrupted run: appends run.resumed instead of run.started and tells the worker to restore settled stages
}
export interface SupervisorResult {
  verdict: Verdict;
  outcome: Outcome; stop: string | null; receiptSha: string | null; // A-110: the ladder input and the --json fields
  result: RunResult; // what every surface prints (hold_labels.ts)
  tampered: boolean;
  notProven: string[];
  prUrl: string | null; prDraft: boolean; // prDraft: as the pr step opened it, so a VERIFIED run whose push step held it (an unfinished secret scan, a merge hold) is not shown as ready
  workerExit: number | null;
}
export class SupervisorLog { // single writer with a running sha256 of the bytes it appended
  private readonly log: EventLog;
  private readonly hash: Hash;
  tampered = false;
  constructor(readonly path: string, private readonly runId: string) {
    this.log = new EventLog(path, runId);
    this.hash = createHash("sha256"); // seed AFTER construction: EventLog may truncate a torn last line
    try { this.hash.update(readFileSync(path)); } catch { /* new file */ }
  }
  append(type: string, stage: StageName | null, data: Record<string, unknown>): EventEnvelope {
    const e = this.log.append(type, stage, redactEventData(type, data) as Record<string, unknown>); // EL-FC08b: redact before the line is written, hashed and sealed, so the CP hashes the same bytes; seal crypto fields are exempt by type
    this.hash.update(JSON.stringify(e) + "\n");
    for (const f of outer.appended) { try { f(e, dirname(this.path)); } catch { /* never fails a run */ } }
    return e;
  }
  ingest(line: string): EventEnvelope | null { // validates one untrusted worker stdout line; returns the appended event or null when dropped
    let x: unknown;
    try { x = JSON.parse(line); } catch { return null; }
    if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
    const { type, stage, data } = x as Record<string, unknown>;
    if (typeof type !== "string" || type === "" || SUPERVISOR_ONLY.has(type)) return null;
    if (stage !== null && (typeof stage !== "string" || !Object.hasOwn(STAGE_BUDGETS, stage))) return null;
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    if (!dataOk(type, data as Record<string, unknown>)) return null;
    const e = this.append(type, stage as StageName | null, data as Record<string, unknown>);
    if (type === "session.ended") this.verify();
    return e;
  }
  sealLog(resumableStop = false): void { // A-117: a first stop can precede any receipt. Use the normal local signer now so the next run can verify this checkpoint.
    const key = loadSigningKey(resumableStop);
    if (!key) return;
    const sha = this.hash.copy().digest("hex");
    this.append("log.sealed", null, { kid: kidOf(createPublicKey(key)), events_sha256: sha, tampered: this.tampered, sig: sign(null, Buffer.from(`${sha}:${this.tampered}`), key).toString("base64url") });
  }
  receiptSha: string | null = null; state(s: "open" | "closed", outcome?: string): void { writeRunState(dirname(this.path), this.runId, { state: s, tampered: this.tampered, receipt_sha256: this.receiptSha, outcome }); } // run.state.json: the supervisor's integrity verdict, outside the truncatable log tail
  checkpoint(sha: unknown): void { this.receiptSha = typeof sha === "string" ? sha : null; this.verify(); this.sealLog(); this.state("open"); } // right after receipt.sealed: a signed log.sealed carrying the tamper flag, so a publish resume trusts nothing past it and a cut tail cannot turn a tampered run into a clean one
  verify(): boolean { // re-hashes the file; on mismatch (once) emits tamper.detected; returns true when intact
    if (this.tampered) return false;
    const expected = this.hash.copy().digest("hex");
    let actual = "";
    try { actual = createHash("sha256").update(readFileSync(this.path)).digest("hex"); } catch { /* deleted */ }
    if (actual === expected) return true;
    this.tampered = true;
    this.append("tamper.detected", null, { expected_sha256: expected, actual_sha256: actual }); this.state("closed", "TAMPERED");
    return false;
  }
}
/** P12-07l: the worker cap env. A deep worker reads the same cap env as fast, never a stale user value; a sized (fast) run also pins or clears the fixed-cap marker. */
export function applyCapEnv(env: NodeJS.ProcessEnv, capS: number, sized: { fixedS?: number } | null): void {
  if (!Number.isFinite(capS)) { delete env.LOKI_E10_CAP_S; delete env.LOKI_E10_CAP_FIXED_S; return; } // NO-DEFAULT-BUDGET: no time limit reaches the worker as an unset cap, never "Infinity"
  env.LOKI_E10_CAP_S = String(capS);
  if (sized) { if (sized.fixedS) env.LOKI_E10_CAP_FIXED_S = String(sized.fixedS); else delete env.LOKI_E10_CAP_FIXED_S; }
}
export async function runSupervisor(opts: SupervisorOptions): Promise<SupervisorResult> {
  const t0 = Date.now();
  const startedProvider = opts.started?.["provider"]; // E-36: provider read off opts.started, not a dedicated field (main(), below, is the only populater)
  const env = opts.env ?? process.env;
  try { for (const sc of cleanupStaleScratches(join(opts.repoDir, ".loki"))) if (sc.stopped.length) process.stderr.write(`loki: stopped ${sc.stopped.length} process(es) an earlier run left (${sc.stopped.map((x) => x.pid).join(", ")}), by ownership\n`); } catch { /* never blocks a run */ } // Q1 SCRATCH-OWNED: a record whose worker is gone
  try { endDeadLooks(join(opts.repoDir, ".loki", "runs")); } catch { /* never blocks a run */ } // a run that was killed while it looked at the pages
  await assertPreflight({ repoDir: opts.repoDir, provider: typeof startedProvider === "string" ? startedProvider : "claude", pr: opts.pr !== undefined, env, runDir: join(opts.repoDir, ".loki", "runs", opts.runId), noAsk: !opts.talks });
  writeEngineMarker(opts.repoDir, opts.runId); // first: a failing run still leaves it
  const origin = readOriginUrl(opts.repoDir); const rmRunPid = writeRunPid(join(opts.repoDir, ".loki", "runs", opts.runId), opts.runId, process.pid, process.argv, opts.repoDir); process.once("exit", rmRunPid); // origin pinned once, before any provider runs; CPE-09 run.pid for Control Plane Stop, removed on every exit path
  // LOKI_GITHUB_ACCESS=repo: refused here, before any money is set aside. A reach the host does not state is not refused.
  { const { codeHostAccess, repoAccessRequired, NARROW_HOW } = await import("../runner/github_token.ts"), here = githubRepoFromUrl(origin);
    if (repoAccessRequired(env) && here) {
      const access = codeHostAccess(here, (a) => { const r = spawnSync("gh", a, { cwd: opts.repoDir, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: r.stderr ?? "" }; });
      if (!access) throw new PreflightError(`LOKI_GITHUB_ACCESS=repo is set and how far the sign-in reaches could not be read for ${here}.`);
      if (access.wider.length) throw new PreflightError(`The code host sign-in reaches further than ${here} (${access.wider.join("; ")}). ${NARROW_HOW}`);
    } }
  // the spend cap: set aside after every refusal, before any session; after run.pid, so `loki stop` reaches a run that waits for it
  { const runDir = join(opts.repoDir, ".loki", "runs", opts.runId);
    if (opts.resume) await (await import("../e10ext/ship_hook.ts")).shipOnce(opts.repoDir, join(opts.repoDir, eventsRelPath(opts.runId)), env); // the Hub hears of the earlier end first
    const held = await holdSpend(opts.repoDir, opts.runId, env, { cancelled: () => readRunControl(runDir, env) === "cancel" }); if (held !== null) throw new PreflightError(held); }
  const log = new SupervisorLog(join(opts.repoDir, eventsRelPath(opts.runId)), opts.runId);
  // P0: a caller-built env (tests pass a minimal one) that omits LOKI_CONTROL inherits the process-level off switch the test preload sets.
  if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") void import("../e10ext/ship_hook.ts").then((m) => m.startShip(opts.repoDir, log.path, env)).catch(() => {}); // CP-02: D56 shipper, off with LOKI_CONTROL=0
  let stopKeeping = (): void => {}; if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") void import("../commands/control.ts").then((m) => { stopKeeping = m.startKeeping(env, opts.repoDir); }).catch(() => {}); // #743: the dashboard comes up with the run and is revived while it lives (refused for tests, temp repos, throwaway installs)
  const aliveDir = join(opts.repoDir, ".loki", "runs", opts.runId), lastAlive = opts.resume ? readAliveBeat(aliveDir) : null; // P12-07n: read before the first fresh beat overwrites it
  // Slugs can coincide on different hosts. Bind queued evidence to the actual
  // remote and shipping source before a worker or checkout can change them.
  const queueOrigin = !opts.resume && env.LOKI_STARTED_BY?.startsWith("queue:") && origin
    ? (await import("../util/repo_record.ts")).parseRemote(origin) : null;
  const source = queueOrigin ? (await import("../../../packages/control-plane/src/shipper/ship.ts")).runSource(aliveDir, opts.repoDir) : null;
  const originRepo = githubRepoFromUrl(origin), issueRefStarted = opts.started?.["issue_ref"];
  const by = env.LOKI_STARTED_BY ?? "";
  const queueStart = /^queue:(q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(by);
  const assignedHere = !!queueStart && opts.localHubOriginItem === queueStart[1];
  const localHubMarker = by.startsWith("hub:") ? env.LOKI_CONTROL_HUB_URL
    : env.LOKI_QUEUE === "control" && queueStart ? env.LOKI_CONTROL_URL : undefined;
  let originHost: string | null = null;
  if (!opts.resume && (localHubMarker || assignedHere) && (env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") {
    const { isLoopbackHttp } = await import("../../../packages/control-plane/src/shipper/discover.ts");
    if ((!localHubMarker || isLoopbackHttp(localHubMarker)) &&
        (!env.LOKI_CONTROL_URL || isLoopbackHttp(env.LOKI_CONTROL_URL)) &&
        (!env.LOKI_CONTROL_HUB_URL || isLoopbackHttp(env.LOKI_CONTROL_HUB_URL)))
      originHost = runOriginHost(opts.repoDir, origin, originRepo);
  }
  const workerEnv: NodeJS.ProcessEnv = { ...env }; withholdGithubTokens(workerEnv); delete workerEnv["LOKI_OPENED_PRS_FILE"]; /* a session, of a resumed run too, never adds a pull request to the ones this start follows */ // withholdGithubTokens mutates its argument: always a copy, never env itself
  for (const k of outer.outerOnlyEnv) delete workerEnv[k]; // only this process sends a trace: the worker, and so the checks it runs from the changed repository, never hold the collector's address or login
  workerEnv["PYTHONDONTWRITEBYTECODE"] = "1"; // builder, prover, checks and proof scripts write no bytecode cache, as the base-worktree runs already do not
  delete workerEnv["LOKI_CONTROL_TOKEN"]; // #955: a session could read what the worker was started with. A run whose sessions have a wall asks the Hub which hosts are allowed, so its worker gets the token over a pipe (holdHubToken)
  delete workerEnv["LOKI_LOCAL_HUB_RUN_ORIGIN"];
  const hubToken = env["LOKI_CONTROL_TOKEN"], handed = hubToken && sessionExecutor(env, typeof startedProvider === "string" ? startedProvider : "claude") !== "process" ? { LOKI_CONTROL_TOKEN: hubToken } : null;
  await closeProcView(); // this process holds the GitHub token and the Hub's: no session of the run may read them from its /proc entry
  if (opts.resume) for (const f of [RESULT_FILE, "receipt-addendum-1.json", ADVICE_FILE, "estate-reach.json"]) rmSync(join(aliveDir, f), { force: true }); // what the earlier end said is over: the run goes on, and its new end says it again
  // ONE VERSION PER RUN: each part names the version that does it; a resume by another one than the run began with says so.
  const began = opts.resume ? opts.started?.["loki_version"] : undefined, otherVersion = typeof began === "string" && began !== getVersion() ? began : null, unkept = env[COPY_FAILED_ENV] ?? process.env[COPY_FAILED_ENV];
  const { engine_note: _note, began_on_version: _began, origin_host: _host, ...carried } = opts.started ?? {}; // origin_host comes only from the original checkout
  if (otherVersion) process.stderr.write(`loki: this run began on Loki ${otherVersion} and goes on with ${getVersion()}\n`);
  const priorEvents = opts.resume ? readEvents(log.path) : [], priorAttempt = currentAttempt(priorEvents);
  log.append(opts.resume ? "run.resumed" : "run.started", null, { ...carried, loki_version: getVersion(), ...(otherVersion ? { began_on_version: otherVersion } : {}), ...(unkept ? { engine_note: `this run uses the installed files, a kept copy could not be made (${unkept}): installing another version while it works would mix the two` } : {}), ...ranUnder(opts.repoDir, typeof startedProvider === "string" ? startedProvider : "claude", workerEnv, typeof opts.started?.["model"] === "string" ? opts.started["model"] : undefined), ...(opts.resume ? { phase: "stage", ...(lastAlive ? { last_alive_ts: new Date(lastAlive).toISOString() } : {}) } : ((b) => (b ? { start_branch: b } : {}))(currentBranch(opts.repoDir))), origin_repo: originRepo,
    ...(priorAttempt.length && !priorAttempt.some(e => e.type === "run.completed") ? { previous_stop: stopDetail(priorAttempt, "missing_completion") } : {}),
    ...(queueOrigin ? { queue_repo: queueOrigin.key, queue_source: source } : {}),
    ...(originHost ? { origin_host: originHost } : {}),
    ...{ trace_id: opts.resume ? (traceIdOfLog(priorEvents) ?? traceIdFor(process.env, opts.runId)) : traceIdFor(process.env, opts.runId) }, // always: every run has a trace id, collector or not; a resume reads the first line's, never works it out again
    ...(opts.resume ? {} : { change_id: changeIdFor({ env, issueRef: typeof issueRefStarted === "string" ? issueRefStarted : null, originRepo, runId: opts.runId }) }), // A1 CHANGE GRAPH: the Change this run belongs to (run.started only; a resume keeps the first)
  });
  noteRunStarted(opts.repoDir, opts.runId);
  if (!opts.resume && env.LOKI_CHANGE_LINK) { // D2: an outside reference the starter named (the trigger server's incident), recorded by the supervisor inside the signed prefix; invalid is one stderr line, never a failed start
    try { const l = changeLinkFromEnv(env.LOKI_CHANGE_LINK); if (typeof l === "string") process.stderr.write(`loki: ignoring LOKI_CHANGE_LINK (${l})\n`); else recordChangeEvent(log, "change.linked", l); } catch { /* never fails a start */ }
  }
  if (opts.work) log.append("work.step", null, { ...opts.work });
  const rungsP = opts.resume || (env.LOKI_E10_RUNGS ?? process.env.LOKI_E10_RUNGS) === "0" ? Promise.resolve(null) : !opts.pr ? import("../e10ext/rungs.ts").then((m) => m.noPrRungs(origin, process.env["GH_HOST"], opts.noPrReason)).catch(() => null) /* TRIAGE: a run that opens no pull request never pushes: L0 recorded, no gh call, no push probe, no line */ : import("../e10ext/rungs.ts").then(async (m) => { const r = await m.probeRungs(opts.repoDir, { ...process.env }); const l = m.rungsStartLine(r); if (l) process.stderr.write(`${l}\n`); return r; }).catch(() => null); // RUNGS (ADR-0007 capability ladder): no model call, bounded, never fails a run; recorded once before run.completed so the event never lands after the seal; LOKI_E10_RUNGS=0 skips it
  if (!opts.resume) void import("../integrations/writeback.ts").then((m) => m.writeBack({ phase: "started", verdict: "", prUrl: null, receiptSha256: null, task: "" }, env)); // P12-18: opt-in tracker "started" comment + transition, never throws
  if (opts.resume) { log.verify(); log.sealLog(); } // resume checkpoint: signs the log up to and including run.resumed, so a hard kill of the resumed part stays resumable from here
  const stuck = createStuckWatch(stuckMinutes(env), Date.now(), (f) => { // PG-24: one alert per silence, stderr always, Slack when configured
    process.stderr.write(`loki: no event for ${stuckMinutes(env)} min; last stage ${f.stage} at ${f.lastEventAt}; ${f.action}\n`); void slackEvent(env, "stuck", f); });
  const quiet = silenceWatch(watchdogSilentS(env), Date.now()); // WATCHDOG (dev4 gitoxide: 854 s inside implement with no event at all): a recorded event per silence, naming the processes running then
  writeAliveBeat(aliveDir); const beat = setInterval(() => { writeAliveBeat(aliveDir); if (asking) return; /* a run waiting on a person's answer is neither stuck nor silent */ stuck.tick(Date.now()); const w = quiet.due(Date.now()); if (w) log.append("watchdog.silent", w.stage as StageName, { silent_s: w.silentS, last_event: w.lastType, processes: descendantNames(process.pid) }); }, ALIVE_BEAT_MS); beat.unref(); // cheap heartbeat for quiet stages (a long verify emits no events)
  if (opts.resume) workerEnv.LOKI_E10_RESUME = "1";
  if (opts.started?.["road"] === "work") workerEnv[WORK_ROAD_ENV] = "1"; else delete workerEnv[WORK_ROAD_ENV]; // RW-02 ONE ROAD: every worker of a run, a resumed one included (its started data is the first run.started), reads the road the run was started on
  // RELEASE A ASK ONCE: the worker has no terminal; only the supervisor can ask. A person is present when stdin and stdout are a terminal, unless they opted out
  // (LOKI_E10_INTAKE_ASK=0, or LOKI_E10_ASSUME=1: proceed on the recorded defaults). The understand questions and LOKI_CONFIRM consent both go through it.
  workerEnv.LOKI_INTENT_TTY = process.stdin.isTTY === true && process.stdout.isTTY === true && env.LOKI_E10_INTAKE_ASK !== "0" && env.LOKI_E10_ASSUME !== "1" ? "1" : "0";
  if ((globalThis as Record<symbol, unknown>)[Symbol.for("loki.consoleOwnsTerminal")] === true) workerEnv[CONSOLE_ACCEPTANCE_ENV] = "1"; else delete workerEnv[CONSOLE_ACCEPTANCE_ENV]; // #765: the live console lists the issue's acceptance lines, so the worker's card does not print them a second time; an inherited value never decides
  const capS = opts.capS ?? envCapS(env.LOKI_E10_CAP_S) ?? (budgetsOn(env) ? DEFAULT_CAP_S : Infinity); // NO-DEFAULT-BUDGET: no user limit, no cap
  const ceilingS = Math.max(capS, opts.capCeilingS ?? capS);
  const backstopMs = backstopS(ceilingS, opts.graceS ?? BACKSTOP_GRACE_S) * 1000; // hard SIGKILL safety net for a stage blocking past the worker's own soft cap (Infinity: never armed)
  const escalateMs = Number.isFinite(ceilingS) ? Math.max(0, Math.min(2000, ceilingS * 1000 - backstopMs)) : 2000; // SIGTERM->SIGKILL clamped so a trapping worker cannot outlive the cap
  let lastEventMs = Date.now(), asking = false, askedMs = 0, askStartMs = 0; const heldMs = (): number => askedMs + (asking ? Date.now() - askStartMs : 0); const hang = Number.isFinite(ceilingS) ? undefined : { silenceS: hangSilenceS(env), lastEventMs: () => (asking ? Date.now() : lastEventMs) }; // NO-DEFAULT-BUDGET: with no backstop, a worker silent this long with no process of its own is hung; a worker waiting for the person's answer is not
  let sealed: Record<string, unknown> | null = null; const origBranch = opts.restoreBranch !== undefined ? opts.restoreBranch : currentBranch(opts.repoDir), sessionGroups = new Set<number>(); // session children are detached (own group), so the worker's group kill misses them
  let keepHintSaid = false;
  const onWorkerLine = (line: string): void => {
    const e = log.ingest(line); if (e) { lastEventMs = Date.now(); stuck.event(String(e.stage ?? "unknown"), Date.now()); quiet.event(e.stage ?? null, e.type, Date.now()); }
    const hint = e?.type === "session.started" ? (e.data as Record<string, unknown> | undefined)?.["secrets_hint"] : undefined; // SESSION-KEEP: once per run, on stderr, never under --json or --quiet
    if (typeof hint === "string" && !keepHintSaid && opts.talks) { keepHintSaid = true; process.stderr.write(`loki: ${hint}\n`); }
    if ((e?.type === "session.started" || e?.type === "app.started") && typeof e.data.pgid === "number") sessionGroups.add(e.data.pgid); if (e?.type === "receipt.sealed") { sealed = e.data; log.checkpoint(e.data["receipt_sha256"]); }
    if (e?.type === "variant" && opts.talks && e.data.checks_only !== true) { const sl = sizedQuoteLine(env.LOKI_E10_COST_ESTIMATE, e.data.size, Number(opts.started?.["max_cost_usd"]) || 0); if (sl) process.stdout.write(`${sl}\n`); } // the one quote of the run, once its size is known
    if (e?.type === "variant" && e.data.intent_question === true && Array.isArray(e.data.questions) && workerEnv.LOKI_INTENT_TTY === "1" && !asking) {
      asking = true; askStartMs = Date.now(); holdConsoles(true); void askQuestions(e.data.questions as AskQuestion[], join(opts.repoDir, ".loki", "runs", opts.runId)).catch(() => { /* the worker keeps waiting; a cancel stops it */ }).finally(() => { askedMs += Date.now() - askStartMs; asking = false; lastEventMs = Date.now(); holdConsoles(false); });
    }
  };
  if (opts.pr && outcomesOn(env)) { // what became of earlier pull requests, read here because the build session that is told it has no GitHub login
    const ev = readEvents(log.path), first = ev.find((e) => e.type === "run.started")?.data; if (first?.["issue_ref"] && !ev.some((e) => e.type === "stage.completed" && e.stage === "implement")) await refreshOutcomes(opts.repoDir, { env });
  }
  let workerStopped = false;
  let worker = await spawnWorker(opts.workerArgv, workerEnv, opts.repoDir, backstopMs, escalateMs, onWorkerLine, hang, (stopped) => { for (const g of sessionGroups) killGroup(g, "SIGKILL"); workerStopped = stopped; if (stopped && !(backstopSealOn(env) && !sealed)) restoreBranch(opts.repoDir, origBranch); }, heldMs, handed).finally(() => clearInterval(beat)); // BACKSTOP-SEAL: a kill with no receipt keeps the tree on the run branch for the seal pass
  endLook(join(opts.repoDir, ".loki", "runs", opts.runId)); // a worker stopped in the middle of a look
  { const rdir = join(opts.repoDir, ".loki", "runs", opts.runId), own = cleanupScratchRecord(rdir), sc = own ?? readExitCleanup(rdir); if (sc && (sc.stopped.length || sc.left.length)) log.append("scratch.cleanup", null, { when: own ? "after the worker exited" : "at the worker's exit", stopped: sc.stopped, left: sc.left, removed: sc.removed, ...(sc.kept ? { kept: sc.kept } : {}) }); } // Q1 SCRATCH-OWNED: a worker stopped by a signal or the backstop never ran its own cleanup
  // BACKSTOP-SEAL (dev4 gitoxide on 11.141.5: the worker's own soft cap never fired, the backstop killed it at 1141 s and no receipt existed): a worker killed by the
  // backstop before it sealed gets one seal pass. A fresh worker resumes from the durable log with only commit and seal (LOKI_E10_SEAL_ONLY), seals the current tree as
  // NOT PROVEN "time ran out", and is itself bounded so the whole run still ends inside the ceiling plus the deadline margin. Off with LOKI_E10_BACKSTOP_SEAL=0.
  let sealPass = false;
  const stoppedAtBoundary = worker.killed && currentAttempt(readEvents(log.path)).some((e) => e.type === "cancel_effective"); // read before a seal pass starts a new attempt
  if (worker.killed && !sealed && !worker.cancelled && backstopSealOn(env)) {
    const leftMs = Math.min(BACKSTOP_SEAL_MAX_MS, t0 + heldMs() + (ceilingS + BACKSTOP_SEAL_MARGIN_S) * 1000 - Date.now());
    if (leftMs >= BACKSTOP_SEAL_MIN_MS) {
      sealPass = true; process.stderr.write(`loki: the backstop stopped the worker before it sealed; sealing the current tree (up to ${Math.round(leftMs / 1000)} s)\n`);
      try { const runBr = `loki/${opts.runId}`; if (currentBranch(opts.repoDir) !== runBr) safeGit(opts.repoDir, ["checkout", runBr], { stdio: "ignore" }); } catch { /* the seal pass seals whatever tree is checked out */ }
      log.sealLog();
      const sealed2 = await spawnWorker(opts.workerArgv, { ...workerEnv, LOKI_E10_RESUME: "1", LOKI_E10_SEAL_ONLY: "1" }, opts.repoDir, leftMs, escalateMs, onWorkerLine, undefined, () => { for (const g of sessionGroups) killGroup(g, "SIGKILL"); });
      if (sealed) worker = { ...sealed2, killed: true };
    }
  }
  if (containerAsked(workerEnv)) (await import("../runner/container_check.ts")).sweepRunContainers(opts.runId); // a check or a session whose docker client was killed outright leaves its container behind
  if (workerStopped && backstopSealOn(env)) restoreBranch(opts.repoDir, origBranch); // the restore the stop handler deferred for the seal pass; a rejected spawn also stops the beat
  const workerExit = worker.killed && !(sealPass && sealed) ? null : worker.code; saidByWorker(worker.code);
  const sealedData = sealed as Record<string, unknown> | null;
  // No receipt and the worker did not say why (a signal, an exit it did not choose): what the operating system says ends the record, so the ending names it.
  if (!sealedData && !worker.killed && !worker.cancelled && worker.code !== 0 && !currentAttempt(readEvents(log.path)).some((e) => e.type === "engine.ended"))
    log.append("engine.ended", null, { why: worker.signal ? `the engine process was ended by ${worker.signal}` : `the engine process left with exit code ${worker.code ?? "unknown"}` });
  const v = sealedData?.verdict;
  const receiptVerdict = workerExit === 0 && typeof v === "string" && VERDICTS.has(v), verdict: Verdict = receiptVerdict ? (v as Verdict) : "FAILED"; // FC-21b (3): a sealed receipt is the one source of truth for the outcome
  const notProven = Array.isArray(sealedData?.not_proven) ? (sealedData.not_proven as unknown[]).map(String) : [];
  if (worker.killed) notProven.push(worker.hung ? (sealPass && sealed ? HANG_SEALED_NOTE : HANG_NOT_PROVEN) : sealPass && sealed ? BACKSTOP_SEALED_NOTE : BACKSTOP_NOT_PROVEN);/* NO-DEFAULT-BUDGET: a hung worker is named as hung */ const ev0 = readEvents(log.path), usage = worker.cancelled ? null : usageLimitOfRun(ev0); // USAGE-LIMIT: a session hit a provider usage limit; the run closes as a resumable stop, never sealed FAILED
  const cancelled: string | null = worker.cancelled ?? (stoppedAtBoundary || currentAttempt(ev0).some((e) => e.type === "cancel_effective") ? "request" : usage ? "usage limit" : null); /* P12-10b: a loki cancel honoured at a stage boundary completes as cancelled too */ const stopped = cancelled && cancelled !== "usage limit" ? readStopOrder(aliveDir, workerEnv) : null; /* #958 */ if (cancelled) notProven.push(usage && cancelled === "usage limit" ? `not sealed: run paused by a provider usage limit at stage ${usage.stage}` : stopped ? stopWords(stopped) : `run cancelled by ${cancelled}`); // the Reason line (output.ts usagePauseLine) is the one line naming the limit and its reset // SIGINT/SIGTERM: usage so far is kept, no PR or backstop commit
  let prUrl: string | null = null, prDraft = false, checking = false, noCheck: string | null = null; // checking: the last check runs on after this process; noCheck: why it could not start
  const intact = log.verify(); // unconditional re-check before the PR
  if (!intact) notProven.push(TAMPER_NOT_PROVEN);
  // E-66: already-satisfied opens no PR. E-67: FAILED (including a backstop kill) does not block the PR outright; backstopCommit lands what the kill left uncommitted so the diff below (against intake's base_sha) sees it. No diff falls to the comment/print branch below.
  let hasDiff = false, unchanged = false; // unchanged: measured, not only assumed
  // P1: every verdict needs a net diff to publish; a SPEC_CONFLICT or NOT PROVEN that changed nothing must not push an empty branch
  if (!cancelled) {
    const stages = fold(readEvents(log.path)).stages; // A-104c: a failed commit stage already chose what to exclude (Wall files, lockfiles, pre-run dirt); a blanket `add -A` would undo it
    const baseE = stages["intake"], base = validBase(runBaseOverride(readEvents(log.path)) ?? (baseE?.type === "stage.completed" ? baseE.data.base_sha : null)); // D50-F4b: a worker-written base is never an option or ref
    if (verdict === "FAILED" && stages["commit"]?.type !== "stage.failed") { const why = guardedBackstop(intact, opts.repoDir, workerEnv, opts.runId, base, baseE?.type === "stage.completed" ? baseE.data.preexisting_dirty : undefined, baseE?.type === "stage.completed" ? baseE.data.install_created : undefined, baseE?.type === "stage.completed" ? baseE.data.preexisting_untracked_blobs : undefined, baseE?.type === "stage.completed" && typeof baseE.data.task === "string" ? baseE.data.task : undefined); if (why) notProven.push(why); } // no completed intake = no run branch: repoDir is still the user's own branch, never `add -A` there
    if (base === null && verdict !== "FAILED") hasDiff = true; else if (base !== null) { // no recorded base: nothing to compare, keep the pre-P1 behaviour; otherwise the net diff against base (a revert commit can leave HEAD past base with nothing to publish)
      const ch = diffAgainstBase(opts.repoDir, base, "HEAD", workerEnv); // EMPTY-PUSH: tri-state; a hardened call that fails falls back to plain git before anything counts as unknown
      hasDiff = ch !== false; unchanged = ch === false; // unknown still counts as a diff (work is never kept back silently); pr.ts runPr re-checks the branch itself and never pushes one equal to base
      if (ch === null) process.stderr.write(`loki: run ${opts.runId}: could not compare HEAD with the base ${base.slice(0, 12)}; treating it as changed\n`);
    }
  }
  // FAILED-PR: a FAILED run with a sealed receipt and committed work opens a labelled DRAFT PR ("[FAILED: <check>]", the failing checks first), so committed work is never kept silently local.
  // SECRET-PUSH: the one exception is a security scan secret match (stages/seal.ts secretPushRefusal): that change must not leave the machine before a review, whatever the verdict.
  const doneOf = (stage: string): Record<string, unknown> | undefined => readEvents(log.path).findLast((e) => e.type === "stage.completed" && e.stage === stage)?.data;
  const nothingBuilt = !!(doneOf("implement")?.["stop"] ?? doneOf("plan")?.["stop"]); // the work was there, or was read as there (already_done.ts): there is nothing to ask advice about
  const pushable = !!opts.pr && !cancelled && intact && !!origin && hasDiff, failedPr = deliverAsDraft(verdict, receiptVerdict, env);
  let refusal = pushable ? secretPushRefusal(doneOf("verify"), opts.runId, doneOf("intake")) : null;
  if (pushable && refusal) process.stderr.write(`loki: run ${opts.runId}: ${secretPushLine(refusal)}\n`);
  else if (pushable && verdict !== "ALREADY_SATISFIED" && verdict !== "VERIFIED" && verdict !== "NOT_PROVEN" && !failedPr) process.stderr.write(localBranchNote(opts.runId, verdict, opts.repoDir)); // FC-NO-PUSH-UNVERIFIED: SPEC_CONFLICT, and a FAILED run with no receipt
  if (opts.pr && pushable && !refusal && origin && (verdict === "VERIFIED" || verdict === "NOT_PROVEN" || failedPr)) { // FC-NO-PUSH-UNVERIFIED: VERIFIED opens a ready PR, NOT PROVEN and FAILED a labelled DRAFT PR ("[NOT PROVEN]" title, Not proven first; a PR beats no PR, 2026-10-31; a FAILED run with a receipt, 2026-11-16); SPEC_CONFLICT, a FAILED run with no receipt, a secret match and cancelled stay local; ALREADY_SATISFIED opens no PR (E-66)
    const pushEnv: PushEnv = { _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin };
    const out = await opts.pr({ env, pushEnv, runId: opts.runId, repoDir: opts.repoDir, verdict, notProven, recordScan: (check) => { log.append("test.result", "pr", check); }, recordAct: (t, d) => { log.append(t, "pr", d); } });
    if (out?.refused) { refusal = out.refused; process.stderr.write(`loki: run ${opts.runId}: ${secretPushLine(refusal)}\n`); } // PUSH-SCAN (stages/pr.ts scanBeforePush): verify did not scan this change (below the high tier), the push step did
    if (out?.policy) recordChangeEvent(log, "policy.decided", out.policy as never, "pr"); // only when a policy file was evaluated (a default stream is unchanged); never throws, so a bad shape cannot stop the run
    notProven.push(...(out?.notProven ?? []));
    const unopened = out?.url ? null : prFailureOf(out?.notProven ?? [], opts.runId);
    if (unopened) (await import("./stages/pr.ts")).writePublishRecord(aliveDir, opts.runId, unopened);
    if (out?.url) {
      prUrl = out.url; prDraft = out.draft || verdict !== "VERIFIED";
      rmSync(join(aliveDir, "receipt-publish.json"), { force: true }); // an earlier try's record (stages/pr.ts PUBLISH_FILE)
      log.append("pr.opened", "pr", { url: out.url, draft: out.draft, existing: out.existing });
      // E-48: the last check (stages/deep.ts) runs detached, never keeping the supervisor alive; deep.started records the pids so it is never orphaned untracked.
      if (opts.deepArgv && deepAfterPr(verdict)) { noCheck = spawnDeep(opts.deepArgv, origin, { workerEnv, env, repoDir: opts.repoDir, append: (d) => log.append(d.type as never, "deep", d.data) }); checking = noCheck === null; if (noCheck) (await import("./stages/deep.ts")).noLastCheck(aliveDir, opts.runId, `the last check could not start: ${noCheck}`); }
    }
  }
  if (unchanged && prUrl === null && receiptVerdict && !notProven.some((n) => n.startsWith(PR_NOT_OPENED))) notProven.push(`${PR_NOT_OPENED}${NOTHING_CHANGED}`); // the record says why there is no pull request, so no reader has to guess
  // No pull request carries the reach (--no-pr, no origin, none opened): it is worked out and kept here; sayEnd prints it.
  const reachBase = validBase(runBaseOverride(readEvents(log.path)) ?? doneOf("intake")?.["base_sha"]);
  if (prUrl === null && hasDiff && intact && reachBase && !currentAttempt(readEvents(log.path)).some((e) => e.type === "estate.reach")) recordReach(opts.repoDir, aliveDir, reachBase, "HEAD", (d) => { log.append("estate.reach", null, d); });
  const allEvents = readEvents(log.path), folded = fold(allEvents), lokiRoot = join(opts.repoDir, ".loki"), costUsd = endedCostUsd(allEvents, log.tampered, lokiRoot), wallS = (Date.now() - t0) / 1000; // one read, reused for cost and the Slack summary; unknown cost stays null
  const attemptEvents = currentAttempt(allEvents), stopRaw = attemptEvents.findLast((e) => e.type === "escalated")?.data.stop, stop = typeof stopRaw === "string" ? stopRaw : null;
  const cap = attemptEvents.findLast(e => e.type === "cap.hit");
  const trigger = cancelled === "usage limit" ? "provider_limit" : cancelled === "request" ? "stop_request" :
    cancelled ? "signal" : worker.hung ? "watchdog" : cap ? "budget" : worker.killed ? "backstop" :
    !sealedData && worker.code !== 0 ? "worker_exit" : null;
  const detail = trigger ? { stop_detail: { ...stopDetail(attemptEvents, trigger),
    signal: worker.cancelled ?? worker.signal ?? null, exit_code: worker.code ?? null,
    budget: cap?.data.reason === "time" || cap?.data.reason === "cost" ? cap.data.reason : null } } : {};
  const completed: Record<string, unknown> = { ...detail, verdict, ...(cancelled ? { cancelled: true, signal: cancelled, outcome: "CANCELLED", ...(stopped ? { stopped_by: stopped.by, stopped_from: stopped.from } : {}), ...(usage && cancelled === "usage limit" ? { paused: "usage_limit", usage_limit: usage } : {}) } : {}), pr_url: prUrl, not_proven: notProven, cost_usd: costUsd, wall_s: wallS, pre_model: preModelTiming(allEvents, t0) }; // D61-1
  const result = resultFrom(aliveDir, opts.runId, [...allEvents, { v: 1, seq: -1, ts: "", run: opts.runId, type: "run.completed", stage: null, data: completed } as unknown as EventEnvelope]); // THE RESULT: worked out once here, and every surface below prints it
  const outcome = shownOutcome(result, cancelled ? "CANCELLED" : outcomeOf(verdict, allEvents.some((e) => e.type === "cap.hit"), stop, log.tampered, receiptVerdict)), blocked = outcome === "BLOCKED";
  if (blocked || (outcome === "FAILED" && prUrl === null)) await (await import("../integrations/writeback.ts")).writeBack({ phase: blocked ? "blocked" : "failed", reason: result.left.map((i) => leftLine(i)).join("; ") || result.next.say, verdict, prUrl, receiptSha256: null, task: "" }, env); // opt-in tracker writeback (key from LOKI_WRITEBACK_ISSUE), never throws
  else if (outcome === "CANCELLED") await (await import("../integrations/writeback.ts")).writeBack({ phase: "stopped", reason: cancelled === "usage limit" ? "paused at a usage limit" : "the run was stopped", verdict, prUrl, receiptSha256: null, task: "" }, env); // the ticket must not go on saying work is under way
  const thereNow = (doneOf("implement")?.["stop"] ?? doneOf("plan")?.["stop"]) as { kind?: unknown; tested?: unknown } | undefined;
  if (opts.status && (outcome !== "ALREADY_SATISFIED" || (thereNow?.kind === "already_there" && thereNow.tested === true))) { const st = await opts.status(result); log.append("issue.commented", null, { argv: st?.argv ?? [], ok: st?.ok ?? false, ...(st?.skipped ? { skipped: true } : {}), reason: result.label }); } // a run that found the work there and ran its tests says so on the issue, over what an earlier run wrote; one that ran nothing says so on the terminal only
  { const rg = await rungsP; if (rg) log.append("rungs", null, { ...rg }); }
  try { noteCalls((t, d) => { log.append(t, null, d); }, lokiRoot, opts.runId); } catch { /* the model calls are a record, never a reason to fail the end */ } // model.call lines for this run's child sessions, before run.completed so none lands after the seal
  log.append("outcome", null, { ...outcomeData(result), ...detail }); // the result in short, for readers that have only the log; before run.completed, whose seal line must follow it
  log.append("run.completed", null, completed);
  if (!log.tampered) noteRunStop(opts.runId, attemptEvents, !!cancelled, !!usage);
  if (receiptVerdict && !log.tampered && !cancelled && (!blocked || verdict === "SPEC_CONFLICT")) noteRunSealed(opts.runId, sealedData?.receipt_sha256, verdict);
  log.sealLog(!!cancelled || blocked); log.state("closed", outcome); await settleWithin(Promise.allSettled(outer.runEnded.map((f) => f({ runDir: aliveDir, runId: opts.runId }))), 5000); recordFingerprints(join(opts.repoDir, ".loki", "state"), opts.runId, "failed", failedCheckNames(folded.stages["verify"]?.data.checks, folded.stages["verify"]?.data.pre_red_checks as string[] | undefined), cleanTreeId(opts.repoDir)); // Q17-03/FC-LINT-PRE-RED: real failing checks minus base-red, read by decideRecovery so a flaky check does not mask them
  try { const pl = await import("../util/pr_lessons.ts"); if (cancelled) pl.takeStopBlocks(opts.repoDir, opts.runId); else pl.learnFromRun(opts.repoDir, opts.runId, allEvents, verdict); } catch { /* memory is best-effort; a cancelled run learns nothing but still drops its stop-block lines */ } // learn from runs: every run's mistakes become categorized lessons the next brief can retrieve; here because only the supervisor holds the complete log, killed workers included
  recordFingerprints(join(opts.repoDir, ".loki", "state"), opts.runId, "flaky", folded.stages["verify"]?.data.flaky, cleanTreeId(opts.repoDir));
  if (prUrl === null && (cancelled || !receiptVerdict || (verdict !== "VERIFIED" && verdict !== "NOT_PROVEN" && verdict !== "ALREADY_SATISFIED"))) commitUnsealedWork(intact && !log.tampered, opts.repoDir, workerEnv, opts.runId, folded.stages["intake"]?.type === "stage.completed" ? folded.stages["intake"].data : undefined); // run safety: unsealed work is committed on the run branch so the checkout can return to the start branch (e10ext/commit_filter.ts)
  const settled = settleResult(aliveDir, opts.runId) ?? result; // result.json: written here, or by the end of the last check when one runs on
  if (noCheck && origin) for (const n of await (await import("./stages/deep.ts")).endLastCheck({ repoDir: opts.repoDir, runDir: aliveDir, runId: opts.runId, origin, env }) ?? []) process.stderr.write(`loki: ${n}\n`); // the pull request was opened saying that a check runs: it gets the result now
  else await slackEvent(env, checking ? "pr_opened" : blocked ? "blocked" : "finished", { ...noticeOf(opts.repoDir, aliveDir, settled), events: allEvents }); // D51-A4: one notice for one end, after the end is written; with a last check running this one says the pull request is open, and the end of the check sends "finished"
  rmRunPid(); process.off("exit", rmRunPid); const ib = folded.stages["intake"]; process.stderr.write(finishRunBranch(opts.repoDir, opts.runId, { orig: origBranch, pushed: prUrl !== null, deferred: checking, keepWork: !cancelled && prUrl === null && outcome !== "ALREADY_SATISFIED" /* nothing was built, so there is no work to point at */, baseSha: validBase(runBaseOverride(allEvents) ?? (ib?.type === "stage.completed" ? ib.data.base_sha : null)) }, env)); // D51-A4, replaces E-48 adapters/slack.ts call; run-end cleanup: back to the starting branch, run branch saved then removed (util/base_guard.ts); every unpublished run with a diff keeps its branch (BLOCKED and FAILED too): the code it wrote stays where the user looks, never only in a bundle
  stopKeeping();
  if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") await (await import("../e10ext/ship_hook.ts")).shipOnce(opts.repoDir, log.path, env); // the loop's timer dies with this process; the end releases the run's hold
  return { verdict, outcome, stop: stop ?? (receiptVerdict && allEvents.some((e) => e.type === "cap.hit") ? "cap" : null), receiptSha: typeof sealedData?.receipt_sha256 === "string" ? sealedData.receipt_sha256 : null, result: settled, tampered: log.tampered, notProven, prUrl, prDraft, workerExit };
}
export { policyGate, prGate, summaryCache, summaryTokens, type PolicyGate }; // moved to util/run_outputs.ts (line budget); re-exported for existing callers
const ISSUE_RE = /^(?:[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+\/(?:-\/)?issues\/\d+)$/;
const isIssueTask = (task: string): boolean => ISSUE_RE.test(task.trim()) || parseTrackerRef(task.trim()) !== null;
/** #765: the router's mark (autonomy/route.sh, commands/start.ts engineArgv) that the task after `--` is the words of a --brief: no site here reads it as
 *  an issue, a tracker key, several issues or a repository to clone. A typed positional carries no mark and is read as before. */
export const WORDS_FLAG = "--words";
/** RW-02 ONE ROAD: whether a text task takes the proof and acceptance road an issue takes (types.ts WORK_ROAD_ENV). Decided once per run, from the task alone.
 *  RELEASE B2: a run's lines are proved and decide the label on every road, so every text task, on every provider,
 *  with prove-by-running on takes this road; its lines are its own list, else the promise list the plan stage writes (proof_rerun.ts fallbackLines).
 *  The 600-character bar and the own-checklist gate no longer decide whether a run gets lines. History kept for the cost check: keyed on length alone, the
 *  road cost 4 to 6 times more per run than the plain road on the same model and bought accuracy once, and for a prose task it replaced mechanisms the plain
 *  road has (42 legs of tests/min/scope-and-fix.sh). Still off the road, unchanged:
 *  - LOKI_E10_ONE_ROAD=0, a spec run (--spec FILE), a --seal-existing run and a group unit (LOKI_UNIT_ID);
 *  - LOKI_E10_PROVE_BY_RUNNING=0 (no proof script is ever asked for there).
 *  RELEASE A: a task that sizes large by structure (several deliverables) now takes this road too: the keyword group split it kept the plain road for is removed
 *  (features/speed/route.ts), so its lines are proved and decide the label like every other text task's. */
export function workRoad(task: string, o: { spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_ONE_ROAD"] ?? "").trim()) || o.spec || o.sealPatch || env["LOKI_UNIT_ID"]) return false;
  if (!proveByRunningOn(env)) return false; // the road's brief exists only there (types.ts issueRunBrief): a run that is never asked for a proof script must not get lines read at intake or be held for leaving none
  return true; // RELEASE B2: every other text task takes the proof and acceptance road, so its lines (its own list, else the promise list) are proved and decide the label; the 600-character and own-checklist gates no longer decide whether a run gets lines
}
/** The road a run takes, for run.started: "issue" (an issue ref, or an issue supplied as a file in LOKI_E10_ISSUE_JSON, which intake reads as the task),
 *  "spec" (--spec FILE), "work" (a text task on the issue's proof and acceptance road) or "text" (the plain road). */
/** RELEASE B2: why a run took its road, recorded on run.started beside road so the first measured runs can be split by road. Pure. */
export function roadReason(road: string, task: string, o: { spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): string {
  if (road === "issue") return "an issue"; if (road === "spec") return "a --spec run"; if (road === "work") return "a text task: its lines are proved and decide the label (Release B2 default)";
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_ONE_ROAD"] ?? "").trim())) return "LOKI_E10_ONE_ROAD=0 (the opt-out)";
  if (o.sealPatch) return "--seal-existing"; if (env["LOKI_UNIT_ID"]) return "a group unit";
  if (!proveByRunningOn(env)) return "LOKI_E10_PROVE_BY_RUNNING=0";
  return "plain road";
}
export function runRoad(task: string, o: { isIssue: boolean; spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): "issue" | "spec" | "work" | "text" {
  const supplied = env["LOKI_E10_ISSUE_JSON"];
  return o.isIssue || (!!supplied && existsSync(supplied)) ? "issue" : o.spec ? "spec" : workRoad(task, o, env) ? "work" : "text";
}
export { partialCost }; // E-69: defined in events.ts, next to fold(); re-exported so existing callers/tests keep importing it from here
/** The end-of-run summary cost inputs, read with the run's .loki root so child sessions join. */
/** ISOLATION (#232, #229): where a run works. With nothing asked it works in a run-owned git worktree, so the person's checkout, branch and files are never
 *  touched and two runs on one repository each get their own branch; "none" works in this checkout. The flag (`--isolation ...`, `--worktree`/`-w` through
 *  route.sh) wins over the setting LOKI_ISOLATION; ISOLATION_DEFAULT is the one place the default lives.
 *  BOUNDARY (#828, #929): where its sessions and checks run is a separate choice: a container each (engine10/session.ts launchSession,
 *  runner/container_check.ts), or processes on this machine ("host", and what "none" means). With neither asked, Claude Code's are processes on this machine
 *  (providers.ts CLAUDE_BOUNDARY_DEFAULT) and every other agent's are in a container. main writes the settled value back into LOKI_ISOLATION, and the child of a worktree
 *  run gets "container" or "none", so a nested run, a unit run or a program part keeps it. */
export const ISOLATION_DEFAULT: "none" | "worktree" = "worktree";
export const ISOLATION_ENV = "LOKI_ISOLATION", ISOLATED_ENV = "LOKI_ISOLATED_WORKTREE"; // ISOLATED_ENV: set on the child, which is already the isolated run
/** container: true or false as asked, null when nobody said. named: a flag or a setting said where the run works. */
export interface IsolationChoice { mode: "none" | "worktree"; container: boolean | null; named: boolean }
export function isolationMode(flag: string | null, env: NodeJS.ProcessEnv = process.env, recordedProvider?: string): IsolationChoice | { error: string } {
  const setting = (env[ISOLATION_ENV] ?? "").trim(), raw = flag ?? setting, from = flag !== null ? "--isolation" : ISOLATION_ENV, p = parseIsolation(raw);
  const nested = (env[ISOLATED_ENV] ?? "") !== "" || (env.LOKI_UNIT_ID ?? "") !== "" || (env[RUN_OWNER_ENV] ?? "") !== ""; // the isolated child, a unit run and a run another run started are in a worktree already, and never nest
  if ("error" in p) return nested ? { mode: "none", container: null, named: true } : { error: `${from} must be none, or one or two of worktree or checkout with container or host: ${p.error}` }; // fail closed: never a weaker isolation than asked for
  const kept = parseIsolation(setting), said = p.container || p.host || "error" in kept ? p : kept; // a flag that names only the worktree leaves the boundary to the setting
  // A restart knows its provider before the agent is probed. All but Claude require the image even on a host checkout.
  const container = said.container || (recordedProvider !== undefined && recordedProvider !== "claude") ? true : said.host ? false : (env.LOKI_BOX_DRIVER ?? "").trim() === "container" ? true : null;
  if (nested) return { mode: "none", container, named: true };
  return { mode: raw === "" ? ISOLATION_DEFAULT : p.worktree ? "worktree" : "none", container, named: raw !== "" };
}
/** The tier of a run on `provider`; the default session image is built when it is all that is missing (or is another Loki's). */
async function readyTier(provider: string): Promise<import("../runner/providers.ts").TierLine> {
  const t = await builtTier(provider), box = await import("../runner/box/open.ts");
  const no = t.refuse ? null : box.isolationRefusal(t.tier.startsWith("container") ? box.wallLevel(process.env) : "none", box.requiredIsolation(process.env));
  return no ? { ...t, refuse: no } : t;
}
async function builtTier(provider: string): Promise<import("../runner/providers.ts").TierLine> {
  const pv = await import("../runner/providers.ts"), t = pv.isolationTier(provider, process.env);
  if (!t.build || pv.sandboxImage(process.env) !== pv.SANDBOX_IMAGE_DEFAULT) return t;
  process.stderr.write(`loki: building the session image ${pv.SANDBOX_IMAGE_DEFAULT} with loki sandbox build (once for each version of Loki; a few minutes)\n`);
  return pv.buildSandboxImage(process.env) ? pv.isolationTier(provider, process.env) : t;
}
/** True when the container was the default's choice and not a person's: a repository its image cannot work on then runs on this machine, and says so. */
let containerByDefault = false;
function setBoundary(mode: "none" | "worktree", container: boolean, why: string | null): void {
  process.env[ISOLATION_ENV] = mode === "worktree" ? (container ? "worktree,container" : "worktree,host") : container ? "container" : "none";
  if (why) process.env[HOST_REASON_ENV] = why.replace(/\s+/g, " ").slice(0, 400);
  else delete process.env[HOST_REASON_ENV];
}
/** The default's container given up for `dir` when the image cannot work on it. */
async function fitBoundary(dir: string, mode: "none" | "worktree"): Promise<void> {
  if (!containerByDefault || !containerAsked(process.env)) return;
  const why = (await import("../runner/container_check.ts")).repoUnfit(dir, mode === "worktree");
  if (why) setBoundary(mode, false, why);
}
/** The run's isolation, settled once: the value parsed and written back into LOKI_ISOLATION so every child, session and check reads it, and the container
 *  checked before a worktree, an issue fetch or any spend. A number: the exit code of a refusal, already printed. */
async function settleIsolation(isoFlag: string | null, provider: string, repoDir: string | null, resuming = false): Promise<IsolationChoice | number> {
  const iso = isolationMode(isoFlag, process.env, resuming ? provider : undefined);
  if ("error" in iso) { process.stderr.write(`loki: ${iso.error}\n`); noteRefusal("unsupported_flag"); return 2; }
  if (iso.container === false) { setBoundary(iso.mode, false, process.env[HOST_REASON_ENV] ?? null); return iso; }
  if (iso.container === true) process.env[ISOLATION_ENV] = "container"; // asked for: the tier below is the container or a refusal
  const t = await readyTier(provider);
  if (t.refuse) { // asked for, or the only boundary this agent has: said before a worktree is made
    process.stderr.write(`loki: ${t.refuse}\n`);
    noteRefusal("unsupported_flag");
    return 2;
  }
  const box = t.tier.startsWith("container");
  containerByDefault = box && iso.container === null;
  setBoundary(iso.mode, box, box ? null : t.why ?? null);
  if (repoDir) await fitBoundary(repoDir, iso.mode);
  return iso;
}
/** #945: the agent this run would start, held against the version and checksum its adapter was tested with, before any spend. Not that one: the run's own
 *  pinned copy is fetched where Loki has one to fetch (the Agent SDK route, with no program named by the person), else the run is refused with one line, or
 *  goes on under --allow-unpinned-agent and its statement says so. What was found goes to every process of the run. A number: refused. */
async function settleAgent(provider: string): Promise<number | null> {
  const sg = await import("../supply/supply_guard.ts"), pv = await import("../runner/providers.ts"), adapter = pv.adapterNameOf(provider, process.env);
  const given = process.env[sg.AGENT_SEEN_ENV];
  if (given && (process.env[ISOLATED_ENV] ?? "") !== "") return null; // the parent compared it
  delete process.env[sg.AGENT_SEEN_ENV];
  const refuse = (why: string): number => { process.stderr.write(`loki: ${why}\n`); noteRefusal("no_provider"); return 2; };
  let seen: import("../supply/supply_guard.ts").AgentSeen, why: string | null;
  if (containerAsked(process.env)) {
    const image = pv.sandboxImage(process.env);
    seen = provider === LOOP_PROVIDER ? sg.comparePin(adapter, provider, { version: (await import("../runner/agent_loop.ts")).LOOP_VERSION, sha256: [] }, "loki") /* the loop is part of the Loki in the image, whose version was checked before this */ : sg.agentInImage(adapter, provider, image, (await import("../runner/container_check.ts")).dockerClientEnv(), isProtocolProvider(provider) ? (await import("../runner/provider_acp.ts")).PROTOCOL_AGENTS[provider].command("")[0]! : provider);
    why = sg.pinRefusal(seen, `the ${provider} in the image ${image}`, "Build it again with loki sandbox build", process.env);
  } else {
    const doc = await import("../commands/doctor.ts"), af = await import("../runner/agent_fetch.ts"), named = (process.env.LOKI_CLAUDE_CLI ?? "").trim() !== "";
    const find = (): string | null => adapter === "claude-cli" ? Bun.which(process.env.LOKI_CLAUDE_CLI?.trim() || "claude") : doc.sdkBinaryPath(process.env) ?? (process.env.LOKI_SDK_NODE_MODULES ? null : af.installedClaudeCode(process.env)?.bin ?? null);
    const bin = find();
    if (!bin) return null; // nothing installed: the pinned copy is fetched on first use, checked by npm against its lock, or the session says what is missing
    seen = sg.agentOnHost(adapter, provider, bin, doc.sessionBinaryVersion(process.env));
    why = sg.pinRefusal(seen, `the installed ${provider}`, "Get that one with loki doctor --fetch-agent", process.env);
    // A newer Claude Code the person installed is the one they use every day, and it updates itself: it runs, and the statement says unpinned agent.
    if (why && provider === "claude" && af.newerThanTested(seen.version)) why = null;
    if (why && adapter === "claude-sdk" && !named) {
      process.stderr.write(`loki: the installed Claude Code is ${seen.version}; this run uses the one Loki was tested with (--allow-unpinned-agent uses yours)\n`);
      try {
        const own = await af.agentBinary({ ...process.env, LOKI_CLAUDE_CLI: "/nonexistent" });
        seen = sg.agentOnHost(adapter, provider, own, sg.versionOf(own));
        process.env.LOKI_CLAUDE_CLI = own; // the run's tool-less calls use the same program
        why = sg.pinRefusal(seen, "the fetched Claude Code", "Remove ~/.loki/agent-sdk and run again", process.env);
      } catch { /* its one line is printed; the refusal below says what else can be done */ }
    }
  }
  if (why) return refuse(why);
  process.env[sg.AGENT_SEEN_ENV] = JSON.stringify(seen);
  return null;
}
/** ISOLATION: runs this start as a child engine10 in its own managed worktree (Builder 2, plan 2026-12-09 section 5): <record>/worktrees/<run id> on
 *  branch loki/<run id>, made from this checkout's object store at origin's default branch after a fetch (never HEAD, never the uncommitted edits),
 *  through autonomy/lib/worktree_prep.py (the deps a checkout ignores are copied, never linked, so nothing the run installs lands in the user's tree).
 *  The worktree is removed at the end only through the five cleanup checks (issues_run.ts managedCleanup), else kept and named. The parent claims no
 *  folder lock and writes nothing into the user's checkout or .loki: the child takes the worktree's own lock and the issue lease. null: isolation
 *  does not apply. */
export async function runIsolated(o: { repoDir: string; args: string[]; capUsd: number; task: string; label: string | null; words?: boolean; spec: boolean; sealPatch: boolean; json: boolean; /** Nobody asked for the worktree: what cannot be given one works in the checkout, and says so. */ byDefault?: boolean; program?: boolean }): Promise<number | null> {
  if (o.byDefault) {
    if (o.program) return null; // each part of a program has a worktree of its own (startProgram)
    const why = o.spec ? "--spec names a file of this checkout" : o.sealPatch ? "--seal-existing takes a change that is already in this checkout" : process.env.LOKI_BASE_CURRENT === "1" ? "--base-current builds on the branch you are on" : await noWorktreeWhy(o.repoDir);
    if (why) {
      process.stderr.write(`loki: this run works in your checkout, not in a worktree of its own: ${why}\n`);
      setBoundary("none", containerAsked(process.env), process.env[HOST_REASON_ENV] ?? null);
      await fitBoundary(o.repoDir, "none");
      return null;
    }
  }
  const refuse = (why: string): number => { process.stderr.write(`loki: --isolation worktree ${why}. Nothing was run.\n`); noteRefusal("unsupported_flag"); return 2; };
  if (o.spec) return refuse("cannot take --spec yet (the spec file lives in this checkout); drop one of them");
  if (o.sealPatch) return refuse("cannot take --seal-existing (the change already exists in this checkout); drop one of them");
  if (process.env.LOKI_BASE_CURRENT === "1") return refuse("cannot take --base-current (the run's branch is new, never your branch); drop one of them");
  const ir = await import("../commands/issues_run.ts");
  if (o.label !== null || (o.words !== true && ir.manyIssueRefs(o.task, o.label) !== null)) return null; // several issues: each already runs in its own worktree (startMany)
  const isIssue = o.words !== true && /#\d+$/.test((await import("../commands/queue.ts")).normalizeRef(o.task.trim()) ?? "");
  let base: import("../commands/issues_run.ts").ManagedBase; try { base = ir.checkoutBase(o.repoDir, ir.recordEnv(isIssue)); } catch (e) { return refuse(`could not open this repository's record: ${e instanceof Error ? e.message : String(e)}`); }
  return runInManaged({ base, args: o.args, capUsd: o.capUsd, task: o.task, words: o.words === true, json: o.json, where: "checkout", ...(o.byDefault && o.args.includes("--no-pr") ? { fromHead: true } : {}) });
}
/** What this checkout lacks for a worktree of its own, or null: a commit to start from, and a name for the run's commits. */
async function noWorktreeWhy(repoDir: string): Promise<string | null> {
  try { safeGit(repoDir, ["rev-parse", "--verify", "HEAD^{commit}"]); } catch { return "this repository has no commit yet"; }
  if (madeThisRepo) return "Loki has just made this repository, so there is nothing of yours in it to keep apart";
  const ir = await import("../commands/issues_run.ts");
  try {
    const id = ir.managedIdentity(ir.checkoutBase(repoDir, ir.recordEnv(false)));
    return id.ok ? null : "git has no user.name and user.email for a new branch's commits";
  } catch (e) {
    return `its record could not be opened (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`;
  }
}
let madeThisRepo = false; // set by the first-run init below
/** The spec file a start names, as the run in the worktree can read it: a copy under the worktree's own .loki, which git never sees and a container does. */
function placeSpec(args: readonly string[], wt: string): string[] {
  const out = [...args], end = out.indexOf("--"), stop = end < 0 ? out.length : end;
  for (let i = 0; i < stop; i++) {
    const eq = out[i]!.startsWith("--prd="), from = eq ? out[i]!.slice(6) : out[i] === "--prd" ? out[i + 1] : undefined;
    if (!from) continue;
    const dir = join(wt, ".loki", "inputs"), to = join(dir, basename(from));
    mkdirSync(dir, { recursive: true });
    writeFileSync(to, readFileSync(resolve(from)));
    if (eq) out[i] = `--prd=${to}`; else out[++i] = to;
  }
  return out;
}
/** One run in a new managed worktree of `base`, as a child engine10 that is told its run id; then the run end of issues_run.ts finishManaged (copy to
 *  the record, the cleanup checks, the one end line). What the work record says to do instead is done before anything is made. */
async function runInManaged(o: { base: import("../commands/issues_run.ts").ManagedBase; args: string[]; capUsd: number; task: string; words: boolean; json: boolean; where: "checkout" | "mirror"; /** Start from the checkout's own commit, not from origin's default branch: the run opens no pull request, so it goes on from where the person is. */ fromHead?: boolean }): Promise<number> {
  const ir = await import("../commands/issues_run.ts"), say = (s: string): void => { (o.json ? process.stderr : process.stdout).write(`${s}\n`); };
  const fail = (why: string): number => { process.stderr.write(`loki: ${why}. Nothing was run.\n`); noteRefusal("other"); return 2; };
  // takeStep itself reads the issue to distinguish it from a pull request.
  const isIssue = !o.words && isIssueTask(o.task);
  const issueIdentity = isIssue ? ir.managedIdentity(o.base) : null;
  if (issueIdentity && !issueIdentity.ok) return fail(issueIdentity.error);
  const step = await ir.takeStep({ record: o.base.record, repoDir: o.base.git, task: o.task, isIssue, noPr: o.args.includes("--no-pr"), fresh: o.args.includes("--fresh"), json: o.json, capUsd: o.capUsd, flags: o.args.filter((a) => ["--json", "--verbose", "--quiet"].includes(a)) }); // a stopped attempt goes on in its own worktree, before a new one is made
  if (typeof step === "number") return step;
  const st = ir.freshStart(o.base, o.fromHead === true); if (!st.ok) return fail(`could not refresh the run's base: ${st.error}`);
  const idn = issueIdentity ?? ir.managedIdentity(o.base); if (!idn.ok) return fail(idn.error);
  const runId = ir.freshRunId();
  let made: { path: string; leftOut: number; note: string };
  try { made = ir.addManaged(o.base, runId, st.sha, { prep: true }); } catch (e) { return fail(`could not create the run's worktree: ${e instanceof Error ? e.message : String(e)}`); }
  const wt = made.path;
  if (made.note) process.stderr.write(`${made.note}\n`); // worktree_prep's own note on a dependency dir it did not copy
  if (st.note) process.stderr.write(`loki: ${st.note}\n`);
  process.stderr.write(o.where === "checkout"
    ? `loki: isolated run: working in its own worktree ${wt} (from ${st.ref} at ${st.sha.slice(0, 7)}); your checkout and branch are not touched (loki status runs from that folder)\n`
    : `loki: working in Loki's own worktree ${wt} (from ${st.ref} at ${st.sha.slice(0, 7)}; run loki status, loki verify and loki address from that folder)\n`);
  await fitBoundary(wt, "worktree"); // a copy of Loki's own has no checkout to ask before this
  if (containerAsked(process.env)) {
    const packages = (await import("../runner/container_check.ts")).installForContainer(wt);
    if (packages) process.stderr.write(`loki: ${packages}\n`);
  }
  if (made.leftOut > 0) process.stderr.write(`loki: ${made.leftOut} uncommitted or untracked change${made.leftOut === 1 ? "" : "s"} in your checkout stay there and are not part of this run\n`);
  const rc = await ir.runThere(wt, placeSpec(o.args, wt), { ...idn.env, [ISOLATION_ENV]: containerAsked(process.env) ? "container" : "none", [ISOLATED_ENV]: wt, LOKI_KEEP_RUN_BRANCH: "1", LOKI_NO_RESUME: "1", [ir.PRESET_RUN_ENV]: runId, [ir.RECORD_END_ENV]: "parent" }); // LOKI_KEEP_RUN_BRANCH: a kept worktree stays on the run's branch, its work in view; LOKI_NO_RESUME: the decision above was made with every stopped attempt in view
  say(ir.finishManaged(o.base, wt, runId).line);
  return rc;
}
/** A stopped run goes on in this folder (`loki start --resume [run]`, and the child of a start that found one), and so does a blocked one with its answer
 *  (`loki answer`): under the run's own lease, claim and budget, with the live line, and with its record written again at the end. */
export async function goOnHere(named: string | undefined, o: { isolation?: string | null; noPr: boolean; json: boolean; verbose: boolean; quiet: boolean; /** a limit this start names: it can lower the run's own, never raise it */ maxCost?: string | null; answer?: { text: string; decide?: boolean; card?: import("./events.ts").QuestionCard | null } }): Promise<number> {
  const ro = await import("../util/run_outputs.ts"), ir = await import("../commands/issues_run.ts"), parentEnds = process.env[ir.RECORD_END_ENV] === "parent"; delete process.env[ir.RECORD_END_ENV];
  let repoDir: string; try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { return ro.resumeFlag(named, o.noPr); }
  const stopped = ro.findInterrupted(repoDir, named, true), runId = stopped?.runId ?? named, runDir = join(repoDir, ".loki", "runs", runId ?? ""), path = join(runDir, "events.jsonl"), started = runId ? readEvents(path).find((e) => e.type === "run.started")?.data : undefined;
  const resume = (deps: import("../util/run_outputs.ts").ResumeDeps = {}): Promise<number> => ro.resumeFlag(runId, noPr, { ...deps, ...(o.answer ? { out: (l: string) => { process.stdout.write(l); } } : {}) }, o.answer?.text, o.answer); let noPr = o.noPr;
  if (!runId || !started || (!o.answer && noPr && (!stopped || stopped.phase === "publish"))) return resume(); // says why there is nothing to go on with
  const original = started["provider"];
  if (typeof original !== "string" || !VALID_PROVIDERS.has(original)) { process.stderr.write("loki: --resume refused: invalid recorded provider\n"); return 2; }
  const prepareAgent = async (provider: string, env?: NodeJS.ProcessEnv): Promise<number | null> => {
    if (env) { const key = resumeModelInputs(provider, env).key; if (key) process.env[key] = env[key]; process.env.LOKI_PROVIDER = provider; }
    const iso = await settleIsolation(o.isolation ?? null, env ? provider : process.env.LOKI_PROVIDER || "claude", null, !!env);
    if (typeof iso === "number") return iso;
    const code = await settleAgent(provider); if (env) Object.assign(env, process.env); return code;
  };
  if (!o.answer && (!stopped || stopped.phase === "publish")) { const code = await prepareAgent(original); if (code !== null) return code; }
  if (o.answer && !noPr) { const olg = await import("../util/one_line_goal.ts"), pp = await olg.publishPlan(readOriginUrl(repoDir), () => import("./preflight.ts").then((m) => m.ghReady(process.env as Record<string, string>)), (at) => import("../integrations/other_hosts.ts").then((m) => m.hostReady(repoDir, at))), note = olg.publishNote(pp.reason, pp.say, pp.gh); noPr = pp.noPr; if (note) process.stderr.write(`${note}\n`); } // as a start reads it: an answer takes no flag of its own
  const issue = typeof started["issue_ref"] === "string" && started["issue_ref"] ? started["issue_ref"] : null;
  // The run's own limit holds: the lowest it was started or gone on with. A lower one given now (--max-cost, LOKI_BUDGET_LIMIT, loki.yaml) holds from here on.
  const kept = readEvents(path).flatMap((e) => (e.type === "run.started" || e.type === "run.resumed") && Number(e.data["max_cost_usd"]) > 0 ? [Number(e.data["max_cost_usd"])] : []), was = kept.length ? Math.min(...kept) : 0;
  const now = resolveCap(o.maxCost ?? null, repoDir); if ("error" in now) { process.stderr.write(`loki: ${now.error}\n`); return 2; }
  const max = was > 0 && now.usd > 0 ? Math.min(was, now.usd) : was || now.usd;
  if (o.maxCost && was > 0 && now.usd > was) process.stderr.write(`loki: run ${runId} keeps its cost limit of ${usdText(was)}; a higher one needs a new run (loki start <spec> --fresh --max-cost ${o.maxCost})\n`);
  const cap = max > 0 ? { usd: max, source: max === now.usd ? now.source : "--max-cost" as const } : now; const bs = await budgetStart(repoDir, runId, cap, process.env, { provider: String(started["provider"] ?? "claude") }); if (bs !== null) return bs;
  if (issue && !noPr) { const step = await ir.followed(repoDir, issue, runId); if (step) { process.stdout.write(`loki: ${step.say}\n`); return step.code; } } // what became of its pull request is read before anything goes on
  const rec = ir.recordSession({ repoDir, runId, runDir, task: issue ?? "", isIssue: issue !== null, parentEnds, claim: !noPr });
  if (rec && "refused" in rec) { process.stdout.write(`loki: ${rec.refused}\n`); noteRefusal("other"); return 2; }
  if (rec?.note) process.stderr.write(`loki: ${rec.note}\n`);
  rec?.start(`loki/${runId}`); clearRunControl(runDir); const seen = readEvents(path).length;
  let view = (): void => {}; const provider = String(started["provider"] ?? "claude"), model = String(started["model"] ?? "");
  const t0 = Date.now(); let outcome: Outcome | null = null;
  try {
    const rc = await resume({ prepareAgent, holds: () => rec?.holds() ?? true, supervise: async (s) => {
      view = liveView({ repoDir, eventsPath: path, provider, json: o.json, verbose: o.verbose }); const pr = s.pr;
      if (max > 0) { s.env = { ...s.env, LOKI_E10_MAX_COST_USD: String(max) }; s.started = { ...s.started, max_cost_usd: max }; }
      if (cap.source === "budget") s.env = { ...s.env, LOKI_E10_MAX_COST_USD: String(Math.min(max > 0 ? max : Infinity, cap.usd + (Number(s.env?.LOKI_E10_SPENT_USD) || 0))) }; // a grant is new spend; the meter counts the earlier too
      s.env = { ...s.env, ...quoteOf(readEvents(path)) }; const many = o.json || o.quiet ? null : multiAgentLine(s.env); if (many) process.stdout.write(`${many}\n`);
      const now = readEvents(path), intake = now.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data, was = runBaseOverride(now) ?? intake?.["base_sha"], target = (intake?.["pr_base"] as { target?: unknown } | undefined)?.target;
      const base = (await import("../util/base_guard.ts")).resumeBaseSync(repoDir, runId, typeof was === "string" ? was : null, typeof target === "string" && target !== "unresolved" ? target : null); if (base.line) process.stderr.write(`loki: ${base.line}\n`);
      if (base.base_sha || base.unread) s.started = { ...s.started, ...(base.base_sha ? { base_sha: base.base_sha } : { base_unread: target }) };
      const res = await runSupervisor({ ...s, talks: !o.json && !o.quiet, ...(pr ? { pr: heldPr(pr, rec), deepArgv: [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "deep-worker", runId, provider, model] } : {}) }); outcome = res.outcome;
      return res;
    } });
    await new Promise((x) => setTimeout(x, 300)); view(); view = () => {};
    if (outcome !== null || rc === 0) await sayEnd({ repoDir, runId, json: o.json, sinceMs: t0, outcome });
    else if (readEvents(path).length === seen && rc === 2) process.stderr.write(`loki: nothing was started. Next: clear what the line above names, then ${o.answer ? `loki answer ${runId}` : `loki start ${issue ?? "<the same goal>"}`} again${o.answer ? "" : ", or add --fresh to start over"}\n`);
    rec?.end(ir.runEndFacts(runDir)); sayReplaced(ir.closeReplaced({ repoDir, runDir, now: ir.runEndFacts(runDir).prUrl }), o.json);
    return rc;
  } finally { view(); rec?.release(); }
}
const sayReplaced = (line: string | null, json: boolean): void => { if (line) (json ? process.stderr : process.stdout).write(`loki: ${line}\n`); };
/** What the person was quoted at the start of this run, for the sessions that go on with it: the run's own record of it, with the size it was given. */
export function quoteOf(events: readonly EventEnvelope[]): NodeJS.ProcessEnv {
  const quote = events.find((e) => e.type === "run.started")?.data["quote"], size = events.findLast((e) => e.type === "variant" && typeof e.data["size"] === "string")?.data["size"];
  return quote && typeof quote === "object" ? { LOKI_E10_COST_ESTIMATE: JSON.stringify({ ...quote, ...(size ? { size } : {}) }) } : {};
}
/** The end of a run as a person sees it, however it was started or gone on with: its one result (output.ts endOfRun), and under --json the same result as data.
 *  The details go to HANDOFF.md. outcome: what the run ended with; null for one that only had its pull request opened. Returns the exit code. */
async function sayEnd(o: { repoDir: string; runId: string; json: boolean; sinceMs: number; outcome: Outcome | null; stop?: string | null }): Promise<number> {
  const runDir = join(o.repoDir, ".loki", "runs", o.runId), events = readEvents(join(runDir, "events.jsonl")), r = resultOfRun(runDir, o.runId); if (!r) return 1;
  const started = events.find((e) => e.type === "run.started")?.data ?? {}, done = events.findLast((e) => e.type === "run.completed")?.data ?? {}, sealed = events.findLast((e) => e.type === "receipt.sealed")?.data, tampered = events.some((e) => e.type === "tamper.detected"), f = fold(events);
  const { usd, pc } = runSummaryCost(events, tampered, o.repoDir), outcome = o.outcome ?? shownOutcome(r, outcomeOf((r.verdict ?? "FAILED") as Verdict, false, null, tampered, true)), provider = String(started["provider"] ?? "claude"), draft = events.findLast((e) => e.type === "pr.opened")?.data["draft"] === true;
  const cost = usd === null && endedCostUsd(events, tampered, join(o.repoDir, ".loki")) === 0 ? NO_MODEL_COST : costText({ usd, provider, tokens: summaryTokens(f, events.some((e) => e.type === "cost")), ...summaryCache(events, tampered), note: !tampered && events.some((e) => e.type === "cost" && e.data.source === "cli-invoker-unmetered") ? "CLI invoker records no cost" : null, partialUsd: pc.usd, measuredSessions: pc.measured, totalSessions: pc.total });
  const intake = f.stages["intake"]?.type === "stage.completed" ? f.stages["intake"].data : undefined, base = runBaseOverride(events) ?? intake?.["base_sha"], baseSha = typeof base === "string" ? base : null;
  const map = (await import("../features/contract.ts")).writeFromEngine10(o.repoDir, join(o.repoDir, ".loki"), runDir, started["task_source"] === "issue" ? null : String(intake?.["task"] ?? ""), events); // REQTRACE: also removes an earlier run's stale map when this run has no requirements
  const watch = await import("../commands/issues_watch.ts"); watch.noteOpenedPr(r.pr_url); // the start follows it once it has ended
  const more = writeHandoff({ following: watch.followsAfter(), result: r, requirements: map?.requirements ?? null, sinceMs: o.sinceMs, repoDir: o.repoDir, runId: o.runId, events, outcome, prUrl: r.pr_url, draft: r.pr_url ? draft : r.verdict !== "VERIFIED", usd, partialUsd: pc.usd, measuredSessions: pc.measured, totalSessions: pc.total, elapsedS: Number(done["wall_s"] ?? (Date.now() - o.sinceMs) / 1000), notProven: Array.isArray(done["not_proven"]) ? done["not_proven"].map(String) : [], baseSha, stats: diffStat(o.repoDir, baseSha, runHead(o.repoDir, o.runId)) }) ? ".loki/review/HANDOFF.md" : null;
  const receipt = readReceiptJson(join(runDir, "receipt.json"));
  let reach = null;
  try { if (!r.pr_url) reach = reachSection(JSON.parse(readFileSync(join(runDir, "estate-reach.json"), "utf8"))); } catch { /* no system was found, so no file */ }
  const head = await (await import("../util/sealed_head.ts")).mergeHeadOf(o.repoDir, o.runId, runHead(o.repoDir, o.runId));
  if (o.json) process.stdout.write(`${JSON.stringify({ ok: EXIT[outcome] === 0, outcome, stop: o.stop ?? null, run_id: o.runId, receipt_sha256: tampered ? null : sealed?.["receipt_sha256"] ?? null, isolation: started["isolation"] ?? null, result: r })}\n`);
  else process.stdout.write(`${endOfRun(r, { draft, note: withdrawnNote(usedWithdrawn(o.repoDir, o.runId).length), cost: [cost, quotedLine(quoteOf(events))].filter(Boolean).join(", "), models: modelsLineOf(events), kept: keptLines(events), more: [more, longestPartLine(events)].filter(Boolean).join("; ") || null, unsigned: unsignedNote(receipt), numbers: tampered ? null : receiptNumbers(receipt), merge: mergeLine(r, head, draft), reach, dashboard: await dashboardLink(o.repoDir, o.runId) }).join("\n")}\n`);
  const first = firstLabelLine(r.label); // #923: also kept under --json, where nothing is printed
  if (first && !o.json) process.stdout.write(`${first}\n`);
  return exitCodeOf(outcome);
}
/** The pull request step of a run that holds its issue: asked once more first, so a run that was taken over opens nothing. */
const heldPr = (pr: PrStep, rec: { holds(): boolean } | null): PrStep => async (p) => (rec && !rec.holds() ? { url: null, draft: false, existing: null, notProven: ["PR not opened: could not confirm ownership of this issue"] } : pr(p));
/** What a person sees while a run works: the live console or line, the stage lines under --verbose, nothing under --json. Returns the stop. */
function liveView(o: { repoDir: string; eventsPath: string; provider: string; json: boolean; verbose: boolean }): () => void {
  if (o.json) return () => {};
  const first = firstRunStep("run started", "When it ends, Loki says what it did and what is left for you.");
  if (first) process.stdout.write(`${first}\n`);
  const t0 = Date.now(), from = existsSync(o.eventsPath) ? readEvents(o.eventsPath).length : 0; let stop = (): void => {}, tick: ReturnType<typeof setInterval> | null = null;
  const follow = (f: (e: EventEnvelope) => void): ReturnType<typeof setInterval> => setInterval(() => { if (existsSync(o.eventsPath)) { clearInterval(wait); stop = tail(o.eventsPath, (e) => { if (e.seq >= from) f(e); }, { intervalMs: 250 }); } }, 100);
  let wait: ReturnType<typeof setInterval>;
  if (o.verbose) {
    const cand = new CandidateView({ repoDir: o.repoDir, columns: terminalWidth() }), seen: EventEnvelope[] = []; // AWE-1: the candidate diff and check ticks too; stage lines carry the run spend so far
    wait = follow((e) => {
      seen.push(e); cand.onEvent(e, (l) => { process.stdout.write(`${l.join("\n")}\n`); }); const clockS = (Date.parse(e.ts) - t0) / 1000, d = e.data;
      if (e.type.startsWith("stage.") && e.type !== "stage.started") process.stdout.write(formatStageLine({ clockS, name: String(e.stage), status: e.type === "stage.completed" ? "done" : e.type === "stage.failed" ? "failed" : "skipped", durationS: Number(d.duration_s ?? 0), detail: String(d.reason ?? d.summary ?? ""), spend: spendSoFar(seen, join(o.repoDir, ".loki")) }) + "\n");
      else if (e.type === "heartbeat") process.stdout.write(formatHeartbeatLine({ clockS, stage: String(e.stage), waitingOn: `${o.provider} session`, elapsedS: Number(d.elapsed_s ?? 0), usd: spendNow(seen, null, { lokiRoot: join(o.repoDir, ".loki") }).usd, diff: d.diff as { files: number; insertions: number; deletions: number } | null, running: (d.running as { tool: string; elapsed_s: number; what?: string } | undefined) ?? null }) + "\n");
    });
    return () => { clearInterval(wait); stop(); };
  }
  const line = consoleOn() ? new LiveConsole({ write: (x) => { process.stdout.write(x); }, repoDir: o.repoDir }) : new LiveLine({ tty: !!process.stdout.isTTY, write: (x) => { process.stdout.write(x); }, columns: terminalWidth(), graceS: 3, repoDir: o.repoDir }); // a terminal gets the live console (LOKI_CONSOLE=0 keeps the one-line status); pipes and CI keep the plain lines
  if (process.env.LOKI_CONTROL_PLANE_URL) line.setUrl(process.env.LOKI_CONTROL_PLANE_URL);
  tick = setInterval(() => line.tick(), 1000); wait = follow((e) => line.onEvent(e));
  return () => { clearInterval(wait); if (tick) clearInterval(tick); stop(); line.clear(); };
}
/** `loki resume [run]` is `loki start` with nothing named, or with the run named. */
export const resumeMain = (args: string[]): Promise<number> => {
  // Only the shell's bare recovery probe may fall through to a legacy
  // pause. A selected run can itself stop for budget (3) or usage (64).
  const probe = !args.length && process.env.LOKI_LEGACY_RESUME_PROBE === "1";
  delete process.env.LOKI_LEGACY_RESUME_PROBE;
  return main(args.some(a => !a.startsWith("-") || a === "--spec" || a.startsWith("--spec=")) ? ["--resume", ...args] : args, probe ? 90 : 64);
};
export const runSummaryCost = (events: EventEnvelope[], tampered: boolean, repoDir: string): ReturnType<typeof summaryCost> => summaryCost(events, tampered, join(repoDir, ".loki"));
export async function main(args: string[], noGoalCode = 64): Promise<number> { // `loki "<task>"` (cli.ts routes every run here): P0 of one run, ending in the 5-line summary
  // The Hub supplies this binding to its local program driver only. No provider or subprocess needs it.
  const hubRequest = process.env.LOKI_HUB_GOAL_REQUEST;
  delete process.env.LOKI_HUB_GOAL_REQUEST;
  const localHubOriginItem = process.env.LOKI_LOCAL_HUB_RUN_ORIGIN;
  delete process.env.LOKI_LOCAL_HUB_RUN_ORIGIN;
  startFirstRunClock();
  const gone = await import("../commands/start.ts"); // one line per removed setting, then no child sees the name again
  for (const l of gone.removedSettingLines([], process.env)) process.stderr.write(`${l}\n`);
  const words: string[] = [], many: { limit?: number; parallel?: number } = {};
  let isoFlag: string | null = null; const isoDrop = new Set<number>(); // ISOLATION: the flag's value and the argv indexes the isolated child does not get
  let briefWords = false, eoo = false, resume = false, fresh = false, program = false, remote = false, repos: string[] = [], sources: string[] = [], quiet = false, label: string | null = null, specFile: string | null = null, prdFile: string | null = null, maxCost: string | null = null, noPr = false, sealPatch: string | null = null, deep = false, json = false, verbose = false, provider = process.env.LOKI_PROVIDER || "claude", providerNamed = Boolean(process.env.LOKI_PROVIDER);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (eoo) { words.push(a); continue; } // TEN-STABILITY-37, #759: after `--` every token is task text, a known flag included (route.sh puts the task there)
    if (a === "--no-pr") noPr = true;
    else if (a === "--deep") deep = true;
    else if (a === "--verified") process.env.LOKI_VERIFIED = "1"; // RW-03: the worker and every stage read the variable, so the flag and the variable are one switch
    else if (a === "--json") json = true;
    else if (a === "--verbose") verbose = true;
    else if (a === "--quiet") quiet = true; // OC-OUTPUT: unified summary only
    else if (TIME_FLAGS[a.split("=")[0]!]) { const name = a.split("=")[0]!, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i], s = parseDurationS(v); if (s === null) { process.stderr.write(`loki: ${name} needs a duration (seconds, or 90m / 2h), got '${v ?? ""}'\n`); noteRefusal("unsupported_flag"); return 2; } process.env[TIME_FLAGS[name]!] = String(s); } // NO-DEFAULT-BUDGET: the user's opt-in time limits
    else if (a === "--max-cost") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --max-cost needs a value\n"); noteRefusal("unsupported_flag"); return 2; } maxCost = v; i++; } // TEN-STABILITY-63: a missing or flag-shaped value exits 2 instead of becoming ""
    else if (a.startsWith("--max-cost=")) maxCost = a.slice(11); // TEN-STABILITY-38: exact flag only, so --max-costly is an unknown flag
    else if (a === "--provider") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --provider needs a value\n"); noteRefusal("unsupported_flag"); return 2; } provider = v; providerNamed = true; i++; } // TEN-UX-33: a missing or flag-shaped value never silently keeps the env provider or eats the next flag
    else if (specFile !== null && (a === "--spec" || a.startsWith("--spec="))) { process.stderr.write("loki: supply one --spec file\n"); return 2; }
    else if (a === "--spec") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --spec needs a value\n"); noteRefusal("unsupported_flag"); return 2; } specFile = v; i++; } // TEN-STABILITY-63
    else if (a.startsWith("--spec=")) specFile = a.slice(7);
    else if (a === "--prd") { const v = args[i + 1]; if (v === undefined || v === "") { process.stderr.write("loki: --prd needs a file\n"); noteRefusal("prd_missing"); return 2; } prdFile = v; i++; } // BIG-SPEC: a spec of any size arrives as its file, never as one argv string
    else if (a.startsWith("--prd=")) prdFile = a.slice(6);
    else if (a === "--host" || a.startsWith("--host=")) { const v = a.includes("=") ? a.slice(7) : args[++i], h = v === undefined ? null : cleanHost(v); if (h === null) { process.stderr.write("loki: --host needs the host name of your GitHub server, such as ghe.example.com, with an optional port: no scheme, user or path\n"); noteRefusal("unsupported_flag"); return 2; } process.env.GH_HOST = h; } // #996: the server owner/repo#N means; gh, git and every worker read the one variable
    else if (a === "--resume") resume = true;
    else if (a === WORDS_FLAG) briefWords = true; // #765: the router marked the task as the words of a --brief, never an issue reference
    else if (a === "--allow-unpinned-agent") process.env.LOKI_ALLOW_UNPINNED_AGENT = "1"; // #945: run on an agent other than the one its adapter was tested with; the statement says so
    else if (a === "--fresh") fresh = true; // SB-12: skip the interrupted-run offer
    else if (a === "--split") process.env.LOKI_TEXT_SPLIT = "1"; // #815: one switch with LOKI_TEXT_SPLIT=1 (engine10/sizing.ts textSplitOn)
    else if (a === "--program") program = true; // #827: deliver the goal as a program (plan/driver.ts startProgram); entry by this request only
    else if (a === "--repo" || a.startsWith("--repo=")) { const v = a.includes("=") ? a.slice(7) : args[++i]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --repo needs a checkout folder\n"); noteRefusal("unsupported_flag"); return 2; } repos.push(v); } // fleet lane 10 (#828): with --program, another repository the program may change (repeatable)
    else if (a === "--source" || a.startsWith("--source=")) { const v = a.includes("=") ? a.slice(9) : args[++i]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --source needs a file\n"); noteRefusal("unsupported_flag"); return 2; } sources.push(v); } // with --program: a research note, feedback export or prototype file the goal is planned from (repeatable)
    else if (a === "--hub") remote = true; // fleet lane 5 (#828): with --program, every part runs on a Hub worker (refused at start when no Hub work queue answers). Not --remote: the removed legacy `--remote URL` is still refused with its own line by the shell front
    else if (!eoo && /^--isolation(=|$)/.test(a)) { const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --isolation needs a value: none, or one or two of worktree or checkout with container or host\n"); noteRefusal("unsupported_flag"); return 2; } isoFlag = isoFlag === null ? v : `${isoFlag},${v}`; isoDrop.add(i); if (!a.includes("=")) isoDrop.add(++i); } // ISOLATION (#232): the run's own worktree; CONTAINER (#828): a second --isolation adds to the first (-w with --isolation container)
    else if (a === "--base-current") process.env.LOKI_BASE_CURRENT = "1"; // PR-BASE (1 of 2): build on the current branch; the pull request then targets that branch (util/base_guard.ts prBasePlan)
    else if (a === "--label") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --label needs a value\n"); noteRefusal("unsupported_flag"); return 2; } label = v; i++; } // MANY: `loki start owner/repo --label L` runs every open issue carrying the label
    else if (a.startsWith("--label=")) label = a.slice(8);
    else if (!eoo && /^--(parallel|limit)(=|$)/.test(a)) { // MANY: `loki start owner/repo --label L --limit N --parallel K`, checked with the bounds of `loki issues run` (issues_run.ts parseIssuesArgs)
      const name = a.split("=")[0]!, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i], p = (await import("../commands/issues_run.ts")).parseIssuesArgs([name, v ?? ""]);
      if (typeof p === "string") { process.stderr.write(`loki: ${p}\n`); noteRefusal("unsupported_flag"); return 2; }
      many[name === "--limit" ? "limit" : "parallel"] = name === "--limit" ? p.limit : p.parallel;
    }
    else if (a === "--seal-existing") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("loki: --seal-existing needs a patch file\n"); noteRefusal("unsupported_flag"); return 2; } sealPatch = resolve(v); noPr = true; i++; } // CW-12: the changes already exist as this patch; implement applies it instead of running a session, and no PR is ever opened
    else if (!eoo && ROLE_FLAG_ENV.has(a.includes("=") ? a.slice(0, a.indexOf("=")) : a)) { // ROLE-MODELS: --plan-model M ... --models plan=M,...; validated with the rest below
      const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
      if (v === undefined || v === "" || (!a.includes("=") && v.startsWith("-"))) { process.stderr.write(`loki: ${name} needs a value\n`); noteRefusal("unsupported_flag"); return 2; }
      process.env[ROLE_FLAG_ENV.get(name)!] = v;
    }
    else if (a === "--" && !eoo) eoo = true; // TEN-STABILITY-37: `--` ends options, the rest is task text
    else if (a.startsWith("--") && gone.removedSettingLines([a, args[i + 1] ?? ""], {}).length > 0) { // the flag after a bare task, which route.sh hands on unread
      process.stderr.write(`${gone.removedSettingLines([a, args[i + 1] ?? ""], {})[0]}\n`);
      noteRefusal("unsupported_flag");
      return 2;
    }
    else if (!eoo && /^--?[A-Za-z][\w-]*(=\S*)?$/.test(a)) { process.stderr.write(`loki: unknown flag ${a}\nusage: loki "<task>" [--no-pr] [--deep] [--verified] [--json] [--verbose] [--quiet] [--max-cost N] [--max-time DUR] [--verify-max-time DUR] [--provider P] [--host HOST] [--spec F] [--seal-existing PATCH] [--resume] [--fresh] [--program [--hub] [--source FILE]] [--base-current] [--allow-unpinned-agent] [--isolation none|worktree|checkout[,container|,host]] [--plan-model M --dev-model M --test-model M --review-model M --advisor-model M --helper-model M --escalate-model M | --models plan=M,...] [-- <task>]\n`); noteRefusal("unsupported_flag"); return 2; } // flag-shaped only: a PRD body starting with "- item" or "---" has whitespace and stays task text
    else words.push(a);
  }
  let task = words.join(" ").trim();
  if (hubRequest !== undefined && (!program || !briefWords || !task || remote || fresh || resume || repos.length ||
      prdFile !== null || specFile !== null || sealPatch !== null || deep || json || label !== null)) {
    process.stderr.write("loki: the local Hub request requires its original text program.\n");
    return 2;
  }
  if (resume && (prdFile !== null || words.length > 1 || (words.length === 1 && !/^e10-[A-Za-z0-9-]+$/.test(words[0]!)))) {
    process.stderr.write("loki: --resume takes one optional run id, not a replacement task.\n"); return 2;
  }
  if (prdFile !== null && !task) { // BIG-SPEC: the spec's text (a small one) or the pointer form naming the file (util/spec_file.ts specTaskText); never capped
    let abs = resolve(prdFile), text: string;
    try { abs = realpathSync(abs); text = readFileSync(abs, "utf8"); } catch { process.stderr.write(`loki: cannot read the spec file ${abs}\n`); noteRefusal("prd_missing"); return 2; }
    task = specTaskText(abs, text).trim();
  }
  if (resume && specFile !== null) { process.stderr.write("loki: resume uses the frozen specification. Start a new run to supply --spec.\n"); return 2; }
  // a resume, and a start that goes on with a stopped run, ask for this one: the run's own record is held against it. A name no start knows keeps its own refusal.
  if (providerNamed && (resume || VALID_PROVIDERS.has(provider))) process.env.LOKI_PROVIDER = provider;
  if (resume) return goOnHere(words[0], { isolation: isoFlag, noPr, json, verbose, quiet, maxCost });
  delete process.env.LOKI_E10_SPEC_PATH;
  delete process.env.LOKI_E10_SPEC_SHA256;
  let spec: LoadedSpec | null = null;
  if (specFile !== null) { // SPEC-FIRST-INTENT: refuse a spec that does not parse (exit 2, with the line) before any run state exists
    if (process.env.LOKI_E10_ISSUE_JSON) { process.stderr.write("loki: cannot combine --spec with issue intake\n"); return 2; }
    try { spec = loadSpecFile(resolve(specFile)); } catch (e) { process.stderr.write(`loki: ${(e as Error).message}\n`); noteRefusal("prd_missing"); return 2; }
    if (!task) task = spec.task;
  }
  if (sources.length && !program) { process.stderr.write("loki: --source names a file a goal is planned from; give it with --program\n"); noteRefusal("unsupported_flag"); return 2; }
  if (repos.length && !program) { process.stderr.write("loki: --repo names another repository a program may change; give it with --program\n"); noteRefusal("unsupported_flag"); return 2; } // fleet lane 10 (#828)
  if (!task && !fresh && process.env.LOKI_NO_RESUME !== "1" && !process.env[SPLIT_PART_ENV] && !process.env.LOKI_MILESTONE) { // #827: a bare `loki start` continues the open program in this checkout, else the repository's newest stopped run
    let rd = ""; try { rd = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { /* not a repo */ }
    const open = rd && existsSync(join(rd, ".loki", "milestones")) ? (await import("../plan/record.ts")).openProgramFor(rd) : null;
    if (open) { const iso = await settleIsolation(isoFlag, provider, rd); if (typeof iso === "number") return iso; // #828: the resumed program's parts keep an asked-for container
      const cap = resolveCap(maxCost, rd); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; } return (await import("../plan/driver.ts")).startProgram({ repoDir: rd, noPr, provider, capUsd: cap.usd, capNamed: maxCost !== null, goal: open.rec.goal }); }
    const went = rd ? await (await import("../commands/issues_run.ts")).goOnWithNewest(rd, noPr, [...(maxCost !== null ? ["--max-cost", maxCost] : []), ...(json ? ["--json"] : []), ...(verbose ? ["--verbose"] : []), ...(quiet ? ["--quiet"] : [])]) : null; if (typeof went === "number") return went; if (went !== null) { task = went; args = [...args, went]; }
  }
  if (!task) { process.stderr.write('loki: no goal given.\nusage: loki "<goal>"   (or: loki start <prd.md | owner/repo#N>)\n'); noteRefusal("prd_missing"); return noGoalCode; } // L009: a bare `loki start` or `loki quick` ends here (with no stopped run to go on with), never in the legacy loop
  if (spec === null) { const r = (await import("../util/one_line_goal.ts")).refuseCommandGoal(task); if (r !== null) return r; } // run safety: "status --help" passed as one argument is a command typed in quotes, never a run
  if ((many.limit !== undefined || (many.parallel !== undefined && !program)) && (spec !== null || sealPatch !== null || process.env.LOKI_UNIT_ID || briefWords || (await import("../commands/issues_run.ts")).manyIssueRefs(task, label) === null)) { // MANY: refused before any clone or run state; a malformed many-issue start is refused below with its own reason
    process.stderr.write("loki: --limit and --parallel run several issues at once: loki start owner/repo --label L [--limit N] [--parallel K] (or two or more owner/repo#N refs)\n"); noteRefusal("unsupported_flag"); return 2;
  }
  { const no = (await import("../util/one_line_goal.ts")).hostRefusal(readOriginUrl(process.cwd())); if (no !== null) { process.stderr.write(`loki: ${no}\n`); noteRefusal("unsupported_flag"); return 2; } } // #996: before any clone, issue read or spend
  if (spec === null && sealPatch === null && !process.env.LOKI_UNIT_ID && !briefWords) { // ANYWHERE: a GitHub issue started outside a checkout of its repository runs in Loki's own clone (util/one_line_goal.ts startPlace)
    const g = await import("../util/one_line_goal.ts"), slug = g.startSlug(task, label), root = join(homedir(), ".loki", "checkouts");
    const inOwn = ((): boolean => { try { return realpathSync(process.cwd()).startsWith(realpathSync(root) + sep); } catch { return false; } })(); // already inside one of Loki's clones: never clone again (a renamed repository would otherwise loop)
    if (slug && !inOwn) {
      let remotes: string[] | null = null;
      // lead ruling 11: a folder of Loki's repository records (the Hub starts in <record>, not a git repository) is outside every checkout, also when
      // HOME itself is a git work tree that would otherwise enclose it; only a managed worktree under <record>/worktrees/<run id> is a checkout there
      const inRecords = ((): boolean => { try { const rr = realpathSync(join(process.env.HOME || homedir(), ".loki", "repos")) + sep, here = realpathSync(process.cwd()) + sep; return here.startsWith(rr) && !/\/worktrees\/e10-[A-Za-z0-9-]+\//.test(here.slice(rr.length - 1)); } catch { return false; } })();
      if (!inRecords) try { const top = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); remotes = safeGit(top, ["remote"]).split("\n").map((r) => r.trim()).filter(Boolean).map((r) => { try { return safeGit(top, ["remote", "get-url", r]).trim(); } catch { return ""; } }).filter(Boolean); } catch { /* not a git checkout */ }
      if (g.startPlace(slug, remotes) === "clone") {
        // Builder 2: the repository's record and its Loki-owned bare base mirror.git (fetched under mirror.lock); the run works in a worktree of it
        const ir = await import("../commands/issues_run.ts"), mb = ir.mirrorBase(slug);
        if (!mb.ok) { process.stderr.write(`loki: this folder is not a checkout of ${slug} and Loki could not prepare its own copy: ${mb.error}. Fix: check the network and HTTPS_PROXY and that gh can read ${slug} (${loginCommand(ghHost())}), or cd into a checkout of ${slug}\n`); noteRefusal("other"); return 2; }
        const refs = ir.manyIssueRefs(task, label);
        if (typeof refs === "string") { process.stderr.write(`loki: ${refs}\n`); noteRefusal("unsupported_flag"); return 2; }
        const iso = await settleIsolation(isoFlag, provider, null); if (typeof iso === "number") return iso;
        if (refs) { // several issues: each in its own worktree of the mirror, each with its own lease and (from the Hub) its own cap
          const cap = resolveCap(maxCost, mb.base.record); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; }
          return ir.startMany({ repoDir: mb.base.record, slug: refs.slug, numbers: refs.numbers, label: refs.label, noPr, capUsd: cap.usd, provider: providerNamed ? provider : null, managed: mb.base, ...many });
        }
        process.stderr.write(`loki: this folder is not a checkout of ${slug}; the run works in a worktree of Loki's own copy under ${mb.base.record}\n`);
        const cap = resolveCap(maxCost, mb.base.record); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; }
        return runInManaged({ base: mb.base, args: args.filter((_, k) => !isoDrop.has(k)), capUsd: cap.usd, task, words: false, json, where: "mirror" });
      }
    }
  }
  let repoDir: string;
  try {
    repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  } catch { // TEN-UX-01-F1: the one shared first-run mechanism (empty folder only) runs before the repo check, not only in preflight
    const i = await (await import("../util/first_run_repo.ts")).initEmptyRepo(process.cwd(), process.env);
    if (!i.notice) { process.stderr.write(`loki: ${i.fatal ?? "not inside a git repository"}\n`); noteRefusal("not_a_repo"); return 2; }
    process.stderr.write(`loki: ${i.notice}\n`);
    madeThisRepo = true;
    try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { process.stderr.write("loki: not inside a git repository\n"); noteRefusal("not_a_repo"); return 2; }
  }
  delete process.env.LOKI_FIRST_RUN_FILES; // read only by the first-run init above; never handed to a model session
  let linkedProgram = hubRequest !== undefined;
  const mayContinueGoal = !spec && sealPatch === null && !deep && !json && !process.env.LOKI_UNIT_ID &&
    !process.env.LOKI_MILESTONE && !process.env[SPLIT_PART_ENV] &&
    (briefWords || !isIssueTask(task));
  if (linkedProgram || ((program || mayContinueGoal) && existsSync(join(repoDir, ".loki", "milestones")))) {
    const goals = await import("../plan/record.ts");
    const stored = goals.readProgram(repoDir, task)?.rec;
    const prior = !fresh && (program || (process.env.LOKI_NO_RESUME !== "1" && !stored?.complete && stored?.wanted !== "stopped")) ? stored : undefined;
    const request = hubRequest === undefined ? prior?.hub_request : goals.hubGoalInvocation(hubRequest, repoDir, task);
    if (request === null || (request !== undefined && (!goals.hubGoalRequest(request, repoDir, task) ||
        (prior && !isDeepStrictEqual(prior.hub_request, request)) || remote))) {
      process.stderr.write("loki: the local Hub request does not match this checkout and goal.\n");
      return 2;
    }
    if (request?.assignment || (stored?.hub_request?.assignment && !stored.complete)) {
      process.stderr.write("loki: only the original leased worker can run this delegated Hub goal.\n");
      return 2;
    }
    linkedProgram = request !== undefined;
    if (linkedProgram) { program = true; noPr = true; }
  }
  if (!providerNamed) { // the project's saved choice (`loki provider set`), after --provider and LOKI_PROVIDER: a removed or unknown one is refused with how to clear it
    const rp = resolveRunProvider(undefined, process.env, repoDir);
    if (rp.refusal) { process.stderr.write(rp.refusal); noteRefusal("no_provider"); return 2; }
    if (rp.source === "saved") { provider = rp.provider; providerNamed = true; process.env.LOKI_PROVIDER = rp.provider; }
  }
  { // ISOLATION (#232): after the provider is settled (the child inherits it) and before the many-issue split, the folder lock and any run state
    const iso = await settleIsolation(isoFlag, provider, repoDir); if (typeof iso === "number") return iso;
    if (linkedProgram && iso.mode === "worktree" && iso.named) {
      process.stderr.write("loki: continue this Hub goal in its original checkout. Its parts use managed worktrees.\n");
      return 2;
    }
    if (iso.mode === "worktree") { const cap = resolveCap(maxCost, repoDir); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; } const r = await runIsolated({ repoDir, args: args.filter((_, k) => !isoDrop.has(k)), capUsd: cap.usd, task, label, words: briefWords, spec: spec !== null, sealPatch: sealPatch !== null, json, byDefault: !iso.named, program }); if (r !== null) return r; }
  }
  if (spec === null && sealPatch === null && !process.env.LOKI_UNIT_ID && !briefWords) { // MANY: several issues of one repository (two or more refs, or owner/repo --label L) run at once, each a whole-issue run in its own worktree with its own pull request and label (commands/issues_run.ts startMany); one issue takes the single path below
    const ir = await import("../commands/issues_run.ts"), refs = ir.manyIssueRefs(task, label);
    if (typeof refs === "string") { process.stderr.write(`loki: ${refs}\n`); noteRefusal("unsupported_flag"); return 2; }
    if (refs) { const cap = resolveCap(maxCost, repoDir); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; } return ir.startMany({ repoDir, slug: refs.slug, numbers: refs.numbers, label: refs.label, noPr, capUsd: cap.usd, provider: providerNamed ? provider : null, ...many }); }
  }
  const olg = await import("../util/one_line_goal.ts"); // R01: infer provider and publish mode instead of refusing; the one-line note says what was assumed
  if (spec === null && !briefWords) { const g = olg.goalRef(task, readOriginUrl(repoDir), (s) => ISSUE_RE.test(s) || parseTrackerRef(s) !== null); if (g) { task = g.ref; process.stderr.write(`${g.note}\n`); } else if (/^#\d+$/.test(task.trim()) && process.env.LOKI_GOAL_REF !== "0") { process.stderr.write(`loki: ${task.trim()} names an issue of this checkout's GitHub repository, and this folder has no origin on ${ghHost() ?? "github.com"}; give the issue as owner/repo#N or its URL\n`); noteRefusal("other"); return 2; } } // FR01: a pasted issue URL, "#N" or "fix #N" reaches the issue path; a bare "#N" with no GitHub origin is refused, never run as the text "#N"
  const inferred = olg.inferProvider(process.env, providerNamed); if (inferred) { provider = inferred.provider; process.env.LOKI_PROVIDER = provider; process.stderr.write(`${inferred.note}\n`); }
  const isoTier = await readyTier(provider); // ISOLATION TIER (#827, fleet lane 3): after the provider is final; printed with the start lines, on run.started and in the --json result
  if (isoTier.tier.startsWith("container") && !containerAsked(process.env)) setBoundary("none", true, null); // an agent that runs only in a container, chosen after the isolation was settled: its checks go there too
  if (!isoTier.refuse) { const refused = await settleAgent(provider); if (refused !== null) return refused; }
  if (isoTier.refuse) { process.stderr.write(`loki: ${isoTier.refuse}\n`); noteRefusal("unsupported_flag"); return 2; } // asked for the OS sandbox and it is not here: never a weaker run than asked for
  if (containerAsked(process.env) && (await import("./stages/prove.ts")).proveOn(process.env)) process.stderr.write("loki: LOKI_E10_PROVE is off for this run: its scripts start servers on this machine, and this run's checks are in containers (--isolation worktree,host turns it on)\n");
  const modelVar = agentModelVar(provider); if (modelVar) process.env[modelVar] = (await import("../runner/provider_acp.ts")).agentModel(provider, process.env); // the one model whose endpoint its sessions may reach, named on every record
  if (isoTier.asked === "auto") process.env.LOKI_OS_SANDBOX = isoTier.tier === "process with OS sandbox" ? "on" : "off"; // auto is decided once, here: every worker and session inherits the answer the run printed, never a probe of its own
  let localReason: import("../util/one_line_goal.ts").LocalReason | null = null, localSay = "";
  let localGh: import("../util/one_line_goal.ts").GhState | undefined;
  if (!noPr && sealPatch === null) { const pf = await import("./preflight.ts"), pp = await pf.planWithSignIn(() => olg.publishPlan(readOriginUrl(repoDir), () => pf.ghReady(process.env as Record<string, string>), (at) => import("../integrations/other_hosts.ts").then((m) => m.hostReady(repoDir, at))), { repoDir, noAsk: json || quiet }); localReason = pp.reason; localSay = pp.say ?? ""; localGh = pp.gh; noPr = pp.noPr; const note = olg.publishNote(pp.reason, pp.say, pp.gh); if (note) process.stderr.write(`${note}\n`); }
  const irm = await import("../commands/issues_run.ts"), parentEnds = process.env[irm.RECORD_END_ENV] === "parent";
  const workTask = specRequest(task, spec);
  let from: import("../commands/issues_run.ts").StartFrom = { work: null, cont: null, closes: null, left: null };
  if (sealPatch === null && !program) { // the one decision of a start, before any spend: go on with the stopped attempt or the open pull request, say there is nothing to do, or start (over)
    let record: string | null = null; if (!irm.subRun(repoDir, process.env)) try { const rr = await import("../util/repo_record.ts"); record = rr.recordDir(rr.repoId(repoDir)); } catch { /* no record: this folder's own runs only */ }
    const lim = resolveCap(maxCost, repoDir); if ("error" in lim) { process.stderr.write(`loki: ${lim.error}\n`); return 2; }
    const d = await irm.takeStep({ record, repoDir, task: workTask, isIssue: spec === null && !briefWords && isIssueTask(task), noPr, fresh, json, capUsd: lim.usd, said: parentEnds, flags: [...(json ? ["--json"] : []), ...(verbose ? ["--verbose"] : []), ...(quiet ? ["--quiet"] : [])] });
    if (typeof d === "number") { if (d === 2) noteRefusal("other"); return d; } from = d;
  }
  // acc-156: a claude run whose user named no model starts on DEFAULT_SESSION_MODEL (util/claude_model.ts) as a session pin, exactly as `--session-model <it>` would,
  // instead of the Claude CLI's own account default (Opus on many plans). The choice and why go on the start line and the receipt (LOKI_SESSION_MODEL_SOURCE).
  let modelWhy: string | null = null;
  if (provider === "claude") {
    let ch: import("../util/claude_model.ts").SessionModelChoice;
    try { ch = (await import("../util/claude_model.ts")).chooseSessionModel(process.env); } catch (err) { process.stderr.write(`loki: ${err instanceof Error ? err.message : String(err)}\n`); return 2; }
    if (ch.pin) process.env.LOKI_SESSION_MODEL = ch.pin;
    process.env.LOKI_SESSION_MODEL_SOURCE = ch.source; modelWhy = ch.why;
  }
  let roleLine = ""; try { const cm = await import("../util/claude_model.ts"); cm.roleSettings(process.env); const ce = cm.roleValueError(process.env, provider) ?? cm.roleConflictError(process.env, provider); if (ce) throw new Error(ce); roleLine = [cm.roleStartLine(process.env, provider), provider === "claude" ? cm.fableRawApiNote(process.env) : ""].filter(Boolean).join("\n"); } catch (err) { process.stderr.write(`loki: ${err instanceof Error ? err.message : String(err)}\n`); return 2; } // ROLE-MODELS: a bad role value is refused before any call, never dropped
  const checkoutYaml = (process.env[ISOLATED_ENV] ?? "") !== "" ? join((await import("../util/run_outputs.ts")).policyRootDir(repoDir), "loki.yaml") : ""; // a run in a worktree of its own: the person's file is in the checkout, committed or not
  const resolved = resolveModelPolicy({ env: process.env, adapter: provider, runModel: resolveModel(provider), repoDir, ...(checkoutYaml && existsSync(checkoutYaml) ? { file: checkoutYaml } : {}) });
  if ("error" in resolved) { process.stderr.write(`loki: ${resolved.error}\n`); noteRefusal("other"); return 2; }
  const preset = process.env[irm.PRESET_RUN_ENV] ?? ""; delete process.env[irm.PRESET_RUN_ENV]; delete process.env[irm.RECORD_END_ENV]; // Builder 2: read once, never inherited further
  const runId = irm.RUN_ID_RE.test(preset) && (process.env[ISOLATED_ENV] ?? "") !== "" ? preset : irm.freshRunId(); // a managed parent named the worktree and branch after this id
  const pick = await (await import("../runner/router/choose_start.ts")).chooseAtStart({ env: process.env, provider, repoDir, runId, runModel: resolveModel(provider), policy: resolved, task }), policy = pick.policy, startOn = { ...startSettings(resolved, process.env, resolveModel(provider)), ...pick.env };
  for (const [k, v] of Object.entries(startOn)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (startOn["LOKI_SESSION_MODEL_SOURCE"]) modelWhy = pick.choice?.chosen ? pick.choice.because : `${policy.file} model_policy`;
  const runDir = join(repoDir, ".loki", "runs", runId);
  const yamlLine = gone.removedYamlLine(repoDir); if (yamlLine) process.stderr.write(`${yamlLine}\n`);
  const cap = resolveCap(maxCost, repoDir); if ("error" in cap) { process.stderr.write(`loki: ${cap.error}\n`); return 2; } const ownCap = cap.usd; { const bs = await budgetStart(repoDir, runId, cap, process.env, { provider }); if (bs !== null) return bs; } // B3: budgets as policy, before any session; nothing declared = untouched
  const trackerRef = spec || briefWords ? null : parseTrackerRef(task), isIssue = !spec && !briefWords && (ISSUE_RE.test(task) || trackerRef !== null), model = resolveModel(provider), env: NodeJS.ProcessEnv = { ...process.env };
  if (fresh) for (const e of [env, process.env]) e.LOKI_E10_ALREADY_DONE_CHECK = "0"; // --fresh builds it whatever is there: the command an "already there" result offers
  env.LOKI_E10_RUN_PROVIDER = provider; // ROLE-MODELS: the worker's tool-less calls and role resolution read the run's provider (--provider sets only a local here)
  // The repository's record, and for an issue of it the lease and the claim, taken before the issue fetch and any spend. A live holder refuses (exit 2,
  // nothing run); every return from here releases them (the session's exit hook), the normal end below writes the end line.
  const recS = sealPatch === null && !trackerRef ? irm.recordSession({ repoDir, runId, runDir, task: workTask, isIssue, parentEnds, claim: !noPr }) : null;
  if (recS && "refused" in recS) { process.stdout.write(`loki: ${recS.refused}\n`); noteRefusal("other"); return 2; }
  if (recS?.note) process.stderr.write(`loki: ${recS.note}\n`);
  if (trackerRef && !process.env.LOKI_WRITEBACK_ISSUE) { process.env.LOKI_WRITEBACK_ISSUE = env.LOKI_WRITEBACK_ISSUE = trackerRef.key; process.env.LOKI_WRITEBACK_KIND = env.LOKI_WRITEBACK_KIND = trackerRef.source; } // writeback keys off the intake ref (direct `loki jira:KEY` path)
  { const rp = await (await import("../util/pr_lessons.ts")).replayKnownVerdict(repoDir, task, { fresh, json, skip: linkedProgram || isIssue || from.cont !== null || spec !== null || sealPatch !== null || deep, provider, model }); if (rp !== null) return rp; } // L007: an identical rerun with a known verdict replays at zero cost, before any run state; --fresh runs the full pipeline
  // The agreement this run starts under, asked of a person at the terminal before anything is paid for. A long goal is asked by its driver (plan/driver.ts).
  const toDriver = program || linkedProgram || (!isIssue && process.env.LOKI_NO_RESUME !== "1" && existsSync(join(repoDir, ".loki", "milestones")) && !!(await import("../plan/record.ts")).openProgramFor(repoDir, task));
  let agreement: import("../plan/record.ts").Agreement | undefined;
  const timeLimit = () => { const sized = deep ? null : resolveRunCapS(repoDir, cap.usd <= 0, env), dlS = deep ? deadlineCapS(env) : undefined; return { sized, capS: sized?.capS ?? (dlS === undefined ? deepCapS(env) : Math.min(deepCapS(env), dlS)) }; }; /* NO-DEFAULT-BUDGET: --deep has no 2700 s cap unless budgets are on; RUN-DEADLINE: a deep run honors the outer deadline too */
  const agree = async (goal: string): Promise<boolean> => {
    const ag = await import("../plan/agreement.ts"), route = ag.startRoute(process.env);
    const made = ag.makeAgreement({ goal, requester: ag.requesterOf(process.env, repoDir, route), limits: process.env.LOKI_UNIT_ID ? undefined : ag.limitWords(cap.usd, ((t) => t.sized?.ceilingS ?? t.capS)(timeLimit())) }); // a unit's limits are set after this; a sized cap can grow to its ceiling after the plan
    const under = await ag.approveStart(made, { env: process.env, route, ask: json || !ag.statesTerms(made) ? null : ag.terminalAsk(process.env), out: (s) => void (json ? process.stderr : process.stdout).write(s) });
    if (!under) { process.stdout.write("loki: the agreement was not approved; nothing was run\n"); noteRefusal("other"); return false; }
    agreement = under; return true;
  };
  if (!isIssue && !toDriver && sealPatch === null && !(await agree(spec ? spec.raw : task))) return 2;
  { // D61-11b: unit intake first (fails closed, so a unit is never split into a group); its frozen spec and cost cap reach the worker env
    const u = (await import("../features/speed/unit_mode.ts")).unitIntake(process.env, repoDir, cap.usd);
    if (u && !u.ok) { process.stderr.write(`loki: ${u.note}\n`); return 2; }
    if (u?.ok && u.note) process.stderr.write(`loki: ${u.note}\n`);
    if (u) { Object.assign(env, u.env); cap.usd = parseCapUsd(env.LOKI_E10_MAX_COST_USD) ?? cap.usd; }
  }
  if (!linkedProgram && spec === null && process.env.LOKI_SPEED !== "0" && !isIssue && from.cont === null) { const [rt, sl, vc] = await Promise.all([import("../features/speed/route.ts"), import("./stages/seal.ts"), import("./verify_cmd.ts")]); const g = await rt.maybeRunGroup(task, repoDir, groupEnv(process.env, cap.usd, repoDir), { provider, sealExisting: sealPatch !== null, seal: { receiptSha256: sl.receiptSha256, verifyReceipt: vc.verifyReceipt, refuse: (await import("../util/run_outputs.ts")).sealRefusal } }); if (g.code !== null) return g.code; task = g.task; } // D61-16: group entry; fallback runs on the text the group saw
  if (spec) { // the worker reads the snapshot of exactly the bytes hashed here, never the live file
    mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, "spec.snapshot.md"), spec.raw);
    for (const e of [env, process.env]) { e.LOKI_E10_SPEC_PATH = relative(repoDir, spec.path); e.LOKI_E10_SPEC_SHA256 = spec.sha256; e.LOKI_E10_REPO_DIR = repoDir; }
  }
  let continueFrom: string | null = null, continueTarget: string | null = null, syncLine: string | null = null, baseUnread: string | null = null, goesOnPr: string | null = null;
  const seed = cap.usd > 0 ? priorSpend(repoDir, task) : 0; env.LOKI_E10_MAX_COST_USD = String(cap.source === "budget" && seed > 0 ? Math.min(ownCap > 0 ? ownCap : Infinity, cap.usd + seed) : cap.usd); if (seed > 0) { env.LOKI_E10_SPENT_USD = String(seed); process.stderr.write(`loki: $${seed.toFixed(2)} already spent on this task by a run stopped at its limit counts toward the $${Number(env.LOKI_E10_MAX_COST_USD).toFixed(2)} limit\n`); } if (sealPatch !== null) { if (!existsSync(sealPatch)) { process.stderr.write(`loki: --seal-existing patch not found: ${sealPatch}\n`); return 2; } env.LOKI_E10_SEAL_EXISTING_PATCH = sealPatch; } if (!isIssue) env.LOKI_E10_TASK_TEXT = task;
  if (from.closes) irm.noteReplaces(runDir, from.closes);
  if (isIssue) {
    mkdirSync(runDir, { recursive: true }); // runDir must exist before the fetch child writes issue.json
    try { if (trackerRef) await fetchTrackerIssueToFile(trackerRef, join(runDir, "issue.json")); else fetchIssueToFile(task, join(runDir, "issue.json")); } catch (err) { // P1: deterministic, before any LLM
      const said = !trackerRef && (err as Error).message.startsWith("Command failed: ") && String((err as { stderr?: unknown }).stderr ?? "").trim() !== ""; // the child's stderr was already printed
      process.stderr.write(`loki: issue fetch failed: ${said ? "the issue could not be read; the reason is above" : (err as Error).message.split("\n")[0]}\n`);
      return 2;
    }
    if (sealPatch === null) { const j = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { title?: unknown; body?: unknown }; if (!(await agree([j.title, j.body].filter((x) => typeof x === "string").join("\n\n") || task))) return 2; }
    if (from.left) { const f = join(runDir, "issue.json"), j = JSON.parse(readFileSync(f, "utf8")) as { body?: unknown }; writeFileSync(f, JSON.stringify({ ...j, body: `${typeof j.body === "string" ? j.body : ""}${irm.leftTaskBlock(from.left)}` })); }
  }
  if (from.cont) { // the open pull request is gone on with: its branch, what it left open as the task, its own base
    const c = irm.prepareContinue(repoDir, runDir, from.cont); if (!c.ok) { process.stdout.write(`${c.line}\n`); return 2; } continueFrom = c.rec.base_sha;
    goesOnPr = from.cont.pr.url; const origin = readOriginUrl(repoDir), n = irm.runIssue(runDir)?.number, cc = origin && n ? irm.continueClaim({ runDir, runId, issue: n, cont: c.rec, sh: irm.claimSh(repoDir, origin) }) : null; if (cc && !cc.ok) { process.stdout.write(`${cc.line}\n`); noteRefusal("other"); return 2; }
    const onto = from.cont.pr.baseRef; if (onto && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(onto) && !onto.includes("..")) { continueTarget = `origin/${onto}`; try { const sy = (await import("../util/base_guard.ts")).continueBaseSync(repoDir, runDir, c.rec, continueTarget); if (sy.merge) continueFrom = sy.merge.target_sha; syncLine = sy.line; if (sy.unread) baseUnread = continueTarget; } catch (err) { process.stderr.write(`loki: base sync skipped: ${err instanceof Error ? err.message : String(err)}\n`); } } // BASE-SYNC (#762): the pull request's own base branch, fetched once; a moved target is merged in before the build
  }
  if (isIssue) {
    if (!trackerRef && sealPatch === null) { const pf = await import("../features/issue_preflight.ts"), note = pf.preflightStartLine(pf.runIssuePreflight({ repoDir, runDir, anyway: fresh }), goesOnPr); if (note) process.stderr.write(`${note}\n`); } // issue intake preflight: prior art, thread and freshness read with gh and git before any model call (read-only, never throws; LOKI_ISSUE_PREFLIGHT=0 opts out)
    if (!trackerRef && sealPatch === null && !deep && !json && continueFrom === null && !issueWholeFirst(process.env)) { const ep = await (await import("../commands/issues_run.ts")).startIssueEpic({ repoDir, runDir, noPr, provider, capUsd: cap.usd }); if (ep !== null) return ep; } // P12-46: under LOKI_ISSUE_WHOLE_FIRST=0 an issue whose text sizes large by structure goes down the MASS-2 split, each slice its own run; by default (WHOLE-FIRST) and on null the single path below runs the whole issue
    try { const l = (JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { labels?: unknown }).labels; for (const e of [env, process.env]) e[ISSUE_LABELS_ENV] = JSON.stringify(Array.isArray(l) ? l.filter((x) => typeof x === "string") : []); } catch { /* no labels: sizing uses the text alone */ } // one large rule (features/decompose.ts): the stages' sizeTask sees the issue's epic label, as triage and startIssueEpic do
  }
  if (!isIssue) for (const e of [env, process.env]) delete e[ISSUE_LABELS_ENV]; // a text goal never inherits an issue's labels
  const road = runRoad(task, { isIssue, spec: spec !== null, sealPatch: sealPatch !== null, provider }); for (const e of [env, process.env]) { if (road === "work") e[WORK_ROAD_ENV] = "1"; else delete e[WORK_ROAD_ENV]; } // RW-02 ONE ROAD: decided once, after the group entry above, and carried to every worker of the run; an inherited value never decides
  // PR-BASE begin (2 of 2): where the run starts and what its pull request targets, decided before the header and before any model spend (util/base_guard.ts prBasePlan). A run with no pull request, and a run whose HEAD is already in the target, change nothing here.
  for (const e of [env, process.env]) { delete e.LOKI_E10_START_FROM; delete e.LOKI_E10_PR_TARGET; } // never inherited: only this run's own plan sets them
  if (sealPatch === null) { const fc = claimFolder(repoDir, runId); if (!fc.ok) { process.stderr.write(`loki: ${folderBusyLine(repoDir, fc.owner, worktreeCommand(repoDir))}\n`); noteRefusal("other"); return 2; } if (fc.mode === "taken") process.env[RUN_OWNER_ENV] = runId; } // ONE RUN PER FOLDER (#745): before the base is read and before any spend; a run this folder's owner started passes
  const prPlan = noPr || sealPatch !== null ? null : prBasePlan(repoDir, { baseCurrent: process.env.LOKI_BASE_CURRENT === "1" });
  if (prPlan?.action === "refuse") { process.stderr.write(`loki: ${prPlan.line}\n`); noteRefusal("other"); return 2; }
  let modelTitle: string | undefined; // CLEAN-TITLE: the understand call's title when --split asked it here; else the task's first clause (the plan stage records the model's title for the pull request)
  { // #815 TEXT SPLIT: a text task the understand call reads as too large for one run. Split on (LOKI_TEXT_SPLIT=1, --split): the call is asked
    // here and recorded (understand.json), the parts are planned, shown and built (commands/issues_run.ts startTextEpic); null runs the task as one run. Split off
    // (the default): no call here; the plan stage asks it and says the split sentence before the build (and on its event for the Hub). Never for an issue, a spec,
    // a sealed patch, --deep, --json, a continued pull request or a part run.
    const sz = await import("./sizing.ts");
    const textGoal = (road === "work" || road === "text") && !isIssue && spec === null && sealPatch === null && !deep && !json && continueFrom === null && process.env.LOKI_SPEED !== "0" && !process.env.LOKI_UNIT_ID && !process.env[sz.SPLIT_PART_ENV] && !process.env.LOKI_MILESTONE;
    if (remote && !program) { process.stderr.write("loki: --hub runs the parts of a program on Hub workers; give it with --program\n"); noteRefusal("unsupported_flag"); return 2; } // fleet lane 5 (#828)
    if (program && !textGoal) { process.stderr.write("loki: --program takes a one-line text goal (not an issue, a --spec file, --seal-existing, --deep or --json); nothing was run\n"); noteRefusal("unsupported_flag"); return 2; } // #827
    if (textGoal) {
      if (hubRequest !== undefined) return (await import("../plan/driver.ts")).startProgram({
        repoDir, noPr, provider, capUsd: cap.usd, capNamed: maxCost !== null, goal: task, explicit: true,
        env: { ...process.env, LOKI_HUB_GOAL_REQUEST: hubRequest },
      });
      const open = existsSync(join(repoDir, ".loki", "milestones")) && process.env.LOKI_NO_RESUME !== "1" ? (await import("../plan/record.ts")).openProgramFor(repoDir, task) : null; // #827: the same goal with an open program continues it (--fresh sets the old record aside and starts a new program), never as one run beside it
      if (open) return (await import("../plan/driver.ts")).startProgram({ repoDir, noPr, provider, capUsd: cap.usd, capNamed: maxCost !== null, goal: open.rec.goal, ...(sources.length ? { sources } : {}), ...(repos.length ? { repos } : {}), ...(fresh ? { fresh: true } : {}), ...(remote ? { remote: true } : {}) });
      if (program) return (await import("../plan/driver.ts")).startProgram({ repoDir, noPr, provider, capUsd: cap.usd, capNamed: maxCost !== null, goal: task, explicit: true, ...(sources.length ? { sources } : {}), ...(repos.length ? { repos } : {}), ...(fresh ? { fresh: true } : {}), ...(many.parallel !== undefined ? { parallel: many.parallel } : {}), ...(remote ? { remote: true } : {}) }); // #827: --program, the one way in for a new program (and the one way to restart a stopped one)
      if (sz.textSplitOn(process.env)) { // --split (opt-in): the understand call is asked here, before the worker, so the parts can be planned; the plan stage then reads the recorded answer (same task, same hash) and makes no second call
        const rec = await (await import("./stages/plan.ts")).understandAtStart({ runDir, repoDir, runId }, task);
        modelTitle = rec?.answer?.title;
        if (rec?.answer?.size === "large") { const ep = await irm.startTextEpic({ repoDir, runDir, noPr, provider, capUsd: cap.usd, task, reason: rec.answer.title }); if (ep !== null) return ep; }
      }
    }
  }
  env[MODEL_POLICY_ENV] = JSON.stringify(policy); // decided here, once: a build session that edits loki.yaml changes nothing
  const costEst = encodeEstimate(process.env, repoDir); if (costEst) env.LOKI_E10_COST_ESTIMATE = costEst; // 11.3.0 T1: null under LOKI_COST_PREVIEW=0
  const downgrades = modelDowngrades(provider); // D86 L1: any downgrade is printed here and recorded on run.started (key only when non-empty, receipt hashes stay stable)
  if (noPr || sealPatch !== null) env.LOKI_KNOWLEDGE_NO_PR = "1"; // KNOWLEDGE: on by default only for a run that opens a pull request (knowledge_facts.ts writeConsent)
  if (prPlan?.target) env.LOKI_E10_PR_TARGET = prPlan.target; // intake records it, the seal measures against it
  if (prPlan?.start_sha) env.LOKI_E10_START_FROM = prPlan.start_sha;
  if (continueFrom) env.LOKI_E10_START_FROM = continueFrom; if (continueTarget) env.LOKI_E10_PR_TARGET = continueTarget; // BASE-SYNC: a continued draft is measured against its own pull request's base // #687: a continued draft starts on its own base; intake moves the run branch to the draft head after the baseline
  if (prPlan?.pr_base) process.env.LOKI_PR_BASE = env.LOKI_PR_BASE = prPlan.pr_base; // the push opens the pull request into the user's branch (stages/pr.ts stackBase)
  // The header is at most three short lines: target and base; the model and how to change it; the cap (when one is set), the estimate and, under --verified, the verified-mode bounds. The rest (no-cap note, downgrades) is behind --verbose.
  const downLine = downgrades.length ? `downgrade: ${downgrades.map((d) => `${d.stage} ${d.model} (${d.reason})`).join(", ")}` : "";
  const headLines = [`${START_LINE}, ${prPlan?.header ?? baseLine(repoDir)}`, modelWhy ? `model ${model} (${modelWhy})` : "", roleLine, [cap.usd > 0 ? capNote(cap.usd, cap.source) : "", verifiedOn(env) ? verifiedHeader(env) : ""].filter(Boolean).join("; "), multiAgentLine(process.env) ?? "",
    verbose ? [cap.usd > 0 ? "" : capNote(cap.usd, cap.source), downLine].filter(Boolean).join("; ") : ""].filter(Boolean);
  if (!json) process.stdout.write(`${headLines.join("\n")}\n${isoTier.line}\n`); if (!json) process.stdout.write(`${identityLine({ ...adapterIdentity(provider, process.env), model, label_definition_version: LABEL_DEFINITION_VERSION })}\n${policyLines(policy).join("\n")}\n`); if (verbose && !json && cap.source === "subscription") process.stdout.write(`${SUBSCRIPTION_NOTE}\n`); // D48: the start lines name the engine; provider, model and run id are in the receipt
  if (prPlan?.line) (json ? process.stderr : process.stdout).write(`${prPlan.line}\n`); // said once, in plain words, before any session
  if (from.cont && irm.continuedWork(runDir)?.checks_only) (json ? process.stderr : process.stdout).write("loki: No open item needs a change in the code, so Loki only runs the open checks again; no build session is started.\n"); // said here, once the base was read: a conflict with it needs a session
  if (syncLine) (json ? process.stderr : process.stdout).write(`${syncLine}\n`); // BASE-SYNC (#762): one line, only when the target moved
  // PR-BASE end (2 of 2)
  if (costEst && process.env.LOKI_COST_CONFIRM === "1" && process.stdin.isTTY && !json && !(await (await import("../commands/issues_run.ts")).askYesNo("Proceed with this run? [y/N] "))) { process.stdout.write("Run cancelled before start (LOKI_COST_CONFIRM).\n"); return 1; }
  const capLine = !json ? [disclosureLine(provider), unenforceableNote(provider, cap.usd)].filter(Boolean).join("\n") : null; if (capLine) process.stdout.write(`${capLine}\n`);
  try { writeStandardsStartLines(repoDir, env.LOKI_E10_START_FROM || "HEAD", env, json); } catch { /* D1: a start line is never a reason to stop */ } // D1 STANDARDS PACKS: nothing unless LOKI_STANDARDS=1 (or a stderr line when only LOKI_STANDARDS_PACKS is set) // LM-004: one line when the provider lacks a guarantee claude has; claude prints nothing extra
  try {
  const t0 = Date.now();
  const eventsPath = join(repoDir, eventsRelPath(runId));
  const viewDone = liveView({ repoDir, eventsPath, provider, json, verbose });
  const { sized, capS } = timeLimit();
  applyCapEnv(env, capS, sized); // FC-21b: starts at DEFAULT_CAP_S; the worker resizes once after plan from plan-scope.json unless the cap is fixed
  const statusStep = noPr || !isIssue || !ISSUE_RE.test(task) ? undefined : (await import("../util/run_outputs.ts")).issueStatusProjector({ pushSh: (await import("./stages/pr.ts")).DEFAULT_PUSH_SH, env, origin: readOriginUrl(repoDir), runDir, issueRef: task }), stopPlan = statusStep ? tail(eventsPath, (e) => { if (e.type === "stage.completed" && e.stage === "plan" && e.data["already_satisfied"] !== true) void statusStep(); }, { intervalMs: 500 }) : () => {};
  let refusedAs: PreflightBlocker = "other"; // AN-08
  recS?.start(`loki/${runId}`);
  if (agreement) { mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, "agreement.json"), `${JSON.stringify(agreement, null, 2)}\n`); }
  const res = await runSupervisor({
    runId, repoDir, env, localHubOriginItem, capS, capCeilingS: sized?.ceilingS, talks: !json && !quiet, ...(localReason === "gh_unauthenticated" ? { noPrReason: olg.publishNote("gh_unauthenticated", undefined, localGh).replace(/^publish: /, "") } : localReason === "host_not_ready" ? { noPrReason: localSay } : {}),
    workerArgv: [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "worker", runId, provider, model, deep ? "deep" : "fast"], deepArgv: noPr ? undefined : [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "deep-worker", runId, provider, model], status: statusStep,
    started: {
      ...(agreement ? { agreement } : {}), // the whole agreement, so a Hub and a later look read the owner, limits and disputes
      task_source: isIssue ? "issue" : "text", issue_ref: isIssue ? task : null, road, ...(baseUnread ? { base_unread: baseUnread } : {}), ...(localReason ? { no_pr: localReason } : {}), ...(costEst ? { quote: JSON.parse(costEst) as unknown } : {}), ...(isIssue ? {} : { title: taskTitle(task, modelTitle) }), road_reason: roadReason(road, task, { spec: spec !== null, sealPatch: sealPatch !== null, provider }), provider, model, deep, cap_s: capS, cap_ceiling_s: sized?.ceilingS ?? capS, max_cost_usd: cap.usd, // CLEAN-TITLE: the title
      ...(isIssue && /^rq-\d{14}-[a-f0-9]{8}$/.test(env.LOKI_HUB_ISSUE_REQUEST ?? "") ? { hub_issue_request: env.LOKI_HUB_ISSUE_REQUEST } : {}),
      model_override_applied: !!process.env.LOKI_MODEL_OVERRIDE && provider === "claude", branch: `loki/${runId}`,
      model_policy: policy, model_inputs: resumeModelInputs(provider), ...((c) => (Object.keys(c).length ? { check_env: c } : {}))(checkInputs(env)), ...(downgrades.length ? { downgrades } : {}), ...runIdentity(repoDir, process.env, model),
      ...(await import("../e10ext/runner_report.ts").then((m) => m.recordedRunner(process.env, provider)).catch(() => ({}))), // RELEASE C: the runner and who started it, and how (#850), recorded in the signed log
    },
    work: from.work,
    pr: noPr ? undefined : heldPr(async ({ pushEnv, verdict, notProven, recordScan, recordAct }) => {
      const gate = await prGate(repoDir, runId), policy = gate.policy ? { policy: gate.policy } : {}; // autonomy ladder: deny = no PR plus a not-proven line; require_approval = draft PR (unless an approval is recorded for this run's decision)
      if ("deny" in gate) return { url: null, draft: false, existing: null, notProven: [gate.deny], ...policy };
      const { loadRunOutputs } = await import("../util/run_outputs.ts"), { runPr } = await import("./stages/pr.ts"); // supervisor-only: the worker never loads pr.ts
      const events = readEvents(eventsPath);
      const sealed: Record<string, unknown> = { ...((events.findLast((e) => e.type === "receipt.sealed")?.data ?? {}) as Record<string, unknown>), not_proven: "note" in gate && gate.note ? [...notProven, gate.note] : notProven }; // notProven (backstop/tamper included): a killed worker never sealed a receipt; explicit Record annotation keeps sealed.path typed instead of narrowing to the {} branch of the ?? union (TS2339, E-67 round 5 REJECT finding 2)
      const r = await runPr({
        runId, repoDir, runDir, branch: `loki/${runId}`, pinnedOrigin: pushEnv._LOKI_PINNED_ORIGIN, provider, model,
        outputs: () => ({ ...loadRunOutputs(runDir, events), seal: { ...sealed, verdict, receipt_path: sealed.path } }), // L7: the PR body reads recorded intake, plan and verify data, not only seal
        capHit: () => events.some((e) => e.type === "cap.hit"), draft: gate.draft,
        emit: (t: string, _s: unknown, d: Record<string, unknown>) => { if (t === "test.result") recordScan?.(d); else if (PR_STAGE_EVENTS.has(t)) recordAct?.(t, d); }, // the scan before the push, the publisher's act lines, and what the Hub draws of the change; pr.opened is appended by runSupervisor from the outcome
      } as unknown as PrContext, new AbortController().signal);
      const d = r.data as { pr_url?: string; draft?: boolean; existing?: boolean | null; not_proven?: string[] };
      const refused = (r.data as { push_refused?: PushRefusal }).push_refused; if (refused) return { url: null, draft: false, existing: null, notProven: [String(r.reason)], refused, ...policy };
      if (r.status !== "completed") return { url: null, draft: false, existing: null, notProven: [notOpenedNote(r.reason, (r.data as { publish_class?: unknown }).publish_class)], ...policy };
      return { url: d.pr_url ?? null, draft: d.draft === true, existing: d.existing ?? null, notProven: d.not_proven, ...policy };
    }, recS),
  }).catch((e) => { if (!(e instanceof PreflightError)) throw e; process.stderr.write(`${refusalText(e.message)}\n`); refusedAs = e.blocker; return null; });
  stopPlan();
  if (!res) { viewDone(); noteRefusal(refusedAs); recS?.end({ verdict: null, prUrl: null }); return 2; } // preflight refused: exit 2 with the fatal line, before any run state; the claim is released
  await new Promise((r) => setTimeout(r, 300)); // let the tail flush the last lines
  viewDone();
  const events = readEvents(eventsPath); noteRefusalFromEvents(events); // AN-08: an intake refusal (dirty tracked tree) is named by the failed intake event
  recS?.end({ verdict: res.verdict ?? null, prUrl: res.prUrl ?? null }); // Builder 2: the end line (or, under a managed parent, only the lease release) and the copy to <record>/runs
  // A partial change can seal NOT_PROVEN and still have spent the full allowance.
  // Reported charges remain a lower bound when one or more sessions have no price.
  const limit = events.findLast((e) => e.type === "cap.hit")?.data["reason"];
  const charged = (): number => {
    const cost = runSummaryCost(events, res.tampered, repoDir);
    return seed + (cost.usd ?? cost.pc.usd);
  };
  if (!res.tampered && cap.usd > 0 && (limit === "cost" || (limit === undefined && res.outcome === "BUDGET_STOP"))) {
    writeBudgetStop(repoDir, runId, { task: task.trim(), cap_usd: cap.usd, spent_usd: charged(), source: cap.source });
  }
  const code = await sayEnd({ repoDir, runId, json, sinceMs: t0, outcome: res.outcome, stop: res.stop }); sayReplaced(irm.closeReplaced({ repoDir, runDir, now: res.prUrl ?? null }), json);
  const blind = blindWritersAfterRun(process.env); if (blind !== 0 && res.outcome !== "CANCELLED") (await import("./label_v2.ts")).measureAfterRun(repoDir, runId, blind, json, { capUsd: cap.usd, spentUsd: charged() }); // #939: report only, after the label, the receipt and the pull request are final
  return res.outcome === "CANCELLED" && res.notProven.some((n) => n.endsWith("SIGTERM")) ? 143 : code; // a SIGTERM cancel keeps the conventional 128+15
  } finally { recS?.release(); } // a no-op once the run ended
}
