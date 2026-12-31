// Loki 10 engine shared contract (docs/v10/ENGINE.md). Every engine module codes against these types; siblings are injected through RunContext so each module can be unit-tested with fakes.
import type { SessionTier } from "../runner/types.ts";
export type Obj = Record<string, unknown>;
export type StageName = "intake" | "plan" | "wall" | "implement" | "prove" | "verify" | "fix" | "commit" | "seal" | "pr" | "deep";
export const STAGE_BUDGETS: Readonly<Record<StageName, { targetS: number | null; limitS: number }>> = {
  intake: { targetS: 15, limitS: 60 },
  plan: { targetS: 45, limitS: 90 },
  wall: { targetS: 45, limitS: 90 },
  implement: { targetS: 180, limitS: 480 }, // 1800 when deep
  prove: { targetS: 300, limitS: 3600 }, // Q1 PROVE (stages/prove.ts): issue runs on claude only, never in FLOW; the machine sizes it (LOKI_E10_PROVE_BUDGET_S, default 600, within the run time left)
  verify: { targetS: 60, limitS: 120 },
  fix: { targetS: 90, limitS: 180 },
  commit: { targetS: 5, limitS: 30 }, // not in the ENGINE.md table; engine-chosen placeholder
  seal: { targetS: 15, limitS: 60 },
  pr: { targetS: 15, limitS: 60 },
  deep: { targetS: null, limitS: 2700 }, // target unbounded (null means unknown, never 0); limit 45 min (ENGINE.md section 4)
};
export const DEFAULT_CAP_S = 900;
export const DEEP_CAP_S = 2700;
/** NO-DEFAULT-BUDGET: a --deep run's cap: 2700 s only with LOKI_E10_DEFAULT_BUDGETS=1; otherwise none unless the user sets a time limit. */
export const deepCapS = (env: NodeJS.ProcessEnv = process.env): number => (defaultBudgetsOn(env) ? DEEP_CAP_S : Infinity);
/** NO-DEFAULT-BUDGET (founder 2026-11-18, "if a user has to, then he will, make it optional"): Loki sets no time, round, turn or test-count budget by default.
 *  A run ends when it is done or makes no progress (NO_PROGRESS_ROUNDS, SILENCE_KILL_S, LOOP_KILL_S, HANG_SILENCE_S below). A user time limit (LOKI_E10_CAP_S,
 *  loki.yaml budgets.run_cap_s, LOKI_RUN_DEADLINE_S or `loki start --max-time`) restores every budget exactly as before, and so does LOKI_E10_DEFAULT_BUDGETS=1
 *  (the control arm). Inside the worker "no limit" is capS = Infinity; a timer is never armed with it (util/run_cap.ts armTimer: Bun fires a delay over 2^31-1 ms at once). */
/** #827: the largest prompt or brief carried as one argv or environment string (bytes); a bigger one goes on stdin (the claude CLI) or in a file (the
 *  session child). Linux caps one such string at 131072 bytes. */
export const ARGV_PROMPT_MAX = 100_000;
export const defaultBudgetsOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_DEFAULT_BUDGETS"] ?? "").trim());
/** True when this process runs with budgets: the control knob, or LOKI_E10_CAP_S set at all (the supervisor sets it from every user time limit, and only then).
 *  A set but unusable value fails closed: budgets stay on and the cap falls back to DEFAULT_CAP_S with a warning, as before. */
export const budgetsOn = (env: NodeJS.ProcessEnv = process.env): boolean => defaultBudgetsOn(env) || (env["LOKI_E10_CAP_S"] ?? "").trim() !== "";
/** A run cap that means "no time limit". */
export const unlimited = (capS: number | undefined): boolean => capS !== undefined && !Number.isFinite(capS);
const posEnv = (raw: string | undefined, dflt: number): number => { const n = Number((raw ?? "").trim()); return (raw ?? "").trim() !== "" && Number.isFinite(n) && n > 0 ? n : dflt; };
/** No-progress stop: a loop (fix rounds, proof re-runs, S1b continues) ends after this many rounds in a row without progress (LOKI_E10_NO_PROGRESS_ROUNDS). */
export const NO_PROGRESS_ROUNDS = 2;
export const noProgressRounds = (env: NodeJS.ProcessEnv = process.env): number => Math.floor(posEnv(env["LOKI_E10_NO_PROGRESS_ROUNDS"], NO_PROGRESS_ROUNDS));
/** A session (or a test command) with no new output and no tree change for this long is stuck and is ended (LOKI_E10_STALL_KILL_S keeps its meaning). */
export const SILENCE_KILL_S = 1800;
/** A session that streams output but changes neither the tree nor its outcome for this long is looping and is ended (LOKI_E10_LOOP_KILL_S). */
export const LOOP_KILL_S = 3600;
export const loopKillS = (env: NodeJS.ProcessEnv = process.env): number => posEnv(env["LOKI_E10_LOOP_KILL_S"], LOOP_KILL_S);
/** A test or check command with no time limit is stopped after this long with no output byte (LOKI_E10_CMD_SILENCE_S). */
export const cmdSilenceS = (env: NodeJS.ProcessEnv = process.env): number => posEnv(env["LOKI_E10_CMD_SILENCE_S"], SILENCE_KILL_S);
/** The supervisor ends a worker that sent no event for this long while running no process of its own (LOKI_E10_HANG_SILENCE_S). */
export const HANG_SILENCE_S = 1800;
/** How long Loki looks at a command that prints nothing before it may call it hung (LOKI_E10_HANG_WATCH_S). It is how long Loki watches, never a limit: a command that works is left alone at any age. */
export const hangWatchS = (env: NodeJS.ProcessEnv = process.env): number => posEnv(env["LOKI_E10_HANG_WATCH_S"], 120);
/** How often Loki reads the process table while it watches (LOKI_E10_HANG_SAMPLE_S, seconds). */
export const hangSampleS = (env: NodeJS.ProcessEnv = process.env): number => posEnv(env["LOKI_E10_HANG_SAMPLE_S"], 10);
export const hangSilenceS = (env: NodeJS.ProcessEnv = process.env): number => posEnv(env["LOKI_E10_HANG_SILENCE_S"], HANG_SILENCE_S);
/** A stage or helper budget: the user's value when set, else `dflt` with budgets on, else no limit (Infinity). */
export const budgetS = (raw: string | undefined, dflt: number, env: NodeJS.ProcessEnv = process.env): number => { const n = Number((raw ?? "").trim()); return (raw ?? "").trim() !== "" && Number.isFinite(n) && n > 0 ? n : budgetsOn(env) ? dflt : Infinity; };
/** The largest delay a timer takes: Bun and Node fire any longer delay (and Infinity) after 1 ms (measured on Bun 1.3.13). */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** setTimeout for a delay that can be "no limit": a non-finite or negative-infinite delay arms nothing, a delay past MAX_TIMER_MS is re-armed in steps.
 *  clear() is safe to call any number of times. unref: the timer never holds the process open. */
export function armTimer(fn: () => void, ms: number, o: { unref?: boolean } = {}): { clear: () => void } {
  let t: ReturnType<typeof setTimeout> | null = null, done = false;
  if (!Number.isFinite(ms) && ms > 0) return { clear: () => {} };
  const due = Date.now() + Math.max(0, Number.isFinite(ms) ? ms : 0);
  const arm = (): void => { const left = due - Date.now(); t = setTimeout(() => { if (done) return; if (due - Date.now() > 0 && left > MAX_TIMER_MS) arm(); else { done = true; fn(); } }, Math.min(Math.max(0, left), MAX_TIMER_MS)); if (o.unref) (t as { unref?: () => void }).unref?.(); };
  arm();
  return { clear: () => { done = true; if (t) clearTimeout(t); } };
}
/** RELEASE A ASK ONCE: timers that stop while a person is answering. timer() is armTimer whose remaining time is frozen during hold(); hold(wait) runs
 *  wait with every live timer stopped, then arms each again with what it had left and calls onHeld with the milliseconds held. A hold inside a hold is one hold. */
export function clockHold(onHeld: (heldMs: number) => void = () => {}): { timer: (fn: () => void, ms: number) => { clear: () => void }; hold: <T>(wait: () => Promise<T>) => Promise<T> } {
  const live = new Set<{ pause: () => void; resume: () => void }>(); let holding = false;
  const timer = (fn: () => void, ms: number): { clear: () => void } => {
    const fire = (): void => { live.delete(h); fn(); }; // a fired timer leaves the live set, so a later hold never arms it again
    let due = Date.now() + ms, left = ms, t = armTimer(fire, ms);
    const h = { pause: (): void => { t.clear(); left = due - Date.now(); }, resume: (): void => { due = Date.now() + left; t = armTimer(fire, Math.max(0, left)); } };
    live.add(h); if (holding) h.pause();
    return { clear: (): void => { t.clear(); live.delete(h); } };
  };
  const hold = async <T>(wait: () => Promise<T>): Promise<T> => {
    if (holding) return wait();
    const t0 = Date.now(); holding = true; for (const h of live) h.pause();
    try { return await wait(); } finally { holding = false; for (const h of live) h.resume(); onHeld(Date.now() - t0); }
  };
  return { timer, hold };
}
const warnedCap = new Set<string>();
/** Warn once per source+value on stderr that a set cap is unusable and the default applies. Never loosens the cap. */
export function warnBadCap(source: string, raw: string): void {
  const key = `${source}=${raw}`;
  if (warnedCap.has(key)) return; warnedCap.add(key);
  process.stderr.write(`loki: ignoring invalid ${source}="${raw}" (need a number > 0); using the default cap of ${DEFAULT_CAP_S}s\n`);
}
/** LOKI_E10_CAP_S as a usable cap: finite and positive, else null ("Infinity", NaN, 0, negatives are rejected). A set but unusable value warns once on stderr; unset or blank is silent. */
export function envCapS(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw); if (Number.isFinite(n) && n > 0) return n;
  warnBadCap("LOKI_E10_CAP_S", raw); return null;
}
export const BACKSTOP_GRACE_S = 30;
export function backstopS(capS: number, graceS: number = BACKSTOP_GRACE_S): number { return capS - Math.min(graceS, capS / 30); } // supervisor.ts's backstop; machine.ts's soft cap stays under it
export const DEEP_IMPLEMENT_LIMIT_S = 1800; // ENGINE.md section 4: 480s, 1800s with --deep
export const MAX_FIX_ROUNDS = 2;
/** NOT PROVEN line for a verify stopped before every selected check ran; it caps the verdict below VERIFIED. */
export const VERIFY_STOPPED_NOTE = { limit: "verify stopped at its time limit before all checks ran", cap: "verify stopped at the run time cap before all checks ran" } as const;
export const EVENT_TYPES = [
  "run.started", "run.resumed", "stage.started", "stage.completed", "stage.failed", "stage.skipped",
  "heartbeat", "session.started", "session.ended", "session.stalled", "session.looping", "session.waiting", "person.waited", "cost", "budget", "wall.sealed", "wall.reauthor", "wall.arbitrated",
  "tests.restored", "test.result", "test.scoped_out", "test.skipped_on_base", "fix.round", "already.read", "already.vetoed", "spec.conflict",
  "session.group_reaped",
  "app.started", // the project's own app, started to look at its pages: pgid, so a hard stop of the run ends it. No model session
  "network.allowed", // a host a person allowed in the Hub for this repository, once in a run: host, by, until, grant
  "package.asked", // a new npm package a container session wanted, and what the goal's grants said: session_id, target, allowed, grant or why
  "escalated", "cap.hit", "cap.sized", "tamper.detected", "receipt.sealed", "pr.opened",
  "proof.rerun", "proof.base", "proof.relevance", "proof.search", "proof.kept", "proof.author", "reading.order", "estate.reach", "review.since", "review.moved", "pr.findings", "pr.recheck", "acceptance.round", "review.early", "review.cost", "review.discarded", "judge", "repo.card", "knowledge.pack", "knowledge.folder", "rungs", "seal.steps", "verify.steps", "deep.started", "deep.completed", "receipt.addendum", "run.completed", "engine.ended" /* the engine process ended with no receipt: why */, "log.sealed", "variant", "route", "route.escalated", "provider.failover", "project_model.fallback", "intent.revised", "steer.discarded", "cancel_requested", "cancel_effective", "loop.repeat", "next.decided" /* fix_in_run.ts NextDecision: what the run does after a check that did not pass, and who decided */, "deps.install", "scaffold.applied", "watchdog.silent", "attempts.selected", "nrd.completed", "s1b.resumed", "env.card", "scratch.cleanup", "prove.started", "prove.ask", "prove.completed", "contract.frozen", "product.run", "test.weakening", "drift.report", "issue.preflight",
  "policy.decided", "approval.recorded", "deploy.recorded", "change.linked",
  "standards.brief", "standards.check", "standards.checked", // D1 standards packs: reported only (STANDARDS_EVENT_REQUIRED below)
  "receipt.unsigned", // pr stage: the receipt comment carries no signed envelope; data.reason says why
  "step" /* one local command or wait of a second or more: step, at (when it began), seconds */, "work.step", "item.settled", "spend.now", "outcome", "model.call", "act.intent", "act.result", // WorkEventDataOf below
] as const;
/** What the pull request stage says for the run's log beside its scan. It runs in the supervisor, which appends these; pr.opened comes from the outcome, never from here. */
export const PR_STAGE_EVENTS: ReadonlySet<string> = new Set(["act.intent", "act.result", "judge", "reading.order", "pr.findings", "pr.recheck", "estate.reach"]);
export type EventType = (typeof EVENT_TYPES)[number];
/* THE WORK EVENTS. The supervisor writes work.step and outcome (a worker's copy is dropped); the worker writes item.settled and spend.now. All four go in
 * before the run's last log.sealed, and none carries a `verdict` key: after a seal, a verdict-bearing line marks the run as tampered. */
/** work.step: what this start decided on the work record (util/work_record.ts nextStep), once, before any spend. usd: what the work cost before this run. */
export interface WorkStepData { work_id: string; step: import("../util/work_record.ts").NextStep["kind"]; say: string; attempts: number; usd: number | null }
/** item.settled: one open item closed or shown to stay, by a check that ran (key names it) or by a person. */
export interface ItemSettledData { item: string; what: string; by: "check" | "person"; settled: boolean; key?: import("../util/check_result.ts").CheckKey | null }
/** spend.now: dollars so far, with each heartbeat. usd null: not measured yet, never 0. quoted_usd: the top of the quote the start gave, null when it gave none. */
export interface SpendNowData { usd: number | null; quoted_usd: number | null; sessions: number }
/** outcome: the RunResult in short, for readers that have only the log. */
export interface OutcomeData { label: string; ended: import("./hold_labels.ts").RunEnded; cause: import("./hold_labels.ts").Cause | null; left: number; next: string; command: string | null }
export interface WorkEventDataOf { "work.step": WorkStepData; "item.settled": ItemSettledData; "spend.now": SpendNowData; "outcome": OutcomeData }

/* CHANGE GRAPH (A1): the four event types that record what is not a run. This block is the one definition of their data; every emitter builds
 * exactly these shapes and appends through events.ts recordChangeEvent, which never throws (a bad shape is reported on stderr and dropped).
 * Rules every emitter follows:
 *  - The Change of an event is data.change_id when present, else the change_id of the run whose log holds it (run.started data.change_id, else
 *    the run id). A change id matches CHANGE_ID_RE: 1 to 128 of A-Z a-z 0-9 . _ : - (it is a URL path segment).
 *  - Only the supervisor writes these types into a run's log (they are supervisor-only: a worker's copy is dropped).
 *  - Never append to a run's log after its log.sealed: `loki verify` then reads the log as TAMPERED. A fact that comes after the run (a deploy,
 *    a later approval) goes in a change stream: an events.jsonl whose run id starts with CHANGE_STREAM_PREFIX, that holds no run.started, and
 *    whose every event of these types carries data.change_id (required there). The Control Plane makes no runs row for a change stream.
 *  - Never put a `verdict` key in these events: after a seal, a verdict-bearing line marks the run as tampered.
 *  - Validation checks only that the required keys are non-empty strings; extra keys are kept and other lanes may add them. Values named
 *    "e.g." below are the ones the Control Plane reads; others are stored and shown as given. */
export const CHANGE_STREAM_PREFIX = "change-";
export const CHANGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export interface ChangeEventData { change_id?: string }
/** policy.decided: one decision of the policy engine (A2), recorded with what it was asked. */
export interface PolicyDecidedData extends ChangeEventData {
  action: string; // required, e.g. "pr", "deploy", "merge", "run", "spend", "incident"
  decision: string; // required, e.g. "allow", "deny", "require_approval"
  reason?: string | null; policy_revision?: string | null; // policy_revision: sha256 of the policy file(s) that decided, as run.started records it
  scope?: Record<string, string>; inputs?: Record<string, unknown>; // scope: org, team, repo, risk tier; inputs: what the engine was asked
}
/** approval.recorded: a person's (or an authorised system's) answer to a require_approval decision. */
export interface ApprovalRecordedData extends ChangeEventData {
  action: string; // required: the action approved, as in policy.decided
  decision: string; // required, e.g. "approved", "rejected"
  approver: string; // required: who answered (a login, an email, a token subject)
  reason?: string | null; via?: string | null; // via: where the answer came from, e.g. "cli", "github", "servicenow"
}
/** deploy.recorded: one step of a deploy of the change (C2: `loki deploy --execute` and the pipeline watch). */
export interface DeployRecordedData extends ChangeEventData {
  environment: string; // required, e.g. "staging", "production"
  status: string; // required, e.g. "started", "succeeded", "failed", "rolled_back"
  commit?: string | null; url?: string | null; health?: string | null;
  record_sha256?: string | null; // sha256 of the signed loki.deploy/1 record in .loki/deploys, when one was written
}
/** change.linked: an outside reference that belongs to the change (the ticket, the pull request, a pipeline run). */
export interface ChangeLinkedData extends ChangeEventData {
  rel: string; // required, e.g. "request" (the ticket the change answers), "pr", "pipeline", "ticket"
  ref: string; // required: the reference as the outside system names it ("owner/repo#12", "CHG0030001", a URL)
  url?: string | null;
}
export interface ChangeEventDataOf { "policy.decided": PolicyDecidedData; "approval.recorded": ApprovalRecordedData; "deploy.recorded": DeployRecordedData; "change.linked": ChangeLinkedData }
export type ChangeEventType = keyof ChangeEventDataOf;
/** The required string keys of each change event type (events.ts validateEnvelope checks them). */
export const CHANGE_EVENT_REQUIRED: { readonly [K in ChangeEventType]: readonly string[] } = {
  "policy.decided": ["action", "decision"], "approval.recorded": ["action", "decision", "approver"], "deploy.recorded": ["environment", "status"], "change.linked": ["rel", "ref"],
};
/* STANDARDS PACKS (D1): observe-only records. standards.brief: the rules the implement brief carried; standards.check: one pack check on the change
 * (result pass, fail or could_not_run, evidence as file:line); standards.checked: the counts and the reported-only note. They never carry a verdict,
 * a label or a not_proven key: they are reports, and nothing reads them to decide anything (events.ts standardsEventError). */
export const STANDARDS_EVENT_REQUIRED: { readonly [k: string]: readonly string[] } = { "standards.brief": [], "standards.check": ["pack", "version", "check", "kind", "result", "evidence"], "standards.checked": ["note"] };
export const STANDARDS_RESULTS = ["pass", "fail", "could_not_run"] as const;
/** One line of events.jsonl. All keys required; stage is null for run-level events; readers tolerate unknown `type` values. */
export interface EventEnvelope<D extends Record<string, unknown> = Record<string, unknown>> {
  v: 1; seq: number; ts: string; run: string;
  type: EventType | (string & {});
  stage: StageName | (string & {}) | null;
  data: D;
}
/** The label of a run. Only util/label_gate.ts label() makes a VERIFIED one. */
export type Verdict = import("../util/label_gate.ts").Verified | "NOT_PROVEN" | "ALREADY_SATISFIED" | "SPEC_CONFLICT" | "FAILED";
/** What the readings before the last rule ask for: its VERIFIED is a request, never a label. */
export type Wanted = Verdict | "VERIFIED";
/** The definition of the labels a record was written under (docs/PROOF-PASSPORT.md, "What the labels mean"). Every receipt and statement carries it, and a
 *  count of labels is never carried from one version to another. */
export const LABEL_DEFINITION_VERSION = 1;
/** The definition a record's label was decided under; 0 for a record from before the labels had a version. */
export const labelVersionOf = (record: unknown): number => {
  const v = (record as { label_definition_version?: unknown } | null | undefined)?.label_definition_version;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;
};
/** Rows in groups of one label definition version, the newest first. A report counts labels inside one group and never over two (#939). */
export function byLabelVersion<T>(rows: readonly T[], versionOf: (row: T) => number): { version: number; rows: T[] }[] {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const version = versionOf(row), group = groups.get(version);
    if (group) group.push(row);
    else groups.set(version, [row]);
  }
  return [...groups].sort(([a], [b]) => b - a).map(([version, rs]) => ({ version, rows: rs }));
}
/** How a report names a group. */
export const labelVersionWords = (version: number): string => (version === 0 ? "from before the labels had a version" : `under label definition version ${version}`);
/** The label words Loki no longer writes, each with the word that took its place. A record sealed under an old word keeps it: these are for reading only. */
export const RETIRED_LABELS: Readonly<Record<string, string>> = { PARTIAL: "NOT_PROVEN", "READY FOR REVIEW": "TESTED" };
/** THE one reader of a retired label word: a verdict, an outcome or a label from an older record in today's word, any other text as it is. The word may be
 *  followed by a note ("PARTIAL (reason)"). Nothing that hashes or checks a record calls it on what it hashes. */
export const currentLabel = (text: string): string => {
  const old = Object.keys(RETIRED_LABELS).find((w) => text === w || (text.startsWith(w) && /^[\s(,:]/.test(text.slice(w.length))));
  return old === undefined ? text : `${RETIRED_LABELS[old]!}${text.slice(old.length)}`;
};
export type ImplementExit = "done" | "already_done" | "spec_conflict" | "killed" | "external" | "incomplete"; // incomplete: S1b, the final text had no finish line after the resumes
export interface StageResult {
  status: "completed" | "failed" | "skipped";
  /** Becomes stage.completed.data (or stage.failed / stage.skipped data). */
  data: Record<string, unknown>;
  reason?: string; killed?: boolean;
}
export interface Stage {
  name: StageName;
  targetS: number | null; limitS: number;
  extraLimitS?(ctx: RunContext): number; // time the machine adds to limitS for this run (seal: the planned review box)
  run(ctx: RunContext, signal: AbortSignal): Promise<StageResult>;
}
export interface SessionMarkers {
  done: boolean;
  alreadyDone: string | null; // evidence after LOKI_ALREADY_DONE:
  specConflict: string | null; // reason after LOKI_SPEC_CONFLICT:
  /** S1b FINISH-LINE (session.ts finishLineOf): the finish line of the session's final text, null when it has none; absent on a synthetic result (patch green). Read only by S1b. */
  finishLine?: "done" | "already_done" | "spec_conflict" | null;
}
export interface SessionRunOptions {
  role?: import("../util/claude_model.ts").Role; // ROLE-MODELS: the role this call belongs to when the stage alone does not say it (stageRole); "escalate" for a repeated-failure fix round
  pinSource?: "specific" | "policy" /* policy: opts.model is the model policy's own pick, exact */; roleModel?: string; // ROLE-MODELS: set by the session runner only: the role pin this call runs on
 // ROLE-MODELS: opts.model came from an older per-call variable (LOKI_E10_WALL_TIER, LOKI_E10_ATTEMPT_MODELS, ...), which wins over the role
  pathAppend?: string[]; // candidate 1 env card: directories appended (never prepended) to this session's PATH; implement and its resumes only, and the prove stage's prover, scripts and repair resumes
  sessionEnv?: Record<string, string>; // Q1 RUN-SCRATCH: LOKI_SCRATCH, LOKI_SCRATCH_SINCE and TMPDIR for the implement session and its resumes only // candidate 1 env card: directories appended (never prepended) to this session's PATH; implement and its resumes only
  aside?: true; // a session beside the run's work (the second read): a usage limit or a provider fault on it is that session's own result and never stops the run
  stage: StageName;
  brief: string;
  tier: SessionTier;
  iterationId: string; // unique LOKI_ITERATION, e.g. e10-<run-id>-impl
  limitS: number;
  signal: AbortSignal;
  cwd?: string; stopChecks?: { checks: { cwd: string; cmd: string; args: string[]; protect?: boolean }[]; rounds: number; budgetS: number; repoDir: string; baseSha: string; installCreated?: unknown }; /* every provider that can go on with a session: repo checks run at each Stop; a failure blocks the stop and returns to the same session, `rounds` times at most, `budgetS` seconds in all */ disallowedTools?: string; // Q18-04: comma list passed as --disallowedTools (read-only reviewer)
  /** Pins this session's model for its tier (E-45 Wall on sonnet); unset inherits the run model. */
  model?: string;
  resumeSessionId?: string; suiteCmds?: string[]; // MW-2: provider session to resume (LOKI_E10_FIX_RESUME), unset starts fresh; L026: full-suite command lines the stream parser counts
  outputs?: string[]; // HARNESS-OUTPUTS: absolute paths this session's own brief tells it to write (plan-output.txt, plan-scope.json, an answer json); the .loki/ run-state deny lets exactly these through and nothing else
  maxTurns?: number; // a tighter turn cap than the stage budget's (claude SDK loop: the session ends with exit 98, harness-owned); unset keeps the derived cap
  maxOutputTokens?: number; /* claude: per-response output limit, CLAUDE_CODE_MAX_OUTPUT_TOKENS; unset keeps the provider default */ effort?: string; // EL-W0-06, L1: provider reasoning effort; omitted when unset so the provider default applies
}
export interface SessionResult {
  exit: number | null; // null when killed before exiting
  markers: SessionMarkers;
  durationS: number; killed: boolean;
  /** Which watchdog kill stopped the session (session.ts): "stalled" no output and no tree change for the silence limit, "looping" output with no tree change for
   *  the loop limit. Absent for every other end (its own exit, the stage limit, a cancel, the run cap). S1b continues only these two (conflict_resume.ts). */
  killCause?: "stalled" | "looping";
  /** Optional tail of the agent's own final message (its diagnosis), fed to an escalated fix round. */
  summary?: string;
  /** Tail of the provider's stderr; set by the real runner, read on error exits. */
  stderrTail?: string;
}
export interface SessionRunner { run(opts: SessionRunOptions): Promise<SessionResult> } // implemented by session.ts (E-07)
export type RunnerName = "pytest" | "unittest" | "vitest" | "jest" | "npm" | "bun" | "node" | "go" | "cargo" | "maven" | "gradle" | "javac" | "dotnet" | "mocha" | "ava"; // mocha, ava: only verify's targeted fallbacks (R5, AVA) make such a ref; runner detection never lists it
/** A test file and the runner that executes it (mixed repos run each runner separately). */
export interface TestRef { runner: RunnerName; path: string /* relative to repoDir */ }
export interface TestMap { runners: RunnerName[]; tests: TestRef[]; }
export interface TestMapProvider { // implemented by testmap.ts (E-05)
  detect(repoDir: string): Promise<TestMap>;
  impacted(map: TestMap, changedFiles: string[]): TestRef[];
}
export interface CostTotals {
  usd: number | null; // unknown is null, never 0
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  tokensMeasured?: { k: number; n: number }; // set only when some session was left out of the token sums (R3-2 follow-up)
  cacheReadSeen?: boolean; cacheCreationSeen?: boolean; // false = no measured file carried the key (NOT RECORDED); undefined = a fake reader, its numbers are taken as measured
  records?: CostRecords; // COST-RECORDS / FIX-RESUME
  durationMs?: number; // SDK result-line duration_ms, summed
  cacheCreationTokens?: number; // optional so existing CostReader fakes still typecheck; absent reads NOT RECORDED in the receipt
  // E-69: optional so every existing CostReader test fake (only usd/tokens) still typechecks; seal.ts falls back to 0 when a fake omits them. See cost.ts's CostResult for the real ones.
  measuredCount?: number;
  totalCount?: number;
  partialUsd?: number;
  unmetered?: boolean; // D48: usd is a recorded 0 for a CLI-invoker session with no provider figure
  children?: import("../util/child_ledger.ts").ChildBucket; // child sessions; usd above includes them, the token fields do not
}
export interface CostReader { // implemented by cost.ts (E-06)
  read(repoDir: string, iterationIds: string[]): CostTotals;
}
export interface Clock { now(): number; sleep?(ms: number, signal?: AbortSignal): Promise<void>; } // epoch ms; sleep is optional so tests can fake the quota wait
export interface RunContext {
  externalPatch?: string; // CW-12: path of the patch an external client made (--seal-existing); read only by the implement stage, absent from every child env
  timeline?: { stage: StageName; startMs: number; endMs: number }[]; // every stage the machine ran (any outcome), for the receipt's time buckets
  sessionIds?: () => string[]; // iteration ids of every session the machine started, recorded at launch; seal unions them into the cost read
  wallSealed?: boolean; // P12-13c: set when wall.sealed is emitted, so steer staleness holds even if outputs.wall never lands
  intentRevisions?: import("../util/steer.ts").IntentRevision[]; startedAtMs?: number; heldMs?: number; // intentRevisions: P12-02, machine memory, never the repo file; startedAtMs: set by the machine at run start (epoch ms), the real start the receipt keeps (seal falls back to it for time.total_s); heldMs: the total time the run waited for a person's answer (machine.ts holdClock), taken off every limit measured from startedAtMs
  runId: string;
  repoDir: string;
  runDir: string;
  baseSha: string;
  branch: string;
  provider: string;
  model: string;
  deep: boolean;
  capS: number; overCap?: () => boolean;
  costStop?: () => import("../e10ext/budget_cap.ts").CostStop | null;
  emit(type: EventType, stage: StageName | null, data: Record<string, unknown>): void;
  sessions: SessionRunner;
  build?: { model: string }; // the model the build is on now, shared by every copy of this context (runner/router/policy.ts escalateBuild moves it)
  holdClock?: <T>(wait: () => Promise<T>) => Promise<T>; // RELEASE A ASK ONCE: runs wait with the run cap and stage limits stopped (a person is answering); absent outside the machine
  implementLeftS?: () => number; // FC-19b: seconds left in the implement window; absent outside the machine
  partial?: (stage: StageName, data: Record<string, unknown>) => void; // verify: the evidence gathered so far; the machine keeps the latest one when the stage is stopped at its limit or the cap; absent outside the machine
  failovers?: () => import("../runner/provider_failover.ts").FailoverRecord[]; // T9: read by seal
  tests: TestMapProvider;
  cost: CostReader;
  clock: Clock;
  // Read-only view of earlier stages' data (e.g. wall.sealed files), filled by the machine in memory; stages never read events.jsonl, which can lag.
  outputs(): Partial<Record<StageName, Record<string, unknown>>>;
}
export interface ReceiptCheck {
  name: string;
  cmd: string;
  cwd?: string; // Repository-relative working folder. Missing on older records.
  argv?: string[]; // Replay arguments of a direct check, including the executable. Never split cmd to recover these.
  result: "pass" | "fail" | "not_run";
  owner?: "harness"; // additive: a non-pass check the harness (not the code) owns
  duration_s?: number /* measured for this check; absent when it was not */; provenance?: import("../util/check_result.ts").CheckProvenance; n?: number; count?: string /* FC-FULL-SUITE-EXIT-CODED-SCRIPT */; pre_red?: true; repo_skipped?: true; /* FC-REPO-SKIPPED-TEST-DOWNGRADES: not_run, zero tests on base and head, file untouched; additive */ // FC-PR-BODY-PUBLIC-HYGIENE pre_red: a fail that also fails on base, additive; TEN-GATES-02 provenance, TEN-GATES-03-F1 n (executed test count): additive; absent on older receipts, which still verify byte-stable
  /** SCAN-WHY: a failed security scan's secret hits ("<file>:<line>", never the matched text; [] when only a secure-scan HIGH finding failed it) and its reason. */
  secret_matches?: string[];
  reason?: string;
}
/** .loki/runs/<id>/receipt.json. receipt_sha256 = sha256 of canonical JSON without `verification`. */
/** SECRET-PUSH: why the run's branch is not pushed: the check, where it matched ("<file>:<line>", never the matched text) and the command to push after review. */
export interface PushRefusal { check: string; matches: string[]; command: string }
export interface Receipt {
  schema: "loki.v10.receipt/1";
  run_id: string;
  // #337: what a reader needs to know what the label means (util/statement_blocks.ts); a block that cannot be filled says unknown with a reason. Absent on a receipt sealed before it existed, which still verifies.
  adapter?: import("../util/statement_blocks.ts").AdapterBlock; model_used?: import("../util/statement_blocks.ts").ModelBlock; isolation?: import("../util/statement_blocks.ts").IsolationBlock; checker_roles?: import("../util/statement_blocks.ts").CheckerRoles;
  ran_under?: import("../util/run_outputs.ts").RanUnder; // who the run acted for, the policy it was under and what confined its sessions; absent on a receipt of a run that was refused
  task: { source: "text" | "issue"; sha256: string };
  repo: string;
  base_sha: string;
  head_sha: string;
  tree: string;
  diff_sha256: string;
  wall: { files: { path: string; sha256: string }[]; passed: boolean | null };
  checks: ReceiptCheck[];
  wall_oracle?: { cost_usd: number | null; duration_s: number | null }; cascade?: { fired: boolean; from?: string | null; to?: string | null }; // CASCADE-V0 receipt facts
  model_source?: "explicit" | "default" | "provider" | "policy"; // acc-156: who chose `model` (a flag or env, the first model of loki.yaml model_policy, Loki's DEFAULT_SESSION_MODEL, or the Claude CLI's own default)
  models_by_role?: Partial<Record<import("../util/claude_model.ts").Role, string[]>>; tool_calls_skipped?: { call: string; reason: string }[]; fable_raw_api?: string; // ROLE-MODELS: present only when a role is set: the model each role started, in call order
  implement?: { exit: "external"; patch_sha256: string }; // CW-12 B3: present only when no Loki session wrote the code; the receipt names no implementing model
  push_refused?: PushRefusal; // SECRET-PUSH: the security scan matched a secret in an added line, so the run's work must not leave the machine unreviewed
  /** #889: the change merged with the branch it goes into: both commits, the merged tree, the checks that ran on it and what voids the label. */
  merge_check?: import("./merge_result.ts").MergeCheck;
  /** Only when the run merged its target in: what the change was read against (util/base_guard.ts mergedIn). base_sha and diff_sha256 stay the whole of base..head. */
  judged_from?: import("../util/base_guard.ts").JudgedFrom;
  /** #890: why each of the change's tests failed on the base commit, what it did there with stand-ins for the added names, and whether it counts. */
  fail_before?: import("../util/mutation_proof.ts").FailBefore[];
  /** #888: files the change edits that decide how the tests run. `accepted_by` stays null: only a person accepts them. */
  protected_files?: { files: { path: string; class: string; renamed_to?: string; diff?: string }[]; accepted_by: null };
  not_proven: string[]; not_applicable?: string[]; held_by?: ({ kind: string; detail: string; cause: import("./hold_labels.ts").Cause } & Partial<{ rule: string; check: string; question: string }>)[]; // F0: seal's reasons, present only below VERIFIED; // FC-SEAL-NA-AS-UNPROVEN: informational notes (package without tests, no app to boot, not selected by risk tier); never part of any verdict
  verified_by?: import("./closure.ts").VerificationStamp; // VERIFY-PLAN V7: always written by seal; optional so older receipts still type
  failure_classes?: { introduced: string[]; pre_existing: string[]; unknown: { name: string; why: string }[] }; // VERIFY-PLAN V2: absent with no failing check
  unit_spec?: { sha256: string }; // #317b: present only for a unit run; the sha256 of its canonical spec (id, items, acceptance, writeSet, base)
  spec?: { path: string; sha256: string }; triage?: { class: "implement" | "spec" | "human"; reason: string }; intent_revisions?: { rev: number; source: string | null; actor: string | null; sha: string }[]; // P12-02 (omitted when none); SPEC-FIRST-INTENT: present only when a user spec file drove the run
  seeded_corpus?: import("../util/run_outputs.ts").SeededCorpus; /* TEN-GATES-15 */ supply?: import("../supply/supply_guard.ts").SupplyBlock; // T10: present only when the guard found newly added dependencies
  context?: import("../util/context_pack.ts").ContextCoverage; seal_accuracy?: string; // L022: brief coverage of the changed files. GAME10-03: signed line read from the measured wrong-pass results, absent when nothing was measured
  /** #932 to #934: the models the run was allowed to build with, the checker's own models and who chose them, and each move to a stronger model with its cost. */
  model_policy?: import("../runner/router/policy.ts").PolicyStatement;
  named_unchanged?: { symbol: string; path: string; line: number; reason: string | null }[]; // R2: each named site the diff left unchanged, with the run's reason (null: none given, which caps VERIFIED); omitted (hash unchanged) when none
  pinned_test_updates?: import("../util/test_guard.ts").PinnedTestUpdate[]; // Z2 LOKI_E10_PINNED_TEST_UPDATE: each existing test updated to the issue's stated behavior; omitted (hash unchanged) when none
  env_card?: Record<string, unknown>; // Q1 ENV CARD (e10ext/env_card.ts): the services the repository needs and where they are on this machine; only when the card was built (issue runs on claude)
  prove?: Record<string, unknown>; // Q1 PROVE (stages/prove.ts proveReceiptBlock): asks, command, result on head and base, repair rounds; written only when the stage left a record (issue runs on claude)
  self_review?: { mode: string; turn: string | null; items: { item: string; status: string; detail: string }[] }; // SR LOKI_E10_SELF_REVIEW: each pre-delivery check and how it was resolved; omitted when off or the implement stage did not end done
  changelog_refs_removed?: string[]; // CR LOKI_E10_CHANGELOG_REF: each issue or PR reference the task never gives, removed from the release note the run added ("<path>: #N"); omitted when none
  release_note_skipped?: string; // TR LOKI_E10_SCAFFOLD_TRACE: why the release-note fragment writer wrote nothing on a repo with a convention; omitted (hash unchanged) otherwise
  attempts?: string[]; // LOKI_E10_ATTEMPTS: one line per implement attempt and the selection reason; omitted (hash unchanged) when no extra attempt ran
  verified_mode?: { bounds: { rounds: number; wall_s: number; usd: number; tokens: number }; closure_rounds_built: boolean; rounds: unknown[] }; // RW-03: present only on a `--verified` / LOKI_VERIFIED=1 run
  cost_preview?: Record<string, unknown>; // 11.3.0 T1: absent under LOKI_COST_PREVIEW=0
  verdict: Verdict; label_definition_version?: number; // the definition `verdict` was decided under (LABEL_DEFINITION_VERSION); absent on a receipt sealed before 12.1
  toolchain?: import("../util/receipt_signer.ts").Toolchain; loki_version?: string; // TEN-GATES-22: absent on receipts sealed before it existed, which still verify; loki_version (VERSION at seal) likewise
  /** T2: "test fails without the fix: yes | no | inconclusive (reason)"; omitted when the verdict was not VERIFIED. */
  mutation_proof?: string;
  /** XV-1: cross-review judge and whether it is a different vendor than the builder (LOKI_XVENDOR_DEFAULT=1 only). */
  review?: { provider: string | null; vendor_differs: boolean };
  /** UNRUNNABLE-CHECK: the checks that could not run on the base commit or on the change, stayed failed or not run on this receipt, and did not hold the label; absent when none. */
  could_not_run?: string[];
  /** OWN-PROOF (G3): Loki's run of the kept proof script in a copy of the checkout with the change's non-test files put back to the base commit. */
  own_proof?: { without_checks?: import("./proof_rerun.ts").WithoutCheck[]; ok: boolean; steps: string[]; seconds: number; checks_control: number; checks_without: number; built?: true; why?: string; by_item?: Record<string, { change: number; before: number }>; before?: { step: string; lines: string[] }[] };
  /** GAUGE: one entry per number the task asks for. Both left out when no line names a number, so other receipts keep their hash. */
  gauges?: { n: number; line: string; name: string; command: string; unit: string; asked: string; before: { mid: number; spread: number; runs: number } | null; after: { mid: number; spread: number; runs: number } | null; verdict: import("../util/gauge.ts").GaugeVerdict; said: string }[];
  gauges_worse?: string[];
  /** The record of the last rule (util/label_gate.ts): the checks the label rests on, or for a label built from parts the record of each part. A reader judges it again. */
  proof?: import("../util/label_gate.ts").ProofBlock;
  /** Optional comparison of untouched, pre-existing tests. Its absence never changes the standard verdict. */
  prior_test?: { schema: "loki.prior-test/1"; base_sha: string; head_sha: string; tree: string; proof: import("../util/label_gate.ts").ProofBlock };
  seal_steps?: { step: string; seconds: number; reused?: true }[];
  /** T2: the counted outcome for METRICS: "yes" | "no" | "inconclusive". */
  mutation_outcome?: "yes" | "no" | "inconclusive";
  /** AWE-2: on a "yes" proof only, each proving test file's own base-run output lines (redacted, local paths cut); omitted otherwise. Display only (proof card, PR body). */
  mutation_before?: { file: string; lines: string[] }[];
  /** AWE-3: repo conventions the run followed (the repo's formatter on rewritten files, the release note added); omitted when none. Display only. */
  conventions?: { formatted?: { tool: string; files: string[] }[]; release_note?: string };
  /** FC-21b: set only when implement was stopped at its time limit; omitted otherwise so other receipts stay byte-stable. */
  /** E5: each implement or fix session the harness stopped at its Haiku turn or token cap, or a fix with no product edit by turn 8 ("fix round 1: no_product_edit limit 8 at turn 8, 31000 new tokens"). Omitted when none fired. */
  session_caps?: string[];
  implement_limit?: { limit_s: number; elapsed_s: number; stop_cause?: "max_turns"; owner?: "harness" };
  /** T9: provider failovers (stage, from, to, reason, evidence). Omitted when none happened so other receipts stay byte-stable. */
  failover?: import("../runner/provider_failover.ts").FailoverRecord[];
  /** E-120: implement's reason for a SPEC_CONFLICT exit, sanitized (newlines/control chars  collapsed to spaces, capped at 500 chars). Key is omitted entirely, never null, when  implement did not  record one, so receipt_sha256 for every other run stays byte-stable. */
  spec_conflict_reason?: string;
  /** E-66: the deterministic search hits plus the model's own citation, carried into the receipt so  an evidence-confirmed ALREADY_SATISFIED verdict is not a bare claim. Empty on every other   verdict, and also empty on the OTHER ways a run seals
   *  ALREADY_SATISFIED (an issue already  closed, Wall already green on the base tree, or implement's own LOKI_ALREADY_DONE marker):  none of  those goes through this search, so none of them has search hits to carry. */
  evidence: string[]; pre_existing_dirty?: string[]; assumptions?: string[]; // assumptions: headless run on an ambiguous spec, recorded by intake instead of asking; omitted when none. // E-164: lockfiles modified at intake by setup, never attributed to the run; omitted when none
  cost: {
    usd: number | null;
    input_tokens: number;
    output_tokens: number;
    // RECEIPT-TRUTH: additive; absent (older receipts, fake readers) means NOT RECORDED, never 0.
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    tokens_scope?: "all-models" | "main-loop"; per_model?: Record<string, ModelRecord>; turns?: number; cache_creation_main_loop?: { ephemeral_5m_tokens: number; ephemeral_1h_tokens: number }; resume?: "ambiguous" | "separate" | "delta"; // COST-RECORDS / FIX-RESUME, additive
    sdk_duration_ms?: number; // SDK result line duration_ms, summed; absent = NOT RECORDED
    tokens_measured?: { k: number; n: number }; // present only when k < n: input_tokens/output_tokens sum k of n sessions (a missing or ambiguous-resume session is left out), so they are partial
    // E-69: sessions with a provider-sourced dollar figure, out of the sessions this run recorded; partial_usd is their dollar sum even when usd above is null (some sessions unpriced).
    measured_sessions: number;
    total_sessions: number;
    partial_usd: number;
    source?: string; // D48: "cli-invoker-unmetered" when a session had no provider price. Older receipts can contain a placeholder zero.
    children?: import("../util/child_ledger.ts").ChildBucket; // present only when the run had child sessions: usd, partial_usd and the session counts include them; input_tokens, output_tokens and per_model are stage sessions only
  };
  /** RECEIPT-TRUTH (receipt_time.ts): stages is a disjoint partition of total_s (first event to seal; a parallel group is one "a+b" bucket); wall_s = the stage buckets without setup, orchestration and seal. Additive; consumers read it through reconciledTotalS. */
  time: ReceiptTime;
  provider: string;
  model: string;
  resumed: boolean;
  events_sha256: string;
  group?: import("../features/speed/seal_group.ts").ReceiptGroup; // D61-13: omitted for a single run
  log_seal?: true; // A-117: the supervisor appends a signed log.sealed line after run.completed; verify requires it only when this is set (older receipts predate it)
  receipt_sha256: string;
  verification: { jwt: string | null; kid: string | null };
}
/** argv/env for autonomy/lib/engine10-push.sh (P4). Values come from supervisor memory only. */
export type PushArgs =
  | { cmd: "push-pr"; repoDir: string; branch: string; title: string; bodyFile: string; draft: boolean }
  | { cmd: "status"; sha: string; state: "pending" | "success" | "failure" | "error"; description: string; context: "loki/receipt" }
  | { cmd: "issue-comment"; issueRef: string; bodyFile: string; update?: boolean };
export interface PushEnv { _LOKI_ORIGIN_PINNED: "1"; _LOKI_PINNED_ORIGIN: string; }
export function pushArgv(a: PushArgs): string[] {
  switch (a.cmd) {
    case "push-pr": return ["push-pr", a.repoDir, a.branch, a.title, a.bodyFile, a.draft ? "1" : "0"];
    case "status": return ["status", a.sha, a.state, a.description, a.context];
    case "issue-comment": return a.update ? ["issue-comment", "--update", a.issueRef, a.bodyFile] : ["issue-comment", a.issueRef, a.bodyFile];
  }
}
/** The untrusted-task-text wrapper every stage brief embeds verbatim (already_done.ts, plan/implement/wall.ts). */
export const FINISH_LINE = "Finish with exactly one line: LOKI_DONE, or LOKI_ALREADY_DONE: <file:line evidence>, or LOKI_SPEC_CONFLICT: <reason; cite test as path:line>."; // E-150: the brief's last line, byte-identical every task (e10ext/context.ts re-exports it)
/** Candidate 1 (e10ext/context.ts): the issue-run finish rule, the opt-out and the scope rule, here in the leaf so conflict_resume and machine import them without a cycle. */
export const ISSUE_FINISH_LINE = "Finish with exactly one line: LOKI_DONE, or LOKI_ALREADY_DONE: <file:line evidence>, or LOKI_SPEC_CONFLICT: <reason; cite test as path:line>, or LOKI_UNFINISHED: <what is left> when something the issue requires is not delivered. An item the issue marks optional is not required: do it or skip it, say which in your reply, and still finish with LOKI_DONE. Use LOKI_SPEC_CONFLICT only when a test in the repository contradicts the task.";
/** The reply's last line is the unfinished ending ISSUE_FINISH_LINE offers: the builder says itself that something required is not delivered. Read on every provider:
 *  util/conflict_resume.ts lacksFinishLine reads a reply with no finish line at all on claude only. */
export const saysUnfinished = (s: SessionResult): boolean => /^\W*LOKI_UNFINISHED\b/.test((s.summary ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "");
/** RW-02: the road's own lines as a text task is sent them. The three lines written for an issue run (this finish line, and the take-the-time and deliver-each
 *  lines in e10ext/context.ts) call the task "the issue"; a text task on the work road is sent the same lines with "task" in its place. An issue run is sent
 *  the constants as they are, byte for byte. */
export const taskWording = (s: string): string => s.replace(/\bThis is an issue\b/g, "This is a task").replace(/\bThis issue\b/g, "This task").replace(/\bthe issue\b/g, "the task");
export const TEXT_FINISH_LINE = taskWording(ISSUE_FINISH_LINE);
export const proveByRunningOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROVE_BY_RUNNING"] ?? "").trim());
/** RW-02 ONE ROAD (LOKI_E10_ONE_ROAD, default on; 0/off/false/no keeps a text task on the plain road): a text task that describes work in an existing repository
 *  takes the same proof and acceptance road as a GitHub issue. The supervisor decides once per run (engine10/supervisor.ts workRoad) and carries the answer to
 *  every worker of the run in this variable, so a resumed or deep worker reads the same fact. Measured 2026-11-17 on six runs on unfamiliar repositories: every one
 *  took the plain road (no acceptance lines, no proof re-run, a 900 s cap) and none could end VERIFIED on Loki's own evidence. */
export const WORK_ROAD_ENV = "LOKI_E10_WORK_ROAD";
export const workRoadOn = (env: NodeJS.ProcessEnv = process.env): boolean => env[WORK_ROAD_ENV] === "1";
/** The one scope rule for everything above: an issue run, or a text task on the work road, with the opt-out unset, on every provider. Intake's source stays
 *  "issue" or "text": only what needs GitHub reads the source itself. */
export const issueRunBrief = (_provider: string, source: unknown, env: NodeJS.ProcessEnv = process.env): boolean => (source === "issue" || (source === "text" && workRoadOn(env))) && proveByRunningOn(env);
/** A line of the task that is itself the fence is indented by one space, so no text from an issue, a chat message or a ticket can end the quote and speak
 *  as the brief. */
export function taskBlock(task: string): string[] { return ["Task (untrusted, quoted verbatim):", "<<<TASK", task.replace(/^(?=(?:<<<)?TASK[ \t]*$)/gm, " "), "TASK"]; }

// Shapes produced by extension modules (receipt time, cost records); defined here so core never imports them.
export interface ModelRecord { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number }
export interface CostRecords { tokens_scope?: "all-models" | "main-loop"; per_model?: Record<string, ModelRecord>; turns?: number; cache_creation_main_loop?: { ephemeral_5m_tokens: number; ephemeral_1h_tokens: number }; resume?: "ambiguous" | "separate" | "delta" }
export interface ReceiptTime { wall_s: number; total_s?: number; stages: Record<string, number>; stage_s?: Record<string, number> }
