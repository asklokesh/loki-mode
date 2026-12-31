// loki improve: one record per run, computed when someone reads it (never stored), from the records Loki already writes: the run's events,
// its receipt (only when the seal recomputes) and what the improvement loop applied. New file: no module reads events, receipt and applied
// records as one run record. Reads and advises only: nothing here writes to a run folder, a receipt, an event log or a label.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { reviewerFlags, ruleMode, type RuleMode } from "../engine10/closure.ts";
import { readEvents, runCostUsd } from "../engine10/events.ts";
import { currentAttempt, usageLimitOfRun } from "../engine10/output.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import type { RunFacts } from "../measures/stages.ts";
import { LEGACY_BRANCHES_DIR, runsRoot } from "../commands/run_status.ts";
import { repoName } from "../e10ext/repomemory.ts";
import { isStrayRun, repoRuns, storeDir } from "../util/repo_record.ts";
import { modelRank } from "../runner/model_rank.ts";
import { receiptSealIntact } from "../runner/router/history_store.ts";
import { homeLokiDir } from "../util/paths.ts";
import { deriveRunLessons, RECURRING } from "../util/pr_lessons.ts"; // used inside function bodies only: LOOP makes pr_lessons.ts import this module back
import { runOwnerAlive } from "../util/run_pid.ts";
import { isDiscarded } from "../util/run_outputs.ts";
import { blameRun, blameKey, holdKindsOf, shortKey, BLAME_RULES_V, type Blame, type BlameLayer } from "./blame.ts";

export type RunKind = "user" | "eval" | "test" | "unknown";   // unknown: no stamp (every run made before this version)
export type SkipReason = "no_event_log" | "running" | "cancelled" | "refused" | "discarded" | "unreadable";
export type CandidateKind = "lesson" | "setup_fact" | "route_raise";
export interface AppliedItem { id: string; kind: CandidateKind; mode: "observe" | "applied" | "user" }   // observe: it matched and nothing was injected. applied: the loop put the line in the brief. user: the line was in the brief because LOKI_PR_LESSONS=1 put it there
export interface ImproveRecord {
  v: 1;
  run_id: string;
  at: string | null;              // ts of run.completed, else of the last event
  status: "ok" | "blamed" | "skipped";
  skip: SkipReason | null;        // set only when status is "skipped"
  verdict: string | null;         // receipt verdict, else run.completed verdict
  finished: boolean;              // run.completed exists in the current attempt
  sealed: boolean;                // receipt.json parsed and its receipt_sha256 recomputes (history_store.ts receiptSealIntact)
  run_kind: RunKind;              // run.started.run_kind; "unknown" when the field is absent
  task_source: string | null;
  task_sha256: string | null;     // intake stage.completed, else receipt.task.sha256
  provider: string | null;
  model: string | null;           // receipt.model, else run.started.model; may be a label, not an id
  loki_version: string | null;    // receipt.loki_version only
  base_sha: string | null;
  head_sha: string | null;
  cost_usd: number | null;        // null means not measured, never 0 (events.ts runCostUsd)
  wall_s: number | null;
  sessions: number;
  fix_rounds: number;
  blame: Blame | null;            // set only when status is "blamed"
  hold_kinds: string[];           // the kinds B11 and B12 resolved, in record order: from held_by when the receipt has it, else from openItems
  findings: { key: string; text: string }[];   // reviewer lines (closure.ts reviewerFlags); key = first 12 hex of sha256(text)
  applied: AppliedItem[];         // what the loop applied or would have applied in this run
  events_sha256: string | null;
  receipt_sha256: string | null;
  trust?: Trust;                  // attached by a command (improve_causes.ts factsOf), never by recordOf, which runs at every run end
  facts?: RunFacts;
}
/** sealed: the log's end is sealed and nothing disagrees. live: no seal yet, shown as provisional and never joined. broken: every fact reads unknown. */
export type Trust = "sealed" | "live" | "broken";
/** One run folder as read from disk. `unreadable` (additive) is set when the events file exists and could not be read or parsed (over the size cap, an I/O error, no parseable line). */
export interface RunInput { run_id: string; events: EventEnvelope[]; receipt: Record<string, unknown> | null; applied: AppliedItem[]; alive: boolean; discarded: boolean; unreadable?: boolean }

/** The loop's default mode. Flipping it is one constant after a scored run (the plan, section 3). */
export const LOOP_DEFAULT: RuleMode = "observe";
/** An events file over this size is not parsed; that run is skipped as unreadable. */
export const EVENTS_MAX_BYTES = 16 * 1024 * 1024;

const intEnv = (env: NodeJS.ProcessEnv, name: string, dflt: number, min: number): number => { const raw = (env[name] ?? "").trim(), n = Number(raw); return raw !== "" && Number.isInteger(n) && n >= min ? n : dflt; };
/** LOKI_IMPROVE_WINDOW (default 30): newest run folders read. */
export const improveWindow = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env, "LOKI_IMPROVE_WINDOW", 30, 1);
/** LOKI_IMPROVE_MIN_OBSERVE (default 3): later runs a candidate must reach before it can be ready. */
export const improveMinObserve = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env, "LOKI_IMPROVE_MIN_OBSERVE", 3, 1);
/** LOKI_IMPROVE_MIN_TRIAL (default 5): applied runs before keep or rollback. */
export const improveMinTrial = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env, "LOKI_IMPROVE_MIN_TRIAL", 5, 1);
/** LOKI_IMPROVE_MAX_OPEN (default 5): candidates in observe or ready at one time, per repository. */
export const improveMaxOpen = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env, "LOKI_IMPROVE_MAX_OPEN", 5, 1);
/** LOKI_IMPROVE_MIN_LABELS (default 10): marks before a rate is printed. */
export const improveMinLabels = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env, "LOKI_IMPROVE_MIN_LABELS", 10, 1);

type Data = Record<string, unknown>;
const isObj = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const APPLIED_KINDS = new Set(["lesson", "setup_fact", "route_raise"]), APPLIED_MODES = new Set(["observe", "applied", "user"]);

/** The applied records of one run: `<runDir>/lessons-injected.json` field `improve` (kind lesson). Anything malformed gives []. */
function readApplied(runDir: string): AppliedItem[] {
  try {
    const j = JSON.parse(readFileSync(join(runDir, "lessons-injected.json"), "utf8")) as unknown;
    if (!isObj(j) || !Array.isArray(j["improve"])) return [];
    return (j["improve"] as unknown[]).filter(isObj).filter((x) => typeof x["id"] === "string" && APPLIED_MODES.has(String(x["mode"]))).map((x) => ({ id: String(x["id"]), kind: APPLIED_KINDS.has(String(x["kind"])) ? (x["kind"] as AppliedItem["kind"]) : "lesson", mode: x["mode"] as AppliedItem["mode"] }));
  } catch { return []; }
}

/** One run folder read from disk. Never throws: a missing, oversized or corrupt file gives an empty part. */
export function readRunDir(runsDir: string, runId: string): RunInput {
  const runDir = join(runsDir, runId), out: RunInput = { run_id: runId, events: [], receipt: null, applied: [], alive: false, discarded: false };
  try {
    const p = join(runDir, "events.jsonl");
    if (existsSync(p)) {
      const size = statSync(p).size;
      if (size > EVENTS_MAX_BYTES) out.unreadable = true;
      else if (size > 0) { out.events = readEvents(p); if (!out.events.length) out.unreadable = true; }
    }
  } catch { out.events = []; out.unreadable = true; }
  try { const j = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as unknown; out.receipt = isObj(j) ? j : null; } catch { out.receipt = null; }
  out.applied = readApplied(runDir);
  try { out.alive = runOwnerAlive(runDir); } catch { out.alive = false; }
  try { out.discarded = isDiscarded(runsDir, runId); } catch { out.discarded = false; }
  return out;
}

const RUN_KINDS = new Set<RunKind>(["user", "eval", "test"]);
/** The record of one run. Pure: same input, same record. */
export function recordOf(input: RunInput): ImproveRecord {
  const events = input.events, attempt = currentAttempt(events), sealed = input.receipt !== null && receiptSealIntact(input.receipt), rc = sealed ? input.receipt : null;
  const started = events.findLast((e) => e.type === "run.started"), completed = attempt.findLast((e) => e.type === "run.completed");
  const intake = events.findLast((e) => e.type === "stage.completed" && e.stage === "intake"), task = isObj(rc?.["task"]) ? (rc!["task"] as Data) : null;
  const verdict = str(rc?.["verdict"]) ?? str(completed?.data["verdict"]);
  const at = completed?.ts ?? events.at(-1)?.ts ?? null;
  const kind = str(started?.data["run_kind"]);
  const costs = events.filter((e) => e.type === "cost"), unmetered = costs.length > 0 && costs.every((e) => e.data["source"] === "cli-invoker-unmetered");
  const notProven = rc ? rc["not_proven"] : (attempt.findLast((e) => e.type === "receipt.sealed")?.data["not_proven"] ?? completed?.data["not_proven"]);
  const findings = reviewerFlags(Array.isArray(notProven) ? notProven : []).map((text) => ({ key: shortKey(text), text }));
  const skip: SkipReason | null = !events.length ? (input.unreadable ? "unreadable" : "no_event_log")
    : input.discarded ? "discarded"
    : started?.data["refused"] === true ? "refused"
    : !completed && input.alive ? "running"
    : completed && !!completed.data["cancelled"] && !usageLimitOfRun(events) && completed.data["paused"] !== "usage_limit" ? "cancelled"
    : null;
  const tampered = attempt.some((e) => e.type === "tamper.detected"); // output.ts outcomeOf: a run whose event log was changed is never VERIFIED, whatever it recorded
  const good = (verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED") && !tampered;
  const status: ImproveRecord["status"] = skip ? "skipped" : good ? "ok" : "blamed";
  const lastSeal = events.findLast((e) => e.type === "log.sealed");
  return {
    v: 1,
    run_id: input.run_id,
    at,
    status,
    skip,
    verdict,
    finished: !!completed,
    sealed,
    run_kind: kind && RUN_KINDS.has(kind as RunKind) ? (kind as RunKind) : "unknown",
    task_source: str(started?.data["task_source"]) ?? str(intake?.data["source"]) ?? str(task?.["source"]),
    task_sha256: str(intake?.data["task_sha256"]) ?? str(task?.["sha256"]),
    provider: str(rc?.["provider"]) ?? str(started?.data["provider"]),
    model: str(rc?.["model"]) ?? str(started?.data["model"]),
    loki_version: str(rc?.["loki_version"]),
    base_sha: str(rc?.["base_sha"]) ?? str(intake?.data["base_sha"]),
    head_sha: str(rc?.["head_sha"]),
    cost_usd: ((done) => !tampered && typeof done === "number" && Number.isFinite(done) && done >= 0 ? done : costs.length === 0 || unmetered ? null : runCostUsd(events, tampered))(completed?.data["cost_usd"]), // #760 (d): a finished run reads the total run.completed recorded (stage plus child sessions), as the dashboard has since 11.209.0; else the stage events
    wall_s: num(completed?.data["wall_s"]),
    sessions: events.filter((e) => e.type === "session.started").length,
    fix_rounds: events.filter((e) => e.type === "stage.started" && e.stage === "fix").length,
    blame: status === "blamed" ? blameRun(events, rc) : null,
    hold_kinds: status === "blamed" ? holdKindsOf(events, rc) : [],
    findings,
    applied: input.applied,
    events_sha256: str(lastSeal?.data["events_sha256"]),
    receipt_sha256: sealed ? str(input.receipt!["receipt_sha256"]) : null,
  };
}

/** Every run of a repository, wherever it worked, oldest first. A folder one run's session wrote under another run's id is left out. */
export const runsHere = (repoDir: string, env: NodeJS.ProcessEnv = process.env): { id: string; dir: string }[] => repoRuns(repoDir, dirname(runsRoot(env, repoDir)), env).filter((r) => r.id !== LEGACY_BRANCHES_DIR && !isStrayRun(r.dir));
/** The records of the newest run folders of a repository, newest first. Never throws. `since` keeps runs whose `at` is at or after it (a run with no time is kept). */
export function recordsFor(repoDir: string, o: { limit?: number; since?: string | null } = {}): ImproveRecord[] {
  const limit = o.limit ?? improveWindow(), out: ImproveRecord[] = [];
  for (const { id, dir } of runsHere(repoDir).slice(-limit).reverse()) {
    let r: ImproveRecord;
    try { r = recordOf(readRunDir(dirname(dir), id)); } catch { r = recordOf({ run_id: id, events: [], receipt: null, applied: [], alive: false, discarded: false, unreadable: true }); }
    if (o.since && r.at !== null && r.at < o.since) continue;
    out.push(r);
  }
  return out;
}

/** The loop, marks and export settings of one repository on this machine: the repository record's improve/ (util/repo_record.ts, shared by every
 *  clone) when the record has it, else the legacy ~/.loki/improve/<sha256 of repomemory.ts repoName(repoDir)>. */
export const improveDir = (repoDir: string): string => storeDir(repoDir, "improve", join(homeLokiDir(), "improve", createHash("sha256").update(repoName(repoDir)).digest("hex")));

export type FixPlace = "brief_or_lesson" | "tool_or_setup" | "route" | "loki_bug" | "training_data" | "users_task" | "not_known";
/** A model name that runner/model_rank.ts knows (a family it ranks), not a label such as "claude (provider default)". */
const rankedModel = (m: string | null): m is string => m !== null && !/[\s()]/.test(m) && modelRank(m) < modelRank("not-a-known-model-id");
/** Where a group of runs gets fixed (the plan's table in 2.4). Pure: `topRank` is the rank of the strongest model a run may move to, computed by the caller. */
export function fixPlaceOf(g: { layer: BlameLayer; models: readonly (string | null)[]; hasRunLesson: boolean; topRank: number }): FixPlace {
  switch (g.layer) {
    case "task": return "users_task";
    case "harness": return "loki_bug";
    case "routing": return "route";
    case "tool": case "environment": return "tool_or_setup";
    case "unknown": return "not_known";
    case "model":
      if (g.models.length > 0 && g.models.every((m) => rankedModel(m) && modelRank(m) >= g.topRank)) return "training_data";
      return g.hasRunLesson ? "brief_or_lesson" : "route";
  }
}

/** The run-lesson ids one run's events teach (pr_lessons.ts deriveRunLessons, RECURRING categories only), as the lesson store names them. */
export function runLessonIdsOf(repoDir: string, events: readonly EventEnvelope[]): string[] {
  try {
    return [...new Set(deriveRunLessons(events, repoDir).filter((m) => RECURRING.has(m.category)).map((m) => `run-${createHash("sha256").update(`${m.category}\0${m.key}`).digest("hex").slice(0, 12)}`))];
  } catch { return []; }
}

/** ~/.loki/improve/switch.json: the one switch `loki improve loop off|observe|enforce` writes. */
export const switchPath = (): string => join(homeLokiDir(), "improve", "switch.json");
/** The loop mode: LOKI_IMPROVE_LOOP (closure.ts ruleMode) when it is set, else the switch file, else LOOP_DEFAULT. */
export function loopMode(env: NodeJS.ProcessEnv = process.env): RuleMode {
  if ((env["LOKI_IMPROVE_LOOP"] ?? "").trim() !== "") return ruleMode("LOKI_IMPROVE_LOOP", LOOP_DEFAULT, env);
  try {
    const j = JSON.parse(readFileSync(switchPath(), "utf8")) as unknown, m = isObj(j) ? j["mode"] : null;
    if (m === "off" || m === "observe" || m === "enforce") return m;
  } catch { /* no switch file: the default */ }
  return LOOP_DEFAULT;
}

export interface Mark { v: 1; at: string; run_id: string; target: "blame" | "finding"; key: string; mark: "right" | "wrong"; rules_v: number; layer: BlameLayer | null; note: string | null }   // one line of labels.jsonl. The shape lives here because DATA writes it and CORE reads it
// blame key: rule + ":" + cause of the primary step (blame.ts blameKey). finding key: ImproveRecord.findings[].key.
export const marksPath = (repoDir: string): string => join(improveDir(repoDir), "labels.jsonl");
/** Run ids whose newest blame mark is "wrong" and still about the blame the run has now. An out-of-date mark excludes nothing. Never throws; a missing file is the empty set. */
export function wrongBlameRuns(repoDir: string, current: ReadonlyMap<string, string>): Set<string> {
  const newest = new Map<string, Mark>();
  let raw = "";
  try { raw = readFileSync(marksPath(repoDir), "utf8"); } catch { return new Set(); }
  for (const line of raw.split("\n")) {
    try {
      const m = JSON.parse(line) as Mark;
      if (!isObj(m) || m.target !== "blame" || typeof m.run_id !== "string" || (m.mark !== "right" && m.mark !== "wrong")) continue;
      newest.set(m.run_id, m); // append only: a later line is newer
    } catch { /* a torn line */ }
  }
  const out = new Set<string>();
  for (const [run, m] of newest) if (m.mark === "wrong" && m.rules_v === BLAME_RULES_V && current.has(run) && m.key === current.get(run)) out.add(run);
  return out;
}
/** The blame key of a record, or null when it has no blame. */
export const recordBlameKey = (r: ImproveRecord): string | null => (r.blame ? blameKey(r.blame) : null);

export type LaneMain = (argv: readonly string[]) => Promise<number>;    // the one signature of runCauses, runLoop, runMark, runAgreement, runExport; commands/improve.ts awaits it
