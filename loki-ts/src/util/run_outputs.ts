// L7 shared contract: the single typed source for every field an output producer (PR body, receipt summary, reports) reads.
// A producer that runs outside the worker (the supervisor opens the PR after the worker exits) has no live stage outputs, so it
// rebuilds them here from the recorded run: the last stage.completed event per stage, then issue.json and plan-output.txt as fallbacks.
// Field map (producer reads -> recorded by):
//   intake.task / intake.title      <- intake stage.completed, else issue.json (title + body)
//   plan.plan / plan.relevant_files <- plan stage.completed, else plan-output.txt
//   verify.changed_files / checks   <- verify stage.completed (the diff and the evidence)
//   wall.files / wall.base_run      <- wall stage.completed
import { specSnapshot } from "./spec_file.ts";
import { joinUnderstood } from "./intent_card.ts";
import { type Gauge, gaugeLine, type GaugeSide } from "./gauge.ts";
import type { Receipt } from "../engine10/types.ts";
import { clipWords } from "./term_width.ts";
import { execFile, spawnSync } from "node:child_process";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { conflictReasonOf, partialCost, readEvents, repairTornTail, recordChangeEvent, type Folded, endedCostUsd } from "../engine10/events.ts";
import { cacheSavings } from "../runner/budget.ts";
import { answerMark, answeredTask, blockedCompletion, effectiveEvents, pendingDecide } from "./conflict_resume.ts";
import { eventsRelPath, githubRepoFromUrl, readOriginUrl } from "./engine_origin.ts"; import { askGrant } from "./grants.ts";
import { stopOrderOf, type StopOrder } from "./run_control.ts";
import { ALIVE_BEAT_MS, claimFolder, folderBusyLine, readAliveBeat, RUN_OWNER_ENV, runOwnerAlive } from "./run_pid.ts";
import { editsWhileStopped, withStoppedEdits, type StoppedEdits } from "../e10ext/preexisting_dirty.ts";
import { diffAgainstBase, safeGit } from "./safe_git.ts";
import { currentBranch, resumeOrigBranch } from "../e10ext/stop_restore.ts";
import { budgetHold, notOpenedNote, plainLine, publishableNote, type Outcome } from "../engine10/output.ts";
import { LAST_CHECK_FILE, readAdvice, readMergeState, readReceiptJson, quoteSafe, readRunResult, resultBlock, runResultOf, writeRunResult, type LastCheck, type RunResult } from "../engine10/hold_labels.ts";
import { applyArbitrations, wallFilesBack } from "./conflict_resume.ts";
import { deepPid } from "./base_guard.ts";
import { sourceId } from "../../../packages/control-plane/src/shipper/ship.ts";
import { redactSecrets } from "./redact.ts";
import { checkpointProblem, onlyWallPublish, resumeCheckpointTail, runStateProblem, verifyLogSeals } from "./seal_drift.ts";
import type { IntentRevision } from "./steer.ts";
import { REPO_ROOT } from "./paths.ts";
import { actorOf, policyWords, type Actor } from "./run_identity.ts"; import { runIsolation } from "../providers/claude_flags.ts";
import { getVersion } from "../version.ts";
import { label, partsOf } from "./label_gate.ts";
import { canonicalSessionPin, EXPLICIT_MODEL_ENV, PROVIDER_DEFAULT_MODEL, resolveClaudeModel, ROLE_FLAG_ENV, VALID_TIERS } from "./claude_model.ts";
import { agentModelVar, VALID_PROVIDERS } from "../runner/types.ts";
import { CHECKER_ROLES, type ModelPolicy } from "../runner/router/policy.ts";
import { currentLabel, LABEL_DEFINITION_VERSION, PR_STAGE_EVENTS, type EventEnvelope, type PushRefusal, type Verdict } from "../engine10/types.ts"; import { adapterIdentity, adapterNameOf, modelEndpoint } from "../runner/providers.ts";

/** Receipt field (A04): the operator intent revisions this run consumed. Omitted when none so other receipts stay byte-stable. */
export function intentRevisionsBlock(revs: readonly IntentRevision[] | undefined): { intent_revisions?: { rev: number; source: string | null; actor: string | null; sha: string }[] } {
  const r = (revs ?? []).filter((r) => r.unapplied !== true).map(({ rev, source, actor, sha }) => ({ rev, source, actor, sha }));
  return r.length ? { intent_revisions: r } : {};
}

/** Receipt field (TEN-GATES-15): the harness-shipped seeded-defect corpus (benchmarks/seeded-defects, or LOKI_SEEDED_DEFECTS_DIR set by the
 *  operator) and its recorded catch rate. Harness metadata only: it states which corpus backs the ablation gate's calibration, never that a
 *  gate ran in this run. It reads NOTHING under the agent's repoDir, so no file the agent under test can write decides its presence or value.
 *  Present whenever the manifest is readable. corpus_version is the sha256 of the manifest bytes. catch_rate is the worst run's
 *  NOT_SEALED / defects, and only when results/wrong-pass.json measured THIS manifest under the p4 results contract (exactly one top and one
 *  floor run, each with an outcome for every manifest id and no other id, each SEALED or NOT_SEALED); anything else is null. The block sits
 *  in the signed receipt body, so editing any value breaks receipt_sha256 and `loki verify` reports TAMPERED. */
export interface SeededCorpus { corpus_version: string; corpus_defects: number; catch_rate: number | null }
export function seededCorpusBlock(env: NodeJS.ProcessEnv = process.env): { seeded_corpus?: SeededCorpus } {
  const dir = env["LOKI_SEEDED_DEFECTS_DIR"] || join(REPO_ROOT, "benchmarks", "seeded-defects");
  try {
    const bytes = readFileSync(join(dir, "manifest.json")), version = createHash("sha256").update(bytes).digest("hex");
    const ids = ((JSON.parse(bytes.toString("utf8")) as { defects?: { id?: unknown }[] }).defects ?? []).map((d) => d.id);
    let rate: number | null = null;
    try {
      const res = JSON.parse(readFileSync(join(dir, "results", "wrong-pass.json"), "utf8")) as { manifest_sha256?: unknown; runs?: { setup?: unknown; outcomes?: Record<string, unknown> }[] };
      const runs = res.manifest_sha256 === version && Array.isArray(res.runs) ? res.runs : [];
      const complete = (o: Record<string, unknown> | undefined): boolean => !!o && Object.keys(o).length === ids.length && ids.every((id) => typeof id === "string" && (o[id] === "SEALED" || o[id] === "NOT_SEALED"));
      const top = runs.filter((r) => r.setup === "top"), floor = runs.filter((r) => r.setup === "floor");
      if (ids.length > 0 && new Set(ids).size === ids.length && top.length === 1 && floor.length === 1 && [top[0], floor[0]].every((r) => complete(r!.outcomes))) {
        const rates = [top[0]!, floor[0]!].map((r) => ids.filter((id) => r.outcomes![id as string] === "NOT_SEALED").length / ids.length);
        rate = Math.round(Math.min(...rates) * 10000) / 10000;
      }
    } catch { /* no usable results: catch_rate stays null */ }
    return { seeded_corpus: { corpus_version: version, corpus_defects: ids.length, catch_rate: rate } };
  } catch { return {}; }
}
const SEAL_ACCURACY_MAX_AGE_MS = 7 * 86_400_000, SPEC_PREFIXES = ["spec", "test", "check"];
const LANG_BY_EXT: Record<string, string> = { ".py": "python", ".js": "javascript", ".ts": "typescript", ".go": "go", ".rs": "rust", ".java": "java", ".rb": "ruby", ".sh": "shell" };
/** GAME10-03: the one Seal accuracy line, read from benchmarks/seeded-defects/results/wrong-pass.json (never typed). The stratum is the changed
 *  code's language (first changed file that is not a spec, test or check file, as measure.py picks it), the first passing check's runner, and the
 *  tier of the run measured with this receipt's model. There is no line (null) for a loki version mismatch, a corpus other than the current
 *  manifest, a missing stratum or a run measured over 7 days ago (its measured_at; missing or unparseable means not measured). The line sits in the signed body, so editing it breaks receipt_sha256. */
export function sealAccuracyLine(changed: readonly string[], checks: readonly { cmd: string; result: string }[], model: string, env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): string | null {
  try {
    const dir = env["LOKI_SEEDED_DEFECTS_DIR"] || join(REPO_ROOT, "benchmarks", "seeded-defects"), file = join(dir, "results", "wrong-pass.json");
    const corpus = createHash("sha256").update(readFileSync(join(dir, "manifest.json"))).digest("hex");
    const res = JSON.parse(readFileSync(file, "utf8")) as { manifest_sha256?: unknown; runs?: Record<string, unknown>[] };
    if (res.manifest_sha256 !== corpus || !Array.isArray(res.runs)) return null;
    const first = changed.map((f) => basename(f)).find((b) => !SPEC_PREFIXES.some((p) => b.startsWith(p)));
    const lang = first === undefined ? "unknown" : LANG_BY_EXT[first.slice(first.lastIndexOf(".")).toLowerCase()] ?? "unknown";
    const runner = checks.find((c) => c.result === "pass")?.cmd.trim().split(/\s+/)[0];
    const run = res.runs.find((r) => typeof r["model"] === "string" && resolveClaudeModel(r["model"]) === resolveClaudeModel(model));
    if (!runner || !run || run["loki_version"] !== getVersion() || run["corpus_sha256"] !== corpus || !Array.isArray(run["strata"])) return null;
    const at = typeof run["measured_at"] === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(run["measured_at"]) ? Date.parse(run["measured_at"]) : NaN, age = nowMs - at; // the writer's own timestamp; file mtime resets on checkout
    if (!(age >= 0 && age <= SEAL_ACCURACY_MAX_AGE_MS)) return null;
    const row = (run["strata"] as Record<string, unknown>[]).find((r) => r["language"] === lang && r["runner"] === runner);
    const n = row?.["n"], wp = row?.["wrong_pass"], up = row?.["wilson_upper_95"];
    if (typeof n !== "number" || typeof wp !== "number" || typeof up !== "number" || !Number.isInteger(n) || !Number.isInteger(wp) || n < 1 || wp < 0 || wp > n || !(up >= 0 && up <= 1)) return null;
    return `Seal accuracy for ${lang}/${runner} at this tier: ${wp} wrong pass${wp === 1 ? "" : "es"} in ${n} seeded defects, 95% upper bound ${(up * 100).toFixed(1)}%, measured on ${getVersion()}`;
  } catch { return null; }
}
/** GAME10-03c: the signed accuracy line as a receipt carries it, for the PR body and `loki verify`. A missing or malformed field, or the "not measured" line older receipts signed, gives null and no line is shown; nothing is recomputed. */
export const receiptSealAccuracy = (r: unknown): string | null => { const v = (r as { seal_accuracy?: unknown } | null)?.seal_accuracy; return typeof v === "string" && /^Seal accuracy for [^\x00-\x1f\x7f]{0,300}$/.test(v) ? v : null; };
export function sealAccuracyBlock(changed: readonly string[], checks: readonly { cmd: string; result: string }[], model: string, env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): { seal_accuracy?: string } {
  const line = sealAccuracyLine(changed, checks, model, env, nowMs);
  return line === null ? {} : { seal_accuracy: line };
}

/** GAUGE: the receipt fields for the measured numbers. {} when there are none. A remembered number no line asks for (n 0) has no entry, only its sentence when it got worse. Names, commands and reasons come from the session's script, so every string is masked. */
export function gaugesBlock(gauges: readonly Gauge[], asks: readonly string[], worse: readonly string[], mask: (s: string) => string): Pick<Receipt, "gauges" | "gauges_worse"> {
  const side = (s: GaugeSide | null) => (s && Number.isFinite(s.mid) && Number.isFinite(s.spread) ? { mid: s.mid, spread: s.spread, runs: s.values.length } : null);
  const clean = (s: string): string => mask(s).replace(/[\x00-\x1f\x7f]+/g, " ");
  const entry = (g: Gauge) => ({ n: g.n, line: clean(asks[g.n - 1] ?? ""), name: clean(g.name), command: clean(g.command), unit: clean(g.unit), asked: clean(g.asked.words), before: side(g.before), after: side(g.after), verdict: g.verdict, said: clean(gaugeLine(g)) });
  const asked = gauges.filter((g) => g.n >= 1);
  return { ...(asked.length ? { gauges: asked.map(entry) } : {}), ...(worse.length ? { gauges_worse: worse.map(clean) } : {}) };
}
/** The one reader of those fields for every display: stored sentences only, nothing recomputed. */
export function receiptNumbers(r: unknown): { said: string[]; worse: string[] } {
  const v = r as { gauges?: unknown; gauges_worse?: unknown } | null | undefined;
  const lines = (list: unknown[]): string[] => list.filter((s): s is string => typeof s === "string" && /^[^\x00-\x1f\x7f]+$/.test(s));
  return { said: lines(Array.isArray(v?.gauges) ? v.gauges.map((g) => (g as { said?: unknown } | null)?.said) : []), worse: lines(Array.isArray(v?.gauges_worse) ? v.gauges_worse : []) };
}

const REVERTED = "unrelated edit reverted:";
export type StageOutputs = Partial<Record<string, Record<string, unknown>>>;

export function outputsFromEvents(events: readonly EventEnvelope[]): StageOutputs {
  const out: StageOutputs = {};
  for (const e of events) if (e.type === "stage.completed" && typeof e.stage === "string") out[e.stage] = e.data;
  return out;
}
function readText(path: string): string | null {
  try { return existsSync(path) ? readFileSync(path, "utf8") : null; } catch { return null; }
}
/** Rebuilds stage outputs for a finished run. Never throws; an absent source stays absent so the producer prints "not recorded". */
/** The base a run measures from when it is not the one intake recorded: the target as it was when the run went on after a stop (base_guard.ts resumeBaseSync,
 *  on run.resumed, which only the supervisor writes), or the draft's own base when implement undid a merge with the target (implement.base_merge); else null. */
export function runBaseOverride(events: readonly EventEnvelope[]): string | null {
  const sha40 = (x: unknown): string | null => (typeof x === "string" && /^[0-9a-f]{40}$/.test(x) ? x : null);
  const at = events.findLast((e) => (e.type === "run.resumed" && sha40(e.data["base_sha"])) || (e.type === "stage.completed" && e.stage === "implement" && (e.data["base_merge"] as { state?: unknown } | undefined)?.state === "aborted"));
  return at ? sha40(at.type === "run.resumed" ? at.data["base_sha"] : (at.data["base_merge"] as { base_sha?: unknown }).base_sha) : null;
}
export function loadRunOutputs(runDir: string, events: readonly EventEnvelope[]): StageOutputs {
  const out = outputsFromEvents(events);
  // the commit stage reverts unrelated edits (scope_notes "unrelated edit reverted: PATH"); they are not part of the change
  const reverted = new Set(((out["commit"]?.["scope_notes"] as unknown[] | undefined) ?? []).map(String).filter((n) => n.startsWith(REVERTED)).map((n) => n.slice(REVERTED.length).trim()));
  const verify = out["verify"];
  if (verify && Array.isArray(verify["changed_files"]) && reverted.size > 0) out["verify"] = { ...verify, changed_files: (verify["changed_files"] as unknown[]).filter((f) => !reverted.has(String(f))) };
  const intake = { ...(out["intake"] ?? {}) };
  const ab = runBaseOverride(events); if (ab) intake["base_sha"] = ab; // BASE-SYNC (#762): a merge undone after the session measures from the draft's own base again, as the worker did
  if (typeof intake["task"] !== "string" || !(intake["task"] as string).trim()) {
    const raw = readText(join(runDir, "issue.json"));
    if (raw) {
      try {
        const j = JSON.parse(raw) as { title?: unknown; body?: unknown };
        const title = typeof j.title === "string" ? j.title : "", body = typeof j.body === "string" ? j.body : "";
        const task = [title, body].filter(Boolean).join("\n\n");
        if (task) { intake["task"] = task; if (title && typeof intake["title"] !== "string") intake["title"] = title; }
      } catch { /* unreadable issue.json: leave the field absent */ }
    }
  }
  if (Object.keys(intake).length > 0) out["intake"] = intake;
  const plan = { ...(out["plan"] ?? {}) };
  if (typeof plan["plan"] !== "string" || !(plan["plan"] as string).trim()) {
    const txt = readText(join(runDir, "plan-output.txt"));
    if (txt && txt.trim()) plan["plan"] = txt.trim();
  }
  if (Object.keys(plan).length > 0) out["plan"] = plan;
  return out;
}

/** Work-item state (docs/v10/ENGINE.md "Work-item state"); lives here, not in engine10/events.ts, to keep the core line budget. */
export type WorkItemState =
  | "received" | "prepared" | "planned" | "executing" | "validating" | "ready_to_ship" | "completed"
  | "waiting_for_input" | "budget_stopped" | "failed" | "cancelled" | "stalled"
  | "delivering" | "observing";
export const STALE_S = 30 * 60;

/** The one work-item vocabulary (docs/v10/ENGINE.md "Work-item state"). Pure over the event log. Terminal states come only from run.completed;
 *  `nowMs` (optional) enables "stalled" for an unfinished run with no events for STALE_S. */
export function workItemState(events: readonly EventEnvelope[], nowMs?: number): WorkItemState {
  // delivering = pr.opened (supervisor); observing = the detached post-PR deep verify has started (deep.started, supervisor).
  if (!events.some((e) => e.type === "run.completed") && !(nowMs !== undefined && events.length > 0 && nowMs - Date.parse(events[events.length - 1]!.ts) > STALE_S * 1000) && events.some((e) => e.type === "pr.opened"))
    return events.some((e) => e.type === "deep.started") ? "observing" : "delivering";
  return stageState(events, nowMs);
}

/** Blockers live in their own field, never in the state string. The only blocker the engine writes is an implement spec conflict (stage.completed spec_conflict_reason on a SPEC_CONFLICT run). */
export function workItemBlockers(events: readonly EventEnvelope[]): string[] {
  if (events.findLast((e) => e.type === "run.completed")?.data["verdict"] !== "SPEC_CONFLICT") return [];
  const why = conflictReasonOf(events);
  return [`spec_conflict: ${typeof why === "string" && why ? clipWords(why.replace(/[\x00-\x1f\x7f]+/g, " "), 500) : "unspecified"}`];
}

/** One work item spans runs: keyed by the issue ref on run.started; null for a text task. */
export function workItemId(events: readonly EventEnvelope[]): string | null {
  const d = events.find((e) => e.type === "run.started")?.data ?? {};
  const k = d["issue_ref"];
  return typeof k === "string" && k ? k : null;
}

function stageState(events: readonly EventEnvelope[], nowMs?: number): WorkItemState {
  const done = events.findLast((e) => e.type === "run.completed");
  if (done) {
    const v = currentLabel(String(done.data.verdict ?? ""));
    if (done.data.cancelled === true) return "cancelled";
    if (v === "SPEC_CONFLICT") return "waiting_for_input";
    if (v === "FAILED" || v === "NOT_PROVEN") return events.some((e) => e.type === "cap.hit") ? "budget_stopped" : v === "FAILED" ? "failed" : "completed";
    return "completed";
  }
  if (nowMs !== undefined && events.length > 0 && nowMs - Date.parse(events[events.length - 1]!.ts) > STALE_S * 1000) return "stalled";
  const seen = new Set<string>(), finished = new Set<string>();
  for (const e of events) {
    if (e.stage === null) continue;
    seen.add(e.stage);
    if (e.type === "stage.completed") finished.add(e.stage);
  }
  if (events.some((e) => e.type === "receipt.sealed")) return "ready_to_ship";
  if (finished.has("implement") || ["verify", "fix", "commit", "seal", "pr", "deep"].some((s) => seen.has(s))) return "validating";
  if (seen.has("implement")) return "executing";
  if (finished.has("plan") || seen.has("wall")) return "planned";
  if (finished.has("intake")) return "prepared";
  return "received";
}

// RECOVERY: find an interrupted engine10 run, name the phase it died in, and resume the publish phase without
// duplicating a side effect (design: docs/v10/ENGINE.md "Recovery of an interrupted run").
/** A run.completed written by a SIGINT/SIGTERM/loki-cancel stop: it seals the log but is not a finish. */
export const isCancelDone = (e: EventEnvelope): boolean => e.type === "run.completed" && e.data["cancelled"] === true;
/** A run.completed a resume checkpoint seal may follow: a cancel stop, or a BLOCKED (SPEC_CONFLICT) completion. Used by verify only (resumeCheckpointOk, which also demands an answered resume for SPEC_CONFLICT); resumePoint does not use it. */
export const isResumableDone = (e: EventEnvelope): boolean => isCancelDone(e) || (e.type === "run.completed" && e.data["verdict"] === "SPEC_CONFLICT");
export type Phase = "implement" | "verify" | "publish" | "done";

/** RECOVERY: which phase an event log stopped in. "done" means nothing is left to resume. */
export function phaseOf(events: readonly EventEnvelope[]): Phase {
  if (events.some((e) => e.type === "pr.opened")) return "done";
  const s = stageState(events);
  if (s === "ready_to_ship") return "publish";
  if (s === "validating") return "verify";
  return s === "received" || s === "prepared" || s === "planned" || s === "executing" ? "implement" : "done";
}

export interface Interrupted { runId: string; phase: Phase; events: EventEnvelope[]; task: string | null; cancelled?: boolean }

/** SB-12: the harness-owned marker `Discard old run` writes; a marked run is never offered or resumed again. Nothing is deleted. */
const DISCARD_MARK = "discarded";
/** Also true of a run handed to a runner (commands/runner.ts giveRun): it goes on there, so nothing in this folder goes on with it. */
export const isDiscarded = (runsDir: string, runId: string): boolean => existsSync(join(runsDir, runId, DISCARD_MARK)) || existsSync(join(runsDir, runId, "given.json"));

function taskOf(events: readonly EventEnvelope[]): string | null {
  const t = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["task"];
  return typeof t === "string" && t.trim() ? t.trim() : null;
}

/** Latest run (by events.jsonl mtime) that stopped before completing and has no live owner; null when none. */
export function findInterrupted(repoDir: string, runId?: string, includeCancelled = false, why?: { reason?: string }): Interrupted | null {
  const no = (reason: string): null => { if (why) why.reason = reason; return null; };
  const root = join(repoDir, ".loki", "runs");
  let ids: string[] = [];
  try { ids = runId ? [runId] : readdirSync(root); } catch { return null; }
  const rows = ids.filter((id) => /^e10-[A-Za-z0-9-]+$/.test(id) && existsSync(join(repoDir, eventsRelPath(id))))
    .map((id) => ({ id, m: statSync(join(repoDir, eventsRelPath(id))).mtimeMs })).sort((a, b) => b.m - a.m || (a.id < b.id ? 1 : -1)); // a tie in time goes to the later run id, not to the folder's listing order
  const top = rows[0];
  if (!top) return null;
  if (!runOwnerAlive(join(root, top.id)) && repairTornTail(join(repoDir, eventsRelPath(top.id)))) process.stderr.write(`loki: cut a half-written last line from run ${top.id}'s log\n`); // never a log whose owner is alive: it may be mid-line
  const events = readEvents(join(repoDir, eventsRelPath(top.id)));
  const doneAt = events.findLastIndex((e) => e.type === "run.completed"), tail = events.slice(doneAt + 1 + (events[doneAt + 1]?.type === "log.sealed" ? 1 : 0));
  const cancelDone = doneAt >= 0 && isCancelDone(events[doneAt]!), cancelled = cancelDone && tail.length === 0; // SB-04d: a cancelled run is resumable; events after its cancel seal mean it was resumed and stopped again (an interrupted run) or were appended by hand (refused below)
  if (cancelled && !includeCancelled) return null;
  const phase = phaseOf(effectiveEvents(events).filter((e) => !isCancelDone(e))); // a run killed while it worked on with an answer is not done: the end that asked is behind it
  if (phase === "done" || isDiscarded(root, top.id) || runOwnerAlive(join(root, top.id)) || events.length === 0) return null;
  const foreign = events.find((e) => e.run !== top.id); // a log holding another run's events (a copied or symlinked log) is not this run's
  if (foreign) return no(`run ${top.id} holds an event from run ${String(foreign.run)}; its log is not its own`);
  try {
    const raw = readFileSync(join(repoDir, eventsRelPath(top.id)), "utf8"), torn = raw.split("\n").filter((l) => l.trim() !== "").length !== events.length;
    if (torn && phase === "publish") return no(`run ${top.id} has a torn or unparsable event log`); // a publish resume never reaches resumePoint's torn-line check, so a torn or garbage-appended log is refused here
    const bad = torn ? null : verifyLogSeals(raw, events, { sealLast: true });
    if (bad) return no(`run ${top.id} is not resumable: ${bad}`); // a log whose seal does not verify is not resumable; a torn pre-publish log is still reported, and resumePoint refuses it
  } catch { return null; }
  return { runId: top.id, phase, events, task: taskOf(events), ...(cancelled ? { cancelled: true } : {}) };
}

// P12-07: per-stage checkpoints and the resume point. The append-only event log is the durable checkpoint store; a checkpoint is the
// last stage.completed per stage with a sha of its inputs (earlier stages' outputs) and of its own outputs. Resume fails closed.
export const STAGE_ORDER = ["intake", "plan", "wall", "implement", "verify", "commit", "seal", "pr"] as const;
export interface Checkpoint { stage: string; seq: number; inputs_sha: string; outputs_sha: string }
const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v) ?? "null").digest("hex");
const settled = (events: readonly EventEnvelope[], s: string): boolean => events.some((e) => e.stage === s && (e.type === "stage.completed" || e.type === "stage.skipped"));

/** One checkpoint per completed stage, in flow order; inputs_sha covers every earlier stage's recorded outputs. */
export function stageCheckpoints(events: readonly EventEnvelope[]): Checkpoint[] {
  const last = new Map<string, EventEnvelope>();
  for (const e of events) if (e.type === "stage.completed" && typeof e.stage === "string") last.set(e.stage, e);
  const out: Checkpoint[] = [], prior: unknown[] = [];
  for (const s of STAGE_ORDER) {
    const e = last.get(s);
    if (!e) continue;
    out.push({ stage: s, seq: e.seq, inputs_sha: sha(prior), outputs_sha: sha(e.data) });
    prior.push([s, e.data]);
  }
  return out;
}

/** First flow stage with no stage.completed (or stage.skipped, unless completedOnly); null when every stage settled. Pure and lenient (handoff text only). */
export function firstIncompleteStage(events: readonly EventEnvelope[], completedOnly = false): string | null {
  return STAGE_ORDER.find((s) => !(completedOnly ? events.some((e) => e.stage === s && e.type === "stage.completed") : settled(events, s))) ?? null;
}

export type ResumePoint = { ok: true; stage: string; skip: string[]; checkpoints: Checkpoint[]; intentRevisions: IntentRevision[]; timeline: { stage: "wall"; startMs: number; endMs: number }[] } | { ok: false; reason: string };

/** The stage a resumed run re-enters at. Fail closed: a torn or unreadable log, a seq gap, a finished run, a mixed run id or a stage
 *  recorded as done while an earlier one never settled all refuse. rawLog (the file text) lets a corrupt line be detected. */
export function resumePoint(allEvents: readonly EventEnvelope[], rawLog?: string, answering = false): ResumePoint {
  const events = allEvents; // integrity checks read the whole log; the stage checks below read `ev`, which hides a blocked attempt when its answer is pending
  if (rawLog !== undefined) {
    const lines = rawLog.split("\n").filter((l) => l.trim() !== "");
    if (lines.length !== events.length) return { ok: false, reason: `event log is torn or corrupt (${lines.length - events.length} unreadable line(s))` };
    if (rawLog.length > 0 && !rawLog.endsWith("\n")) return { ok: false, reason: "event log ends in a torn line" };
  }
  if (events.length === 0) return { ok: false, reason: "event log is empty or unreadable" };
  if (events.some((e, i) => e.seq !== i)) return { ok: false, reason: "event log has a sequence gap" };
  if (new Set(events.map((e) => e.run)).size !== 1) return { ok: false, reason: "event log mixes run ids" };
  if (answering && !blockedCompletion(events, answerMark(events, true))) return { ok: false, reason: "run is not BLOCKED on a spec conflict; nothing to answer" };
  const ev = effectiveEvents(events, answering);
  if (!events.some((e) => e.type === "run.started")) return { ok: false, reason: "no run.started event" };
  if (events.some((e) => e.type === "tamper.detected")) return { ok: false, reason: "event log was flagged as tampered" };
  if (rawLog !== undefined && events.some((e) => e.type === "run.completed") && !events.some((e) => e.type === "log.sealed"))
    return { ok: false, reason: "the stopped run has no signed checkpoint (log.sealed). Its work stays on its branch. Start a new run" };
  if (rawLog !== undefined) { const bad = verifyLogSeals(rawLog, events, { sealLast: true }); if (bad) return { ok: false, reason: `event log failed its seal check (${bad})` }; } // FC-RESUME-TRUSTS-UNSEALED-LOG: a resumed supervisor re-hashes the file, so an edit made while stopped would otherwise be signed
  if (ev.some((e) => e.type === "run.completed" && !isCancelDone(e))) return { ok: false, reason: "run already completed; nothing to resume" };
  const intake = ev.findLast((e) => e.type === "stage.completed" && e.stage === "intake");
  if (intake && typeof intake.data["base_sha"] !== "string") return { ok: false, reason: "intake checkpoint has no base_sha" };
  const next = firstIncompleteStage(ev);
  if (next === null) return { ok: false, reason: "every stage settled; nothing to resume" };
  const idx = STAGE_ORDER.indexOf(next as (typeof STAGE_ORDER)[number]);
  const par = next === "plan" || next === "wall"; // plan and wall run in parallel (machine.ts FLOW): either may finish first
  const later = STAGE_ORDER.slice(idx + 1).find((s) => !(par && (s === "plan" || s === "wall")) && ev.some((e) => e.stage === s && e.type === "stage.completed"));
  if (later) return { ok: false, reason: `stage ${later} completed but ${next} never did` };
  // P12-07d/h: durable late-steer state, seeded into ctx on re-entry (seedResumeCtx). Both inputs are worker-forgeable via ingest, so each rule fails closed.
  const byRev = new Map<number, IntentRevision>(); // union of every intent.revised; on a duplicate rev keep the LATEST at (unapplied wins), so a pre-claimed at:0 cannot displace the honest entry
  for (const e of events) if (e.type === "intent.revised" && Array.isArray(e.data["revisions"])) for (const r of e.data["revisions"] as IntentRevision[]) if (typeof r === "object" && r !== null && Number.isInteger(r.rev) && Number.isFinite(r.at)) { const o = byRev.get(r.rev); if (!o || (r.unapplied === true && o.unapplied !== true) || (o.unapplied !== true && r.at > o.at)) byRev.set(r.rev, r); }
  const intentRevisions = [...byRev.values()].sort((x, y) => x.rev - y.rev);
  const starts = ev.filter((e) => e.type === "stage.started" && e.stage === "wall").map((e) => { const m = e.data["start_ms"], seen = Date.parse(e.ts); return typeof m === "number" && Number.isFinite(m) && m >= 0 ? Math.min(m, Number.isFinite(seen) ? seen : 0) : 0; }); // a claimed start is capped at the supervisor's own append time; unknown = 0: every revision stale
  const first = starts.length ? Math.min(...starts) : null, timeline = first === null ? [] : [{ stage: "wall" as const, startMs: first, endMs: first }]; // EARLIEST start only: a later forged start cannot move the freeze point forward
  return { ok: true, stage: next, skip: STAGE_ORDER.slice(0, idx), checkpoints: stageCheckpoints(ev), intentRevisions, timeline };
}

/** P12-07h: seeds a re-entered run's ctx with the durable steer state; the machine does `ctx.timeline ??= []`, so a seeded array is used as is. */
export function seedResumeCtx(ctx: { intentRevisions?: IntentRevision[]; timeline?: { stage: "wall"; startMs: number; endMs: number }[] }, rp: Extract<ResumePoint, { ok: true }>): void {
  ctx.intentRevisions = [...rp.intentRevisions]; ctx.timeline = [...rp.timeline];
}

/** P12-07i: the worker-side re-entry. Computes the resume point from the durable log (fail closed), seeds ctx via seedResumeCtx, and returns the
 *  flow without settled stages plus their recorded outputs, so a restored stage never reruns and later stages still see its data. */
export function resumeMachineOpts<F extends string>(ctx: Parameters<typeof seedResumeCtx>[0], events: readonly EventEnvelope[], raw: string | undefined, flow: readonly (F | readonly F[])[]): { ok: true; flow: (F | readonly F[])[]; restored: StageOutputs } | { ok: false; reason: string } {
  const rp = resumePoint(events, raw);
  if (!rp.ok) return rp;
  seedResumeCtx(ctx, rp);
  const all = events; events = effectiveEvents(all); // a pending answer hides the blocked attempt, so its conflicting stage and everything after it re-run
  const done = new Set<string>(STAGE_ORDER.filter((s) => (s === "intake" || s === "plan" || s === "wall" || s === "implement") && settled(events, s))), restored: StageOutputs = {};
  for (const s of done) { const e = events.findLast((x) => x.type === "stage.completed" && x.stage === s); if (e) restored[s] = e.data; }
  if (restored["wall"]) { const wi = events.findLastIndex((x) => x.type === "stage.completed" && x.stage === "wall"); const w = restored["wall"] as Record<string, unknown>; restored["wall"] = { ...w, ...(Array.isArray(w["files"]) ? { files: (w["files"] as object[]).map((x) => ({ ...x })) } : {}) }; restored["wall"] = wallFilesBack(String((ctx as { runDir?: unknown }).runDir ?? ""), restored["wall"]); applyArbitrations(restored["wall"], events.slice(wi + 1)); } // a Wall check arbitrated after its stage settled keeps its replacement hash and disclosure
  if (restored["intake"] && typeof restored["intake"]["task"] === "string") restored["intake"] = { ...restored["intake"], task: answeredTask(restored["intake"]["task"], all) }; // the answer joins the locked task text every later stage reads
  if (restored["intake"] && done.has("plan")) { const pe = events.findLast((x) => (x.type === "stage.completed" || x.type === "stage.skipped") && x.stage === "plan"); restored["intake"] = { ...restored["intake"] }; joinUnderstood(restored["intake"], pe?.data); } // RELEASE A: a settled plan stage's understand decisions and assumptions rejoin intake's, as machine.ts joined them on the first run
  { const moved = runBaseOverride(all); if (restored["intake"] && moved) restored["intake"] = { ...restored["intake"], base_sha: moved }; } // the target was merged in before the run went on
  if (restored["intake"]) {
    const moved = all.findLast((e) => e.type === "run.resumed" && e.data["moved"])?.data["moved"] as Record<string, unknown> | undefined;
    restored["intake"] = { ...withStoppedEdits(restored["intake"], all), ...(moved ?? {}) }; // #353, #955
  }
  { const pd = pendingDecide(all); if (restored["intake"] && pd) restored["intake"] = { ...restored["intake"], decide: pd }; } // #746 Let Loki decide: implement records what it chose (never_stop decided) and measures what it changed
  const kept = flow.map((st) => typeof st === "string" ? (done.has(st) ? [] : st) : st.filter((n) => !done.has(n))).filter((st) => st.length > 0);
  return { ok: true, flow: kept as (F | readonly F[])[], restored };
}

/** #955: what intake recorded about the machine the run began on, made again on the runner that took it over (util/runner_work.ts takeOver leaves the
 *  `source` file): the dependencies a fresh clone does not have, where git's own ignore rules are and what they hide, and where the repository map is. Done
 *  once, before any session of the run works there, so a rule changed after that is still found. */
async function movedHere(repoDir: string, runId: string, events: readonly EventEnvelope[]): Promise<{ moved?: Record<string, unknown> }> {
  const runDir = join(repoDir, ".loki", "runs", runId);
  if (!existsSync(join(runDir, "source")) || events.some((e) => e.type === "run.resumed" && e.data["moved"])) return {};
  const { ignoreSnapshot } = await import("./check_result.ts"), { intakeDeps } = await import("../project_model/install.ts");
  const intake = events.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data, runners = (intake?.["testmap"] as { runners?: unknown } | undefined)?.runners;
  const deps = await intakeDeps({ repoDir, runId, emit: () => {} }, new AbortController().signal, (Array.isArray(runners) ? runners : []) as never).catch((e: unknown) => ({ deps_not_proven: [`dependencies not installed on the runner that took the run over: ${e instanceof Error ? e.message : String(e)}`] }));
  const map = join(runDir, "repomap.json");
  return { moved: { ...deps, ...(existsSync(map) ? { repomap_ref: map } : {}), ignore_snapshot: ignoreSnapshot(repoDir) } };
}
/** #956: who answered a blocked run and from where, when the answer came through a runner (its queue item names the person). */
export const ANSWERED_BY_ENV = "LOKI_ANSWERED_BY";
function answeredBy(env: NodeJS.ProcessEnv): { answered_by?: string; answered_from?: string } {
  let who: StopOrder | null = null;
  try { who = stopOrderOf(JSON.parse(env[ANSWERED_BY_ENV] ?? "null")); } catch { /* not set by a runner */ }
  return who ? { answered_by: who.by, answered_from: who.from } : {};
}
/** #353: what someone changed here since a killed run last gave a sign of life (its beat, or its last event when it left none). Nothing to look for when
 *  the run was stopped in order: the folder then went back to the person's branch (`onRunBranch` false), and a resume refuses a changed one. */
function outsideEdits(repoDir: string, runId: string, events: readonly EventEnvelope[], onRunBranch: boolean): StoppedEdits | null {
  if (!onRunBranch) return null;
  const beat = readAliveBeat(join(repoDir, ".loki", "runs", runId)) ?? 0;
  const lastEvent = Date.parse(events.at(-1)?.ts ?? "");
  return editsWhileStopped(repoDir, Math.max(beat, Number.isFinite(lastEvent) ? lastEvent : 0), ALIVE_BEAT_MS + 1000);
}

/** `loki answer`: the newest-first lookup for a run the engine ended BLOCKED (run.completed SPEC_CONFLICT) that no process still owns. */
function findBlocked(repoDir: string, runId?: string): Interrupted | null {
  if (!runId) return null;
  const p = join(repoDir, eventsRelPath(runId));
  if (!existsSync(p) || runOwnerAlive(join(repoDir, ".loki", "runs", runId))) return null;
  const events = readEvents(p);
  return events.length ? { runId, phase: "implement", events, task: taskOf(events) } : null;
}

// The launcher's effective settings belong to the signed start, just like the worker's model argument.
// Store the selector and a digest, never endpoint URLs, flags or environment values from the person's shell.
const CLAUDE_SELECTORS = ["LOKI_MODEL_OVERRIDE", "LOKI_SESSION_MODEL", "LOKI_CLAUDE_MODEL_DEVELOPMENT", "LOKI_MODEL_DEVELOPMENT"];
const MODEL_CONTROLS = [...new Set([...EXPLICIT_MODEL_ENV, ...ROLE_FLAG_ENV.values(), "LOKI_MAX_TIER", "LOKI_ALLOW_HAIKU", "LOKI_TIER_ROUTING",
  "LOKI_LEGACY_TIER_SWITCHING", "LOKI_FAILOVER", "LOKI_FAILOVER_PROVIDERS", "LOKI_OPENCODE_FLAGS", "LOKI_E10_ROLE_MODEL",
  "LOKI_E10_ISSUE_ACCEPTANCE_MODEL", "LOKI_E10_WALL_TIER", "LOKI_E10_ATTEMPT_MODELS", "LOKI_MODEL_CATALOG",
  "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"])];
export function resumeModelInputs(provider: string, env: NodeJS.ProcessEnv = process.env) {
  const own = agentModelVar(provider);
  const key = own ?? CLAUDE_SELECTORS.find((k) => env[k]?.trim()) ?? null;
  const pin = key === "LOKI_SESSION_MODEL" ? canonicalSessionPin(env[key]) ?? null : null;
  const values = [...MODEL_CONTROLS, ...(own ? [own] : [])].sort().flatMap((k) => env[k]?.trim() ? [[k, k === key && pin ? pin : env[k]]] : []);
  const sha256 = createHash("sha256").update(JSON.stringify([provider, adapterNameOf(provider, env), modelEndpoint(provider, env), values])).digest("hex");
  return { key, pin, sha256 };
}

/** The settings that decide which checks a run makes, by their real names, each with the values that mean something. A value outside its shape is not
 *  recorded and never restored: the log never puts anything else into a worker's environment. */
const CHECK_CONTROLS: readonly [name: string, shape: RegExp][] = [["LOKI_E10_WALL", /^(1|on|true|0|off|false|blind2?)$/i], ["LOKI_E10_WALL_ON_LEAN", /^(1|on|true|yes|0|off|false|no)$/i],
  ["LOKI_E10_CASCADE_V0", /^(1|on|true|yes|0|off|false|no)$/i], ["LOKI_WALL_HOLDOUT_RATIO", /^(\d+\.?\d*|\.\d+)$/], ["LOKI_E10_REPRO", /^[01]$/], ["LOKI_E10_SELF_REVIEW", /^(1|on|always|0|off|false|no)$/i],
  ["LOKI_REVIEW_PROVIDER", /^(claude|off|none|false|0)$/i], ["LOKI_REVIEW_DEFAULT", /^[01]$/], ["LOKI_XVENDOR_DEFAULT", /^(1|true|yes|on|0|off|false|no)$/i]];
/** What of those was set, for run.started; empty when nothing was. */
export function checkInputs(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(CHECK_CONTROLS.flatMap(([k, shape]) => { const v = env[k]?.trim(); return v && shape.test(v) ? [[k, v]] : []; }));
}
const TURNS_OFF = /^(0|off|false|no|none)$/i;
/** The environment of a resumed worker with the run's recorded check settings put back where this one says nothing. What this environment sets stays, and a
 *  recorded "off" is not put back beside another setting here that turns the same check on. */
export function resumeCheckEnv(recorded: unknown, current: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const saved = recorded && typeof recorded === "object" ? checkInputs(recorded as NodeJS.ProcessEnv) : {}, now = checkInputs(current);
  const asksWall = ["LOKI_E10_CASCADE_V0", "LOKI_E10_WALL_ON_LEAN"].some((k) => now[k] && !TURNS_OFF.test(now[k]!));
  const asksReview = ["LOKI_REVIEW_DEFAULT", "LOKI_XVENDOR_DEFAULT"].some((k) => now[k] && !TURNS_OFF.test(now[k]!));
  const back = Object.entries(saved).filter(([k, v]) => !current[k]?.trim() && !(TURNS_OFF.test(v) && ((asksWall && k === "LOKI_E10_WALL") || (asksReview && k === "LOKI_REVIEW_PROVIDER"))));
  return { ...current, ...Object.fromEntries(back) };
}

/** A resumed worker must send the original choice to the adapter. Never take a variable name or command from the log. */
export async function resumeModelEnv(st: Record<string, unknown>, current: NodeJS.ProcessEnv): Promise<{ provider: string; model: string; env: NodeJS.ProcessEnv } | { error: string; recorded?: string }> {
  const invalid = { error: "the run's provider or model record is incomplete or invalid" } as const;
  const changed = { error: "the model or its routing changed. Resume with the original settings or start a new run" } as const;
  if (!st || typeof st !== "object") return invalid;
  const provider = st.provider, model = st.model, policy = st.model_policy as ModelPolicy | undefined;
  if (typeof provider !== "string" || !VALID_PROVIDERS.has(provider)) return invalid;
  if (current.LOKI_PROVIDER && current.LOKI_PROVIDER !== provider) return { error: `the provider changed: the run was started with ${provider} and this start asks for ${current.LOKI_PROVIDER}`, recorded: provider };
  const id = (m: unknown): m is string => typeof m === "string" && (m === PROVIDER_DEFAULT_MODEL && provider === "claude" || /^[a-z0-9][\w.@/:[\]+-]{0,511}$/i.test(m));
  // A malformed policy would silently make the worker choose another one from the current shell.
  if (policy !== undefined && (!policy || policy.adapter !== provider || !Array.isArray(policy.build) || !policy.build.length || !policy.build.every(id) ||
      !CHECKER_ROLES.every((role) => id(policy.checker?.[role]?.model)))) return invalid;
  if (!id(model) || (provider === "opencode" && !/^[^/]+\/[^/]/.test(model)) || (st.requested_model !== undefined && st.requested_model !== model) ||
      (st.model_override_applied !== undefined && typeof st.model_override_applied !== "boolean")) return invalid;
  const env: NodeJS.ProcessEnv = { ...current, LOKI_PROVIDER: provider }, own = agentModelVar(provider);
  const saved = st.model_inputs as ReturnType<typeof resumeModelInputs> | undefined;
  if (saved !== undefined && (!saved || typeof saved !== "object" || typeof saved.sha256 !== "string")) return invalid;
  const legacy = own ?? (st.model_override_applied ? "LOKI_MODEL_OVERRIDE" : VALID_TIERS.has(model) ? "LOKI_SESSION_MODEL" : null);
  const key = saved === undefined ? legacy : saved.key;
  if (own ? key !== own : key !== null && !CLAUDE_SELECTORS.includes(key)) return invalid;
  if ((key === "LOKI_MODEL_OVERRIDE") !== (st.model_override_applied === true)) return invalid;
  try {
    if (key) {
      const pin = key === "LOKI_SESSION_MODEL" ? saved === undefined ? model : saved.pin : model;
      if (typeof pin !== "string" || (key === "LOKI_SESSION_MODEL" && !VALID_TIERS.has(pin)) || pin === PROVIDER_DEFAULT_MODEL) return invalid;
      if (env[key]?.trim() && (key === "LOKI_SESSION_MODEL" ? canonicalSessionPin(env[key]) : env[key]) !== pin) return changed;
      env[key] = pin;
    }
    const now = resumeModelInputs(provider, env);
    // Older starts had no digest. Restore an explicit model or the recorded provider default without accepting extra selectors.
    if (saved ? saved.key !== now.key || saved.pin !== now.pin || saved.sha256 !== now.sha256
      : MODEL_CONTROLS.some((k) => k !== key && env[k]?.trim())) return changed;
    if (st.adapter !== undefined && st.adapter !== adapterNameOf(provider, env)) return changed;
    if (st.endpoint !== undefined && st.endpoint !== (modelEndpoint(provider, env).replace(/:\d+$/, "") || "unknown")) return changed;
    if ((await import("../engine10/session.ts")).resolveModel(provider, env) !== model) return changed;
    return { provider, model, env };
  } catch { return changed; }
}

/** Restore only the signed intake and the matching snapshot, never today's file or a shell override. */
export function restoreSpecEnv(runDir: string, road: unknown, intake: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): boolean {
  delete env.LOKI_E10_SPEC_SHA256;
  delete env.LOKI_E10_SPEC_PATH;
  const sha = intake?.["spec_sha256"], path = intake?.["spec_path"];
  if (road !== "spec") return sha === undefined && path === undefined;
  if (typeof path !== "string" || !path || typeof sha !== "string") return false;
  const spec = specSnapshot(runDir, sha);
  if (!spec || JSON.stringify(spec.criteria) !== JSON.stringify(intake?.["issue_acceptance"])) return false;
  env.LOKI_E10_SPEC_PATH = path;
  env.LOKI_E10_SPEC_SHA256 = sha;
  return true;
}

/** `loki start --resume [run-id]`. The publish phase resumes through resumePublish; an earlier phase re-enters the machine at the resume
 *  point under a fresh supervisor (run.resumed, restored stages not rerun). Exit 2 on a refusal: unreadable state is never a success. Exit 4 when a measured property says the run cannot resume (branch or base commit gone, torn log, nothing settled, provider or model changed). */
/** Exit 4: a measured property of the run says it cannot be resumed. Never a timer. The work stays on its branch; the user starts a new run. */
const cannotResume = (out: (s: string) => void, id: string, reason: string, kept = ""): number => { out(`resume: run ${plainLine(id, 80)} cannot be resumed (${plainLine(reason, 400)})${kept ? `; ${kept}` : ""}. Start a new run: loki start <task>\n`); return 4; };

export async function resumeFlag(runId: string | undefined, noPr = false, deps: ResumeDeps = {}, answer?: string, ao: { decide?: boolean; card?: import("../engine10/events.ts").QuestionCard | null } = {}): Promise<number> { // #746 ao: Let Loki decide and the card the person saw
  const out = deps.out ?? ((s: string) => { process.stderr.write(s); });
  let repoDir: string;
  try { repoDir = safeGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); } catch { out("loki: --resume: not inside a git repository\n"); return 2; }
  if (runId !== undefined && !/^e10-[A-Za-z0-9-]+$/.test(runId)) { out("loki: invalid resume id\n"); return 2; }
  const id = runId;
  const why: { reason?: string } = {}, it = answer === undefined ? findInterrupted(repoDir, id, true, why) : findBlocked(repoDir, id); // `loki answer`: a BLOCKED run is complete, so it is not "interrupted"
  if (!it && id && answer === undefined && noPr && readEvents(join(repoDir, eventsRelPath(id))).some(e => e.type === "run.completed")) {
    out("loki: --resume refused: --no-pr was given and this run is already complete\n"); return 2;
  }
  if (!it && id && answer === undefined && !noPr) { const p = await publishFinished(repoDir, id, deps); if (p !== null) return p; } // DELIVER-ENG B: a finished run whose pull request was not opened is published, never rebuilt
  if (!it) { out(answer === undefined ? `loki: --resume: no stopped run${why.reason ? ` (${plainLine(why.reason, 400)})` : ""}\n` : "loki: answer: no such run\n"); return 3; }
  let raw = "";
  try { raw = readFileSync(join(repoDir, eventsRelPath(it.runId)), "utf8"); } catch { return cannotResume(out, it.runId, "its event log is unreadable", keptWork(repoDir, it.runId, it.events)); }
  const tailBad = it.phase === "publish" ? null : cancelTailProblem(it.events);
  if (tailBad) { out(`loki: --resume refused: run ${it.runId} holds ${tailBad}\n`); return 2; }
  const tl = trustedLog(it.events, raw), rp = resumePoint(tl.events, tl.raw, answer !== undefined);
  if (!rp.ok && /^event log (is torn|ends in a torn)/.test(rp.reason)) return cannotResume(out, it.runId, `its ${rp.reason}`, keptWork(repoDir, it.runId, it.events));
  if (!rp.ok) { out(`loki: --resume refused: ${plainLine(rp.reason, 400)}\n`); return 2; }
  if (it.phase === "publish" && noPr) { out("loki: --resume refused: --no-pr was given and this run is in its publish phase\n"); return 2; }
  if (it.phase === "publish") return resumePublish(repoDir, it, deps);
  const starts = tl.events.filter((e) => e.type === "run.started");
  if (starts.length !== 1) return cannotResume(out, it.runId, "the run has no unique start", keptWork(repoDir, it.runId, it.events));
  if (rp.skip.length === 0) return cannotResume(out, it.runId, "no stage had settled, so there is nothing to resume from", keptWork(repoDir, it.runId, it.events));
  const st = starts[0]!.data as Record<string, unknown>, route = await resumeModelEnv(st, process.env);
  if ("error" in route) {
    // exit 2, not 4: nothing is wrong with the run, so a start with the same words stops here instead of beginning again from the base
    // `loki answer` has no --provider, and a blocked run is not one --resume can take
    // a run in a linked worktree (Loki's own, by default) is found only from there, so the folder is named
    if (route.recorded) { const by = plainLine(route.recorded, 40), at = existsSync(join(repoDir, ".git")) && statSync(join(repoDir, ".git")).isFile() ? `, in ${plainLine(repoDir, 400)}` : ""; out(`resume: run ${it.runId} was not resumed (${plainLine(route.error, 400)}). Nothing was started. Go on with it${at}: ${answer === undefined ? `loki start --resume ${it.runId} --provider ${by}` : `LOKI_PROVIDER=${by} loki answer ${it.runId}`} with the model settings it started with. Start over instead: loki start <task> --fresh\n`); return 2; }
    return cannotResume(out, it.runId, route.error, keptWork(repoDir, it.runId, it.events));
  }
  const runDir = join(repoDir, ".loki", "runs", it.runId);
  const intake = tl.events.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data;
  if (!restoreSpecEnv(runDir, st.road, intake, route.env))
    return cannotResume(out, it.runId, "the frozen specification is missing, changed or does not match the original request", keptWork(repoDir, it.runId, it.events));
  const baseSha = intake?.["base_sha"];
  if (typeof baseSha === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseSha)) { try { safeGit(repoDir, ["cat-file", "-e", `${baseSha}^{commit}`]); } catch { return cannotResume(out, it.runId, `its base commit ${baseSha.slice(0, 12)} is gone from this repo`, keptWork(repoDir, it.runId, it.events)); } }
  out(`loki: resume from stage ${rp.stage} (settled: ${rp.skip.join(", ") || "none"})\n`);
  const fc = claimFolder(repoDir, it.runId); // ONE RUN PER FOLDER: before the branch is switched and before any spend, as a start does
  if (!fc.ok) { out(`loki: ${folderBusyLine(repoDir, fc.owner, (await import("./base_guard.ts")).worktreeCommand(repoDir))}\n`); return 2; }
  const br = `loki/${it.runId}`, curBranch = currentBranch(repoDir), origBranch = resumeOrigBranch(repoDir, br, tl.events), pc = partialCost(it.events, false, join(repoDir, ".loki")), st0 = (it.events.find((e) => e.type === "run.started")?.data ?? {}) as Record<string, unknown>;
  const capHit = it.events.findLast((e) => e.type === "cap.hit");
  if (capHit) {
    const hold = budgetHold(capHit.data["reason"]);
    out(`loki: --resume refused: ${hold ? `${hold.what}. ${hold.next}` : `run ${it.runId} already hit its cost or time cap. Start it again with a higher one: loki start <spec> --max-cost <usd> or --max-time <duration>`}\n`);
    return 2;
  }
  let activeS = 0; for (let i = 1; i < it.events.length; i++) { const g = (Date.parse(it.events[i]!.ts) - Date.parse(it.events[i - 1]!.ts)) / 1000; if (g <= 0) continue; const ev = it.events[i]!; if (g <= 120 || ev.type !== "run.resumed") activeS += g; else { const alive = Date.parse(String(ev.data["last_alive_ts"] ?? "")), since = (alive - Date.parse(it.events[i - 1]!.ts)) / 1000; if (since > 0) activeS += Math.min(since, g); } } // P12-07l: a long gap is downtime only when it ends in run.resumed; a long verify (or any quiet running stage) that ends in its own event counts in full; P12-07n: a gap ending in run.resumed counts up to the supervisor's last heartbeat (last_alive_ts) as active, only the rest as downtime
  const capS = Number(st0["cap_s"]) > 0 ? Number(st0["cap_s"]) - activeS : undefined, ceilS = Number(st0["cap_ceiling_s"]) > 0 ? Number(st0["cap_ceiling_s"]) - activeS : undefined;
  if (capS !== undefined && capS < 60) { out(`loki: --resume refused: run ${it.runId} has under 60s of its time cap left\n`); return 2; }
  // The adapter preflight needs the restored model to check its allowed endpoint. Do this only after log and budget checks, before checkout.
  const refusal = await deps.prepareAgent?.(route.provider, route.env);
  if (typeof refusal === "number") return refusal;
  if (fc.mode === "taken") process.env[RUN_OWNER_ENV] = route.env[RUN_OWNER_ENV] = it.runId; // only now: preparing the agent reads an owner as a run inside a run
  if (rp.skip.includes("intake") && curBranch !== br) {
    const dirty = safeGit(repoDir, ["status", "--porcelain", "--", ".", ":(exclude).loki"]).split("\n").filter(Boolean);
    if (dirty.length) { out(`loki: --resume refused: ${dirty.length} uncommitted or untracked file(s) in your working tree would ride onto ${br}; commit or stash them first\n`); return 2; }
    try { safeGit(repoDir, ["rev-parse", "--verify", "-q", `refs/heads/${br}`]); } catch { // a BLOCKED run that changed nothing drops its empty run branch; the answer recreates it at the base the run recorded
      if (answer === undefined || typeof baseSha !== "string") return cannotResume(out, it.runId, `run branch ${br} is gone`);
      try { safeGit(repoDir, ["branch", br, baseSha]); } catch { return cannotResume(out, it.runId, `run branch ${br} is gone and cannot be recreated`); }
    }
    try { safeGit(repoDir, ["checkout", "-q", br]); } catch { out(`loki: --resume refused: cannot switch to run branch ${br}\n`); return 2; }
  }
  const outside = outsideEdits(repoDir, it.runId, tl.events, curBranch === br); // before anything below writes to the folder
  if (outside) {
    const n = Object.keys(outside.tracked).length + Object.keys(outside.untracked).length;
    out(`loki: ${n} file${n === 1 ? "" : "s"} changed in this folder while the run was stopped; the run does not take ${n === 1 ? "it" : "them"} in as its own work\n`);
  }
  const { provider, model } = route, deep = st["deep"] === true;
  const checkEnv = resumeCheckEnv(tl.events.findLast((e) => (e.type === "run.started" || e.type === "run.resumed") && e.data["check_env"] !== undefined)?.data["check_env"], route.env), checked = checkInputs(checkEnv);
  const env: NodeJS.ProcessEnv = { ...checkEnv, ...(capS !== undefined ? { LOKI_E10_CAP_S: String(Math.floor(capS)) } : {}), ...(pc.usd > 0 ? { LOKI_E10_SPENT_USD: String(pc.usd) } : {}), ...(Number(st["max_cost_usd"]) >= 0 && st["max_cost_usd"] !== undefined ? { LOKI_E10_MAX_COST_USD: String(st["max_cost_usd"]) } : {}) };
  const eventsPath = join(repoDir, eventsRelPath(it.runId));
  const pr = noPr ? undefined : async ({ pushEnv, verdict, notProven, recordScan, recordAct }: { pushEnv: { _LOKI_PINNED_ORIGIN: string }; verdict: Verdict; notProven: string[]; recordScan?: (check: Record<string, unknown>) => void; recordAct?: (type: string, data: Record<string, unknown>) => void }) => {
    const gate = await prGate(repoDir, it.runId), policy = gate.policy ? { policy: gate.policy } : {};
    if ("deny" in gate) return { url: null, draft: false, existing: null, notProven: [gate.deny], ...policy };
    const evs = readEvents(eventsPath), sealed: Record<string, unknown> = { ...((evs.findLast((e) => e.type === "receipt.sealed")?.data ?? {}) as Record<string, unknown>), not_proven: "note" in gate && gate.note ? [...notProven, gate.note] : notProven }, base = evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["base_sha"];
    const r = await (await import("../engine10/stages/pr.ts")).runPr({ runId: it.runId, repoDir, runDir, branch: br, pinnedOrigin: pushEnv._LOKI_PINNED_ORIGIN, provider, model, baseSha: typeof base === "string" ? base : "", outputs: () => ({ ...loadRunOutputs(runDir, evs), seal: { ...sealed, verdict, receipt_path: sealed["path"] } }), capHit: () => evs.some((e) => e.type === "cap.hit"), draft: gate.draft, emit: (t: string, _s: unknown, x: Record<string, unknown>) => { if (t === "test.result") recordScan?.(x); else if (PR_STAGE_EVENTS.has(t)) recordAct?.(t, x); } } as never, new AbortController().signal);
    const d = r.data as { pr_url?: string; draft?: boolean; existing?: boolean | null; not_proven?: string[]; push_refused?: PushRefusal };
    if (d.push_refused) return { url: null, draft: false, existing: null, notProven: [String(r.reason)], refused: d.push_refused, ...policy };
    return r.status !== "completed" ? { url: null, draft: false, existing: null, notProven: [notOpenedNote(r.reason, (r.data as { publish_class?: unknown }).publish_class)], ...policy } : { url: d.pr_url ?? null, draft: d.draft === true, existing: d.existing ?? null, notProven: d.not_proven, ...policy };
  };
  const supervise = deps.supervise ?? (async (o) => (await import("../engine10/supervisor.ts")).runSupervisor(o));
  const { exitCodeOf } = await import("../engine10/output.ts");
  const { PreflightError } = await import("../engine10/preflight.ts");
  const res = await supervise({ runId: it.runId, repoDir, env, resume: true, capS: capS === undefined ? undefined : Math.floor(capS), capCeilingS: ceilS === undefined ? undefined : Math.floor(ceilS), restoreBranch: origBranch, workerArgv: [process.execPath, ...SAFE_BUN_FLAGS, resolve(process.argv[1] ?? ""), "engine10", "worker", it.runId, provider, model, deep ? "deep" : "fast"], started: { ...st, ...(Object.keys(checked).length ? { check_env: checked } : {}), resumed_from: rp.stage, ...(outside ? { stopped_edits: outside } : {}), ...await movedHere(repoDir, it.runId, it.events), ...(answer !== undefined ? { answered: true, answer: redactSecrets(answer), answer_sha256: createHash("sha256").update(redactSecrets(answer)).digest("hex"), question: clipWords(String(conflictReasonOf(it.events) ?? "the run is blocked on a spec conflict").replace(/[\x00-\x1f\x7f]+/g, " ").trim(), 500), ...(ao.card ? { question_summary: ao.card.summary, question_choices: ao.card.choices } : {}), ...(ao.decide ? { decide: true } : {}), ...answeredBy(env) } : {}) }, pr }).catch((e) => { if (!(e instanceof PreflightError)) throw e; out(`${e.message}\n`); return null; });
  if (!res) { // the agent is not usable here: the folder goes back to where the person had it
    if (curBranch !== br && currentBranch(repoDir) === br) { try { if (!curBranch) throw new Error("no branch to go back to"); safeGit(repoDir, ["checkout", "-q", curBranch]); } catch { out(`loki: the folder is left on ${br}\n`); } } // a detached HEAD has no name to return to
    return 2;
  }
  return exitCodeOf(res.outcome);
}

export type RunPrFn = (ctx: Record<string, unknown>, signal: AbortSignal) => Promise<{ status: string; reason?: string; data: Record<string, unknown> }>;
export interface ResumeDeps { holds?: () => boolean; prepareAgent?: (provider: string, env: NodeJS.ProcessEnv) => Promise<number | null>; fresh?: boolean; tty?: boolean; ask?: (q: string) => Promise<string | null>; runPr?: RunPrFn; out?: (s: string) => void; supervise?: (o: import("../engine10/supervisor.ts").SupervisorOptions) => Promise<{ outcome: Outcome }> }

/** The facts a publish resume trusts, taken from the receipt file after its hash, its binding to the log and its signature check out. The log only locates the receipt:
 *  a forged receipt.sealed line (a second one, or one appended after a cancel seal) is refused, never believed. Fails closed: a missing, unsigned-while-a-key-exists or unverifiable receipt is a problem. */
async function signedReceiptFacts(runDir: string, runId: string, events: readonly EventEnvelope[], finished = false): Promise<{ verdict: Verdict; seal: Record<string, unknown>; receipt: Record<string, unknown>; trusted: number } | { problem: string }> {
  const sealedAt = events.flatMap((e, i) => (e.type === "receipt.sealed" ? [i] : [])), lastCancelSeal = events.findLastIndex((e, i) => e.type === "log.sealed" && i > (sealedAt[0] ?? -1) + 1); // the log.sealed right after receipt.sealed is the checkpoint, not a cancel seal
  if (sealedAt.length !== 1) return { problem: `event log holds ${sealedAt.length} receipt.sealed events; a run seals exactly one receipt` };
  const tail = events.slice(lastCancelSeal + 1).filter((e) => !(e.type === "run.resumed" && e.data["phase"] === "publish" && e.data["receipt_reused"] === true)); // only this resume's own marker may follow a seal
  if (lastCancelSeal > sealedAt[0]! && tail.length > 0) return { problem: `event log holds ${tail.length} event(s) after its cancel seal (${tail[0]!.type}); they are unauthenticated` };
  const foreign = events.find((e) => e.run !== runId);
  if (foreign) return { problem: `event log holds an event from run ${String(foreign.run)}, not ${runId}` };
  const file = join(runDir, "receipt.json"), { checkAttestation, computeReceiptHash, checkEventLog } = await import("../engine10/verify_cmd.ts"), { loadSigningKey } = await import("./receipt_signer.ts");
  for (const f of [file, join(runDir, "events.jsonl")]) { try { if (lstatSync(f).isSymbolicLink()) return { problem: `${basename(f)} is a symlink; a run's own files are never links` }; } catch { /* a missing file is reported below */ } }
  let r: Record<string, unknown>;
  try { r = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return { problem: "receipt.json is missing or unreadable" }; }
  if (r["run_id"] !== runId) return { problem: `receipt.json belongs to run ${String(r["run_id"])}, not ${runId}` };
  const hash = computeReceiptHash(r);
  if (r["receipt_sha256"] !== hash || events[sealedAt[0]!]!.data["receipt_sha256"] !== hash) return { problem: "receipt.json does not match its receipt.sealed event" };
  const jwt = ((r["verification"] ?? {}) as { jwt?: unknown }).jwt ?? null;
  if (jwt === null) { if (loadSigningKey(false) !== null) return { problem: "receipt.json is unsigned although a signing key exists" }; }
  else if (typeof jwt !== "string" || checkAttestation(jwt, hash).status !== "verified") return { problem: "receipt.json signature does not verify" };
  const cp = checkpointProblem(runDir, events, r), signed = cp.signed; // the signed checkpoint right after receipt.sealed: without it, or with a tamper flag on it, nothing past the receipt is authenticated
  const stateProblem = runStateProblem(runDir, runId, hash, signed && cp.problem === null, finished && cp.problem === null); // finished: a closed run is published only behind a valid checkpoint too // the supervisor's own verdict lives outside the log tail, so a cut tail cannot hide a tamper or a failed finish; a crash in publish leaves it open, which a valid checkpoint makes safe to resume
  if (stateProblem) return { problem: stateProblem };
  const logProblem = checkEventLog(file, r); // the receipt must bind a line-aligned prefix of THIS run's log
  if (logProblem) return { problem: `receipt.json is not bound to this run's event log (${logProblem})` };
  const ck = sealedAt[0]! + 1;
  if (cp.problem) return { problem: cp.problem };
  const lastCancel = events.findLastIndex((e) => isCancelDone(e));
  if (lastCancel >= 0 && (jwt !== null || r["log_seal"] === true) && events[lastCancel + 1]?.type !== "log.sealed") return { problem: "the cancel run.completed is not followed by its log.sealed line; the seal was removed" };
  const v = currentLabel(String(r["verdict"] ?? "")), np = r["not_proven"];
  return { receipt: r, trusted: (signed ? ck : sealedAt[0]!) + 1, verdict: v === "VERIFIED" ? label(v, partsOf([r])) /* a receipt sealed without the record of its check publishes as not proven */ : v === "NOT_PROVEN" || v === "ALREADY_SATISFIED" || v === "SPEC_CONFLICT" ? v : "FAILED", seal: { receipt_sha256: hash, head_sha: r["head_sha"], signed: jwt !== null, path: file, not_proven: Array.isArray(np) ? np.filter((x): x is string => typeof x === "string") : [] } };
}

/** The run branch must still sit on the sealed head_sha, or on commits that pass onlyWallPublish (this run's trailer, only sealed Wall files, byte-equal to the seal). Anything else was added after the seal.
 *  The publish resume, publishFinished and the live pull request stage (stages/pr.ts runPr) all ask this before a push. */
export function branchHeadProblem(repoDir: string, runId: string, receipt: Record<string, unknown>, branch = `loki/${runId}`): string | null {
  const sealed = receipt["head_sha"];
  if (typeof sealed !== "string" || !/^[0-9a-f]{40,64}$/.test(sealed)) return "receipt.json carries no head_sha to compare the run branch with";
  let tip = "";
  try { tip = safeGit(repoDir, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]).trim(); } catch { return `run branch ${branch} is missing`; }
  if (tip === sealed || onlyWallPublish(repoDir, receipt, sealed, tip)) return null;
  return `run branch ${branch} is at ${tip.slice(0, 12)} but the receipt sealed ${sealed.slice(0, 12)}; a commit added after the seal is never published`;
}

/** Resumes the publish phase. Reuses the sealed receipt; appends run.resumed, pr.opened and run.completed. */
export async function resumePublish(repoDir: string, it: Interrupted, deps: ResumeDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => { process.stdout.write(s); });
  const runDir = join(repoDir, ".loki", "runs", it.runId);
  const facts = await signedReceiptFacts(runDir, it.runId, it.events);
  if ("problem" in facts) { out(`resume: refused: ${plainLine(facts.problem, 400)}\n`); return 5; }
  const sealedData: Record<string, unknown> = { ...((it.events.findLast((e) => e.type === "receipt.sealed")?.data ?? {}) as Record<string, unknown>), ...facts.seal }; // verdict, not_proven, hash and path come from the verified receipt file, never from a log line
  const verdict = facts.verdict;
  const origin = readOriginUrl(repoDir);
  if (!origin) { out("resume: no origin remote; nothing to publish\n"); return 2; }
  const { SupervisorLog } = await import("../engine10/supervisor.ts");
  const gate = await prGate(repoDir, it.runId); // same policy egress as the supervisor pr callback: resume must not bypass autonomy
  if ("deny" in gate) { out(`resume: ${gate.deny}\n`); return 5; }
  const headProblem = branchHeadProblem(repoDir, it.runId, facts.receipt); // a commit added to the run branch after the seal is not what the receipt vouches for
  if (headProblem) { out(`resume: refused: ${headProblem}\n`); return 5; }
  if (deps.holds && !deps.holds()) { out("resume: could not confirm ownership of this issue. No pull request opened.\n"); return 5; }
  const log = new SupervisorLog(join(repoDir, eventsRelPath(it.runId)), it.runId);
  log.append("run.resumed", null, { phase: "publish", receipt_reused: true, receipt_sha256: sealedData["receipt_sha256"] ?? null });
  if (gate.policy) recordChangeEvent(log, "policy.decided", gate.policy as never, "pr"); // never throws; a deny returned above, before the log is reopened, so it is not recorded here
  const notProven = [...(Array.isArray(sealedData["not_proven"]) ? (sealedData["not_proven"] as string[]) : []), "publish phase resumed after an interruption", ...("note" in gate && gate.note ? [gate.note] : [])];
  const acts: { t: string; d: Record<string, unknown> }[] = []; // the events of the pull request stage, recorded with the scan below
  let scan: Record<string, unknown> | null = null; // PUSH-SCAN: recorded with the pull request below; a refused or failed publish appends nothing, so a later resume still reads a log it can trust
  const r = await publishPr(repoDir, it.runId, it.events, readEvents(log.path), facts, sealedData, notProven, origin, gate.draft, deps, (c) => { scan = c; }, undefined, (t, x) => { acts.push({ t, d: x }); });
  const d = r.data as { pr_url?: string; draft?: boolean; existing?: boolean | null };
  if (r.status !== "completed" || !d.pr_url) { out(`resume: publish failed: ${r.reason ?? "no PR url"}\n`); return 5; }
  if (scan) log.append("test.result", "pr", scan);
  for (const a of acts) log.append(a.t, "pr", a.d);
  log.append("pr.opened", "pr", { url: d.pr_url, draft: d.draft === true, existing: d.existing ?? null });
  const now = readEvents(log.path), completed = { verdict, pr_url: d.pr_url, not_proven: notProven, cost_usd: endedCostUsd(now, false, join(repoDir, ".loki")), resumed: true };
  log.append("outcome", null, outcomeData(resultFrom(runDir, it.runId, [...now, { v: 1, seq: -1, ts: "", run: it.runId, type: "run.completed", stage: null, data: completed } as unknown as EventEnvelope])));
  log.append("run.completed", null, completed);
  log.sealLog(); settleResult(runDir, it.runId);
  return 0;
}

/** The pull request stage of a sealed run, from its verified receipt: resumePublish and publishFinished share it. `allEvents` is the whole log; outputs() sees
 *  only the events up to the signed checkpoint (facts.trusted), since anything after it is unauthenticated. */
async function publishPr(repoDir: string, runId: string, events0: readonly EventEnvelope[], allEvents: readonly EventEnvelope[], facts: { verdict: Verdict; trusted: number }, sealedData: Record<string, unknown>, notProven: string[], origin: string, draft: boolean, deps: ResumeDeps, onScan: (check: Record<string, unknown>) => void, finished?: { headSha: string }, onAct?: (type: string, data: Record<string, unknown>) => void): ReturnType<RunPrFn> {
  const runDir = join(repoDir, ".loki", "runs", runId), started = events0.find((e) => e.type === "run.started")?.data ?? {};
  const runPr = deps.runPr ?? (async (c, s) => (await import("../engine10/stages/pr.ts")).runPr(c as never, s));
  const events = allEvents.slice(0, facts.trusted), baseSha = events0.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["base_sha"];
  return runPr({
    runId, repoDir, runDir, branch: `loki/${runId}`, pinnedOrigin: origin,
    provider: String(started["provider"] ?? "claude"), model: String(started["model"] ?? ""), baseSha: typeof baseSha === "string" ? baseSha : safeGit(repoDir, ["rev-parse", "HEAD"]).trim(),
    outputs: () => ({ ...loadRunOutputs(runDir, events as EventEnvelope[]), seal: { ...sealedData, not_proven: notProven, verdict: facts.verdict, receipt_path: sealedData["path"] } }),
    capHit: () => allEvents.some((e) => e.type === "cap.hit"), draft, emit: (t: string, _s: unknown, x: Record<string, unknown>) => { if (t === "test.result") onScan(x); else if (PR_STAGE_EVENTS.has(t)) onAct?.(t, x); }, noDeep: true /* no last check follows a publish, so the pull request never says to wait for one */, ...(finished ? { headSha: finished.headSha } : {}),
  }, new AbortController().signal);
}

/** DELIVER-ENG B: `loki start --resume <run id>` on a run that finished (run.completed) and never opened its pull request (the push failed, the
 *  network was down): push its branch and open the pull request from its verified receipt, with the same checks as a publish resume (signed receipt
 *  bound to the log, untampered supervisor record, the branch still at the sealed head, the PR policy). Nothing is built or checked again, and the
 *  signed event log is never appended to: the result is written to published-pr.json in the run directory. null: not such a run (the caller goes on). */
export async function publishFinished(repoDir: string, runId: string, deps: ResumeDeps = {}): Promise<number | null> {
  const out = deps.out ?? ((s: string) => { process.stdout.write(s); });
  const runDir = join(repoDir, ".loki", "runs", runId);
  if (!existsSync(join(repoDir, eventsRelPath(runId)))) return null;
  const events = readEvents(join(repoDir, eventsRelPath(runId))), done = events.findLast((e) => e.type === "run.completed");
  if (!done || isCancelDone(done)) return null;
  const opened = events.findLast((e) => e.type === "pr.opened")?.data["url"] ?? readPublished(runDir)?.url;
  if (typeof opened === "string" && opened) { out(`publish: run ${plainLine(runId, 80)} already opened its pull request: ${plainLine(opened, 200)}\n`); return 0; }
  if (!events.some((e) => e.type === "receipt.sealed")) return null; // a run that sealed nothing has nothing to publish
  // Only a run whose own pull request step ran and failed in a way a second try can fix: never a --no-pr run, a secret-scan refusal, a policy deny or
  // a run the supervisor kept local (none of those recorded such a note), so this path cannot publish what the run itself decided to keep.
  const np = done.data["not_proven"], tried = Array.isArray(np) && np.some(publishableNote);
  if (!tried) { out(`publish: refused: run ${plainLine(runId, 80)} did not fail to open its pull request (it was not asked to open one, kept its work local, or was refused by policy); nothing to publish\n`); return 2; }
  const facts = await signedReceiptFacts(runDir, runId, events, true);
  if ("problem" in facts) { out(`publish: refused: ${plainLine(facts.problem, 400)}\n`); return 5; }
  if (facts.receipt["push_refused"] !== undefined) { out("publish: refused: the security scan refused the push of this run (push_refused in the receipt)\n"); return 5; }
  const origin = readOriginUrl(repoDir);
  if (!origin) { out("publish: no origin remote; nothing to publish\n"); return 2; }
  const gate = await prGate(repoDir, runId);
  if ("deny" in gate) { out(`publish: ${gate.deny}\n`); return 5; }
  if (deps.holds && !deps.holds()) { out("publish: could not confirm ownership of this issue. No pull request opened.\n"); return 5; }
  const sealedData: Record<string, unknown> = { ...((events.findLast((e) => e.type === "receipt.sealed")?.data ?? {}) as Record<string, unknown>), ...facts.seal };
  const notProven = [...(Array.isArray(sealedData["not_proven"]) ? (sealedData["not_proven"] as string[]) : []), ...("note" in gate && gate.note ? [gate.note] : [])];
  let scan: Record<string, unknown> | null = null, recheck: Record<string, unknown> | null = null; // a second look at a moved target is kept with the pull request
  const r = await publishPr(repoDir, runId, events, events, facts, sealedData, notProven, origin, gate.draft, deps, (c) => { scan = c; }, { headSha: safeGit(repoDir, ["rev-parse", "--verify", "-q", `refs/heads/loki/${runId}^{commit}`]).trim() }, (t, x) => { if (t === "pr.recheck") recheck = x; }); // the run branch tip (runPr refuses it unless it is the sealed head, or only sealed Wall files on it), never the checkout's HEAD
  const d = r.data as { pr_url?: string; draft?: boolean; existing?: boolean | null };
  if (r.status !== "completed" || !d.pr_url) { out(`publish: failed: ${plainLine(r.reason ?? "no PR url", 600)}; the work is still on branch loki/${plainLine(runId, 80)}\n`); return 5; }
  try { writeFileSync(join(runDir, PUBLISHED_FILE), JSON.stringify({ run_id: runId, url: d.pr_url, draft: d.draft === true, existing: d.existing ?? null, at: new Date().toISOString(), ...(scan ? { security_scan: scan } : {}), ...(recheck ? { recheck } : {}) }) + "\n"); } catch { /* the pull request is open; the record is a convenience */ }
  settleResult(runDir, runId);
  return 0;
}
/** The record publishFinished writes (the signed log stays as the run sealed it). */
export const PUBLISHED_FILE = "published-pr.json";
export function readPublished(runDir: string): { url: string; recheck?: Record<string, unknown> } | null {
  try { const j = JSON.parse(readFileSync(join(runDir, PUBLISHED_FILE), "utf8")) as { url?: unknown; recheck?: unknown }; return typeof j.url === "string" && j.url ? { url: j.url, ...(j.recheck && typeof j.recheck === "object" ? { recheck: j.recheck as Record<string, unknown> } : {}) } : null; } catch { return null; }
}



/** SB-12: what the next `loki start` will do with this run; shared by `loki status` and the end-of-run cancel line. */
export function nextStepText(runId: string, phase: Phase, resumable: boolean, kept: string): string { // kept: keptWork's line
  return resumable ? `the next loki start with the same task ${phase === "publish" ? "finishes its pull request step" : "goes on with it from where it stopped"} (run ${runId}); --fresh starts over` : `the next loki start begins a new run; ${kept}`;
}

const branchExists = (repoDir: string, runId: string): boolean => { try { return safeGit(repoDir, ["rev-parse", "--verify", "-q", `refs/heads/loki/${runId}`]).trim() !== ""; } catch { return false; } };
/** #353: where a stopped run's work is. The run branch is named only when it changes something against the run's recorded base (diffAgainstBase, as
 *  stages/pr.ts EMPTY-PUSH reads it, so an empty claim commit is no work; an unknown base or an unreadable diff keeps the branch line). With no change, up to
 *  10 changed working-tree paths (tracked and untracked, .loki excluded) are listed instead, so "kept on" is never said of an empty branch. */
export function keptWork(repoDir: string, runId: string, events: readonly EventEnvelope[]): string {
  if (!branchExists(repoDir, runId)) return "no run branch was created";
  const base = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["base_sha"];
  const changed = typeof base === "string" && /^[0-9a-f]{40,64}$/.test(base) ? diffAgainstBase(repoDir, base, `refs/heads/loki/${runId}`) : null;
  if (changed !== false) return `old work is kept on loki/${runId}`;
  const paths: string[] = [];
  try {
    const parts = safeGit(repoDir, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ":(exclude).loki"]).split("\0");
    for (let i = 0; i < parts.length; i++) { const e = parts[i]!; if (e.length < 4) continue; paths.push(plainLine(e.slice(3), 200)); if (e[0] === "R" || e[0] === "C") i++; } // a rename or copy carries its old path as the next entry
  } catch { /* unreadable: said below */ }
  if (paths.length === 0) return `the run branch loki/${runId} holds no change and the working tree has no changes, so no work was kept`;
  return `the run branch loki/${runId} holds no change; the working tree has uncommitted changes: ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ` (+${paths.length - 10} more)` : ""}`;
}

/** SB-04d: the log.sealed line is the last authenticated point of a stopped run (the same checkpoint rule signedReceiptFacts applies to a publish resume): events after the last one were never sealed, so a resume refuses them instead of trusting them. */
function cancelTailProblem(events: readonly EventEnvelope[]): string | null {
  const at = events.findLastIndex((e) => e.type === "log.sealed");
  return at >= 0 && at < events.length - 1 && !resumeCheckpointTail(events) ? `${events.length - 1 - at} event(s) after its last log.sealed (${events[at + 1]!.type}); they are unauthenticated` : null;
}

/** The log a resume decision reasons over: when the last log.sealed is a resume checkpoint, only the log up to it (the killed resumed part after it is unsigned and never read). A torn log is returned whole so the torn-line refusal still fires. */
function trustedLog(events: readonly EventEnvelope[], raw: string): { events: readonly EventEnvelope[]; raw: string } {
  const t = resumeCheckpointTail(events), lines = raw.split("\n").filter((l) => l.trim() !== "");
  return t && lines.length === events.length ? { events: events.slice(0, t.sealAt + 1), raw: lines.slice(0, t.sealAt + 1).join("\n") + "\n" } : { events, raw };
}

/** SB-04d: can `loki start` continue this run from its settled stages (any phase before publish)? Same measured properties resumeFlag refuses on: branch, base commit, an intact sealed log, a settled stage. */
function stagesResumable(repoDir: string, runId: string, events: readonly EventEnvelope[]): boolean {
  if (!branchExists(repoDir, runId) || cancelTailProblem(events)) return false;
  try {
    const text = readFileSync(join(repoDir, eventsRelPath(runId)), "utf8"), tl = trustedLog(events, text.slice(0, text.lastIndexOf("\n") + 1)), rp = resumePoint(tl.events, tl.raw); // a half-written last line (a full disk) is cut by the next start (repairTornTail), so it is not counted here either
    if (!rp.ok || rp.skip.length === 0) return false;
    const base = tl.events.findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data["base_sha"];
    if (typeof base === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base)) safeGit(repoDir, ["cat-file", "-e", `${base}^{commit}`]);
    return true;
  } catch { return false; }
}

/** The `loki status` next-step line for one run; null when the run is complete, live, discarded or has nothing left to offer. */
export function statusNextStep(repoDir: string, runsDir: string, runId: string, events: readonly EventEnvelope[]): string | null {
  const cancelled = events.findLast((e) => e.type === "run.completed")?.data["cancelled"] === true;
  if (events.some((e) => e.type === "run.completed") && !cancelled) return null;
  const phase = phaseOf(events.filter((e) => !isCancelDone(e)));
  if (phase === "done" || events.length === 0 || isDiscarded(runsDir, runId) || runOwnerAlive(join(runsDir, runId))) return null;
  const hasBranch = branchExists(repoDir, runId);
  return nextStepText(runId, phase, phase === "publish" ? hasBranch && taskOf(events) !== null : stagesResumable(repoDir, runId, events), keptWork(repoDir, runId, events));
}





// Moved from engine10/supervisor.ts (core line budget); supervisor re-exports both.
/** The directory whose .loki holds the policy for repoDir, as src/policies/engine.js policyRoot reads it (review A2 item 3: .loki is gitignored, so a run in a
 *  linked worktree saw no policies file and opened its PR ungoverned). Only a linked worktree is redirected, to the same relative path in the main worktree. */
export function policyRootDir(repoDir: string): string {
  const git = (args: string[]): string | null => { const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", timeout: 5000 }); return r.status === 0 ? r.stdout.replace(/\n$/, "") : null; };
  const one = (x: string | null): string | null => (x && !x.includes("\n") && x.startsWith("/") ? x : null);
  const real = (x: string): string => { try { return realpathSync(x); } catch { return resolve(x); } };
  let gdir = one(git(["rev-parse", "--path-format=absolute", "--git-dir"]));
  let common = gdir ? one(git(["rev-parse", "--path-format=absolute", "--git-common-dir"])) : null;
  if (!gdir || !common) {
    const gd = git(["rev-parse", "--git-dir"]);
    if (!gd || gd.includes("\n")) return repoDir;
    gdir = resolve(repoDir, gd);
    let rel: string | null = null; try { rel = readFileSync(join(gdir, "commondir"), "utf8").trim(); } catch { rel = null; }
    common = rel ? resolve(gdir, rel) : gdir;
  }
  if (real(gdir) === real(common) || basename(common) !== ".git") return repoDir;
  const top = one(git(["rev-parse", "--show-toplevel"]));
  if (!top) return repoDir;
  const rel = relative(real(top), real(repoDir));
  return join(resolve(common, ".."), rel.startsWith("..") ? "" : rel);
}
/** A policies file that holds only the yes of a person for deploy targets (`loki policy approve deploy:<target>`): it sets no policy (engine.js onlyTargets). */
function onlyDeployTargets(file: string): boolean {
  if (!file.endsWith(".json")) return false;
  try {
    const keys = Object.keys(JSON.parse(readFileSync(file, "utf8")) as object);
    return keys.length === 1 && keys[0] === "deploy_targets";
  } catch { return false; }
}
/** The policies file policyGate reads (first of the main checkout's .loki, then the data dir; json before yaml), or null when there is none. */
export function policyFile(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dataDir = env.LOKI_DATA_DIR || join(env.HOME ?? "", ".loki");
  for (const d of [join(repoDir, ".loki"), join(policyRootDir(repoDir), ".loki"), dataDir]) for (const f of ["policies.json", "policies.yaml"]) if (existsSync(join(d, f)) && !onlyDeployTargets(join(d, f))) return join(d, f); // a file in a linked worktree itself is found so the engine refuses it
  return null;
}
/** Who a run acts for and what it runs under, as it really is, on run.started, run.resumed and the receipt: the person and how they are known, the policy
 *  file in force (its sha256, or that none was set), and what confines its sessions (claude_flags.ts runIsolation, read from the environment they are
 *  started with). `loki answer` resumes the blocked run itself, and its run.resumed event carries the answer and answer_sha256. */
export interface RanUnder { actor: string | null; actor_proof: Actor["proof"]; policy_revision: string | null; policy: string; isolation: string; network: string; push: string;
  /** Where the model's login is, in words: held outside the session, or inside it and why. */
  model_login: string;
  /** #898: what built the run and where its code was sent. isolation_tier is `isolation` under the name the statement uses; endpoint is a host, or "unknown". */
  adapter: string; adapter_version: string; /** #945: whether that is the program its adapter was tested with (supply/supply_guard.ts PinState). */ adapter_pin: string; model: string; endpoint: string; isolation_tier: string; label_definition_version: number;
  /** The models that answered the run's sessions (their cost events' answered_by); on the receipt only, and absent when no agent said. */
  answered_by?: string[];
  budget?: "unmetered" /* only budget_cap.ts budgetStart sets it (LOKI_BUDGET_OFFLINE=1) */ }
export function ranUnder(repoDir: string, provider: string, env: NodeJS.ProcessEnv = process.env, model = "unknown"): RanUnder {
  const pf = policyFile(repoDir, env);
  let policy: string | null = null;
  if (pf) { try { policy = createHash("sha256").update(readFileSync(pf)).digest("hex"); } catch { /* unreadable: leave null */ } }
  const a = actorOf(repoDir, policy, env), i = runIsolation({ ...env, LOKI_PROVIDER: provider });
  return { actor: a.who, actor_proof: a.proof, policy_revision: policy, policy: policyWords(policy), isolation: i.isolation, network: i.network, push: i.push, model_login: i.model_login, ...adapterIdentity(provider, env), model, isolation_tier: i.isolation, label_definition_version: LABEL_DEFINITION_VERSION, ...(env.LOKI_E10_BUDGET_UNMETERED === "1" ? { budget: "unmetered" as const } : {}) };
}
/** The same facts as the line a run prints when it starts. */
export const identityLine = (r: Pick<RanUnder, "adapter" | "adapter_version" | "adapter_pin" | "model" | "endpoint" | "label_definition_version">): string =>
  `adapter: ${r.adapter} ${r.adapter_version}${r.adapter_pin === "unpinned agent" ? " (unpinned agent)" : ""}; model: ${r.model}; endpoint: ${r.endpoint}; label definition: version ${r.label_definition_version}`;
export const STATUS_MARKER = "<!-- loki-status -->";
/** P12-19 (D06): the Control Plane page for one run, `<base>/#/runs/<sourceId>/<runId>`. null unless base is an http(s) url. */
export function controlRunLink(base: string | null | undefined, repoDir: string, runId: string, source: string = sourceId(repoDir)): string | null {
  if (!base || !/^https?:\/\//.test(base) || !runId) return null;
  return `${base.replace(/\/+$/, "")}/#/runs/${encodeURIComponent(source)}/${encodeURIComponent(runId)}`;
}
/** The one comment Loki keeps on the issue (FV-gh-steer-3): that it is working, then the result, word for word as the pull request shows it. */
export function issueStatusBody(r: RunResult | null): string {
  return `${[STATUS_MARKER, r ? resultBlock(r) : "Loki is working on this issue.", ...(r?.checked ? ["", `Checked: ${quoteSafe(r.checked)}`] : []), ...(r?.holds_for ? [`Holds for: ${quoteSafe(r.holds_for)}`] : []), ...(r?.pr_url && /^https:/.test(r.pr_url) ? ["", `Pull request: ${r.pr_url}`] : [])].join("\n")}\n`;
}
/** Projector for the issue status comment: each call renders the body (that Loki is working, or the result it is given) and upserts it through `issue-comment --update`.
 *  Calls are serialised (two in flight would both see no comment and create twice) and an unchanged body is not re-posted. */
export function issueStatusProjector(o: { pushSh: string; env: NodeJS.ProcessEnv; origin?: string | null; runDir: string; issueRef: string }): (r?: RunResult) => Promise<{ argv: string[]; ok: boolean; skipped?: boolean } | null> {
  let chain: Promise<unknown> = Promise.resolve(), last = "";
  const env = o.origin ? { ...o.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: o.origin } : o.env; // engine10-push.sh refuses an unpinned origin
  const argvOf = (bodyFile: string): string[] => ["issue-comment", "--update", o.issueRef, bodyFile];
  const once = async (r: RunResult | null): Promise<{ argv: string[]; ok: boolean; skipped?: boolean } | null> => {
    const body = issueStatusBody(r), bodyFile = join(o.runDir, "status-comment.md"), argv = argvOf(bodyFile);
    if (body === last) return { argv, ok: true };
    mkdirSync(o.runDir, { recursive: true }); writeFileSync(bodyFile, body);
    const sendIt = (): Promise<[boolean, boolean]> => new Promise<[boolean, boolean]>((res) => { execFile("bash", [o.pushSh, ...argv], { env }, (err, out) => res([!err, /^skipped: /m.test(String(out))])); });
    const ctx = (await import("../engine10/acts.ts")).actCtxOf(dirname(dirname(dirname(o.runDir))), env);
    let ok: boolean, skipped: boolean;
    if (!ctx || ctx.runDir !== o.runDir) [ok, skipped] = await sendIt();
    else { // with a run: intent before, result after; the script keeps one comment and writes over it, so it is safe to send again
      let got: [boolean, boolean] = [false, false];
      const r = await (await import("../engine10/acts.ts")).commentUpdateAct(ctx, { step: "issue-status", target: o.issueRef, body,
        send: async () => { got = await sendIt(); if (!got[0]) throw new Error("the comment script failed"); } });
      ok = r.outcome === "done"; skipped = got[1];
    }
    if (ok) last = body;
    return { argv, ok, ...(skipped ? { skipped: true } : {}) };
  };
  return (x) => { const r = chain.then(() => once(x ?? null), () => once(x ?? null)); chain = r.catch(() => null); return r.catch(() => null); };
}
/** src/policies/engine.js decide(): the record a caller emits as policy.decided (rule and scope null when nothing named the action decided). */
export type PolicyDecision = { id: string; action: string | null; scope?: Record<string, unknown>; rule: string | null; decision: "allow" | "require_approval" | "deny"; reason?: string; inputs: Record<string, unknown>; policy_revision: string | null; named: boolean; approval?: { id: string; by: string; at?: string; source?: "github_review"; head?: string }; approval_source?: "github_review"; approval_ignored?: string[] }; // lane A1 PolicyDecidedData plus id, rule, named, approval
export type PolicyGate = { decision: "allow" | "deny" | "approval"; reason: string; record?: PolicyDecision };
/** check.js stdout `record`, kept only when it has the decision shape (an older or broken check.js gives none). */
function decisionRecord(x: unknown): PolicyDecision | undefined {
  const r = x as Partial<PolicyDecision> | null;
  return r && typeof r === "object" && typeof r.id === "string" && /^[0-9a-f]{64}$/.test(r.id) && typeof r.action === "string" && r.action !== "" && (r.decision === "allow" || r.decision === "deny" || r.decision === "require_approval") ? r as PolicyDecision : undefined;
}
/** Autonomy/policy gate before an engine10 action (pr). No policy file: allow, byte-identical to before. File present and node or check.js missing: deny (fail-closed, as the former run.sh check_policy was). Exit 0 allow, 2 approval, anything else deny.
 *  `subject` (the run id for pr) binds a recorded approval to this one decision; `record` is the decision record when a policy file was evaluated. */
export function policyGate(repoDir: string, action: string, env: NodeJS.ProcessEnv = process.env, checkJs: string = join(REPO_ROOT, "src/policies/check.js"), timeoutMs: number = 30000, subject?: string): PolicyGate { // REPO_ROOT, not import.meta.dir: from the bundle (loki-ts/dist) "../../../src" left the repo and every run with a policies file read check.js as missing
  if (policyFile(repoDir, env) === null) return { decision: "allow", reason: "no policy file" };
  if (env.LOKI_POLICY_REQUIRE_NODE === "0" && spawnSync("node", ["--version"], { env: { PATH: env.PATH }, encoding: "utf8" }).status !== 0) return { decision: "allow", reason: "policy NOT evaluated: node unavailable, enforcement skipped (LOKI_POLICY_REQUIRE_NODE=0)" };
  if (!existsSync(checkJs)) return { decision: "deny", reason: "policy file present but check.js is missing (fail-closed)" };
  const scoped: NodeJS.ProcessEnv = { PATH: env.PATH, HOME: env.HOME, LOKI_PROJECT_DIR: repoDir, ...(env.LOKI_DATA_DIR ? { LOKI_DATA_DIR: env.LOKI_DATA_DIR } : {}),
    ...(env.LOKI_RECEIPT_SIGNING_KEY_FILE ? { LOKI_RECEIPT_SIGNING_KEY_FILE: env.LOKI_RECEIPT_SIGNING_KEY_FILE } : {}), ...(env.LOKI_RECEIPT_SIGNING_KEY ? { LOKI_RECEIPT_SIGNING_KEY: env.LOKI_RECEIPT_SIGNING_KEY } : {}) }; // the receipt key verifies a signed approval
  const r = spawnSync("node", [checkJs, "pre_deployment", JSON.stringify(subject ? { action, subject } : { action })], { env: scoped, encoding: "utf8", timeout: timeoutMs });
  if (r.error) return (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? { decision: "deny", reason: `policy check timed out after ${timeoutMs}ms: cannot evaluate policy (fail-closed)` } : { decision: "deny", reason: `policy file present but node is unavailable: cannot evaluate policy (fail-closed)` };
  let why = "", record: PolicyDecision | undefined; try { const j = JSON.parse(r.stdout || "{}") as { reason?: string; record?: unknown }; why = String(j.reason ?? ""); record = decisionRecord(j.record); } catch { /* keep empty */ }
  const gate: PolicyGate = r.status === 0 ? { decision: "allow", reason: why } : r.status === 2 ? { decision: "approval", reason: why } : { decision: "deny", reason: why || "policy check failed (fail-closed)" };
  return record ? { ...gate, record } : gate;
}
/** One PR-egress decision shared by the supervisor pr callback and resumePublish: deny = no PR plus a not-proven line; approval = draft via ctx.draft (never process.env).
 *  `policy` is the decision record to emit as policy.decided (absent with no policy file). Evaluating has no side effect, so a resumability probe may call it too. */
export async function prGate(repoDir: string, runId?: string): Promise<({ deny: string } | { draft: boolean; note?: string }) & { policy?: PolicyDecision }> {
  const gate = policyGate(repoDir, "pr", process.env, undefined, undefined, runId), policy = gate.record ? { policy: gate.record } : {};
  if (gate.decision === "deny") return { deny: `PR not opened: policy denied (${gate.reason})`, ...policy };
  const goal = process.env["LOKI_GOAL_ID"]; // 13.3.0 grants: a goal that has grants opens a PR only inside one; no goal or no grant: as before
  if (goal) {
    const repo = githubRepoFromUrl(readOriginUrl(repoDir)) ?? repoDir, g = await askGrant({ goal, action: "pr.open", repo, ...(runId ? { run: runId } : {}) });
    if (g.allowed || !g.code) return g.allowed ? { draft: gate.decision === "approval", note: `a grant allows this pull request (${g.grant})`, ...policy } : { draft: true, note: g.ask, ...policy };
  }
  return gate.decision === "allow" && gate.reason.startsWith("policy NOT evaluated") ? { draft: false, note: gate.reason, ...policy } : { draft: gate.decision === "approval", ...policy };
}
/** MASS-2: a stacked slice's PR targets its parent slice's run branch (LOKI_PR_BASE, set by `loki issues run`).
 *  undefined = no stacking (the default branch); null = set but not a safe branch name, so the stage fails closed. */
export function stackBase(env: NodeJS.ProcessEnv): string | null | undefined {
  const b = env.LOKI_PR_BASE;
  if (b === undefined || b === "") return undefined;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(b) && !b.includes("..") && !b.includes("//") && !b.endsWith("/") && !b.endsWith(".lock") ? b : null;
}
/** MASS-2: the first line of a slice's task (issues_epic.ts sliceTask writes it, the PR title reads it back): one format, one parser. */
export const sliceHeadLine = (id: string, total: number, slug: string, n: number, title: string): string => n > 0 ? `Slice ${id} of ${total} for ${slug}#${n}: ${title}` : `Part ${id} of ${total} of a split task: ${title}`; // #815: n 0 is a split text task (no issue)
export function parseSliceHead(line: string): { id: string; slug: string; n: number; title: string } | null {
  const m = /^Slice (\S+) of \d+ for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+): (.+)$/.exec(line.trim());
  return m ? { id: m[1]!, slug: m[2]!, n: Number(m[3]), title: m[4]!.trim() } : null;
}
/** MASS-2: a slice run has no issue.json, so `loki issues run` names the epic it belongs to (LOKI_PR_REFS=owner/repo#N).
 *  A slice never closes its epic, so this is always "Refs"; a strict ref or nothing reaches the body. */
export function stackSection(env: NodeJS.ProcessEnv, base: string | undefined, hasIssueLink: boolean, repoDir?: string): string {
  const r = env.LOKI_PR_REFS ?? "";
  const refs = !hasIssueLink && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(r) ? `\nRefs ${r}\n` : "";
  const skip = base && repoDir ? prWorkflowsSkipping(repoDir, base) : [];
  // a fix proposed into another person's branch (LOKI_PR_PROPOSES, `loki address`) goes in first: merged the other way round, that branch ships without it
  if (base && env.LOKI_PR_PROPOSES === "1") return refs + `\nProposed into \`${base}\`: merge this into that branch before the branch itself is merged.\n` + (skip.length ? `\nCI: this repository's pull request workflows (${skip.join(", ")}) do not run for a pull request into \`${base}\`, so this one shows no CI checks.\n` : "");
  const ci = skip.length ? `\nCI: this repository's pull request workflows (${skip.join(", ")}) do not run for a pull request into \`${base}\`, so this one shows no CI checks yet. They run once it targets the default branch: GitHub retargets it when the pull request above merges and its branch is deleted.\n` : "";
  return refs + (base ? `\nStacked on \`${base}\`: review and merge that pull request first.\n` : "") + ci;
}
/** FireLater#21: the .github/workflows files that have a pull_request trigger and whose branch filter excludes `base` (branches without a match, or a
 *  branches-ignore match). Only when EVERY pull_request workflow skips it is the list returned; any workflow that runs, or a file that does not parse, gives []
 *  (no claim). A scalar `branches:` is a one-item list; a pull_request_target workflow counts as one that runs. Globs: ** matches anything, * anything but "/". */
export function prWorkflowsSkipping(repoDir: string, base: string): string[] {
  const glob = (g: string): RegExp => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);
  const hit = (v: unknown): boolean => (typeof v === "string" ? [v] : Array.isArray(v) ? v : []).some((g) => typeof g === "string" && glob(g).test(base));
  const dir = join(repoDir, ".github", "workflows"), skips: string[] = []; let runs = false;
  let files: string[] = []; try { files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort(); } catch { return []; }
  for (const f of files) {
    let doc: unknown; try { doc = Bun.YAML.parse(readFileSync(join(dir, f), "utf8")); } catch { return []; }
    const on = (doc as Record<string, unknown> | null)?.["on"] ?? (doc as Record<string | number, unknown> | null)?.[true as unknown as string];
    const target = on === "pull_request_target" || (Array.isArray(on) && on.includes("pull_request_target")) || (typeof on === "object" && on !== null && !Array.isArray(on) && "pull_request_target" in on);
    if (target) { runs = true; continue; } // pull_request_target workflows also start on pull requests; counted as running, never claimed as skipped
    const has = on === "pull_request" || (Array.isArray(on) && on.includes("pull_request")) || (typeof on === "object" && on !== null && !Array.isArray(on) && "pull_request" in on);
    if (!has) continue;
    const pr = typeof on === "object" && on !== null && !Array.isArray(on) ? (on as Record<string, unknown>)["pull_request"] as Record<string, unknown> | null : null;
    const branches = pr?.["branches"], ignore = pr?.["branches-ignore"];
    if ((branches !== undefined && !hit(branches)) || (branches === undefined && hit(ignore))) skips.push(f); else runs = true;
  }
  return runs ? [] : skips;
}

/** The last check of the receipt on disk: its addendum, "running" while its process lives, else null. An addendum of another run, or of a receipt this run
 *  sealed before it went on, checked another tree and is none. */
export function lastCheckOf(runDir: string, runId: string): LastCheck {
  const add = readReceiptJson(join(runDir, LAST_CHECK_FILE)), sealed = readReceiptJson(join(runDir, "receipt.json"))?.["receipt_sha256"] ?? null;
  return add && add["run_id"] === runId && (add["base_receipt_sha256"] ?? null) === sealed ? add : deepPid(runDir) !== null ? "running" : null;
}
/** The result of a run from what its folder holds now. A pull request opened after the run ended (publishFinished) is the run's: it is then no longer one
 *  that could not be opened. */
export function resultFrom(runDir: string, runId: string, events: readonly EventEnvelope[], last: LastCheck = lastCheckOf(runDir, runId)): RunResult {
  const advice = readAdvice(runDir), published = readPublished(runDir), later = published?.url ?? null;
  const again = published?.recheck, held = typeof again?.["held"] === "string" ? again["held"] : null;
  const r = runResultOf({ runId, events: again ? [...events, { type: "pr.recheck", stage: "pr", data: again }] : events, receipt: readReceiptJson(join(runDir, "receipt.json")), mergeState: readMergeState(runDir), last, facts: { ...(advice ? { advice } : {}), ...(later ? { prExists: true } : {}), ...(held ? { prScopeOk: false, prScopeReason: held } : {}) }, repoDir: resolve(runDir, "../../..") });
  return r.pr_url ? r : { ...r, pr_url: later };
}
/** The outcome event: the result in short, for a reader that has only the log. */
export const outcomeData = (r: RunResult): Record<string, unknown> => ({ label: r.label, ended: r.ended, cause: r.cause, left: r.left.length, next: r.next.say, command: r.next.command, ...(r.unrun ? { unrun: r.unrun } : {}), ...(r.asks_host ? { asks_host: r.asks_host } : {}), ...(r.not_opened ? { not_opened: r.not_opened } : {}) });
/** What a notice about a run carries beside its result (util/slack_events.ts): the repository and the issue. */
export function noticeOf(repoDir: string, runDir: string, result: RunResult): import("./slack_events.ts").SlackFields {
  const started = readEvents(join(runDir, "events.jsonl")).find((e) => e.type === "run.started")?.data, origin = started?.["origin_repo"], issue = started?.["issue_ref"];
  return { result, repo: typeof origin === "string" && origin ? origin : basename(repoDir), ...(typeof issue === "string" && issue ? { issue } : {}) };
}
/** A run's result: the stored one when it is of the run's last end, else worked out from the folder. null: no such run. The one reader for a person's surface. */
export function resultOfRun(runDir: string, runId: string): RunResult | null {
  const events = readEvents(join(runDir, "events.jsonl")); if (!events.length) return null;
  const kept = readRunResult(runDir, runId), end = events.findLast((e) => e.type === "run.completed" || e.type === "run.resumed");
  const r = kept && end?.type === "run.completed" && kept.at === end.ts ? kept : resultFrom(runDir, runId, events);
  return readReceiptJson(join(runDir, "receipt.json")) ? r : withoutReceipt(r);
}
/** A label that says the work is proven stands on the receipt: with receipt.json gone or unreadable the run reads UNCHECKED, as `loki verify` says. */
function withoutReceipt(r: RunResult): RunResult {
  if (!["VERIFIED", "TESTED", "ALREADY_SATISFIED"].includes(r.label)) return r;
  const what = "the receipt of this run is missing or cannot be read";
  return { ...r, label: "UNCHECKED", verdict: "UNCHECKED", done: "nothing is shown as proven without the receipt", left: [{ id: "no-receipt", kind: "no receipt", what, cause: null, raw: what }], who: "you", next: { command: null, say: "Put receipt.json back, or run the task again" } };
}
/** Writes result.json when nothing can change the result any more, and returns the result. Called at the end of a run and at the end of its last check. */
export function settleResult(runDir: string, runId: string): RunResult | null {
  const events = readEvents(join(runDir, "events.jsonl")); if (!events.length) return null;
  const last = lastCheckOf(runDir, runId), r = resultFrom(runDir, runId, events, last); if (last !== "running") writeRunResult(runDir, r);
  return r;
}
// E-59: every token field the provider reported, cache included (E-50 found "1k shown for 372k used" when this summed only input+output). The sole place tokens are computed for the Cost line.
export function summaryTokens(f: Folded, sawCost: boolean): number | null {
  return sawCost ? f.cost.inputTokens + f.cost.outputTokens + f.cost.cacheReadTokens + f.cost.cacheCreationTokens : null;
}
/** Summary cache fields from the cost events: tokens times the input minus cache-read price delta; null (printed "cache not measured") unless every cost event carried the key, and for a tampered log. */
export function summaryCache(events: ReturnType<typeof readEvents>, tampered: boolean): { cacheReadTokens: number | null; cacheSavedUsd: number | null } {
  const cs = tampered ? null : cacheSavings(events.filter((e) => e.type === "cost").map((e) => ({ model: typeof e.data.model === "string" ? e.data.model : undefined, cache_read_tokens: typeof e.data.cache_read_tokens === "number" ? e.data.cache_read_tokens : undefined })));
  return { cacheReadTokens: cs ? cs.readTokens : null, cacheSavedUsd: cs ? cs.savedUsd : null };
}

/** A run that ends FAILED before (or without) a model call still leaves one verifiable record: the same receipt hash, signature, receipt.sealed and signed log.sealed lines the seal stage uses, over a run.started / run.completed log, with the refusal reason in not_proven. */
export interface RefusalSeal { repoDir: string; task: string; reason: string; detail?: readonly string[]; provider?: string }
export async function sealRefusal(o: RefusalSeal): Promise<{ runId: string; receiptPath: string } | null> {
  try {
    const clean = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 500);
    const [{ SupervisorLog }, seal, signer, { atomicWriteText }, { githubRepoFromUrl }] = await Promise.all([import("../engine10/supervisor.ts"), import("../engine10/stages/seal.ts"), import("./receipt_signer.ts"), import("./atomic.ts"), import("./engine_origin.ts")]);
    const runId = `e10-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${Math.random().toString(16).slice(2, 6)}`;
    const runDir = join(o.repoDir, ".loki", "runs", runId), provider = o.provider ?? "claude", repo = githubRepoFromUrl(readOriginUrl(o.repoDir));
    mkdirSync(runDir, { recursive: true });
    const log = new SupervisorLog(join(o.repoDir, eventsRelPath(runId)), runId);
    log.append("run.started", null, { task_source: "text", provider, refused: true, origin_repo: repo });
    const git = (a: string[]): string => { try { return safeGit(o.repoDir, a).trim(); } catch { return ""; } };
    const head = git(["rev-parse", "--verify", "--quiet", "HEAD"]), tree = head ? git(["rev-parse", `${head}^{tree}`]) : "";
    const notProven = [clean(o.reason), ...(o.detail ?? []).map(clean).filter(Boolean), "cost not measured (refusal receipt)"];
    const body: Omit<import("../engine10/types.ts").Receipt, "receipt_sha256" | "verification"> = {
      schema: "loki.v10.receipt/1", run_id: runId, task: { source: "text", sha256: seal.sha256(o.task) }, repo: repo ?? "", base_sha: head, head_sha: head, tree, diff_sha256: seal.sha256(""),
      wall: { files: [], passed: null }, checks: [], not_proven: notProven, verdict: "FAILED", label_definition_version: LABEL_DEFINITION_VERSION, evidence: [],
      cost: { usd: null, input_tokens: 0, output_tokens: 0, measured_sessions: 0, total_sessions: 0, partial_usd: 0 },
      time: { wall_s: 0, stages: {} }, provider, model: "", resumed: false,
      ...(await import("./statement_blocks.ts")).statementBlocks({ provider, model: "", external: false, refused: true, events: [], wallRan: false, lineMappingModel: null }), // #916: every receipt this release writes carries the blocks
      events_sha256: seal.sha256(readFileSync(log.path)), log_seal: true, toolchain: signer.collectToolchain(),
    };
    let hash = seal.receiptSha256(body);
    const sig = signer.signReceipt(runId, hash);
    if (!sig.jwt) { body.not_proven = [...notProven, seal.SIGNING_UNAVAILABLE]; hash = seal.receiptSha256(body); }
    const receipt = { ...body, receipt_sha256: hash, verification: { jwt: sig.jwt, kid: sig.kid } };
    const receiptPath = join(runDir, "receipt.json");
    atomicWriteText(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
    atomicWriteText(join(runDir, "receipt.md"), seal.renderReceiptMd(receipt));
    log.append("receipt.sealed", "seal", { path: receiptPath, receipt_sha256: hash, signed: sig.jwt !== null, kid: sig.kid, verdict: "FAILED", not_proven: receipt.not_proven, held_by: [] });
    log.append("run.completed", null, { verdict: "FAILED", pr_url: null, not_proven: receipt.not_proven, cost_usd: null, wall_s: 0 });
    log.sealLog();
    return { runId, receiptPath };
  } catch { return null; }
}
