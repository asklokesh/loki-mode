// Loki 10 supervisor (P0, docs/v10/ENGINE.md sections 5, 6, 10): eval marker first, origin pinned once, worker spawned with withheld tokens; single writer of events.jsonl (seq, hash, tamper refusal) id; post-PR: detached deep verify, then Slack notify.
import { cleanupScratchRecord, cleanupStaleScratches, readExitCleanup } from "../runner/worker_proc.ts";
import { routeStartLine } from "../runner/router/route_block.ts";
import { spawnSync } from "node:child_process"; import { currentBranch, restoreBranch } from "../e10ext/stop_restore.ts";
import { createHash, createPublicKey, sign, type Hash } from "node:crypto";
import { diffAgainstBase } from "../util/safe_git.ts"; import { maskOutbound, redactEventData } from "../util/redact.ts"; import { deadlineCapS, localBranchNote, parseDurationS, resolveRunCapS, TIME_FLAGS } from "../util/run_cap.ts"; import { safeGit } from "../util/safe_git.ts";
import { taskTitle, terminalWidth } from "../util/term_width.ts"; import { ROLE_FLAG_ENV, type SessionModeConflict } from "../util/claude_model.ts";
import { diffStat, runHead, formatRunSummary, handoffSection, readRiskSummary, writeHandoff, withNextBlock, withRiskLine, nextOf, resultOf, summaryObject, useColor } from "../util/run_summary.ts"; // OC-OUTPUT, RISKTIER
import { commitUnsealedWork, deepAfterPr, deliverAsDraft, guardedBackstop, validBase } from "../e10ext/commit_filter.ts";
import { kidOf, loadSigningKey, secretPushLine, secretPushRefusal } from "./stages/seal.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"; import { homedir } from "node:os";
import { ISSUE_LABELS_ENV, issueWholeFirst } from "../features/decompose.ts"; import { cascadeEnabled, planMode, SPLIT_PART_ENV, wallEnabled } from "./sizing.ts";
import { routerEnabled } from "../runner/router/flag.ts"; import { attemptsK } from "../features/attempts.ts"; import { permissionPolicyMode } from "../providers/claude_flags.ts"; import { verifiedFinishOn } from "../features/self_review.ts"; import { containerAsked, parseIsolation, selectClaudeInvokerKind } from "../runner/providers.ts"; // BARE-SESSION scope and conflicts
import { dirname, join, relative, resolve, sep } from "node:path"; import { writeRunState } from "../util/seal_drift.ts";
import { loadSpecFile, specTaskText, type LoadedSpec } from "../util/spec_file.ts";
import { eventsRelPath, githubRepoFromUrl, readOriginUrl, writeEngineMarker } from "../util/engine_origin.ts";
export { eventsRelPath, githubRepoFromUrl, readOriginUrl, writeEngineMarker }; // re-exported: callers and tests import these from here
import { stageCapability, workerStages } from "./worker.ts"; import { withholdGithubTokens } from "../runner/github_token.ts"; import { claimFolder, folderBusyLine, readAliveBeat, RUN_OWNER_ENV, writeAliveBeat, writeRunPid } from "../util/run_pid.ts";
import { writeStandardsStartLines } from "../util/knowledge.ts";
import { EventLog, changeIdFor, changeLinkFromEnv, conflictReasonOf, fold, partialCost, recordChangeEvent, runCostUsd, summaryCost, readEvents, tail } from "./events.ts"; import { stageShareText } from "../util/cost_breakdown.ts"; import { verifiedHeader, verifiedOn } from "./closure.ts";
import { disclosureLine } from "../providers/provider_guard.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { budgetNext, budgetStart, capNote, groupEnv, parseCapUsd, priorSpend, resolveCap, SUBSCRIPTION_NOTE, unenforceableNote, writeBudgetStop } from "../e10ext/budget_cap.ts";
import { fetchIssueToFile } from "./fetch_issue.ts";
import { fetchTrackerIssueToFile, parseTrackerRef } from "../features/tracker_intake.ts";
import { clearRunControl } from "../util/run_control.ts"; import { idempotencyKey } from "../util/outbox.ts";
import { formatHeartbeatLine, formatStageLine, spendSoFar, failedNoPrLine, formatSummary, prFailureOf, heldByKindsOf, notProvenForDisplay, preModelTiming, EXIT, exitCodeOf, outcomeOf, reasonOf, currentAttempt, usageLimitOfRun, type Outcome } from "./output.ts";
import { CandidateView, LiveLine } from "../e10ext/liveline.ts"; import { consoleOn, holdConsoles, LiveConsole } from "../e10ext/console.ts";
import { SAFE_BUN_FLAGS, envWithPwd, killGroup, spawnDetached, spawnWorker, ulimitArgv } from "../runner/worker_proc.ts";
import { askQuestions, type AskQuestion, confirmRequested, CONSOLE_ACCEPTANCE_ENV } from "../util/intent_card.ts";
import { assertPreflight, PreflightError } from "./preflight.ts"; import { noteRefusal, noteRefusalFromEvents, type PreflightBlocker } from "../util/funnel.ts";
import { resolveModel } from "./session.ts";
import { cleanTreeId, failedCheckNames, recordFingerprints } from "../util/failure_memory.ts";
import { modelDowngrades } from "../runner/model_downgrades.ts";
import { runIdentity } from "../util/run_identity.ts";
import type { PrContext } from "./stages/pr.ts";
import { type EventEnvelope, type PushEnv, type PushRefusal, type StageName, type Verdict, type WorkStepData, backstopS, BACKSTOP_GRACE_S, budgetsOn, deepCapS, DEFAULT_CAP_S, envCapS, hangSilenceS, issueRunBrief, proveByRunningOn, pushArgv, SESSION_MODE_ENV, STAGE_BUDGETS, WORK_ROAD_ENV } from "./types.ts";
import { baseLine, finishRunBranch, prBasePlan, worktreeCommand } from "../util/base_guard.ts";
import { alreadyDoneTextComment, policyGate, prGate, renderMainOutput, runIntent, summaryCache, summaryTokens, unmergedLokiWorkNote, type PolicyGate } from "../util/run_outputs.ts";

export { backstopS, BACKSTOP_GRACE_S }; // re-exported: callers import the backstop math from here, its home before r4
import { createStuckWatch, stuckMinutes } from "../util/slack_events.ts";
import { carriedQuoteLine, encodeEstimate, quoteAfterSizing, sizedQuoteLine, startText } from "../runner/router/cost_preview.ts";
export const START_LINE = "Loki 10 engine";
/** BARE-SESSION D8: the run output's one sentence for a bare build session (the receipt field waits for a release that carries a calibration run). */
export const BARE_START_LINE = "Build session: bare (one tool, short prompt; Loki still proves the result).";
/** BARE-SESSION: why the environment alone puts this run outside the bare session's scope (the claude provider on the SDK route, where the engine10 prefix is
 *  applied), or null. Out of scope is full with the reason, never a refusal. */
export function sessionScopeBlock(env: NodeJS.ProcessEnv, provider: string): string | null {
  if (provider !== "claude") return `the bare session covers the claude provider only (this run: ${provider})`;
  if ((env.LOKI_E10_INVOKER ?? "") === "cli") return "LOKI_E10_INVOKER=cli: the CLI invoker applies no engine10 prefix";
  if (selectClaudeInvokerKind({ ...env, LOKI_SDK_LOOP: "1" }) !== "sdk") return "LOKI_LEGACY_BASH: the legacy invoker applies no engine10 prefix";
  return null;
}
/** BARE-SESSION: the whole scope of this run's build-session mode, or why it is out: the environment (sessionScopeBlock); --seal-existing, whose change already
 *  exists so no build session runs; and the issue road (issueRunBrief: an issue, or a text task on the work road, the road already written to env). */
export function sessionRunScope(env: NodeJS.ProcessEnv, provider: string, o: { isIssue: boolean; sealPatch: boolean }): string | null {
  return sessionScopeBlock(env, provider) ?? (o.sealPatch ? "--seal-existing: the change already exists, so no build session runs" : issueRunBrief(provider, o.isIssue ? "issue" : "text", env) ? null : "not an issue-road run (a text goal off the work road, or LOKI_E10_PROVE_BY_RUNNING=0)");
}
/** BARE-SESSION: the switches that resume, re-run or re-model the implement session outside the implement stage, or change what it is told, and so cannot
 *  meet a bare session: explicit bare exits 2 naming the first, auto gives full. implModel is needed only for the Haiku early-attempts switch. */
export function sessionModeConflicts(env: NodeJS.ProcessEnv, implModel?: string): SessionModeConflict[] {
  const out: SessionModeConflict[] = [], add = (setting: string, why: string): void => { out.push({ setting, why }); }, v = (k: string): string => (env[k] ?? "").trim();
  if (planMode(env) === "always") add(`LOKI_E10_PLAN=${v("LOKI_E10_PLAN")}`, "a plan session would run and its plan would lead the implement session");
  if (routerEnabled(env)) add(`LOKI_ROUTER=${v("LOKI_ROUTER")}`, "the router picks the implement model per unit and redoes the session on another model");
  if (v("LOKI_E10_FIX_RESUME") === "1") add("LOKI_E10_FIX_RESUME=1", "fix rounds would resume the implement session as another stage");
  if (attemptsK(implModel, env) > 0) add(["LOKI_E10_ATTEMPTS", "LOKI_E10_ATTEMPTS_EARLY", "LOKI_E10_CASCADE_V0"].find((k) => v(k) !== "") ?? "LOKI_E10_ATTEMPTS", "extra attempts start new implement sessions from the full brief");
  if (cascadeEnabled(env)) add(`LOKI_E10_CASCADE=${v("LOKI_E10_CASCADE")}`, "the cascade changes the implement model after the start");
  if (v("LOKI_E10_REPRO") === "1") add("LOKI_E10_REPRO=1", "it starts another implement session with the full brief");
  if (verifiedFinishOn(env)) add(`LOKI_E10_VERIFIED_FINISH=${v("LOKI_E10_VERIFIED_FINISH")}`, "it starts another implement session with the full brief");
  if (wallEnabled(env)) add(`LOKI_E10_WALL=${v("LOKI_E10_WALL") || "on"}`, "the Wall's read-only tests would be put back with no word to the session");
  if (permissionPolicyMode(env, () => {}) === "compiled") add("a compiled permission policy", "every write of a bare session is a Bash command judged by the allow list, which is not tested");
  if (confirmRequested(env)) add("LOKI_CONFIRM=1", "the consent question is asked from the plan session, which a bare run does not start");
  return out;
}
export const TAMPER_NOT_PROVEN = "event log modified outside the engine";
async function slackEvent(...a: Parameters<typeof import("../util/slack_events.ts").notifyEvent>): Promise<void> { try { await (await import("../util/slack_events.ts")).notifyEvent(...a); } catch { /* best-effort */ } }
const SUPERVISOR_ONLY = new Set(["watchdog.silent", "run.started", "run.completed", "tamper.detected", "run.resumed", "pr.opened", "log.sealed", "deep.started", "already.attested", "capability.recorded", "policy.decided", "approval.recorded", "deploy.recorded", "change.linked", "work.step", "outcome"]); // types only the supervisor may write; same types from the worker are dropped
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
/** DEEP-POST (LOKI_E10_DEEP_POST, default on; =0 restores the worker posting its own result, which cannot authenticate): see stages/deep.ts deepPost. */
export const deepPostOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_DEEP_POST"] ?? "").trim());
/** The poster's argv from the deep worker's: the same runtime and CLI, subcommand deep-post, then run id, the worker pid and the pinned origin. Null when the worker argv has no deep-worker subcommand. */
export function deepPostArgv(deepArgv: readonly string[], origin: string, pid: number): string[] | null {
  const k = deepArgv.indexOf("deep-worker"), runId = k >= 0 ? deepArgv[k + 1] : undefined;
  return k > 0 && runId ? [...deepArgv.slice(0, k), "deep-post", runId, String(pid), origin] : null;
}
/** E-48 + DEEP-POST: spawns the detached deep worker (withheld credentials) and, unless LOKI_E10_DEEP_POST=0, the poster beside it with the supervisor's own env.
 *  Records capability.recorded and deep.started for the worker, then deep.started for the poster (last, so deepPid follows the process that ends last). Returns NOT PROVEN lines. */
export function spawnDeep(deepArgv: readonly string[], origin: string, o: { workerEnv: NodeJS.ProcessEnv; env: NodeJS.ProcessEnv; repoDir: string; append: (e: { type: string; data: Record<string, unknown> }) => void; spawn?: typeof spawnDetached }): string[] {
  const spawn = o.spawn ?? spawnDetached, out: string[] = [];
  let argv: string[] | null = null; try { argv = ulimitArgv([...deepArgv, origin], o.workerEnv); } catch (e) { out.push(`deep verify not spawned: ${(e as Error).message}`); }
  const poster = deepPostOn(o.env), deepEnv = poster ? { ...o.workerEnv, LOKI_E10_DEEP_POSTER: "1" } : o.workerEnv, [cmd, ...dArgs] = argv ?? [], pid = argv && cmd ? spawn(cmd, dArgs, { cwd: o.repoDir, env: deepEnv }) : null;
  if (!pid) { if (argv) out.push("deep verify not spawned"); return out; }
  o.append({ type: "capability.recorded", data: { stages: [stageCapability("deep", deepEnv, argv ?? [])] } }); o.append({ type: "deep.started", data: { pid } });
  if (!poster) return out;
  const pArgv = deepPostArgv(deepArgv, origin, pid), ppid = pArgv ? spawn(pArgv[0]!, pArgv.slice(1), { cwd: o.repoDir, env: o.env }) : null;
  if (ppid) o.append({ type: "deep.started", data: { pid: ppid, poster: true } }); else out.push("deep verify result poster not spawned: loki/deep-verify stays pending");
  return out;
}
const VERDICTS = new Set<string>(["VERIFIED", "PARTIAL", "ALREADY_SATISFIED", "SPEC_CONFLICT", "FAILED"]);
const ALIVE_BEAT_MS = 15_000;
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
  recordSpawnEnv: (spawnEnv: NodeJS.ProcessEnv) => void; // GAME10-05a: the pr stage hands over the exact env object it spawns the push script with; the capability record is read from it
  recordScan?: (check: Record<string, unknown>) => void; // PUSH-SCAN: the pr stage hands over the security scan it ran on the pushed commit, recorded as a test.result of stage pr
  runId: string; repoDir: string; verdict: Verdict;
  notProven: string[]; // accumulated so far (backstop/tamper included): the only place the PR body learns why when a killed worker never sealed a receipt
}) => Promise<PrOutcome | null>;
// Backstop fallback for a FAILED run with no PR (no diff, or no remote): on an issue run, posts a comment naming the reason instead of vanishing.
export type CommentStep = (p: { env: NodeJS.ProcessEnv; runId: string; issueRef: string; reason: string; prUrl?: string | null }) => Promise<{ argv: string[]; ok: boolean; skipped?: boolean } | null>;
export type StatusStep = (p: { prUrl?: string | null; outcome?: string; reason?: string }) => Promise<{ argv: string[]; ok: boolean; skipped?: boolean } | null>; // FV-gh-steer-3: upserts the one status comment on the issue
export interface SupervisorOptions {
  runId: string;
  repoDir: string;
  workerArgv: string[]; // argv of the worker process, e.g. [bun, cli, "engine10", "worker", ...] (wired by E-12)
  env?: NodeJS.ProcessEnv; // defaults to process.env; never mutated
  started?: Record<string, unknown>; // extra run.started data (task_source, provider, model, issue_ref, ...)
  pr?: PrStep; deepArgv?: string[]; // pr absent means no PR; deepArgv absent means no detached deep verify after pr.opened
  comment?: CommentStep; status?: StatusStep; // comment absent = no issue-comment fallback (a FAILED, no-diff issue run then only prints); status (issue runs) replaces it, the failure reason rides in the status comment
  capCeilingS?: number; // FC-21b: the backstop is set here (the most the worker's resized cap can reach), not at the initial cap
  capS?: number; // global cap in seconds (default LOKI_E10_CAP_S, else DEFAULT_CAP_S); the backstop fires at cap minus grace
  graceS?: number; // default BACKSTOP_GRACE_S
  restoreBranch?: string | null; // P12-07i: the user's branch before a resume checkout, restored on stop instead of the run branch
  notProvenShown?: boolean; // the caller prints the summary's NOT PROVEN lines (not --json, not --quiet): the "ended FAILED" line then does not repeat the list
  sizedQuote?: boolean; // #694: print the second quote once the run is sized; the start line's caller sets it (off under --json and for callers that do not)
  noPrReason?: string; // #801: why pr is absent when Loki turned pull requests off itself (gh not signed in); the rungs event records it instead of "no pull request was asked for"
  work?: WorkStepData | null; // what the start decided over the work record, recorded as work.step
  resume?: boolean; // P12-07i: re-enter an interrupted run: appends run.resumed instead of run.started and tells the worker to restore settled stages
}
export interface SupervisorResult {
  verdict: Verdict;
  outcome: Outcome; stop: string | null; receiptSha: string | null; // A-110: the ladder input and the --json fields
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
  private implementOpen = false; // P12-07j: implement started and not yet settled; the only window a deferred already-done hit can be genuine
  append(type: string, stage: StageName | null, data: Record<string, unknown>): EventEnvelope {
    const e = this.log.append(type, stage, redactEventData(type, data) as Record<string, unknown>); // EL-FC08b: redact before the line is written, hashed and sealed, so the CP hashes the same bytes; seal crypto fields are exempt by type
    this.hash.update(JSON.stringify(e) + "\n");
    if (stage === "implement") { if (type === "stage.started") this.implementOpen = true; else if (type === "stage.completed" || type === "stage.failed" || type === "stage.skipped") this.implementOpen = false; }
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
    // P12-07j (D61-04): resume trusts only the supervisor-written already.attested. The worker's already.satisfied is attested here, and only for a well-formed deferred hit on intake while implement is in flight; anything else stays an inert note.
    const d = data as Record<string, unknown>, ev = d["evidence"];
    if (type === "already.satisfied" && stage === "intake" && this.implementOpen && d["deferred"] === true && d["already_satisfied"] === true && Array.isArray(ev) && ev.length > 0 && ev.every((x) => typeof x === "string" && x !== "")) this.append("already.attested", "intake", { already_satisfied: true, evidence: ev });
    return e;
  }
  sealLog(): void { // A-117: signed line after run.completed over every earlier byte, so deleting the tail or the line itself breaks `loki verify`; unsigned runs have no key and skip it
    const key = loadSigningKey(false);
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
  await assertPreflight({ repoDir: opts.repoDir, provider: typeof startedProvider === "string" ? startedProvider : "claude", pr: opts.pr !== undefined, env, runDir: join(opts.repoDir, ".loki", "runs", opts.runId) });
  writeEngineMarker(opts.repoDir, opts.runId); // first: a failing run still leaves it
  const origin = readOriginUrl(opts.repoDir); const rmRunPid = writeRunPid(join(opts.repoDir, ".loki", "runs", opts.runId), opts.runId, process.pid, process.argv, opts.repoDir); process.once("exit", rmRunPid); // origin pinned once, before any provider runs; CPE-09 run.pid for Control Plane Stop, removed on every exit path
  const log = new SupervisorLog(join(opts.repoDir, eventsRelPath(opts.runId)), opts.runId);
  // P0: a caller-built env (tests pass a minimal one) that omits LOKI_CONTROL inherits the process-level off switch the test preload sets.
  if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") void import("../e10ext/ship_hook.ts").then((m) => m.startShip(opts.repoDir, log.path, env)).catch(() => {}); // CP-02: D56 shipper, off with LOKI_CONTROL=0
  let stopKeeping = (): void => {}; if ((env.LOKI_CONTROL ?? process.env.LOKI_CONTROL) !== "0") void import("../commands/control.ts").then((m) => { stopKeeping = m.startKeeping(env, opts.repoDir); }).catch(() => {}); // #743: the dashboard comes up with the run and is revived while it lives (refused for tests, temp repos, throwaway installs)
  const aliveDir = join(opts.repoDir, ".loki", "runs", opts.runId), lastAlive = opts.resume ? readAliveBeat(aliveDir) : null; // P12-07n: read before the first fresh beat overwrites it
  const originRepo = githubRepoFromUrl(origin), issueRefStarted = opts.started?.["issue_ref"];
  log.append(opts.resume ? "run.resumed" : "run.started", null, { ...opts.started, ...(opts.resume ? { phase: "stage", ...(lastAlive ? { last_alive_ts: new Date(lastAlive).toISOString() } : {}) } : {}), origin_repo: originRepo,
    ...(opts.resume ? {} : { change_id: changeIdFor({ env, issueRef: typeof issueRefStarted === "string" ? issueRefStarted : null, originRepo, runId: opts.runId }) }), // A1 CHANGE GRAPH: the Change this run belongs to (run.started only; a resume keeps the first)
  });
  if (opts.work) log.append("work.step", null, { ...opts.work });
  if (!opts.resume && env.LOKI_CHANGE_LINK) { // D2: an outside reference the starter named (the trigger server's incident), recorded by the supervisor inside the signed prefix; invalid is one stderr line, never a failed start
    try { const l = changeLinkFromEnv(env.LOKI_CHANGE_LINK); if (typeof l === "string") process.stderr.write(`loki: ignoring LOKI_CHANGE_LINK (${l})\n`); else recordChangeEvent(log, "change.linked", l); } catch { /* never fails a start */ }
  }
  const rungsP = opts.resume || (env.LOKI_E10_RUNGS ?? process.env.LOKI_E10_RUNGS) === "0" ? Promise.resolve(null) : !opts.pr ? import("../e10ext/rungs.ts").then((m) => m.noPrRungs(origin, process.env["GH_HOST"], opts.noPrReason)).catch(() => null) /* TRIAGE: a run that opens no pull request never pushes: L0 recorded, no gh call, no push probe, no line */ : import("../e10ext/rungs.ts").then(async (m) => { const r = await m.probeRungs(opts.repoDir, { ...process.env }); const l = m.rungsStartLine(r); if (l) process.stderr.write(`${l}\n`); return r; }).catch(() => null); // RUNGS (ADR-0007 capability ladder): no model call, bounded, never fails a run; recorded once before run.completed so the event never lands after the seal; LOKI_E10_RUNGS=0 skips it
  if (!opts.resume) void import("../integrations/writeback.ts").then((m) => m.writeBack({ phase: "started", verdict: "", prUrl: null, receiptSha256: null, task: "" }, env)); // P12-18: opt-in tracker "started" comment + transition, never throws
  if (opts.resume) { log.verify(); log.sealLog(); } // resume checkpoint: signs the log up to and including run.resumed, so a hard kill of the resumed part stays resumable from here
  const stuck = createStuckWatch(stuckMinutes(env), Date.now(), (f) => { // PG-24: one alert per silence, stderr always, Slack when configured
    process.stderr.write(`engine10: no event for ${stuckMinutes(env)} min; last stage ${f.stage} at ${f.lastEventAt}; ${f.action}\n`); void slackEvent(env, "stuck", f); });
  const quiet = silenceWatch(watchdogSilentS(env), Date.now()); // WATCHDOG (dev4 gitoxide: 854 s inside implement with no event at all): a recorded event per silence, naming the processes running then
  writeAliveBeat(aliveDir); const beat = setInterval(() => { writeAliveBeat(aliveDir); if (asking) return; /* a run waiting on a person's answer is neither stuck nor silent */ stuck.tick(Date.now()); const w = quiet.due(Date.now()); if (w) log.append("watchdog.silent", w.stage as StageName, { silent_s: w.silentS, last_event: w.lastType, processes: descendantNames(process.pid) }); }, ALIVE_BEAT_MS); beat.unref(); // cheap heartbeat for quiet stages (a long verify emits no events)
  const workerEnv: NodeJS.ProcessEnv = { ...env }; // withholdGithubTokens mutates its argument: always a copy, never env itself
  withholdGithubTokens(workerEnv); if (opts.resume) workerEnv.LOKI_E10_RESUME = "1";
  if (opts.started?.["road"] === "work") workerEnv[WORK_ROAD_ENV] = "1"; else delete workerEnv[WORK_ROAD_ENV]; // RW-02 ONE ROAD: every worker of a run, a resumed one included (its started data is the first run.started), reads the road the run was started on
  if (opts.started?.["session_mode"] === "bare") workerEnv[SESSION_MODE_ENV] = "bare"; else delete workerEnv[SESSION_MODE_ENV]; delete workerEnv.LOKI_E10_BARE_SESSION; // BARE-SESSION: the same for the build-session mode; the per-call marker is never inherited
  // RELEASE A ASK ONCE: the worker has no terminal; only the supervisor can ask. A person is present when stdin and stdout are a terminal, unless they opted out
  // (LOKI_E10_INTAKE_ASK=0, or LOKI_E10_ASSUME=1: proceed on the recorded defaults). The understand questions and LOKI_CONFIRM consent both go through it.
  workerEnv.LOKI_INTENT_TTY = process.stdin.isTTY === true && process.stdout.isTTY === true && env.LOKI_E10_INTAKE_ASK !== "0" && env.LOKI_E10_ASSUME !== "1" ? "1" : "0";
  if ((globalThis as Record<symbol, unknown>)[Symbol.for("loki.consoleOwnsTerminal")] === true) workerEnv[CONSOLE_ACCEPTANCE_ENV] = "1"; else delete workerEnv[CONSOLE_ACCEPTANCE_ENV]; // #765: the live console lists the issue's acceptance lines, so the worker's card does not print them a second time; an inherited value never decides
  const capS = opts.capS ?? envCapS(env.LOKI_E10_CAP_S) ?? (budgetsOn(env) ? DEFAULT_CAP_S : Infinity); // NO-DEFAULT-BUDGET: no user limit, no cap
  const ceilingS = Math.max(capS, opts.capCeilingS ?? capS);
  const backstopMs = backstopS(ceilingS, opts.graceS ?? BACKSTOP_GRACE_S) * 1000; // hard SIGKILL safety net for a stage blocking past the worker's own soft cap (Infinity: never armed)
  const escalateMs = Number.isFinite(ceilingS) ? Math.max(0, Math.min(2000, ceilingS * 1000 - backstopMs)) : 2000; // SIGTERM->SIGKILL clamped so a trapping worker cannot outlive the cap
  let lastEventMs = Date.now(), asking = false, askedMs = 0, askStartMs = 0; const heldMs = (): number => askedMs + (asking ? Date.now() - askStartMs : 0); const hang = Number.isFinite(ceilingS) ? undefined : { silenceS: hangSilenceS(env), lastEventMs: () => (asking ? Date.now() : lastEventMs) }; // NO-DEFAULT-BUDGET: with no backstop, a worker silent this long with no process of its own is hung; a worker waiting for the person's answer is not
  let spawnArgv: string[] = opts.workerArgv; try { spawnArgv = ulimitArgv(opts.workerArgv, workerEnv); } catch { /* spawnWorker refuses the same input */ } log.append("capability.recorded", null, { stages: workerStages().map((st) => stageCapability(st, envWithPwd(workerEnv, opts.repoDir), spawnArgv)) }); // GAME10-05a: worker stages are read from the env and argv spawnWorker is given; pr is recorded by recordSpawnEnv at its own spawn
  let sealed: Record<string, unknown> | null = null; const origBranch = opts.restoreBranch !== undefined ? opts.restoreBranch : currentBranch(opts.repoDir), sessionGroups = new Set<number>(); // session children are detached (own group), so the worker's group kill misses them
  let sizedQuoteSaid = false, keepHintSaid = false;
  const onWorkerLine = (line: string): void => {
    const e = log.ingest(line); if (e) { lastEventMs = Date.now(); stuck.event(String(e.stage ?? "unknown"), Date.now()); quiet.event(e.stage ?? null, e.type, Date.now()); }
    const hint = e?.type === "session.started" ? (e.data as Record<string, unknown> | undefined)?.["secrets_hint"] : undefined; // SESSION-KEEP: once per run, on stderr, never under --json or --quiet (notProvenShown is false for both)
    if (typeof hint === "string" && !keepHintSaid && opts.notProvenShown) { keepHintSaid = true; process.stderr.write(`loki: ${hint}\n`); }
    if (e?.type === "session.started" && typeof e.data.pgid === "number") sessionGroups.add(e.data.pgid); if (e?.type === "receipt.sealed") { sealed = e.data; log.checkpoint(e.data["receipt_sha256"]); }
    if (e?.type === "variant" && !sizedQuoteSaid) { const sl = sizedQuoteLine(env, opts.sizedQuote !== true, false, e.type, e.data.size, join(opts.repoDir, ".loki", "runs"), env.LOKI_E10_COST_ESTIMATE, Number(opts.started?.["max_cost_usd"]) || 0); if (typeof e.data.size === "string") sizedQuoteSaid = true; if (sl) process.stdout.write(`${sl}\n`); } // #694: once the run has sized its task, a second quote from finished runs of that size
    else if (e?.type === "stage.started" && !sizedQuoteSaid && opts.sizedQuote === true && !["intake", "plan", "wall"].includes(String(e.stage))) { sizedQuoteSaid = true; const cl = carriedQuoteLine(env, false, env.LOKI_E10_COST_ESTIMATE, Number(opts.started?.["max_cost_usd"]) || 0); if (cl) process.stdout.write(`${cl}\n`); } // #760 (e): no sized variant by the first stage after sizing: the carried start estimate, once
    if (e?.type === "variant" && e.data.intent_question === true && Array.isArray(e.data.questions) && workerEnv.LOKI_INTENT_TTY === "1" && !asking) {
      asking = true; askStartMs = Date.now(); holdConsoles(true); void askQuestions(e.data.questions as AskQuestion[], join(opts.repoDir, ".loki", "runs", opts.runId)).catch(() => { /* the worker keeps waiting; a cancel stops it */ }).finally(() => { askedMs += Date.now() - askStartMs; asking = false; lastEventMs = Date.now(); holdConsoles(false); });
    }
  };
  let workerStopped = false;
  let worker = await spawnWorker(opts.workerArgv, workerEnv, opts.repoDir, backstopMs, escalateMs, onWorkerLine, hang, (stopped) => { for (const g of sessionGroups) killGroup(g, "SIGKILL"); workerStopped = stopped; if (stopped && !(backstopSealOn(env) && !sealed)) restoreBranch(opts.repoDir, origBranch); }, heldMs).finally(() => clearInterval(beat)); // BACKSTOP-SEAL: a kill with no receipt keeps the tree on the run branch for the seal pass
  { const rdir = join(opts.repoDir, ".loki", "runs", opts.runId), own = cleanupScratchRecord(rdir), sc = own ?? readExitCleanup(rdir); if (sc && (sc.stopped.length || sc.left.length)) log.append("scratch.cleanup", null, { when: own ? "after the worker exited" : "at the worker's exit", stopped: sc.stopped, left: sc.left, removed: sc.removed, ...(sc.kept ? { kept: sc.kept } : {}) }); } // Q1 SCRATCH-OWNED: a worker stopped by a signal or the backstop never ran its own cleanup
  // BACKSTOP-SEAL (dev4 gitoxide on 11.141.5: the worker's own soft cap never fired, the backstop killed it at 1141 s and no receipt existed): a worker killed by the
  // backstop before it sealed gets one seal pass. A fresh worker resumes from the durable log with only commit and seal (LOKI_E10_SEAL_ONLY), seals the current tree as
  // PARTIAL "time ran out", and is itself bounded so the whole run still ends inside the ceiling plus the deadline margin. Off with LOKI_E10_BACKSTOP_SEAL=0.
  let sealPass = false;
  if (worker.killed && !sealed && !worker.cancelled && backstopSealOn(env)) {
    const leftMs = Math.min(BACKSTOP_SEAL_MAX_MS, t0 + heldMs() + (ceilingS + BACKSTOP_SEAL_MARGIN_S) * 1000 - Date.now());
    if (leftMs >= BACKSTOP_SEAL_MIN_MS) {
      sealPass = true; process.stderr.write(`engine10: the backstop stopped the worker before it sealed; sealing the current tree (up to ${Math.round(leftMs / 1000)} s)\n`);
      try { const runBr = `loki/${opts.runId}`; if (currentBranch(opts.repoDir) !== runBr) safeGit(opts.repoDir, ["checkout", runBr], { stdio: "ignore" }); } catch { /* the seal pass seals whatever tree is checked out */ }
      log.sealLog();
      const sealed2 = await spawnWorker(opts.workerArgv, { ...workerEnv, LOKI_E10_RESUME: "1", LOKI_E10_SEAL_ONLY: "1" }, opts.repoDir, leftMs, escalateMs, onWorkerLine, undefined, () => { for (const g of sessionGroups) killGroup(g, "SIGKILL"); });
      if (sealed) worker = { ...sealed2, killed: true };
    }
  }
  if (workerStopped && backstopSealOn(env)) restoreBranch(opts.repoDir, origBranch); // the restore the stop handler deferred for the seal pass; a rejected spawn also stops the beat
  const workerExit = worker.killed && !(sealPass && sealed) ? null : worker.code;
  const sealedData = sealed as Record<string, unknown> | null;
  const v = sealedData?.verdict;
  const receiptVerdict = workerExit === 0 && typeof v === "string" && VERDICTS.has(v), verdict: Verdict = receiptVerdict ? (v as Verdict) : "FAILED"; // FC-21b (3): a sealed receipt is the one source of truth for the outcome
  const notProven = Array.isArray(sealedData?.not_proven) ? (sealedData.not_proven as unknown[]).map(String) : [];
  if (worker.killed) notProven.push(worker.hung ? (sealPass && sealed ? HANG_SEALED_NOTE : HANG_NOT_PROVEN) : sealPass && sealed ? BACKSTOP_SEALED_NOTE : BACKSTOP_NOT_PROVEN);/* NO-DEFAULT-BUDGET: a hung worker is named as hung */ const ev0 = readEvents(log.path), usage = worker.cancelled ? null : usageLimitOfRun(ev0); // USAGE-LIMIT: a session hit a provider usage limit; the run closes as a resumable stop, never sealed FAILED
  const cancelled: string | null = worker.cancelled ?? (ev0.some((e) => e.type === "cancel_effective") ? "request" : usage ? "usage limit" : null); /* P12-10b: a loki cancel honoured at a stage boundary completes as cancelled too */ if (cancelled) notProven.push(usage && cancelled === "usage limit" ? `not sealed: run paused by a provider usage limit at stage ${usage.stage}` : `run cancelled by ${cancelled}`); // the Reason line (output.ts usagePauseLine) is the one line naming the limit and its reset // SIGINT/SIGTERM: usage so far is kept, no PR or backstop commit
  let prUrl: string | null = null, prDraft = false;
  const intact = log.verify(); // unconditional re-check before the PR
  if (!intact) notProven.push(TAMPER_NOT_PROVEN);
  // E-66: already-satisfied opens no PR. E-67: FAILED (including a backstop kill) does not block the PR outright; backstopCommit lands what the kill left uncommitted so the diff below (against intake's base_sha) sees it. No diff falls to the comment/print branch below.
  let hasDiff = false; // P1: every verdict needs a net diff to publish; a SPEC_CONFLICT or PARTIAL that changed nothing must not push an empty branch
  if (!cancelled) {
    const stages = fold(readEvents(log.path)).stages; // A-104c: a failed commit stage already chose what to exclude (Wall files, lockfiles, pre-run dirt); a blanket `add -A` would undo it
    const baseE = stages["intake"], base = validBase(baseE?.type === "stage.completed" ? baseE.data.base_sha : null); // D50-F4b: a worker-written base is never an option or ref
    if (verdict === "FAILED" && stages["commit"]?.type !== "stage.failed") { const why = guardedBackstop(intact, opts.repoDir, workerEnv, opts.runId, base, baseE?.type === "stage.completed" ? baseE.data.preexisting_dirty : undefined, baseE?.type === "stage.completed" ? baseE.data.install_created : undefined, baseE?.type === "stage.completed" ? baseE.data.preexisting_untracked_blobs : undefined, baseE?.type === "stage.completed" && typeof baseE.data.task === "string" ? baseE.data.task : undefined); if (why) notProven.push(why); } // no completed intake = no run branch: repoDir is still the user's own branch, never `add -A` there
    if (base === null && verdict !== "FAILED") hasDiff = true; else if (base !== null) { // no recorded base: nothing to compare, keep the pre-P1 behaviour; otherwise the net diff against base (a revert commit can leave HEAD past base with nothing to publish)
      const ch = diffAgainstBase(opts.repoDir, base, "HEAD", workerEnv); // EMPTY-PUSH: tri-state; a hardened call that fails falls back to plain git before anything counts as unknown
      hasDiff = ch !== false; // unknown still counts as a diff (work is never kept back silently); pr.ts runPr re-checks the branch itself and never pushes one equal to base
      if (ch === null) process.stderr.write(`engine10: run ${opts.runId}: could not compare HEAD with the base ${base.slice(0, 12)}; treating it as changed\n`);
    }
  }
  // FAILED-PR: a FAILED run with a sealed receipt and committed work opens a labelled DRAFT PR ("[FAILED: <check>]", the failing checks first), so committed work is never kept silently local.
  // SECRET-PUSH: the one exception is a security scan secret match (stages/seal.ts secretPushRefusal): that change must not leave the machine before a review, whatever the verdict.
  const pushable = !!opts.pr && !cancelled && intact && !!origin && hasDiff, failedPr = deliverAsDraft(verdict, receiptVerdict, env);
  let refusal = pushable ? secretPushRefusal(readEvents(log.path).findLast((e) => e.type === "stage.completed" && e.stage === "verify")?.data, opts.runId) : null;
  if (pushable && refusal) process.stderr.write(`engine10: run ${opts.runId}: ${secretPushLine(refusal)}\n`);
  else if (pushable && verdict !== "ALREADY_SATISFIED" && verdict !== "VERIFIED" && verdict !== "PARTIAL" && !failedPr) process.stderr.write(localBranchNote(opts.runId, verdict, opts.repoDir)); // FC-NO-PUSH-UNVERIFIED: SPEC_CONFLICT, and a FAILED run with no receipt
  if (opts.pr && pushable && !refusal && origin && (verdict === "VERIFIED" || verdict === "PARTIAL" || failedPr)) { // FC-NO-PUSH-UNVERIFIED: VERIFIED opens a ready PR, PARTIAL and FAILED a labelled DRAFT PR ("[PARTIAL]" title, Not proven first; a PR beats no PR, 2026-10-31; a FAILED run with a receipt, 2026-11-16); SPEC_CONFLICT, a FAILED run with no receipt, a secret match and cancelled stay local; ALREADY_SATISFIED opens no PR (E-66)
    const pushEnv: PushEnv = { _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin };
    const out = await opts.pr({ env, pushEnv, runId: opts.runId, repoDir: opts.repoDir, verdict, notProven, recordSpawnEnv: (spawnEnv) => { log.append("capability.recorded", "pr", { stages: [stageCapability("pr", spawnEnv)] }); }, recordScan: (check) => { log.append("test.result", "pr", check); } });
    if (out?.refused) { refusal = out.refused; process.stderr.write(`engine10: run ${opts.runId}: ${secretPushLine(refusal)}\n`); } // PUSH-SCAN (stages/pr.ts scanBeforePush): verify did not scan this change (below the high tier), the push step did
    if (out?.policy) recordChangeEvent(log, "policy.decided", out.policy as never, "pr"); // only when a policy file was evaluated (a default stream is unchanged); never throws, so a bad shape cannot stop the run
    notProven.push(...(out?.notProven ?? []));
    if (out?.url) {
      prUrl = out.url; prDraft = out.draft || verdict !== "VERIFIED";
      log.append("pr.opened", "pr", { url: out.url, draft: out.draft, existing: out.existing });
      await opts.status?.({ prUrl: out.url }); await slackEvent(env, "pr_opened", { repo: githubRepoFromUrl(origin) ?? undefined, issue: String(opts.started?.["issue_ref"] ?? ""), prUrl: out.url, outcome: verdict }); // D51-A4
      // E-48: deep verify (stages/deep.ts) runs detached, never keeping the supervisor alive; deep.started records the pid so it is never orphaned untracked.
      if (opts.deepArgv && deepAfterPr(verdict)) notProven.push(...spawnDeep(opts.deepArgv, origin, { workerEnv, env, repoDir: opts.repoDir, append: (d) => log.append(d.type as never, "deep", d.data) }));
    }
  }
  const allEvents = readEvents(log.path), folded = fold(allEvents), lokiRoot = join(opts.repoDir, ".loki"), costUsd = runCostUsd(allEvents, log.tampered, lokiRoot), wallS = (Date.now() - t0) / 1000; // one read, reused for cost and the Slack summary; unknown cost stays null
  const stopRaw = currentAttempt(allEvents).findLast((e) => e.type === "escalated")?.data.stop, stop = typeof stopRaw === "string" ? stopRaw : null;
  const outcome: Outcome = cancelled ? "CANCELLED" : outcomeOf(verdict, allEvents.some((e) => e.type === "cap.hit"), stop, log.tampered, receiptVerdict), blocked = outcome === "BLOCKED"; let statusReason: string | undefined;
  if (blocked || (verdict === "FAILED" && prUrl === null && !cancelled)) { // E-67: never vanish silently -- an issue run gets a comment naming the reason, anything else is printed. A-110: BLOCKED always posts its one question
    const why = conflictReasonOf(allEvents);
    const shown = notProvenForDisplay(notProven, verdict, heldByKindsOf(allEvents)); // display copy for the comment and the terminal: holding items first, name lists cut to 5; notProven itself is unchanged
    const reason = blocked ? `spec conflict: ${String(why ?? "see the receipt").replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500)}` : [...shown.holding, ...shown.rest].join("; ") || "run failed", issueRef = opts.started?.["issue_ref"]; await (await import("../integrations/writeback.ts")).writeBack({ phase: blocked ? "blocked" : "failed", reason, verdict, prUrl, receiptSha256: null, task: "" }, env); // opt-in tracker writeback (key from LOKI_WRITEBACK_ISSUE), never throws
    if (blocked) await slackEvent(env, "blocked", { repo: githubRepoFromUrl(origin) ?? undefined, issue: String(opts.started?.["issue_ref"] ?? ""), question: reason }); // D51-A4
    const isIssueWithRef = opts.started?.["task_source"] === "issue" && typeof issueRef === "string" && issueRef !== ""; if (opts.status) statusReason = reason;
    if (isIssueWithRef && opts.comment && !opts.status) {
      const out = await opts.comment({ env, runId: opts.runId, issueRef: issueRef as string, reason, prUrl });
      log.append("issue.commented", null, { argv: out?.argv ?? [], ok: out?.ok ?? false, ...(out?.skipped ? { skipped: true } : {}), reason });
    } else if (!blocked && !refusal) process.stderr.write(`${failedNoPrLine(opts.runId, reason, opts.notProvenShown === true && notProven.length > 0)}\n`); // SECRET-PUSH: the refusal line above already says why there is no PR
  }
  if (opts.status) { const st = await opts.status({ prUrl, outcome: String(outcome), reason: statusReason }); log.append("issue.commented", null, { argv: st?.argv ?? [], ok: st?.ok ?? false, ...(st?.skipped ? { skipped: true } : {}), reason: statusReason ?? String(outcome) }); }
  { const rg = await rungsP; if (rg) log.append("rungs", null, { ...rg }); }
  const completed: Record<string, unknown> = { verdict, ...(cancelled ? { cancelled: true, signal: cancelled, outcome: "CANCELLED", ...(usage && cancelled === "usage limit" ? { paused: "usage_limit", usage_limit: usage } : {}) } : {}), pr_url: prUrl, not_proven: notProven, cost_usd: costUsd, wall_s: wallS, pre_model: preModelTiming(allEvents, t0) }; // D61-1
  try { // the result in short, for readers that have only the log; before run.completed, whose seal line must follow it
    const h = await import("./hold_labels.ts"), dir = join(opts.repoDir, ".loki", "runs", opts.runId), res = h.runResultOf({ runId: opts.runId, events: [...allEvents, { seq: -1, ts: "", run: opts.runId, type: "run.completed", stage: null, data: completed } as unknown as EventEnvelope], receipt: h.readReceiptJson(join(dir, "receipt.json")), mergeState: h.readMergeState(dir) });
    log.append("outcome", null, { label: res.label, ended: res.ended, cause: res.cause, left: res.left.length, next: res.next.say, command: res.next.command });
  } catch { /* a reader then works it out from the receipt */ }
  log.append("run.completed", null, completed);
  log.sealLog(); log.state("closed", outcome); recordFingerprints(join(opts.repoDir, ".loki", "state"), opts.runId, "failed", failedCheckNames(folded.stages["verify"]?.data.checks, folded.stages["verify"]?.data.pre_red_checks as string[] | undefined), cleanTreeId(opts.repoDir)); // Q17-03/FC-LINT-PRE-RED: real failing checks minus base-red, read by decideRecovery so a flaky check does not mask them
  try { const pl = await import("../util/pr_lessons.ts"); if (cancelled) pl.takeStopBlocks(opts.repoDir, opts.runId); else pl.learnFromRun(opts.repoDir, opts.runId, allEvents, verdict); } catch { /* memory is best-effort; a cancelled run learns nothing but still drops its stop-block lines */ } // learn from runs: every run's mistakes become categorized lessons the next brief can retrieve; here because only the supervisor holds the complete log, killed workers included
  const stages = allEvents.filter((e) => e.type === "stage.completed" && typeof e.data.duration_s === "number").map((e) => ({ label: String(e.stage), seconds: e.data.duration_s as number })), // E-48 notify: Slack when configured, no-op otherwise
    pc = partialCost(allEvents, log.tampered, lokiRoot),
    shownAs = await runDisplay(allEvents, verdict, outcome, join(opts.repoDir, ".loki", "runs", opts.runId), log.tampered), // #765: Slack shows the display label the terminal shows (display only)
    summary = { pr: prUrl ? { url: prUrl, draft: prDraft } : null, verdict, outcome, display: shownAs, notProven, heldByKinds: heldByKindsOf(allEvents), flaky: recordFingerprints(join(opts.repoDir, ".loki", "state"), opts.runId, "flaky", folded.stages["verify"]?.data.flaky, cleanTreeId(opts.repoDir)), wallS, stages, cost: { usd: costUsd, provider: String(opts.started?.provider ?? ""), tokens: summaryTokens(folded, allEvents.some((e) => e.type === "cost")), ...summaryCache(allEvents, log.tampered), partialUsd: pc.usd, measuredSessions: pc.measured, totalSessions: pc.total, stageShares: log.tampered ? null : stageShareText(allEvents), capUsd: Number(opts.started?.["max_cost_usd"]) > 0 ? Number(opts.started?.["max_cost_usd"]) : undefined } };
  if (prUrl === null && (cancelled || !receiptVerdict || (verdict !== "VERIFIED" && verdict !== "PARTIAL" && verdict !== "ALREADY_SATISFIED"))) commitUnsealedWork(intact && !log.tampered, opts.repoDir, workerEnv, opts.runId, folded.stages["intake"]?.type === "stage.completed" ? folded.stages["intake"].data : undefined); // run safety: unsealed work is committed on the run branch so the checkout can return to the start branch (e10ext/commit_filter.ts)
  await slackEvent(env, "finished", { summary: formatSummary(summary), outcome: String(outcome), ...(shownAs ? { shown: `${shownAs.label}${shownAs.reason ? ` (${shownAs.reason})` : ""}` } : {}), cost: summary.cost.usd != null ? `$${summary.cost.usd.toFixed(2)}` : "not measured", time: `${Math.round(wallS)}s`, receipt: log.tampered ? "TAMPERED" : receiptVerdict ? verdict : undefined }); rmRunPid(); process.off("exit", rmRunPid); const ib = folded.stages["intake"]; process.stderr.write(finishRunBranch(opts.repoDir, opts.runId, { orig: origBranch, pushed: prUrl !== null, deferred: allEvents.some((e) => e.type === "deep.started"), keepWork: !cancelled && prUrl === null, baseSha: validBase(ib?.type === "stage.completed" ? ib.data.base_sha : null) }, env)); // D51-A4, replaces E-48 adapters/slack.ts call; run-end cleanup: back to the starting branch, run branch saved then removed (util/base_guard.ts); every unpublished run with a diff keeps its branch (BLOCKED and FAILED too): the code it wrote stays where the user looks, never only in a bundle
  stopKeeping();
  return { verdict, outcome, stop: stop ?? (receiptVerdict && allEvents.some((e) => e.type === "cap.hit") ? "cap" : null), receiptSha: typeof sealedData?.receipt_sha256 === "string" ? sealedData.receipt_sha256 : null, tampered: log.tampered, notProven, prUrl, prDraft, workerExit };
}
export { alreadyDoneTextComment, policyGate, prGate, renderMainOutput, summaryCache, summaryTokens, unmergedLokiWorkNote, type PolicyGate }; // moved to util/run_outputs.ts (line budget); re-exported for existing callers
const ISSUE_RE = /^(?:[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+\/(?:-\/)?issues\/\d+)$/;
const isIssueTask = (task: string): boolean => ISSUE_RE.test(task.trim()) || parseTrackerRef(task.trim()) !== null;
/** #765: the router's mark (autonomy/route.sh, commands/start.ts engineArgv) that the task after `--` is the words of a --brief: no site here reads it as
 *  an issue, a tracker key, several issues or a repository to clone. A typed positional carries no mark and is read as before. */
export const WORDS_FLAG = "--words";
/** #765: the display label of a finished run (hold_labels.ts displayLabel), one computation for the terminal, the handoff in the pull request body,
 *  HANDOFF.md and Slack, so they cannot disagree: only a receipt verdict of PARTIAL that is not tampered gets one, and a run that hit its cap is read as
 *  BUDGET_STOP whatever outcome the caller holds (as stages/pr.ts does). Display only: nothing that gates reads it. null when there is none. */
export async function runDisplay(events: readonly EventEnvelope[], verdict: string, outcome: string, runDir: string, tampered = false, ask = false): Promise<import("./hold_labels.ts").DisplayLabel | null> { // ask: JUDGE, only the live end of a run may ask for the end-of-run advice; every other call reads what was recorded
  if (verdict !== "PARTIAL" || tampered) return null;
  try {
    const h = await import("./hold_labels.ts"), dl = h.displayLabel(h.displayFactsOf(events, h.readReceiptJson(events.findLast((e) => e.type === "receipt.sealed")?.data.path), events.some((e) => e.type === "cap.hit") ? "BUDGET_STOP" : outcome, h.readMergeState(runDir)));
    if (dl.items.some((i) => i.advice)) return dl; // JUDGE: the pull request stage already asked (its judge event carries the advice)
    if (!ask) return h.applyAdvice(dl, h.readAdvice(runDir));
    const { endOfRunAdvice } = await import("../features/opus_consult.ts"); // JUDGE: a run with no pull request stage asks here, after seal (no event: the log is sealed); advice.json caches it
    return h.applyAdvice(dl, await endOfRunAdvice({ runDir, repoDir: dirname(dirname(dirname(runDir))) }, dl, dl.rest));
  } catch { return null; }
}
/** RW-02 ONE ROAD: whether a text task takes the proof and acceptance road an issue takes (types.ts WORK_ROAD_ENV). Decided once per run, from the task alone.
 *  RELEASE B2 (lead decision 2026-12-10, founder-delegated): a run's lines are proved and decide the label on every road, so every text task on the claude
 *  provider with prove-by-running on takes this road; its lines are its own list, else the promise list the plan stage writes (proof_rerun.ts fallbackLines).
 *  The 600-character bar and the own-checklist gate no longer decide whether a run gets lines. History kept for the cost check: keyed on length alone, the
 *  road cost 4 to 6 times more per run than the plain road on the same model and bought accuracy once, and for a prose task it replaced mechanisms the plain
 *  road has (42 legs of tests/min/scope-and-fix.sh). Still off the road, unchanged:
 *  - LOKI_E10_ONE_ROAD=0, a spec run (--spec FILE), a --seal-existing run and a group unit (LOKI_UNIT_ID);
 *  - another provider, or LOKI_E10_PROVE_BY_RUNNING=0 (no proof script is ever asked for there).
 *  RELEASE A: a task that sizes large by structure (several deliverables) now takes this road too: the keyword group split it kept the plain road for is removed
 *  (features/speed/route.ts), so its lines are proved and decide the label like every other text task's. */
export function workRoad(task: string, o: { spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_ONE_ROAD"] ?? "").trim()) || o.spec || o.sealPatch || env["LOKI_UNIT_ID"]) return false;
  if (o.provider !== "claude" || !proveByRunningOn(env)) return false; // the road's brief exists only there (types.ts issueRunBrief): a run that is never asked for a proof script must not get lines read at intake or be held for leaving none
  return true; // RELEASE B2: every other text task takes the proof and acceptance road, so its lines (its own list, else the promise list) are proved and decide the label; the 600-character and own-checklist gates no longer decide whether a run gets lines
}
/** The road a run takes, for run.started: "issue" (an issue ref, or an issue supplied as a file in LOKI_E10_ISSUE_JSON, which intake reads as the task),
 *  "spec" (--spec FILE), "work" (a text task on the issue's proof and acceptance road) or "text" (the plain road). */
/** RELEASE B2: why a run took its road, recorded on run.started beside road so the first measured runs can be split by road. Pure. */
export function roadReason(road: string, task: string, o: { spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): string {
  if (road === "issue") return "an issue"; if (road === "spec") return "a --spec run"; if (road === "work") return "a text task: its lines are proved and decide the label (Release B2 default)";
  if (/^(0|off|false|no)$/i.test((env["LOKI_E10_ONE_ROAD"] ?? "").trim())) return "LOKI_E10_ONE_ROAD=0 (the opt-out)";
  if (o.sealPatch) return "--seal-existing"; if (env["LOKI_UNIT_ID"]) return "a group unit"; if (o.provider !== "claude") return `provider ${o.provider}`;
  if (!proveByRunningOn(env)) return "LOKI_E10_PROVE_BY_RUNNING=0";
  return "plain road";
}
export function runRoad(task: string, o: { isIssue: boolean; spec: boolean; sealPatch: boolean; provider: string }, env: NodeJS.ProcessEnv = process.env): "issue" | "spec" | "work" | "text" {
  const supplied = env["LOKI_E10_ISSUE_JSON"];
  return o.isIssue || (!!supplied && existsSync(supplied)) ? "issue" : o.spec ? "spec" : workRoad(task, o, env) ? "work" : "text";
}
export { partialCost }; // E-69: defined in events.ts, next to fold(); re-exported so existing callers/tests keep importing it from here
/** The end-of-run summary cost inputs, read with the run's .loki root so child sessions join. */
/** ISOLATION (#232): where a run works. "none" works in this checkout, as every run did before; "worktree" runs the whole run in a run-owned git worktree,
 *  so the user's checkout, branch and files are never touched and two runs on one repository each get their own branch. The flag (`--isolation worktree`,
 *  `--worktree`/`-w` through route.sh) wins over the setting LOKI_ISOLATION; ISOLATION_DEFAULT is the one place the default lives.
 *  CONTAINER (#828): "container" runs each session process in its own container (engine10/session.ts launchSession), alone or with the worktree
 *  ("worktree,container"): where the run works and where a session runs are two separate choices. main writes the parsed value back into
 *  LOKI_ISOLATION, and the child of a worktree run gets "container" or "none", so a nested run, a unit run or a program part keeps the container. */
export const ISOLATION_DEFAULT: "none" | "worktree" = "none";
export const ISOLATION_ENV = "LOKI_ISOLATION", ISOLATED_ENV = "LOKI_ISOLATED_WORKTREE"; // ISOLATED_ENV: set on the child, which is already the isolated run
export function isolationMode(flag: string | null, env: NodeJS.ProcessEnv = process.env): { mode: "none" | "worktree"; container: boolean } | { error: string } {
  if ((env[ISOLATED_ENV] ?? "") !== "" || (env.LOKI_UNIT_ID ?? "") !== "") return { mode: "none", container: containerAsked(env) }; // the isolated child, and a unit run (already in its own worktree), never nest; the container stays
  const raw = flag ?? (env[ISOLATION_ENV] ?? "").trim(), from = flag !== null ? "--isolation" : ISOLATION_ENV, p = parseIsolation(raw);
  if ("error" in p) return { error: `${from} must be none, worktree, container or worktree,container: ${p.error}` }; // fail closed: never a weaker isolation than asked for
  return { mode: raw === "" ? ISOLATION_DEFAULT : p.worktree ? "worktree" : "none", container: p.container };
}
/** The run's isolation, settled once: the value parsed and written back into LOKI_ISOLATION so every child and session reads it, and, for a container,
 *  the tier checked (CONTAINER #828: refused before a worktree, an issue fetch or any spend; the default image is built once when it is missing).
 *  A number: the exit code of a refusal, already printed. */
async function settleIsolation(isoFlag: string | null, provider: string): Promise<{ mode: "none" | "worktree"; container: boolean } | number> {
  const iso = isolationMode(isoFlag, process.env);
  if ("error" in iso) { process.stderr.write(`loki: ${iso.error}\n`); noteRefusal("unsupported_flag"); return 2; }
  if (iso.container) {
    if ((process.env[ISOLATED_ENV] ?? "") === "" && (process.env.LOKI_UNIT_ID ?? "") === "") process.env[ISOLATION_ENV] = iso.mode === "worktree" ? "worktree,container" : "container"; // a nested run keeps the value it was given
    const pv = await import("../runner/providers.ts"); let t = pv.isolationTier(provider, process.env);
    if (t.refuse?.includes("is not on this machine") && pv.sandboxImage(process.env) === pv.SANDBOX_IMAGE_DEFAULT) { process.stderr.write(`loki: building the session image ${pv.SANDBOX_IMAGE_DEFAULT} with loki sandbox build (once; a few minutes)\n`); if (pv.buildSandboxImage(process.env)) t = pv.isolationTier(provider, process.env); }
    if (t.refuse) { process.stderr.write(`loki: ${t.refuse}\n`); noteRefusal("unsupported_flag"); return 2; }
  } else if ((process.env[ISOLATION_ENV] ?? "") !== "" && (process.env[ISOLATED_ENV] ?? "") === "") process.env[ISOLATION_ENV] = iso.mode; // a flag that drops the container also clears an inherited container setting
  return iso;
}
/** ISOLATION: runs this start as a child engine10 in its own managed worktree (Builder 2, plan 2026-12-09 section 5): <record>/worktrees/<run id> on
 *  branch loki/<run id>, made from this checkout's object store at origin's default branch after a fetch (never HEAD, never the uncommitted edits),
 *  through autonomy/lib/worktree_prep.py (the deps a checkout ignores are copied, never linked, so nothing the run installs lands in the user's tree).
 *  The worktree is removed at the end only through the five cleanup checks (issues_run.ts managedCleanup), else kept and named. The parent claims no
 *  folder lock and writes nothing into the user's checkout or .loki: the child takes the worktree's own lock and the issue lease. null: isolation
 *  does not apply. */
export async function runIsolated(o: { repoDir: string; args: string[]; task: string; label: string | null; words?: boolean; spec: boolean; sealPatch: boolean; json: boolean }): Promise<number | null> {
  const refuse = (why: string): number => { process.stderr.write(`loki: --isolation worktree ${why}. Nothing was run.\n`); noteRefusal("unsupported_flag"); return 2; };
  if (o.spec) return refuse("cannot take --spec yet (the spec file lives in this checkout); drop one of them");
  if (o.sealPatch) return refuse("cannot take --seal-existing (the change already exists in this checkout); drop one of them");
  if (process.env.LOKI_BASE_CURRENT === "1") return refuse("cannot take --base-current (the run's branch is new, never your branch); drop one of them");
  const ir = await import("../commands/issues_run.ts");
  if (o.label !== null || (o.words !== true && ir.manyIssueRefs(o.task, o.label) !== null)) return null; // several issues: each already runs in its own worktree (startMany)
  const isIssue = o.words !== true && /#\d+$/.test((await import("../commands/queue.ts")).normalizeRef(o.task.trim()) ?? "");
  let base: import("../commands/issues_run.ts").ManagedBase; try { base = ir.checkoutBase(o.repoDir, ir.recordEnv(isIssue)); } catch (e) { return refuse(`could not open this repository's record: ${e instanceof Error ? e.message : String(e)}`); }
  return runInManaged({ base, args: o.args, task: o.task, words: o.words === true, json: o.json, where: "checkout" });
}
/** One run in a new managed worktree of `base`, as a child engine10 that is told its run id; then the run end of issues_run.ts finishManaged (copy to
 *  the record, the cleanup checks, the one end line). What the work record says to do instead is done before anything is made. */
async function runInManaged(o: { base: import("../commands/issues_run.ts").ManagedBase; args: string[]; task: string; words: boolean; json: boolean; where: "checkout" | "mirror" }): Promise<number> {
  const ir = await import("../commands/issues_run.ts"), say = (s: string): void => { (o.json ? process.stderr : process.stdout).write(`${s}\n`); };
  const fail = (why: string): number => { process.stderr.write(`loki: ${why}. Nothing was run.\n`); noteRefusal("other"); return 2; };
  const step = await ir.takeStep({ record: o.base.record, repoDir: o.base.git, task: o.task, isIssue: !o.words && isIssueTask(o.task), noPr: o.args.includes("--no-pr"), fresh: o.args.includes("--fresh"), json: o.json, flags: o.args.filter((a) => ["--json", "--verbose", "--quiet"].includes(a)) }); // a stopped attempt goes on in its own worktree, before a new one is made
  if (typeof step === "number") return step;
  const st = ir.freshStart(o.base); if (!st.ok) return fail(`could not refresh the run's base: ${st.error}`);
  const idn = ir.managedIdentity(o.base); if (!idn.ok) return fail(idn.error); // the worktree must be able to commit: refused here, before the issue fetch or any spend
  const runId = ir.freshRunId();
  let made: { path: string; leftOut: number; note: string };
  try { made = ir.addManaged(o.base, runId, st.sha, { prep: true }); } catch (e) { return fail(`could not create the run's worktree: ${e instanceof Error ? e.message : String(e)}`); }
  const wt = made.path;
  if (made.note) process.stderr.write(`${made.note}\n`); // worktree_prep's own note on a dependency dir it did not copy
  if (st.note) process.stderr.write(`loki: ${st.note}\n`);
  process.stderr.write(o.where === "checkout"
    ? `loki: isolated run: working in its own worktree ${wt} (from ${st.ref} at ${st.sha.slice(0, 7)}); your checkout and branch are not touched (loki status runs from that folder)\n`
    : `loki: working in Loki's own worktree ${wt} (from ${st.ref} at ${st.sha.slice(0, 7)}; run loki status, loki verify and loki address from that folder)\n`);
  if (made.leftOut > 0) process.stderr.write(`loki: ${made.leftOut} uncommitted or untracked change${made.leftOut === 1 ? "" : "s"} in your checkout stay there and are not part of this run\n`);
  const rc = await ir.runThere(wt, o.args, { ...idn.env, [ISOLATION_ENV]: containerAsked(process.env) ? "container" : "none", [ISOLATED_ENV]: wt, LOKI_KEEP_RUN_BRANCH: "1", LOKI_NO_RESUME: "1", [ir.PRESET_RUN_ENV]: runId, [ir.RECORD_END_ENV]: "parent" }); // LOKI_KEEP_RUN_BRANCH: a kept worktree stays on the run's branch, its work in view; LOKI_NO_RESUME: the decision above was made with every stopped attempt in view
  say(ir.finishManaged(o.base, wt, runId).line);
  return rc;
}
/** A stopped run goes on in this folder (`loki start --resume [run]`, and the child of a start that found one), and so does a blocked one with its answer
 *  (`loki answer`): under the run's own lease, claim and budget, with the live line, and with its record written again at the end. */
export async function goOnHere(named: string | undefined, o: { noPr: boolean; json: boolean; verbose: boolean; quiet: boolean; answer?: { text: string; decide?: boolean; card?: import("./events.ts").QuestionCard | null } }): Promise<number> {
  const ro = await import("../util/run_outputs.ts"), ir = await import("../commands/issues_run.ts"), parentEnds = process.env[ir.RECORD_END_ENV] === "parent"; delete process.env[ir.RECORD_END_ENV];
  let repoDir: string; try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { return ro.resumeFlag(named, o.noPr); }
  const runId = ro.findInterrupted(repoDir, named, true)?.runId ?? named, runDir = join(repoDir, ".loki", "runs", runId ?? ""), path = join(runDir, "events.jsonl"), started = runId ? readEvents(path).find((e) => e.type === "run.started")?.data : undefined;
  const resume = (deps: import("../util/run_outputs.ts").ResumeDeps = {}): Promise<number> => ro.resumeFlag(runId, noPr, { ...deps, ...(o.answer ? { out: (l: string) => { process.stdout.write(l); } } : {}) }, o.answer?.text, o.answer); let noPr = o.noPr;
  if (!runId || !started) return resume(); // says why there is nothing to go on with
  if (o.answer && !noPr) { const olg = await import("../util/one_line_goal.ts"), pp = await olg.publishPlan(readOriginUrl(repoDir), () => import("./preflight.ts").then((m) => m.ghReady(process.env as Record<string, string>))), note = olg.publishNote(pp.reason); noPr = pp.noPr; if (note) process.stderr.write(`${note}\n`); } // as a start reads it: an answer takes no flag of its own
  const issue = typeof started["issue_ref"] === "string" && started["issue_ref"] ? started["issue_ref"] : null, max = Number(started["max_cost_usd"]);
  const cap = resolveCap(max > 0 ? String(max) : null, repoDir); if ("error" in cap) { process.stderr.write(`engine10: ${cap.error}\n`); return 2; } const bs = await budgetStart(repoDir, runId, cap); if (bs !== null) return bs;
  const rec = ir.recordSession({ repoDir, runId, runDir, task: issue ?? "", isIssue: issue !== null, parentEnds, claim: !noPr });
  if (rec && "refused" in rec) { process.stdout.write(`loki: ${rec.refused}\n`); noteRefusal("other"); return 2; }
  if (rec?.note) process.stderr.write(`loki: ${rec.note}\n`);
  rec?.start(`loki/${runId}`); clearRunControl(runDir); const seen = readEvents(path).length;
  rmSync(join(runDir, `outbox-${idempotencyKey("pr", runId, `loki/${runId}`)}.json`), { force: true }); // stages/pr.ts remembers a push by run and branch: what this run adds now has to be pushed too (push-pr finds the open pull request again)
  let view = (): void => {}; const provider = String(started["provider"] ?? "claude"), model = String(started["model"] ?? "");
  try {
    const rc = await resume({ supervise: async (s) => {
      view = liveView({ repoDir, eventsPath: path, provider, json: o.json, verbose: o.verbose }); const pr = s.pr;
      if (cap.source === "budget") s.env = { ...s.env, LOKI_E10_MAX_COST_USD: String(cap.usd) };
      return runSupervisor({ ...s, notProvenShown: !o.json && !o.quiet, ...(pr ? { pr: heldPr(pr, rec), deepArgv: [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "deep-worker", runId, provider, model] } : {}) });
    } });
    await new Promise((x) => setTimeout(x, 300)); view(); view = () => {};
    const h = await import("./hold_labels.ts"), events = readEvents(path), res = h.runResultOf({ runId, events, receipt: h.readReceiptJson(join(runDir, "receipt.json")), mergeState: h.readMergeState(runDir) });
    if (events.length > seen) process.stdout.write(o.json ? `${JSON.stringify({ ok: rc === 0, run_id: runId, label: res.label, pr_url: res.pr_url, next: res.next })}\n` : `${res.label}${res.done ? `: ${res.done}` : ""}\n${res.pr_url ? `PR: ${res.pr_url}\n` : ""}Next: ${res.next.say}${res.next.command ? ` (${res.next.command})` : ""}\n`);
    else if (rc === 2) process.stderr.write(`loki: nothing was started. Next: clear what the line above names, then ${o.answer ? `loki answer ${runId}` : `loki start ${issue ?? "<the same goal>"}`} again${o.answer ? "" : ", or add --fresh to start over"}\n`);
    const end = ir.runEndFacts(runDir); rec?.end(end);
    const closed = ir.closeReplaced({ repoDir, runDir, now: end.prUrl }); if (closed) (o.json ? process.stderr : process.stdout).write(`loki: ${closed}\n`);
    return rc;
  } finally { view(); rec?.release(); }
}
/** The pull request step of a run that holds its issue: asked once more first, so a run that was taken over opens nothing. */
const heldPr = (pr: PrStep, rec: { holds(): boolean } | null): PrStep => async (p) => (rec && !rec.holds() ? { url: null, draft: false, existing: null, notProven: ["PR not opened: another run took this issue over"] } : pr(p));
/** What a person sees while a run works: the live console or line, the stage lines under --verbose, nothing under --json. Returns the stop. */
function liveView(o: { repoDir: string; eventsPath: string; provider: string; json: boolean; verbose: boolean }): () => void {
  if (o.json) return () => {};
  const t0 = Date.now(), from = existsSync(o.eventsPath) ? readEvents(o.eventsPath).length : 0; let stop = (): void => {}, tick: ReturnType<typeof setInterval> | null = null;
  const follow = (f: (e: EventEnvelope) => void): ReturnType<typeof setInterval> => setInterval(() => { if (existsSync(o.eventsPath)) { clearInterval(wait); stop = tail(o.eventsPath, (e) => { if (e.seq >= from) f(e); }, { intervalMs: 250 }); } }, 100);
  let wait: ReturnType<typeof setInterval>;
  if (o.verbose) {
    const cand = new CandidateView({ repoDir: o.repoDir, columns: terminalWidth() }), seen: EventEnvelope[] = []; // AWE-1: the candidate diff and check ticks too; stage lines carry the run spend so far
    wait = follow((e) => {
      seen.push(e); cand.onEvent(e, (l) => { process.stdout.write(`${l.join("\n")}\n`); }); const clockS = (Date.parse(e.ts) - t0) / 1000, d = e.data;
      if (e.type.startsWith("stage.") && e.type !== "stage.started") process.stdout.write(formatStageLine({ clockS, name: String(e.stage), status: e.type === "stage.completed" ? "done" : e.type === "stage.failed" ? "failed" : "skipped", durationS: Number(d.duration_s ?? 0), detail: String(d.reason ?? d.summary ?? ""), spend: spendSoFar(seen, join(o.repoDir, ".loki")) }) + "\n");
      else if (e.type === "heartbeat") process.stdout.write(formatHeartbeatLine({ clockS, stage: String(e.stage), waitingOn: `${o.provider} session`, elapsedS: Number(d.elapsed_s ?? 0), diff: d.diff as { files: number; insertions: number; deletions: number } | null, running: (d.running as { tool: string; elapsed_s: number; what?: string } | undefined) ?? null }) + "\n");
    });
    return () => { clearInterval(wait); stop(); };
  }
  const line = consoleOn() ? new LiveConsole({ write: (x) => { process.stdout.write(x); }, repoDir: o.repoDir }) : new LiveLine({ tty: !!process.stdout.isTTY, write: (x) => { process.stdout.write(x); }, columns: terminalWidth(), graceS: 3, repoDir: o.repoDir }); // a terminal gets the live console (LOKI_CONSOLE=0 keeps the one-line status); pipes and CI keep the plain lines
  if (process.env.LOKI_CONTROL_PLANE_URL) line.setUrl(process.env.LOKI_CONTROL_PLANE_URL);
  tick = setInterval(() => line.tick(), 1000); wait = follow((e) => line.onEvent(e));
  return () => { clearInterval(wait); if (tick) clearInterval(tick); stop(); line.clear(); };
}
/** `loki resume [run]` is `loki start` with nothing named, or with the run named. */
export const resumeMain = (args: string[]): Promise<number> => { const id = args.find((a) => !a.startsWith("-")); return main([...args.filter((a) => a.startsWith("-")), ...(id ? ["--resume", id] : [])]); };
export const runSummaryCost = (events: EventEnvelope[], tampered: boolean, repoDir: string): ReturnType<typeof summaryCost> => summaryCost(events, tampered, join(repoDir, ".loki"));
export async function main(args: string[]): Promise<number> { // `loki "<task>"` (cli.ts routes every run here): P0 of one run, ending in the 5-line summary
  const words: string[] = [], many: { limit?: number; parallel?: number } = {};
  let isoFlag: string | null = null; const isoDrop = new Set<number>(); // ISOLATION: the flag's value and the argv indexes the isolated child does not get
  let briefWords = false, eoo = false, resume = false, fresh = false, program = false, remote = false, repos: string[] = [], quiet = false, label: string | null = null, specFile: string | null = null, prdFile: string | null = null, maxCost: string | null = null, noPr = false, sealPatch: string | null = null, deep = false, json = false, verbose = false, provider = process.env.LOKI_PROVIDER || "claude", providerNamed = Boolean(process.env.LOKI_PROVIDER);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (eoo) { words.push(a); continue; } // TEN-STABILITY-37, #759: after `--` every token is task text, a known flag included (route.sh puts the task there)
    if (a === "--no-pr") noPr = true;
    else if (a === "--deep") deep = true;
    else if (a === "--verified") process.env.LOKI_VERIFIED = "1"; // RW-03: the worker and every stage read the variable, so the flag and the variable are one switch
    else if (a === "--json") json = true;
    else if (a === "--verbose") verbose = true;
    else if (a === "--quiet") quiet = true; // OC-OUTPUT: unified summary only
    else if (TIME_FLAGS[a.split("=")[0]!]) { const name = a.split("=")[0]!, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i], s = parseDurationS(v); if (s === null) { process.stderr.write(`engine10: ${name} needs a duration (seconds, or 90m / 2h), got '${v ?? ""}'\n`); noteRefusal("unsupported_flag"); return 2; } process.env[TIME_FLAGS[name]!] = String(s); } // NO-DEFAULT-BUDGET: the user's opt-in time limits
    else if (a === "--max-cost") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --max-cost needs a value\n"); noteRefusal("unsupported_flag"); return 2; } maxCost = v; i++; } // TEN-STABILITY-63: a missing or flag-shaped value exits 2 instead of becoming ""
    else if (a.startsWith("--max-cost=")) maxCost = a.slice(11); // TEN-STABILITY-38: exact flag only, so --max-costly is an unknown flag
    else if (a === "--provider") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --provider needs a value\n"); noteRefusal("unsupported_flag"); return 2; } provider = v; providerNamed = true; i++; } // TEN-UX-33: a missing or flag-shaped value never silently keeps the env provider or eats the next flag
    else if (a === "--spec") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --spec needs a value\n"); noteRefusal("unsupported_flag"); return 2; } specFile = v; i++; } // TEN-STABILITY-63
    else if (a.startsWith("--spec=")) specFile = a.slice(7);
    else if (a === "--prd") { const v = args[i + 1]; if (v === undefined || v === "") { process.stderr.write("engine10: --prd needs a file\n"); noteRefusal("prd_missing"); return 2; } prdFile = v; i++; } // BIG-SPEC: a spec of any size arrives as its file, never as one argv string
    else if (a.startsWith("--prd=")) prdFile = a.slice(6);
    else if (a === "--resume") resume = true;
    else if (a === WORDS_FLAG) briefWords = true; // #765: the router marked the task as the words of a --brief, never an issue reference
    else if (a === "--fresh") fresh = true; // SB-12: skip the interrupted-run offer
    else if (a === "--split") process.env.LOKI_TEXT_SPLIT = "1"; // #815: one switch with LOKI_TEXT_SPLIT=1 (engine10/sizing.ts textSplitOn)
    else if (a === "--program") program = true; // #827: deliver the goal as a program (commands/issues_run.ts startProgram); entry by this request only
    else if (a === "--repo" || a.startsWith("--repo=")) { const v = a.includes("=") ? a.slice(7) : args[++i]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --repo needs a checkout folder\n"); noteRefusal("unsupported_flag"); return 2; } repos.push(v); } // fleet lane 10 (#828): with --program, another repository the program may change (repeatable)
    else if (a === "--hub") remote = true; // fleet lane 5 (#828): with --program, every part runs on a Hub worker (refused at start when no Hub work queue answers). Not --remote: the removed legacy `--remote URL` is still refused with its own line by the shell front
    else if (!eoo && /^--isolation(=|$)/.test(a)) { const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --isolation needs a value: none, worktree, container or worktree,container\n"); noteRefusal("unsupported_flag"); return 2; } isoFlag = isoFlag === null ? v : `${isoFlag},${v}`; isoDrop.add(i); if (!a.includes("=")) isoDrop.add(++i); } // ISOLATION (#232): the run's own worktree; CONTAINER (#828): a second --isolation adds to the first (-w with --isolation container)
    else if (a === "--base-current") process.env.LOKI_BASE_CURRENT = "1"; // PR-BASE (1 of 2): build on the current branch; the pull request then targets that branch (util/base_guard.ts prBasePlan)
    else if (a === "--label") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --label needs a value\n"); noteRefusal("unsupported_flag"); return 2; } label = v; i++; } // MANY: `loki start owner/repo --label L` runs every open issue carrying the label
    else if (a.startsWith("--label=")) label = a.slice(8);
    else if (!eoo && /^--(parallel|limit)(=|$)/.test(a)) { // MANY: `loki start owner/repo --label L --limit N --parallel K`, checked with the bounds of `loki issues run` (issues_run.ts parseIssuesArgs)
      const name = a.split("=")[0]!, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i], p = (await import("../commands/issues_run.ts")).parseIssuesArgs([name, v ?? ""]);
      if (typeof p === "string") { process.stderr.write(`engine10: ${p}\n`); noteRefusal("unsupported_flag"); return 2; }
      many[name === "--limit" ? "limit" : "parallel"] = name === "--limit" ? p.limit : p.parallel;
    }
    else if (a === "--seal-existing") { const v = args[i + 1]; if (v === undefined || v === "" || v.startsWith("-")) { process.stderr.write("engine10: --seal-existing needs a patch file\n"); noteRefusal("unsupported_flag"); return 2; } sealPatch = resolve(v); noPr = true; i++; } // CW-12: the changes already exist as this patch; implement applies it instead of running a session, and no PR is ever opened
    else if (!eoo && ROLE_FLAG_ENV.has(a.includes("=") ? a.slice(0, a.indexOf("=")) : a)) { // ROLE-MODELS: --plan-model M ... --models plan=M,...; validated with the rest below
      const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a, v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
      if (v === undefined || v === "" || (!a.includes("=") && v.startsWith("-"))) { process.stderr.write(`engine10: ${name} needs a value\n`); noteRefusal("unsupported_flag"); return 2; }
      process.env[ROLE_FLAG_ENV.get(name)!] = v;
    }
    else if (a === "--" && !eoo) eoo = true; // TEN-STABILITY-37: `--` ends options, the rest is task text
    else if (!eoo && /^--?[A-Za-z][\w-]*(=\S*)?$/.test(a)) { process.stderr.write(`engine10: unknown flag ${a}\nusage: loki "<task>" [--no-pr] [--deep] [--verified] [--json] [--verbose] [--quiet] [--max-cost N] [--max-time DUR] [--verify-max-time DUR] [--provider P] [--spec F] [--seal-existing PATCH] [--resume] [--fresh] [--program [--hub]] [--base-current] [--isolation none|worktree|container|worktree,container] [--plan-model M --dev-model M --test-model M --review-model M --advisor-model M --helper-model M --escalate-model M | --models plan=M,...] [-- <task>]\n`); noteRefusal("unsupported_flag"); return 2; } // flag-shaped only: a PRD body starting with "- item" or "---" has whitespace and stays task text
    else words.push(a);
  }
  let task = words.join(" ").trim();
  if (prdFile !== null && !task) { // BIG-SPEC: the spec's text (a small one) or the pointer form naming the file (util/spec_file.ts specTaskText); never capped
    let abs = resolve(prdFile), text: string;
    try { abs = realpathSync(abs); text = readFileSync(abs, "utf8"); } catch { process.stderr.write(`engine10: cannot read the spec file ${abs}\n`); noteRefusal("prd_missing"); return 2; }
    task = specTaskText(abs, text).trim();
  }
  if (resume) return goOnHere(words[0], { noPr, json, verbose, quiet });
  let spec: LoadedSpec | null = null;
  if (specFile !== null) { // SPEC-FIRST-INTENT: refuse a spec that does not parse (exit 2, with the line) before any run state exists
    try { spec = loadSpecFile(resolve(specFile)); } catch (e) { process.stderr.write(`engine10: ${(e as Error).message}\n`); noteRefusal("prd_missing"); return 2; }
    if (!task) task = spec.task;
  }
  if (repos.length && !program) { process.stderr.write("loki: --repo names another repository a program may change; give it with --program\n"); noteRefusal("unsupported_flag"); return 2; } // fleet lane 10 (#828)
  if (!task && !fresh && process.env.LOKI_NO_RESUME !== "1" && !process.env[SPLIT_PART_ENV] && !process.env.LOKI_MILESTONE) { // #827: a bare `loki start` continues the open program in this checkout, else the repository's newest stopped run
    let rd = ""; try { rd = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { /* not a repo */ }
    const open = rd && existsSync(join(rd, ".loki", "milestones")) ? (await import("../features/speed/run_group.ts")).openProgramFor(rd) : null;
    if (open) { const iso = await settleIsolation(isoFlag, provider); if (typeof iso === "number") return iso; // #828: the resumed program's parts keep an asked-for container
      const cap = resolveCap(maxCost, rd); if ("error" in cap) { process.stderr.write(`engine10: ${cap.error}\n`); return 2; } return (await import("../commands/issues_run.ts")).startProgram({ repoDir: rd, noPr, provider, capUsd: cap.usd, goal: open.rec.goal }); }
    const went = rd ? await (await import("../commands/issues_run.ts")).goOnWithNewest(rd, noPr, [...(json ? ["--json"] : []), ...(verbose ? ["--verbose"] : []), ...(quiet ? ["--quiet"] : [])]) : null; if (typeof went === "number") return went; if (went !== null) { task = went; args = [...args, went]; }
  }
  if (!task) { process.stderr.write('loki: no goal given.\nusage: loki "<goal>"   (or: loki start <prd.md | owner/repo#N>)\n'); noteRefusal("prd_missing"); return 64; } // L009: a bare `loki start` or `loki quick` ends here (with no stopped run to go on with), never in the legacy loop
  if (spec === null) { const r = (await import("../util/one_line_goal.ts")).refuseCommandGoal(task); if (r !== null) return r; } // run safety: "status --help" passed as one argument is a command typed in quotes, never a run
  if ((many.limit !== undefined || (many.parallel !== undefined && !program)) && (spec !== null || sealPatch !== null || process.env.LOKI_UNIT_ID || briefWords || (await import("../commands/issues_run.ts")).manyIssueRefs(task, label) === null)) { // MANY: refused before any clone or run state; a malformed many-issue start is refused below with its own reason
    process.stderr.write("loki: --limit and --parallel run several issues at once: loki start owner/repo --label L [--limit N] [--parallel K] (or two or more owner/repo#N refs)\n"); noteRefusal("unsupported_flag"); return 2;
  }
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
        if (!mb.ok) { process.stderr.write(`loki: this folder is not a checkout of ${slug} and Loki could not prepare its own copy: ${mb.error}. Fix: gh auth login, or cd into a checkout of ${slug}\n`); noteRefusal("other"); return 2; }
        const refs = ir.manyIssueRefs(task, label);
        if (typeof refs === "string") { process.stderr.write(`loki: ${refs}\n`); noteRefusal("unsupported_flag"); return 2; }
        if (refs) { // several issues: each in its own worktree of the mirror, each with its own lease and (from the Hub) its own cap
          const cap = resolveCap(maxCost, mb.base.record); if ("error" in cap) { process.stderr.write(`engine10: ${cap.error}\n`); return 2; }
          return ir.startMany({ repoDir: mb.base.record, slug: refs.slug, numbers: refs.numbers, label: refs.label, noPr, capUsd: cap.usd, provider: providerNamed ? provider : null, managed: mb.base, ...many });
        }
        process.stderr.write(`loki: this folder is not a checkout of ${slug}; the run works in a worktree of Loki's own copy under ${mb.base.record}\n`);
        return runInManaged({ base: mb.base, args: args.filter((_, k) => !isoDrop.has(k)), task, words: false, json, where: "mirror" });
      }
    }
  }
  let repoDir: string;
  try {
    repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  } catch { // TEN-UX-01-F1: the one shared first-run mechanism (empty folder only) runs before the repo check, not only in preflight
    const i = await (await import("../util/first_run_repo.ts")).initEmptyRepo(process.cwd(), process.env);
    if (!i.notice) { process.stderr.write(`engine10: ${i.fatal ?? "not inside a git repository"}\n`); noteRefusal("not_a_repo"); return 2; }
    process.stderr.write(`engine10: ${i.notice}\n`);
    try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { process.stderr.write("engine10: not inside a git repository\n"); noteRefusal("not_a_repo"); return 2; }
  }
  delete process.env.LOKI_FIRST_RUN_FILES; // read only by the first-run init above; never handed to a model session
  if (!providerNamed) { // the project's saved choice (`loki provider set`), after --provider and LOKI_PROVIDER: a removed or unknown one is refused with how to clear it
    const rp = resolveRunProvider(undefined, process.env, repoDir);
    if (rp.refusal) { process.stderr.write(rp.refusal); noteRefusal("no_provider"); return 2; }
    if (rp.source === "saved") { provider = rp.provider; providerNamed = true; process.env.LOKI_PROVIDER = rp.provider; }
  }
  { // ISOLATION (#232): after the provider is settled (the child inherits it) and before the many-issue split, the folder lock and any run state
    const iso = await settleIsolation(isoFlag, provider); if (typeof iso === "number") return iso;
    if (iso.mode === "worktree") { const r = await runIsolated({ repoDir, args: args.filter((_, k) => !isoDrop.has(k)), task, label, words: briefWords, spec: spec !== null, sealPatch: sealPatch !== null, json }); if (r !== null) return r; }
  }
  { // BARE-SESSION F10: what the environment alone decides, before any child run, issue fetch, preflight read or epic split: the unknown-value warning, the scope (full
    // with its reason, never a refusal) and, for an explicit bare still in scope, a conflicting switch (exit 2). The model and the road are decided after the road below.
    const cm = await import("../util/claude_model.ts"), block = sessionRunScope(process.env, provider, { isIssue: true, sealPatch: sealPatch !== null }); // #756: --seal-existing and LOKI_E10_PROVE_BY_RUNNING=0 put every road out of scope, so they give full with the reason, never the exit 2
    const early = cm.sessionModeChoice(process.env, { provider, inScope: block === null, ...(block ? { scopeWhy: block } : {}), conflicts: sessionModeConflicts(process.env) });
    if (early.warning) process.stderr.write(`${early.warning}\n`);
    if (early.refuse) { process.stderr.write(`${early.refuse}\n`); noteRefusal("unsupported_flag"); return 2; }
  }
  if (spec === null && sealPatch === null && !process.env.LOKI_UNIT_ID && !briefWords) { // MANY: several issues of one repository (two or more refs, or owner/repo --label L) run at once, each a whole-issue run in its own worktree with its own pull request and label (commands/issues_run.ts startMany); one issue takes the single path below
    const ir = await import("../commands/issues_run.ts"), refs = ir.manyIssueRefs(task, label);
    if (typeof refs === "string") { process.stderr.write(`loki: ${refs}\n`); noteRefusal("unsupported_flag"); return 2; }
    if (refs) { const cap = resolveCap(maxCost, repoDir); if ("error" in cap) { process.stderr.write(`engine10: ${cap.error}\n`); return 2; } return ir.startMany({ repoDir, slug: refs.slug, numbers: refs.numbers, label: refs.label, noPr, capUsd: cap.usd, provider: providerNamed ? provider : null, ...many }); }
  }
  const olg = await import("../util/one_line_goal.ts"); // R01: infer provider and publish mode instead of refusing; the one-line note says what was assumed
  if (spec === null && !briefWords) { const g = olg.goalRef(task, readOriginUrl(repoDir), (s) => ISSUE_RE.test(s) || parseTrackerRef(s) !== null); if (g) { task = g.ref; process.stderr.write(`${g.note}\n`); } else if (/^#\d+$/.test(task.trim()) && process.env.LOKI_GOAL_REF !== "0") { process.stderr.write(`loki: ${task.trim()} names an issue of this checkout's GitHub repository, and this folder has no github.com origin; give the issue as owner/repo#N or its URL\n`); noteRefusal("other"); return 2; } } // FR01: a pasted issue URL, "#N" or "fix #N" reaches the issue path; a bare "#N" with no GitHub origin is refused, never run as the text "#N"
  const inferred = olg.inferProvider(process.env, providerNamed); if (inferred) { provider = inferred.provider; process.env.LOKI_PROVIDER = provider; process.stderr.write(`${inferred.note}\n`); }
  const isoTier = (await import("../runner/providers.ts")).isolationTier(provider, process.env); // ISOLATION TIER (#827, fleet lane 3): after the provider is final; printed with the start lines, on run.started and in the --json result
  if (isoTier.refuse) { process.stderr.write(`loki: ${isoTier.refuse}\n`); noteRefusal("unsupported_flag"); return 2; } // asked for the OS sandbox and it is not here: never a weaker run than asked for
  if (isoTier.asked === "auto") process.env.LOKI_OS_SANDBOX = isoTier.tier === "process with OS sandbox" ? "on" : "off"; // auto is decided once, here: every worker and session inherits the answer the run printed, never a probe of its own
  let localReason: import("../util/one_line_goal.ts").LocalReason | null = null, origBranch: string | null = null; try { origBranch = safeGit(repoDir, ["symbolic-ref", "-q", "--short", "HEAD"]).trim() || null; } catch { /* detached HEAD: landNext falls back to main */ }
  if (!noPr && sealPatch === null) { const pp = await olg.publishPlan(readOriginUrl(repoDir), () => import("./preflight.ts").then((m) => m.ghReady(process.env as Record<string, string>))); localReason = pp.reason; noPr = pp.noPr; const note = olg.publishNote(pp.reason); if (note) process.stderr.write(`${note}\n`); }
  const irm = await import("../commands/issues_run.ts"), parentEnds = process.env[irm.RECORD_END_ENV] === "parent";
  let from: import("../commands/issues_run.ts").StartFrom = { work: null, cont: null, closes: null, left: null };
  if (sealPatch === null && !program) { // the one decision of a start, before any spend: go on with the stopped attempt or the open pull request, say there is nothing to do, or start (over)
    let record: string | null = null; if (!irm.subRun(repoDir, process.env)) try { const rr = await import("../util/repo_record.ts"); record = rr.recordDir(rr.repoId(repoDir)); } catch { /* no record: this folder's own runs only */ }
    const d = await irm.takeStep({ record, repoDir, task, isIssue: spec === null && !briefWords && isIssueTask(task), noPr, fresh, json, said: parentEnds, flags: [...(json ? ["--json"] : []), ...(verbose ? ["--verbose"] : []), ...(quiet ? ["--quiet"] : [])] });
    if (typeof d === "number") { if (d === 2) noteRefusal("other"); return d; } from = d;
  }
  // acc-156: a claude run whose user named no model starts on DEFAULT_SESSION_MODEL (util/claude_model.ts) as a session pin, exactly as `--session-model <it>` would,
  // instead of the Claude CLI's own account default (Opus on many plans). The choice and why go on the start line and the receipt (LOKI_SESSION_MODEL_SOURCE).
  let modelWhy: string | null = null;
  if (provider === "claude") {
    let ch: import("../util/claude_model.ts").SessionModelChoice;
    try { ch = (await import("../util/claude_model.ts")).chooseSessionModel(process.env); } catch (err) { process.stderr.write(`engine10: ${err instanceof Error ? err.message : String(err)}\n`); return 2; }
    if (ch.pin) process.env.LOKI_SESSION_MODEL = ch.pin;
    process.env.LOKI_SESSION_MODEL_SOURCE = ch.source; modelWhy = ch.why;
  }
  let roleLine = ""; try { const cm = await import("../util/claude_model.ts"); cm.roleSettings(process.env); const ce = cm.roleValueError(process.env, provider) ?? cm.roleConflictError(process.env, provider); if (ce) throw new Error(ce); roleLine = [cm.roleStartLine(process.env, provider), provider === "claude" ? cm.fableRawApiNote(process.env) : ""].filter(Boolean).join("\n"); } catch (err) { process.stderr.write(`engine10: ${err instanceof Error ? err.message : String(err)}\n`); return 2; } // ROLE-MODELS: a bad role value is refused before any call, never dropped
  const preset = process.env[irm.PRESET_RUN_ENV] ?? ""; delete process.env[irm.PRESET_RUN_ENV]; delete process.env[irm.RECORD_END_ENV]; // Builder 2: read once, never inherited further
  const runId = irm.RUN_ID_RE.test(preset) && (process.env[ISOLATED_ENV] ?? "") !== "" ? preset : irm.freshRunId(); // a managed parent named the worktree and branch after this id
  const runDir = join(repoDir, ".loki", "runs", runId);
  const cap = resolveCap(maxCost, repoDir); if ("error" in cap) { process.stderr.write(`engine10: ${cap.error}\n`); return 2; } { const bs = await budgetStart(repoDir, runId, cap); if (bs !== null) return bs; } // B3: budgets as policy, before any session; nothing declared = untouched
  const trackerRef = briefWords ? null : parseTrackerRef(task), isIssue = !briefWords && (ISSUE_RE.test(task) || trackerRef !== null), model = resolveModel(provider), env: NodeJS.ProcessEnv = { ...process.env, ...(!quiet && !verbose && !json ? { LOKI_E10_READINESS_FOLD: "1" } : {}) };
  env.LOKI_E10_RUN_PROVIDER = provider; // ROLE-MODELS: the worker's tool-less calls and role resolution read the run's provider (--provider sets only a local here)
  // The repository's record, and for an issue of it the lease and the claim, taken before the issue fetch and any spend. A live holder refuses (exit 2,
  // nothing run); every return from here releases them (the session's exit hook), the normal end below writes the end line.
  const recS = sealPatch === null && !trackerRef ? irm.recordSession({ repoDir, runId, runDir, task, isIssue, parentEnds, claim: !noPr }) : null;
  if (recS && "refused" in recS) { process.stdout.write(`loki: ${recS.refused}\n`); noteRefusal("other"); return 2; }
  if (recS?.note) process.stderr.write(`loki: ${recS.note}\n`);
  if (quiet || verbose || json) delete env.LOKI_E10_READINESS_FOLD; // an inherited fold flag would hide the Readiness line outside default mode
  if (trackerRef && !process.env.LOKI_WRITEBACK_ISSUE) { process.env.LOKI_WRITEBACK_ISSUE = env.LOKI_WRITEBACK_ISSUE = trackerRef.key; process.env.LOKI_WRITEBACK_KIND = env.LOKI_WRITEBACK_KIND = trackerRef.source; } // writeback keys off the intake ref (direct `loki jira:KEY` path)
  { const rp = await (await import("../util/pr_lessons.ts")).replayKnownVerdict(repoDir, task, { fresh, json, skip: isIssue || spec !== null || sealPatch !== null || deep, provider, model }); if (rp !== null) return rp; } // L007: an identical rerun with a known verdict replays at zero cost, before any run state; --fresh runs the full pipeline
  { // D61-11b: unit intake first (fails closed, so a unit is never split into a group); its frozen spec and cost cap reach the worker env
    const u = (await import("../features/speed/unit_mode.ts")).unitIntake(process.env, repoDir, cap.usd);
    if (u && !u.ok) { process.stderr.write(`engine10: ${u.note}\n`); return 2; }
    if (u?.ok && u.note) process.stderr.write(`engine10: ${u.note}\n`);
    if (u) { Object.assign(env, u.env); cap.usd = parseCapUsd(env.LOKI_E10_MAX_COST_USD) ?? cap.usd; }
  }
  if (process.env.LOKI_SPEED !== "0" && !isIssue) { const [rt, sl, vc] = await Promise.all([import("../features/speed/route.ts"), import("./stages/seal.ts"), import("./verify_cmd.ts")]); const g = await rt.maybeRunGroup(task, repoDir, groupEnv(process.env, cap.usd, repoDir), { provider, sealExisting: sealPatch !== null, seal: { receiptSha256: sl.receiptSha256, verifyReceipt: vc.verifyReceipt, refuse: (await import("../util/run_outputs.ts")).sealRefusal } }); if (g.code !== null) return g.code; task = g.task; } // D61-16: group entry; fallback runs on the text the group saw
  if (spec) { // the worker reads the snapshot of exactly the bytes hashed here, never the live file
    mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, "spec.snapshot.md"), spec.raw);
    for (const e of [env, process.env]) { e.LOKI_E10_SPEC_PATH = relative(repoDir, spec.path); e.LOKI_E10_SPEC_SHA256 = spec.sha256; e.LOKI_E10_REPO_DIR = repoDir; }
  }
  let continueFrom: string | null = null, continueTarget: string | null = null, syncLine: string | null = null;
  env.LOKI_E10_MAX_COST_USD = String(cap.usd); const seed = cap.usd > 0 ? priorSpend(repoDir, task) : 0; if (seed > 0) env.LOKI_E10_SPENT_USD = String(seed); if (sealPatch !== null) { if (!existsSync(sealPatch)) { process.stderr.write(`engine10: --seal-existing patch not found: ${sealPatch}\n`); return 2; } env.LOKI_E10_SEAL_EXISTING_PATCH = sealPatch; } if (!isIssue) env.LOKI_E10_TASK_TEXT = task;
  else if (isIssue) {
    mkdirSync(runDir, { recursive: true }); // runDir must exist before the fetch child writes issue.json
    try { if (trackerRef) await fetchTrackerIssueToFile(trackerRef, join(runDir, "issue.json")); else fetchIssueToFile(task, join(runDir, "issue.json")); } catch (err) { // P1: deterministic, before any LLM
      process.stderr.write(`engine10: issue fetch failed: ${(err as Error).message.split("\n")[0]}\n`);
      return 2;
    }
    if (from.closes) irm.noteReplaces(runDir, from.closes);
    if (from.left) { const f = join(runDir, "issue.json"), j = JSON.parse(readFileSync(f, "utf8")) as { body?: unknown }; writeFileSync(f, JSON.stringify({ ...j, body: `${typeof j.body === "string" ? j.body : ""}${irm.leftTaskBlock(from.left)}` })); }
    if (!trackerRef && sealPatch === null) {
      if (from.cont) { // the open pull request is gone on with: its branch, what it left open as the task, its own base
        const c = irm.prepareContinue(repoDir, runDir, from.cont); if (!c.ok) { process.stdout.write(`${c.line}\n`); return 2; } continueFrom = c.rec.base_sha;
        const origin = readOriginUrl(repoDir), n = irm.runIssue(runDir)?.number, cc = origin && n ? irm.continueClaim({ runDir, runId, issue: n, cont: c.rec, sh: irm.claimSh(repoDir, origin) }) : null; if (cc && !cc.ok) { process.stdout.write(`${cc.line}\n`); noteRefusal("other"); return 2; }
        const onto = from.cont.pr.baseRef; if (onto && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(onto) && !onto.includes("..")) { continueTarget = `origin/${onto}`; try { const sy = (await import("../util/base_guard.ts")).continueBaseSync(repoDir, runDir, c.rec, continueTarget); if (sy.merge) continueFrom = sy.merge.target_sha; syncLine = sy.line; } catch (err) { process.stderr.write(`loki: base sync skipped: ${err instanceof Error ? err.message : String(err)}\n`); } } // BASE-SYNC (#762): the pull request's own base branch, fetched once; a moved target is merged in before the build
      }
      { const pf = await import("../features/issue_preflight.ts"), note = pf.preflightStartLine(pf.runIssuePreflight({ repoDir, runDir })); if (note) process.stderr.write(`${note}\n`); } // issue intake preflight: prior art, thread and freshness read with gh and git before any model call (read-only, never throws; LOKI_ISSUE_PREFLIGHT=0 opts out)
    }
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
      const open = existsSync(join(repoDir, ".loki", "milestones")) && process.env.LOKI_NO_RESUME !== "1" ? (await import("../features/speed/run_group.ts")).openProgramFor(repoDir, task) : null; // #827: the same goal with an open program continues it (--fresh sets the old record aside and starts a new program), never as one run beside it
      if (open) return irm.startProgram({ repoDir, noPr, provider, capUsd: cap.usd, goal: open.rec.goal, ...(repos.length ? { repos } : {}), ...(fresh ? { fresh: true } : {}), ...(remote ? { remote: true } : {}) });
      if (program) return irm.startProgram({ repoDir, noPr, provider, capUsd: cap.usd, goal: task, explicit: true, ...(repos.length ? { repos } : {}), ...(fresh ? { fresh: true } : {}), ...(many.parallel !== undefined ? { parallel: many.parallel } : {}), ...(remote ? { remote: true } : {}) }); // #827: --program, the one way in for a new program (and the one way to restart a stopped one)
      if (sz.textSplitOn(process.env)) { // --split (opt-in): the understand call is asked here, before the worker, so the parts can be planned; the plan stage then reads the recorded answer (same task, same hash) and makes no second call
        const prevRun = process.env["LOKI_E10_RUN_ID"]; process.env["LOKI_E10_RUN_ID"] = runId; // the call's ledger line carries this run's id (util/child_ledger.ts), as the worker's would
        let rec: import("./stages/plan.ts").UnderstandRecord | null = null;
        try { mkdirSync(runDir, { recursive: true }); const pl = await import("./stages/plan.ts"), mp = pl.understandMaps(repoDir); rec = await pl.understandAnswer({ runDir, repoDir }, task, undefined, mp.map, mp.tests); } catch { rec = null; } finally { if (prevRun === undefined) delete process.env["LOKI_E10_RUN_ID"]; else process.env["LOKI_E10_RUN_ID"] = prevRun; }
        modelTitle = rec?.answer?.title;
        if (rec?.answer?.size === "large") { const ep = await irm.startTextEpic({ repoDir, runDir, noPr, provider, capUsd: cap.usd, task, reason: rec.answer.title }); if (ep !== null) return ep; }
      }
    }
  }
  // BARE-SESSION: the build-session mode, decided once from the final provider, the implement model and the road, and carried to every worker (SESSION_MODE_ENV);
  // an inherited value never decides, and the per-call marker (runner/providers.ts BARE_SESSION_ENV) is never inherited. The warning was printed above.
  const cmb = await import("../util/claude_model.ts"), implModel = cmb.roleModel("dev", process.env, provider) ?? model, sScope = sessionRunScope(process.env, provider, { isIssue, sealPatch: sealPatch !== null });
  const buildMode = cmb.sessionModeChoice(process.env, { provider, implModel, inScope: sScope === null, ...(sScope ? { scopeWhy: sScope } : {}), conflicts: sessionModeConflicts(process.env, implModel) });
  if (buildMode.refuse) { process.stderr.write(`${buildMode.refuse}\n`); noteRefusal("unsupported_flag"); return 2; }
  for (const e of [env, process.env]) { if (buildMode.mode === "bare") e[SESSION_MODE_ENV] = "bare"; else delete e[SESSION_MODE_ENV]; delete e.LOKI_E10_BARE_SESSION; }
  const routeStart = routeStartLine(process.env, provider); // FC-35: printed before any stage, so it states the pre-plan state only (route.json does not exist yet). R1-15: null unless LOKI_ROUTER is on, so the start line is byte-identical otherwise
  const costIssue = ((): { title: string; body: string; labels: string[] } | undefined => { if (!isIssue) return undefined; try { const j = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { title?: unknown; body?: unknown; labels?: unknown }; return { title: typeof j.title === "string" ? j.title : "", body: typeof j.body === "string" ? j.body : "", labels: Array.isArray(j.labels) ? j.labels.filter((x): x is string => typeof x === "string") : [] }; } catch { return undefined; } })(); // COST-SIZE: the fetched issue sizes the quote (no model call)
  const costEst = encodeEstimate(process.env, repoDir, undefined, model, { road, provider }, costIssue); if (costEst) env.LOKI_E10_COST_ESTIMATE = costEst; // 11.3.0 T1: null under LOKI_COST_PREVIEW=0
  const afterSizing = !json && costEst !== null && quoteAfterSizing(process.env, join(repoDir, ".loki", "runs")); // #694: ONE estimate per run: the start line, or the sized line once the task is sized, never both
  const downgrades = modelDowngrades(provider); // D86 L1: any downgrade is printed here and recorded on run.started (key only when non-empty, receipt hashes stay stable)
  if (noPr || sealPatch !== null) env.LOKI_KNOWLEDGE_NO_PR = "1"; // KNOWLEDGE: on by default only for a run that opens a pull request (knowledge_facts.ts writeConsent)
  if (prPlan?.target) env.LOKI_E10_PR_TARGET = prPlan.target; // intake records it, the seal measures against it
  if (prPlan?.start_sha) env.LOKI_E10_START_FROM = prPlan.start_sha;
  if (continueFrom) env.LOKI_E10_START_FROM = continueFrom; if (continueTarget) env.LOKI_E10_PR_TARGET = continueTarget; // BASE-SYNC: a continued draft is measured against its own pull request's base // #687: a continued draft starts on its own base; intake moves the run branch to the draft head after the baseline
  if (prPlan?.pr_base) process.env.LOKI_PR_BASE = env.LOKI_PR_BASE = prPlan.pr_base; // the push opens the pull request into the user's branch (stages/pr.ts stackBase)
  // The header is at most three short lines: target and base; the model and how to change it; the cap (when one is set), the estimate and, under --verified, the verified-mode bounds. The rest (no-cap note, downgrades) is behind --verbose. Only a run with LOKI_ROUTER on gets a fourth line: its route and the downgrades that route makes.
  const downLine = downgrades.length ? `downgrade: ${downgrades.map((d) => `${d.stage} ${d.model} (${d.reason})`).join(", ")}` : "";
  const headLines = [`${START_LINE}, ${prPlan?.header ?? baseLine(repoDir)}`, modelWhy ? `model ${model} (${modelWhy})` : "", roleLine, [cap.usd > 0 ? capNote(cap.usd, cap.source) : "", costEst && !afterSizing ? startText(JSON.parse(costEst), cap.usd) : "", verifiedOn(env) ? verifiedHeader(env) : ""].filter(Boolean).join("; "), routeStart ? [routeStart, downLine].filter(Boolean).join("; ") : "",
    verbose ? [cap.usd > 0 ? "" : capNote(cap.usd, cap.source), routeStart ? "" : downLine].filter(Boolean).join("; ") : ""].filter(Boolean);
  if (!json) process.stdout.write(`${headLines.join("\n")}\n${isoTier.line}\n`); if (verbose && !json && cap.source === "subscription") process.stdout.write(`${SUBSCRIPTION_NOTE}\n`); // D48: the start lines name the engine; provider, model and run id are in the receipt
  if (!json && buildMode.mode === "bare") process.stdout.write(`${BARE_START_LINE}\n`); else if (!json && buildMode.set) process.stdout.write(`Build session: full (${buildMode.why}).\n`); // BARE-SESSION D8: nothing when LOKI_SESSION is unset and the mode is full, so the default header is unchanged
  if (prPlan?.line) (json ? process.stderr : process.stdout).write(`${prPlan.line}\n`); // said once, in plain words, before any session
  if (syncLine) (json ? process.stderr : process.stdout).write(`${syncLine}\n`); // BASE-SYNC (#762): one line, only when the target moved
  // PR-BASE end (2 of 2)
  if (costEst && process.env.LOKI_COST_CONFIRM === "1" && process.stdin.isTTY && !json && !(await (await import("../commands/issues_run.ts")).askYesNo("Proceed with this run? [y/N] "))) { process.stdout.write("Run cancelled before start (LOKI_COST_CONFIRM).\n"); return 1; }
  const capLine = !json ? [disclosureLine(provider), unenforceableNote(provider, cap.usd)].filter(Boolean).join("\n") : null; if (capLine) process.stdout.write(`${capLine}\n`);
  try { writeStandardsStartLines(repoDir, env.LOKI_E10_START_FROM || "HEAD", env, json); } catch { /* D1: a start line is never a reason to stop */ } // D1 STANDARDS PACKS: nothing unless LOKI_STANDARDS=1 (or a stderr line when only LOKI_STANDARDS_PACKS is set) // LM-004: one line when the provider lacks a guarantee claude has; claude prints nothing extra
  try {
  const t0 = Date.now();
  const eventsPath = join(repoDir, eventsRelPath(runId));
  const viewDone = liveView({ repoDir, eventsPath, provider, json, verbose });
  let reqMap: { requirements: { id: string; text: string; status: string }[] } | null | undefined; // REQTRACE: computed once, before the PR stage, from intake/spec plus verify results; undefined = not yet computed
  const reqOnce = async (evs: ReturnType<typeof readEvents>): Promise<NonNullable<typeof reqMap> | null> => { if (reqMap === undefined) { const rq = await import("../features/contract.ts"); reqMap = rq.writeFromEngine10(repoDir, join(repoDir, ".loki"), runDir, isIssue ? null : task, evs); } return reqMap; }; // also removes a prior run's stale map when this run has no requirements
  const sized = deep ? null : resolveRunCapS(repoDir, cap.usd <= 0, env), dlS = deep ? deadlineCapS(env) : undefined, capS = sized?.capS ?? (dlS === undefined ? deepCapS(env) : Math.min(deepCapS(env), dlS)); /* NO-DEFAULT-BUDGET: --deep has no 2700 s cap unless budgets are on */ // RUN-DEADLINE: a deep run honors the outer deadline too
  applyCapEnv(env, capS, sized); // FC-21b: starts at DEFAULT_CAP_S; the worker resizes once after plan from plan-scope.json unless the cap is fixed
  const statusStep = noPr || briefWords || !ISSUE_RE.test(task) ? undefined : (await import("../util/run_outputs.ts")).issueStatusProjector({ pushSh: (await import("./stages/pr.ts")).DEFAULT_PUSH_SH, env, origin: readOriginUrl(repoDir), repoDir, runDir, runId, issueRef: task, eventsPath }), stopPlan = statusStep ? tail(eventsPath, (e) => { if (e.type === "stage.completed" && e.stage === "plan") void statusStep(); }, { intervalMs: 500 }) : () => {};
  let refusedAs: PreflightBlocker = "other"; // AN-08
  recS?.start(`loki/${runId}`);
  const res = await runSupervisor({
    runId, repoDir, env, capS, capCeilingS: sized?.ceilingS, sizedQuote: afterSizing, notProvenShown: !json && !quiet, ...(localReason === "gh_unauthenticated" ? { noPrReason: "gh is missing or not signed in (install gh and run gh auth login to get a pull request next time)" } : {}),
    workerArgv: [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "worker", runId, provider, model, deep ? "deep" : "fast"], deepArgv: noPr ? undefined : [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "deep-worker", runId, provider, model], status: statusStep,
    started: {
      task_source: isIssue ? "issue" : "text", issue_ref: isIssue ? task : null, road, isolation: isoTier.tier, ...(isIssue ? {} : { title: taskTitle(task, modelTitle) }), road_reason: roadReason(road, task, { spec: spec !== null, sealPatch: sealPatch !== null, provider }), provider, model, deep, cap_s: capS, cap_ceiling_s: sized?.ceilingS ?? capS, max_cost_usd: cap.usd, // CLEAN-TITLE: the title
      model_override_applied: !!process.env.LOKI_MODEL_OVERRIDE && provider === "claude", branch: `loki/${runId}`, ...runIntent(repoDir),
      ...(downgrades.length ? { downgrades } : {}), ...runIdentity(repoDir, process.env, model),
      ...(await import("../e10ext/runner_report.ts").then((m) => m.recordedRunner(process.env)).catch(() => ({}))), // RELEASE C: the runner and who started it, recorded in the signed log
      ...(buildMode.set || buildMode.mode === "bare" ? { session_mode: buildMode.mode } : {}), // BARE-SESSION D8: key only when LOKI_SESSION is set or the mode is bare (as downgrades), so a default run.started is unchanged
    },
    work: from.work,
    pr: noPr ? undefined : heldPr(async ({ pushEnv, verdict, notProven, recordSpawnEnv, recordScan }) => {
      const gate = prGate(repoDir, runId), policy = gate.policy ? { policy: gate.policy } : {}; // autonomy ladder: deny = no PR plus a not-proven line; require_approval = draft PR (unless an approval is recorded for this run's decision)
      if ("deny" in gate) return { url: null, draft: false, existing: null, notProven: [gate.deny], ...policy };
      const { loadRunOutputs } = await import("../util/run_outputs.ts"), { runPr } = await import("./stages/pr.ts"); // supervisor-only: the worker never loads pr.ts
      const events = readEvents(eventsPath);
      const sealed: Record<string, unknown> = { ...((events.findLast((e) => e.type === "receipt.sealed")?.data ?? {}) as Record<string, unknown>), not_proven: "note" in gate && gate.note ? [...notProven, gate.note] : notProven }; // notProven (backstop/tamper included): a killed worker never sealed a receipt; explicit Record annotation keeps sealed.path typed instead of narrowing to the {} branch of the ?? union (TS2339, E-67 round 5 REJECT finding 2)
      const hbase = (await import("../util/run_outputs.ts")).runBaseOverride(events) ?? events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data.base_sha, hpc = partialCost(events, false, join(repoDir, ".loki")); // HANDOFF: the PR body carries the same handoff
      const hdl = await runDisplay(events, verdict, verdict, runDir); // #765: the handoff in the body shows the display label too (display only)
      const handoffMd = handoffSection({ display: hdl, requirements: (await reqOnce(events))?.requirements ?? null, sinceMs: t0, repoDir, runId, events, outcome: String(verdict), usd: runCostUsd(events, false, join(repoDir, ".loki")), partialUsd: hpc.usd, measuredSessions: hpc.measured, totalSessions: hpc.total, elapsedS: null, notProven, baseSha: typeof hbase === "string" ? hbase : null, stats: diffStat(repoDir, typeof hbase === "string" ? hbase : null) });
      const r = await runPr({
        runId, repoDir, runDir, branch: `loki/${runId}`, pinnedOrigin: pushEnv._LOKI_PINNED_ORIGIN, handoffMd,
        outputs: () => ({ ...loadRunOutputs(runDir, events), seal: { ...sealed, verdict, receipt_path: sealed.path } }), // L7: the PR body reads recorded intake, plan and verify data, not only seal
        capHit: () => events.some((e) => e.type === "cap.hit"), draft: gate.draft,
        emit: (t: string, _s: unknown, d: Record<string, unknown>) => { if (t === "test.result") recordScan?.(d); }, // only the scan before the push; pr.opened is appended by runSupervisor from the outcome
      } as unknown as PrContext, new AbortController().signal, { onSpawnEnv: recordSpawnEnv });
      const d = r.data as { pr_url?: string; draft?: boolean; existing?: boolean | null; not_proven?: string[] };
      const refused = (r.data as { push_refused?: PushRefusal }).push_refused; if (refused) return { url: null, draft: false, existing: null, notProven: [String(r.reason)], refused, ...policy };
      if (r.status !== "completed") return { url: null, draft: false, existing: null, notProven: [`PR not opened: ${r.reason}`], ...policy };
      return { url: d.pr_url ?? null, draft: d.draft === true, existing: d.existing ?? null, notProven: d.not_proven, ...policy };
    }, recS),
    comment: noPr ? undefined : async ({ issueRef, reason, prUrl }) => { // E-67: a FAILED, no-diff issue run has no PR; comment instead of vanishing
      const { DEFAULT_PUSH_SH } = await import("./stages/pr.ts"); // supervisor-only, same credentialed script as pr
      mkdirSync(runDir, { recursive: true });
      const bodyFile = join(runDir, "backstop-comment.md");
      writeFileSync(bodyFile, `<!-- loki-backstop -->\nLoki 10 run ${runId} ${prUrl ? `opened draft PR ${prUrl}` : "ended without a PR"}.\n\n${prUrl ? "One question" : "Reason"}: ${maskOutbound(reason)}\n`); // OUTBOUND-EVIDENCE-MASK (#682): posted on the issue
      const argv = pushArgv({ cmd: "issue-comment", issueRef, bodyFile });
      const origin = readOriginUrl(repoDir), r = spawnSync("bash", [DEFAULT_PUSH_SH, ...argv], { env: origin ? { ...env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin } : env, encoding: "utf8" }); // the push script refuses an unpinned origin
      return { argv, ok: r.status === 0, ...(/^skipped: /m.test(String(r.stdout)) ? { skipped: true } : {}) };
    },
  }).catch((e) => { if (!(e instanceof PreflightError)) throw e; process.stderr.write(`${e.message}\n`); refusedAs = e.blocker; return null; });
  stopPlan();
  if (!res) { viewDone(); noteRefusal(refusedAs); recS?.end({ verdict: null, prUrl: null }); return 2; } // preflight refused: exit 2 with the fatal line, before any run state; the claim is released
  await new Promise((r) => setTimeout(r, 300)); // let the tail flush the last lines
  viewDone();
  const events = readEvents(eventsPath), f = fold(events); noteRefusalFromEvents(events); // AN-08: an intake refusal (dirty tracked tree) is named by the failed intake event
  recS?.end({ verdict: res.verdict ?? null, prUrl: res.prUrl ?? null }); // Builder 2: the end line (or, under a managed parent, only the lease release) and the copy to <record>/runs
  { const closed = irm.closeReplaced({ repoDir, runDir, now: res.prUrl ?? null }); if (closed) (json ? process.stderr : process.stdout).write(`loki: ${closed}\n`); }
  const sawCost = events.some((e) => e.type === "cost"), cli = process.env.LOKI_E10_INVOKER === "cli";
  const { usd, pc } = runSummaryCost(events, res.tampered, repoDir); // E-69: same tamper guard as costUsd elsewhere -- a TAMPERED run never prints a trusted dollar figure
  const display = await runDisplay(events, res.verdict, res.outcome, runDir, res.tampered, true); // #760 F2: display only, never read by a gate
  const mergeSaved = events.findLast((e) => e.type === "stage.completed" && e.stage === "implement")?.data.base_merge as { saved?: unknown } | undefined, mergeRes0 = json ? null : (await import("../util/base_guard.ts")).mergeResultLine(runDir), mergeRes = mergeRes0 && typeof mergeSaved?.saved === "string" && /^refs\/loki\/merge-attempt\/[A-Za-z0-9-]+$/.test(mergeSaved.saved) ? `${mergeRes0}\nyour session's attempt is saved at ${mergeSaved.saved}` : mergeRes0, mergeYes = !!mergeRes && mergeRes.endsWith(": yes"); // BASE-SYNC (#762)
  const out = json ? `${JSON.stringify({ ok: EXIT[res.outcome] === 0, outcome: res.outcome, stop: res.stop, run_id: runId, receipt_sha256: res.receiptSha, display_label: display?.label ?? res.outcome, display_reason: display?.reason ?? null })}\n` : renderMainOutput(events, {
    pr: res.prUrl ? { url: res.prUrl, draft: res.prDraft } : null, prFailed: res.prUrl ? null : prFailureOf(res.notProven, runId), // DELIVER-ENG B: where the work is, why, and the publish command
    verdict: res.verdict, outcome: res.outcome, reason: reasonOf(events, res.tampered, res.stop, res.outcome), receipt: { sha: res.tampered ? null : res.receiptSha, tampered: res.tampered, signed: res.tampered ? null : (events.findLast((e) => e.type === "receipt.sealed")?.data.signed as boolean | undefined) ?? null }, notProven: res.notProven, heldByKinds: heldByKindsOf(events), display, flaky: ((f.stages["verify"]?.data.flaky as unknown[] | undefined) ?? []).filter((n): n is string => typeof n === "string"),
    cost: {
      usd, provider, tokens: summaryTokens(f, sawCost), ...summaryCache(events, res.tampered), note: !res.tampered && cli && (usd === null || events.some((e) => e.type === "cost" && e.data.source === "cli-invoker-unmetered")) ? "CLI invoker records no cost" : null,
      partialUsd: pc.usd, measuredSessions: pc.measured, totalSessions: pc.total, stageShares: res.tampered ? null : stageShareText(events, usd),
    },
    wallS: Number(f.run.completed?.data.wall_s ?? (Date.now() - t0) / 1000),
    stages: events.filter((e) => e.type === "stage.completed" && typeof e.data.duration_s === "number")
      .map((e) => ({ label: String(e.stage), seconds: e.data.duration_s as number })), merges: mergeYes && !verbose ? mergeRes : null, // #765: "Merges into main: yes" on its own line under the PR line
  }, verbose), outM = mergeRes && (verbose || !mergeYes) ? `${mergeRes}\n${out}` : out; // BASE-SYNC (#762): a conflict or an unknown state is its own line, before the holds; "yes" is its own line under the PR line in default mode (#765)
  const rmap = await reqOnce(events), uncovered = rmap ? rmap.requirements.filter((r) => r.status === "uncovered").length : 0; // REQTRACE: same map the PR body used (or computed now when no PR stage ran)
  const baseSha = (await import("../util/run_outputs.ts")).runBaseOverride(events) ?? events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data.base_sha, hbs = typeof baseSha === "string" ? baseSha : null, ds = diffStat(repoDir, hbs, runHead(repoDir, runId));
  let handoffRef = ""; if (!json) { handoffRef = writeHandoff({ requirements: rmap?.requirements ?? null, sinceMs: t0, repoDir, runId, events, outcome: res.outcome, display, reason: reasonOf(events, res.tampered, res.stop, res.outcome), prUrl: res.prUrl, draft: res.prUrl ? res.prDraft : res.verdict !== "VERIFIED", usd, partialUsd: pc.usd, measuredSessions: pc.measured, totalSessions: pc.total, elapsedS: Number(f.run.completed?.data.wall_s ?? (Date.now() - t0) / 1000), notProven: res.notProven, task, baseSha: hbs, stats: ds }) ? "review: .loki/review/HANDOFF.md" : ""; } // HANDOFF: written on every outcome; the pointer goes on the Next: line
  // OC-OUTPUT: unified run summary, same format as the legacy engine (autonomy/lib/run-summary.sh)
  const rr = resultOf(res.outcome); if (res.outcome === "BUDGET_STOP" && cap.usd > 0) writeBudgetStop(repoDir, runId, { task: task.trim(), cap_usd: cap.usd, spent_usd: seed + (usd ?? 0), source: cap.source });
  const ui = { result: rr, filesChanged: ds?.files ?? null, insertions: ds?.ins, deletions: ds?.del, costUsd: usd, elapsedS: Number(f.run.completed?.data.wall_s ?? (Date.now() - t0) / 1000), receiptPath: res.receiptSha ? join(runDir, "receipt.json") : null, next: res.outcome === "BUDGET_STOP" && cap.usd > 0 ? budgetNext(seed + (usd ?? 0), cap.usd) : display?.next ? display.next : nextOf(rr, ds?.files ?? null, reasonOf(events, res.tampered, res.stop, res.outcome), provider, runId, res.prUrl ? "" : olg.landNext(localReason, typeof f.stages["intake"]?.data.branch === "string" ? f.stages["intake"].data.branch : null, origBranch)), uncovered, dashboardUrl: await import("../util/run_summary.ts").then((m) => m.dashboardLink(repoDir, runId)).catch(() => null) }; // the run's page in the dashboard when one is running (found, never started)
  const rdy = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data.readiness; // FV-readiness-env-3: default mode prints readiness on its own line above Next:
  const riskLine = readRiskSummary(repoDir, t0); // RISKTIER: this run's recorded tier, deferred checks stated as not run
  const rs = await import("../util/receipt_surface.ts"), card = !json && !quiet && rs.aweOn("LOKI_AWE_PROOF_CARD") ? rs.proofCardOf(res.tampered ? null : rs.readReceiptAt(events.findLast((e) => e.type === "receipt.sealed")?.data.path)) : null; // AWE-2: proof card from receipt.json; a tampered run reads "not run"
  process.stdout.write(json ? `${JSON.stringify({ ...JSON.parse(out), isolation: isoTier.tier, summary: { ...summaryObject(ui), ...(riskLine ? { risk: riskLine } : {}) } })}\n` : quiet ? withRiskLine(formatRunSummary(ui, { color: useColor() }), riskLine, 99) + (handoffRef ? `${handoffRef}\n` : "") : verbose ? `${outM}\n${withRiskLine(formatRunSummary(ui, { color: useColor() }), riskLine, 99)}${handoffRef ? `${handoffRef}\n` : ""}` : withNextBlock(outM, ui, { review: handoffRef, readiness: typeof rdy === "string" ? rdy : "", risk: riskLine && outM.replace(/\n+$/, "").split("\n").length - (mergeYes ? 1 : 0) + 2 + (capLine ? 1 : 0) <= 7 ? riskLine : null, proof: card ? rs.renderAweProofLine(card) : null })); // #765: the summary block, then the dashboard, readiness and risk lines each on its own, then one Next: line (next, review, proof); the risk line shows when it did at v11.211.2 (a short summary: block plus Next plus it within 7 lines)
  if (card && verbose) process.stdout.write(`\n${rs.renderAweProofCard(card, useColor())}\n`); // AWE-2: the full proof card, after the summary, under --verbose
  return res.outcome === "CANCELLED" && res.notProven.some((n) => n.endsWith("SIGTERM")) ? 143 : exitCodeOf(res.outcome); // a SIGTERM cancel keeps the conventional 128+15
  } finally { recS?.release(); } // a no-op once the run ended
}
