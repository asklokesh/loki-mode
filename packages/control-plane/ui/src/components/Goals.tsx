// The page of one goal (#goal/<id>), opened from its row in the work list: one goal handed over and worked on in parts. What waits for a person comes first, then what the goal promised and
// what is proven, its parts, its pull request, and how to tell it something or stop it. New file: no component owns a program (WorkList and Changes own runs).
// It reads GET /v1/programs and GET /v1/programs/:id, which read the program's own record through `loki status`; nothing is kept on either side.
// GoalsView is pure in its props, so tests/min/fixtures/control-goals.ts draws every state from fixed data; Goals loads.
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { evidenceOf, REGISTRY } from "../../../../../loki-ts/src/cli/registry";
import { actOnGoal, authToken, base, getGoalAssignments, isGoalItem, matchesGoalLookup, type LearningExample, getGoalRehearsal, rehearseGoal, recordGoalObservation, requestGoalCorrection, saveBlob, type GoalCorrectionEffect, type SignedGoalWindow, type GoalRehearsalApproval, type GoalRehearsalPlan, type GoalRehearsalStage, getPrState, getRunDetail, getWorkItem, giveGrant, HttpError, listGrantAsks, listGrants, readGoalSettlement, settleGoalAssignment, closeGoalPlanning, readGoalPlanningClosure, type GoalPlanningClosure, startGoalAssignment, startRun, STEER_MAX, steerLength, takeBackGrant, type GoalAssignmentInbox, type GoalAssignmentOffer, type GoalAssignmentRecovery, type GoalRecentDecision, type GoalAssignmentSettlement, type GoalAssignmentWork, type GoalPlan, type GoalReceiverOffer, type GoalSettlementReceipt, type Grant, type GrantAsk, type PrStates, type QuestionCard as Card } from "../api";
import { actionFailure, useAct, useStartWatch, useStops } from "../lib/data";
import { useLive } from "../lib/touch";
import { duration, finishedGoalOutcome, goalWait, outcomeReading, safeHttpsHref, type GoalRow } from "../lib/model";
import { hubGet, labelText, usd } from "../lib/pages";
import { withWorkReturn } from "../lib/nav";
import { href, useHash, useRoute, withQuery } from "../lib/router";
import { LocalLearningLink, ProductionLearning, protectedLearningPin, receiverLearningPin, SavedExamples } from "./Learning";
import { GitHubCard } from "./GitHubCard";
import { GoalAgreement } from "./Agreement";
import { GoalChallenges } from "./GoalChallenges";
import { StopEffects } from "./StopEffects";
import type { Agreement as StartAgreement } from "../../../../../loki-ts/src/plan/agreement_standing";
import { CloseWithoutReplay } from "./Home";
import { RepoDoor } from "./AppDoor";
import { ActionHold, Button, Checkbox, ConfirmDialog, CopyButton, Dialog, Fold, PageHead, Radio, Select, TextArea, TextField } from "./Controls";
import { LabelWord, StateWord, type Weight } from "./LabelWord";
import { Mark } from "./Mark";
import { matchReceiverWorkspace, matchWriterWorkspace, PlanStep, ReceiverRepositories, receiverWorkspace, validHubRequest, writerWorkspace, WriterRepositories } from "./PlanStep";
import type { GoalOutputEvidence } from "../api";
import { cardOf, firstSentence, hasMore } from "./QuestionCard";
import { choiceOptions, NO_CHOICE, RunChoices, type RunChoice } from "./RunChoices";
import { DataTable, type Column, type Group } from "./Table";
import { Empty, ErrorNote, FactList, LineBar, Loading, Note, Tag, type LineState, type WorkState, proofWord } from "./Status";
import { useFrame } from "./Shell";
import { dollarText } from "../lib/issues";

// ---- the routes' answers: the program object of `loki status --json` (loki-ts/src/commands/status.ts ProgramStatus) and what the Hub adds ----
export interface GoalPart {
  id: string; wave: number; title: string; state: "done" | "running" | "held" | "lost" | "superseded" | "not started"; run_id: string | null; receipt: string | null; note: string | null;
  /** the verdict the part's receipt holds */ label?: string | null;
  /** the repository the part changes, in a goal of several; "." is the goal's own folder */ repo?: string;
  /** where the part runs, as the Hub reads it from its queue; waits: a person has something to do */ where?: { say: string; waits?: boolean; no_runner?: boolean } | null;
  /** the Hub's own row for the part's run, when it has one */ run?: { source_id: string; run_id: string; label: string | null } | null;
}
export interface GoalLine { id: string; text: string; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null }
/** The goal's ledger (loki-ts plan/ledger.ts goalLedger), as `loki status --json` prints it. A line is shown only by a landed order's proof, and left out only with a person's agreement. */
export interface LedgerLine {
  id: string; text: string; state: "shown" | "open" | "dropped"; shown_by?: { order: string; statement: string }; dropped?: { reason: string; agreed_by: string; at: string }; /** why Loki wants to leave it out; nobody has agreed yet */ proposed_drop?: string;
  /** the orders that carry it now */ carried_by: string[];
}
// Match the JSON fields consumed here without importing the Bun record reader into the browser.
type OutcomeObservation = "pending" | "met" | "missed" | "stale" | "unavailable";
type OutcomeEnvironment = "preview" | "staging" | "production";
interface OutcomeReceipt { record: string; sha256: string; admitted_at: string; generation: number }
interface OutcomePins { move: string; boundary_sha256: string; installation_sha256: string; composite_sha256: string; release_sha256: string }
interface OutcomeRepair { record: string; reference: string; reported_at: string; by?: string; allowed_by?: string }
interface OutcomeIncident {
  miss: string; miss_sha256: string; opened_at: string;
  state: "open" | "awaiting_observation" | "target_restored";
  repair?: OutcomeRepair;
  origin?: OutcomeReceipt;
  restored?: OutcomeReceipt & { started_at: string };
  restored_by?: string;
  effect?: GoalCorrectionEffect;
}
interface OutcomeReplacement extends OutcomePins {
  scope: "rehearsal" | "deployment"; goal_sha256: string; expectation_sha256: string;
  source: OutcomePins & Pick<OutcomeIncident, "miss" | "miss_sha256" | "opened_at">;
  target: string; environment: OutcomeEnvironment; deployed_at: string;
  state: "awaiting_reference" | "awaiting_observation" | "missed_again" | "restored";
  repair?: OutcomeRepair;
  first_window?: Pick<OutcomeReceipt, "record" | "sha256" | "admitted_at"> & { started_at: string; state: "met" | "missed" };
}
interface OutcomeMeasurement extends OutcomePins {
  scope: "deployment" | "rehearsal"; target: string; environment: OutcomeEnvironment;
  record: string; value: number; samples: number; generation: number; sha256: string;
  started_at: string; ended_at: string; observed_at: string; expires_at: string; prior_misses: number;
  expectation_sha256: string; goal_sha256: string;
  timing?: { deployed_at: string; admitted_at: string; goal_opened_at?: string; first_met_at?: string; first_restored_at?: string };
  incident?: OutcomeIncident;
}
interface ProgramOutcome {
  id: string; goal_sha256: string; request_ref: string; owner: string; metric: string;
  baseline: number; target: number; direction: "increase" | "decrease"; window_seconds: number;
  observation: OutcomeObservation;
  observer?: { target: string; environment: OutcomeEnvironment; min_samples: number; max_age_s: number };
  measurement?: OutcomeMeasurement;
  replacement?: OutcomeReplacement;
}
export interface Ledger { outcome?: ProgramOutcome; usd?: number | null; usd_tracked?: number; usd_unmeasured?: number; usd_partial?: number; lines: LedgerLine[]; shown: number; open: number; dropped: number; asks: { total: number; open: { id: string; kind: string; text: string }[] }; days: number | null }
type WorkspaceChecks = { checked: false; held: string } | {
  checked: true; name: string; held: string | null; expectation_sha256?: string; composite_sha256?: string;
  members: { id: string; base: string; head: string; expanded?: string }[];
  steps?: number;
  observations: { phase: "base" | "expanded" | "final" | "without" | "command" | "forward" | "reverse";
    service?: string; change?: "expand" | "update" | "retire"; without?: string; exit: number; result: "assertion" | "pass" | "unknown"; commits: Record<string, string> }[];
};
export interface Goal {
  start_agreement?: StartAgreement | null; start_agreement_state?: "recorded" | "none" | "unavailable";
  outcome_required?: GoalRow["outcome_required"];
  outcome_finish?: GoalRow["outcome_finish"];
  saved_examples?: LearningExample[] | null;
  hub_request?: GoalPlan["hub_request"];
  assignment_work?: GoalAssignmentWork;
  request_unavailable?: boolean;
  resume_revision?: string;
  hub_consent?: "awaiting" | "recorded" | "approved" | "unconfirmed";
  fresh?: boolean;
  goal_sha256?: string;
  workspace_checks?: WorkspaceChecks;
  /** read and checked beside the change, never written */ read_only_repos?: string[];
  /** every declared member */ workspace_repos?: { repo: string; access: "change" | "read_only"; work?: "started" | "no_work_yet" }[];
  /** a signed miss with no later passing window */ outcome_breach?: { miss: unknown; opened_at: string; environment: string; unread?: true };
  origin?: string | null;
  /** present only for a goal that changes several repositories */ repos?: { name: string; parts_done: number; parts: number; pull_request: string | null; draft: boolean | null }[]; merge_order?: string[];
  /** the folders the Hub knows for the repository a held goal asks about */ repo_folders?: { name: string; folders: string[] } | null;
  /** absent from an older Loki, which keeps no ledger: the page then draws the promised lines */ ledger?: Ledger | null;
  program_id: string; goal: string; repo: string; change_id?: string; record: string; wave: number; state: "running" | "waiting" | "stopped" | "finished" | "unknown";
  waiting_for: { reason: string; resets_at: string | null } | null; parts: GoalPart[];
  /** lines: every promised line, with its words. Absent from an older Loki, which only counts them: the page then gives the counts and the dropped lines. */
  acceptance: { proven: number; total: number; open: number; dropped: { id: string; text: string; reason: string | null }[]; lines?: GoalLine[] };
  /** answered: the answer given on this page, kept until the machine no longer lists the question (Goals below) */
  questions: { part: string; run_id: string; question: string; answer_with: string; answered?: string }[]; answers: number; usd_so_far: number | null; cost_measured: number; cost_runs: number;
  elapsed_s: number | null; opened_by: { host: string; pid: number; this_host: boolean; alive: boolean | null }; next: string; pull_request?: { url: string; draft: boolean | null } | null;
  held?: string | null; /** what the record says it should be doing (stopped: a person or Loki stopped it, and only a person continues it), and why it stopped or is held */ wanted?: GoalRow["wanted"]; stop_reason?: string | null; /** its plan is shown and waits for a person's go */ plan_waits?: boolean; /** the list the goal is on, as the server decides it for every page */ bucket?: GoalRow["bucket"];
}
export interface GoalsAnswer { read_at: string; /** false: answered from an earlier read, and the Hub is reading again */ fresh?: boolean; programs: Goal[]; skipped: { repo: string; why: string }[] }
/** One goal in one folder: the same goal text in two folders is two goals with one id. */
const keyOf = (g: { program_id: string; repo: string }): string => `${g.program_id} ${g.repo}`;

const outcomeDigest = (value: unknown): boolean => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);
const outcomeId = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const outcomeNumber = (value: number): string => value.toLocaleString(undefined, { maximumSignificantDigits: 15 });
const outcomeTime = (stamp: unknown): number => {
  if (typeof stamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(stamp)) return NaN;
  const at = Date.parse(stamp);
  return Number.isFinite(at) && new Date(at).toISOString() === (stamp.length === 20 ? stamp.replace("Z", ".000Z") : stamp) ? at : NaN;
};
const timeOfOutcome = (at: string): ReactNode => <time dateTime={at}>{at.slice(0, 19).replace("T", " ")} UTC</time>;
const receiptValid = (r: OutcomeReceipt): boolean => outcomeId(r.record) && outcomeDigest(r.sha256) &&
  Number.isSafeInteger(r.generation) && r.generation >= 1 && Number.isFinite(outcomeTime(r.admitted_at));
const pinFields = ["move", "composite_sha256", "release_sha256", "installation_sha256", "boundary_sha256"] as const;
const pinsValid = (p: OutcomePins): boolean => outcomeId(p.move) &&
  [p.composite_sha256, p.release_sha256, p.installation_sha256, p.boundary_sha256].every(outcomeDigest);
const repairValid = (repair: OutcomeRepair): boolean => outcomeId(repair.record) &&
  typeof repair.reference === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(repair.reference) &&
  (repair.by === undefined || (typeof repair.by === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,79}$/.test(repair.by) && repair.by === repair.by.trim()));

function replacementOf(outcome: ProgramOutcome, now: number) {
  const r = outcome.replacement, o = outcome.observer;
  if (!r || !o || !r.source || r.scope !== (r.environment === "production" ? "deployment" : "rehearsal") ||
      r.goal_sha256 !== outcome.goal_sha256 || r.expectation_sha256 !== outcome.id ||
      r.target !== o.target || r.environment !== o.environment || !pinsValid(r) || !pinsValid(r.source) ||
      pinFields.some((field) => r[field] === r.source[field]) ||
      !outcomeId(r.source.miss) || !outcomeDigest(r.source.miss_sha256)) return null;
  const opened = outcomeTime(r.source.opened_at), deployed = outcomeTime(r.deployed_at);
  const repaired = outcomeTime(r.repair?.reported_at), first = r.first_window;
  if (!(opened <= deployed && deployed <= now) ||
      (r.repair && (!repairValid(r.repair) || !(deployed <= repaired && repaired <= now))) ||
      (first && (!outcomeId(first.record) || !outcomeDigest(first.sha256) ||
        !(deployed <= outcomeTime(first.started_at) && outcomeTime(first.started_at) < outcomeTime(first.admitted_at) &&
          outcomeTime(first.admitted_at) <= now &&
          (!r.repair || repaired <= outcomeTime(first.admitted_at)) &&
          (first.state !== "met" || repaired <= outcomeTime(first.started_at))) ||
        !["met", "missed"].includes(first.state)))) return null;
  if (r.state === "awaiting_reference" ? !!r.repair || !!first : r.state === "awaiting_observation" ? !r.repair || !!first :
      !first || (r.state === "missed_again" ? first.state !== "missed" : r.state !== "restored" || !r.repair || first.state !== "met")) return null;
  const m = outcome.measurement;
  if (m && (m.scope !== r.scope || m.target !== r.target || m.environment !== r.environment ||
      pinFields.some((field) => m[field] !== r[field]))) return null;
  return r;
}

const windowOfOutcome = (seconds: number): string => {
  if (seconds === 0) return "Less than 1 second";
  for (const [size, unit] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const)
    if (seconds % size === 0) return `${seconds / size} ${unit}${s(seconds / size)}`;
  return `${seconds} second${s(seconds)}`;
};

function measurementOf(outcome: ProgramOutcome | undefined, now: number) {
  const m = outcome?.measurement, o = outcome?.observer;
  if (!m || !o || !outcome || m.target !== o.target || m.environment !== o.environment ||
      m.expectation_sha256 !== outcome.id || m.goal_sha256 !== outcome.goal_sha256 ||
      ![m.composite_sha256, m.release_sha256, m.installation_sha256, m.boundary_sha256].every(outcomeDigest) ||
      (m.scope !== "deployment" && m.scope !== "rehearsal") || !outcomeId(m.record) || !outcomeId(m.move) ||
      !outcomeDigest(m.sha256) || !Number.isFinite(m.value) ||
      !Number.isSafeInteger(m.generation) || m.generation < 1 ||
      !Number.isSafeInteger(m.samples) || m.samples < o.min_samples ||
      !Number.isSafeInteger(m.prior_misses) || m.prior_misses < 0 || m.prior_misses >= m.generation) return null;
  const [start, end, observed, expiry] = [m.started_at, m.ended_at, m.observed_at, m.expires_at].map(outcomeTime);
  if (!(start! < end! && end! - start! === outcome.window_seconds * 1000 && end! <= observed! &&
      observed! <= now && observed! < expiry! && expiry! - end! === o.max_age_s * 1000)) return null;
  const meets = outcome.direction === "increase" ? m.value >= outcome.target : m.value <= outcome.target;
  const incident = m.incident;
  const timing = m.timing;
  if (timing) {
    const deployed = outcomeTime(timing.deployed_at), admitted = outcomeTime(timing.admitted_at);
    const opened = outcomeTime(timing.goal_opened_at), met = outcomeTime(timing.first_met_at), restored = outcomeTime(timing.first_restored_at);
    if (!(deployed <= start! && observed! <= admitted && admitted <= now) ||
        (timing.goal_opened_at !== undefined && !(opened <= deployed)) ||
        (timing.first_met_at !== undefined && !(deployed <= met && met <= admitted)) ||
        (timing.first_restored_at !== undefined && !(met <= restored && restored <= admitted))) return null;
  }
  if (!incident && (!meets || m.prior_misses) && !outcome.replacement) return null;
  if (incident) {
    const opened = outcomeTime(incident.opened_at), repaired = outcomeTime(incident.repair?.reported_at);
    const origin = incident.origin, restored = incident.restored;
    if (!outcomeId(incident.miss) || !outcomeDigest(incident.miss_sha256) || !(opened <= now) ||
        (incident.repair && (!repairValid(incident.repair) || !(opened <= repaired && repaired <= now))) ||
        (origin && (!receiptValid(origin) || outcomeTime(origin.admitted_at) > opened || origin.generation > m.generation ||
          ((origin.record === incident.miss) !== (origin.sha256 === incident.miss_sha256)))) ||
        (restored && (!receiptValid(restored) || restored.record !== incident.restored_by || !incident.repair ||
          !(repaired <= outcomeTime(restored.started_at) && outcomeTime(restored.started_at) < outcomeTime(restored.admitted_at) &&
            outcomeTime(restored.admitted_at) <= now) ||
          (timing?.first_restored_at && timing.first_restored_at !== restored.admitted_at)))) return null;
    if (meets) {
      if ((!m.prior_misses && !outcome.replacement) || !incident.repair || incident.state !== "target_restored" ||
          (!restored && incident.restored_by !== m.record) ||
          incident.miss === m.record || start! < repaired) return null;
    } else if (incident.miss !== m.record || incident.miss_sha256 !== m.sha256 || opened < observed! ||
        (incident.restored_by && !restored) || incident.state !== (restored ? "target_restored" : incident.repair ? "awaiting_observation" : "open")) return null;
  }
  return { m, expiry: expiry!, meets };
}

function CustomerOutcome({ goal, current, now, refresh, assignmentOwner, canReviewLocal }: {
  goal: Goal; current: boolean; now?: number; refresh?: () => void; assignmentOwner?: boolean; canReviewLocal?: boolean;
}) {
  const [, rerender] = useState(0);
  const at = now ?? Date.now();
  const outcome = goal.ledger?.outcome;
  const checks = goal.workspace_checks;
  const pinned = checks?.checked ? checks.expectation_sha256 : undefined;
  const accepted = !!outcome && outcomeDigest(goal.goal_sha256) && outcome.goal_sha256 === goal.goal_sha256 &&
    outcomeDigest(outcome.id) && (!pinned || outcome.id === pinned) &&
    [outcome.request_ref, outcome.owner, outcome.metric].every(outcomeId) &&
    Number.isFinite(outcome.baseline) && Number.isFinite(outcome.target) &&
    (outcome.direction === "increase" ? outcome.target > outcome.baseline : outcome.direction === "decrease" && outcome.target < outcome.baseline) &&
    Number.isSafeInteger(outcome.window_seconds) && outcome.window_seconds >= 1 && outcome.window_seconds <= 31_536_000;
  const o = accepted ? outcome?.observer : undefined;
  const observerValid = !!o && outcomeId(o.target) &&
    ["preview", "staging", "production"].includes(o.environment) &&
    Number.isSafeInteger(o.min_samples) && o.min_samples >= 1 &&
    Number.isSafeInteger(o.max_age_s) && o.max_age_s >= 1 && o.max_age_s <= 86_400;
  const checkedComposite = checks?.checked ? checks.composite_sha256 : undefined;
  const replacement = observerValid && outcome ? replacementOf(outcome, at) : null;
  const mixed = !!outcome?.replacement && !replacement;
  const workspaceCurrent = (!checks && !replacement) || (checks?.checked && !checks.held && outcomeDigest(pinned) &&
    outcomeDigest(checkedComposite) && checkedComposite === (replacement?.composite_sha256 ?? outcome?.measurement?.composite_sha256));
  const reading = observerValid && !mixed ? measurementOf(outcome, at) : null;
  const expiry = reading?.expiry ?? null;
  useEffect(() => {
    if (now !== undefined || expiry === null) return;
    const delay = expiry - Date.now();
    if (delay > 0) {
      const timer = setTimeout(() => rerender((n) => n + 1), delay + 10);
      return () => clearTimeout(timer);
    }
  }, [expiry, now]);

  if (!accepted || !outcome) return <Sect title="Customer outcome" id="goal-outcome">
    <p role="status">{outcome || pinned ? "Outcome record unconfirmed" : "No outcome target recorded"}</p>
    <p>{outcome || pinned ? "Refresh this goal and have its owner confirm the target for this exact goal before relying on measurements."
      : "Ask the goal owner to record the metric, baseline, target and observation window."}</p>
    {refresh ? <Button small onClick={refresh}>Refresh goal evidence</Button> : null}
  </Sect>;

  const state = outcome.observation;
  const old = !!reading && (reading.expiry <= at || state === "stale");
  const agrees = !!reading && (state === "met" && reading.meets || state === "missed" && !reading.meets);
  const active = current && workspaceCurrent && agrees && !old;
  const replacementCurrent = !!(replacement && current && workspaceCurrent &&
    (active || (!outcome.measurement && state === "pending")));
  const writerLocal = !!goal.hub_request?.assignment || !!goal.assignment_work;
  const commandReady = !writerLocal && /^[a-f0-9]{16}$/.test(goal.program_id);
  const command = (move: Pick<OutcomeReplacement, "move" | "target" | "environment" | "composite_sha256">) =>
    `loki deploy outcome ${goal.program_id} --move ${move.move} --target ${move.target} --environment ${move.environment} --sha256 ${move.composite_sha256}`;
  const label = active ? `${reading?.m.scope === "rehearsal" ? "Rehearsal target" : "Target"} ${state === "met" ? "met" : "missed"} in this window`
    : old ? agrees && state === "missed" ? "Target missed in the last window. The observation has expired." : "Observation expired or stale" : state === "unavailable" ? "Current installation evidence unavailable" : !current || !observerValid || mixed || (!!(outcome.measurement || replacement) && !workspaceCurrent) ||
      (state !== "pending" && !agrees) || (state === "pending" && !!outcome.measurement)
      ? "Current measurement unavailable" : "Awaiting measurement";
  const incident = reading?.m.incident;
  const incidentCurrent = !!incident && active;
  const restored = incidentCurrent && incident.state === "target_restored" && !!incident.repair;
  const next = writerLocal
    ? !assignmentOwner ? "Ask the machine owner to review the original assignment and its local rehearsal evidence."
      : !canReviewLocal ? "Refresh the original assignment to confirm the local rehearsal and its signed evidence."
      : "Open Local delivery rehearsal and review the exact target and move. Use Independent observation to record a repair reference or import the configured observer’s signed window."
    : replacement
    ? !replacementCurrent ? "Refresh goal evidence before using the replacement instructions. Then review the original miss and the exact replacement move with the owner."
        : !replacement.repair ? "Record the repair against the original miss for this replacement, then ask the independent observer for a new window."
        : active && reading?.meets ? `Review the first recovery receipt and the latest window.${replacement.scope === "rehearsal" ? " This rehearsal does not establish a production outcome." : ""}`
          : "Ask the independent observer for a complete new window on this replacement, then submit the signed report and refresh."
    : incident && incidentCurrent && !restored
    ? incident.repair
      ? "Ask the configured observer to measure a complete new window after the reported repair. Submit it with loki deploy outcome and --report FILE."
      : "Review the missed receipt with the accountable owner. To record a repair reference, use loki deploy outcome with --repair-ref REF, --miss MISS_ID and --by NAME. Then ask the observer for a fresh window."
    : active ? state === "met" ? "Review the scope and receipt before using this result in a release decision."
    : "Review the affected service and receipt with the accountable owner. Record a fresh window after the correction."
    : old && reading && !reading.meets ? "Refresh goal evidence to confirm the missed receipt and installation. If the miss remains current, review it with the owner and record the repair against that receipt before requesting a new window."
    : !observerValid ? "Ask the goal owner to configure the observer, service and environment."
      : label === "Awaiting measurement" ? "Wait for the configured observer to finish the agreed window, then refresh this goal."
        : "Refresh this goal or ask the owner for a current observation of the agreed service and environment.";
  const r = reading?.m;
  const history = r && (active || old || agrees || state === "unavailable") ? r : undefined;
  const lastMiss = history && !active && !reading?.meets && ["missed", "stale", "unavailable"].includes(state);
  const firstMet = history?.timing?.first_met_at;
  const elapsedToMet = (from: string) => windowOfOutcome(Math.floor((outcomeTime(firstMet) - outcomeTime(from)) / 1000));
  return <Sect title="Customer outcome" id="goal-outcome">
    <p role="status" className="lk-name">{label}</p>
    <FactList items={[
      ["Metric", <span className="lk-long">{outcome.metric}</span>],
      ["Baseline and target", `${outcomeNumber(outcome.baseline)} to ${outcomeNumber(outcome.target)} (${outcome.direction})`],
      ["Agreed window", windowOfOutcome(outcome.window_seconds)],
      ["Accountable owner", <span className="lk-long">{outcome.owner}</span>],
      ["Request", <span className="lk-mono lk-long">{outcome.request_ref}</span>],
      ["Service and environment", observerValid && o ? <span className="lk-long">{o.target} in {o.environment}{history?.scope === "rehearsal" ? " rehearsal" : ""}</span> : "Observer unconfirmed"],
      ...(history ? [["Evidence scope", history.scope === "rehearsal" ? "Local rehearsal" : "Configured deployment"]] as [string, string][] : []),
    ]} />
    {replacement ? <div aria-label="Outcome replacement">
      <p className="lk-name">{replacement.scope === "rehearsal" ? "Replacement rehearsal" : "Production replacement"}</p>
      <p>{!replacementCurrent ? "Replacement history. Current evidence is unconfirmed."
        : active && reading?.meets ? "The latest replacement window met the target."
        : replacement.first_window?.state === "missed" ? "The first replacement window missed the target."
        : replacement.repair ? "Repair reference recorded. Awaiting independent observation."
        : "Awaiting a repair reference tied to the original miss."}</p>
      <FactList items={[
        ["Original move and miss", <code className="lk-long">{replacement.source.move} / {replacement.source.miss}</code>],
        ["Original miss SHA-256", <code className="lk-long">{replacement.source.miss_sha256}</code>],
        ["Original incident opened", timeOfOutcome(replacement.source.opened_at)],
        ["Replacement move", <code className="lk-long">{replacement.move}</code>],
        ["Replacement deployed", timeOfOutcome(replacement.deployed_at)],
        ["Replacement combined change", <code className="lk-long">{replacement.composite_sha256}</code>],
        ...(replacement.repair ? [["Operator-reported repair", <><code className="lk-long">{replacement.repair.reference}</code>
          {replacement.repair.by ? <> by {replacement.repair.by} (self-reported)</> : null}, allowed by {replacement.repair.allowed_by ?? "not recorded"}</>]] as [string, ReactNode][] : []),
        ...(replacement.first_window ? [["First replacement window", <><code className="lk-long">{replacement.first_window.record}</code>
          {" "}{replacement.first_window.state}, started {timeOfOutcome(replacement.first_window.started_at)}, accepted {timeOfOutcome(replacement.first_window.admitted_at)}</>],
          ["First replacement window SHA-256", <code className="lk-long">{replacement.first_window.sha256}</code>]] as [string, ReactNode][] : []),
      ]} />
      {replacementCurrent && commandReady ? <details><summary className="lk-tap">Terminal commands for this replacement</summary>
        <p>Read the signed account for the replacement move.</p>
        <p><code className="lk-long">{command(replacement)}</code></p>
        {!replacement.repair ? <>
          <p>Record the operator reference against the exact original miss.</p>
          <p><code className="lk-long">{`${command(replacement)} --repair-ref REF --miss ${replacement.source.miss} --by NAME --from-move ${replacement.source.move}`}</code></p>
        </> : null}
        <p>Submit a fresh report from the configured observer after the repair reference is accepted.</p>
        <p><code className="lk-long">{`${command(replacement)} --report FILE`}</code></p>
      </details> : null}
    </div> : null}
    {history ? <>
      <p>{history.scope === "rehearsal" ? "Rehearsal evidence for the recorded service." : "Deployment evidence for the recorded service and observation window. Release approval is recorded separately."}</p>
      {lastMiss ? <Note tone="warn">The last recorded measurement missed the target. Current results are unconfirmed.</Note> : null}
      {history.prior_misses > 0 ? <p>{history.prior_misses} earlier observation window{history.prior_misses === 1 ? " missed" : "s missed"} the target.</p> : null}
      <FactList items={[
        [active ? "Measured value" : "Last recorded value", outcomeNumber(history.value)],
        ["Observed window", <>{timeOfOutcome(history.started_at)} to {timeOfOutcome(history.ended_at)}</>],
        ["Observer report time", timeOfOutcome(history.observed_at)],
        ...(history.timing ? [
          ["Deployment recorded", timeOfOutcome(history.timing.deployed_at)],
          ["Journal accepted report", timeOfOutcome(history.timing.admitted_at)],
          ...(history.timing.goal_opened_at ? [["Goal opened", timeOfOutcome(history.timing.goal_opened_at)]] : []),
          ...(firstMet ? [["First target met (journal accepted)", timeOfOutcome(firstMet)],
            ["Time from deployment to first met", elapsedToMet(history.timing.deployed_at)],
            ...(history.timing.goal_opened_at ? [["Time from goal opened to first met", elapsedToMet(history.timing.goal_opened_at)]] : [])] : []),
          ...(history.timing.first_restored_at ? [["First recovery (journal accepted)", timeOfOutcome(history.timing.first_restored_at)]] : []),
        ] as [string, ReactNode][] : []),
        ["Evidence expiry", timeOfOutcome(history.expires_at)],
        ["Samples", String(history.samples)],
      ]} />
      {incident ? <div aria-label="Outcome incident">
        <p>{restored && reading?.meets ? "A fresh independent window met the target after the incident."
          : !incidentCurrent ? "Incident history. The current result is unconfirmed."
          : restored ? "The target recovered earlier. The latest window missed."
          : incident.repair ? "Operator repair reference recorded. Awaiting a qualifying independent window."
          : "Outcome incident open."}</p>
        {incident.repair ? <p>Operator reference <code className="lk-long">{incident.repair.reference}</code>{incident.repair.by ? <> by {incident.repair.by} (self-reported)</> : null}, allowed by {incident.repair.allowed_by ?? "not recorded"}, reported {timeOfOutcome(incident.repair.reported_at)}. The independent observation supplies measurement evidence.</p> : null}
        {!replacement && incidentCurrent && !restored && commandReady ? <details><summary className="lk-tap">Terminal commands for this installation</summary>
          {!incident.repair ? <p><code className="lk-long">{`${command(history)} --repair-ref REF --miss ${incident.miss} --by NAME`}</code></p> : null}
          <p><code className="lk-long">{`${command(history)} --report FILE`}</code></p>
        </details> : null}
        <details><summary className="lk-tap">Incident receipts</summary>
          <FactList items={[
            ["Missed window record", <code className="lk-long">{incident.miss}</code>],
            ["Missed window SHA-256", <code className="lk-long">{incident.miss_sha256}</code>],
            ["Opened", timeOfOutcome(incident.opened_at)],
            ...(incident.origin && incident.origin.record !== incident.miss ? [
              ["Original missed window", <code className="lk-long">{incident.origin.record}</code>],
              ["Original miss SHA-256", <code className="lk-long">{incident.origin.sha256}</code>],
              ["Original miss accepted", timeOfOutcome(incident.origin.admitted_at)],
            ] as [string, ReactNode][] : []),
            ...(incident.repair ? [["Repair report record", <code className="lk-long">{incident.repair.record}</code>] as [string, ReactNode]] : []),
            ...(incident.restored_by ? [["First recovery record", <code className="lk-long">{incident.restored_by}</code>] as [string, ReactNode]] : []),
            ...(incident.restored ? [["First recovery SHA-256", <code className="lk-long">{incident.restored.sha256}</code>],
              ["First recovery accepted", timeOfOutcome(incident.restored.admitted_at)]] as [string, ReactNode][] : []),
          ]} />
        </details>
      </div> : null}
      <details><summary className="lk-tap">Measurement receipt</summary>
        <FactList items={[
          ["Move", <code className="lk-long">{history.move}</code>], ["Record", <code className="lk-long">{history.record}</code>],
          ["Generation", String(history.generation)], ["SHA-256", <code className="lk-long">{history.sha256}</code>],
          ["Expectation", <code className="lk-long">{history.expectation_sha256}</code>],
          ["Combined change", <code className="lk-long">{history.composite_sha256}</code>],
          ["Release", <code className="lk-long">{history.release_sha256}</code>],
          ["Installation", <code className="lk-long">{history.installation_sha256}</code>],
          ["Observation boundary", <code className="lk-long">{history.boundary_sha256}</code>],
        ]} />
      </details>
    </> : null}
    {checks && !pinned ? <p className="lk-f2 lk-sm">No signed workspace record links this target to a release.</p> : null}
    <p><strong>Next step</strong> {next}</p>
    {refresh ? <Button small onClick={refresh}>Refresh goal evidence</Button> : null}
  </Sect>;
}
const pick = (gs: readonly Goal[], id: string | null, repo: string | null): Goal | null => gs.find((g) => g.program_id === id && (!repo || g.repo === repo)) ?? null;
/** One read. data stays while a newer read runs or fails, so nothing vanishes under the reader. */
export interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number }

// ---- what a goal is called and what it says, in words ----
const severalRepos = (g: Goal): boolean => (g.repos?.length ?? 0) > 1;
/** A repository's name in words: "." is the goal's own folder, and `<name>~contract` is the second step of one repository (knowledge/change_order.ts). */
const repoWords = (g: Goal, name: string): string => {
  const step = name.endsWith("~contract"), own = step ? name.slice(0, -"~contract".length) : name;
  return `${own === "." || own === "home" ? `${g.repo} (this folder)` : own}${step ? ", the contract step" : ""}`;
};
const partRepo = (g: Goal, p: GoalPart): string => (p.repo && p.repo !== "." ? repoWords(g, p.repo) : g.repo);
const s = (n: number): string => (n === 1 ? "" : "s");
/** The record's own reason in plain words: without the command it may end with. */
function stoppedLine(why: string | null | undefined): string {
  if (!why) return "Stopped: nothing is working on it now.";
  if (/^stopped by you\b/.test(why)) return "Stopped by you.";
  if (/^stopped by a signal\b/.test(why)) return "Stopped: the program working on it was ended.";
  const rounds = /^(\d+) rounds in a row closed no goal line/.exec(why)?.[1];
  return `Stopped: ${rounds ? `${rounds} rounds in a row proved nothing new` : firstSentence(why.replace(/\s*;.*$/s, "").replace(/\s*\(.*\)\s*$/s, "")).replace(/[.\s]+$/, "")}.`;
}
/** What the goal waits for a person to do: the one reading of it, for this page and for the goal's row (lib/model.ts goalWait). */
export { goalWait as waitsFor } from "../lib/model";
/** The questions nobody answered yet, here or anywhere. */
const openQuestions = (g: Goal): Goal["questions"] => g.questions.filter((q) => q.answered === undefined);
/** Parts that still count: one planned again in a later round is replaced by its newer self. */
const liveParts = (g: Goal): GoalPart[] => g.parts.filter((p) => p.state !== "superseded");
const running = (g: Goal): number[] => liveParts(g).flatMap((p, i) => (p.state === "running" ? [i + 1] : []));
/** Stopped by a person while Loki still works on it: no process is signalled, so the part or the planning that is under way ends first, and costs money until then. */
export const stopping = (g: Goal): boolean => g.wanted === "stopped" && g.state !== "finished" && g.opened_by.alive === true;
/** Stopped, with nothing at work: the only time it can be continued. */
export const isStopped = (g: Goal): boolean => !stopping(g) && g.state !== "finished" && (g.state === "stopped" || g.wanted === "stopped");
/** The promised lines, counted. changed: lines whose proof the Hub found changed after it was sealed; they are not counted as proven. */
export function countOf(g: Goal): { proven: number; changed: number; open: number; dropped: number; total: number } {
  const a = g.acceptance, dropped = a.dropped.length, changed = (a.lines ?? []).filter((l) => brokenProof(g, l)).length;
  return { proven: a.proven - changed, changed, open: a.total - a.proven - dropped, dropped, total: a.total };
}
const listed = (xs: readonly (string | number)[]): string => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : String(xs[0] ?? ""));
const partNames = (now: number[]): string => `part${s(now.length)} ${listed(now)}`;

/** The one plain sentence of a goal. */
export function sentenceOf(g: Goal): string {
  const outcome = finishedGoalOutcome(g);
  const hold = workerHold(g);
  if (hold) return `Code finished. ${hold[0]}.${outcome?.state === "missed" ? " The measured target was missed." : ""}`;
  if (outcome) return outcome.sentence;
  const c = countOf(g), parts = liveParts(g), done = parts.filter((p) => p.state === "done").length, wait = goalWait(g), now = running(g);
  if (g.state === "finished") {
    if (!c.total) return "Finished. It wrote down no lines to prove.";
    const and = c.dropped ? ` and ${c.dropped} dropped` : "", check = `${c.changed} proof${c.changed === 1 ? " was changed afterwards and needs" : "s were changed afterwards and need"} a check`;
    if (c.open > 0) return `Finished with ${c.open} line${s(c.open)} not proven${and}.${c.changed ? ` Also, ${check}.` : ""}`;
    return c.changed ? `Finished, but ${check}.` : `Finished: ${c.proven} of ${c.total} line${s(c.total)} proven${and}.`;
  }
  if (wait) return `Waiting for you: ${wait.say}.`;
  if (stopping(g)) return now.length ? `Stopping. ${partNames(now).replace(/^p/, "P")} of ${parts.length} ${now.length === 1 ? "is" : "are"} still running.` : "Stopping. Loki is ending the step it is on.";
  if (isStopped(g)) return stoppedLine(g.stop_reason);
  if (g.state === "unknown") return `Started on another computer (${g.opened_by.host}), so this page cannot tell whether it is running.`;
  if (g.state === "waiting") {
    const w = g.waiting_for, at = w?.resets_at ? Date.parse(w.resets_at) : NaN;
    if (w?.reason === "an answer") return openQuestions(g).length || !g.questions.length ? "Waiting for an answer." : "Your answer was sent. Loki reads it before the next round of parts.";
    if (w?.reason !== "usage_limit") return `Waiting: ${w?.reason ?? "for its next step"}.`;
    return `Waiting for your AI provider's usage limit to reset${Number.isFinite(at) ? `, ${new Date(at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : ""}.`;
  }
  if (now.length) return `Working on ${partNames(now)} of ${parts.length}.`;
  return parts.length ? `Planning the next parts. ${done} of ${parts.length} ${parts.length === 1 ? "is" : "are"} done.` : "Planning the first parts.";
}
/** What to do now, with no command in it: `loki status` words its own next step for a terminal, and that text is under Details. */
const assignmentStatus: Record<GoalAssignmentWork["state"], [string, string]> = {
  leased: ["Worker lease confirmed", "Open the assigned run when the Hub can confirm one."],
  waiting: ["Waiting for a worker", "Refresh this goal to check for a worker."],
  held: ["Queue item held", "Check retained evidence in Goal assignments before deciding what to do next."],
  paused: ["Work is paused", "Review the stop in the Hub before taking further action."],
  access_unavailable: ["Operator access unavailable", "Ask an administrator to review the original operator’s access."],
  done: ["Queue item marked done", "The Hub has no confirmed worker result here. Review the original queue item."],
  failed: ["Queue item failed", "Review the original queue item and any confirmed run."],
  cancelled: ["Queue item cancelled", "Check the original assigned work before deciding what to do next."],
  unknown: ["Current worker unconfirmed", "Refresh or inspect the original queue item before taking action."],
};
type AssignmentProgress = NonNullable<GoalAssignmentWork["progress"]>;
const progressStatus: Record<AssignmentProgress["phase"], [string, string]> = {
  claimed: ["Worker claim recorded", "Wait for the machine owner to accept this assignment."],
  accepted: ["Owner accepted the assignment", "Check the original assignment for a planning update."],
  planning: ["Planning started", "Review the plan and assigned metric when they are ready."],
  approved: ["Owner approved the plan", "The worker still needs to confirm the approval before building."],
  resuming: ["Owner accepted continuation", "The assigned worker still needs to confirm it can continue."],
  executing: ["Worker execution recorded", "Check the assigned run for its result."],
  committed: ["Worker result recorded", "Review the assigned run and any separate outcome evidence."],
  settled: ["Owner recorded existing signed local output", "Review the settlement and any separate verification or delivery evidence."],
  reconcile: ["Worker result needs reconciliation", "Check retained evidence in Goal assignments and share the original request references with the Hub owner."],
  cancelled: ["Worker cancellation recorded", "Review the cancellation on the original queue item."],
};
const assignmentDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const assignmentWatch = (value: unknown): value is string => typeof value === "string" && /^rq-[0-9]{14}-[a-f0-9]{8}$/.test(value);
function assignmentProgressOf(work: GoalAssignmentWork) {
  const p = work.progress;
  if (!p || !Object.hasOwn(progressStatus, p.phase) || !Number.isSafeInteger(p.lease_epoch) || p.lease_epoch < 1 ||
      !assignmentDigest(p.worker_claim_sha256) || typeof p.updated_at !== "string") return null;
  const at = Date.parse(p.updated_at);
  if (!Number.isFinite(at) || at > Date.now() || new Date(at).toISOString() !== p.updated_at) return null;
  if (work.state === "cancelled") return p.phase === "cancelled" ? p : null;
  if (work.state === "done") return p.phase === "reconcile" ||
    (assignmentDigest(p.result_sha256) && (p.phase === "committed" ||
      (p.phase === "settled" && assignmentDigest(p.review_sha256)))) ? p : null;
  return work.state === "leased" && p.phase !== "committed" && p.phase !== "settled" && p.phase !== "cancelled" ? p : null;
}

function assignmentTerminalOf(work: GoalAssignmentWork, progress: AssignmentProgress | null, owner?: boolean) {
  const terminal = progress?.terminal;
  if (!owner || progress?.phase !== "committed" || progress.lease_epoch !== 1 || !terminal ||
      !assignmentDigest(terminal.assignment_sha256) || terminal.assignment_sha256 !== work.assignment_sha256 ||
      !assignmentDigest(terminal.outcome_id) || terminal.outcome_id !== work.agreement?.id ||
      !assignmentDigest(terminal.output_sha256) || terminal.output_sha256 !== progress.result_sha256 ||
      !assignmentDigest(terminal.receipt_target) || !assignmentDigest(terminal.receipt_digest) ||
      !assignmentDigest(progress.plan_revision) || !assignmentDigest(progress.hub_plan_sha256) ||
      !assignmentWatch(progress.start_watch) || !assignmentWatch(progress.resume_watch) || progress.start_watch === progress.resume_watch ||
      (work.approval_history && (work.approval_history.outcome_id !== terminal.outcome_id ||
        work.approval_history.revision !== progress.plan_revision))) return null;
  return terminal;
}
const delegatedGoal = (g: Goal): boolean => !!(g.hub_request?.assignment || g.assignment_work);
/** Finishing the build cannot resolve a missing worker result or an unrelated assignment. */
function workerHold(g: Goal): [string, string] | null {
  if (g.state !== "finished" || !delegatedGoal(g)) return null;
  const w = g.assignment_work, a = g.hub_request?.assignment;
  if (!w) return assignmentStatus.unknown;
  if (w.state !== "done") return assignmentStatus[w.state] ?? assignmentStatus.unknown;
  const p = assignmentProgressOf(w);
  if (!p) return assignmentStatus.done;
  if (p.phase === "reconcile") return progressStatus.reconcile;
  if (g.request_unavailable || !validHubRequest(g.hub_request) || !a || a.owner !== w.operator ||
      a.request_ref !== w.request_ref || a.assignment_sha256 !== w.assignment_sha256 ||
      a.workspace_sha256 !== w.workspace_sha256 || a.receiver_sha256 !== w.receiver_sha256 ||
      ((a.workspace_sha256 !== undefined || w.program_id !== undefined) && w.program_id !== g.program_id)) return assignmentStatus.unknown;
  return null;
}
export function nextOf(g: Goal): string {
  const hold = workerHold(g);
  if (hold) return hold[1];
  if (g.state === "finished" && g.workspace_checks?.held) return "Check the workspace record below before relying on these changes.";
  const outcome = finishedGoalOutcome(g);
  if (outcome) return outcome.state === "missed" ? "Read Customer outcome on this page. Review the linked incident and confirm the recovery path before starting a repair."
    : outcome.state === "met" || outcome.state === "rehearsal" ? "Read Customer outcome for the measured environment and window."
    : "Refresh Customer outcome for current evidence and any recovery steps.";
  if (g.state === "finished") return countOf(g).changed ? "Nothing more will run. Look at the lines marked Check this before you rely on the result."
    : severalRepos(g) && g.repos!.some((r) => r.pull_request) ? "This goal is finished. Check each pull request on the code host to see whether it merged."
    : g.pull_request ? "This goal is finished. Check the pull request on the code host to see whether it merged." : "Nothing more will run. Each finished part below carries its own proof.";
  if (delegatedGoal(g)) {
    const assigned = g.assignment_work;
    if (assigned && assigned.state !== "leased" && assigned.state !== "waiting") {
      const progress = assignmentProgressOf(assigned);
      return progress ? progressStatus[progress.phase][1] : assignmentStatus[assigned.state]?.[1] ?? assignmentStatus.unknown[1];
    }
    if (g.hub_consent === "unconfirmed") return "Hub could not confirm the retained Go decision. Refresh and check the original assignment.";
    if (g.hub_consent === "awaiting" && g.plan_waits && !g.request_unavailable)
      return "Review the assigned metric and plan, then press Go as the machine owner.";
    if (g.hub_consent === "recorded" && !g.request_unavailable)
      return "Hub recorded Go for this plan. The assigned worker still has to confirm it before building.";
    if (!g.assignment_work) return "Refresh this goal or check the original worker assignment.";
    const progress = assignmentProgressOf(g.assignment_work);
    return progress ? progressStatus[progress.phase][1] : assignmentStatus[g.assignment_work.state]?.[1] ?? assignmentStatus.unknown[1];
  }
  if (g.request_unavailable) return "Refresh the goal to confirm the original Hub request.";
  if (g.hub_request && g.hub_consent === "awaiting" && g.plan_waits) return "Review the plan and success metric, then press Go as the machine owner.";
  if (g.hub_request && g.hub_consent === "awaiting" && isStopped(g)) return "Continue planning on this computer. Work waits for the machine owner’s approval.";
  const wait = goalWait(g); if (wait) return wait.how;
  if (stopping(g)) return `No new part starts. When ${running(g).length === 0 ? "that step ends" : running(g).length === 1 ? "that part ends" : "those parts end"}, you can continue the goal.`;
  if (isStopped(g) && g.hub_request && (g.hub_consent === "recorded" || g.hub_consent === "approved"))
    // the button is offered only for a request and a saved record that can be read (Continue)
    return validHubRequest(g.hub_request) && typeof g.resume_revision === "string" && outcomeDigest(g.resume_revision)
      ? "Choose Continue local goal to resume on this computer." : "Refresh the goal to confirm its request, saved record and checkout.";
  if (isStopped(g)) return "Continue it when you like. Finished parts are kept.";
  if (g.state === "unknown") return "Open the Hub on that computer to follow it.";
  const stuck = liveParts(g).filter((p) => p.where?.waits).length; // a part on a runner that a person has to help, listed under Waiting on you
  if (stuck) return `${stuck === 1 ? "One part waits" : `${stuck} parts wait`} for you. See Waiting on you below.`;
  return g.state === "waiting" ? "Nothing to do. It goes on by itself." : "Nothing to do now.";
}
/** The word and the mark of a goal that has no State mark of its own (finished, stopped, stopping, not known), and for the one that has. */
export function chipOf(g: Goal): { word: string; /** a person should look at it, or nothing moves */ weight?: Weight } {
  const outcome = finishedGoalOutcome(g);
  if (workerHold(g)) return { word: "Check assignment", weight: "look" };
  if (g.workspace_checks?.held) return { word: "Check workspace", weight: "look" };
  if (outcome) return outcome.state === "missed" ? { word: "Target missed", weight: "look" }
    : outcome.state === "met" ? { word: g.outcome_finish?.environment === "staging" ? "Staging target met" : g.outcome_finish?.environment === "preview" ? "Preview target met" : "Target met" }
    : outcome.state === "rehearsal" ? { word: "Rehearsal met", weight: "quiet" } : { word: "Code finished", weight: "quiet" };
  if (g.state === "finished") return g.acceptance.total > 0 && countOf(g).proven === g.acceptance.total ? { word: "Finished" } : { word: "Finished", weight: "look" };
  if (goalWait(g)) return { word: "Needs you", weight: "look" };
  if (stopping(g)) return { word: "Stopping", weight: "quiet" };
  if (isStopped(g)) return { word: "Stopped", weight: "quiet" };
  if (g.state === "running") return { word: "Running" };
  return g.state === "waiting" ? { word: "Waiting", weight: "quiet" } : { word: "Not known", weight: "quiet" };
}
/** What it cost so far. A run without a price is named, never counted as nothing. */
export function costOf(g: Goal): string {
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const money = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const amount = (n: number): string => n === 0 ? "$0.00" : n < 0.005 ? "less than $0.01" : usd(n);
  const ledger = g.ledger;
  if (ledger?.usd_tracked !== undefined) {
    const { usd: known, usd_tracked: tracked, usd_unmeasured: unpriced } = ledger;
    if (!count(tracked) || !count(unpriced) || unpriced > tracked) return "not measured";
    if (tracked === 0) return "no model charges recorded";
    if (!money(known) || (unpriced === tracked && (!money(ledger.usd_partial) || ledger.usd_partial !== known))) return "not measured";
    return unpriced ? `${amount(known)} known (${unpriced} of ${tracked} tracked charges ${ledger.usd_partial === undefined ? "unpriced" : "incomplete"})` : amount(known);
  }
  if (g.cost_runs === 0 && g.cost_measured === 0) return "no part has run yet";
  if (!count(g.cost_runs) || !count(g.cost_measured) || g.cost_measured === 0 ||
      g.cost_measured > g.cost_runs || !money(g.usd_so_far)) return "not measured";
  return g.cost_measured < g.cost_runs ? `${amount(g.usd_so_far)} (${g.cost_measured} of ${g.cost_runs} parts priced)` : amount(g.usd_so_far);
}
/** The registry's own word on long goals: code only until a real run is recorded (loki-ts/src/cli/registry.ts, `loki start --program`). */
export const unprovenYet = (): boolean => { const f = REGISTRY.find((c) => c.name === "start")?.flags?.find((x) => x.name === "--program"); return !f || evidenceOf(f).cls === "code-only"; };
const NEW_LINE = "Long goals are new: no run on a real project has been recorded yet. Each finished part carries its own proof.";
export const NOT_HERE = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.";

// ---- one goal ----
/** The part an id names: the one whose receipt is asked for, else the one that counts now (an id planned again in a later round is in the list twice). */
const partOf = (g: Goal, id: string, receipt?: string): GoalPart | undefined => { const ps = g.parts.filter((p) => p.id === id); return ps.find((p) => receipt && p.receipt === receipt) ?? ps.find((p) => p.state !== "superseded") ?? ps.at(-1); };
/** A part's name, linked to its run's page when the Hub has that run. */
const PartName = ({ p }: { p: GoalPart }) => (p.run ? <a href={href.run(p.run.source_id, p.run.run_id)}>{p.title}</a> : <>{p.title}</>);
/** The label of a part's result: the Hub's own when it has the run (it checks the receipt), else the receipt's. None while it has no result, and none for a
 *  lost part, whose proof was for work that is gone. */
const resultOf = (p: GoalPart): string | null => { const l = p.run?.label ?? p.label ?? null; return p.run_id && p.state !== "lost" && l && l.toUpperCase() !== "RUNNING" ? l : null; };
/** A line counted as proven whose proof the Hub found changed after it was sealed. */
const brokenProof = (g: Goal, l: GoalLine): boolean => l.state === "proven" && !!l.proven_by && tampered(partOf(g, l.proven_by.part, l.proven_by.receipt));
const tampered = (p: GoalPart | undefined): boolean => /^TAMPERED/i.test(p ? resultOf(p) ?? "" : "");
/** The Proof mark of a result label (the one display mapper, lib/model.ts through labelText); a label with no mark of its own is a Tag with its words. */
const ResultMark = ({ label }: { label: string }) => { const p = proofWord(labelText(label)); return p ? <LabelWord label={p} /> : <Tag>{labelText(label)}</Tag>; };
/** What came of an act, as a note; focus goes to it when the sender asks, so a screen reader hears it. */
const Told = ({ t, bad, hold }: { t: string; bad: boolean; hold?: RefObject<HTMLDivElement | null> }) => <div ref={hold} tabIndex={-1}><Note tone={bad ? "bad" : "ok"}>{t}</Note></div>;
// Link only to unique detail sections. Repeated offer cards do not get shared IDs.
const evidenceSections = {
  "goal-hub-request": "Request", "goal-assignment": "Worker", "goal-ledger": "Requirements",
  "goal-promises": "Requirements", "goal-parts": "Work", "goal-workspace": "Repositories",
  "goal-rehearsal": "Local delivery", "goal-outcome": "Outcome",
} as const;
type EvidenceSection = keyof typeof evidenceSections;

function GoalEvidence({ sections }: { sections: EvidenceSection[] }) {
  return <nav className="lk-door-act lk-evidence" aria-label="Goal evidence">
    {sections.map((id) => <button key={id} type="button" className="lk-btn" aria-controls={id} onClick={() => {
      // The route owns location.hash. Move the reading position without navigating away.
      const heading = document.getElementById(id);
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: "start", inline: "nearest" });
    }}>{evidenceSections[id]}</button>)}
  </nav>;
}

/** One section of the goal's page. */
function Sect({ title, count, id, children }: { title: string; count?: string; id: string; children: ReactNode }) {
  const link = Object.hasOwn(evidenceSections, id) ? { id, tabIndex: -1 } : {};
  return <section className="lk-sect" aria-label={title} data-testid={id}><h2 {...link}>{title}{count ? <> <span className="lk-f3">{count}</span></> : null}</h2>{children}</section>;
}

type Impact = {
  workspace: string; seed: string; pin: string | null;
  affected: { repo: string; head: string | null; owners: { owner: string }[]; reasons: { repo: string; basis: string }[] }[];
  review: string[]; unconfirmed: string[];
};

export function ImpactReview({ preview, checked }: { preview: Impact; checked: boolean }) {
  return <div className="lk-field">
    <h3>Suggested scope for {preview.seed}</h3>
    <p>Review only. This preview adds no work to the plan.</p>
    {checked && <p role="status">The workspace still matches this preview.</p>}
    <ol>
      {preview.affected.map(item => <li key={item.repo} className="lk-long">
        <b>{item.repo}</b> <code>{item.head ?? "Revision unavailable"}</code>
        <p>Owners {item.owners.map(o => o.owner).join(", ") || "Unknown"}</p>
        {item.reasons.map(r => <p key={r.repo}>After {r.repo}. {r.basis}</p>)}
      </li>)}
    </ol>
    {preview.unconfirmed.length > 0 && <Note tone="warn">Unconfirmed checkouts. {preview.unconfirmed.join(", ")}. Check these before relying on the preview.</Note>}
    {preview.review.length > 0 && <><h3>Links and dependencies to review</h3>
      <ul>{preview.review.map((line, i) => <li className="lk-long" key={i}>{line}</li>)}</ul></>}
  </div>;
}

function WorkspaceReview({ goal }: { goal: Goal }) {
  const [options, setOptions] = useState<{ name: string; repos: string[] }[]>();
  const [preview, setPreview] = useState<Impact>();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const clear = () => { setPreview(undefined); setChecked(false); setError(""); };
  const load = async (selection?: string, pin?: string) => {
    clear();
    setBusy(true);
    try {
      const path = "/v1/workspace?" + new URLSearchParams({ impact: "1", goal: goal.program_id, repo: goal.repo });
      if (!selection) {
        const result = await hubGet<{ workspaces: { name: string; repos: string[] }[] }>(path);
        setOptions(result.workspaces);
      } else {
        const [workspace, seed] = JSON.parse(selection) as [string, string];
        const query = new URLSearchParams({ workspace, seed, ...(pin ? { pin } : {}) });
        const result = await hubGet<Impact>(path + "&" + query, { fresh: true, timeoutMs: 32_000 });
        if (result.workspace !== workspace || result.seed !== seed || (pin && result.pin !== pin)) throw new Error();
        setPreview(result);
        setChecked(!!pin);
      }
    } catch {
      setError(pin ? "The review could not be confirmed. Preview the workspace again." : "Workspace review unavailable. Check the local configuration and access.");
    } finally { setBusy(false); }
  };
  return <details>
    <summary className="lk-tap">Review workspace impact</summary>
    {!options ? <Button disabled={busy} onClick={() => void load()}>Find local workspaces</Button> :
      <form onSubmit={e => {
        e.preventDefault();
        const selection = new FormData(e.currentTarget).get("selection");
        if (typeof selection === "string" && selection) void load(selection);
      }}>
        <label>Workspace and starting repository
          <select name="selection" required disabled={busy} onChange={clear}>
            <option value="">Choose a repository</option>
            {options.flatMap(ws => ws.repos.map(seed => {
              const value = JSON.stringify([ws.name, seed]);
              return <option key={value} value={value}>{ws.name} / {seed}{seed === goal.origin ? " (goal repository)" : ""}</option>;
            }))}
          </select>
        </label>
        <Button type="submit" disabled={busy}>Preview impact</Button>
      </form>}
    {error && <p role="alert">{error}</p>}
    {preview && <ImpactReview preview={preview} checked={checked} />}
    {preview?.pin && <Button disabled={busy} onClick={() => void load(JSON.stringify([preview.workspace, preview.seed]), preview.pin!)}>Recheck revisions</Button>}
  </details>;
}

type WorkspaceReading = Extract<WorkspaceChecks, { checked: true }>["observations"][number];

function workspaceLabel(o: WorkspaceReading, index: number) {
  switch (o.phase) {
    case "base": return "Base";
    case "expanded": return "Before contract removal";
    case "final": return "Final";
    case "command": return "Integration command";
    case "without": return `Without the change in ${o.without}`;
    case "forward":
    case "reverse": {
      const undo = o.phase === "reverse";
      if (!o.service) return !undo && !index ? "Starting versions" : "Unidentified step";
      if (o.change === "retire") return `${undo ? "Restore" : "Remove"} the old interface in ${o.service}`;
      if (o.change === "expand") return `${undo ? "Remove" : "Add"} the new interface in ${o.service}`;
      return `${undo ? "Revert" : "Update"} ${o.service}`;
    }
    default: return "Other check";
  }
}

function WorkspaceRecord({ checks }: { checks: WorkspaceChecks }) {
  if (!checks.checked) return <Sect title="Workspace checks" id="goal-workspace"><Note tone="warn">{checks.held}</Note></Sect>;
  const goal = checks.observations.filter((r) => r.phase !== "forward" && r.phase !== "reverse");
  const upgrade = checks.observations.filter((r) => r.phase === "forward");
  const rollback = checks.observations.filter((r) => r.phase === "reverse");
  const phased = !!(checks.steps || upgrade.length || rollback.length);
  const group = (title: string, rows: WorkspaceReading[], due?: number) => {
    const missing = Math.max(0, (due ?? rows.length) - rows.length);
    return <>
      {phased ? <h3 className="lk-line">{title}</h3> : null}
      {rows.length ? <ol className="lk-left" aria-label={title}>{rows.map((o, i) => {
        const expectFailure = o.phase === "base" || o.phase === "without";
        const outcome = o.result === "assertion" && o.exit === 1 ? expectFailure ? "Failed as expected" : "Failed" : o.result === "pass" && o.exit === 0 ? expectFailure ? "Unexpected pass" : "Passed" : "Unconfirmed";
        return <li key={i}><span className="lk-f3">{i + 1}</span><details className="lk-long">
          <summary className="lk-tap">{workspaceLabel(o, i)}</summary>
          <p className="lk-sm lk-f2">Exit code {o.exit}</p>
          {checks.members.map((m) => <p key={m.id} className="lk-long">{m.id} <code>{o.commits[m.id] ?? "Not recorded"}</code></p>)}
        </details><span className="lk-sm">{outcome === "Passed" || outcome === "Failed as expected" ? outcome : <b>{outcome}</b>}</span></li>;
      })}</ol> : null}
      {missing ? <p className="lk-f2">{missing} {missing === 1 ? "step was" : "steps were"} not checked.</p> : null}
    </>;
  };
  return <Sect title="Workspace checks" id="goal-workspace">
    <p className="lk-long"><b>{checks.name}</b> · Signed record checked · {checks.members.length} {checks.members.length === 1 ? "repository" : "repositories"}</p>
    {checks.held ? <Note tone="warn">Held. {checks.held}</Note> : null}
    {checks.members.some((m) => m.base === m.head) ? <p className="lk-long">Unchanged: {checks.members.filter((m) => m.base === m.head).map((m) => m.id).join(", ")}</p> : null}
    {checks.observations.length ? group("Goal checks", goal) : <p className="lk-f2">No workspace test was recorded.</p>}
    {phased ? <>
      <p className="lk-f2">Loki tested these versions together on local copies. Open a step to see the exact commits.</p>
      {group("Upgrade", upgrade, checks.steps ? checks.steps + 1 : undefined)}
      {group("Rollback", rollback, checks.steps)}
    </> : null}
    <details className="lk-long"><summary className="lk-tap">Commits by repository</summary>
      {checks.members.map((m) => <div key={m.id}><b>{m.id}</b><p>Base <code>{m.base}</code></p>{m.expanded ? <p>Before contract removal <code>{m.expanded}</code></p> : null}<p>{m.base === m.head ? "Unchanged" : "Final"} <code>{m.head}</code></p></div>)}
    </details>
  </Sect>;
}

/** The marks of a list of lines: a mark, the words, the state, and under them why. */
function LineList({ rows, label }: { rows: { id: string; bar: LineState; text: string; word: ReactNode; why?: ReactNode }[]; label: string }) {
  return (
    <ul className="lk-left" aria-label={label} data-testid="goal-lines">
      {rows.map((r) => <li key={r.id}><LineBar state={r.bar} /><div><span>{r.text}</span>{r.why ? <p className="lk-f2 lk-sm">{r.why}</p> : null}</div><span className="lk-sm">{r.word}</span></li>)}
    </ul>
  );
}
function Promises({ g }: { g: Goal }) {
  const a = g.acceptance, n = countOf(g), lines: GoalLine[] | null = a.lines ?? null, over = g.state === "finished";
  const say: Record<GoalLine["state"], string> = { proven: "Proven", open: over ? "Not proven" : "Not proven yet", dropped: "Dropped" };
  const rows = lines ?? a.dropped.map((d): GoalLine => ({ ...d, state: "dropped", proven_by: null }));
  return (
    <Sect title="What the goal promised" id="goal-promises" count={a.total ? `${n.proven} of ${n.total} proven${n.changed ? `, ${n.changed} to check` : ""}` : undefined}>
      {a.total === 0 ? <p className="lk-f2">{over ? "No line was written down for this goal." : "Loki writes the lines here when it plans the first parts."}</p>
        : lines ? null : <p className="lk-f2">{n.open ? `${n.open} ${n.open === 1 ? "line is" : "lines are"} not proven${over ? "" : " yet"}. ` : ""}The words of each line are in the goal's own record, named under Details.</p>}
      {rows.length ? <LineList label="What the goal promised" rows={rows.map((l) => {
        const by = l.proven_by ? partOf(g, l.proven_by.part, l.proven_by.receipt) : undefined, broken = brokenProof(g, l);
        return {
          id: l.id, text: l.text, bar: broken ? "failed" : l.state === "proven" ? "proven" : l.state === "dropped" ? "unchecked" : "not",
          word: broken ? "Check this" : say[l.state],
          why: l.state === "proven" ? <>{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Proven by "}{by ? <PartName p={by} /> : "an earlier part"}</>
            : l.state === "dropped" ? (l.reason ? `Why: ${l.reason}` : "No reason was written down.") : undefined,
        };
      })} /> : null}
    </Sect>
  );
}

/** What an order that carries a line is doing, in words. */
const ORDER_WORD: Record<GoalPart["state"], string> = { done: "is done", running: "is being built now", held: "needs another try", lost: "is planned again", superseded: "was planned again", "not started": "has not started" };
/** An order of a line: its title, the page of its run, and the signed statement of what it proved. */
function Order({ g, id, statement }: { g: Goal; id: string; statement?: string }) {
  const p = partOf(g, id, statement);
  if (!p) return <>an order this page does not know ({id})</>;
  return <><PartName p={p} />{statement && p.run ? <> (<a href={href.run(p.run.source_id, p.run.run_id, "proof")}>its statement</a>)</> : null}</>;
}
function ledgerRow(g: Goal, l: LedgerLine): { id: string; bar: LineState; text: string; word: ReactNode; why: ReactNode } {
  const broken = !!l.shown_by && tampered(partOf(g, l.shown_by.order, l.shown_by.statement));
  const asks = l.state === "open" && !!l.proposed_drop;
  const word = broken ? "Check this" : l.state === "shown" ? "Shown" : l.state === "dropped" ? "Left out" : asks ? "Needs you" : g.state === "finished" ? "Not shown" : "Not shown yet";
  const orders = l.carried_by.filter((id) => partOf(g, id));
  const why = (
    <>
      {l.state === "shown" && l.shown_by ? <>{broken ? "The proof was changed after it was sealed, so do not rely on it: " : "Shown by "}<Order g={g} id={l.shown_by.order} statement={l.shown_by.statement} /></> : null}
      {l.state === "dropped" ? `${l.dropped?.reason ? `Why: ${l.dropped.reason.replace(/[.\s]+$/, "")}. ` : ""}Agreed by ${l.dropped?.agreed_by ?? "a person"}${l.dropped?.at ? ` on ${l.dropped.at.slice(0, 10)}` : ""}.` : null}
      {asks ? <>Loki proposes to leave it out: {l.proposed_drop!.replace(/[.\s]+$/, "")}. It stays until you agree. </> : null}
      {l.state === "open" && orders.length ? orders.map((id, i) => <span key={id}>{i ? "; " : ""}<Order g={g} id={id} /> {ORDER_WORD[partOf(g, id)!.state]}</span>) : null}
      {l.state === "open" && !orders.length && !asks ? "No order carries it yet." : null}
    </>
  );
  return { id: l.id, text: l.text, word, why, bar: broken ? "failed" : l.state === "shown" ? "proven" : l.state === "dropped" ? "unchecked" : "not" };
}
/** The goal line by line, from its ledger: what is shown and by which order, what is left and who works on it, what was left out and who agreed. */
function LedgerLines({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const total = ledger.shown + ledger.open + ledger.dropped;
  const rank = { open: 0, shown: 1, dropped: 2 } as const;
  const lines = [...ledger.lines].sort((a, b) => Number(!!b.proposed_drop) - Number(!!a.proposed_drop) || rank[a.state] - rank[b.state]);
  return (
    <Sect title="The goal, line by line" id="goal-ledger" count={total ? `${ledger.shown} of ${total} shown` : undefined}>
      <p className="lk-f2">{total === 0 ? (g.state === "finished" ? "No line was written down for this goal." : "Loki writes the lines here before it plans the first orders.")
        : `${ledger.open ? `${ledger.open} ${ledger.open === 1 ? "line is" : "lines are"} left` : "Nothing is left"}${ledger.dropped ? `, and ${ledger.dropped} ${ledger.dropped === 1 ? "was" : "were"} left out with agreement` : ""}.`}</p>
      {lines.length ? <LineList label="The goal, line by line" rows={lines.map((l) => ledgerRow(g, l))} /> : null}
    </Sect>
  );
}
/** Who has to do something for the goal to go on, now. The answers themselves are given below, or on Needs you with everything else that waits. */
function Needed({ g, ledger }: { g: Goal; ledger: Ledger }) {
  const wait = goalWait(g);
  const asks = g.state === "finished" || isStopped(g) ? [] : ledger.asks.open.filter((a) => a.kind !== "repository" && a.kind !== "hold");
  const drops = ledger.lines.filter((l) => l.proposed_drop).length;
  const said = asks.filter((a) => a.kind !== "drop").map((a) => a.text);
  const you = wait !== null || asks.length > 0;
  const words = [wait ? `${wait.say.charAt(0).toUpperCase()}${wait.say.slice(1)}` : "", wait?.kind !== "ask" && asks.some((a) => a.kind === "drop") ? `${drops || 1} line${s(drops || 1)} Loki wants to leave out` : ""].filter(Boolean).join(", and ");
  return (
    <Sect title="Who is needed now" id="goal-needed">
      {!you ? <p className="lk-f2">{g.state === "finished" ? "Nobody. The goal is finished." : isStopped(g) ? "Nobody, until someone continues it." : "Nobody. It goes on by itself."}</p> : <>
        <p><b>You.</b> {words || (g.plan_waits ? "Its plan needs your go" : "Loki asked something about the goal")}.</p>
        {said.length ? <ul className="lk-left" aria-label="What Loki asked">{said.map((t) => <li key={t}><span>{t}</span><span /></li>)}</ul> : null}
        <div><Button href={href.home()}>Everything waiting on you</Button></div>
      </>}
    </Sect>
  );
}

const GROUPS: { name: string; /** once the goal is finished */ over?: string; /** while it is stopped */ still?: string; has: GoalPart["state"][] }[] = [
  { name: "Running", still: "Stopped midway", has: ["running"] }, { name: "Done", has: ["done"] },
  { name: "Not started", has: ["not started"] }, { name: "Needs another try", over: "Left out of the result", has: ["held", "lost"] },
];
/** Why a part stands where it stands, in plain words, worked out from its state: the record's own note is written for a terminal, and is under Details. */
function noteOf(g: Goal, p: GoalPart): string | null {
  const note = p.note ?? "", over = g.state === "finished", waits = /^waits on (.+?)(?:, which did not land)?$/.exec(note)?.[1], names = waits && listed(waits.split(", ").map((id) => partOf(g, id)?.title ?? id));
  if (p.state === "done") return null;
  if (p.state === "lost") return `Its work is no longer on the goal's branch${over ? "" : ", so Loki plans it again"}.`;
  if (p.state === "running") return /its process is gone/.test(note) || isStopped(g) ? "It stopped with the goal, and goes on when you continue it." : null;
  if (p.state === "held") {
    const q = over ? undefined : g.questions.find((x) => x.run_id === p.run_id), l = resultOf(p);
    if (q) return q.answered === undefined ? "It needs your answer." : "Your answer was sent, so Loki plans it again.";
    if (names) return over ? `It needed ${names} first.` : `It needs ${names} first, so Loki plans it again.`;
    if (l === "VERIFIED" || /^VERIFIED on its own base/.test(note)) return `Finished and proven, but it did not fit with the other parts${over ? "" : ", so Loki builds it again"}.`;
    return `${l ? "Its result was not proven" : "It ended without a result"}${over ? "" : ", so Loki plans it again"}.`;
  }
  if (names) return `Waits for ${names}.`;
  return p.run_id && !over ? "It did not finish before the goal paused, and runs again when the goal goes on." : null;
}
const sentenceCase = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
const partId = (p: GoalPart): string => `${p.wave}-${p.id}`;
function Parts({ g }: { g: Goal }) {
  const live = liveParts(g), done = live.filter((p) => p.state === "done").length, again = g.parts.length - live.length;
  const groups: Group<GoalPart>[] = GROUPS.flatMap(({ name, over, still, has }) => { const ps = live.filter((p) => has.includes(p.state)); return ps.length ? [{ id: name, label: (g.state === "finished" ? over : isStopped(g) ? still : null) ?? name, count: ps.length, rows: ps }] : []; });
  const columns: Column<GoalPart>[] = [
    { key: "title", label: "Part", cell: (p) => <span className="lk-cut"><PartName p={p} /></span> },
    ...(severalRepos(g) ? [{ key: "repo", label: "Repository", w: 160, cell: (p: GoalPart) => <span className="lk-f2 lk-cut">{partRepo(g, p)}</span> }] : []),
    ...(live.some((p) => p.where) ? [{ key: "where", label: "Runs on", w: 220, cell: (p: GoalPart) => <span className="lk-f2">{p.where?.say}</span> }] : []),
    { key: "result", label: "Result", w: 150, cell: (p) => { const l = resultOf(p); return l ? <ResultMark label={l} /> : null; } },
    { key: "note", label: "Why", from: 1280, cell: (p) => <span className="lk-f2 lk-cut">{noteOf(g, p)}</span> },
  ];
  return (
    <Sect title="Parts" id="goal-parts" count={live.length ? `${done} of ${live.length} done` : undefined}>
      <DataTable label="Parts of the goal" columns={columns} rows={live} rowId={partId} groups={groups.length ? groups : undefined} wrap
        summary={(p) => ({ title: p.title, facts: `${p.where?.say ?? noteOf(g, p) ?? (resultOf(p) ? labelText(resultOf(p)) : sentenceCase(p.state))} · ${partRepo(g, p)}`, href: p.run ? href.run(p.run.source_id, p.run.run_id) : undefined })}
        empty={<p className="lk-f2">{g.state === "finished" ? "No part was recorded." : "Loki is still planning. Each part shows here as soon as it is planned."}</p>} />
      {again ? <p className="lk-f3 lk-sm">{again} earlier part{s(again)} {again === 1 ? "was" : "were"} planned again and {again === 1 ? "is" : "are"} not listed.</p> : null}
    </Sect>
  );
}

/** Every repository of a goal of several, with its parts and its pull request, and the order to merge them in. */
function Repositories({ g, prs }: { g: Goal; prs: PrStates | null }) {
  const readOnly = g.workspace_repos?.length ? <ul className="lk-long" aria-label="Repositories in this workspace">{g.workspace_repos.map((m) => <li key={m.repo}>{m.repo}: {m.access === "read_only" ? "Read only" : m.work === "no_work_yet" ? "Can change, no work yet" : m.work === "started" ? "Can change, work started" : "Can change"}</li>)}</ul>
    : g.read_only_repos?.length ? <p className="lk-long">Read only: {g.read_only_repos.join(", ")}</p> : null;
  if (!severalRepos(g)) return readOnly ? <Sect title="Repositories of this goal" id="goal-repos">{readOnly}</Sect> : null;
  type Row = NonNullable<Goal["repos"]>[number];
  const done = (r: Row): string => `${r.parts_done} of ${r.parts} part${s(r.parts)} done`;
  const pr = (r: Row): ReactNode => {
    if (!r.pull_request) return "Not opened yet";
    const to = safeHttpsHref(r.pull_request);
    return to ? <a href={to} target="_blank" rel="noreferrer">View pull request</a> : "Link unavailable";
  };
  const order = g.merge_order ?? [];
  const stateOfPr = (r: Row | undefined): string | null => (r?.pull_request ? prs?.states[r.pull_request]?.state ?? null : null);
  // advice for the person who merges: it changes no draft state and holds nothing back
  const turn = (r: Row): string | null => {
    const at = order.indexOf(r.name), now = stateOfPr(r);
    if (at < 0 || !r.pull_request || !prs) return null;
    if (now === "merged") return "Merged.";
    const before = order.slice(0, at).reverse().find((n) => { const x = g.repos!.find((q) => q.name === n); return x !== undefined && (x.pull_request ? stateOfPr(x) !== "merged" : g.state !== "finished"); }); // a finished goal has nothing to merge where it opened no pull request
    if (now === "closed") return "Closed without merging.";
    if (before !== undefined) return `Merge after ${repoWords(g, before)}.`;
    if (now !== "open") return null;
    return r.draft === false ? "Merge this one now." : "Next in order. Check whether the pull request is still a draft.";
  };
  const columns: Column<Row>[] = [
    { key: "name", label: "Repository", cell: (r) => <span className="lk-cut">{repoWords(g, r.name)}</span> },
    { key: "parts", label: "Parts", w: 150, cell: done },
    { key: "pr", label: "Pull request", w: 150, cell: pr },
    ...(g.repos!.some((r) => turn(r)) ? [{ key: "turn", label: "Turn", w: 220, cell: (r: Row) => <span className="lk-f2">{turn(r)}</span> }] : []),
  ];
  return (
    <Sect title="Repositories of this goal" id="goal-repos">
      <DataTable label="Repositories of this goal" columns={columns} rows={g.repos!} rowId={(r) => r.name} wrap
        summary={(r) => ({ title: repoWords(g, r.name), facts: [turn(r), done(r)].filter(Boolean).join(" · "), right: pr(r) })} />
      {order.length > 1 ? <p>Planned merge order: {order.map((n) => repoWords(g, n)).join(", then ")}. Check the code host for the result of each merge.</p> : null}
      {readOnly}
    </Sect>
  );
}

/** Which button of the page is the one filled button: the plan's Go, else Continue, else the answer. */
export type Lead = "plan" | "continue" | "answer" | null;
/** What waits for a person: one question at a time with its answers, the others named below it. The answer goes into the goal's own record, where the next
 *  round reads it (a part's run is never started again by hand, so this is not the run page's QuestionCard, which does that). */
function Waiting({ g, lead, onActed, onAnswered }: { g: Goal; lead: Lead } & Pick<Acts, "onActed" | "onAnswered">) {
  const [at, setAt] = useState<string | null>(null), wait = goalWait(g), qs = wait ? g.questions : g.questions.filter((x) => x.answered !== undefined);
  // the question on screen stays while it is open, whatever a newer read puts before it: nobody answers a question that was swapped under their hand
  const q = qs.find((x) => x.run_id === at) ?? openQuestions(g).find((x) => qs.includes(x)) ?? null, on = q?.run_id ?? null;
  useEffect(() => { setAt(on); }, [on]);
  const asked = useRef<HTMLParagraphElement>(null), picked = useRef(false); // "Answer this one" leaves the list: focus goes to the question it opened
  useEffect(() => { if (picked.current) { picked.current = false; asked.current?.focus(); } }, [on]);
  const source = (q && g.parts.find((p) => p.run_id === q.run_id)?.run?.source_id) || null, id = q?.run_id ?? null;
  const [card, setCard] = useState<{ id: string; card: Card | null } | null>(null); // the run's own card: the offered answers and the whole question
  useEffect(() => {
    if (!source || !id) return;
    let alive = true;
    getRunDetail(source, id).then((d) => { if (alive) setCard({ id, card: cardOf(d.question, (d as { blocked_question?: string | null }).blocked_question) }); }).catch(() => { if (alive) setCard({ id, card: null }); });
    return () => { alive = false; };
  }, [source, id]);
  const [drafts, setDrafts] = useState<Record<string, { text: string; own: boolean }>>({}), { text, own } = drafts[on ?? ""] ?? { text: "", own: false }; // one for each question, so moving between them loses nothing
  const write = (d: Partial<{ text: string; own: boolean }>): void => { if (on) setDrafts((all) => ({ ...all, [on]: { ...(all[on] ?? { text: "", own: false }), ...d } })); };
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean; on: string } | null>(null), said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  const [used, setUsed] = useState<string | null>(null);
  const takeFolder = async (name: string, dir: string): Promise<void> => {
    setBusy(true); setMsg(null);
    try { await post(g, "answer", { folder: { name, dir } }); setUsed(g.held ?? name); setMsg({ t: `Loki uses ${dir} for ${name} when the goal goes on. Continue the goal below.`, bad: false, on: "" }); onActed?.(); }
    catch (e) { setMsg({ t: actionFailure(e), bad: true, on: "" }); } finally { setBusy(false); }
  };
  const stuck = liveParts(g).filter((p) => p.where?.waits);
  const onRunners = stuck.length ? (
    <ul className="lk-left" aria-label="Parts that wait for you">{stuck.map((p) => <li key={partId(p)}><span>{`Part ${p.title}: ${p.where!.say}`}</span>{p.where!.no_runner ? <Button kind="plain" small className="lk-tap" href={href.hub("runners")}>Runners</Button> : null}</li>)}</ul>
  ) : null;
  // a sign-in, credit or the limit: the card above says what to do, and the one below does it
  if (!msg && !q && wait?.kind !== "folder") return onRunners ? <Sect title="Waiting on you" id="goal-waiting">{onRunners}</Sect> : null;
  const note = msg && (!msg.bad || !q || msg.on === on) ? <Told hold={said} bad={msg.bad} t={on && msg.on !== on ? "Your answer to the question before this one was sent." : msg.t} /> : null;
  if (!q) {
    const [what, how] = (g.held ?? "").split(/ Tell Loki where its checkout is: /), cmd = how?.replace(/, then run loki start$/, ""), up = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);
    const known = g.held && g.repo_folders?.folders.length ? g.repo_folders : null;
    return (
      <Sect title="Waiting on you" id="goal-waiting">
        {!wait ? (stuck.length ? null : <p className="lk-f2">Nothing more now.</p>) : <p>{up(g.held ? what! : wait.say)}{g.held ? "" : "."}</p>}
        {known && used !== g.held ? <>
          <p>A part names the repository {known.name}. The Hub knows these folders for it on this machine.</p>
          <div className="lk-line" role="group" aria-label={`Folders for ${known.name}`}>{known.folders.map((dir) => <Button key={dir} disabled={busy} onClick={() => void takeFolder(known.name, dir)}>Use {dir}</Button>)}</div>
        </> : null}
        {cmd && !known ? <><p>Tell Loki where that repository is. Run this in the goal's folder, with the other folder's path filled in:</p><pre className="lk-code">{cmd}</pre></> : null}
        {note}
        {onRunners}
      </Sect>
    );
  }
  const part = partOf(g, q.part), rest = openQuestions(g).filter((x) => x !== q), c = card?.id === q.run_id ? card.card : null, choices = c?.choices ?? [], typed = own || text !== "" || !(choices.length || c?.decidable);
  const send = async (body: { text: string } | { decide: true }): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const { applies } = await post(g, "answer", { run_id: q.run_id, ...body }); setMsg({ t: `${"decide" in body ? "Loki will decide, and tells you what it chose." : "Your answer was sent."} ${applies ?? ""}`.trim(), bad: false, on: q.run_id }); onAnswered?.(g, q.run_id, "decide" in body ? "Let Loki decide" : body.text); onActed?.(); }
    catch (e) { setMsg({ t: actionFailure(e), bad: true, on: q.run_id }); } finally { setBusy(false); }
  };
  return (
    <Sect title="Waiting on you" id="goal-waiting">
      {part ? <p className="lk-f2 lk-sm">About the part: {part.title}</p> : null}
      <p ref={asked} tabIndex={-1}><b>{c?.summary ?? q.question}</b></p>
      {q.answered !== undefined ? <p>You answered: <b>{q.answered}</b></p> : <>
        {choices.length || c?.decidable ? (
          <div className="lk-line" role="group" aria-label="Answers to choose from">
            {choices.map((x) => <Button key={x} disabled={busy} onClick={() => void send({ text: x })}>{x}</Button>)}
            {c?.decidable ? <Button kind={choices.length || lead !== "answer" ? "quiet" : "main"} disabled={busy} onClick={() => void send({ decide: true })}>Let Loki decide</Button> : null}
          </div>
        ) : null}
        {c?.decidable ? <p className="lk-help">Let Loki decide: it picks the safest option from the goal and the project, and tells you what it chose.</p> : null}
        {typed ? (
          <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) void send({ text: text.trim() }); }}>
            <TextArea label="Your answer" kind="text" value={text} onChange={(e) => write({ text: e.target.value })} placeholder="Say it in a sentence or two" />
            <div><Button type="submit" kind={lead === "answer" ? "main" : "quiet"} disabled={busy || !text.trim()}>Send the answer</Button></div>
          </form>
        ) : <div><Button kind="plain" small className="lk-tap" disabled={busy} onClick={() => write({ own: true })}>Write your own answer</Button></div>}
      </>}
      {c && hasMore(c) ? <details><summary className="lk-tap">Details</summary><pre className="lk-code">{c.details}</pre></details> : null}
      {note}
      {onRunners}
      {rest.length ? (
        <div><h3 className="lk-label">Also waiting</h3>
          <ul className="lk-left" aria-label="Also waiting">{rest.map((x) => <li key={x.run_id}><span>{x.question}</span><Button kind="plain" small className="lk-tap" disabled={busy} onClick={() => { picked.current = true; setAt(x.run_id); }} aria-label={`Answer this one: ${x.question}`}>Answer this one</Button></li>)}</ul>
        </div>
      ) : null}
    </Sect>
  );
}

const post = (g: Goal, verb: "steer" | "answer" | "stop", body: object): ReturnType<typeof actOnGoal> => actOnGoal(g.program_id, verb, g.repo, body);

/** What a person did, for the loader: stopped it, set it going again (null: that start was refused), answered a question, sent the plan a go or a change, or anything else worth reading again for. */
interface Acts { onStopped?: (g: Goal) => void; onContinued?: (g: Goal, going: boolean) => void; onAnswered?: (g: Goal, run: string, text: string) => void; onPlanSent?: (g: Goal) => void; onActed?: () => void }

const AMOUNT = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/; // what POST /v1/start takes (server/spawn.ts BUDGET)
/** Continue a stopped goal. The goal's record keeps its parts, its answers and its cost limit, not the provider or the models of the start before: they are asked
 *  for again here. The cost limit is kept, so a goal held at its limit does not go on until a person sets a new one or says there is none. */
function Continue({ g, going, lead, current, onContinued, onActed }: { g: Goal; /** set going a moment ago, and the machine has not said so yet */ going: boolean; lead: Lead; current: boolean } & Acts) {
  const sw = useStartWatch(), wait = goalWait(g), spent = wait?.kind === "limit", left = openQuestions(g).length;
  const [limit, setLimit] = useState(""), [none, setNone] = useState(false), [choice, setChoice] = useState<RunChoice>(NO_CHOICE);
  const sending = useRef(false);
  const linked = g.hub_request;
  const unavailable = !current || g.request_unavailable || (linked !== undefined && (!validHubRequest(linked) ||
    !["awaiting", "recorded", "approved"].includes(g.hub_consent ?? "")));
  const planning = !!linked && g.hub_consent === "awaiting";
  const planWaiting = planning && g.plan_waits === true;
  const assigned = !!linked?.assignment;
  const revision = typeof g.resume_revision === "string" && outcomeDigest(g.resume_revision) && /^[0-9a-f]{16}$/.test(g.program_id)
    ? g.resume_revision : null;
  const amount = dollarText(limit), wrong = amount !== "" && !(AMOUNT.test(amount) && Number(amount) > 0), busy = sw.busy || going, ready = !busy && !wrong && (!spent || none || amount !== "");
  const goOn = async (): Promise<void> => {
    if (!ready || unavailable || planWaiting || assigned || !revision || sending.current) return;
    sending.current = true;
    const o = { repo: g.repo, ...choiceOptions(choice), ...(amount && !none ? { budget: amount } : {}), ...(none ? { no_limit: true } : {}), program: true,
      resume_goal: { program_id: g.program_id, revision, ...(linked ? { request_ref: linked.request_ref } : {}) } };
    onContinued?.(g, true);
    try {
      const v = await sw.run(() => startRun(g.goal, o));
      if (v.phase === "refused" || v.phase === "exited") onContinued?.(g, false);
      onActed?.();
    } finally { sending.current = false; }
  };
  if (unavailable) return <Sect title="Continue this goal" id="goal-continue"><p>Refresh the goal to confirm its current request and approval before continuing.</p>
    {onActed ? <Button small onClick={onActed}>Refresh goal</Button> : null}</Sect>;
  if (planWaiting) return <Sect title="Continue this goal" id="goal-continue"><p>Review the plan and agree to the success metric first.</p>
    <Button onClick={() => document.getElementById("goal-plan-section")?.focus()}>Review the plan</Button></Sect>;
  if (assigned) return <Sect title="Continue this goal" id="goal-continue"><p>Open the original worker assignment to resume this goal.</p></Sect>;
  if (!revision) return <Sect title="Continue this goal" id="goal-continue"><p>Refresh the goal to confirm its saved record and checkout.</p>
    {onActed ? <Button small onClick={onActed}>Refresh goal</Button> : null}</Sect>;
  const bad = sw.view?.phase === "refused" || sw.view?.phase === "exited";
  return (
    <form className="lk-sect lk-read" aria-label="Continue this goal" data-testid="goal-continue" onSubmit={(e) => { e.preventDefault(); if (ready) void goOn(); }}>
      <h2>Continue this goal</h2>
      <p>{planning ? "Continue preparing the plan on this computer. Building waits for your approval of the plan and success metric."
        : linked ? `${g.hub_consent === "recorded" ? "Hub recorded your Go. Loki reads it when the goal continues." : "The owner approved this plan."} The goal resumes on this computer without opening a pull request automatically.`
          : `It goes on where it stopped. ${!left ? "Parts that are done are not done again." : wait ? "Answer the question first, or it stops there again." : `It left ${left} question${s(left)} open: continue it first, then answer here.`}`}</p>
      {linked && !planning && left ? <p>Review the open questions before continuing.</p> : null}
      <TextField label={spent ? "New limit, in USD" : "Stop at this cost (USD)"} width="s" inputMode="decimal" value={limit} disabled={none} onChange={(e) => setLimit(e.target.value)} placeholder={spent ? "More than before" : "As before"}
        error={wrong ? "Write the limit as an amount in dollars, such as 5 or 7.50." : undefined}
        help={spent ? `What was spent under the old limit counts toward the new one, so set more than that one. Cost so far: ${costOf(g)}.` : "Left empty, a limit recorded for this goal still holds, and what was spent under it counts. A goal started before limits were recorded has none, so set one here if you want one. A limit in loki.yaml applies either way."} />
      {spent ? <Checkbox label="Go on with no limit" checked={none} onChange={setNone} /> : null}
      <details><summary className="lk-tap">Provider and models</summary>
        <p className="lk-f2">A provider or a model you chose before is not carried over either. Default is what this folder is set up to use.</p>
        <div className="lk-sect"><RunChoices value={choice} onChange={setChoice} /></div>
      </details>
      <div><Button type="submit" kind={lead === "continue" ? "main" : "quiet"} busy={busy} disabled={!ready}>{busy ? "Continuing" : planning ? "Continue planning" : linked ? "Continue local goal" : "Continue"}</Button></div>
      {sw.view || going ? <Told bad={bad} t={sw.view && (bad || sw.view.phase === "queued") ? sw.view.text
        : planning ? "Continuing planning. Refresh the goal to see the new plan when it is ready."
          : "Continuing. The next part shows here when it starts."} /> : null}
    </form>
  );
}
/** Tell a goal at work something, or stop it. onStop: it was stopped, and what the route says that does. */
// loaded on asking, so this page does not pull in the runners page
const StopDialog = lazy(() => import("./Runners").then((m) => ({ default: m.StopEverything })));

function StepIn({ g, onStop, onActed }: { g: Goal; onStop: (effect: string) => void } & Acts) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [stopping, setStopping] = useState(false), { mayStop } = useStops(0);
  const n = steerLength(text), over = n > STEER_MAX;
  const act = async (f: () => Promise<string | null>): Promise<void> => {
    setBusy(true); setMsg(null);
    try { const t = await f(); setMsg(t ? { t, bad: false } : null); } catch (e) { setMsg({ t: actionFailure(e), bad: true }); } finally { setBusy(false); setAsking(false); }
  };
  return (
    <Sect title="Step in" id="goal-step-in">
      <form className="lk-sect" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !over && !busy) void act(async () => { const { applies } = await post(g, "steer", { text: text.trim() }); setText(""); onActed?.(); return `Sent. ${applies ?? "Read before the next round of parts."}`; }); }}>
        <TextArea label="Tell it something" kind="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Say it in a sentence or two"
          error={over ? `That is ${n} characters. Shorten it to ${STEER_MAX} to send it.` : undefined} help="Read before the next round of parts." />
        <div className="lk-line"><Button type="submit" disabled={busy || over || !text.trim()}>Send</Button><Button kind="harm" icon="pause" disabled={busy} onClick={() => { setMsg(null); setAsking(true); }}>Stop</Button>{mayStop && g.parts.some((q) => q.where) ? <Button kind="harm" icon="stop" disabled={busy} onClick={() => setStopping(true)}>Stop on every runner</Button> : null}</div>
      </form>
      {asking ? <ConfirmDialog title="Stop this goal?" say="No new part starts. A part that is running finishes its own work first." verb="Stop the goal" busy={busy} onClose={() => setAsking(false)} onConfirm={() => void act(async () => { onStop((await post(g, "stop", {})).effect ?? ""); return null; })}><StopEffects programId={g.program_id} repo={g.repo} /></ConfirmDialog> : null}
      {stopping ? <Suspense fallback={null}><StopDialog scope={{ kind: "goal", target: g.program_id, name: g.goal, repo: g.repo }} onClose={() => setStopping(false)} /></Suspense> : null}
      {msg ? <Told t={msg.t} bad={msg.bad} /> : null}
    </Sect>
  );
}

/** LOKI_PLAN_WAIT=go: the goal is held with its plan shown, and nothing works on it until somebody says go. */
export const planHeld = (g: Goal): boolean => isStopped(g) && g.wanted === "held" && g.plan_waits === true;
/** The goal's page draws the plan step: while the goal goes on, and when it is held by its plan. */
export const showsPlan = (g: Goal): boolean => g.state !== "finished" &&
  (!isStopped(g) || planHeld(g) || (!!g.hub_request && g.hub_consent === "awaiting" && g.plan_waits === true) ||
    (!!g.hub_request?.assignment && g.hub_consent === "unconfirmed" && !g.request_unavailable));
/** The State mark of a goal that has one of the six states; a goal that finished, stopped or is not known is marked by a Tag (stateTag). */
const stateOf = (g: Goal): WorkState | null => (g.state === "finished" || stopping(g) || isStopped(g) ? null : goalWait(g) ? "waiting" : g.state === "running" ? "running" : g.state === "waiting" ? "waiting" : null);
/** What the goal's Details hold: the record, in the machine's own words, and each part's receipt. Pure; drawn only while Details are open. */
export function GoalRecord({ g, codeOnly }: { g: Goal; codeOnly: boolean }) {
  const o = g.opened_by, kept = g.parts.filter((p) => p.receipt), wrote = g.parts.filter((p) => p.note), still = isStopped(g);
  return (
    <>
      <FactList items={[
        ["Preview", codeOnly ? NEW_LINE : ""], ["Cost so far", costOf(g)], ["Time", g.elapsed_s === null ? "no part has started yet" : `${duration(g.elapsed_s)} since the first part started`],
        ["Rounds", `${g.wave} planned; a round is a set of parts planned together`], ["From people", g.answers ? `${g.answers} answer${s(g.answers)} or direction${s(g.answers)} given` : "no answer or direction given yet"],
        ["Started by", `${o.this_host ? "this computer" : "another computer"} (${o.host}), process ${o.pid}${o.alive === true ? ", working now" : o.alive === false ? ", no longer running" : ""}`],
        ["Record", g.record], ["Next, from the command line", delegatedGoal(g) || g.request_unavailable ? "" : g.next], ["Recorded reason", g.stop_reason && g.state !== "finished" ? g.stop_reason : ""],
        ["Continue it from a terminal", still && !delegatedGoal(g) && !g.request_unavailable ? "loki start --program with the same goal, in its folder" : ""],
      ]} />
      {kept.length ? <div><h3 className="lk-label">Receipts</h3><ul className="lk-left" aria-label="Receipts">{kept.map((p) => <li key={partId(p)}><span className="lk-long">{p.title}: <code>{p.receipt}</code></span><span /></li>)}</ul></div> : null}
      {wrote.length ? <div><h3 className="lk-label">What Loki wrote about the parts</h3><ul className="lk-left" aria-label="What Loki wrote about the parts">{wrote.map((p) => <li key={partId(p)}><span>{p.title}: <code>{p.note}</code></span><span /></li>)}</ul></div> : null}
    </>
  );
}
type OpenAssignment = (source: string, run: string, identity: GoalAssignmentWork, checkout: string) => void;
export function assignmentRunMatches(work: Pick<GoalAssignmentWork, "change_id" | "repo" | "item_id">, run: Pick<Awaited<ReturnType<typeof getRunDetail>>, "started_by" | "origin_repo" | "change_id">): boolean {
  return !!work.change_id && run.change_id === work.change_id && run.origin_repo === work.repo &&
    run.started_by === `queue:${work.item_id}`;
}
type RehearsalScope = import("../api").GoalRehearsalScopePin & Pick<GoalRehearsalApproval, "assignment_sha256" | "composite_sha256"> &
  { program: string; repo: string; item_id: string; result_sha256: string; members: { id: string; base: string; head: string }[]; agreement?: Agreement; receiver?: GoalAssignmentWork["receiver"] };
const writerDigest = (v: unknown): v is string => assignmentDigest(v) && !/^0+$/.test(v);
/** A retained approval is historical evidence only, never a worker lease. */
function pastDecision(work: GoalAssignmentWork | undefined, program: string, goal: string | undefined) {
  const h = work?.approval_history, a = work?.agreement;
  if (!work || !h || !a || h.state !== "retained" || work.state === "leased" || work.state === "access_unavailable" ||
      !writerDigest(work.assignment_sha256) || !writerDigest(h.revision) || !writerDigest(h.outcome_id) ||
      !writerDigest(goal) || goal.slice(0, 16) !== program || a.goal_sha256 !== goal || a.id !== h.outcome_id ||
      a.owner !== work.operator || a.request_ref !== work.request_ref || !work.operator || !work.request_ref || !work.item_id ||
      (work.progress?.plan_revision !== undefined && work.progress.plan_revision !== h.revision)) return null;
  return h;
}
function rehearsalScope(g: Goal): RehearsalScope | null {
  const w = g.assignment_work, c = g.workspace_checks, a = g.hub_request?.assignment;
  if (w?.scope_kind === "single_repository" || w?.scope_kind === "paired_receiver") {
    const paired = w.scope_kind === "paired_receiver";
    const receiver = paired && receiverWorkspace(w.receiver, w.repo) ? w.receiver : undefined;
    const p = assignmentProgressOf(w), agreement = w.agreement, observer = agreement?.observer;
    const settled = paired && p?.phase === "settled" && p.lease_epoch === 1 && writerDigest(p.review_sha256) &&
      writerDigest(p.plan_revision) && writerDigest(p.hub_plan_sha256) && assignmentWatch(p.start_watch) &&
      assignmentWatch(p.resume_watch) && p.start_watch !== p.resume_watch &&
      (!w.approval_history || (w.approval_history.revision === p.plan_revision && w.approval_history.outcome_id === agreement?.id));
    const members = c?.checked && Array.isArray(c.members) ? c.members : [];
    const primaryCheck = members.find(m => m?.id === w.repo);
    const peer = receiver?.members[1];
    const peerCheck = peer && members.find(m => m?.id === peer.repo);
    const commit = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)[a-f0-9]{40}$/.test(v);
    if (g.state !== "finished" || !a || !validHubRequest(g.hub_request) || g.request_unavailable ||
        w.workspace_sha256 !== undefined || a.workspace_sha256 !== undefined ||
        (paired ? !receiver || w.state !== "done" || !writerDigest(receiver.receiver_sha256) ||
          receiver.receiver_sha256 !== w.receiver_sha256 || a.receiver_sha256 !== w.receiver_sha256 ||
          !c?.checked || c.held !== null || c.composite_sha256 !== w.composite_sha256 || c.expectation_sha256 !== a.expectation_sha256 ||
          members.length !== 2 || !primaryCheck || primaryCheck.base !== w.base_sha || primaryCheck.head !== w.program_head ||
          receiver.members[0]?.start_sha !== w.base_sha || !peer || !peerCheck ||
          peerCheck.base !== peer.base_sha || peerCheck.head !== peer.start_sha :
          w.receiver !== undefined || w.receiver_sha256 !== undefined || a.receiver_sha256 !== undefined ||
          c !== undefined || (g.repos?.length ?? 0) !== 0) || w.program_id !== g.program_id || !writerDigest(g.goal_sha256) || g.goal_sha256!.slice(0, 16) !== g.program_id ||
        a.assignment_sha256 !== w.assignment_sha256 || w.operator !== a.owner || w.request_ref !== a.request_ref ||
        !agreement || agreement.id !== a.expectation_sha256 || agreement.goal_sha256 !== g.goal_sha256 ||
        agreement.owner !== a.owner || agreement.request_ref !== a.request_ref ||
        (observer !== undefined && (!observer || !writerDigest(observer.observer_sha256) ||
          !/^[a-z0-9][a-z0-9-]{0,39}$/.test(observer.target) || !["preview", "staging"].includes(observer.environment) ||
          !Number.isSafeInteger(observer.min_samples) || observer.min_samples < 1 ||
          !Number.isSafeInteger(observer.max_age_s) || observer.max_age_s < 1 || observer.max_age_s > 86400)) ||
        !/^[\w.-]+\/[\w.-]+$/.test(w.repo) || !/^q-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(w.item_id) ||
        !writerDigest(w.single_sha256) || !writerDigest(w.composite_sha256) ||
        !commit(w.base_sha) || !commit(w.program_head) || w.base_sha === w.program_head ||
        !p || p.heads_sha256 !== undefined || !writerDigest(p.result_sha256) || (!settled && !assignmentTerminalOf(w, p, true))) return null;
    const pin = receiver ?
      { scope_kind: "paired_receiver" as const, receiver_sha256: receiver.receiver_sha256 } :
      { scope_kind: "single_repository" as const };
    return { ...pin, receiver, single_sha256: w.single_sha256, composite_sha256: w.composite_sha256,
      program: g.program_id, repo: w.repo, item_id: w.item_id, assignment_sha256: w.assignment_sha256, result_sha256: p.result_sha256,
      members: [{ id: w.repo, base: w.base_sha, head: w.program_head }], agreement };
  }
  if (!w || !a || w.state !== "done" || !validHubRequest(g.hub_request) || g.request_unavailable ||
      w.receiver_sha256 !== undefined || a.receiver_sha256 !== undefined ||
      w.scope_kind !== undefined || w.single_sha256 !== undefined ||
      !c?.checked || c.held !== null || !writerDigest(c.composite_sha256) || !Array.isArray(c.members) || c.members.length < 2 ||
      !/^[a-f0-9]{16}$/.test(g.program_id) || w.program_id !== g.program_id || a.assignment_sha256 !== w.assignment_sha256 ||
      !writerDigest(w.workspace_sha256) || a.workspace_sha256 !== w.workspace_sha256 || w.operator !== a.owner ||
      w.request_ref !== a.request_ref || c.expectation_sha256 !== a.expectation_sha256 ||
      new Set(c.members.map(m => m?.id)).size !== c.members.length || !c.members.some(m => m?.id === w.repo) ||
      c.members.some(m => !m || typeof m.id !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(m.id) ||
        typeof m.head !== "string" || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(m.head) || /^0+$/.test(m.head) || m.base === m.head)) return null;
  const p = assignmentProgressOf(w);
  if (!p || (p.phase !== "committed" && p.phase !== "settled") || !writerDigest(p.heads_sha256) || !writerDigest(p.result_sha256)) return null;
  if (w.agreement && (w.agreement.id !== a.expectation_sha256 || w.agreement.goal_sha256 !== g.goal_sha256 ||
      w.agreement.owner !== a.owner || w.agreement.request_ref !== a.request_ref)) return null;
  return { program: g.program_id, assignment_sha256: w.assignment_sha256, workspace_sha256: w.workspace_sha256,
    agreement: w.agreement, repo: w.repo, item_id: w.item_id, result_sha256: p.result_sha256,
    heads_sha256: p.heads_sha256, composite_sha256: c.composite_sha256, members: c.members.map(({id, base, head}) => ({id, base, head})) };
}

function dependencyRequest(p: GoalRehearsalPlan, scope: RehearsalScope) {
  const dependency = p.dependency, request = dependency?.request;
  if (!dependency || Object.keys(dependency).sort().join() !== "confirmed,read_only,request" || dependency.read_only !== true ||
      typeof dependency.confirmed !== "boolean" || !request || !scope.agreement?.observer ||
      scope.scope_kind !== "single_repository" || scope.members.length !== 1 ||
      Object.keys(request).sort().join() !==
        "assignment_sha256,composite_sha256,enrollment_sha256,finished_at,installation_sha256,integrated_head,item,program,reader_scope_action,receiver_sha256,result_sha256,schema" ||
      request.schema !== "loki.receiver-request/1" ||
      ![request.enrollment_sha256, request.receiver_sha256, request.installation_sha256, request.assignment_sha256,
        request.result_sha256, request.composite_sha256].every(writerDigest) ||
      !Number.isSafeInteger(request.reader_scope_action) || request.reader_scope_action <= 0 ||
      !isGoalItem(request.item) || request.item !== scope.item_id || request.program !== scope.program ||
      request.assignment_sha256 !== scope.assignment_sha256 || request.result_sha256 !== scope.result_sha256 ||
      request.composite_sha256 !== scope.composite_sha256 || request.integrated_head !== scope.members[0]?.head ||
      !(outcomeTime(request.finished_at) <= Date.now())) return;
  return request;
}

// Match the displayed services, exact ordered revisions and the original assignment before enabling a rehearsal.
// The Hub independently reopens the signed record and checks current permissions before each effect.
export function matchesRehearsal(p: GoalRehearsalPlan, scope: RehearsalScope, environment: GoalRehearsalStage, target?: string): boolean {
  const name = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s);
  const single = scope.scope_kind !== undefined, paired = scope.scope_kind === "paired_receiver", evidence = p?.writer_evidence;
  if (!p || p.rehearsal !== true || p.program !== scope.program || p.environment !== environment ||
      (environment !== "preview" && environment !== "staging") || (target !== undefined && target !== p.target) ||
      p.scope_kind !== scope.scope_kind || p.single_sha256 !== scope.single_sha256 || p.receiver_sha256 !== scope.receiver_sha256 ||
      (paired && (!writerDigest(scope.receiver_sha256) || !p.receiver ||
        !receiverLearningPin(p.receiver, scope.repo) ||
        JSON.stringify(receiverLearningPin(p.receiver, scope.repo)) !== JSON.stringify(receiverLearningPin(scope.receiver, scope.repo)) ||
        (!scope.agreement?.observer && (p.observation !== undefined || p.regression_example !== undefined)))) ||
      (!paired && p.receiver !== undefined) ||
      !Array.isArray(p.targets) || !p.targets.every(name) || new Set(p.targets).size !== p.targets.length || !Array.isArray(p.steps)) return false;
  if (single ? !writerDigest(p.single_sha256) || scope.members.length !== 1 :
    scope.members.length < 2 || evidence?.scope_kind !== undefined || evidence?.single_sha256 !== undefined) return false;
  const held = p.ready === false && typeof p.held === "string" && !!p.held.trim() &&
    p.approval === undefined && p.receipt === undefined && p.review_only === undefined && p.observation === undefined;
  if (p.dependency !== undefined && !dependencyRequest(p, scope)) return false;
  if (p.dependency?.confirmed === false)
    return held && !p.steps.length && p.protected_members === undefined &&
      (p.targets.length ? p.targets.includes(p.target) : p.target === "");
  if (!p.targets.length) return held && !p.steps.length && p.target === "";
  if (!p.targets.includes(p.target) || p.steps.length !== scope.members.length ||
      new Set(p.steps.map(s => s?.service)).size !== p.steps.length ||
      !p.steps.every(s => !!s && scope.members.some(m => m.id === s.service && m.head === s.commit))) return false;
  if (held) return true;
  const pin = p.approval ?? p.receipt ?? p.review_only, members = p.protected_members;
  if (!pin || !members || !protectedLearningPin(p, scope.repo) ||
      members.some(m => !scope.members.some(s => s.id === m.repo && s.base === m.base_sha && s.head === m.head)) ||
      p.held !== null || pin.target !== p.target || pin.environment !== environment ||
      pin.assignment_sha256 !== scope.assignment_sha256 || pin.composite_sha256 !== scope.composite_sha256 ||
      pin.scope_kind !== scope.scope_kind || pin.single_sha256 !== scope.single_sha256 || pin.receiver_sha256 !== scope.receiver_sha256 ||
      pin.workspace_sha256 !== scope.workspace_sha256 || pin.heads_sha256 !== scope.heads_sha256 || !writerDigest(pin.review_sha256)) return false;
  const exactEvidence = evidence?.item_id === scope.item_id && evidence?.result_sha256 === scope.result_sha256 && evidence?.repo === scope.repo &&
    evidence.scope_kind === scope.scope_kind && evidence.single_sha256 === scope.single_sha256 && evidence.receiver_sha256 === scope.receiver_sha256;
  if (single && !exactEvidence) return false;
  if (p.ready === true) return p.receipt === undefined && p.review_only === undefined &&
    !!p.approval && Object.keys(p.approval).length === (8 + Number(paired)) && p.observation === undefined;
  if (p.ready !== false || p.approval !== undefined || !exactEvidence) return false;
  const move = p.review_only?.confirm_move ?? p.receipt?.move_id;
  if (typeof move !== "string" || !/^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(move)) return false;
  if (p.review_only !== undefined) return !!p.review_only && p.receipt === undefined && p.observation === undefined && Object.keys(p.review_only).length === (9 + Number(paired));
  return p.receipt?.rehearsed === true && Object.keys(p.receipt).length === (11 + Number(paired)) && p.receipt.program === scope.program;
}
const rehearsalOrder = (p: GoalRehearsalPlan) => JSON.stringify([
  p.scope_kind, p.single_sha256, p.receiver_sha256, p.receiver, (p.approval ?? p.receipt ?? p.review_only)?.protected_sha256,
  p.protected_members, p.steps.map(({service, commit}) => [service, commit]), p.dependency,
]);
type ObservationView = NonNullable<GoalRehearsalPlan["observation"]> & { catalog_enrollment_org?: string };
type Agreement = NonNullable<GoalAssignmentWork["agreement"]>;
function observerMatches(a: Agreement, p: GoalRehearsalPlan) {
  return a.observer?.target === p.target && a.observer.environment === p.environment;
}
function readCorrectionEffect(incident: OutcomeIncident | undefined, now: number) {
  const effect = incident?.effect;
  if (effect === undefined) return undefined;
  if (!effect || !outcomeId(effect.hold) || !writerDigest(effect.action_sha256)) return null;
  if (effect.state === "awaiting_effect" && Object.keys(effect).length === 3) return effect;
  if (effect.state === "applied" && Object.keys(effect).length === 5 && outcomeId(effect.record) &&
      effect.record !== effect.hold && incident?.repair && effect.record !== incident.repair.record &&
      outcomeTime(incident.repair.reported_at) <= outcomeTime(effect.observed_at) && outcomeTime(effect.observed_at) <= now) return effect;
  return null;
}
function readCorrection(p: GoalRehearsalPlan, outcome: ProgramOutcome, now: number) {
  const correction = p.observation?.correction, incident = outcome.measurement?.incident;
  if (!correction || !incident || outcome.replacement || !["missed", "met", "stale"].includes(outcome.observation) ||
      !(p.scope_kind === "paired_receiver" || (p.scope_kind === undefined && p.environment === "staging")) ||
      !writerDigest(correction.review_sha256) || correction.miss !== incident.miss ||
      typeof correction.description !== "string" || !correction.description.trim() || correction.description.length > 240 ||
      typeof correction.reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(correction.reference) ||
      (incident.repair && (incident.repair.reference !== correction.reference || incident.repair.by !== "owner")) ||
      (correction.action_sha256 !== undefined && !writerDigest(correction.action_sha256))) return;
  const effect = readCorrectionEffect(incident, now);
  if (effect === null || (effect && correction.action_sha256 !== undefined && correction.action_sha256 !== effect.action_sha256)) return;
  if (correction.state === "available" && incident.state === "open" && !incident.repair && !effect) return correction;
  if (correction.state === "reserved" && outcome.observation === "missed" && outcomeTime(outcome.measurement?.expires_at) > now && incident.state !== "target_restored" &&
      effect?.state !== "applied") return correction;
  if (correction.state === "unconfirmed" && incident.state !== "target_restored" &&
      (effect?.state !== "applied" || correction.action_sha256 === effect.action_sha256)) return correction;
  if (correction.state === "applied" && effect?.state === "applied" && correction.action_sha256 === effect.action_sha256) return correction;
}
export function currentObservation(p: GoalRehearsalPlan, a: Agreement, now: number) {
  const v = p.observation, pin = p.receipt;
  if (!v || !pin || p.scope_kind !== pin.scope_kind || p.single_sha256 !== pin.single_sha256 || p.receiver_sha256 !== pin.receiver_sha256 ||
      (p.scope_kind !== undefined && !writerDigest(p.single_sha256)) ||
      (p.scope_kind === "paired_receiver" && !writerDigest(p.receiver_sha256)) || (v.promotion_hold !== undefined &&
      !((v.promotion_hold === "missed" && v.observation === "missed") ||
        (v.promotion_hold === "missing" && v.observation === "pending") ||
        (v.promotion_hold === "stale" && v.observation === "stale"))) ||
      v.release_sha256 !== pin.protected_sha256 || !observerMatches(a, p) || v.observer_sha256 !== a.observer?.observer_sha256 ||
      v.goal_sha256 !== a.goal_sha256 || v.expectation_sha256 !== a.id ||
      ![v.installation_sha256, v.release_sha256, v.observer_sha256, v.boundary_sha256].every(writerDigest) ||
      !(outcomeTime(v.deployed_at) <= now) || !Number.isSafeInteger(v.next_generation) || v.next_generation < 1) return;
  const observer = a.observer, environment = observer?.environment;
  if (!observer || (environment !== "preview" && environment !== "staging")) return;
  const outcome: ProgramOutcome = { ...a, observer: { ...observer, environment }, observation: v.observation,
    measurement: v.measurement as OutcomeMeasurement | undefined, replacement: v.replacement as OutcomeReplacement | undefined };
  if (v.replacement !== undefined) {
    const replacement = replacementOf(outcome, now);
    if (!replacement || replacement.move !== pin.move_id || replacement.composite_sha256 !== pin.composite_sha256 ||
        replacement.boundary_sha256 !== v.boundary_sha256 || replacement.installation_sha256 !== v.installation_sha256 ||
        replacement.release_sha256 !== v.release_sha256 || replacement.deployed_at !== v.deployed_at) return;
  }
  if (v.observation === "pending") return v.next_generation === 1 && v.measurement === undefined ? outcome : undefined;
  const reading = measurementOf(outcome, now), m = reading?.m;
  const effect = readCorrectionEffect(m?.incident, now);
  if (!reading || !m || m.scope !== "rehearsal" || m.move !== pin.move_id || m.generation + 1 !== v.next_generation ||
      m.boundary_sha256 !== v.boundary_sha256 || m.composite_sha256 !== pin.composite_sha256 ||
      m.release_sha256 !== v.release_sha256 || m.installation_sha256 !== v.installation_sha256 ||
      m.timing?.deployed_at !== v.deployed_at || !["met","missed","stale"].includes(v.observation) ||
      effect === null || (reading.meets && (effect?.state === "awaiting_effect" ||
        (effect?.state === "applied" && outcomeTime(m.started_at) <= outcomeTime(effect.observed_at)))) ||
      (v.observation === "met" && !reading.meets) || (v.observation === "missed" && reading.meets)) return;
  return now >= reading.expiry && v.observation !== "missed" ? { ...outcome, observation: "stale" as const } : outcome;
}
export function RehearsalRecoverySummary({ outcome, canAct = true }: { outcome: ProgramOutcome; canAct?: boolean }) {
  const m = outcome.measurement, incident = m?.incident, replacement = outcome.replacement;
  const opened = incident?.opened_at ?? replacement?.source.opened_at;
  const repair = incident?.repair ?? replacement?.repair;
  if (!opened) return null;
  const recovery = incident?.restored;
  const accepted = recovery?.admitted_at ?? (incident?.restored_by === m?.record ? m?.timing?.admitted_at : undefined);
  const restored = outcome.observation === "met" && incident?.state === "target_restored" && !!repair && !!accepted;
  const stale = outcome.observation === "stale";
  return <div aria-label="Local rehearsal recovery">
    <p><strong>{restored ? "Independent observation confirmed local recovery" : stale ? "Current recovery is unconfirmed"
      : repair ? "Repair recorded. Independent recovery proof pending" : "Miss open. Repair reference pending"}</strong></p>
    <FactList items={[
      ["Miss opened", timeOfOutcome(opened)],
      ...(repair ? [["Operator repair reference", <><code className="lk-long">{repair.reference}</code> reported {timeOfOutcome(repair.reported_at)}{repair.by ? <> by {repair.by}</> : null}, allowed by {repair.allowed_by ?? "not recorded"}</>]] as [string, ReactNode][] : []),
      ...(accepted ? [["First recovery accepted", timeOfOutcome(accepted)]] as [string, ReactNode][] : []),
    ]} />
    <p>{!canAct ? "Refresh the exact local rehearsal to confirm the current evidence before recording anything."
      : restored ? "Keep the signed report with the local incident record. This evidence applies to the rehearsal only."
      : stale ? "Ask the configured observer for a fresh window on this same move."
      : repair ? "Ask the configured observer to start a new signed window after the repair was recorded."
      : "Record the reference from the exact incident once the correction is made."}</p>
    {!restored && repair ? <p>A repair reference records the operator’s report. The latest signed window determines whether the agreed target recovered.</p> : null}
  </div>;
}
export function readSignedWindow(raw: string, v: ObservationView, a: Agreement, now: number): SignedGoalWindow | null {
  try {
    // This report has ten flat scalar fields. Reject repeated and escaped
    // names before JSON parsing can silently replace a value.
    if (raw.length > 4096 || raw.includes("\\") || raw.match(/"[^"]*"\s*:/g)?.length !== 10) return null;
    const r = JSON.parse(raw) as SignedGoalWindow;
    if (!a.observer || !r || !writerDigest(v.observer_sha256) || v.observer_sha256 !== a.observer.observer_sha256 ||
        v.expectation_sha256 !== a.id || v.goal_sha256 !== a.goal_sha256 || !writerDigest(v.boundary_sha256) ||
        Object.keys(r).sort().join(",") !==
        "boundary_sha256,complete,ended_at,generation,observed_at,samples,schema,signature,started_at,value" ||
        r.schema !== "loki.outcome-window/1" || r.complete !== true || r.boundary_sha256 !== v.boundary_sha256 ||
        r.generation !== v.next_generation || !Number.isSafeInteger(r.samples) || r.samples < a.observer.min_samples ||
        !Number.isFinite(r.value) || typeof r.signature !== "string" || !/^[a-f0-9]{128}$/.test(r.signature)) return null;
    if (![r.started_at, r.ended_at, r.observed_at].every(stamp => typeof stamp === "string" && stamp.length === 24)) return null;
    const start = outcomeTime(r.started_at), end = outcomeTime(r.ended_at), read = outcomeTime(r.observed_at);
    if (!(start >= outcomeTime(v.deployed_at) && end - start === a.window_seconds * 1000 && end <= read && read <= now &&
          now - end < a.observer.max_age_s * 1000)) return null;
    const previous = v.measurement as OutcomeMeasurement | undefined, replacement = v.replacement as OutcomeReplacement | undefined;
    if (r.generation !== (previous?.generation ?? 0) + 1 || (previous &&
        !(start >= outcomeTime(previous.ended_at) && read >= outcomeTime(previous.observed_at) &&
          now >= outcomeTime(previous.timing?.admitted_at)))) return null;
    const meets = (value: number) => a.direction === "increase" ? value >= a.target : value <= a.target;
    const repair = previous ? previous.incident?.repair : replacement?.repair;
    const effect = readCorrectionEffect(previous?.incident, now);
    if (effect === null || effect?.state === "awaiting_effect" ||
        (effect?.state === "applied" && (!(start > outcomeTime(effect.observed_at)) ||
          (previous?.incident?.state !== "target_restored" &&
            (v.correction?.state !== "applied" || v.correction.action_sha256 !== effect.action_sha256))))) return null;
    if (repair && !(now >= outcomeTime(repair.reported_at))) return null;
    if (meets(r.value) && (previous ? !meets(previous.value) : !!replacement) &&
        (!repair || !(start >= outcomeTime(repair.reported_at)))) return null;
    return r;
  } catch { return null; }
}
async function windowDigest(r: SignedGoalWindow) {
  const json = JSON.stringify([r.schema,r.boundary_sha256,r.generation,r.started_at,r.ended_at,r.observed_at,r.samples,r.value,r.complete]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,"0")).join("");
}
// A committed signed observation and its visibility on the original request are separate facts.
export function observationHistory(v: ObservationView): NonNullable<ObservationView["request_history"]> | { state: "empty" } {
  const history = v.request_history;
  if (v.measurement === undefined && history === undefined && v.next_generation === 1 && v.observation === "pending")
    return { state: "empty" };
  if (v.measurement && v.next_generation > 1 && history) {
    if ((history.state === "confirmed" || history.state === "awaiting_window") && Object.keys(history).length === 1) return history;
    if (history.state === "pending" && Object.keys(history).length === 3 && writerDigest(history.review_sha256) &&
        (history.kind === "window" || history.kind === "repair")) return history;
  }
  return { state: "unavailable" };
}

function RehearsalEvidence({ scope, plan, agreement, enabled, put }: {
  scope: RehearsalScope; plan: GoalRehearsalPlan; agreement: Agreement; enabled: boolean; put: (p: GoalRehearsalPlan) => void;
}) {
  const [raw, setRaw] = useState(""), [reference, setReference] = useState(""), [busy, setBusy] = useState(false);
  const [message, say] = useState(""), [now, setNow] = useState(Date.now);
  const [fileNotice, setFileNotice] = useState(""), [readingFile, setReadingFile] = useState(false);
  const [correctionReview, setCorrectionReview] = useState<GoalRehearsalPlan>();
  const [resumeHold, setResumeHold] = useState<GoalRehearsalPlan>();
  const [correctionAttempt, setCorrectionAttempt] = useState<{ scope: string; review: string }>();
  const [unconfirmed, setUnconfirmed] = useState<GoalRehearsalPlan>();
  const reload = unconfirmed === plan;
  const flight = useRef(false), turn = useRef(0), mounted = useRef(false);
  const fileTurn = useRef(0), fileDraft = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => {
    const clearFile = () => {
      fileTurn.current++;
      if (fileDraft.current) setRaw("");
      fileDraft.current = false;
      setReadingFile(false); setFileNotice("");
    };
    turn.current++;
    clearFile();
    window.addEventListener("loki-hub-changed", clearFile);
    return () => { turn.current++; fileTurn.current++; window.removeEventListener("loki-hub-changed", clearFile); };
  }, [enabled, plan, scope.assignment_sha256, agreement.id]);
  const v: ObservationView | undefined = plan.observation, receipt = plan.receipt;
  const outcome = currentObservation(plan, agreement, Math.max(now, Date.now())), m = outcome?.measurement;
  const expiration = outcomeTime(m?.expires_at);
  useEffect(() => {
    if (!Number.isFinite(expiration) || expiration <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, expiration - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [expiration, now]);
  if (!observerMatches(agreement, plan)) return null;
  const writer = plan.writer_evidence;
  const protectedPin = writer && protectedLearningPin(plan, writer.repo);
  if (!v || !receipt || !outcome || !writer || !protectedPin) return <Note tone="warn">The signed measurement history for this move is unavailable. Refresh evidence before reporting an outcome.</Note>;
  const incoming = readSignedWindow(raw, v, agreement, Date.now());
  const incident = m?.incident;
  const source = outcome.replacement?.state === "awaiting_reference" && !outcome.replacement.repair
    ? outcome.replacement.source : undefined;
  const miss = source?.miss ?? (incident?.state === "open" && !incident.repair ? incident.miss : undefined);
  const validReference = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(reference);
  const history = observationHistory(v);
  const shared = history.state === "confirmed" || history.state === "empty";
  // A miss stays on screen after it expires; a correction needs one still in force.
  const aged = !!outcome.measurement && outcomeTime(outcome.measurement.expires_at) <= Date.now();
  const correction = readCorrection(plan, outcome, Date.now()), effect = readCorrectionEffect(incident, Date.now());
  const correctionScope = JSON.stringify([receipt.assignment_sha256, receipt.move_id, v.boundary_sha256, incident?.miss]);
  const correctionStarted = correctionAttempt?.scope === correctionScope;
  const effectPending = effect?.state === "awaiting_effect" || v.correction?.state === "unconfirmed" || v.correction?.state === "reserved" ||
    (effect?.state === "applied" && incident?.state !== "target_restored" && correction?.state !== "applied") ||
    (correctionStarted && effect?.state !== "applied") || (!!v.correction && !correction);
  const canImport = !effectPending && (shared || history.state === "awaiting_window");
  const catalogOrg = v.catalog_enrollment_org;
  const catalogEnrollment = typeof catalogOrg === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(catalogOrg) &&
    enabled && !reload && shared && !effectPending && outcome.observation === "missed" && !aged && !outcome.replacement &&
    (plan.scope_kind === "paired_receiver" || (plan.scope_kind === undefined && plan.environment === "staging")) &&
    agreement.metric === "rehearsal_manifest_available" && agreement.baseline === 0 && agreement.direction === "increase" && agreement.target === 1 &&
    m?.value === 0 && incident?.state === "open" && !incident.repair && !effect && m.record === incident.miss && m.sha256 === incident.miss_sha256 &&
    isGoalItem(writer.item_id) && writer.item_id === scope.item_id && writerDigest(receipt.assignment_sha256) &&
    receipt.assignment_sha256 === scope.assignment_sha256 && outcomeId(receipt.move_id) ? {
      schema: "loki.rehearsal-catalog/1", org: catalogOrg, item: writer.item_id, program: receipt.program,
      target: receipt.target, environment: receipt.environment, assignment_sha256: receipt.assignment_sha256,
      move_id: receipt.move_id, installation_sha256: v.installation_sha256, release_sha256: v.release_sha256,
      expectation_sha256: v.expectation_sha256, boundary_sha256: v.boundary_sha256, miss: incident.miss,
      miss_sha256: incident.miss_sha256, metric: agreement.metric,
    } : undefined;
  const downloadEnrollment = () => {
    if (!catalogEnrollment || flight.current) return;
    try {
      saveBlob(new Blob([JSON.stringify(catalogEnrollment, null, 2) + "\n"], { type: "application/json" }), "enrollment.json");
      setFileNotice("Catalog enrollment prepared for download. Keep it with the deployment owner.");
    } catch { setFileNotice("The catalog enrollment could not be downloaded in this browser."); }
  };
  const loadFile = async (file: File) => {
    if (!enabled || reload || flight.current || !canImport) return;
    const id = ++fileTurn.current, from = location.hash, token = authToken(), hub = base();
    const current = () => mounted.current && fileTurn.current === id && !flight.current &&
      location.hash === from && authToken() === token && base() === hub;
    fileDraft.current = false;
    setRaw(""); setFileNotice("");
    if (!file.size || file.size > 4096) {
      setReadingFile(false); setFileNotice("Choose a signed JSON report of up to 4 KiB.");
      return;
    }
    setReadingFile(true);
    try {
      const text = await file.text();
      if (!current()) return;
      if (!readSignedWindow(text, v, agreement, Date.now())) {
        setFileNotice("This file does not match the current report format, boundary, generation or timing.");
        return;
      }
      fileDraft.current = true;
      setRaw(text); setFileNotice("Report loaded for review. Import it to check its signature.");
    } catch {
      if (current()) setFileNotice("The selected file could not be read.");
    } finally { if (current()) setReadingFile(false); }
  };
  const downloadRequest = () => {
    const observer = agreement.observer;
    if (!enabled || reload || flight.current || !shared || !canImport || !observer) return;
    const at = Date.now(), repair = incident?.repair ?? outcome.replacement?.repair;
    const observed = effect?.state === "applied" ? outcomeTime(effect.observed_at) + 1 : 0;
    const earliest = Math.max(at, outcomeTime(v.deployed_at), outcomeTime(m?.ended_at) || 0, outcomeTime(repair?.reported_at) || 0, observed);
    const latest = expiration - agreement.window_seconds * 1000 - 1;
    const request = {
      schema: "loki.outcome-window-request/1", scope: "rehearsal", scope_kind: plan.scope_kind ?? "workspace",
      program: receipt.program, move: receipt.move_id, target: receipt.target, environment: receipt.environment,
      assignment_sha256: receipt.assignment_sha256, protected_sha256: receipt.protected_sha256,
      expectation_sha256: v.expectation_sha256, observer_sha256: v.observer_sha256,
      boundary_sha256: v.boundary_sha256, installation_sha256: v.installation_sha256,
      metric: agreement.metric, window_seconds: agreement.window_seconds, min_samples: observer.min_samples,
      max_age_s: observer.max_age_s, next_generation: v.next_generation,
      requested_at: new Date(at).toISOString(), deployed_at: v.deployed_at, earliest_start_at: new Date(earliest).toISOString(),
      ...(m ? { previous_window_ended_at: m.ended_at, previous_window_expires_at: m.expires_at } : {}),
      ...(repair ? { repair_reported_at: repair.reported_at } : {}),
      ...(effect?.state === "applied" ? { correction_observed_at: effect.observed_at } : {}),
      ...(latest >= earliest ? { suggested_latest_start_before_previous_expiry_at: new Date(latest).toISOString() } : {}),
    };
    try {
      saveBlob(new Blob([JSON.stringify(request, null, 2) + "\n"], { type: "application/json" }), "loki-observer-request.json");
      setFileNotice("Observer request prepared for download. Share it with the configured observer.");
    } catch { setFileNotice("The observer request could not be downloaded in this browser."); }
  };
  const submit = async (action: "repair" | "import" | "reconcile" | "apply_correction" | "resume_correction" | "check_correction") => {
    const repair = action === "repair";
    const reconcile = action === "reconcile" && history.state === "pending" ? history : undefined;
    const apply = action === "apply_correction";
    const resume = action === "resume_correction";
    const correct = apply || resume || action === "check_correction";
    if (!enabled || reload || flight.current || readingFile || (action === "reconcile" ? !reconcile :
        correct ? !correction || (apply || resume ? !shared || outcome.observation !== "missed" || aged || correctionReview !== plan ||
          (apply ? effectPending || correction.state !== "available" : correction.state !== "reserved" || resumeHold === plan ||
            (correctionStarted && correctionAttempt?.review !== correction.review_sha256))
          : !effectPending || correction.state === "reserved" || (correctionStarted && correctionAttempt?.review !== correction.review_sha256))
          : repair ? !shared || effectPending || !miss || !validReference : !canImport || !incoming)) return;
    const from = location.hash, epoch = turn.current, token = authToken(), hub = base();
    const active = () => turn.current === epoch && location.hash === from && token === authToken() && hub === base();
    const pins = { receipt, expectation_sha256: v.expectation_sha256, boundary_sha256: v.boundary_sha256 };
    flight.current = true; setBusy(true); say("");
    try {
      const read = async () => {
        const next = await getGoalRehearsal(scope.program, plan.environment, plan.target,
          scope.scope_kind !== undefined ? scope.assignment_sha256 : undefined);
        if (!active() || !matchesRehearsal(next, scope, plan.environment, plan.target) || !next.observation ||
            next.writer_evidence?.repo !== writer.repo || next.writer_evidence.item_id !== writer.item_id ||
            next.writer_evidence.result_sha256 !== writer.result_sha256 ||
            JSON.stringify(protectedLearningPin(next, writer.repo)) !== JSON.stringify(protectedPin) ||
            next.receipt?.move_id !== receipt.move_id || next.receipt.review_sha256 !== receipt.review_sha256 ||
            next.observation.boundary_sha256 !== v.boundary_sha256 || next.observation.observer_sha256 !== v.observer_sha256 ||
            next.observation.release_sha256 !== v.release_sha256 || next.observation.installation_sha256 !== v.installation_sha256 ||
            next.observation.deployed_at !== v.deployed_at ||
            rehearsalOrder(next) !== rehearsalOrder(plan)) throw new Error();
        const state = currentObservation(next, agreement, Date.now());
        if (!state) throw new Error();
        return { next, state };
      };
      const sha = action === "import" && incoming ? await windowDigest(incoming) : null;
      const before = await read();
      const latest = before.next.observation;
      const fresh = latest && observationHistory(latest);
      if (correct && correction) {
        const offered = readCorrection(before.next, before.state, Date.now());
        if (!offered || offered.miss !== correction.miss || offered.review_sha256 !== correction.review_sha256 ||
            offered.description !== correction.description || offered.reference !== correction.reference ||
            (correction.action_sha256 && offered.action_sha256 !== correction.action_sha256) ||
            ((apply || resume) && (offered.state !== (apply ? "available" : "reserved") ||
              before.state.observation !== "missed" || fresh?.state !== "confirmed")) ||
            (!apply && !resume && offered.state === "reserved")) throw new Error();
        setCorrectionReview(undefined);
        if (offered.state !== "applied") {
          setCorrectionAttempt({ scope: correctionScope, review: correction.review_sha256 });
          fileDraft.current = false; setRaw(""); setFileNotice("");
          try {
            await requestGoalCorrection(scope.program, { ...pins, miss: correction.miss, review_sha256: correction.review_sha256,
              mode: apply ? "apply" : resume ? "resume" : "reconcile" });
          } catch { /* Reopen the original evidence after any response. */ }
        }
        const next = offered.state === "applied" ? before : await read();
        const checked = readCorrection(next.next, next.state, Date.now());
        if (!active()) return;
        if (checked?.review_sha256 !== correction.review_sha256 || checked.miss !== correction.miss ||
            (offered.action_sha256 && checked.action_sha256 !== offered.action_sha256)) throw new Error();
        if (resume && checked.state === "reserved") setResumeHold(next.next);
        setRaw(""); setReference(""); put(next.next);
        say(checked.state === "applied" ? "Local correction confirmed. Request a fresh signed observation."
          : "The local correction is unconfirmed. Check its status before taking another action.");
        return;
      }
      if (!active() || !latest || latest.next_generation !== v.next_generation || fresh?.state !== history.state ||
          (reconcile && (fresh?.state !== "pending" || fresh.kind !== reconcile.kind || fresh.review_sha256 !== reconcile.review_sha256)) ||
          before.state.measurement?.sha256 !== m?.sha256 ||
          before.state.replacement?.repair?.record !== outcome.replacement?.repair?.record ||
          (source && (before.state.replacement?.state !== "awaiting_reference" ||
            before.state.replacement.source.miss !== source.miss || before.state.replacement.source.move !== source.move)) ||
          (before.state.measurement?.incident?.repair?.record ?? null) !== (incident?.repair?.record ?? null) ||
          JSON.stringify(before.state.measurement?.incident?.effect) !== JSON.stringify(effect) ||
          ((latest.correction?.state === "unconfirmed" || latest.correction?.state === "reserved") && action !== "reconcile") ||
          (action === "import" && !readSignedWindow(raw, latest, agreement, Date.now()))) throw new Error();
      setUnconfirmed(plan);
      try {
        await recordGoalObservation(scope.program, reconcile ? { ...pins, reconcile_sha256: reconcile.review_sha256 }
          : repair ? { ...pins, repair: { miss: miss!, reference,
          ...(source ? { from_move: source.move } : {}) } } : { ...pins, report: incoming! });
      } catch { /* Look for the exact recording. A failed transport response is inconclusive. */ }
      const { next, state } = await read();
      const observed = state.measurement;
      const note = source ? state.replacement?.source.move === source.move && state.replacement.source.miss === miss
        ? state.replacement.repair : null : observed?.incident?.miss === miss ? observed?.incident?.repair : null;
      if (reconcile ? !m || !observed || observed.sha256 !== m.sha256 || observed.generation !== m.generation ||
          observed.incident?.repair?.record !== m.incident?.repair?.record ||
          state.replacement?.repair?.record !== outcome.replacement?.repair?.record
          : repair ? note?.reference !== reference || note?.by !== "owner" : !incoming || !observed || observed.sha256 !== sha ||
          observed.generation !== incoming.generation || observed.started_at !== incoming.started_at ||
          observed.ended_at !== incoming.ended_at || observed.observed_at !== incoming.observed_at ||
          observed.value !== incoming.value || observed.samples !== incoming.samples) throw new Error();
      if (!active() || !next.observation) return;
      const recorded = observationHistory(next.observation);
      setRaw(""); setReference(""); put(next);
      if (recorded.state === "confirmed") {
        say(reconcile ? "The original request now shows this evidence." :
          repair ? "Repair reference recorded. A new observation is required." : "Signed observation recorded on the original request.");
      } else if (repair && source && recorded.state === "empty") {
        say("Replacement reference recorded locally. A fresh signed window is required.");
      } else {
        say("Evidence recorded locally. The original request has not confirmed this update.");
      }
    } catch { if (active()) {
      if (correct) {
        setCorrectionReview(undefined);
        if (resume) setResumeHold(plan);
        say("The original receipt could not confirm the local correction. Check its status or refresh the original evidence.");
      } else {
        setUnconfirmed(plan); say("The original receipt could not confirm this entry. Refresh evidence before trying again.");
      }
    } }
    finally { flight.current = false; if (mounted.current) setBusy(false); }
  };
  return <section aria-label="Independent observation" className="lk-sect">
    <h3>Independent observation</h3>
    <p>These signed windows measure this local rehearsal.</p>
    {enabled && !reload && shared && !effectPending ? <LocalLearningLink repo={writer.repo} plan={plan} /> : null}
    <p role="status"><strong>{history.state === "awaiting_window" ? "A later report is incomplete. The values below are historical." :
      m && !shared ? "Local window recorded. Request evidence is unconfirmed." : outcome.observation === "stale" ? "Last observation expired." : outcome.observation === "pending" ? "Waiting for the first signed window."
      : outcome.observation === "missed" ? "The last window missed the target." : "The last window met the local target."}</strong>
      {m ? <> {agreement.metric} measured {outcomeNumber(m.value)} across {m.samples.toLocaleString()} samples. Window ended {timeOfOutcome(m.ended_at)}.</> : null}</p>
    <FactList items={[
      ...(v.promotion_hold || outcome.observation === "stale" ? [["Local promotion", !shared ? "Held for request evidence confirmation"
        : outcome.observation === "stale" ? "Held for a fresh observation"
        : v.promotion_hold === "missed" ? "Held for a missed target" : "Held for the first observation"]] as [string, string][] : []),
      ["Agreed target", agreement.metric + (agreement.direction === "increase" ? " at least " : " at most ") + outcomeNumber(agreement.target)],
      ["Required window", windowOfOutcome(agreement.window_seconds)],
      ...(m ? [["Last window started", timeOfOutcome(m.started_at)], ["Last window expires", timeOfOutcome(m.expires_at)]] as [string, ReactNode][] : []),
      ["Next report", v.next_generation.toString()],
      ["Observation boundary", <span className="lk-line lk-long"><code>{v.boundary_sha256}</code><CopyButton small text={v.boundary_sha256} what="observation boundary" /></span>],
    ]} />
    {shared && !effectPending ? <RehearsalRecoverySummary outcome={outcome} canAct={enabled && !reload} /> : null}
    {history.state === "awaiting_window" ? <Note tone="warn">The next window was reserved but never recorded. Import the same signed report to finish. Prior results cannot authorize promotion.</Note>
      : history.state === "unavailable" ? <Note tone="warn">Request history is unavailable. Refresh evidence before continuing.</Note>
      : history.state === "pending" ? <>
        <Note tone="warn">The {history.kind === "repair" ? "repair reference" : "signed window"} is saved locally but missing from the original request. Link this record without repeating the work or importing another report.</Note>
        <Button busy={busy} disabled={!enabled || reload || readingFile} onClick={() => void submit("reconcile")}>Update request history</Button>
      </> : history.state === "confirmed" ? <p className="lk-f2">Latest evidence recorded on the original request.</p> : null}
    {effect?.state === "applied" && !effectPending ? <p role="status">Local correction confirmed at {timeOfOutcome(effect.observed_at)}.
      {outcome.observation === "met" ? " A separate signed window confirmed the current target."
        : " Recovery requires a separate fresh signed window."}</p> : null}
    {shared && correction?.state === "reserved" && resumeHold !== plan &&
      (!correctionStarted || correctionAttempt?.review === correction.review_sha256) ? <>
      <Note tone="warn">The Hub found the original reservation. The correction stopped before it could start.</Note>
      <Button small busy={busy} disabled={!enabled || reload || readingFile} onClick={() => setCorrectionReview(plan)}>Review unfinished correction</Button>
      {correctionReview === plan && enabled && !reload ? <ConfirmDialog title="Finish this local correction?"
        say={`${correction.description} Reference ${correction.reference}. Confirm this exact isolated correction again before it starts.`}
        verb="Confirm and finish" busy={busy} onClose={() => { if (!flight.current) setCorrectionReview(undefined); }}
        onConfirm={() => void submit("resume_correction")} /> : null}
    </> : effectPending ? <>
      <Note tone="warn">The local correction could not be confirmed. Check the original correction status before reporting a repair or sending another window.</Note>
      {correction && correction.state !== "applied" && correction.state !== "reserved" &&
        (!correctionStarted || correctionAttempt?.review === correction.review_sha256) ?
        <Button small busy={busy} disabled={!enabled || reload || readingFile} onClick={() => void submit("check_correction")}>Check correction status</Button> :
        <p>Refresh evidence for the original move to recover the exact status.</p>}
    </> : shared && outcome.observation === "missed" && !aged && correction?.state === "available" ? <>
      <p>The Hub can apply the enrolled correction to this isolated rehearsal. If you repair it yourself, use the manual reference below.</p>
      <Button small busy={busy} disabled={!enabled || reload || readingFile} onClick={() => setCorrectionReview(plan)}>Review local correction</Button>
      {correctionReview === plan && enabled && !reload ? <ConfirmDialog title="Apply this local correction?"
        say={`${correction.description} Reference ${correction.reference}. This applies only to this ${plan.environment} rehearsal. A separate signed observation must confirm recovery.`}
        verb="Apply local correction" busy={busy} onClose={() => { if (!flight.current) setCorrectionReview(undefined); }}
        onConfirm={() => void submit("apply_correction")} /> : null}
    </> : null}
    {shared && miss && !effectPending ? <>
      {source ? <p>This incident began on the previous local move <code className="lk-long">{source.move}</code>.</p> : null}
      <p>Resolve the failure in the original environment. Recording a repair reference keeps the incident open until a fresh signed window confirms recovery.</p>
      <TextField label="Repair reference" value={reference} maxLength={128} onChange={e => setReference(e.target.value)}
        help="Use the identifier from your incident or change record." />
      <Button busy={busy} disabled={!enabled || reload || readingFile || !validReference} onClick={() => void submit("repair")}>Record repair reference</Button>
    </> : null}
    {canImport ? <>
      {shared && miss ? <p>Further missed windows can still be recorded. A successful recovery window must start after the repair is recorded.</p> : null}
      {shared ? <p><Button small disabled={!enabled || reload || busy} onClick={downloadRequest}>Download observer request</Button></p> : null}
      {shared ? <p className="lk-f2">Share the request with the configured observer. Its timing is guidance. A recovery window must follow any required repair and confirmed effect.</p> : null}
      {catalogEnrollment ? <p><Button small disabled={busy} onClick={downloadEnrollment}>Download catalog enrollment</Button>{" "}
        <span className="lk-f2">For the deployment owner’s Hub configuration. Keep it separate from the observer request.</span></p> : null}
      <label className="lk-field">Choose signed observation file
        <input className="lk-long" type="file" accept=".json,application/json" disabled={!enabled || reload || busy}
          onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ""; if (file) void loadFile(file); }} />
      </label>
      <TextArea label="Signed observation JSON" help="Choose a JSON file up to 4 KiB or paste the report. The Hub checks its signature and timing on import."
        value={raw} maxLength={4096} rows={4} onChange={e => {
          fileTurn.current++; fileDraft.current = false; setReadingFile(false); setFileNotice(""); setRaw(e.target.value);
        }} />
      {readingFile || fileNotice ? <p role="status">{readingFile ? "Reading the signed report file." : fileNotice}</p> : null}
      {raw && !incoming ? <p role="status">Check the report format, boundary, generation, sample count and window times. A successful recovery window must follow the recorded repair.</p> : null}
      {incoming ? <p>Reported value {incoming.value} across {incoming.samples} samples. Signature check pending.</p> : null}
      <Button busy={busy} disabled={!enabled || reload || readingFile || !incoming} onClick={() => void submit("import")}>Import signed report</Button>
    </> : null}
    {message ? <p role="status">{message}</p> : null}
  </section>;
}

function LocalRehearsal({ scope, current }: { scope: RehearsalScope; current: boolean }) {
  const single = scope.scope_kind !== undefined;
  const receiver = scope.scope_kind === "paired_receiver" ? scope.receiver : undefined;
  const [plan, setPlan] = useState<GoalRehearsalPlan>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [confirm, setConfirm] = useState(false);
  const [dependencyNotice, setDependencyNotice] = useState("");
  const live = useRef(false), lock = useRef(false), pending = useRef<GoalRehearsalPlan | undefined>(undefined);
  const lastPlan = useRef<{ environment: GoalRehearsalStage; target: string } | undefined>(undefined);
  const singlePreview = useRef<{ target: string; protected: string } | undefined>(undefined);
  const dependencySeen = useRef(false);
  const freshness = useRef(0);
  const statusRef = useRef<HTMLParagraphElement>(null), focusResult = useRef(false);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useLayoutEffect(() => {
    freshness.current++;
    if (!current) { focusResult.current = false; setConfirm(false); setPlan(undefined); singlePreview.current = undefined; }
  }, [current]);
  useEffect(() => {
    if (busy || !focusResult.current) return;
    focusResult.current = false;
    if (current && (!document.activeElement || document.activeElement === document.body)) statusRef.current?.focus();
  }, [busy, current, plan, problem]);
  const review = async (environment: GoalRehearsalStage, target?: string, send?: GoalRehearsalPlan) => {
    if (!current || lock.current || (pending.current && send)) return;
    if (send) focusResult.current = true;
    const from = location.hash, epoch = freshness.current, token = authToken(), hub = base();
    const here = () => live.current && epoch === freshness.current && location.hash === from && token === authToken() && hub === base();
    lock.current = true; setBusy(true); setProblem(""); setConfirm(false); setDependencyNotice("");
    const read = async () => {
      const p = await getGoalRehearsal(scope.program, environment, target,
        single ? scope.assignment_sha256 : undefined);
      if (!here() || !matchesRehearsal(p, scope, environment, target) || (dependencySeen.current && !p.dependency)) throw new Error();
      if (p.dependency) dependencySeen.current = true;
      if (single && environment === "staging" && !p.held) {
        if (!singlePreview.current) {
          const preview = await getGoalRehearsal(scope.program, "preview", p.target, scope.assignment_sha256);
          if (!here() || !matchesRehearsal(preview, scope, "preview", p.target) || !preview.receipt) throw new Error();
          singlePreview.current = { target: preview.target, protected: preview.receipt.protected_sha256 };
        }
        const archive = p.approval ?? p.receipt ?? p.review_only;
        if (singlePreview.current?.target !== p.target || singlePreview.current?.protected !== archive?.protected_sha256)
          throw new Error("The staging archive differs from the reviewed preview.");
      }
      return p;
    };
    try {
      if (receiver) await matchReceiverWorkspace(receiver, scope.repo);
      if (!here()) return;
      let p = await read();
      if (!here()) return;
      const decision = send?.approval ?? send?.review_only;
      if (send && decision && !p.receipt && !p.held) {
        if ((p.approval ?? p.review_only)?.review_sha256 !== decision.review_sha256 ||
            p.review_only?.confirm_move !== send.review_only?.confirm_move || rehearsalOrder(p) !== rehearsalOrder(send)) {
          setPlan(p); setProblem("The plan changed. No rehearsal was requested. Review the current revisions and confirm them before continuing."); return;
        }
        pending.current = send;
        try { await rehearseGoal(scope.program, decision); } catch { /* Only read back. Never repeat a write on lost acknowledgement. */ }
        if (!here()) return;
        p = await read();
      }
      if (!here()) return;
      const expected = pending.current ?? send;
      if (pending.current && p.held) {
        setPlan(undefined); setProblem(p.held + " Check the original receipt before taking another action. This check cannot start a rehearsal."); return;
      }
      if (expected && ((p.receipt ?? p.review_only)?.review_sha256 !== (expected.approval ?? expected.review_only)?.review_sha256 ||
          (expected.review_only && (p.receipt?.move_id ?? p.review_only?.confirm_move) !== expected.review_only.confirm_move) ||
          rehearsalOrder(p) !== rehearsalOrder(expected))) {
        if (pending.current) throw new Error();
        setProblem("The local plan changed. No new rehearsal was requested.");
      }
      if (pending.current?.review_only && p.review_only)
        setProblem("The Hub receipt is still pending. Refresh to check it. Record existing move only if the original signed move is still shown.");
      if (single && p.environment === "preview" && p.receipt)
        singlePreview.current = { target: p.target, protected: p.receipt.protected_sha256 };
      lastPlan.current = { environment: p.environment, target: p.target };
      pending.current = undefined; setPlan(p);
    } catch {
      if (here()) {
        setPlan(undefined);
        setProblem(pending.current ? "The rehearsal may have run. Check the original receipt before taking another action. This check cannot start a rehearsal." :
          "Hub could not match the local target, current permissions and signed builds. Refresh the assignment before trying again.");
      }
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };
  const waiting = pending.current;
  const dependency = current && !busy && plan ? dependencyRequest(plan, scope) : undefined;
  const requestText = dependency ? JSON.stringify(dependency, null, 2) + "\n" : undefined;
  const previewVerb = single ? "Rehearse local preview" : "Merge locally and preview";
  return <Sect title="Local delivery rehearsal" id="goal-rehearsal">
    {receiver ? <>
      <ReceiverRepositories members={receiver.members} />
      <p>The read-only receiver must already be serving its pinned revision in the same local environment. The Hub only installs the primary repository archive.</p>
    </> : null}
    <p>{single ? "Preview uses the approved repository archive in an isolated local copy." :
      "Preview merges the approved changes together in an isolated local copy."} Staging reuses the same files.
      Your branches, remote repositories and production stay untouched.</p>
    {single && !scope.agreement?.observer ? <p className="lk-f2">There is no observer for this request. Local rehearsal leaves the business outcome unmeasured.</p> : null}
    {problem ? <p role="alert">{problem}</p> : null}
    <div className="lk-line">
      {plan && plan.targets.length > 0 ? <Select label="Local rehearsal target" value={plan.target} disabled={busy || !current}
        options={plan.targets.map(value => ({ value, label: value }))} onChange={value => void review("preview", value)} /> : null}
      <Button disabled={!current} busy={busy} onClick={() => void review(
        waiting?.environment ?? plan?.environment ?? lastPlan.current?.environment ?? "preview",
        waiting?.target || plan?.target || lastPlan.current?.target || undefined)}>
        {waiting ? "Check original receipt" : plan || lastPlan.current ? "Refresh evidence" : "Review local targets"}</Button>
    </div>
    <p role="status" ref={statusRef} tabIndex={-1}>
      {busy ? "Checking the original evidence." : !current ? "Refreshing this assignment." :
        plan ? <><strong>{plan.environment === "preview" ? "Local preview" : "Local staging"}.</strong>{" "}
        {plan.held ??
          (plan.review_only ? "The signed move finished locally. The Hub still needs its receipt." :
           plan.receipt ? "Local rehearsal recorded. Production delivery is separate. Customer outcomes require a separate observation." : "Review the order and revisions before continuing.")}</> :
        waiting ? "The exact rehearsal receipt is unconfirmed." :
          problem ? "The current rehearsal evidence is unavailable." : null}
    </p>
    {plan ? <div hidden={busy || !current}>
      {requestText && plan.dependency ? <section className="lk-field" aria-label="Independent read-only report">
        <h3>Independent read-only report</h3>
        <p>{plan.dependency.confirmed ? "The signed report matched this worker result. This check is separate from any rehearsal or outcome." :
          "Rehearsal is held until the independent reader’s signed evidence matches this worker result."}</p>
        <p>Share this request only with the authorized independent reader. It does not authorize access or run the check.</p>
        <div className="lk-line">
          <Button small onClick={() => {
            if (lock.current || !live.current) return;
            try {
              saveBlob(new Blob([requestText], { type: "application/json" }), "loki-receiver-request.json");
              setDependencyNotice("The request is ready to share with the authorized reader.");
            } catch { setDependencyNotice("The browser could not download the request. Use Copy report request."); }
          }}>Download report request</Button>
          <CopyButton small text={requestText} label="Copy report request" />
        </div>
        {dependencyNotice ? <p role="status">{dependencyNotice}</p> : null}
      </section> : null}
      {plan.steps.length ? <ol className="lk-left" aria-label="Rehearsal order">{plan.steps.map(step =>
        <li key={step.service} className="lk-long"><strong>{step.service}</strong> <code>{step.commit}</code></li>)}</ol> : null}
      {plan.protected_members && !plan.held ? <details>
        <summary>{single ? "Review the protected branch and archive" : `Review ${plan.protected_members.length} protected branches and files`}</summary>
        <FactList items={[[single ? "Protected archive receipt" : "Local group", <code className="lk-long">{(plan.approval ?? plan.receipt ?? plan.review_only)?.protected_sha256}</code>]]} />
        {plan.protected_members.map(m => <div className="lk-long" key={m.repo}>
          <strong>{m.repo}</strong> <code>{m.base_ref.slice("refs/heads/".length)}</code>
          <FactList items={[["Base", <code>{m.base_sha}</code>], ["Final", <code>{m.head}</code>],
            ["Git tree", <code>{m.tree}</code>], ["Archive SHA-256", <code>{m.archive_sha256}</code>]]} />
        </div>)}
      </details> : null}
      {plan.receipt || plan.review_only ? <FactList items={[["Local move", <code className="lk-long">{plan.receipt?.move_id ?? plan.review_only?.confirm_move}</code>]]} /> : null}
      {plan.review_only ? <>
        <Button disabled={busy || !current} onClick={() => setConfirm(true)}>Record existing move</Button>
        {confirm && current ? <ConfirmDialog title="Record this local move?"
          say={"Match " + plan.review_only.confirm_move + " to its original approval and save the receipt. This will not run the deployment again."}
          verb="Record existing move" onClose={() => setConfirm(false)}
          onConfirm={() => void review(plan.environment, plan.target, plan)} /> : null}
      </> : null}
      {scope.agreement?.observer && plan.receipt ? <RehearsalEvidence
        key={JSON.stringify([plan.receipt.move_id, plan.receipt.review_sha256, plan.observation?.boundary_sha256])}
        scope={scope} agreement={scope.agreement} plan={plan} enabled={current && !busy} put={setPlan} /> : null}
      {plan.approval ? <Button kind="main" disabled={busy || !current} onClick={() => setConfirm(true)}>{plan.environment === "preview" ? previewVerb : "Rehearse staging"}</Button> : null}
      {plan.receipt && plan.environment === "preview" ?
        <Button disabled={busy || !current} onClick={() => void review("staging", plan.target)}>Review staging</Button> : null}
      {plan.environment === "staging" ? <Button disabled={busy || !current} onClick={() => void review("preview", plan.target)}>View preview</Button> : null}
      {confirm && plan.approval && current ? <ConfirmDialog title={plan.environment === "preview" ?
        single ? "Rehearse using the approved local archive?" : "Merge in the local copy and preview?" : "Rehearse local staging?"}
        say={single ? (plan.environment === "preview" ? "Install the exact approved archive on " : "Reuse the exact archive from preview on ") +
          plan.target + ". This can replace the current local rehearsal." :
          (plan.environment === "preview" ? "Merge the approved heads only in the private local copy. " : "Reuse the exact files from preview. ") +
          "Install the " + plan.steps.length + " listed revisions on " + plan.target + " in order. This can replace the current local rehearsal."}
        verb={plan.environment === "preview" ? previewVerb : "Rehearse staging"} onClose={() => setConfirm(false)}
        onConfirm={() => void review(plan.environment, plan.target, plan)} /> : null}
    </div> : null}
  </Sect>;
}

type QueueIdentity = { item_id: string; repo: string; request_ref?: string; operator?: string };
type QueueEvidence = "held" | "expired" | "leased" | "queued" | "done" | "failed" | "cancelled";
type QueueItemRead = { item?: { id?: unknown; repo?: unknown; kind?: unknown; state?: unknown; ending?: unknown; held_cause?: unknown;
  lease_expires_at?: unknown; request?: { local_goal?: { invocation?: unknown }; by?: unknown } } };

export function originalGoalQueueState(identity: QueueIdentity, read: QueueItemRead, now: number): QueueEvidence | null {
  const item = read?.item;
  const kind = item?.kind === "goal" || (item?.kind === "start" && !!identity.request_ref && !!identity.operator &&
    typeof item.request?.local_goal?.invocation === "string");
  if (!item || !kind || item.id !== identity.item_id || item.repo !== identity.repo ||
      (identity.request_ref !== undefined && (typeof item.request?.local_goal?.invocation !== "string" ||
        "req-" + item.request.local_goal.invocation !== identity.request_ref)) ||
      (identity.operator !== undefined && item.request?.by !== identity.operator)) return null;
  if (item.state === "leased") {
    const at = outcomeTime(item.lease_expires_at);
    return Number.isFinite(at) ? (at <= now ? "expired" : "leased") : null;
  }
  if (item.state === "queued" && item.ending === "held") return item.held_cause === "unknown_act" ? "held" : null;
  return item.state === "queued" || item.state === "done" || item.state === "failed" || item.state === "cancelled" ? item.state : null;
}

const queueEvidenceWords: Record<QueueEvidence | GoalOutputEvidence["state"], string> = {
  held: "The original item is held for review. Check the existing run or signed output with the Hub owner before requesting any replacement.",
  expired: "The original worker’s lease expired. The last read did not establish whether its work finished. Ask the Hub owner to review the original request.",
  leased: "The queue still reports a lease. This confirms the reservation only. Check again before relying on worker activity.",
  queued: "The original item is queued. A queue position does not confirm worker activity.",
  done: "The queue marked the item done. Open the original assignment to check its retained receipt before relying on the result.",
  failed: "The queue marked the item failed. Review any retained work on this item before requesting a replacement.",
  cancelled: "The queue marked the item cancelled. Review its existing work before starting another request.",
  local_only: "The local seal matches this assignment. The Hub did not admit its output. Keep the original assignment on hold.",
  unconfirmed: "The Hub could not verify a matching local seal. Inspect the original checkout and keep the assignment on hold.",
};

type GoalEvidencePins = Omit<GoalOutputEvidence, "state">;
function OriginalQueueStatus({ identity, evidence }: { identity: QueueIdentity; evidence?: GoalEvidencePins }) {
  const [read, setRead] = useState<{ checking: true } | { state: QueueEvidence | GoalOutputEvidence["state"]; at: number } | { error: true }>();
  const turn = useRef(0);
  const check = async () => {
    const id = ++turn.current, token = authToken(), hub = base(), address = location.hash;
    const current = () => id === turn.current && token === authToken() && hub === base() && address === location.hash;
    setRead({ checking: true });
    try {
      const path = `/v1/queue/items/${encodeURIComponent(identity.item_id)}`;
      if (evidence) {
        const value = (await hubGet<{ goal_output_evidence?: GoalOutputEvidence }>(
          path + "?goal_evidence=" + encodeURIComponent(evidence.assignment_sha256), { fresh: true })).goal_output_evidence;
        if (!current()) return;
        const match = value && (value.state === "local_only" || value.state === "unconfirmed") &&
          value.item_id === evidence.item_id && value.assignment_sha256 === evidence.assignment_sha256 &&
          value.plan_revision === evidence.plan_revision && value.resume_watch === evidence.resume_watch &&
          value.receiver_sha256 === evidence.receiver_sha256;
        setRead(match ? { state: value.state, at: Date.now() } : { error: true });
        return;
      }
      const value = await hubGet<QueueItemRead>(path, { fresh: true });
      if (!current()) return;
      const at = Date.now(), state = originalGoalQueueState(identity, value, at);
      setRead(state ? { state, at } : { error: true });
    } catch { if (current()) setRead({ error: true }); }
  };
  useEffect(() => {
    const clear = () => { turn.current++; setRead(undefined); };
    const visible = () => { if (document.visibilityState === "visible") clear(); };
    window.addEventListener("hashchange", clear);
    window.addEventListener("loki-hub-changed", clear);
    document.addEventListener("visibilitychange", visible);
    return () => {
      turn.current++;
      window.removeEventListener("hashchange", clear);
      window.removeEventListener("loki-hub-changed", clear);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  useEffect(() => {
    if (!read || !("at" in read)) return;
    const timer = setTimeout(() => setRead(undefined), 30_000);
    return () => clearTimeout(timer);
  }, [read]);
  return <div className="lk-field">
    <Button small busy={!!read && "checking" in read} onClick={() => void check()}>{evidence ? "Check original evidence" : "Check original queue item"}</Button>
    {!read ? null : "checking" in read ? (evidence ? <p role="status">Checking the exact local seal.</p> : null) : "error" in read ?
      <p role="status">{evidence ? "The original held evidence is unavailable. Refresh the assignment to check access and current state."
        : "The Hub could not confirm this queue item. Check your access or refresh the original assignment before acting."}</p> :
      <p role="status">{queueEvidenceWords[read.state]} Checked <time dateTime={new Date(read.at).toISOString()}>{new Date(read.at).toLocaleTimeString()}</time>.</p>}
  </div>;
}

function AssignmentWork({ work, checkout, owner, onOpen }: { work: GoalAssignmentWork; checkout: string; owner?: boolean; onOpen?: OpenAssignment }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(false);
  const active = useRef(false), sending = useRef(false);
  const route = useRoute(), focused = useRef<string | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (!owner || route.query?.focus !== "assigned-work" ||
        (route.query.repo !== checkout && !(route.query["finished-item"] === work.item_id && route.query.repo === work.repo)) ||
        route.query.assignment !== work.assignment_sha256) return;
    const address = location.hash;
    if (focused.current === address) return;
    const heading = document.getElementById("goal-assignment");
    if (!heading) return;
    focused.current = address;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start", inline: "nearest" });
  }, [owner, route.query?.focus, route.query?.repo, route.query?.assignment, route.query?.["finished-item"],
    checkout, work.item_id, work.repo, work.assignment_sha256]);
  const canReadRun = ["leased", "waiting", "held", "paused", "done", "failed", "cancelled"].includes(work.state);
  const follow = async (): Promise<void> => {
    if (!canReadRun || !work.change_id || !onOpen || sending.current) return;
    const from = location.hash, token = authToken(), hub = base();
    sending.current = true; setBusy(true); setProblem(false);
    const current = () => active.current && location.hash === from && token === authToken() && hub === base();
    try {
      const { work: candidate, goal_assignment_link: link } = await getWorkItem(work.change_id, true);
      if (!current()) return;
      if (candidate.origin_repo !== work.repo || ![candidate.change_id, ...candidate.runs.map(run => run.change_id)].includes(work.change_id))
        throw new Error("Assignment changed");
      const attempts = [candidate.latest, candidate.shown, ...candidate.runs].filter((run): run is NonNullable<typeof run> => !!run);
      const unique = [...new Map(attempts.filter(run => run.source_id && run.run_id)
        .map(run => [JSON.stringify([run.source_id, run.run_id]), run] as const)).values()];
      const pinned = link?.assignment_sha256 === work.assignment_sha256 && link.repo === work.repo &&
        link.item_id === work.item_id && link.change_id === work.change_id && link.checkout === checkout &&
        (work.program_id === undefined || link.program_id === work.program_id) &&
        unique.find(run => run.source_id === link.source_id && run.run_id === link.run_id);
      if (!pinned && unique.length > 12) throw new Error("Too many attempts to confirm this assignment");
      const matches = await Promise.all((pinned ? [pinned] : unique).map(async ({ source_id, run_id }) => {
        const exact = await getRunDetail(source_id, run_id, true);
        return exact.source_id === source_id && exact.run_id === run_id && assignmentRunMatches(work, exact) ? exact : null;
      }));
      if (!current()) return;
      const exact = matches.filter(match => match !== null);
      if (exact.length !== 1) throw new Error("The original assigned run is unavailable or ambiguous");
      onOpen(exact[0]!.source_id, exact[0]!.run_id, work, checkout);
    } catch { if (current()) setProblem(true); }
    finally { sending.current = false; if (current()) setBusy(false); }
  };
  const status = assignmentStatus[work.state] ?? assignmentStatus.unknown;
  const progress = assignmentProgressOf(work);
  const terminal = assignmentTerminalOf(work, progress, owner);
  const unmatchedReceipt = owner && progress?.phase === "committed" && progress.terminal && !terminal;
  const refs: [string, string | undefined][] = progress ? [
    ["Worker claim digest", progress.worker_claim_sha256],
    ["Approved workspace", assignmentDigest(work.workspace_sha256) ? work.workspace_sha256 : undefined],
    ["Read-only receiver digest", owner && writerDigest(work.receiver_sha256) ? work.receiver_sha256 : undefined],
    ["Combined output heads", assignmentDigest(progress.heads_sha256) ? progress.heads_sha256 : undefined],
    ["Owner start watch", assignmentWatch(progress.start_watch) ? progress.start_watch : undefined],
    ["Owner continuation watch", assignmentWatch(progress.resume_watch) ? progress.resume_watch : undefined],
    ["Plan revision", assignmentDigest(progress.plan_revision) ? progress.plan_revision : undefined],
    ["Owner decision digest", assignmentDigest(progress.hub_plan_sha256) ? progress.hub_plan_sha256 : undefined],
    ["Worker result digest", (progress.phase === "committed" || progress.phase === "settled") ? progress.result_sha256 : undefined],
    ["Settlement review digest", progress.phase === "settled" ? progress.review_sha256 : undefined],
    ["Planning closure digest", progress.phase === "cancelled" && writerDigest(progress.review_sha256) ? progress.review_sha256 : undefined],
  ] : [];
  const a = work.agreement;
  const description = unmatchedReceipt ? ["Retained finish receipt unconfirmed", "Refresh the goal and review the original assignment before relying on this receipt."]
    : progress?.phase === "cancelled" && writerDigest(progress.review_sha256)
    ? ["Expired plan closed", "The owner released this reservation. To do this again, send a new request and approve it."]
    : progress ? progressStatus[progress.phase] : status;
  return <Sect title="Assigned work" id="goal-assignment">
    <p role="status"><strong>{description[0]}.</strong> {description[1]}</p>
    {progress ? <p className="lk-f2">Recorded <time dateTime={progress.updated_at}>{new Date(progress.updated_at).toLocaleString()}</time>.</p> : null}
    {owner && writerDigest(work.receiver_sha256) ? work.receiver && work.receiver.receiver_sha256 === work.receiver_sha256 &&
      receiverWorkspace(work.receiver, work.repo) ? <ReceiverScope receiver={work.receiver} checkHome={work.repo} /> :
      <p>This assignment can change {work.repo}. Review the read-only receiver and its pinned revision in the original plan or assignment.</p> : null}
    <FactList items={[
      ["Working repository", <code className="lk-long">{work.repo}</code>],
      ["Queue item", <span className="lk-line lk-long"><code>{work.item_id}</code><CopyButton small text={work.item_id} what="queue item" /></span>],
      ["Assigned operator", <code className="lk-long">{work.operator}</code>],
      ["Assignment request", <span className="lk-line lk-long"><code>{work.request_ref}</code><CopyButton small text={work.request_ref} what="assignment request reference" /></span>],
      ...(a ? [["Operator metric", <code className="lk-long">{a.metric}</code>],
        ["Target", `${a.direction === "increase" ? "Increase" : "Decrease"} from ${a.baseline} to ${a.target}`],
        ["Observation window", `${a.window_seconds.toLocaleString()} seconds`]] as [string, ReactNode][] : []),
    ]} />
    {progress ? <details><summary className="lk-tap">Assignment trace references</summary>
      <FactList items={[["Lease epoch", progress.lease_epoch.toLocaleString()], ...refs.flatMap(([name, value]): [string, ReactNode][] =>
        value ? [[name, <span className="lk-line lk-long"><code>{value}</code><CopyButton small text={value} what={name.toLowerCase()} /></span>]] : [])]} />
    </details> : null}
    {terminal ? <details>
      <summary className="lk-tap">Retained worker receipt</summary>
      <p>The Hub matched the finished result to the original plan, outcome agreement and finish receipt. Keep these references if you need to review the work with a Hub owner.</p>
      <FactList items={[
        ["Assignment digest", terminal.assignment_sha256],
        ["Outcome agreement digest", terminal.outcome_id],
        ["Committed output digest", terminal.output_sha256],
        ["Finish reference", terminal.receipt_target],
        ["Finish receipt digest", terminal.receipt_digest],
      ].map(([name, value]): [string, ReactNode] => [name,
        <span className="lk-line lk-long"><code>{value}</code><CopyButton small text={value} what={name.toLowerCase()} /></span>])} />
    </details> : null}
    <p className="lk-f2">This queue status does not measure the goal’s outcome.</p>
    {["held", "paused", "unknown"].includes(work.state) || progress?.phase === "reconcile" || unmatchedReceipt ?
      <OriginalQueueStatus identity={work} /> : null}
    {problem ? <p role="alert">Hub could not confirm a run for this queue item. Refresh the goal to check the assignment.</p> : null}
    {canReadRun && work.change_id && onOpen ? <Button busy={busy} onClick={() => void follow()}>Open assigned run</Button> : null}
    {owner && (unmatchedReceipt || progress?.phase === "reconcile" || ["held", "paused", "access_unavailable", "failed", "unknown"].includes(work.state) ||
      (work.state === "done" && !progress)) ? <Button href={isGoalItem(work.item_id) ? withQuery(href.goalAssignments(), { item: work.item_id }) : href.goalAssignments()}>Review retained assignments</Button> : null}
  </Sect>;
}
function Detail({ g, prs, going, back, notes, codeOnly, outcomeCurrent, actionsCurrent, now: outcomeNow, assignmentOwner, onAssignmentOpen, ...acts }: { assignmentOwner?: boolean; onAssignmentOpen?: OpenAssignment; g: Goal; prs: PrStates | null; going: boolean; back: Back; notes?: ReactNode; codeOnly: boolean; now?: number; outcomeCurrent: boolean; actionsCurrent: boolean } & Acts) {
  // What a stop does, in the route's words, for as long as it is true; the focus goes there, because the button that had it is gone. The same when a goal goes on.
  const [effect, setEffect] = useState<{ t: string; ending: boolean } | null>(null), now = useRef<HTMLParagraphElement>(null), ending = stopping(g), still = isStopped(g), did = useRef<"stop" | "go" | null>(null);
  const [, rerenderSummary] = useState(0), expires = g.outcome_finish?.expires_at;
  useEffect(() => {
    if (outcomeNow !== undefined || !expires) return;
    const wait = Date.parse(expires) - Date.now();
    if (wait > 0) {
      const timer = setTimeout(() => rerenderSummary(n => n + 1), wait + 1);
      return () => clearTimeout(timer);
    }
  }, [expires, outcomeNow]);
  useEffect(() => {
    if ((did.current === "stop" || (did.current === "go" && !still)) && (!document.activeElement || document.activeElement === document.body)) now.current?.focus();
    if (going) did.current = "go"; else if (!still || did.current === "stop") did.current = null;
  }, [effect, still, going]);
  const ownedScope = assignmentOwner ? rehearsalScope(g) : null, assignedScope = outcomeCurrent ? ownedScope : null;
  // Stays on the page while the goal is read again, so what was reviewed is kept; its actions wait on `current`.
  const rehearsal = actionsCurrent && !going && !still ? ownedScope : null;
  const actionHold = outcomeCurrent ? null : "Confirming the latest goal and permissions";
  const heldPlan = planHeld(g), lead: Lead = g.plan_waits && showsPlan(g) ? "plan" : still ? "continue" : goalWait(g)?.kind === "question" ? "answer" : null;
  const [more, setMore] = useState(false);
  const chip = chipOf(g), whole = g.goal.trim(), title = firstSentence(whole, 180), rest = whole.startsWith(title) ? whole.slice(title.length).trim() : whole, o = g.opened_by, mark = stateOf(g), n = countOf(g), pr = safeHttpsHref(g.pull_request?.url);
  const finish = finishedGoalOutcome(g, outcomeNow);
  useFrame({ title, repo: g.repo });
  const showRequest = outcomeCurrent && validHubRequest(g.hub_request) && !g.request_unavailable && !g.plan_waits;
  const assignmentWork = g.assignment_work, assignedReceiver = g.hub_request?.assignment?.receiver_sha256;
  const receiverMatched = assignmentWork?.receiver_sha256 === assignedReceiver &&
    (assignedReceiver === undefined ? assignmentWork?.receiver === undefined :
      writerDigest(assignedReceiver) && !assignmentWork?.workspace_sha256 &&
      (assignmentWork?.scope_kind === undefined || (assignedScope?.scope_kind === "paired_receiver" &&
        assignedScope.receiver_sha256 === assignedReceiver)) &&
      (assignmentWork?.receiver === undefined || (assignmentWork.receiver.receiver_sha256 === assignedReceiver &&
        receiverWorkspace(assignmentWork.receiver, assignmentWork.repo))));
  const showAssignment = outcomeCurrent && receiverMatched && assignmentWork;
  const rehearsalUnavailable = assignmentOwner && actionsCurrent && !going && !still && showAssignment && g.state === "finished" &&
    !rehearsal && assignmentWork?.state === "done" && isGoalItem(assignmentWork.item_id);
  const history = assignmentOwner && showAssignment
    ? pastDecision(g.assignment_work, g.program_id, g.goal_sha256) : null;
  const pastOnly = !!g.assignment_work?.approval_history && (g.request_unavailable || !g.hub_request?.assignment);
  const activeControls = actionsCurrent && !pastOnly;
  const refreshing = !outcomeCurrent && delegatedGoal(g);
  const needsReview = refreshing || !!workerHold(g) || !!g.workspace_checks?.held || !!(finish && finish.state !== "met");
  const headerMark = needsReview ? null : mark;
  const sections: EvidenceSection[] = [];
  if (showRequest) sections.push("goal-hub-request");
  if (showAssignment) sections.push("goal-assignment");
  sections.push(g.ledger ? "goal-ledger" : "goal-promises", "goal-parts");
  if (g.workspace_checks) sections.push("goal-workspace");
  if ((rehearsal && outcomeCurrent) || rehearsalUnavailable) sections.push("goal-rehearsal");
  sections.push("goal-outcome");
  const next = <p ref={now} tabIndex={-1}>{refreshing ? "Refresh the goal to confirm the assignment and approval." : effect?.t && effect.ending === ending && (ending || still) ? effect.t : nextOf(g)}</p>;
  return (
    <div className="lk-split" data-testid="goal-page">
      <PageHead title={title} state={headerMark ?? undefined} seal={<Mark size="page" state={headerMark ?? (needsReview ? "waiting" : g.state === "finished" ? "ready" : "queued")} proven={n.proven} total={n.total} label={n.changed || needsReview ? "not_proven" : undefined} say={`${refreshing ? "Assignment unconfirmed" : chip.word}, ${n.proven} of ${n.total} lines proven`} />}
        facts={<>{headerMark ? null : <StateWord word={refreshing ? "Assignment unconfirmed" : chip.word} weight={refreshing ? "look" : chip.weight} data-testid="goal-state" />}{codeOnly ? <Tag>Preview</Tag> : null}<span className="lk-f3">{g.repo}</span></>}
        actions={<><Button kind="plain" icon="back" href={back.href}>{back.label}</Button><Button onClick={acts.onActed}>Refresh</Button></>} />
      <div className="lk-grow" aria-busy={actionsCurrent && !outcomeCurrent || undefined}
        onSubmitCapture={e => { if (actionHold) { e.preventDefault(); e.stopPropagation(); } }}
        onKeyDownCapture={e => {
          if (actionHold && e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.stopPropagation(); }
        }}>
        {notes}
        {g.state === "finished" ? <RepoDoor repo={g.repo} openOnly={delegatedGoal(g) || needsReview || !outcomeCurrent} /> : null}
        {!rest ? null : rest.length > 700 ? <details><summary className="lk-tap">The whole goal</summary><p className="lk-text">{whole}</p></details> : <Sect title="The goal" id="goal-text"><p className="lk-text">{rest}</p></Sect>}
        <Sect title="Result" id="goal-result"><p role="status">{refreshing ? "The current worker result is unconfirmed." : sentenceOf(g)}</p></Sect>
        <Sect title="What to do now" id="goal-next">{next}</Sect>
        <GoalAgreement agreement={g.start_agreement} status={g.start_agreement_state} now={outcomeNow ?? Date.now()} />
        {g.ledger || sections.length > 3 ? <GoalEvidence sections={sections} /> : null}
        <CustomerOutcome goal={g} current={outcomeCurrent} now={outcomeNow} refresh={acts.onActed} assignmentOwner={assignmentOwner} canReviewLocal={!!rehearsal && outcomeCurrent} />
        {g.outcome_finish?.last ? <p className="lk-f2 lk-long" data-testid="goal-last-reading">{outcomeReading(g.outcome_finish)}</p> : null}
        <ActionHold.Provider value={actionHold}>
        <GoalChallenges key={`${g.repo} ${g.program_id}`} id={g.program_id} repo={g.repo} noOutcome={g.outcome_required === false && !!g.ledger && !g.ledger.outcome} stamp={JSON.stringify([g.ledger?.outcome?.measurement?.sha256, g.ledger?.outcome?.measurement?.incident?.miss_sha256, g.ledger?.outcome?.replacement?.first_window?.sha256])} />
        </ActionHold.Provider>
        {g.outcome_breach?.unread ? <p className="lk-long" data-testid="goal-open-miss">Whether a signed miss is still open in {g.outcome_breach.environment} could not be read.</p> : null}
        {g.outcome_breach && !g.outcome_breach.unread ? <p className="lk-long" data-testid="goal-open-miss">The {g.outcome_breach.environment} target was missed on {timeOfOutcome(g.outcome_breach.opened_at)}. This stays open until a later window passes.
          {typeof g.outcome_breach.miss === "string" ? <> Original miss <code>{g.outcome_breach.miss}</code></> : null}</p> : null}
        {assignmentOwner && g.ledger?.outcome?.observer?.environment === "production" ? <ProductionLearning key={`${g.repo} ${g.program_id}`} program={g.program_id} repo={g.repo} />
          : g.saved_examples === null ? <p className="lk-f2">Saved examples could not be read.</p> : g.saved_examples?.length ? <Sect title="Saved examples" id="goal-examples"><SavedExamples rows={g.saved_examples} /></Sect> : null}
        {showRequest && g.hub_request ? <Sect title="Hub request" id="goal-hub-request">
          <FactList items={[
            ["Approval authority", "Machine owner"],
            ["Original Hub request", <span className="lk-line lk-long"><code>{g.hub_request.request_ref}</code><CopyButton small text={g.hub_request.request_ref} what="original Hub request reference" /></span>],
            ...(g.hub_request.assignment && !g.assignment_work ? [
              ["Assigned operator", <code className="lk-long">{g.hub_request.assignment.owner}</code>],
              ["Assignment request", <span className="lk-line lk-long"><code>{g.hub_request.assignment.request_ref}</code><CopyButton small text={g.hub_request.assignment.request_ref} what="assignment request reference" /></span>],
            ] as [string, ReactNode][] : []),
          ]} />
        </Sect> : null}
        {history ? <section className="lk-sect" aria-label="Past plan approval">
          <h2 className="lk-name">Original plan approval</h2>
          <p>The Hub confirmed the saved owner decision. The original worker lease ended. This record cannot start or resume work.</p>
          <details><summary className="lk-tap">View approval references</summary>
            <FactList items={[
              ["Plan revision", <code className="lk-long">{history.revision}</code>],
              ["Outcome agreement", <code className="lk-long">{history.outcome_id}</code>],
            ]} />
          </details>
        </section> : null}
        {showAssignment && g.assignment_work ? <AssignmentWork key={JSON.stringify([g.repo, g.assignment_work.repo,
          g.assignment_work.item_id, g.assignment_work.assignment_sha256, g.assignment_work.change_id,
          g.assignment_work.state, g.assignment_work.progress?.result_sha256, g.assignment_work.receiver_sha256, assignmentOwner])}
          work={g.assignment_work} checkout={g.repo} owner={assignmentOwner} onOpen={onAssignmentOpen} /> : null}
        {assignmentOwner && outcomeCurrent && assignmentWork && !receiverMatched ?
          <Note tone="warn">The read-only receiver could not be matched to the original assignment. Refresh the owner inbox to review the current scope.</Note> : null}
        {rehearsal ? <LocalRehearsal key={JSON.stringify(rehearsal)} scope={rehearsal} current={outcomeCurrent} /> : null}
        {rehearsalUnavailable && assignmentWork ? <Sect title="Local delivery rehearsal" id="goal-rehearsal">
          <p role="status">The current local rehearsal approval could not be confirmed. Review the original assignment and signed worker result before opening local targets.</p>
          <Button href={withQuery(href.goalAssignments(), { item: assignmentWork.item_id })}>Review original assignment evidence</Button>
        </Sect> : null}
        <ActionHold.Provider value={actionHold}>
        {g.plan_waits && showsPlan(g) ? <WorkspaceReview goal={g} /> : null}
        {showsPlan(g) && activeControls ? <PlanStep id={g.program_id} repo={g.repo} request={g.hub_request} held={heldPlan || (!!g.hub_request && still)} stamp={`${g.wave} ${g.parts.length} ${g.state} ${g.wanted ?? ""}`} waits={g.plan_waits === true} onMoved={acts.onActed} onSent={() => acts.onPlanSent?.(g)} /> : null}
        {g.ledger ? <Needed g={g} ledger={g.ledger} /> : null}
        {activeControls ? <Waiting g={g} lead={lead} onActed={acts.onActed} onAnswered={acts.onAnswered} /> : null}
        {!pastOnly && still && (!g.assignment_work || (g.plan_waits && !g.request_unavailable)) ? <Continue key={JSON.stringify([g.hub_request?.request_ref, g.hub_request?.assignment?.assignment_sha256])} g={g} current={outcomeCurrent} going={going} lead={lead} {...acts} /> : null}
        </ActionHold.Provider>
        {g.ledger ? <LedgerLines g={g} ledger={g.ledger} /> : <Promises g={g} />}
        {g.workspace_checks ? <WorkspaceRecord checks={g.workspace_checks} /> : null}
        <Parts g={g} />
        <Repositories g={g} prs={prs} />
        <ActionHold.Provider value={actionHold}>
        {activeControls ? <Grants g={g} /> : null}
        {g.pull_request && !severalRepos(g) ? <GitHubCard merge={null} prUrl={g.pull_request.url} prDraft={g.pull_request.draft} prState={prs?.states[g.pull_request.url] ?? null} checking={prs?.checking ?? false} /> : null}
        {!activeControls || still || ending || g.state === "finished" || (g.state === "unknown" && !g.opened_by.this_host) ? null : <StepIn g={g} {...acts} onStop={(t) => { const then: Goal = { ...g, wanted: "stopped" }; did.current = "stop"; setEffect({ t, ending: stopping(then) }); acts.onStopped?.(g); }} />}
        </ActionHold.Provider>
        <section className="lk-sect" aria-label="Details" data-testid="goal-details">
          <Fold label="Details" open={more} onToggle={() => setMore(!more)} />
          {more ? <GoalRecord g={g} codeOnly={codeOnly} /> : null}
        </section>
      </div>
      <aside className="lk-rail" aria-label="About the goal" data-testid="goal-rail">
        <FactList rail items={[
          ["Repository", g.repo], ["Pull request", g.pull_request && pr && !severalRepos(g) ? <a href={pr} target="_blank" rel="noreferrer">View pull request</a> : ""],
          ["Cost", costOf(g)], ["Time", g.elapsed_s === null ? "" : duration(g.elapsed_s)], ["Rounds", g.wave ? String(g.wave) : ""],
          ["Started by", `${o.this_host ? "this computer" : o.host}`],
          ["Runs", g.change_id && g.parts.some((p) => p.run) ? <a href={href.work(g.change_id)}>All of its runs</a> : ""],
        ]} />
      </aside>
    </div>
  );
}

// ---- what the goal was given leave to do (GET /v1/grants?goal=) ----
const ACTION_WORDS: Record<string, string> = { "pr.open": "open a pull request", "deploy.preview": "deploy a preview", "package.add": "add a package" };
const actionWord = (a: string): string => ACTION_WORDS[a] ?? (a.startsWith("merge:") ? `merge into ${a.slice(6)}` : a);
/** One grant in a sentence: what it allows, what is left and when it ends. Pure. */
export function grantLine(gr: Grant, now = Date.now()): { say: string; live: boolean } {
  const left = Math.max(0, gr.limit - gr.used), ended = Date.parse(gr.until) <= now;
  const what = gr.actions.map(actionWord).join(", ") || "nothing";
  const money = gr.limit_usd === null ? "" : `, $${Math.max(0, gr.limit_usd - gr.used_usd).toFixed(2)} of $${gr.limit_usd.toFixed(2)} left`;
  if (gr.taken_back_at) return { say: `Allowed to ${what}. Taken back${gr.taken_back_by ? ` by ${gr.taken_back_by}` : ""}.`, live: false };
  if (ended) return { say: `Allowed to ${what}. It ended on ${gr.until.slice(0, 10)}.`, live: false };
  return { say: `Allowed to ${what} in ${gr.repos.join(", ") || "no repository"}: ${left} of ${gr.limit} left${money}. Ends ${gr.until.slice(0, 10)}.`, live: true };
}
const ACTIONS = ["pr.open", "deploy.preview"];
const FAR = [["this_act", "Only this once"], ["this_repository", "For this repository"], ["this_goal", "For this goal"]] as const;
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** start: the question being answered; the form then asks only how far the yes goes and until when. */
function GiveForm({ goal, repo, start, onGiven, onClose }: { goal: string; repo: string; start?: GrantAsk; onGiven: () => void; onClose?: () => void }) {
  const [open, setOpen] = useState(!!start), [actions, setActions] = useState<string[]>([start?.action ?? "pr.open"]), [repos, setRepos] = useState(start?.repo ?? repo), [far, setFar] = useState<(typeof FAR)[number][0]>(start ? "this_act" : "this_goal"), [target, setTarget] = useState(start?.target ?? ""), [until, setUntil] = useState(start ? inDays(7) : ""), [limit, setLimit] = useState("5"), [usd, setUsd] = useState("");
  const { busy, said, act } = useAct(onGiven);
  const box = useRef<HTMLDivElement>(null), was = useRef(false);
  useEffect(() => { // the button and the form replace each other: focus goes with the one that stays
    if (open !== was.current) box.current?.querySelector<HTMLElement>(open ? "input" : "button")?.focus();
    was.current = open;
  }, [open]);
  if (!open) return <div ref={box}><Button onClick={() => setOpen(true)}>Give leave</Button></div>;
  const once = far === "this_act", close = (): void => { setOpen(false); onClose?.(); };
  const give = (): void => void act(async () => {
    const day = until.length === 10 ? `${until}T23:59:59Z` : until;
    await giveGrant({ goal, actions, repos: repos.split(",").map((x) => x.trim()).filter(Boolean), targets: once && target.trim() !== "" ? [target.trim()] : [], widen: far, until: day, limit: once ? 1 : Number(limit), limit_usd: usd.trim() === "" ? null : Number(usd) });
    close();
    return "Given.";
  });
  return (
    <div className="lk-sect lk-read" ref={box}>
      {start ? null : <fieldset className="lk-sect"><legend className="lk-label">What it may do</legend>
        {ACTIONS.map((a) => <Checkbox key={a} label={actionWord(a)} checked={actions.includes(a)} onChange={(on) => setActions(on ? [...actions, a] : actions.filter((x) => x !== a))} />)}
      </fieldset>}
      <fieldset className="lk-sect"><legend className="lk-label">How far</legend>
        {FAR.map(([v, name]) => <Radio key={v} name="grant-far" label={name} checked={far === v} onChange={() => setFar(v)} />)}
      </fieldset>
      {once && !start ? <TextField label="Target (the one place or package this is for)" value={target} onChange={(e) => setTarget(e.target.value)} /> : null}
      {start ? null : <TextField label="Repositories (comma separated)" value={repos} onChange={(e) => setRepos(e.target.value)} />}
      <TextField label="Until (date)" type="date" width="s" value={until} onChange={(e) => setUntil(e.target.value)} />
      {once ? null : <TextField label="How many times" type="number" min={1} width="s" value={limit} onChange={(e) => setLimit(e.target.value)} />}
      {start ? null : <TextField label="Most to spend in dollars (optional)" type="number" min={0} width="s" value={usd} onChange={(e) => setUsd(e.target.value)} />}
      <div className="lk-line"><Button kind="quiet" busy={busy} disabled={actions.length === 0 || until === "" || !(once || Number(limit) >= 1)} onClick={give}>{start ? "Allow" : "Give"}</Button><Button kind="plain" disabled={busy} onClick={close}>Cancel</Button></div>
      {said ? <Told t={said.t} bad={said.bad} /> : null}
    </div>
  );
}
/** Pure in its props: grants null is loading. */
export function GrantsView({ grants, asked = [], error, goal, repo, onChanged }: { grants: Grant[] | null; asked?: GrantAsk[]; error: string | null; goal: string; repo: string; onChanged: () => void }) {
  const { busy, said, act } = useAct(onChanged), [answer, setAnswer] = useState<GrantAsk | null>(null);
  const back = (id: string): void => void act(async () => { await takeBackGrant(id); return "Taken back."; });
  // the form opened by Answer goes away with its buttons when it closes: focus returns to the question's button
  const questions = useRef<HTMLUListElement>(null), closed = useRef(false);
  useEffect(() => { if (!answer && closed.current) { closed.current = false; questions.current?.querySelector("button")?.focus(); } }, [answer]);
  return (
    <Sect title="What it may do without asking" id="goal-grants">
      {asked.length === 0 ? null : (
        <ul className="lk-left" aria-label="Loki asks" ref={questions}>{(answer ? [answer] : asked).map((q) => <li key={`${q.action} ${q.repo} ${q.target}`}><span>{q.ask}</span>{answer ? <span /> : <Button small className="lk-tap" aria-label={`Answer: ${q.ask}`} onClick={() => setAnswer(q)}>Answer</Button>}</li>)}</ul>
      )}
      {!grants ? (error ? <ErrorNote title="Its leave could not be read" what={error} /> : <Loading what="Reading its leave" rows={2} />) : grants.length === 0 ? asked.length ? null : <p className="lk-f2">No limits were set here, so it opens pull requests as your policy says. Once you give leave, it opens them alone only inside what you gave; any other is a draft.</p> : (
        <ul className="lk-left" aria-label="Leave given">{grants.map((gr) => { const l = grantLine(gr); return <li key={gr.id}><span>{l.say}</span>{l.live ? <Button small className="lk-tap" disabled={busy} aria-label={`Take back: ${l.say}`} onClick={() => back(gr.id)}>Take back</Button> : <span />}</li>; })}</ul>
      )}
      {said ? <Told t={said.t} bad={said.bad} /> : null}
      {asked.length && !answer ? null : <GiveForm key={answer ? `${answer.action} ${answer.repo} ${answer.target}` : "new"} goal={goal} repo={repo} {...(answer ? { start: answer } : {})} onGiven={onChanged} onClose={() => { closed.current = !!answer; setAnswer(null); }} />}
    </Sect>
  );
}
function Grants({ g }: { g: Goal }) {
  const [grants, setGrants] = useState<Grant[] | null>(null), [asked, setAsked] = useState<GrantAsk[]>([]), [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    listGrantAsks(g.program_id).then((x) => { if (live) setAsked(x); }).catch(() => undefined); // the list's own read below says when the Hub cannot be read
    listGrants(g.program_id).then((x) => { if (live) { setGrants(x); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [g.program_id, again]);
  return <GrantsView grants={grants} asked={asked} error={error} goal={g.program_id} repo={g.repo} onChanged={() => setAgain((n) => n + 1)} />;
}

// ---- the page ----
/** Where "back" goes: the list the goal was opened from. */
export interface Back { href: string; label: string }
export interface GoalsViewProps extends Acts {
  list: Read<GoalsAnswer>; /** the goal in the address */ id: string; /** its folder, when two hold the same goal */ repo?: string | null; /** that goal, read on its own: its parts then carry their runs */ one?: Read<Goal> | null;
  verified?: boolean; returnToken?: string | null; assignmentOwner?: boolean; onAssignmentOpen?: OpenAssignment; now?: number; prs?: PrStates | null; codeOnly?: boolean; /** the goal on screen was set going again a moment ago */ going?: boolean; back: Back;
}
const away = (r: Read<unknown> | null | undefined): boolean => r?.status === 401 || r?.status === 403;

export function GoalsView({ list, id, repo = null, one = null, prs = null, verified = true, returnToken, assignmentOwner, onAssignmentOpen, now, codeOnly = unprovenYet(), going = false, back, ...acts }: GoalsViewProps) {
  const candidates = (list.data?.programs ?? []).filter(g => g.program_id === id && (!repo || g.repo === repo));
  const choices = [...new Set(candidates.map(g => g.repo))];
  const row = pick(list.data?.programs ?? [], id, repo);
  const detail = one?.data;
  const match = detail?.program_id === id && (!repo || detail.repo === repo) &&
    (!row || (keyOf(detail) === keyOf(row) && (!row.goal_sha256 || row.goal_sha256 === detail.goal_sha256)));
  const open = one?.status === 404 ? null : match ? detail : row;
  const ambiguous = candidates.length > 1;
  const actionsCurrent = verified && !!match && one?.status === 200 && !one.error && detail?.fresh !== false && !ambiguous;
  const outcomeCurrent = actionsCurrent && !one?.loading;
  const gone = <Button href={back.href}>{back.label}</Button>;
  if (away(list) || away(one)) return <div className="lk-pad" data-testid="goal-page"><Empty title="Goals are not shown here" action={gone} center>{NOT_HERE}</Empty></div>;
  if (ambiguous) return <div className="lk-pad" data-testid="goal-page">
    <Empty title={repo || choices.length < 2 ? "Goal checkout is ambiguous" : "Choose the goal checkout"} action={gone}>
      {repo || choices.length < 2 ? "Hub found more than one record for this checkout. Refresh before taking action." : "More than one checkout has this goal. Open the one you want to review."}
    </Empty>
    {repo || choices.length < 2 || list.data?.fresh === false || list.error ? <Button onClick={acts.onActed}>Refresh checkouts</Button>
      : <ul className="lk-left">{choices.map(choice => <li key={choice}><a className="lk-link lk-long"
        href={withWorkReturn(withQuery(href.goal(id), { repo: choice }), returnToken)}>{choice}</a></li>)}</ul>}
  </div>;
  if (detail && one?.status === 200 && !match) return <div className="lk-pad" data-testid="goal-page">
    <ErrorNote what="The returned goal does not match this checkout. Refresh before taking action."
      action={<><Button onClick={acts.onActed}>Refresh goal</Button>{gone}</>} />
  </div>;
  if (open) {
    const kept = !one?.data && list.data?.fresh === false ? Math.max(0, Math.round((Date.now() - Date.parse(list.data.read_at)) / 1000)) : null;
    const notes = <>
      {kept === null ? null : <p className="lk-f3 lk-sm" role="status">Read {kept} s ago, reading again</p>}
      {actionsCurrent && one?.loading ? <span className="lk-f2 lk-sm">Refreshing goal and permissions. Actions are paused.</span> : null}
      {one?.error ? <Note>Could not read this goal again. {one.error} <Button small onClick={acts.onActed}>Try again</Button></Note> : null}
    </>;
    const f = open.outcome_finish;
    const scoped = !outcomeCurrent && f && ["met", "missed", "rehearsal"].includes(f.state)
      ? { ...open, outcome_finish: { ...f, state: f.state === "missed" ? "stale_missed" as const : "stale" as const } } : open;
    const shown = (one?.error || detail?.fresh === false) && scoped.workspace_checks
      ? { ...scoped, workspace_checks: { checked: false as const, held: "The workspace checks could not be refreshed." } } : scoped;
    return <Detail key={`${keyOf(open)} ${open.goal_sha256 ?? ""}`} g={shown} prs={prs} going={going} back={back} notes={notes} codeOnly={codeOnly} outcomeCurrent={outcomeCurrent} actionsCurrent={actionsCurrent} assignmentOwner={assignmentOwner} onAssignmentOpen={onAssignmentOpen} now={now} {...acts} />;
  }
  return (
    <div className="lk-pad" data-testid="goal-page">
      {!one || (one.loading && !one.error) ? <Loading what="Reading the goal" rows={5} />
        : one.status === 404 ? <Empty title="This goal is not shown here" action={gone} center>This goal is not shown on this machine now. Its folder may be gone, or a newer goal took its place.</Empty>
        : <ErrorNote what={one.error ?? "The goal could not be read."} action={<><Button onClick={acts.onActed}>Try again</Button>{gone}</>} />}
    </div>
  );
}

// ---- loading: each read asks the folders through the command line, so the list is read once a minute at most and an open goal every 20 s; what was read
// is kept while the Hub is open, so coming back to the page is instant ----
const LIST = "/v1/programs", LIST_MS = 60_000, ONE_MS = 20_000, AGAIN_MS = 2_500, NEVER: Read<never> = { data: null, error: null, status: 0, loading: false, at: 0 };
const pathOf = (id: string, repo: string | null): string => `${LIST}/${encodeURIComponent(id)}${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`;
let reads: Readonly<Record<string, Read<unknown>>> = {}, answered: Readonly<Record<string, string>> = {}, due: Due | null = null;
const latestRead = new Map<string, object>();
let goalViewer: string | null = null;
let version = 0;
const subs = new Set<() => void>(), told = (): void => { version++; for (const f of subs) f(); };
const onChange = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
/** Reads path unless it was read in the last `every` ms. force: something changed, so a read already on its way may be too old and one more follows it
 *  (get's fresh). The promise rejects when the Hub gave no answer, so a poll waits longer; a goal that is not there (404) is an answer. */
function read(path: string, every: number, force = false): Promise<void> {
  const had = reads[path] ?? NEVER, at = Date.now(), put = (r: Partial<Read<unknown>>): void => { reads = { ...reads, [path]: { ...(reads[path] ?? NEVER), ...r } }; told(); };
  if (!force && (had.loading || at - had.at < every)) return Promise.resolve();
  const request = {};
  latestRead.set(path, request);
  put({ loading: true });
  const end = (r: Partial<Read<unknown>>): void => {
    if (latestRead.get(path) !== request) return;
    latestRead.delete(path);
    put({ ...r, loading: false, at });
  };
  const done = hubGet<unknown>(path, { fresh: force }).then((data) => end({ data, error: null, status: 200 }), (e: unknown) => {
    end(e instanceof HttpError ? { error: e.message, status: e.status, ...(e.status === 401 || e.status === 403 || e.status === 404 || e.code === "goal_stopped" ? { data: null } : {}) } : { error: "The Hub did not answer. Check that it is running, then try again.", status: 0 });
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  });
  done.catch(() => undefined); // the page shows the error; only a poll acts on the rejection
  return done;
}
/** A stop the route accepted, put into what was read before it, so the page does not say the goal is working until the next read is in. */
function patchStopped(g: Goal): void {
  const f = (x: Goal): Goal => (keyOf(x) === keyOf(g) ? { ...x, wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" } : x);
  reads = Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, !v.data ? v : { ...v, data: k === LIST ? { ...(v.data as GoalsAnswer), programs: (v.data as GoalsAnswer).programs.map(f) } : f(v.data as Goal) }])); told();
}
/** A go or a changed line the route accepted: the plan no longer waits, whatever was read before it says, so the page does not show the old plan until the next read is in. */
function patchPlanSent(g: Goal): void {
  if (g.hub_request || g.request_unavailable) return;
  const f = (x: Goal): Goal => (keyOf(x) === keyOf(g) ? { ...x, plan_waits: false } : x);
  reads = Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, !v.data ? v : { ...v, data: k === LIST ? { ...(v.data as GoalsAnswer), programs: (v.data as GoalsAnswer).programs.map(f) } : f(v.data as Goal) }])); told();
}
/** The questions answered on this page say so until the machine no longer lists them: a status takes a while, and a second, different answer would be stored too. */
const answerKey = (g: Goal, run: string): string => `${keyOf(g)} ${run}`;
const withAnswers = (g: Goal): Goal => (g.questions.some((q) => answerKey(g, q.run_id) in answered) ? { ...g, questions: g.questions.map((q) => { const a = answered[answerKey(g, q.run_id)]; return a === undefined ? q : { ...q, answered: a }; }) } : g);
/** A goal set going from New work (repo null: the dialog names repositories its own way) or continued here, which the machine may take some seconds to show:
 *  the page reads every DUE_EVERY until it does, and for DUE_FOR at most. */
interface Due { goal: string; repo: string | null; at: number }
const DUE_EVERY = 3_000, DUE_FOR = 120_000;
export function goalSetGoing(goal: string, repo: string | null = null): void { due = { goal: goal.trim(), repo, at: Date.now() }; told(); read(LIST, 0, true); }
/** That start was refused, or ended before a goal was opened. */
export function goalNotStarted(goal: string, repo: string | null = null): void { if (due?.goal === goal.trim() && due.repo === repo) { due = null; told(); } }
const isDue = (d: Due | null, g: Pick<Goal, "goal" | "repo">): boolean => !!d && d.goal === g.goal.trim() && (d.repo === null || d.repo === g.repo);
const arrived = (d: Due, l: Read<GoalsAnswer>): boolean => l.at >= d.at && (l.data?.programs ?? []).some((g) => isDue(d, g) && !isStopped(g) && g.state !== "finished");

const offerStage: Record<GoalAssignmentOffer["action"], string> = {
  accept: "Awaiting owner acceptance", review: "Review the original plan", resume: "Approved plan ready to resume",
  running: "Worker activity recorded", reconcile: "Original request needs review",
};
type OfferAttempt = "accepted" | "unconfirmed" | "recoverable";
const offerKey = (o: GoalAssignmentOffer): string => JSON.stringify([o.assignment_sha256, o.action, o.approved_revision, o.workspace,
  ...(o.receiver ? [o.receiver] : [])]);
const offerGoal = (o: GoalAssignmentOffer): string => withQuery(href.goal(o.program_id), { repo: o.repo, assignment: o.assignment_sha256 });
function ReceiverScope({ receiver, checkHome, children }: { receiver: GoalReceiverOffer; checkHome?: string; children?: ReactNode }) {
  const identity = JSON.stringify([receiver, checkHome]);
  const [checked, setChecked] = useState<{ identity: string; valid: boolean }>();
  useEffect(() => {
    if (!checkHome) return;
    let live = true;
    void matchReceiverWorkspace(receiver, checkHome).then(() => { if (live) setChecked({ identity, valid: true }); },
      () => { if (live) setChecked({ identity, valid: false }); });
    return () => { live = false; };
  }, [checkHome, identity, receiver]);
  if (checkHome && (checked?.identity !== identity || !checked.valid)) return <p role="status">{checked?.identity === identity
    ? "The receiver references could not be confirmed. Refresh the original assignment."
    : "Confirming the retained receiver references."}</p>;
  return <section className="lk-sect" aria-label="Paired repositories">
    <h3>Paired repositories</h3>
    <ReceiverRepositories members={receiver.members} />
    <p>The integration check reads the receiver at its pinned commit. This assignment grants writes only to the first repository.</p>
    <details><summary className="lk-tap">Receiver reference</summary><code className="lk-long">{receiver.receiver_sha256}</code></details>
    {children}
  </section>;
}
function recoveryRows(data?: GoalAssignmentInbox) {
  return Array.isArray(data?.recovery) ? data.recovery : [];
}
function recoveryBlocks(rows: readonly GoalAssignmentRecovery[], o: GoalAssignmentOffer) {
  return rows.some(r => r?.item_id === o.item_id || r?.assignment_sha256 === o.assignment_sha256 ||
    (r?.output_hold !== undefined && r.request_ref === o.request_ref));
}
function outputHeld(data: GoalAssignmentInbox | undefined, row: OwnerReview) {
  return recoveryRows(data).some(r => r?.output_hold !== undefined &&
    (r.item_id === row.item_id || r.assignment_sha256 === row.assignment_sha256 || r.request_ref === row.request_ref));
}
function validOutputHold(row: GoalAssignmentRecovery) {
  const h = row.output_hold;
  return !!h && Object.keys(h).length === 7 && row.phase === "reconcile" && !!row.program_id && writerDigest(row.assignment_sha256) &&
    row.settlement === undefined && row.planning_close === undefined &&
    h.reason === "missing_authorized_output" && h.disposition === "reconcile_without_replay" &&
    typeof h.worker === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(h.worker) && h.lease_epoch === 1 &&
    writerDigest(h.plan_revision) && assignmentWatch(h.resume_watch) && receiverWorkspace(h.receiver, row.repo);
}
function validRecovery(r: GoalAssignmentRecovery, now: number) {
  if (!r || typeof r.item_id !== "string" || !/^q-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.item_id) ||
      (r.request_ref !== undefined && (typeof r.request_ref !== "string" ||
        !/^req-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.request_ref))) ||
      typeof r.repo !== "string" || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(r.repo) ||
      (r.operator !== undefined && (typeof r.operator !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(r.operator))) ||
      (r.phase !== "unknown" && !Object.hasOwn(progressStatus, r.phase)) || typeof r.updated_at !== "string") return false;
  const recorded = Date.parse(r.updated_at);
  return Number.isFinite(recorded) && recorded <= now && new Date(recorded).toISOString() === r.updated_at &&
    (r.output_hold === undefined || validOutputHold(r)) &&
    ((r.program_id === undefined && r.assignment_sha256 === undefined) ||
      (typeof r.program_id === "string" && /^[a-f0-9]{16}$/.test(r.program_id) && assignmentDigest(r.assignment_sha256)));
}
type OwnerReview = GoalAssignmentRecovery & { request_ref: string; program_id: string; assignment_sha256: string };
type SettlementReview = OwnerReview & (
  { settlement: GoalAssignmentSettlement; planning_close?: never } |
  { planning_close: NonNullable<GoalAssignmentRecovery["planning_close"]>; settlement?: never }
);
function settlementReview(data: GoalAssignmentInbox | undefined, row: GoalAssignmentRecovery): row is SettlementReview {
  if (row.output_hold !== undefined) return false;
  if ((row.settlement === undefined) === (row.planning_close === undefined)) return false;
  const s = row.settlement ?? row.planning_close;
  if (!s || !writerDigest(s.plan_revision) || !writerDigest(s.review_sha256) || s.lease_epoch !== 1 ||
      typeof s.worker !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(s.worker)) return false;
  if (row.planning_close) {
    if (!assignmentWatch(row.planning_close.start_watch)) return false;
  } else {
    const output = row.settlement;
    if (!output || !writerDigest(output.composite_sha256) || !writerDigest(output.result_sha256) ||
        (output.receiver !== undefined && (output.workspace !== undefined || !receiverWorkspace(output.receiver, row.repo))) ||
        (output.workspace === undefined ? output.heads_sha256 !== undefined :
          !writerWorkspace(output.workspace, row.repo) || !writerDigest(output.heads_sha256)) ||
        typeof output.integrated_head !== "string" || !/^(?!0+$)[a-f0-9]{40}([a-f0-9]{24})?$/.test(output.integrated_head)) return false;
  }
  return data?.enabled === true && !data.recovery_unavailable && Array.isArray(data.offers) &&
    validRecovery(row, Date.now()) && !!row.operator && !!row.request_ref && !!row.program_id && writerDigest(row.assignment_sha256) &&
    row.phase === "reconcile" &&
    !data.offers.some(o => o?.item_id === row.item_id || o?.assignment_sha256 === row.assignment_sha256 || o?.request_ref === row.request_ref) &&
    recoveryRows(data).filter(r => r?.item_id === row.item_id || r?.request_ref === row.request_ref ||
      r?.assignment_sha256 === row.assignment_sha256).length === 1;
}
const settlementKey = (row: SettlementReview): string => row.planning_close ? JSON.stringify([
  "close-planning", row.repo, row.item_id, row.request_ref, row.assignment_sha256, row.operator, row.program_id,
  row.planning_close.review_sha256, row.planning_close.plan_revision, row.planning_close.worker,
  row.planning_close.lease_epoch, row.planning_close.start_watch,
]) : JSON.stringify([
  row.repo, row.item_id, row.request_ref, row.assignment_sha256, row.operator, row.program_id,
  row.settlement.review_sha256, row.settlement.integrated_head, row.settlement.composite_sha256,
  row.settlement.plan_revision, row.settlement.worker, row.settlement.lease_epoch,
  row.settlement.result_sha256, row.settlement.workspace, row.settlement.heads_sha256, row.settlement.receiver,
]);
type ReviewAction = (...args: Parameters<typeof settleGoalAssignment>) => Promise<GoalSettlementReceipt | GoalPlanningClosure>;
export async function reconcileGoalSettlement(row: SettlementReview, readOnly: boolean, current: () => boolean,
  beforeWrite: () => void, transport: { readInbox: typeof getGoalAssignments; settle: ReviewAction; reopen: ReviewAction } = row.planning_close
    ? { readInbox: getGoalAssignments, settle: closeGoalPlanning, reopen: readGoalPlanningClosure }
    : { readInbox: getGoalAssignments, settle: settleGoalAssignment, reopen: readGoalSettlement },
): Promise<"confirmed" | "unconfirmed" | "changed" | "unavailable" | "cancelled"> {
  const body = { item_id: row.item_id, review_sha256: (row.planning_close ?? row.settlement).review_sha256 };
  const matches = (ack: GoalSettlementReceipt | GoalPlanningClosure) => ack?.item_id === body.item_id &&
    ack.review_sha256 === body.review_sha256 && ack.assignment_sha256 === row.assignment_sha256 &&
    (row.planning_close ? "closed" in ack && ack.closed === true && !("settled" in ack) && !("result_sha256" in ack)
      : "settled" in ack && ack.settled === true && !("closed" in ack) &&
        writerDigest(ack.result_sha256) && ack.result_sha256 === row.settlement.result_sha256);
  if (!readOnly) {
    let inbox: GoalAssignmentInbox;
    try { inbox = await transport.readInbox(row.item_id); } catch { return "unavailable"; }
    if (!current()) return "cancelled";
    if (!matchesGoalLookup(inbox, row.item_id)) return "changed";
    const candidate = recoveryRows(inbox).find(r => r?.item_id === row.item_id);
    if (!candidate || !settlementReview(inbox, candidate) || settlementKey(candidate) !== settlementKey(row)) return "changed";
    if (candidate.settlement?.workspace) {
      try { await matchWriterWorkspace(candidate.settlement.workspace, candidate.repo); } catch { return "changed"; }
      if (!current()) return "cancelled";
    }
    if (candidate.settlement?.receiver) {
      try { await matchReceiverWorkspace(candidate.settlement.receiver, candidate.repo); } catch { return "changed"; }
      if (!current()) return "cancelled";
    }
    beforeWrite();
    try {
      const ack = await transport.settle(row.assignment_sha256, body);
      if (matches(ack)) return current() ? "confirmed" : "cancelled";
    } catch { /* Reopen the exact receipt below. */ }
  }
  if (!current()) return "cancelled";
  try {
    const ack = await transport.reopen(row.assignment_sha256, body);
    return !current() ? "cancelled" : matches(ack) ? "confirmed" : "unconfirmed";
  } catch { return current() ? "unconfirmed" : "cancelled"; }
}
function RecoveryCard({ row, onReview, onClosed }: { row: GoalAssignmentRecovery; onReview?: () => void; onClosed?: (say: string) => void }) {
  const committed = row.phase === "committed" || row.phase === "settled", cancelled = row.phase === "cancelled";
  const hold = row.output_hold, assignment = row.assignment_sha256;
  const headline = hold ? "Trusted worker output is missing" : row.phase === "settled" ? "Owner recorded existing output" : committed ? "Worker result committed"
    : cancelled ? "Cancellation recorded" : onReview && row.planning_close ? "Worker stopped after planning" : onReview ? "Retained output evidence available" : "Assignment needs review";
  const last = row.phase === "unknown" ? "No worker progress confirmed" : progressStatus[row.phase][0];
  const headingId = "goal-assignment-recovery-" + row.item_id;
  return <section className="lk-sect" aria-labelledby={headingId} data-testid="goal-assignment-recovery">
    <h2 id={headingId}>{headline}</h2>
    <p>{hold ? "The approved work may have changed the primary checkout. Keep the original assignment on hold. Inspect the retained references on the Hub computer and refresh assignments when authorized evidence is available. Do not continue, retry or settle this request."
      : committed ? "Review the retained worker result and any separate delivery or outcome evidence."
      : cancelled ? "Review the original cancellation before you decide what to do next."
      : onReview && row.planning_close ? "The lease expired before build approval. The owner can review and release the reservation."
      : onReview ? "Review the retained references. The Hub checks signed local evidence when you submit."
      : row.phase === "unknown" ? "The Hub could not confirm worker activity or its effects. Check the original queue item before taking further action."
      : "The inbox offers no current worker action for this assignment. Check the original queue item for retained evidence before taking further action."}</p>
    <FactList items={[
      ["Repository", <code className="lk-long">{row.repo}</code>], ["Operator", row.operator ?? "Unconfirmed"],
      ["Last recorded phase", last],
      ["Recorded at", <time dateTime={row.updated_at}>{new Date(row.updated_at).toLocaleString()}</time>],
      ["Request", row.request_ref ? <span className="lk-line lk-long"><code>{row.request_ref}</code><CopyButton small text={row.request_ref} what="request reference" /></span> : "Unconfirmed"],
      ["Queue item", <span className="lk-line lk-long"><code>{row.item_id}</code><CopyButton small text={row.item_id} what="queue item" /></span>],
    ]} />
    {row.program_id && row.assignment_sha256 ? <details><summary className="lk-tap">Retained program references</summary><FactList items={[
      ["Program", <code className="lk-long">{row.program_id}</code>],
      ["Assignment digest", <code className="lk-long">{row.assignment_sha256}</code>],
      ...(hold ? [
        ["Worker", hold.worker], ["Lease epoch", String(hold.lease_epoch)],
        ["Approved plan revision", <code className="lk-long">{hold.plan_revision}</code>],
        ["Original continuation", <code className="lk-long">{hold.resume_watch}</code>],
      ] as [string, ReactNode][] : []),
    ]} /></details> : null}
    {hold && assignment ? <ReceiverScope receiver={hold.receiver} checkHome={row.repo}>
      <OriginalQueueStatus key={JSON.stringify([row.item_id, assignment, hold])} identity={row} evidence={{
        item_id: row.item_id, assignment_sha256: assignment, plan_revision: hold.plan_revision,
        resume_watch: hold.resume_watch, receiver_sha256: hold.receiver.receiver_sha256,
      }} />
    </ReceiverScope>
      : !committed && !cancelled ? <OriginalQueueStatus key={JSON.stringify([row.item_id, row.repo, row.request_ref, row.operator, row.updated_at])} identity={row} /> : null}
    {onReview ? <Button kind="main" onClick={onReview}>{row.planning_close ? "Review expired plan" : "Review retained evidence"}</Button> : null}
    {row.close_without_replay && onClosed ? <CloseWithoutReplay item={row.item_id} review={row.close_without_replay} onClosed={onClosed} /> : null}
  </section>;
}
function validOffer(o: GoalAssignmentOffer): boolean {
  const agreement = o?.agreement;
  return !!agreement && Object.hasOwn(offerStage, o.action) && assignmentDigest(o.assignment_sha256) &&
    typeof o.repo === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(o.repo) &&
    (o.workspace === undefined || writerWorkspace(o.workspace, o.repo)) &&
    (o.receiver === undefined || (o.workspace === undefined && agreement.observer === undefined && receiverWorkspace(o.receiver, o.repo))) &&
    [o.operator, o.worker, o.item_id, o.provider].every(v => typeof v === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(v)) &&
    (o.model === null || (typeof o.model === "string" && /^[A-Za-z0-9._/:+-]{1,128}$/.test(o.model))) &&
    typeof o.goal === "string" && !!o.goal.trim() && o.goal.length <= 8000 &&
    typeof o.request_ref === "string" && /^req-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(o.request_ref) &&
    Number.isSafeInteger(o.lease_epoch) && o.lease_epoch > 0 && typeof o.expires_at === "string" &&
    Number.isFinite(Date.parse(o.expires_at)) && new Date(o.expires_at).toISOString() === o.expires_at &&
    /^[a-f0-9]{16}$/.test(o.program_id) && assignmentDigest(agreement.id) && assignmentDigest(agreement.goal_sha256) &&
    o.program_id === agreement.goal_sha256.slice(0, 16) && o.operator === agreement.owner && o.request_ref === agreement.request_ref &&
    typeof agreement.metric === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(agreement.metric) &&
    (agreement.direction === "increase" || agreement.direction === "decrease") &&
    Number.isFinite(agreement.baseline) && Number.isFinite(agreement.target) &&
    Number.isSafeInteger(agreement.window_seconds) && agreement.window_seconds > 0 &&
    (agreement.observer === undefined || (writerDigest(agreement.observer?.observer_sha256) &&
      Object.keys(agreement.observer).length === 5 &&
      (agreement.observer.environment === "preview" || agreement.observer.environment === "staging") &&
      typeof agreement.observer.target === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(agreement.observer.target) &&
      Number.isSafeInteger(agreement.observer.min_samples) && agreement.observer.min_samples > 0 &&
      Number.isSafeInteger(agreement.observer.max_age_s) && agreement.observer.max_age_s > 0 && agreement.observer.max_age_s <= 86400)) &&
    (o.action !== "resume" || assignmentDigest(o.approved_revision));
}

function RecentDecisions({ data, now }: { data: GoalAssignmentInbox; now: number }) {
  const raw = data.recent_decisions;
  const list = Array.isArray(raw) ? raw : [];
  const rows = list.slice(0, 8).filter((d): d is GoalRecentDecision => {
    if (!d || typeof d.item_id !== "string" || !/^q-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(d.item_id) ||
        !["planning_closure", "settlement"].includes(d.kind) || typeof d.finished_at !== "string" ||
        !Number.isFinite(Date.parse(d.finished_at)) || Date.parse(d.finished_at) > now ||
        new Date(d.finished_at).toISOString() !== d.finished_at ||
        list.filter(o => o?.item_id === d.item_id).length !== 1 ||
        !Array.isArray(data.offers) || data.offers.some(o => o?.item_id === d.item_id) ||
        recoveryRows(data).some(o => o?.item_id === d.item_id ||
          (o?.output_hold !== undefined && d.confirmed && o.assignment_sha256 === d.assignment_sha256))) return false;
    return d.confirmed === false || (d.confirmed === true && writerDigest(d.assignment_sha256) && writerDigest(d.review_sha256) &&
      typeof d.program_id === "string" && /^[a-f0-9]{16}$/.test(d.program_id) &&
      typeof d.repo === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(d.repo) &&
      (d.kind === "settlement" ? writerDigest(d.result_sha256) : d.result_sha256 === undefined));
  });
  const missing = data.recent_unavailable || (raw !== undefined && !Array.isArray(raw)) || rows.length !== list.length;
  if (!rows.length && !missing && !data.recent_more) return null;
  return <Sect title="Recent owner decisions" id="goal-recent-decisions">
    <p className="lk-f2">These receipts describe past decisions. Check the goal for delivery and customer outcomes.</p>
    {missing ? <Note>Some decisions could not be confirmed. Refresh assignments before taking further action.</Note> : null}
    {rows.length ? <ul className="lk-left">{rows.map(d => <li key={d.item_id}>
      <div className="lk-field lk-long">
        <h3>{d.confirmed ? d.kind === "planning_closure" ? "Expired plan closed" : "Existing output recorded" : "Decision unconfirmed"}</h3>
        <p>{d.confirmed ? <>{d.repo} · </> : null}<time dateTime={d.finished_at}>{new Date(d.finished_at).toLocaleString()}</time></p>
        {d.confirmed ? <>
          <details><summary className="lk-tap">Receipt references</summary><FactList items={[
            ["Queue item", <code className="lk-long">{d.item_id}</code>],
            ["Assignment", <code className="lk-long">{d.assignment_sha256}</code>],
            ["Review", <code className="lk-long">{d.review_sha256}</code>],
            ...(d.kind === "settlement" ? [["Output", <code className="lk-long">{d.result_sha256}</code>]] as [string, ReactNode][] : []),
          ]} /></details>
          {d.kind === "settlement" ? <a href={withQuery(href.goal(d.program_id), { repo: d.repo, assignment: d.assignment_sha256 })}>Open recorded work in {d.repo}</a>
            : <p>Reservation released. Further work needs a new request and approval.</p>}
        </> : <p>Ask the Hub owner to check <code>{d.item_id}</code> before requesting another action.</p>}
      </div>
    </li>)}</ul> : null}
    {data.recent_more ? <p>Older decisions may be outside this recent history.</p> : null}
  </Sect>;
}

function AssignmentFinder({ lookup, busy, onRefresh }: { lookup?: string; busy?: boolean; onRefresh?: () => void }) {
  const [value, setValue] = useState(lookup ?? "");
  const [invalid, setInvalid] = useState(false);
  return <form className="lk-line" role="search" aria-label="Find a goal assignment" onSubmit={event => {
    event.preventDefault();
    if (busy) return;
    const item = value.trim();
    if (!isGoalItem(item)) { setInvalid(true); return; }
    if (item === lookup) onRefresh?.();
    else location.hash = withQuery(href.goalAssignments(), { item });
  }}>
    <div className="lk-grow">
      <TextField label="Queue item ID" value={value} required disabled={busy} autoComplete="off" spellCheck={false}
        help="Use the ID from the original goal or worker receipt."
        error={invalid ? "Enter the complete item ID, starting with q-." : undefined}
        onChange={event => { setValue(event.target.value); setInvalid(false); }} />
    </div>
    <Button type="submit" disabled={busy}>Find assignment</Button>
    {lookup ? <Button href={href.goalAssignments()} disabled={busy}>All assignments</Button> : null}
  </form>;
}

export function GoalAssignmentInboxView({ owner, data, loading, error, now, back, lookup, attempted, busy, onRefresh, onChoose, onSettle, settlementBlocked, onClosed }: {
  onClosed?: (say: string) => void;
  lookup?: string;
  owner: boolean; data?: GoalAssignmentInbox; loading?: boolean; error?: boolean; now: number; back: Back;
  attempted?: ReadonlyMap<string, OfferAttempt>; busy?: boolean; onRefresh?: () => void; onChoose?: (offer: GoalAssignmentOffer) => void;
  onSettle?: (row: SettlementReview) => void; settlementBlocked?: ReadonlySet<string>;
}) {
  if (!owner) return <div className="lk-pad"><Empty title="Goal assignments are unavailable" action={<Button href={back.href}>{back.label}</Button>} /></div>;
  if (data && !matchesGoalLookup(data, lookup)) {
    data = undefined;
    error = true;
  }
  const raw = data?.enabled === true && Array.isArray(data.offers) ? data.offers : [];
  const completed = data?.completed_assignment;
  const recovery = recoveryRows(data);
  const offers = raw.filter(o => validOffer(o) && !recoveryBlocks(recovery, o));
  const recoverable = recovery.filter(o => validRecovery(o, now) &&
    recovery.filter(other => other?.item_id === o.item_id || (o.request_ref && other?.request_ref === o.request_ref) ||
      (o.assignment_sha256 && other?.assignment_sha256 === o.assignment_sha256)).length === 1);
  const counts = new Map<string, number>();
  for (const o of raw) if (assignmentDigest(o?.assignment_sha256))
    counts.set(o.assignment_sha256, (counts.get(o.assignment_sha256) ?? 0) + 1);
  return <div className="lk-pad" data-testid="goal-assignment-inbox">
    <PageHead title="Goal assignments" actions={<Button href={back.href}>{back.label}</Button>} />
    <AssignmentFinder key={lookup} lookup={lookup} busy={busy} onRefresh={onRefresh} />
    {loading ? <Loading what="Reading current worker assignments" rows={3} /> : error
      ? <ErrorNote what="The Hub could not confirm current worker assignments." action={<Button onClick={onRefresh}>Refresh assignments</Button>} />
      : <>
        {data?.enabled === true ? <p className="lk-f2">Accepting prepares a plan on the Hub computer. Building requires your approval of that plan and its outcome agreement.</p>
          : <Note>Workers cannot be assigned now.</Note>}
        <Button small onClick={onRefresh} busy={busy}>Refresh assignments</Button>
        {completed ? <Sect title="Worker finish recorded" id="goal-completed-assignment">
          <p>The Hub matched the worker’s retained result to this assignment. Review verification, delivery and any customer outcome separately.</p>
          <FactList items={[
            ["Repository", <code className="lk-long">{completed.repo}</code>],
            ["Queue item", <code className="lk-long">{completed.item_id}</code>],
            ["Finished at", <time dateTime={completed.finished_at}>{new Date(completed.finished_at).toLocaleString()}</time>],
          ]} />
          <Button kind="main" href={withQuery(href.goal(completed.program_id), { repo: completed.repo,
            assignment: completed.assignment_sha256, "finished-item": completed.item_id,
            "finished-result": completed.result_sha256, focus: "assigned-work" })}>Review original worker result</Button>
        </Sect> : null}
        {(lookup || data?.enabled === true) && !completed && offers.length === 0 && recovery.length === 0 && !data?.recovery_unavailable && !data?.recovery_more && !data?.recent_decisions?.length && !data?.recent_unavailable && !data?.recent_more
          ? <Empty title={lookup ? "This assignment is unavailable for review" : "No current worker assignments"} /> : null}
        {data?.recovery_unavailable ? <Note>Some recovery evidence is unavailable. Refresh assignments to try reading it again.</Note> : null}
        {raw.some(o => o?.receiver !== undefined && !validOffer(o)) ? <Note>A paired assignment could not confirm its read-only receiver. Refresh assignments before acting.</Note> : null}
        {data?.recovery_more || recoverable.length > 50 ? <Note>More assignments need review. Use the queue item ID to open an older record.</Note> : null}
        {recoverable.slice(0, 50).map(o => <RecoveryCard key={o.item_id} row={o} onClosed={onClosed}
          onReview={!busy && !settlementBlocked?.has(o.item_id) && onSettle && settlementReview(data, o) ? () => onSettle(o) : undefined} />)}
        {recovery.length !== recoverable.length ? <Note>Some retained records could not be matched. Refresh assignments or ask the Hub owner to check the original requests.</Note> : null}
        {offers.filter(o => counts.get(o.assignment_sha256) === 1).slice(0, 50).map(o => {
          const expired = Date.parse(o.expires_at) <= now, title = firstSentence(o.goal, 140);
          const waiting = attempted?.get(offerKey(o)), reconcile = waiting === "recoverable" && !data?.recovery_unavailable;
          const canChoose = !!onChoose && !expired && !data?.recovery_unavailable && (!waiting || reconcile) && !busy && (o.action === "accept" || o.action === "resume");
          const a = o.agreement;
          return <Sect key={o.assignment_sha256} title={title} id="goal-assignment-offer">
            {o.goal !== title ? <details><summary className="lk-tap">Full goal</summary><p className="lk-text">{o.goal}</p></details> : null}
            <p><strong>{expired ? "Worker lease expired" : offerStage[o.action]}.</strong> {o.action === "reconcile" ? "Refresh and inspect the original request before taking action." : null}</p>
            <FactList items={[
              ["Repository", <code className="lk-long">{o.repo}</code>],
              ["Operator", o.operator], ["Worker", o.worker],
              ["Lease expires", <time dateTime={o.expires_at}>{new Date(o.expires_at).toLocaleString()}</time>],
              ["Success metric", <code className="lk-long">{a.metric}</code>],
              ["Target", `${a.direction === "increase" ? "Increase" : "Decrease"} from ${a.baseline} to ${a.target}`],
              ["Observation window", `${a.window_seconds.toLocaleString()} seconds`],
              ...(a.observer ? [["Independent observer", `${a.observer.target} in ${a.observer.environment}, at least ${a.observer.min_samples.toLocaleString()} samples`]] as [string, string][] : []),
              ["Execution", o.model ? `${o.provider}, ${o.model}` : o.provider],
            ]} />
            {o.receiver ? <ReceiverScope receiver={o.receiver} /> : null}
            <details><summary className="lk-tap">Assignment references</summary><FactList items={[
              ["Request", <code className="lk-long">{o.request_ref}</code>], ["Queue item", <code className="lk-long">{o.item_id}</code>],
              ["Assignment digest", <code className="lk-long">{o.assignment_sha256}</code>], ["Lease epoch", o.lease_epoch.toLocaleString()],
              ["Outcome agreement", <code className="lk-long">{a.id}</code>],
              ...(assignmentDigest(o.approved_revision) ? [["Approved plan revision", <code className="lk-long">{o.approved_revision}</code>]] as [string, ReactNode][] : []),
            ]} /></details>
            <div className="lk-line">
              {o.action !== "accept" ? <Button href={offerGoal(o)}>{o.action === "review" ? "Review original plan" : "Open original goal"}</Button> : null}
              {canChoose ? <Button kind="main" onClick={() => onChoose?.(o)}>{reconcile ? "Review request recovery"
                : o.action === "accept" ? "Review acceptance" : "Review continuation"}</Button> : null}
              {waiting ? <span role="status">{reconcile ? "The Hub still offers this exact action." : "Check this original request before acting again."}</span> : null}
            </div>
          </Sect>;
        })}
        {data ? <RecentDecisions data={data} now={now} /> : null}
        {offers.some(o => (counts.get(o.assignment_sha256) ?? 0) > 1) ? <Note>Conflicting assignments were hidden. Refresh the inbox.</Note> : null}
      </>}
  </div>;
}

function GoalAssignmentPage({ owner, back, lookup }: { owner: boolean; back: Back; lookup?: string }) {
  const [closedSay, setClosedSay] = useState<string | null>(null);
  const [data, setData] = useState<GoalAssignmentInbox>(), [error, setError] = useState(false), [loading, setLoading] = useState(owner);
  const [choice, setChoice] = useState<GoalAssignmentOffer>(), [pending, setPending] = useState<ReadonlyMap<string, OfferAttempt>>(() => new Map());
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string>(), [now, setNow] = useState(Date.now);
  const [review, setReview] = useState<SettlementReview>();
  const [unconfirmed, setUnconfirmed] = useState<SettlementReview>();
  const [settlementNotice, setSettlementNotice] = useState<SettlementReview>();
  const [settlementBlocked, setSettlementBlocked] = useState<ReadonlySet<string>>(() => new Set());
  const alive = useRef(false), sending = useRef(false), readId = useRef(0);
  const reload = useCallback((manual = false) => {
    if (!owner) return;
    const id = ++readId.current, token = authToken(), hub = base();
    const current = () => alive.current && id === readId.current && token === authToken() && hub === base();
    setLoading(true); setError(false); setChoice(undefined); setReview(undefined);
    void getGoalAssignments(lookup).then(next => {
      if (!current()) return;
      const observed = Date.now();
      const offers = manual && next?.enabled === true && !next.recovery_unavailable && Array.isArray(next.offers) ? next.offers : [];
      setPending(prior => new Map([...prior].map(([key, state]) => {
        if (state === "accepted") return [key, state] as const;
        const current = offers.find(o => validOffer(o) && !recoveryBlocks(recoveryRows(next), o) &&
          offerKey(o) === key && Date.parse(o.expires_at) > observed);
        return [key, current && offers.filter(o => o?.assignment_sha256 === current.assignment_sha256).length === 1
          ? "recoverable" : "unconfirmed"] as const;
      })));
      setData(next); setNow(observed); setLoading(false);
    }, () => {
      if (current()) { setData(undefined); setError(true); setLoading(false); }
    });
  }, [owner, lookup]);
  useEffect(() => { alive.current = true; reload(); return () => { alive.current = false; readId.current++; }; }, [reload]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible" && !sending.current) reload(); };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [reload]);
  useEffect(() => {
    if (!Array.isArray(data?.offers)) return;
    const deadline = data.offers.slice(0, 50).filter(validOffer).map(o => Date.parse(o.expires_at)).filter(at => at > now).sort((a, b) => a - b)[0];
    if (deadline === undefined) return;
    const timer = setTimeout(() => {
      setNow(Date.now()); setChoice(undefined);
      if (!sending.current) reload();
    }, Math.min(2_147_483_647, Math.max(0, deadline - Date.now() + 1)));
    return () => clearTimeout(timer);
  }, [data, now, reload]);
  const submit = async () => {
    const previous = choice && pending.get(offerKey(choice));
    if (!owner || !choice || loading || sending.current || (previous && previous !== "recoverable") || !validOffer(choice) ||
        Date.parse(choice.expires_at) <= Date.now() || data?.enabled !== true ||
        !Array.isArray(data.offers) || recoveryBlocks(recoveryRows(data), choice) || data.recovery_unavailable) return;
    const matching = data.offers.filter(o => o?.assignment_sha256 === choice.assignment_sha256);
    if (matching.length !== 1 || matching[0] !== choice) return;
    const request = choice.action === "accept" ? { action: "accept" } as const : choice.action === "resume" && assignmentDigest(choice.approved_revision)
      ? { action: "resume" as const, approved_revision: choice.approved_revision } : null;
    if (!request) return;
    const from = location.hash, seen = readId.current, token = authToken(), hub = base();
    const current = () => alive.current && location.hash === from && token === authToken() && hub === base();
    if (choice.receiver) {
      sending.current = true;
      setBusy(true);
      try {
        await matchReceiverWorkspace(choice.receiver, choice.repo);
        const fresh = await getGoalAssignments(choice.item_id);
        const offers = Array.isArray(fresh.offers) ? fresh.offers.filter(o => o?.assignment_sha256 === choice.assignment_sha256) : [];
        const candidate = offers.length === 1 ? offers[0] : undefined;
        if (!matchesGoalLookup(fresh, choice.item_id) || fresh.enabled !== true || fresh.recovery_unavailable ||
            !candidate || !candidate.receiver || !validOffer(candidate) || recoveryBlocks(recoveryRows(fresh), candidate) ||
            offerKey(candidate) !== offerKey(choice) || candidate.item_id !== choice.item_id || candidate.repo !== choice.repo ||
            candidate.request_ref !== choice.request_ref || candidate.worker !== choice.worker || candidate.lease_epoch !== choice.lease_epoch ||
            candidate.agreement.id !== choice.agreement.id || candidate.goal !== choice.goal || Date.parse(candidate.expires_at) <= Date.now())
          throw new Error();
      } catch {
        if (current() && readId.current === seen) {
          setChoice(undefined);
          setMessage("The paired repositories or original assignment changed. Refresh and review them again before acting.");
        }
        return;
      } finally {
        sending.current = false;
        if (current()) setBusy(false);
      }
      if (!current() || readId.current !== seen || Date.parse(choice.expires_at) <= Date.now()) return;
    }
    if (choice.workspace) {
      try { await matchWriterWorkspace(choice.workspace, choice.repo); }
      catch { if (current() && readId.current === seen) setMessage("The workspace references could not be matched. Refresh the inbox before acting."); return; }
      if (!current() || readId.current !== seen || sending.current || Date.parse(choice.expires_at) <= Date.now()) return;
    }
    const key = offerKey(choice);
    setSettlementNotice(undefined);
    sending.current = true; setBusy(true); setChoice(undefined); setPending(prior => new Map(prior).set(key, "unconfirmed")); setMessage(undefined);
    try {
      const ack = await startGoalAssignment(choice.assignment_sha256, request);
      if (!current()) return;
      if (ack.ok !== true || !assignmentWatch(ack.request_id) || (ack.state !== "starting" && ack.state !== "running") ||
          (request.action === "accept" ? ack.client_request_id !== choice.request_ref.slice(4) : ack.client_request_id !== undefined))
        throw new Error("Unconfirmed acceptance");
      setPending(prior => new Map(prior).set(key, "accepted"));
      setMessage(request.action === "accept" ? "The Hub accepted the assignment. Refresh to review the original plan when it is available."
        : "The Hub accepted continuation of the approved plan. Refresh the original goal to check worker activity.");
      reload();
    } catch (e) {
      if (!current()) return;
      const refused = e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408;
      if (refused) setPending(prior => new Map([...prior].filter(([work]) => work !== key)));
      setMessage(refused ? "The Hub refused this action. Refresh to see the current assignment."
        : "The Hub did not confirm the request. Refresh to check the original assignment before acting again.");
      reload();
    } finally {
      sending.current = false;
      if (current()) setBusy(false);
    }
  };
  // The review fingerprint is matched against a fresh owner read before any write.
  // A lost reply can only reopen that receipt. It never repeats the write.
  const handleSettlement = async (row: SettlementReview, readOnly: boolean) => {
    if (!owner || loading || sending.current || outputHeld(data, row) || (!readOnly && (settlementBlocked.has(row.item_id) ||
        !settlementReview(data, row) || !recoveryRows(data).includes(row)))) return;
    const from = location.hash, read = readId.current, token = authToken(), hub = base();
    const current = () => alive.current && location.hash === from && readId.current === read && token === authToken() && hub === base();
    sending.current = true;
    setBusy(true); setReview(undefined); setMessage(undefined);
    try {
      const result = await reconcileGoalSettlement(row, readOnly, current,
        () => setSettlementBlocked(prior => new Set(prior).add(row.item_id)));
      if (!current() || result === "cancelled") return;
      if (result === "confirmed" || result === "unconfirmed") {
        setUnconfirmed(result === "confirmed" ? undefined : row);
        setSettlementNotice(row);
      }
      setMessage(row.planning_close && result === "confirmed" ? "The reservation was closed. No build was approved or started. To do this again, send a new request."
        : row.planning_close && result === "unconfirmed" ? "Closure is unconfirmed. Check the original receipt before requesting more work."
        : result === "confirmed" ? "The Hub confirmed that the owner recorded this signed local output."
        : result === "unconfirmed" ? "The Hub could not confirm whether the existing output was recorded. Reopen the exact settlement receipt to check."
        : result === "changed" ? "The Hub no longer offers this exact review. Read the current assignment before acting."
        : "The Hub could not refresh this review. Read the current assignment before acting.");
    } finally {
      sending.current = false;
      if (current()) { setBusy(false); reload(); }
    }
  };
  const recovering = choice && pending.get(offerKey(choice)) === "recoverable";
  const heldNotice = !!settlementNotice && (loading || error || !data || outputHeld(data, settlementNotice));
  const visibleMessage = heldNotice ? undefined : message;
  const visibleUnconfirmed = unconfirmed && !loading && !error && data && !outputHeld(data, unconfirmed) ? unconfirmed : undefined;
  const settlementGoal = settlementNotice && !heldNotice && !settlementNotice.planning_close
    ? withQuery(href.goal(settlementNotice.program_id), { repo: settlementNotice.repo, assignment: settlementNotice.assignment_sha256 }) : undefined;
  return <>
    {owner && closedSay ? <div className="lk-pad" role="status"><Note>{closedSay}</Note></div> : null}
    {owner && (visibleMessage || visibleUnconfirmed || settlementGoal) ? <div className="lk-pad">{visibleMessage ? <div role="status"><Note>{visibleMessage}</Note></div> : null}
      {visibleUnconfirmed ? <Button disabled={busy || loading} onClick={() => void handleSettlement(visibleUnconfirmed, true)}>{visibleUnconfirmed.planning_close ? "Check closure receipt" : "Reopen settlement receipt"}</Button> : null}
      {settlementGoal ? <Button href={settlementGoal}>Open original goal</Button> : null}
    </div> : null}
    <GoalAssignmentInboxView owner={owner} data={data} lookup={lookup} error={error} loading={loading} now={now} back={back}
      attempted={pending} busy={busy} onRefresh={() => { if (!sending.current) reload(true); }} onChoose={setChoice}
      onSettle={unconfirmed ? undefined : setReview} settlementBlocked={settlementBlocked} onClosed={(say) => { setClosedSay(say); reload(true); }} />
    {review?.planning_close && owner ? <Dialog slim title="Close this expired plan?" onClose={() => setReview(undefined)}
      foot={<><Button onClick={() => setReview(undefined)}>Keep on hold</Button>
        <Button kind="main" onClick={() => void handleSettlement(review, false)}>Close reservation</Button></>}>
      <p>The worker reached plan review before its lease expired. The Hub will recheck the plan, worker and repository state before releasing the reservation.</p>
      <p>This cancels the queue item and keeps its history. To do this again, send a new request and approve it.</p>
      <FactList items={[
        ["Repository", <code className="lk-long">{review.repo}</code>], ["Operator", review.operator],
        ["Request", <code className="lk-long">{review.request_ref}</code>],
        ["Worker", review.planning_close.worker], ["Queue item", <code className="lk-long">{review.item_id}</code>],
        ["Original start", <code className="lk-long">{review.planning_close.start_watch}</code>],
        ["Unapproved plan", <code className="lk-long">{review.planning_close.plan_revision}</code>],
        ["Review digest", <code className="lk-long">{review.planning_close.review_sha256}</code>],
      ]} />
    </Dialog> : review?.settlement && owner ? <Dialog slim title="Review retained output evidence" onClose={() => setReview(undefined)}
      foot={<><Button onClick={() => setReview(undefined)}>Cancel</Button>
        <Button kind="main" onClick={() => void handleSettlement(review, false)}>Check and record output</Button></>}>
      <p>This preview shows retained references for the worker’s output. On submit, the Hub reopens the signed proof from disk and records the output only if it still matches the approved plan and these references.</p>
      <p>Recording output does not rebuild, merge or deploy the change.</p>
      <FactList items={[
        ["Repository", <code className="lk-long">{review.repo}</code>],
        ["Request", <code className="lk-long">{review.request_ref}</code>],
        ["Queue item", <code className="lk-long">{review.item_id}</code>],
        ["Assignment", <code className="lk-long">{review.assignment_sha256}</code>],
        ["Worker", review.settlement.worker], ["Lease epoch", review.settlement.lease_epoch.toString()],
        ["Approved plan", <code className="lk-long">{review.settlement.plan_revision}</code>],
        ["Integrated head", <code className="lk-long">{review.settlement.integrated_head}</code>],
        ["Composite digest", <code className="lk-long">{review.settlement.composite_sha256}</code>],
        ["Result digest", <code className="lk-long">{review.settlement.result_sha256}</code>],
        ["Review digest", <code className="lk-long">{review.settlement.review_sha256}</code>],
      ]} />
      {review.settlement.workspace ? <section aria-label="Repositories included in this output">
        <p className="lk-name">All {review.settlement.workspace.members.length} repositories must match</p>
        <WriterRepositories members={review.settlement.workspace.members} />
        <FactList items={[
          ["Approved workspace", <code className="lk-long">{review.settlement.workspace.workspace_sha256}</code>],
          ["Combined output heads", <code className="lk-long">{review.settlement.heads_sha256}</code>],
        ]} />
      </section> : null}
      {review.settlement.receiver ? <ReceiverScope receiver={review.settlement.receiver} /> : null}
    </Dialog> : null}
    {choice && owner ? <Dialog slim title={recovering ? "Recover this original request?" : choice.action === "accept" ? "Accept this assignment?" : "Continue this approved plan?"}
      onClose={() => setChoice(undefined)} foot={<><Button onClick={() => setChoice(undefined)}>Cancel</Button>
        <Button kind="main" onClick={() => void submit()}>{recovering ? "Retry this exact request" : choice.action === "accept" ? "Accept assignment" : "Continue approved plan"}</Button></>}>
      <p>{choice.action === "accept" ? "The worker can prepare the plan on this Hub. Review it and its outcome agreement before building."
        : "This continues the original assignment under the approved plan revision and current worker lease."}</p>
      <p className="lk-text">{choice.goal}</p>
      {choice.workspace ? <section className="lk-sect" aria-label="Requested writable workspace">
        <h3>Requested writable repositories</h3>
        <p>{choice.action === "accept" ? "Acceptance starts planning. Review these repositories and starting commits again before approving changes." :
          "Continuation uses the approved plan for these repositories."}</p>
        <WriterRepositories members={choice.workspace.members} />
      </section> : null}
      {choice.receiver ? <ReceiverScope receiver={choice.receiver} /> : null}
      <FactList items={[
        ["Request", <code className="lk-long">{choice.request_ref}</code>],
        ["Outcome", `${choice.agreement.metric} from ${choice.agreement.baseline} to ${choice.agreement.target}`],
        ...(choice.agreement.observer ? [["Observer policy", <code className="lk-long">{choice.agreement.observer.observer_sha256}</code>]] as [string, ReactNode][] : []),
        ...(choice.action === "resume" ? [["Approved revision", <code className="lk-long">{choice.approved_revision}</code>]] as [string, ReactNode][] : []),
      ]} />
    </Dialog> : null}
  </>;
}

type GoalsProps = { tick: number; id: string; back: Back; onAssignmentOpen?: OpenAssignment; viewer: string; assignmentOwner?: boolean };
export function assignmentLookup(hash: string): string | undefined | null {
  const pos = hash.indexOf("?");
  if (pos < 0) return undefined;
  const params = new URLSearchParams(hash.slice(pos + 1));
  const item = params.get("item");
  return params.size === 1 && isGoalItem(item) ? item : null;
}

function AssignmentRoute({ viewer, assignmentOwner, back }: GoalsProps) {
  const lookup = assignmentLookup(useHash());
  if (lookup === null) return <div className="lk-pad"><Empty title="This assignment link is incomplete"
    action={<Button href={href.goalAssignments()}>All assignments</Button>} /></div>;
  const owner = assignmentOwner === true;
  return <GoalAssignmentPage key={JSON.stringify([viewer, owner, lookup])} owner={owner} back={back} lookup={lookup} />;
}

export function Goals(props: GoalsProps) {
  return props.id === "assignments" ? <AssignmentRoute {...props} />
    : <GoalPage {...props} />;
}

function GoalPage({ tick, id, back, assignmentOwner, onAssignmentOpen, viewer }: GoalsProps) {
  useSyncExternalStore(onChange, () => version, () => version);
  const [, setNow] = useState(Date.now), [prRead, setPrs] = useState<{ key: string; data: PrStates } | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const route = useRoute(), repo = route.query?.["repo"] ?? null, sameViewer = goalViewer === viewer;
  const assignmentPin = route.query?.assignment;
  const selectors = new URLSearchParams((globalThis.location?.hash ?? "").split("?").slice(1).join("?"));
  const repoSelectors = selectors.getAll("repo");
  const pins = selectors.getAll("assignment");
  const finishedItems = selectors.getAll("finished-item"), finishedResults = selectors.getAll("finished-result");
  const finishedItem = route.query?.["finished-item"], finishedResult = route.query?.["finished-result"];
  const finishPinned = finishedItems.length > 0 || finishedResults.length > 0;
  const invalidFinish = finishPinned && (finishedItems.length !== 1 || finishedResults.length !== 1 ||
    !isGoalItem(finishedItem) || !writerDigest(finishedResult) || !writerDigest(assignmentPin) || !repo ||
    finishedItem !== finishedItems[0] || finishedResult !== finishedResults[0]);
  const invalidRepo = repoSelectors.length > 1 || (repoSelectors.length === 1 && !repo) || pins.length > 1 ||
    (pins.length === 1 && (!writerDigest(assignmentPin) || assignmentPin !== pins[0] || !repo)) || invalidFinish;
  const raw = ((sameViewer ? reads[LIST] : null) ?? NEVER) as Read<GoalsAnswer>, all = raw.data ? { ...raw, data: { ...raw.data, programs: raw.data.programs.map(withAnswers) } } : raw, goals = all.data?.programs ?? [];
  const row = pick(goals, id, repo), shown = pathOf(id, repo) +
    (repo && writerDigest(assignmentPin) ? "&assignment=" + assignmentPin : "");
  const mark = JSON.stringify([viewer, shown, assignmentPin, assignmentOwner === true, finishedItem, finishedResult]);
  const got = ((sameViewer ? reads[shown] : null) ?? null) as Read<Goal> | null, one = got?.data ? {
    ...got, loading: got.loading || opened !== mark, data: withAnswers(got.data),
  } : got, coming = sameViewer && due && (!arrived(due, raw) || (one?.data && isDue(due, one.data) && isStopped(one.data))) ? due : null; // both reads have to say so, or the open goal would look stopped again for a moment
  const look = useCallback((force = false): Promise<void> => {
    if (goalViewer !== viewer || invalidRepo) return Promise.resolve();
    const both = Promise.allSettled([read(LIST, LIST_MS, force), read(shown, ONE_MS, force)]).then(results => {
      const first = results.find(result => result.status === "rejected");
      if (first?.status === "rejected") throw first.reason;
    });
    both.catch(() => undefined);
    return both;
  }, [shown, viewer, invalidRepo]);
  useEffect(() => {
    let live = true;
    if (goalViewer !== viewer) {
      goalViewer = viewer;
      reads = {}; answered = {}; due = null; latestRead.clear(); setPrs(null);
    }
    void look(true).then(() => { if (live) setOpened(mark); }, () => { if (live) setOpened(mark); });
    return () => { live = false; };
  }, [look, viewer, mark]);
  useEffect(() => { void look(); }, [tick, look]); // a run's event may mean a part changed; the waits above keep that to a read now and then
  const askedAgain = useRef(false); // an answer from before gets one more read after a moment, not a chain of them
  useEffect(() => {
    if (raw.data?.fresh !== false) { askedAgain.current = false; return; }
    if (askedAgain.current) return;
    const t = setTimeout(() => { askedAgain.current = true; read(LIST, 0, true); }, AGAIN_MS);
    return () => clearTimeout(t);
  }, [raw.data]);
  useLive(() => { setNow(Date.now()); return look(); }, 30_000); // a planner at work sends no run event
  useLive(() => { if (due && Date.now() - due.at > DUE_FOR) { due = null; told(); return undefined; } return look(true); }, DUE_EVERY, !!coming);
  useEffect(() => { if (due && !coming) { due = null; look(true); } }, [coming, look]); // it is there: the goal's own read follows
  const pr = one?.data?.pull_request?.url ?? one?.data?.repos?.find((r) => r.pull_request)?.pull_request ?? null;
  const prKey = pr && opened === mark && one?.status === 200 && !one.error && !one.loading && one.data?.fresh !== false
    ? JSON.stringify([mark, one.data?.goal_sha256, pr, one.data?.repos?.map(r => r.pull_request)]) : null;
  const prs = prKey && prRead?.key === prKey ? prRead.data : null;
  useEffect(() => {
    if (!prKey) { setPrs(null); return; }
    let alive = true;
    getPrState().then(data => { if (alive) setPrs({ key: prKey, data }); }, () => { if (alive) setPrs(null); });
    return () => { alive = false; };
  }, [prKey, tick]);
  const acted = useCallback((): void => { void look(true); }, [look]);
  const onStopped = useCallback((g: Goal): void => { if (goalViewer === viewer) { patchStopped(g); look(true); } }, [look, viewer]);
  const onContinued = useCallback((g: Goal, going: boolean): void => { if (goalViewer === viewer) { if (going) goalSetGoing(g.goal, g.repo); else goalNotStarted(g.goal, g.repo); } }, [viewer]);
  const onPlanSent = useCallback((g: Goal): void => { if (goalViewer === viewer) { patchPlanSent(g); look(true); } }, [look, viewer]);
  const onAnswered = useCallback((g: Goal, run: string, text: string): void => { if (goalViewer === viewer) { answered = { ...answered, [answerKey(g, run)]: text }; told(); } }, [viewer]);
  if (invalidRepo) return <div className="lk-pad" data-testid="goal-page">
    <ErrorNote what="The goal link does not identify a single checkout." action={<Button href={back.href}>{back.label}</Button>} />
  </div>;
  const requestAssignment = one?.data?.hub_request?.assignment, work = one?.data?.assignment_work;
  const selected = !!assignmentOwner && writerDigest(assignmentPin) && opened === mark && one?.status === 200 && !one.error &&
    one.data?.fresh !== false && one.data?.program_id === id && !!repo &&
    (one.data.repo === repo || work?.repo === repo) && work?.assignment_sha256 === assignmentPin &&
    (work.program_id === undefined || work.program_id === id);
  const pinned = selected && !!work && (requestAssignment
    ? !one?.data?.request_unavailable && requestAssignment.assignment_sha256 === assignmentPin &&
      work.operator === requestAssignment.owner && work.request_ref === requestAssignment.request_ref &&
      (work.workspace_sha256 === undefined || work.workspace_sha256 === requestAssignment.workspace_sha256) &&
      work.receiver_sha256 === requestAssignment.receiver_sha256
    : !one?.data?.hub_request && !!pastDecision(work, id, one?.data?.goal_sha256));
  const finishMatches = !finishPinned || (!one?.loading && !!work && work.item_id === finishedItem && work.repo === repo &&
    assignmentTerminalOf(work, assignmentProgressOf(work), assignmentOwner)?.output_sha256 === finishedResult);
  if (assignmentPin !== undefined && (!pinned || !finishMatches)) return <div className="lk-pad" data-testid="goal-page">
    {(!one || one.loading || opened !== mark) && writerDigest(assignmentPin) ? <Loading what="Confirming the original assigned goal" rows={3} />
      : <ErrorNote what={finishPinned ? "The Hub could not confirm the original worker result." : "The Hub could not confirm the original assigned goal."}
        action={<Button href={isGoalItem(finishedItem) ? withQuery(href.goalAssignments(), { item: finishedItem }) : href.goalAssignments()}>Open goal assignments</Button>} />}
  </div>;
  return <GoalsView list={all} id={id} one={one} prs={prs} repo={pinned ? one?.data?.repo : repo} back={back} returnToken={route.query?.back} verified={opened === mark} assignmentOwner={assignmentOwner} onAssignmentOpen={onAssignmentOpen} going={!!coming && coming.repo !== null && isDue(coming, one?.data ?? row ?? { goal: "", repo: "" })} onStopped={onStopped} onContinued={onContinued} onAnswered={onAnswered} onPlanSent={onPlanSent} onActed={acted} />;
}
