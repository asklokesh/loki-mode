// The one step that moves a change from opened to live. New file: no module did; integrations/delivery.ts is the record and the pipeline observer.
// Kill-safe as wide/machine.ts is: the intent of an outside act is saved BEFORE the act. A restart that finds an intent never repeats the act; it looks
// at the host, records the act as done when the look shows it, and otherwise waits for a person.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AdapterResult } from "../integrations/adapter.ts";
import { nowOf, queueHold, queueJournal, readShipJournal, SHIP_ID, type QueueRequest, type ActIds, type Environment, type ReadLine } from "./ledger.ts";
import { STAY_DAYS } from "../measures/kept.ts";
import { askGrant, type Act, type GrantAnswer } from "../util/grants.ts";
import { createExclusive, withGate, writeAtomic } from "../util/repo_record.ts";
import { costNote, lastMoment, type OwnersMoved, type OwnersPin } from "./last_moment.ts";

export const DELIVER_STATES = ["opened", "answering", "up_to_date", "answered", "armed", "waiting_for_merge", "merged", "preview", "staging", "waiting_for_yes", "live", "watching", "stayed", "taken_back", "stopped"] as const;
export type DeliverStateName = (typeof DELIVER_STATES)[number];
export type DeliverAct = "answer" | "post_answer" | "arm" | "disarm" | "deploy_preview" | "deploy_staging" | "deploy_production" | "take_back" | "revert" | "take_kind_back" | "pause";
export type DeliverUndo = "disarm" | "revert" | "take_back_preview" | "take_back_staging" | "take_back_production";
/** by null: Loki. */
export interface DeliverStep { n: number; at: string; state: DeliverStateName; act: DeliverAct | null; by: string | null; say: string; ok: boolean; undo: DeliverUndo | null; undone: boolean; ids: ActIds; trace_id: string | null }
/** press: a person's own undo of step n, and the process that does it. Loki finishes it when that process died. */
export interface DeliverIntent { attempt?: string; key: string; act: DeliverAct; at: string; press?: { by: string; n: number; host: string; pid: number; start: string } }
export const DELIVERY_ATTEMPT = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export interface ProductionAttempt { target: string; attempt: string; deploy: string; commit: string }
/** A deploy that waits for a person's yes to the build. The record stays open until the signed record says how it ended. */
export interface HeldDeploy { environment: Environment; target: string; commit: string; deploy: string; attempt?: string; by?: string | null }
export interface DeliveryRecord { v: 1; held?: HeldDeploy; production_attempts?: ProductionAttempt[]; queue_request?: QueueRequest; queue_approval?: string; worker_proof?: true; withdraw_status?: true; withdraw_reason?: string; recheck_host?: true; receipt_pin?: string; customer_pin?: string; customer_base?: string; status_app_id?: number; repo: string; change: string; pr_url: string; branch: string; base: string; title: string; category: string | null; run_id: string | null; ids: ActIds; trace_id: string | null; state: DeliverStateName; head: string | null; armed_head: string | null; merge_commit: string | null; merged_by: string | null; opened_at: string; merged_at: string | null; live_at: string | null; watch_until: string | null; ended_at: string | null; targets: string[]; waits: string | null; intent: DeliverIntent | null; /** since when a journey fails on what is live; the change that went live last carries it */ fails_since?: string | null; /** the newest look at what is live that answered and still found this change; absent: none is recorded */ looked_at?: string; /** the longest stretch of the watch with no such look */ unwatched?: { from: string; to: string }; /** the first of the two looks that must both fail before a change is blamed */ live_fail?: LiveLook | null; recovery?: { at: string; ok: boolean }; done: string[]; /** how often an answer that did not finish was tried, by its key */ tries?: Record<string, number>; spent_usd: number; answers: number; steps: DeliverStep[]; /** who owned the changed paths at the last decision */ owners_pin?: OwnersPin }
type R<T = undefined> = AdapterResult<T>;
/** How many minutes one look at the live app holds, and the least time between the two looks that blame a change. */
export const JOURNEYS_EVERY = 10;
interface WatchedDeployment { report_sha256?: string; target: string; environment: Environment; build: string; deploy: string; setup: string }
export interface LiveLook { signature?: unknown; confirmed_at?: string; deployments?: WatchedDeployment[]; checks?: string; at: string; environment?: Environment; scope?: string; target: string; build: string; ids: string[]; dropped?: true }
/** A journey that fails in one place of the live app. ids: the failing journeys this build can be blamed for; none, and `why` says why not. */
export interface LiveFail { scope?: string; target: string; environment: Environment; build: string; ids: string[]; why: string | null; /** every one of the ids failed on a closed connection, none on a wrong answer */ dropped?: true }
export interface JourneysAsked { deployments?: WatchedDeployment[]; checks?: string; may: boolean; reasons: string[]; fails?: LiveFail[]; /** when the journeys ran: a kept answer keeps its time, so it stays one look */ looked_at?: string }
/** Injected by local rehearsals only. No live adapter implements this. */
interface QueueRehearsal {
  system: "stand-in";
  recordDir: string;
  authorized(r: DeliveryRecord): boolean;
  submit(request: QueueRequest): Promise<void>;
  lookup(request: QueueRequest): Promise<(QueueRequest & { branch_tip?: string }) | null>;
}

export interface DeliverDeps {
  rehearsalQueue?: QueueRehearsal;
  /** A signed queue grant is a separate path. It must never fall back to armMerge. */
  githubQueue?(r: DeliveryRecord, maySubmit: boolean): Promise<null | { wait: string; revoke?: boolean } | { final: string }>;
  /** A missing queue entry alone is not cancellation evidence. */
  queueTerminal?(r: DeliveryRecord): Promise<"closed" | "merged" | "removed" | null>;
  /** A host observation can veto the ordinary path, never authorize it. */
  queueGuard?(r: DeliveryRecord): Promise<string | null>;
  now(): Date;
  /** The person's leave for a preview deploy of a goal; askGrant when absent. */
  grant?(a: Act): Promise<GrantAnswer>;
  approvalHold?(r: DeliveryRecord, target: string): string | null;
  /** The signed line, read again on every call. */
  state(): { on: boolean; targets: string[]; until: string | null; limit_usd: number | null; spent_usd: number; unmeasured?: boolean };
  save(r: DeliveryRecord): void;
  emit(r: DeliveryRecord, s: DeliverStep): void;
  /** false while another change of this repository is in answered or armed. */
  mergeTurn(r: DeliveryRecord): boolean;
  /** No later change of this repository is live or being watched: the one change that speaks about what is live. */
  newest(r: DeliveryRecord): boolean;
  /** Confirm the signed request before saving the transition that clears its intent. */
  confirmArm?(r: DeliveryRecord): void;
  look(r: DeliveryRecord): Promise<R<{ state: "open" | "merged" | "closed"; head: string | null; merge_commit: string | null; merged_by: string | null; checks: "green" | "pending" | "red" | "none"; behind: boolean; open_remarks: number; armed: boolean; base?: string | null }>>;
  rules(r: DeliveryRecord): Promise<R<{ requires_status: boolean; auto_merge: boolean; say: string }>>;
  /** unfinished: the run ended without an answer. tried false when a person stopped it, or none was started: that is no failed try. */
  answer(r: DeliveryRecord): Promise<R<{ head: string | null; usd: number | null; left: number; unfinished?: { tried: boolean } }>>;
  sealed(commit: string, expectedRun?: string): Promise<R<{ queue?: { run: string; work: string; trace: string }; verified: boolean; why: string | null }>>;
  /** first: asked before a production deploy, so a place that holds no build yet has nothing that could fail. */
  journeys(at: string, first?: boolean, watching?: readonly string[]): Promise<R<JourneysAsked>>;
  /** Only the original signed observation can survive a restart as the first failure. */
  signLook?(r: DeliveryRecord, look: LiveLook): LiveLook | null;
  trustedLook?(r: DeliveryRecord, look: LiveLook): boolean;
  /** Fresh checks on the rolled back deployments, independent of the watch cache. */
  recovered?(r: DeliveryRecord, places: Place[]): Promise<boolean>;
  ownersCurrent?(r: DeliveryRecord): Promise<boolean>;
  /** Who owns the changed paths, kept with the decision; null: it could not be read. */
  ownersPin?(r: DeliveryRecord, head: string): OwnersPin | null;
  ownersMoved?(r: DeliveryRecord): OwnersMoved;
  /** Why this build could not be taken back from the place now; null when it could. */
  recovery?(r: DeliveryRecord, environment: Environment, target: string, commit: string): string | null;
  reversal?(r: DeliveryRecord, place: Place): "done" | "not" | "unknown";
  /** The answer now, reported on the commit. Asked again before a merge is armed and for as long as it is. */
  mergeAnswer(r: DeliveryRecord, head: string): Promise<R<{ may: boolean; category: string; reasons: string[]; receipt_pin?: string; customer_pin?: string; customer_base?: string; status_app_id?: number; queue_approval?: string }>>;
  withdrawStatus?(head: string): Promise<R>;
  arm(r: DeliveryRecord, head: string): Promise<R>;
  /** Why the signed order across repositories holds this merge now; null when it does not. */
  mergeOrder?(r: DeliveryRecord, head: string): Promise<string | null>;
  disarm(r: DeliveryRecord): Promise<R>;
  /** accepted: a person took this deployment; carried: a later live build holds the change; gone: it was taken back. Absent: a held deploy ends the record. */
  held?(held: HeldDeploy): "accepted" | "carried" | "gone" | "waiting";
  deploy(environment: Environment, target: string, commit: string, record?: DeliveryRecord, live?: JourneysAsked["deployments"]): Promise<R<{ end: "accepted" | "held" | "rolled back" | "failed"; say: string; deploy?: string }>>;
  /** Only the signed installation for this attempt can finish an interrupted deployment. */
  installed?(environment: Environment, target: string, commit: string, attempt: string): Promise<{ by: string | null; deploy?: string } | null>;
  /** Read a completed move from the ledger, including after an interrupted deploy. */
  rehearsed?(environment: Environment, target: string, commit: string): boolean;
  /** A named person's signed yes for this target and build, or null. ok false with unsupported: the target has no production place. */
  yes(target: string, commit: string): R<{ by: string } | null>;
  /** A signed policy can authorize a local simulation only. It is never a person's yes. */
  autoRehearse?(r: DeliveryRecord, target: string): boolean;
  /** Only ever this change's build: another one that is there now is left alone. */
  takeBack(environment: Environment, target: string, commit: string, why: string, delivery: DeliveryRecord): Promise<R<{ say: string; moved?: false }>>;
  /** What the signed record says is in the place: true, this build runs there; false, it does not; null, not known. */
  there(environment: Environment, target: string, commit: string): boolean | null;
  revert(r: DeliveryRecord): Promise<R<{ pr_url: string }>>;
  /** The pull request that reverts this change, or null when the host has none. */
  reverted(r: DeliveryRecord): Promise<R<{ pr_url: string } | null>>;
  takeKindBack(r: DeliveryRecord, why: string): Promise<R>;
  pause(why: string, delivery?: DeliveryRecord): R;
  /** usd null: a run was made and its cost could not be measured. */
  spent(usd: number | null, about: string): void;
  /** The same sentence on the pull request. */
  tell(r: DeliveryRecord, sentence: string): Promise<void>;
}

const SENTENCE: Record<DeliverStateName, string> = {
  opened: "A pull request is open and Loki is looking after it.",
  answering: "Loki is answering the checks and remarks on the pull request.",
  up_to_date: "The change is up to date and is being checked.",
  answered: "No check fails and no review asks for changes.",
  armed: "The change will merge by itself once the checks on the code host pass.",
  waiting_for_merge: "The change is ready and waits for a person to merge it.",
  merged: "The change is merged.",
  preview: "The change is running on a preview.",
  staging: "The change is running on staging.",
  waiting_for_yes: "The change waits for a person to say yes before it goes live.",
  live: "The change is live.",
  watching: "The change is live and Loki is watching that it stays healthy, on each pass of the Hub or `loki deliver step`.",
  stayed: "The change went live and stayed healthy.",
  taken_back: "The change was taken back.",
  stopped: "Loki stopped working on this change.",
};
export const placedOn = (r: DeliveryRecord, environment: Environment): string[] =>
  r.targets.filter((t) => r.done.includes(`deploy_${environment}:${t}:${r.merge_commit}`) && !r.done.includes(`no_${environment}:${t}`));

function markRehearsal(r: DeliveryRecord, deps: DeliverDeps, place: Place): void {
  const { environment, target } = place;
  if (r.merge_commit && deps.rehearsed?.(environment, target, r.merge_commit)) r.done.push(`rehearsal:${environment}:${target}:${r.merge_commit}`);
}

/** A rehearsal tests the same gates, but is never evidence of a live production deployment. */
export function rehearsalOnly(r: DeliveryRecord): boolean {
  for (const environment of ["production", "staging", "preview"] as const) {
    const here = placedOn(r, environment);
    if (here.length) return here.every((t) => r.done.includes(`rehearsal:${environment}:${t}:${r.merge_commit}`));
  }
  return false;
}

export function stateSay(r: DeliveryRecord): string {
  if (r.waits) return r.waits;
  if (!["preview", "staging", "waiting_for_yes", "live", "watching", "stayed"].includes(r.state)) return SENTENCE[r.state];
  const rehearsal = rehearsalOnly(r);
  if (r.state === "preview" || r.state === "staging") {
    if (!placedOn(r, r.state).length) return `No target has a ${r.state} environment.`;
    if (rehearsal) return `The ${r.state} rehearsal passed on this machine.`;
  }
  if (rehearsal && r.state === "waiting_for_yes") return "The production rehearsal waits for a named approval.";
  if (rehearsal && r.state === "live") return "The production rehearsal passed on this machine.";
  if (r.state === "watching" || r.state === "stayed") {
    const where = placedOn(r, "production").length ? "production" : "staging";
    if (rehearsal || where === "staging") {
      const what = rehearsal ? `the ${where} rehearsal` : "staging";
      return r.state === "watching" ? `Loki is watching ${what}.` : `The watch on ${what} ended with the checks passing.${unwatchedSay(r)}`;
    }
    // Ended: nothing moves these times any more. While the watch runs they stay out of this sentence, which is posted again each time it changes.
    if (r.state === "stayed" && r.looked_at) return r.unwatched
      ? `The change went live. Every look found it healthy, the last at ${clock(r.looked_at)}.${unwatchedSay(r)}`
      : `${SENTENCE.stayed} Loki last looked at ${clock(r.looked_at)}.`;
  }
  return SENTENCE[r.state];
}

const unwatchedSay = (r: DeliveryRecord): string => r.unwatched ? ` No look is recorded between ${clock(r.unwatched.from)} and ${clock(r.unwatched.to)}.` : "";
/** When the watch last looked, for the views. Never for the pull request: it changes with every look. */
export const lookedSay = (r: DeliveryRecord): string => r.looked_at ? `Loki last looked at ${clock(r.looked_at)}.` : "No look is recorded yet.";

/** A look at what is live answered and found this change there. A stretch longer than two intervals without one is kept, the longest only. */
function looked(r: DeliveryRecord, at: string): void {
  const last = r.looked_at ?? r.live_at, gap = last ? Date.parse(at) - Date.parse(last) : 0;
  if (last && gap > 2 * JOURNEYS_EVERY * 60_000 && gap > (r.unwatched ? Date.parse(r.unwatched.to) - Date.parse(r.unwatched.from) : 0))
    r.unwatched = { from: last, to: at };
  if (!r.looked_at || Date.parse(at) > Date.parse(r.looked_at)) r.looked_at = at;
}

/** The code host may still merge this change by itself. */
export const mayBeArmed = (r: DeliveryRecord): boolean => !ended(r) && (r.armed_head !== null || r.state === "armed" || r.intent?.act === "arm");
export const pendingGitHubQueue = (r: DeliveryRecord): boolean => !!r.queue_request?.github && !r.queue_request.final && !ended(r);
export const needsCancellation = (r: DeliveryRecord): boolean =>
  pendingGitHubQueue(r) || mayBeArmed(r) || (!ended(r) && (r.withdraw_status === true || r.intent?.act === "post_answer" || postedYes(r)));
/** A yes of Loki's still on the commit of an unmerged change. It is a permission of its own: a person could merge on it with no reviewer. */
const postedYes = (r: DeliveryRecord): boolean => r.merge_commit === null && r.done.includes(mayKey(r));
export const ended = (r: DeliveryRecord): boolean => r.state === "stayed" || r.state === "taken_back" || r.state === "stopped";

export function undoOf(r: DeliveryRecord, n: number): DeliverUndo | null {
  const s = r.steps.find((x) => x.n === n);
  if (!s || s.undone || r.state === "taken_back") return null;
  if (r.recovery && s.undo?.startsWith("take_back_")) return null;
  if (s.undo === "disarm" && r.armed_head === null) return null;
  return s.undo;
}

export function actsByPerson(r: DeliveryRecord): number {
  return r.steps.filter((s) => s.by !== null && s.by !== "").length;
}

export function deliveredFact(r: DeliveryRecord): { id: string; repo: string; change: string; title: string; run_id: string | null; opened_at: string; live_at: string | null; acts: number; taken_back: boolean } {
  return { id: `${r.repo}#${r.change}`, repo: r.repo, change: r.change, title: r.title, run_id: r.run_id, opened_at: r.opened_at, live_at: r.live_at, acts: actsByPerson(r), taken_back: r.state === "taken_back" };
}

/** The original placement of every production target at first live. A later
 * deployment or a current controller observation cannot attest an earlier one.
 * Both readers supply the complete signed journal of this repository. */
export function projectDeliveryFacts(repo: string, records: readonly DeliveryRecord[], lines: readonly ReadLine[]) {
  const byId = new Map<string, ReadLine[]>(), byAttempt = new Map<string, ReadLine[]>();
  const production = new Map<string, ReadLine[]>();
  const claimed = new Map<string, number>();
  for (const l of lines) {
    const id = byId.get(l.id) ?? [];
    id.push(l); byId.set(l.id, id);
    if (l.kind === "deploy" && l.environment === "production" && l.commit) {
      const key = JSON.stringify([l.target, l.commit]);
      const rows = production.get(key) ?? [];
      rows.push(l); production.set(key, rows);
    }
    const attempt = l.data.delivery_attempt;
    if (typeof attempt !== "string") continue;
    const rows = byAttempt.get(attempt) ?? [];
    rows.push(l); byAttempt.set(attempt, rows);
  }
  for (const r of records) if (Array.isArray(r.production_attempts)) for (const p of r.production_attempts) {
    if (!p) continue;
    for (const key of [p.deploy, p.attempt]) claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  const supported = (l: ReadLine) => l.trusted && l.data.scope !== "offline_simulation" &&
    l.data.scope !== "rehearsal" && l.data.rehearsal !== true && l.data.provider !== "rehearsal" &&
    l.data.provider !== "gitops" && l.data.gitops_source_sha256 === undefined &&
    l.data.operator_reported_configuration === undefined;
  const placements = (r: DeliveryRecord): ({ id: string; at: string } | false)[] => {
    if (!r.live_at || r.repo !== repo || !r.merge_commit || !/^[a-f0-9]{40}$/.test(r.merge_commit)) return [];
    // Ship stamps have whole-second precision. Delivery timestamps include milliseconds.
    const from = Math.floor(Date.parse(r.merged_at ?? r.opened_at) / 1000) * 1000, until = Date.parse(r.live_at);
    if (!(from <= until)) return [];
    const targets = placedOn(r, "production").filter(t => !r.done.includes(`rehearsal:production:${t}:${r.merge_commit}`));
    const pins = r.production_attempts;
    if (!targets.length || new Set(targets).size !== targets.length ||
        (pins !== undefined && (!Array.isArray(pins) || pins.length !== targets.length))) return [];
    const scoped = (l: ReadLine, target: string) => {
      const ids = l.data.ids as Partial<ActIds> | undefined;
      return l.kind === "deploy" && l.environment === "production" && l.target === target && l.commit === r.merge_commit &&
        Date.parse(l.at) >= from && Date.parse(l.at) <= until &&
        (!r.run_id || ids?.run === r.run_id) && (!r.ids?.run || ids?.run === r.ids.run) &&
        (!r.ids?.work || ids?.work === r.ids.work) &&
        (!r.trace_id || l.data.trace_id === r.trace_id);
    };
    return targets.map(target => {
      let rows: ReadLine[];
      if (pins === undefined) {
        // Old records may use only one independently attributable direct
        // placement. Missing pins on a modern attempt never use this route.
        const history = (production.get(JSON.stringify([target, r.merge_commit])) ?? []).filter(l => scoped(l, target));
        if (history.some(l => l.data.delivery_attempt !== undefined)) return false;
        const ends = history.filter(l => l.data.end !== "started");
        if (ends.length !== 1 || claimed.has(ends[0]!.id)) return false;
        rows = byId.get(ends[0]!.id)!;
        if (rows.length !== history.length) return false;
      } else {
        const pin = pins.find(p => p?.target === target);
        if (!pin || pin.commit !== r.merge_commit || typeof pin.attempt !== "string" || !DELIVERY_ATTEMPT.test(pin.attempt) ||
            typeof pin.deploy !== "string" || !SHIP_ID.test(pin.deploy) || claimed.get(pin.attempt) !== 1 || claimed.get(pin.deploy) !== 1) return false;
        rows = byAttempt.get(pin.attempt) ?? [];
        if (rows.length < 2 || byId.get(pin.deploy)?.length !== rows.length || rows.some(l => l.id !== pin.deploy)) return false;
      }
      const last = rows.at(-1)!, now = nowOf(last);
      if (now?.state !== "live" || now.commit !== r.merge_commit || now.healthy !== true ||
          (pins !== undefined && (typeof last.data.provider !== "string" || !last.data.provider ||
            typeof last.data.target_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(last.data.target_sha256)))) return false;
      return rows.every((l, i) => scoped(l, target) && supported(l) && l.data.provider === last.data.provider &&
        (pins === undefined || l.data.rehearsal === false) &&
        isDeepStrictEqual(l.data.ids, last.data.ids) && l.data.trace_id === last.data.trace_id &&
        l.data.target_sha256 === last.data.target_sha256 && (!i || Date.parse(l.at) >= Date.parse(rows[i - 1]!.at)) &&
        l.data.end === (i === rows.length - 1 ? "accepted" : "started")) ? { id: last.id, at: last.at } : false;
    });
  };
  // Count target-level contenders even when another target is unproved.
  const matched = records.map(placements);
  const use = new Map<string, number>();
  for (const placements of matched) for (const match of placements) if (match)
    use.set(match.id, (use.get(match.id) ?? 0) + 1);
  return records.map((r, i) => {
    const placements = matched[i]!;
    let live_at: string | null = null;
    if (placements.length && placements.every(p => p !== false && use.get(p.id) === 1)) {
      // A restarted worker may discover an earlier accepted placement much
      // later. For pinned targets the last original acceptance is first live.
      live_at = r.production_attempts === undefined ? r.live_at : placements.reduce<string | null>(
        (latest, p) => p && (latest === null || Date.parse(p.at) > Date.parse(latest)) ? p.at : latest, null);
    }
    return { ...deliveredFact(r), trace_id: r.trace_id, live_at };
  });
}

export function newRecord(a: { repo: string; change: string; pr_url: string; branch: string; base: string; title: string; head: string | null; run_id: string | null; ids: ActIds; trace_id: string | null; targets: string[]; now: Date }): DeliveryRecord {
  return {
    v: 1, production_attempts: [], repo: a.repo, change: a.change, pr_url: a.pr_url, branch: a.branch, base: a.base, title: a.title, category: null, run_id: a.run_id, ids: a.ids, trace_id: a.trace_id,
    state: "opened", head: a.head, armed_head: null, merge_commit: null, merged_by: null, opened_at: a.now.toISOString(), merged_at: null, live_at: null, watch_until: null,
    ended_at: null, targets: [...a.targets], waits: null, intent: null, done: [], spent_usd: 0, answers: 0, steps: [],
  };
}

const CHANGE_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;

/** Read-only decision for a single-writer workspace rehearsal. No branch prefix, unverified plan or
 * matching tree grants admission. The caller supplies the pinned publication and fresh observations
 * for every step, rechecks before each action and owns persistence. It must never send these rows to
 * an unattended watcher. A verified merge here records lineage only. Its new commit still needs a receipt. */
export interface ProgramPull {
  pin: { name: string; origin: string; repo: string; change: string; url: string; app: number };
  repo: string; origin: string; change: string; url: string; branch: string; base: string | null; head: string | null;
  base_tip: string; branch_tip: string; draft?: boolean; fork?: boolean; state: "open" | "merged" | "closed";
  armed: boolean; merge_commit?: string | null; merged_by?: string | null; parents: string[]; tree: string; head_tree: string;
  merge_only: boolean; strict: boolean; trusted_app: number | null; status_app: number | null; receipt_file_sha256: string;
  records: ReturnType<typeof readRecords>; arms: import("./ledger.ts").ReadLine[];
}
/** The watcher copies these IDs from the local change to its signed arm line. */
export interface ProgramActIds extends ActIds { composite_sha256: string; github_app_id: number; repo: string }
type ProgramTurn = { kind: "held"; why: string } | { kind: "complete"; commits: string[] } |
  { kind: "open" | "resume" | "wait" | "observe"; name: string; change: string; branch: string; head: string; base: string; run: string };
export function programMergeTurn(verified: Awaited<ReturnType<typeof import("./program_deploy.ts").readProgramBuilds>>,
  digest: string, stale: string | null, seen: readonly ProgramPull[]): ProgramTurn {
  const hold = (why: string): ProgramTurn => ({ kind: "held", why });
  const s = verified.statement, w = s?.workspace;
  if (verified.refused.length || stale !== null || !/^[a-f0-9]{64}$/.test(digest) || verified.workspace?.digest !== digest ||
      verified.digest !== digest || s?.verdict !== "VERIFIED" || w?.goal_verdict !== "VERIFIED" || w.pull_requests !== true)
    return hold(verified.refused[0] || stale || "The reviewed workspace does not authorize these pull requests.");
  if (!seen.length || seen.length !== s.steps.length) return hold("The set of pull requests is incomplete.");
  if (s.steps.length > 1 && (!w.compatibility || w.compatibility.order.length !== s.steps.length ||
      s.steps.some((step, i) => step.name !== w.compatibility!.order[i])))
    return hold("Check every intermediate version and rollback in the reviewed pull request order before merging.");
  if (!s.steps.every(s => w.members.some(m => m.key === s.name && w.proof?.essential.includes(m.id))))
    return hold("The joint assertion must cover every changed service before merge.");
  const names = new Set<string>(), repos = new Set<string>(), origins = new Set<string>(), commits: string[] = [];
  let next: ProgramTurn | undefined;
  for (const [i, step] of s.steps.entries()) {
    const p = seen[i];
    if (!p?.pin || !p.records || !p.arms || !p.parents) return hold(step.name + ": missing host evidence");
    const pin = p.pin, name = step.name, head = step.head, base = step.base;
    const member = w.members.find((m) => m.key === name), run = verified.runs.get(name);
    // One change and one engine receipt per repository. Expansion/contract programs need a separate queue.
    if (!member || member.expanded || member.head !== head || member.base === head || !base || !run || step.label !== "VERIFIED" ||
        step.proofs.length !== 1 || step.proofs[0]!.receipt_sha256 !== p.receipt_file_sha256 || names.has(name) || repos.has(p.repo) || origins.has(p.origin))
      return hold(name + ": ambiguous step or proof");
    names.add(name); repos.add(p.repo); origins.add(p.origin);
    if (pin.name !== name || !pin.origin || p.origin !== pin.origin || (step.origin !== null && step.origin !== p.origin) ||
        !pin.repo || p.repo !== pin.repo || !p.repo.endsWith("/" + member.id) || !pin.url || p.url !== pin.url ||
        typeof pin.change !== "string" || !CHANGE_FILE_RE.test(pin.change) || p.change !== pin.change || p.branch !== step.branch || p.base !== base ||
        p.head !== head || p.branch_tip !== head || p.draft !== false || p.fork !== false || p.state === "closed")
      return hold(name + ": pull request changed");
    if (!Number.isSafeInteger(pin.app) || pin.app < 1 || p.trusted_app !== pin.app || p.strict !== true || p.merge_only !== true)
      return hold(name + ": unconfirmed merge rules or App");
    const matches = (ids: unknown) => {
      const a = ids as Partial<ProgramActIds> | null;
      return a?.goal === s.goal_sha256.slice(0, 16) && a.run === run && a.composite_sha256 === digest &&
        a.github_app_id === pin.app && a.repo === pin.repo;
    };
    const r = p.records[0], armed = r?.state === "armed", merged = r?.state === "merged", accepted = armed || merged || r?.state === "answered";
    if (p.records.unreadable !== 0 || p.records.length > 1 || (r && (next || r.intent !== null || r.targets.length || r.waits !== null ||
        r.repo !== p.repo || r.change !== p.change || r.pr_url !== pin.url || r.head !== head || r.branch !== step.branch || r.base !== base ||
        r.run_id !== run || !matches(r.ids) ||
        (!accepted && r.state !== "opened" && r.state !== "up_to_date") || r.armed_head !== (armed ? head : null) ||
        r.merged_by !== null || r.merge_commit !== (merged ? p.merge_commit : null))))
      return hold(name + ": conflicting or interrupted delivery");
    if (p.status_app !== (accepted ? pin.app : null) || (accepted && (!r || r.status_app_id !== pin.app || !r.done.includes(mayKey(r)))))
      return hold(name + ": the status does not match the signed App");
    const line = p.arms[0];
    if (p.arms.length !== (armed || merged ? 1 : 0) || (line && (!line.trusted || line.kind !== "deliver" || line.by !== null ||
        line.data["act"] !== "arm" || line.data["change"] !== p.change || line.data["head"] !== head ||
        !matches(line.data["ids"]) || !r || !approvedArm(line, r))))
      return hold(name + ": missing or conflicting merge request");
    if (p.state === "merged") {
      if ((!armed && !merged) || p.armed !== false || p.merged_by !== null || !p.merge_commit || p.base_tip !== p.merge_commit ||
          p.merge_commit === head || p.merge_commit === member.base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(p.merge_commit) ||
          p.parents.length !== 2 || p.parents[0] !== member.base || p.parents[1] !== head || !p.tree || p.tree !== p.head_tree)
        return hold(name + ": unexpected merge or moved target");
      if (merged) { commits.push(p.merge_commit); continue; }
    } else if (p.state !== "open" || merged || p.armed !== armed || p.merge_commit !== null || p.base_tip !== member.base)
      return hold(name + ": base or arm changed");
    next ??= { kind: !r ? "open" : !armed ? "resume" : p.state === "merged" ? "observe" : "wait", name, change: p.change, branch: step.branch, head, base, run };
  }
  return next ?? { kind: "complete", commits };
}

export const BY_PERSON = "by_person", AUTO_OVER = "auto_over";
/** Old unsigned entries about unrelated activity cannot decide delivery. A broken row could be a stop or an arm. */
export function deliveryJournal(record: string): { lines: ReadLine[]; complete: boolean } {
  const { lines, wellFormed } = readShipJournal(record);
  return { lines, complete: wellFormed && lines.every((l) => l.kind !== "deliver" || l.trusted) };
}

/** A missing file cannot erase a signed arm. A personal request being refused is not a cancellation. */
export function automaticRequests(lines: readonly ReadLine[]): Map<string, ReadLine> {
  const pending = new Map<string, ReadLine>();
  for (const l of lines) {
    const { act, change, about } = l.data;
    if (l.kind !== "deliver" || !l.trusted || typeof change !== "string") continue;
    if ((act === "arm_request" || act === "arm") && about == null) pending.set(change, l);
    if (act === "disarm" && (about == null || about === BY_PERSON || about === AUTO_OVER)) pending.delete(change);
  }
  return pending;
}

export function automaticArms(lines: readonly ReadLine[]): Set<string> {
  return new Set(automaticRequests(lines).keys());
}

/** A mutable local record cannot redefine a signed request as a manual merge. */
export function approvedArm(line: ReadLine, r: DeliveryRecord, act: "arm" | "arm_request" = "arm"): boolean {
  const d = line.data;
  if (!line.trusted || line.kind !== "deliver" || d["act"] !== act || d["change"] !== r.change ||
      !r.base || !r.branch || !r.repo || d["base"] !== r.base || d["branch"] !== r.branch || d["repo"] !== r.repo) return false;
  if (d["run_id"] !== r.run_id || d["trace_id"] !== r.trace_id || !isDeepStrictEqual(d["ids"], r.ids)) return false;
  if (line.by !== null || d["head"] !== r.head || d["receipt_pin"] !== r.receipt_pin || d["customer_pin"] !== r.customer_pin || d["customer_base"] !== r.customer_base) return false;
  return !!r.receipt_pin && !!r.customer_base && !!r.status_app_id &&
    d["status_app_id"] === r.status_app_id && JSON.stringify(d["targets"]) === JSON.stringify(r.targets);
}

export const UNREADABLE_DELIVERIES = "Some delivery records could not be read. Automatic merges may still be pending. Check the open pull requests on the code host and repair the records before continuing.";
export interface DeliveryHold {
  kind: "unreadable" | "cancellation" | "confirmation" | "approval";
  change: string | null;
  say: string;
}

function approvalProblem(row: DeliveryRecord, request: ReadLine | undefined, target?: string): DeliveryHold | null {
  const change = row.change;
  if (request?.data["act"] === "arm_request")
    return { kind: "confirmation", change, say: "The host merged before automatic merge confirmation was recorded. Review the pull request and the signed evidence before a separate deployment." };
  if (request ? !approvedArm(request, row) || (target !== undefined && !row.targets.includes(target)) : row.customer_pin || row.receipt_pin)
    return { kind: "approval", change, say: "The delivery record does not match the signed automatic merge. Review the original approval before deployment." };
  return null;
}

/** Local evidence only. A host can still merge during cancellation, and a signed
 * request is distinct from host confirmation. Neither can back a new approval.
 * Keep recovery, monitoring and rollback available while forward work waits. */
export function deliveryReview(recordDir: string, current?: DeliveryRecord, target?: string) {
  const journal = deliveryJournal(recordDir);
  const rows = recordsFrom(recordDir, journal);
  return { rows, hold: deliveryHold(rows, journal, current, target) };
}

function deliveryHold(rows: ReturnType<typeof readRecords>, journal: ReturnType<typeof deliveryJournal>, current?: DeliveryRecord, target?: string): DeliveryHold | null {
  if (rows.unreadable || !journal.complete) return { kind: "unreadable", change: null, say: UNREADABLE_DELIVERIES };
  const active = rows.filter(r => !ended(r));
  const cancelling = active.find(r => r.withdraw_status || r.intent?.act === "disarm");
  if (cancelling) return { kind: "cancellation", change: cancelling.change,
    say: "The code host has not confirmed cancellation. Check the pull request for a merge or an active auto-merge request." };
  const requests = automaticRequests(journal.lines);
  if (current && queueHold(journal.lines, current.change))
    return { kind: "confirmation", change: current.change, say: "The combined queue revision is unconfirmed. Review it on the host." };
  if (current) {
    const problem = approvalProblem(current, requests.get(current.change), target);
    if (problem) return problem;
  }
  for (const r of active) {
    const request = requests.get(r.change);
    if (queueHold(journal.lines, r.change)) return { kind: "confirmation", change: r.change,
      say: "The combined queue revision is unconfirmed. Review it on the host." };
    if (r.intent?.act === "arm" || r.intent?.act === "post_answer") return { kind: "confirmation", change: r.change,
      say: "Loki is waiting for the code host to confirm the request. Check the pull request before retrying." };
    if (r.intent?.act === "deploy_production" && !(current?.change === r.change && current.intent?.key === r.intent.key))
      return { kind: "confirmation", change: r.change, say: "Production delivery is awaiting confirmation. Check the deployment history before starting another release." };
    if (["merged", "preview", "staging", "waiting_for_yes"].includes(r.state)) {
      const problem = approvalProblem(r, request);
      if (problem) return problem;
    }
  }
  return null;
}

export function readRecords(recordDir: string): DeliveryRecord[] & { unreadable: number } {
  return recordsFrom(recordDir, deliveryJournal(recordDir));
}

function recordsFrom(recordDir: string, journal: ReturnType<typeof deliveryJournal>): ReturnType<typeof readRecords> {
  const dir = join(recordDir, "deliver");
  const out = Object.assign([] as DeliveryRecord[], { unreadable: 0 });
  let names: string[] = [];
  try {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error("not a delivery directory");
    if (info) names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    out.unreadable++;
    return out;
  }
  if (!journal.complete) out.unreadable++;
  const missing = automaticArms(journal.lines);
  const requests = new Map<string, QueueRequest>(), terminals = new Map<string, ReadLine>();
  for (const l of journal.lines) {
    if (l.kind !== "deliver" || typeof l.data.change !== "string") continue;
    if (l.data.act === "queue_hold" || l.data.act === "queue_request") missing.add(l.data.change);
    if (l.data.act === "queue_request" && l.trusted) requests.set(l.data.change, l.data.queue as QueueRequest);
    if (l.data.act === "queue_terminal" && l.trusted) terminals.set(l.data.change, l);
  }
  for (const name of names) {
    missing.delete(name.slice(0, -5)); // a damaged file is counted below
    try {
      const file = join(dir, name);
      if (!lstatSync(file).isFile()) throw new Error("not a delivery file");
      const r = JSON.parse(readFileSync(file, "utf8")) as DeliveryRecord;
      const whole = r.v === 1 && typeof r.change === "string" && CHANGE_FILE_RE.test(r.change) && typeof r.opened_at === "string" &&
        typeof r.pr_url === "string" && (r.armed_head === null || typeof r.armed_head === "string") &&
        (r.intent === null || typeof r.intent?.act === "string") &&
        `${r.change}.json` === name && (DELIVER_STATES as readonly string[]).includes(r.state) && Array.isArray(r.steps) && Array.isArray(r.done) && Array.isArray(r.targets);
      if (!whole) throw new Error("not a delivery record");
      // The signed request precedes dispatch and can outlive an older JSON
      // record. A stale file cannot hide a pending request or declare it over.
      const q = requests.get(r.change);
      if (q?.github) {
        if (q.repo !== r.repo || q.change !== r.change || q.head !== r.head || q.base !== r.base ||
            (r.queue_request && (r.queue_request.request !== q.request ||
              !isDeepStrictEqual(r.queue_request.github, q.github) ||
              (r.queue_request.entry && r.queue_request.entry !== q.entry) ||
              (r.queue_request.group && r.queue_request.group !== q.group) ||
              (r.queue_request.final && r.queue_request.final !== q.final)))) throw new Error("queue request differs");
        r.queue_request = q;
        const terminal = terminals.get(r.change);
        const confirmed = terminal && terminal.commit === q.head && terminal.data.repo === q.repo &&
          terminal.data.request === q.request && terminal.data.pull === q.github.pull &&
          (terminal.data.state === "closed" || terminal.data.state === "merged" ||
            (terminal.data.state === "removed" && !!q.entry && terminal.data.entry === q.entry &&
             terminal.data.base === q.base && terminal.data.tip === q.github.tip && terminal.data.group === (q.group ?? null)));
        if (!ended(r) && (confirmed || queueHold(journal.lines, r.change))) r.withdraw_status = true;
        if (ended(r) && !q.final && !confirmed) {
          r.state = "waiting_for_merge";
          r.ended_at = null;
          r.withdraw_status = true;
        }
      } else if (r.queue_request?.github) throw new Error("missing signed queue request");
      out.push(r);
    } catch {
      out.unreadable += 1;
    }
  }
  out.unreadable += missing.size;
  return out;
}

export function writeRecord(recordDir: string, r: DeliveryRecord, mode: "create" | "update" = "update"): void {
  if (!CHANGE_FILE_RE.test(r.change)) throw new Error("this change id cannot name a file");
  const dir = join(recordDir, "deliver");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${r.change}.json`), text = `${JSON.stringify(r, null, 2)}\n`;
  if (mode === "update") writeAtomic(file, text);
  else if (!createExclusive(file, text)) throw new Error("A delivery record appeared during discovery. Review the change before retrying.");
}

const UNDO_OF_STATE: Partial<Record<DeliverStateName, DeliverUndo>> = { armed: "disarm", merged: "revert", preview: "take_back_preview", staging: "take_back_staging", live: "take_back_production" };
const DAY_MS = 86_400_000;
const OFF = "Delivery is off for this repository.";
const CLOSED = "The pull request was closed, so Loki stopped.";
const TAKING_BACK = "A journey fails on what is live, so Loki takes this change back and proposes a revert.";
const REVERT_OPEN = "Loki opened a pull request that reverts the change.";
/** Kept as a line of its own, so a reader of the record can tell this hold from another. */
export const LIVE_FAILS = "Something people do with the app fails on what is live.";
/** What a person can press to take this change out of production, or null. */
export const pressable = (r: DeliveryRecord): number | null => r.steps.findLast((s) => undoOf(r, s.n) === "take_back_production")?.n ?? null;
const PRESS = " To take this change back: ";
const pressSay = (r: DeliveryRecord): string => {
  const n = pressable(r);
  return n === null ? "" : `${PRESS}loki deliver undo ${r.change} ${n} --by NAME`;
};
/** Begins the sentence of a take-back that a target or the code host refused for good. */
export const NOT_ALL_BACK = "Loki could not take all of this change back, so a person looks:";
/** The change was to be taken back and part of it could not be. */
export const notAllBack = (x: { state: string; say: string | null }): boolean => x.state === "stopped" && x.say?.startsWith(NOT_ALL_BACK) === true;
const notBack = (r: DeliveryRecord): string | null => {
  const failed = r.steps.filter((s) => !s.ok && (s.act === "take_back" || s.act === "revert")).map((s) => s.say);
  if (r.recovery?.ok === false) failed.push("The customer journeys could not be confirmed after rollback. Check the restored builds before resuming delivery.");
  return failed.length ? `${NOT_ALL_BACK} ${failed.join(" ")}` : null;
};
const HALF = "Loki had begun to take this change back and did not finish, so a person looks.";
/** An act was cut off and nobody has said how it ended, so a step while off has something to tell. */
export const owesAnEnd = (r: DeliveryRecord): boolean => !ended(r) && r.intent !== null && !r.intent.press;
/** What a person is asked while a journey fails on what is live: since when, what fails on which build, and the step whose undo takes this change back. Null when nothing fails. */
export const liveFails = (r: DeliveryRecord): { at: string; say: string; step: number | null } | null =>
  (r.state === "watching" || (r.state === "waiting_for_yes" && placedOn(r, "production").length > 0)) && r.fails_since && r.waits?.startsWith(LIVE_FAILS) ? { at: r.fails_since, say: r.waits.split(PRESS)[0]!, step: pressable(r) } : null;

/** Keeps the record; the sentence goes to the pull request only when it changed and delivery still reads as on. */
async function keep(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  deps.save(r);
  const sentence = stateSay(r);
  if (sentence !== before && deps.state().on) await deps.tell(r, sentence);
  return r;
}

async function hold(r: DeliveryRecord, deps: DeliverDeps, before: string, why: string | null): Promise<DeliveryRecord> {
  r.waits = why;
  return keep(r, deps, before);
}

/** Asked again right before anything goes on unattended. With a place, also whether the build could be taken back from it. */
function atLast(r: DeliveryRecord, deps: DeliverDeps, place?: { environment: Environment; target: string; commit: string }, attended = false) {
  if (place && deps.there(place.environment, place.target, place.commit) === true) return { hold: null, person: false };
  // A named yes is a person deciding this deploy now: it takes on who owns the paths and the way back. The spend hold stays.
  // Owners are asked up to the merge and for unattended production: preview and staging have no named yes that could clear that hold.
  const owners = !attended && (!place || place.environment === "production");
  return lastMoment({ spend: deps.state(),
    ...(owners && r.owners_pin && deps.ownersMoved ? { owners: deps.ownersMoved(r) } : {}),
    recovery: place && !attended ? deps.recovery?.(r, place.environment, place.target, place.commit) ?? null : null });
}

/** One transition or one act, written down as a step. */
async function move(r: DeliveryRecord, deps: DeliverDeps, before: string, to: DeliverStateName, o: { act?: DeliverAct; by?: string | null; ok?: boolean; waits?: string | null; undo?: DeliverUndo | null; /** the words of this step, when the record says something wider */ say?: string } = {}): Promise<DeliveryRecord> {
  const changed = r.state !== to;
  const at = deps.now().toISOString();
  r.state = to;
  r.waits = o.waits ?? null;
  if (ended(r)) r.ended_at = at;
  const undo = o.undo !== undefined ? o.undo : changed ? (UNDO_OF_STATE[to] ?? null) : null;
  const unmeasured = o.act === "arm" || o.act?.startsWith("deploy_") ? costNote(deps.state()) : null;
  const s: DeliverStep = { n: r.steps.length + 1, at, state: to, act: o.act ?? null, by: o.by ?? null, say: o.say ?? (to === "waiting_for_merge" && r.steps.at(-1)?.say === stateSay(r) ? SENTENCE.waiting_for_merge : stateSay(r)) + (unmeasured ? " " + unmeasured : ""), ok: o.ok ?? true, undo, undone: false, ids: r.ids, trace_id: r.trace_id };
  r.steps.push(s);
  if (s.ok && s.act === "arm") deps.confirmArm?.(r);
  deps.save(r);
  deps.emit(r, s);
  return keep(r, deps, before);
}

/** The one way an outside act is done. null: delivery reads as off, nothing was done. An unsure result keeps the intent, so the act is never repeated. */
async function outside<T>(r: DeliveryRecord, deps: DeliverDeps, act: DeliverAct, key: string, run: (intent: DeliverIntent) => Promise<R<T>> | R<T>, evenOff = false): Promise<R<T> | null> {
  if (!evenOff && !deps.state().on) return null;
  r.intent = { key, act, at: deps.now().toISOString(), ...(act.startsWith("deploy_") ? { attempt: randomUUID() } : {}) };
  deps.save(r);
  const res = await run(r.intent);
  if (res.ok) r.done.push(key);
  if (res.ok || !res.unsure) r.intent = null;
  return res;
}

type Place = { environment: Environment; target: string };
type End = { end: "done"; place?: Place; by?: string | null; deploy?: string } | { end: "not" } | { end: "unknown"; why: string };
/** How an act that was cut off ended, read with no outside act: only the signed record says where a build is, and only the host whether a revert is open. */
async function readEnd(r: DeliveryRecord, deps: DeliverDeps, intent: DeliverIntent, unknown: string): Promise<End> {
  if (intent.act === "revert") {
    const open = await deps.reverted(r);
    if (!open.ok) return { end: "unknown", why: open.reason };
    return { end: open.value === null ? "not" : "done" };
  }
  const commit = r.merge_commit;
  const environments: Environment[] = ["preview", "staging", "production"];
  const places = environments.flatMap((environment) => r.targets.map((target) => ({ environment, target })));
  if (intent.act === "take_back") {
    const back = places.find((p) => intent.key === `take_back:${p.environment}:${p.target}:${commit}`);
    if (back && deps.reversal) {
      const status = deps.reversal(r, back);
      if (status === "done" && deps.ownersCurrent && !await deps.ownersCurrent(r)) return { end: "unknown", why: unknown };
      return status === "unknown" ? { end: "unknown", why: unknown } : { end: status, place: back };
    }
    const there = back === undefined || commit === null ? null : deps.there(back.environment, back.target, commit);
    if (there === null) return { end: "unknown", why: unknown };
    return there ? { end: "not" } : { end: "done", place: back };
  }
  const put = places.find((p) => intent.key === `deploy_${p.environment}:${p.target}:${commit}`);
  // Batch visibility can include a newer build. It cannot establish who installed it.
  const installation = put && commit && intent.act === `deploy_${put.environment}` && intent.attempt &&
    await deps.installed?.(put.environment, put.target, commit, intent.attempt);
  if (!installation) return { end: "unknown", why: unknown };
  return { end: "done", place: put, by: installation.by, deploy: installation.deploy };
}

/** An act was cut off and delivery is off: what happened is read and written down, and nothing is done. Returns what the stop says after OFF.
 *  The intent stays while the end is not known. */
async function toldWhenOff(r: DeliveryRecord, deps: DeliverDeps, before: string, intent: DeliverIntent): Promise<string> {
  const unknown = endUnknown(intent.act);
  if (intent.act === "answer" && r.waits !== unknown) deps.spent(null, `answer on change ${r.change}`); // said once: it may have cost something
  const seen = await readEnd(r, deps, intent, unknown);
  if (seen.end === "unknown") return ` ${unknown}${pressSay(r)}`;
  r.intent = null;
  const back = intent.act === "take_back" || intent.act === "revert";
  let tail = back ? ` ${HALF}` : "";
  if (seen.end === "done") {
    r.done.push(intent.key);
    const place = seen.place;
    let by: string | null = null;
    let undo: DeliverUndo | null = null;
    let say = REVERT_OPEN;
    if (intent.act === "take_back") say = `Loki took the build back from ${place!.environment} of ${place!.target}.`;
    else if (intent.act !== "revert") {
      markRehearsal(r, deps, place!);
      say = rehearsalOnly(r) ? `The ${place!.environment} rehearsal passed on ${place!.target}.` : `This change is in ${place!.environment} of ${place!.target}.`;
      undo = `take_back_${place!.environment}`;
      tail = ` ${say}`;
      if (place!.environment === "production") {
        by = seen.by ?? null;
        retainProductionAttempt(r, place!.target, intent.attempt, seen.deploy);
        markFirstLive(r, deps);
      }
    }
    await move(r, deps, before, r.state, { act: intent.act, by, undo, say });
  }
  return `${tail}${pressSay(r)}`;
}

/** Puts a no over a posted yes. Null when there was none or the host took the no; else why not, and the record keeps the withdrawal to try again. */
async function takeBackYes(r: DeliveryRecord, deps: DeliverDeps): Promise<string | null> {
  const head = r.armed_head ?? r.head;
  if (!deps.withdrawStatus || head === null || !postedYes(r)) return null;
  r.withdraw_status = true;
  r.withdraw_reason ??= OFF;
  r.done = r.done.filter(k => k !== mayKey(r));
  deps.save(r);
  const status = await hostRead(() => deps.withdrawStatus!(head));
  if (!status.ok) return status.reason;
  delete r.withdraw_status;
  delete r.withdraw_reason;
  return null;
}

/** Delivery reads as off: an act that was cut off is told as it ended, an armed merge is disarmed and a posted yes taken back (the acts done while off), then the record stops. */
async function switchedOff(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  if (r.intent?.act === "pause") {
    r.intent = null;
    const end = notBack(r);
    return move(r, deps, before, end ? "stopped" : "taken_back", { act: "pause", waits: end });
  }
  const open = r.intent;
  const tail = open && !open.press && open.act !== "arm" && open.act !== "disarm" ? await toldWhenOff(r, deps, before, open) : "";
  if (!mayBeArmed(r)) {
    const kept = await takeBackYes(r, deps);
    return kept === null ? move(r, deps, before, "stopped", { waits: `${OFF}${tail}` }) : hold(r, deps, before, kept);
  }
  r.armed_head ??= r.head; // an arm whose end is not known counts as armed until the host says otherwise
  const key = `off:disarm:${r.armed_head}:${r.steps.length}`;
  const res = await outside(r, deps, "disarm", key, () => deps.disarm(r), true);
  // A successful cancellation response can also mean the host already merged.
  const seen = await hostRead(() => deps.look(r));
  if (!seen.ok || (seen.value.state === "open" && seen.value.armed)) {
    // A later switch-on cannot replace a cancellation that the host has not confirmed.
    r.intent ??= { act: "disarm", key, at: deps.now().toISOString() };
    return hold(r, deps, before, res && !res.ok ? res.reason : "The host has not confirmed cancellation of the merge.");
  }
  r.intent = null;
  if (seen.value.state === "merged")
    return merged(r, deps, before, seen.value, `${OFF}${tail} The code host had already merged this change.`);
  const kept = await takeBackYes(r, deps);
  r.armed_head = null;
  if (kept !== null) return hold(r, deps, before, kept);
  return move(r, deps, before, "stopped", { act: "disarm", waits: `${OFF}${tail}` });
}

/** Both an explicit refusal and a rejected host read must reach the disarm path. */
async function hostRead<T>(read: () => Promise<R<T>>): Promise<R<T>> {
  try { return await read(); }
  catch { return { ok: false, reason: "The code host did not answer. The merge cannot be confirmed.", retryable: true }; }
}

/** Said of an act whose end nothing shows. */
export const endUnknown = (act: DeliverAct): string => `An act was started and its end is not known: ${act.replace(/_/g, " ")}. A person looks.`;
/** A process died inside an act: it is done again only when a look shows that it did not happen. */
async function afterKill(r: DeliveryRecord, deps: DeliverDeps, before: string, intent: DeliverIntent): Promise<DeliveryRecord> {
  const unknown = endUnknown(intent.act);
  if (intent.act !== "answer" && intent.act !== "post_answer" && intent.act !== "arm" && intent.act !== "disarm") return afterMerge(r, deps, before, intent, unknown);
  const was = r.armed_head;
  if (intent.act === "arm") r.armed_head = r.head;
  const seen = await hostRead(() => deps.look(r));
  if (intent.act === "arm" && (!seen.ok || (seen.value.state === "open" && seen.value.armed))) {
    // The reply was lost. Recheck the same head and rules before recording an arm, including when the head is unreadable.
    r.intent = null;
    if (seen.ok) r.done.push(intent.key);
    return awaitMerge(r, deps, before, seen);
  }
  if (!seen.ok) return hold(r, deps, before, seen.reason);
  const v = seen.value;
  const moved = v.head !== null && v.head !== r.head;
  if (intent.act === "arm" && v.state === "open" && !v.armed && deps.withdrawStatus && r.done.includes(mayKey(r)))
    return hostReleased(r, deps, before);
  if (v.state !== "open") {
    r.intent = null;
    if (v.state === "merged") return merged(r, deps, before, v,
      intent.act === "disarm" ? "The host merged during cancellation. Deployment stopped for review." : undefined);
    r.armed_head = null;
    return move(r, deps, before, "stopped", { waits: CLOSED });
  }
  if (intent.act === "arm") r.armed_head = was;
  if (intent.act === "answer" && moved) {
    r.done.push(intent.key);
    r.intent = null;
    r.head = v.head;
    r.answers += 1;
    deps.spent(null, `answer on change ${r.change}`); // the run was cut off, so nobody measured it
    return move(r, deps, before, "answering", { act: "answer" });
  }
  if (intent.act === "disarm") {
    if (v.armed) {
      if (intent.key.startsWith("off:disarm:")) return switchedOff(r, deps, before);
      // delivery is on: the cancellation did not take, so it is asked again and the change stays watched
      r.intent = null;
      r.armed_head ??= r.head;
      const held = await disarmed(r, deps, before);
      if (held) return held;
      // as when delivery is off: a cancellation that answered well can also mean the host had already merged
      const again = await hostRead(() => deps.look(r));
      if (again.ok && again.value.state === "merged") return merged(r, deps, before, again.value, "The host merged during cancellation. Deployment stopped for review.");
      if (!again.ok || (again.value.state === "open" && again.value.armed)) {
        r.armed_head = r.head;
        r.intent = { ...intent };
        return hold(r, deps, before, again.ok ? "The host has not confirmed cancellation of the merge." : again.reason);
      }
      return move(r, deps, before, "opened", { act: "disarm" });
    }
    r.intent = null;
    if (!r.done.includes(intent.key)) r.done.push(intent.key);
    r.armed_head = null;
    return move(r, deps, before, intent.key.startsWith("off:disarm:") ? "stopped" : "opened", { act: "disarm" });
  }
  if (!moved) {
    if (intent.act === "answer" && r.waits !== unknown) deps.spent(null, `answer on change ${r.change}`); // said once: it may have cost something
    return hold(r, deps, before, unknown);
  }
  r.intent = null;
  r.head = v.head;
  return move(r, deps, before, "opened");
}

/** The same after the merge: only the signed record says where a build is, and only the host whether a revert is open. A part of a take-back counts as done when the look
 *  shows it; when it shows that nothing happened the part is done again, and when it shows neither, the record holds. */
async function afterMerge(r: DeliveryRecord, deps: DeliverDeps, before: string, intent: DeliverIntent, unknown: string): Promise<DeliveryRecord> {
  if (intent.act === "take_kind_back" || intent.act === "pause") {
    r.intent = null; // written on this machine, and the same line twice changes nothing
    return takeItBack(r, deps, before);
  }
  const seen = await readEnd(r, deps, intent, unknown);
  if (seen.end === "unknown") return hold(r, deps, before, seen.why);
  r.intent = null;
  if (intent.act === "revert") {
    if (seen.end === "not") return takeItBack(r, deps, before);
    r.done.push(intent.key);
    return move(r, deps, before, "watching", { act: "revert", waits: TAKING_BACK, say: REVERT_OPEN });
  }
  if (intent.act === "take_back") {
    if (seen.end === "not") return watching(r, deps, before); // it did not happen: a take-back with a part done goes on, and one with none done is judged again
    r.done.push(intent.key);
    return move(r, deps, before, "watching", { act: "take_back", waits: TAKING_BACK });
  }
  if (seen.end !== "done" || !seen.place) return hold(r, deps, before, unknown);
  const put = seen.place;
  r.done.push(intent.key);
  markRehearsal(r, deps, put);
  if (put.environment !== "production") return placed(r, deps, before, put.environment, intent.act);
  retainProductionAttempt(r, put.target, intent.attempt, seen.deploy);
  return productionArrived(r, deps, before, seen.by ?? null);
}

async function merged(r: DeliveryRecord, deps: DeliverDeps, before: string, v: { merge_commit: string | null; merged_by: string | null }, stop?: string): Promise<DeliveryRecord> {
  r.merge_commit = v.merge_commit;
  r.merged_by = v.merged_by;
  r.merged_at = deps.now().toISOString();
  r.armed_head = null;
  // Save the observed commit and the cancellation together. A restart must
  // never see a deployable intermediate record while turning delivery off.
  if (stop) return move(r, deps, before, "stopped", { waits: stop, by: v.merged_by, undo: v.merge_commit ? "revert" : null });
  return move(r, deps, before, "merged", { by: v.merged_by });
}

const HOST_DISARMED = "The merge was disarmed on the code host, so a person merges this change.";
/** A person disarmed this commit on the code host: Loki does not arm it again. A new commit is a new question. */
const offKey = (r: DeliveryRecord): string => `host_disarmed:${r.head}`;
/** The answer holds for one commit going into one branch. */
export const mayKey = (r: DeliveryRecord): string => `may:${r.base}:${r.head}`;
type Seen = Extract<Awaited<ReturnType<DeliverDeps["look"]>>, { ok: true }>["value"];
/** Disarms a merge that is armed. Null: nothing is armed any more; else the record as it holds. */
async function disarmed(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord | null> {
  if (r.armed_head === null) return null;
  const res = await outside(r, deps, "disarm", `disarm:${r.armed_head}:${r.steps.length}`, () => deps.disarm(r));
  if (!res) return r;
  if (!res.ok) return hold(r, deps, before, res.reason);
  r.armed_head = null;
  return null;
}
/** A yes is good for the moment it was given: the kind may have been taken back since, a hold added, a journey changed. So it is asked again before the merge is
 *  armed and on each look while it is armed. A no ends the yes and disarms. An answer that cannot be read is no yes: it disarms too, and is asked again. */
async function mayStill(r: DeliveryRecord, deps: DeliverDeps, before: string, head: string): Promise<DeliveryRecord | null> {
  if (!deps.state().on) return r;
  const armed = r.armed_head !== null;
  let res: Awaited<ReturnType<DeliverDeps["mergeAnswer"]>>;
  try {
    res = await deps.mergeAnswer(r, head);
  } catch {
    res = { ok: false, reason: "Whether this change may merge without a reviewer could not be read.", retryable: true };
  }
  if (res.ok && res.value.may) return null;
  if (!res.ok && r.withdraw_status) return withdrawPending(r, deps, before, res.reason);
  if (res.ok) r.done = r.done.filter((k) => k !== mayKey(r));
  const over = await disarmed(r, deps, before);
  if (over) return over;
  const why = res.ok ? (res.value.reasons[0] ?? "A person merges this change.") : res.reason;
  if (!res.ok && r.state === "waiting_for_merge") return keep(r, deps, before);
  if (!res.ok && !armed) return hold(r, deps, before, why);
  return move(r, deps, before, res.ok ? "waiting_for_merge" : "answered", { waits: why, ...(armed ? { act: "disarm" as const } : {}) });
}
/** The host is asked first, for as long as a change is not merged. A change that merged, closed, moved, went red or got a remark is not what was checked, so it
 *  goes back to the start, disarmed. */
async function lookFirst(r: DeliveryRecord, deps: DeliverDeps, before: string, recovered?: Awaited<ReturnType<DeliverDeps["look"]>>): Promise<{ over: DeliveryRecord } | { v: Seen }> {
  const seen = recovered ?? await hostRead(() => deps.look(r));
  if (!seen.ok) {
    if (deps.withdrawStatus && r.done.includes(mayKey(r)))
      return { over: await withdrawPending(r, deps, before, seen.reason) };
    if (r.armed_head === null) return { over: await hold(r, deps, before, seen.reason) };
    const over = await disarmed(r, deps, before);
    return { over: over ?? await move(r, deps, before, "answered", { act: "disarm", waits: seen.reason }) };
  }
  const v = seen.value;
  if (v.state === "merged") return { over: await merged(r, deps, before, v) };
  if (v.state === "closed") {
    r.armed_head = null;
    return { over: await move(r, deps, before, "stopped", { waits: CLOSED }) };
  }
  // a branch that is only behind is brought up to date when Loki may merge it, not while a person has to
  const stale = v.behind && r.state !== "waiting_for_merge" && r.done.includes(mayKey(r));
  if (v.head !== null && v.head === r.head && (v.base ?? r.base) === r.base && v.checks !== "red" && v.open_remarks === 0 && !stale) return { v };
  // Withdraw on the previously approved commit before replacing the head or base.
  if (deps.withdrawStatus && r.done.includes(mayKey(r))) {
    const why = v.head !== r.head || (v.base ?? r.base) !== r.base
      ? "The pull request head or target changed. Review the new revision on the host."
      : "The branch, checks or review changed. Check the latest pull request before merging.";
    return { over: await withdrawPending(r, deps, before, why) };
  }
  const armed = r.armed_head !== null;
  const over = await disarmed(r, deps, before);
  if (over) return { over };
  r.done = r.done.filter((k) => k !== mayKey(r));
  r.head = v.head;
  r.base = v.base ?? r.base;
  return { over: await move(r, deps, before, "opened", armed ? { act: "disarm" } : {}) };
}

/** An answer that does not finish is tried this often for one state of a pull request, then a person looks. */
export const ANSWER_TRIES = 3;
const TRIES_AGAIN = `Loki's answer did not finish. Loki tries again, ${ANSWER_TRIES} times in all while this pull request stays as it is.`;
const TRIED = `Loki tried ${ANSWER_TRIES} times to answer and did not finish, so it starts no new run until this pull request changes. A person looks at what is left.`;
async function working(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const seen = await hostRead(() => deps.look(r));
  if (!seen.ok) return hold(r, deps, before, seen.reason);
  const v = seen.value;
  if (v.state === "closed") return move(r, deps, before, "stopped", { waits: CLOSED });
  if (v.state === "merged") return merged(r, deps, before, v);
  r.head = v.head;
  r.base = v.base ?? r.base;
  if (r.head === null) return hold(r, deps, before, "The latest commit of this change could not be read.");
  if (v.checks !== "red" && v.open_remarks === 0 && !v.behind) return move(r, deps, before, "up_to_date");
  const st = deps.state();
  if (st.limit_usd !== null && st.spent_usd >= st.limit_usd) return hold(r, deps, before, "The money limit you set is reached, so Loki starts no new run here.");
  if (st.limit_usd !== null && st.unmeasured) return hold(r, deps, before, "The cost of an earlier run could not be measured, so Loki cannot tell whether your money limit is reached and starts no new run here.");
  const key = `answer:${r.head}:${v.checks}:${v.open_remarks}:${v.behind}`;
  if (r.done.includes(key)) return hold(r, deps, before, (r.tries?.[key] ?? 0) >= ANSWER_TRIES ? TRIED : "Loki answered what it could. A person looks at what is left.");
  const res = await outside(r, deps, "answer", key, () => deps.answer(r));
  if (!res) return r;
  if (!res.ok) return hold(r, deps, before, res.reason);
  const usd = res.value.usd;
  if (usd !== 0) deps.spent(usd, `answer on change ${r.change}`);
  r.spent_usd += usd ?? 0;
  if (res.value.unfinished) {
    const n = (r.tries?.[key] ?? 0) + (res.value.unfinished.tried ? 1 : 0);
    r.tries = { ...Object.fromEntries(Object.entries(r.tries ?? {}).filter(([k]) => k.startsWith(`answer:${r.head}:`))), [key]: n };
    if (n >= ANSWER_TRIES) return hold(r, deps, before, TRIED);
    r.done = r.done.filter((k) => k !== key);
    return hold(r, deps, before, TRIES_AGAIN);
  }
  r.head = res.value.head ?? r.head;
  r.answers += 1;
  return move(r, deps, before, "answering", { act: "answer" });
}

async function checkIt(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const first = await lookFirst(r, deps, before);
  if ("over" in first) return first.over;
  const head = r.head;
  if (head === null) return hold(r, deps, before, "The latest commit of this change could not be read.");
  // When the forge wins the race against ingestion, a previous release
  // with the same tree must not approve a new branch before its run arrives.
  const expected = !r.ids.run && r.run_id?.startsWith("e10-") && r.branch === "loki/" + r.run_id ? r.run_id : undefined;
  const seal = await deps.sealed(head, expected);
  if (!seal.ok) return hold(r, deps, before, seal.reason);
  if (!seal.value.verified) return hold(r, deps, before, seal.value.why ?? "This build is not verified.");
  // A remote receipt can arrive after discovery. Only its exact signed head
  // may fill in the missing identity. Never relabel an existing change.
  const queued = seal.value.queue;
  if (queued && r.run_id === queued.run && !r.trace_id && !r.ids.work && (!r.ids.run || r.ids.run === queued.run)) {
    r.trace_id = queued.trace;
    r.ids = { ...r.ids, run: queued.run, work: queued.work };
  }
  const journeys = await deps.journeys(head);
  if (!journeys.ok) return hold(r, deps, before, journeys.reason);
  const pin = deps.ownersPin?.(r, head);
  if (pin === null) return hold(r, deps, before, "The owners of the changed paths could not be read.");
  if (pin) r.owners_pin = pin;
  const res = await outside(r, deps, "post_answer", `post_answer:${head}:${r.answers}:${r.steps.length}`, () => deps.mergeAnswer(r, head));
  if (!res) return r;
  if (!res.ok && r.recheck_host && r.withdraw_status) return withdrawPending(r, deps, before, res.reason);
  if (!res.ok) return hold(r, deps, before, res.reason);
  r.category = res.value.category;
  const may = res.value.may && journeys.value.may;
  r.done = r.done.filter((k) => k !== mayKey(r));
  if (may && res.value.receipt_pin) r.receipt_pin = res.value.receipt_pin;
  else delete r.receipt_pin;
  if (may && res.value.status_app_id) r.status_app_id = res.value.status_app_id;
  else delete r.status_app_id;
  if (may && res.value.queue_approval) r.queue_approval = res.value.queue_approval;
  else delete r.queue_approval;
  if (may && res.value.customer_base) {
    if (res.value.customer_pin) r.customer_pin = res.value.customer_pin;
    else delete r.customer_pin;
    r.customer_base = res.value.customer_base;
  } else {
    delete r.customer_pin;
    delete r.customer_base;
  }
  if (may) r.done.push(mayKey(r));
  const why = may ? null : (res.value.reasons[0] ?? journeys.value.reasons[0] ?? "A person merges this change.");
  return move(r, deps, before, "answered", { act: "post_answer", waits: why });
}

/** The code host can change its rules after accepting an arm. A lost or revoked rule must stop that arm too. */
async function rulesStill(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord | null> {
  const rules = await hostRead(() => deps.rules(r));
  if (rules.ok && rules.value.requires_status && rules.value.auto_merge) return null;
  if (deps.withdrawStatus && r.done.includes(mayKey(r)))
    return withdrawPending(r, deps, before, rules.ok ? rules.value.say : rules.reason);
  const armed = r.armed_head !== null;
  const over = await disarmed(r, deps, before);
  if (over) return over;
  if (!armed && !rules.ok && !rules.unsupported) return hold(r, deps, before, rules.reason);
  return move(r, deps, before, rules.ok || rules.unsupported ? "waiting_for_merge" : "answered", {
    waits: rules.ok ? rules.value.say : rules.reason, ...(armed ? { act: "disarm" as const } : {}),
  });
}

/** An intent with an unknown outcome is lookup-only. No missing or stale
 * host response can authorize another submission or a deployment. */
async function queueStep(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const host = deps.rehearsalQueue;
  const wait = "Confirm this queue request and its final branch revision before delivery.";
  if (!host || host.system !== "stand-in" || !r.head || !/^[a-f0-9]{40}$/.test(r.head) || !deps.state().on || !host.authorized(r) ||
      !r.done.includes(mayKey(r))) return hold(r, deps, before, wait);
  const request: QueueRequest = { repo: r.repo, change: r.change, head: r.head, base: r.base, request: randomUUID() };
  const prior = queueJournal(host.recordDir, request);
  if (prior && (prior.head !== r.head || prior.base !== r.base || prior.repo !== r.repo || prior.change !== r.change ||
      (r.queue_request && r.queue_request.request !== prior.request))) return hold(r, deps, before, wait);
  if (!prior) {
    if (r.queue_request || r.intent || r.state !== "answered" || !deps.mergeTurn(r)) return hold(r, deps, before, wait);
    const current = await hostRead(() => deps.look(r));
    if (!current.ok || current.value.state !== "open" || current.value.head !== r.head || current.value.base !== r.base ||
        current.value.behind || current.value.open_remarks || current.value.checks !== "green" || current.value.armed ||
        !host.authorized(r) || !deps.state().on) return hold(r, deps, before, wait);
    const last = atLast(r, deps);
    if (last.hold) return hold(r, deps, before, last.hold);
    const won = withGate(join(host.recordDir, "queue-request.gate"), () => {
      if (queueJournal(host.recordDir, request)) return false;
      queueJournal(host.recordDir, request, true);
      return true;
    });
    if (!won) return hold(r, deps, before, wait);
    r.queue_request = request;
    deps.save(r);
    try { await host.submit(structuredClone(request)); }
    catch { return hold(r, deps, before, wait); }
  }
  const pinned = prior ?? request;
  r.queue_request = pinned;
  const observed = await host.lookup(structuredClone(pinned)).catch(() => null);
  if (!observed || !host.authorized(r) || !deps.state().on ||
      observed.request !== pinned.request || observed.repo !== r.repo || observed.base !== r.base ||
      observed.head !== r.head || observed.change !== r.change || typeof observed.entry !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(observed.entry) || typeof observed.group !== "string" ||
      !/^[a-f0-9]{40}$/.test(observed.group) || (pinned.entry && (pinned.entry !== observed.entry || pinned.group !== observed.group)))
    return hold(r, deps, before, wait);
  if (!pinned.entry) {
    r.queue_request = { ...pinned, entry: observed.entry, group: observed.group };
    withGate(join(host.recordDir, "queue-request.gate"), () => queueJournal(host.recordDir, r.queue_request!, true));
    deps.save(r);
  }
  if (!observed.final || !/^[a-f0-9]{40}$/.test(observed.final) || observed.branch_tip !== observed.final ||
      (pinned.final && pinned.final !== observed.final)) return hold(r, deps, before, wait);
  const seen = await hostRead(() => deps.look(r));
  if (!seen.ok || seen.value.state !== "merged" || seen.value.head !== r.head || seen.value.base !== r.base ||
      seen.value.merge_commit !== observed.final || !host.authorized(r) || !deps.state().on) return hold(r, deps, before, wait);
  if (!pinned.final) {
    r.queue_request = { ...r.queue_request, final: observed.final };
    withGate(join(host.recordDir, "queue-request.gate"), () => queueJournal(host.recordDir, r.queue_request!, true));
  }
  if (r.state !== "merged") return merged(r, deps, before, seen.value);
  if (r.merge_commit !== observed.final) return hold(r, deps, before, wait);
  const seal = await deps.sealed(observed.final);
  if (!seal.ok || !seal.value.verified || !host.authorized(r) || !deps.state().on || !r.targets.length)
    return hold(r, deps, before, wait);
  return deployTo(r, deps, before, "preview");
}

async function armIt(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const head = r.head;
  if (r.done.includes(offKey(r))) return move(r, deps, before, "waiting_for_merge", { waits: HOST_DISARMED });
  if (head === null || !r.done.includes(mayKey(r))) return move(r, deps, before, "waiting_for_merge", { waits: r.waits });
  const first = await lookFirst(r, deps, before);
  if ("over" in first) return first.over;
  const blocked = await rulesStill(r, deps, before);
  if (blocked) return blocked;
  if (first.v.checks === "pending") return hold(r, deps, before, "The checks on the code host are still running.");
  if (!deps.mergeTurn(r)) return hold(r, deps, before, "Another change of this repository merges first.");
  const no = await mayStill(r, deps, before, head);
  if (no) return no;
  // a decision made before owners were kept with it is made again
  if (deps.ownersPin && r.owners_pin?.head !== head) {
    r.done = r.done.filter((k) => k !== mayKey(r));
    return move(r, deps, before, "up_to_date");
  }
  const order = await deps.mergeOrder?.(r, head);
  if (order) return hold(r, deps, before, order); // another pull request merges first: waiting clears it
  const last = atLast(r, deps);
  if (last.hold) return last.person ? move(r, deps, before, "waiting_for_merge", { waits: last.hold }) : hold(r, deps, before, last.hold);
  const res = await outside(r, deps, "arm", `arm:${head}:${r.steps.length}`, () => deps.arm(r, head));
  if (!res) return r;
  if (!res.ok && r.withdraw_status) return withdrawPending(r, deps, before, res.reason);
  if (!res.ok) return res.unsure ? hold(r, deps, before, res.reason) : move(r, deps, before, "waiting_for_merge", { act: "arm", ok: false, waits: res.reason });
  r.armed_head = head;
  if (!deps.state().on) return switchedOff(r, deps, before); // turned off while the host was being asked
  return move(r, deps, before, "armed", { act: "arm" });
}

/** The host already released this request. Withdraw our status without
 * cancelling a new request that a person could make in the meantime. */
async function hostReleased(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  r.intent = null;
  r.armed_head = null;
  r.done.push(offKey(r));
  if (deps.withdrawStatus && r.done.includes(mayKey(r))) {
    r.state = "waiting_for_merge";
    return withdrawPending(r, deps, before, HOST_DISARMED);
  }
  return move(r, deps, before, "waiting_for_merge", { act: "disarm", waits: HOST_DISARMED });
}

async function awaitMerge(r: DeliveryRecord, deps: DeliverDeps, before: string, recovered?: Awaited<ReturnType<DeliverDeps["look"]>>): Promise<DeliveryRecord> {
  const first = await lookFirst(r, deps, before, recovered);
  if ("over" in first) return first.over;
  if (r.armed_head !== null && !first.v.armed) return hostReleased(r, deps, before);
  if (r.armed_head !== null) {
    const blocked = await rulesStill(r, deps, before);
    if (blocked) return blocked;
  }
  if (r.head !== null && r.done.includes(mayKey(r))) {
    const no = await mayStill(r, deps, before, r.head);
    if (no) return no;
  } else if (r.armed_head !== null) {
    // the yes was taken away while the merge was armed, and the disarm did not come through then
    const over = await disarmed(r, deps, before);
    if (over) return over;
    return move(r, deps, before, "waiting_for_merge", { act: "disarm", waits: "This kind of change needs a reviewer again, so a person merges this one." });
  }
  if (recovered) return move(r, deps, before, "armed", { act: "arm" });
  return r.state === "armed" ? hold(r, deps, before, null) : keep(r, deps, before);
}

/** A build arrived in preview or staging. The state moves when the last target is there. */
function placed(r: DeliveryRecord, deps: DeliverDeps, before: string, environment: "preview" | "staging", act: DeliverAct, skipped?: string): Promise<DeliveryRecord> {
  const last = r.targets.every((t) => r.done.includes(`deploy_${environment}:${t}:${r.merge_commit}`));
  if (skipped) return move(r, deps, before, last ? environment : r.state, { say: skipped, undo: null });
  return move(r, deps, before, last ? environment : r.state, { act, undo: `take_back_${environment}` });
}

/** The deploy is held for a person. Its key is not done until they accept the build. */
function awaitAccept(r: DeliveryRecord, deps: DeliverDeps, before: string, held: HeldDeploy, say: string): Promise<DeliveryRecord> {
  r.done = r.done.filter(k => k !== `deploy_${held.environment}:${held.target}:${held.commit}`);
  r.held = held;
  return move(r, deps, before, r.state, { act: `deploy_${held.environment}`, by: held.by, ok: false, waits: say });
}

async function afterAccept(r: DeliveryRecord, deps: DeliverDeps, before: string, held: HeldDeploy): Promise<DeliveryRecord> {
  const end = held.commit === r.merge_commit ? deps.held?.(held) ?? "waiting" : "waiting";
  if (end === "waiting") return hold(r, deps, before, r.waits);
  delete r.held;
  const { environment, target, commit } = held, act = `deploy_${environment}` as const;
  if (end === "gone") return move(r, deps, before, "stopped", { act, ok: false, waits: `The held build was taken back from ${environment} of ${target}, so delivery stopped.` });
  r.done.push(`${act}:${target}:${commit}`);
  markRehearsal(r, deps, { target, environment });
  if (environment !== "production") return placed(r, deps, before, environment, `deploy_${environment}`);
  if (end === "accepted") retainProductionAttempt(r, target, held.attempt, held.deploy);
  return productionArrived(r, deps, before, held.by ?? null);
}

/** One place per call: preview after the merge, then staging. */
async function deployTo(r: DeliveryRecord, deps: DeliverDeps, before: string, environment: "preview" | "staging"): Promise<DeliveryRecord> {
  const commit = r.merge_commit;
  if (commit === null) return hold(r, deps, before, "The merged commit could not be read.");
  const keyOf = (target: string): string => `deploy_${environment}:${target}:${commit}`;
  const target = r.targets.find((t) => !r.done.includes(keyOf(t)));
  if (target === undefined) return move(r, deps, before, environment);
  const denied = deps.approvalHold?.(r, target);
  if (denied) return hold(r, deps, before, denied);
  // a preview of a goal asks first; with no Hub, or no grant ever given for the goal (the answer has a code), it goes on as before
  if (environment === "preview" && r.ids.goal !== null) {
    const g = await (deps.grant ?? askGrant)({ goal: r.ids.goal, action: "deploy.preview", environment: "preview", repo: r.repo, target, run: r.run_id ?? r.change });
    if (!g.allowed && !g.code) return hold(r, deps, before, g.ask);
  }
  const act = `deploy_${environment}` as const;
  const last = atLast(r, deps, { environment, target, commit });
  if (last.hold) return hold(r, deps, before, last.hold);
  const res = await outside(r, deps, act, keyOf(target), () => deps.deploy(environment, target, commit, r));
  if (!res) return r;
  if (!res.ok && !res.unsupported) return hold(r, deps, before, res.reason);
  if (!res.ok) {
    r.done.push(keyOf(target), `no_${environment}:${target}`);
    return placed(r, deps, before, environment, act, res.reason);
  }
  if (res.value.end === "held" && res.value.deploy && deps.held)
    return awaitAccept(r, deps, before, { environment, target, commit, deploy: res.value.deploy }, res.value.say);
  if (res.value.end !== "accepted") return move(r, deps, before, "stopped", { act, ok: false, waits: res.value.say });
  markRehearsal(r, deps, { target, environment });
  return placed(r, deps, before, environment, act);
}

function watch(r: DeliveryRecord, deps: DeliverDeps): void {
  const from = r.live_at === null ? deps.now().getTime() : Date.parse(r.live_at);
  r.watch_until = new Date(from + STAY_DAYS * DAY_MS).toISOString();
}

export const AUTO_REHEARSAL = "Automatic local rehearsal pending. Customer checks must pass again. No live deployment.";

const settled = (r: DeliveryRecord, target: string) =>
  r.done.includes(`deploy_production:${target}:${r.merge_commit}`) || r.done.includes(`no_production:${target}`);

// Discover staging-only destinations before a production failure can start a reversal.
function markStagingOnly(r: DeliveryRecord, deps: DeliverDeps): void {
  for (const t of r.targets) {
    if (settled(r, t)) continue;
    const status = deps.yes(t, r.merge_commit!);
    if (!status.ok && status.unsupported) r.done.push(`no_production:${t}`);
  }
}

/** First live_at fixes the preceding placements. A reused deployment can be
 * current without establishing who placed it or when. */
function retainProductionAttempt(r: DeliveryRecord, target: string, attempt?: string, deploy?: string): void {
  const commit = r.merge_commit;
  if (r.live_at !== null || !commit || !/^[a-f0-9]{40}$/.test(commit) ||
      !attempt || !DELIVERY_ATTEMPT.test(attempt) ||
      !deploy || !SHIP_ID.test(deploy) || !placedOn(r, "production").includes(target) ||
      r.done.includes(`rehearsal:production:${target}:${commit}`) ||
      r.production_attempts?.some(p => p.target === target || p.attempt === attempt || p.deploy === deploy)) return;
  (r.production_attempts ??= []).push({ target, attempt, deploy, commit });
}

function markFirstLive(r: DeliveryRecord, deps: DeliverDeps): void {
  if (r.live_at !== null || rehearsalOnly(r)) return;
  r.production_attempts ??= [];
  r.live_at = deps.now().toISOString();
}

/** The signed installation can be observed either on return or after a worker restart.
 * Record the deploy once. Finishing a previously recorded move adds no second undo. */
function productionArrived(r: DeliveryRecord, deps: DeliverDeps, before: string, by?: string | null) {
  markStagingOnly(r, deps);
  const act = by === undefined ? {} : { act: "deploy_production" as const, by };
  if (!r.targets.every(t => settled(r, t)))
    return move(r, deps, before, r.state, { ...act, undo: "take_back_production" });
  if (placedOn(r, "production").length) {
    markFirstLive(r, deps);
    return move(r, deps, before, "live", { ...act, undo: by === undefined ? null : "take_back_production" });
  }
  watch(r, deps);
  return move(r, deps, before, "watching");
}

/** Never make monitoring an installed change depend on a successful preflight for a future deployment. */
async function goLive(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  if (!r.merge_commit) return hold(r, deps, before, "The merged commit could not be read.");
  const installed = placedOn(r, "production");
  if (installed.length) {
    markStagingOnly(r, deps);
    if (!r.targets.every(t => settled(r, t))) return watching(r, deps, before);
    // Older workers could leave an already recorded installation waiting for approval.
    for (const target of installed) {
      const current = deps.there("production", target, r.merge_commit);
      if (current === false) return move(r, deps, before, "stopped", { waits: `The production build of ${target} no longer contains this change.` });
      if (current !== true) return hold(r, deps, before, `Check the current installation of ${target} before continuing.`);
    }
    return productionArrived(r, deps, before);
  }
  const now = await deps.journeys("live", true);
  if (!now.ok) return hold(r, deps, before, now.reason);
  if (!now.value.may) return hold(r, deps, before, "What is live now fails a journey, so nothing new goes live yet.");
  return promote(r, deps, before, now.value);
}

/** Live production always needs a named yes. Only a verified rehearsal may use standing local policy. */
async function promote(r: DeliveryRecord, deps: DeliverDeps, before: string, checked: JourneysAsked): Promise<DeliveryRecord> {
  const commit = r.merge_commit!;
  for (const target of r.targets) {
    if (settled(r, target)) continue;
    const yes = deps.yes(target, commit);
    if (!yes.ok && yes.unsupported) {
      r.done.push(`no_production:${target}`);
      continue;
    }
    if (!yes.ok) return hold(r, deps, before, yes.reason);
    const by = yes.value?.by.trim() || null;
    if (!by && !deps.autoRehearse?.(r, target)) return hold(r, deps, before, null);
    const last = atLast(r, deps, { environment: "production", target, commit }, by !== null);
    if (last.hold) return hold(r, deps, before, last.hold);
    let attempt: string | undefined;
    const res = await outside(r, deps, "deploy_production", `deploy_production:${target}:${commit}`, (intent) => {
      attempt = intent.attempt;
      return deps.deploy("production", target, commit, r, checked.deployments);
    });
    if (!res) return r;
    if (!res.ok) return hold(r, deps, before, res.reason);
    if (res.value.end !== "accepted") {
      // The provider answered, but this target did not accept the build. Do not retry it or stop watching its siblings.
      r.done = r.done.filter(k => k !== `deploy_production:${target}:${commit}`);
      const partial = placedOn(r, "production").length > 0;
      // With siblings already installed, watching them comes first, as before.
      if (!partial && res.value.end === "held" && res.value.deploy && deps.held)
        return awaitAccept(r, deps, before, { environment: "production", target, commit, deploy: res.value.deploy, attempt, by }, res.value.say);
      const waits = partial ? `Delivery stopped on ${target}. Loki is still watching the installed targets. ${res.value.say}` : res.value.say;
      return move(r, deps, before, partial ? "watching" : "stopped", { act: "deploy_production", by, ok: false, waits });
    }
    markRehearsal(r, deps, { target, environment: "production" });
    retainProductionAttempt(r, target, attempt, res.value.deploy);
    return productionArrived(r, deps, before, by);
  }
  return productionArrived(r, deps, before);
}

/** A take-back: watching starts one only when blameOf is sure, and goes on with one that had begun. Take back each place, then propose the revert, then take the kind back, then pause. One per call; a part the host or target refuses for good is passed. */
async function takeItBack(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const commit = r.merge_commit;
  if (commit === null) return hold(r, deps, before, "The merged commit could not be read.");
  // A pending production sibling still runs the previous release. Its staging copy is not a rollback target.
  const production = placedOn(r, "production");
  const at = r.targets.filter(target => !production.length || settled(r, target)).map((target) => {
    const environment: Environment = r.done.includes(`deploy_production:${target}:${commit}`) ? "production" : "staging";
    return { target, environment, key: `take_back:${environment}:${target}:${commit}` };
  });
  const places = at.filter((p) => p.environment === "production" || !r.done.includes(`no_staging:${p.target}`));
  let end = notBack(r);
  const part = async <T>(act: DeliverAct, key: string, run: () => Promise<R<T>> | R<T>, to: DeliverStateName, say?: string | ((value: T) => string)): Promise<DeliveryRecord> => {
    const res = await outside(r, deps, act, key, run);
    if (!res) return r;
    if (!res.ok && (res.unsure || res.retryable)) {
      if (act === "take_back" && !res.unsure && !r.done.some(k => k.startsWith("take_back:"))) delete r.live_fail;
      return hold(r, deps, before, res.reason);
    }
    if (!res.ok) r.done.push(key);
    return move(r, deps, before, to, { act, ok: res.ok, waits: act === "pause" && end ? (res.ok ? end : `${end} ${res.reason}`) : res.ok ? (act === "pause" ? null : TAKING_BACK) : res.reason, ...(res.ok && say && !(act === "pause" && end) ? { say: typeof say === "function" ? say(res.value) : say } : {}) });
  };
  const place = places.find((p) => !r.done.includes(p.key));
  if (place) return part("take_back", place.key, () => deps.takeBack(place.environment, place.target, commit, TAKING_BACK, r), "watching", (v) => (v.moved === false ? `A journey fails on what is live. ${v.say}` : `A journey fails on what is live, so Loki took the build back from ${place.environment} of ${place.target}.`));
  if (!r.done.includes(`revert:${commit}`) && deps.ownersCurrent && !await deps.ownersCurrent(r))
    return hold(r, deps, before, "The active installations changed. Review the rollback before proposing a revert.");
  if (!r.done.includes(`revert:${commit}`)) return part("revert", `revert:${commit}`, () => deps.revert(r), "watching", REVERT_OPEN);
  if (!r.done.includes(`take_kind_back:${r.change}`)) return part("take_kind_back", `take_kind_back:${r.change}`, () => deps.takeKindBack(r, TAKING_BACK), "watching", "Loki took back what this kind of change may do by itself.");
  // The revert or policy change may take several passes. Only report recovery after both are settled.
  if (deps.recovered && !end) {
    let ok = false;
    try { ok = await deps.recovered(r, places); } catch { /* An unavailable check cannot establish recovery. */ }
    r.recovery = { at: deps.now().toISOString(), ok };
    end = notBack(r);
    deps.save(r);
  }
  await deps.tell(r, end ?? SENTENCE.taken_back); // said before the pause: nothing is posted once delivery reads as off
  return part("pause", `pause:${r.change}`, () => deps.pause(end ?? `a journey fails on what is live, so the change of pull request ${r.change} was taken back`, r), end ? "stopped" : "taken_back",
    r.recovery?.ok ? "The customer journeys passed on the restored builds and delivery of this repository is paused." :
      "The change was taken back and delivery of this repository is paused.");
}

const clock = (at: string): string => `${at.slice(0, 16).replace("T", " ")} UTC`;
/** Whether this change broke what fails on the live app. Sure only when its own build is the live one in every failing place, the journey passed on the build
 *  before and never on this one, and it gave a wrong answer on two separate looks. Everything else is not sure, and `why` says which part is missing. */
export function blameOf(r: DeliveryRecord, a: JourneysAsked, observedAt?: number): { sure: boolean; why: string; live_fail: LiveLook | null } {
  const unsure = (why: string, live_fail: LiveLook | null = null) => ({ sure: false, why, live_fail });
  const fails = a.fails ?? [];
  const dated = (at: string | undefined): at is string => typeof at === "string" &&
    Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
  if (!Array.isArray(fails) || !fails.length || !dated(a.looked_at)) return unsure("Loki cannot tell which change broke it.");
  const interval = JOURNEYS_EVERY * 60_000;
  const age = (observedAt ?? Date.parse(a.looked_at)) - Date.parse(a.looked_at);
  if (!Number.isFinite(age) || age < 0 || age >= interval) return unsure("The observation is no longer current. Check the live app again.");
  for (const f of fails) {
    if (!f || typeof f.build !== "string" || !Array.isArray(f.ids) || !f.ids.every(id => typeof id === "string" && id.length) ||
        !["staging", "production"].includes(f.environment)) return unsure("The failing journey could not be identified.");
    if (f.build !== r.merge_commit) return unsure(`Build ${f.build.slice(0, 12)} is live on ${f.target}, and it is not the build of this change.`);
    if (!r.done.includes(`deploy_${f.environment}:${f.target}:${r.merge_commit}`)) return unsure(`This change did not put that build on ${f.target} itself.`);
    if (!f.ids.length) return unsure(f.why ?? "Loki cannot tell which change broke it.");
    if (!f.scope || !/^[a-f0-9]{64}$/.test(f.scope)) return unsure("The deployment and its journey checks need a fresh look.");
  }
  // The observation time belongs to the first failing target.
  const f = fails[0]!;
  const was = r.live_fail;
  // Old observations cannot establish which environment, deployment and checks were observed.
  const same = was && dated(was.at) && was.at <= a.looked_at &&
    Date.parse(a.looked_at) - Date.parse(was.at) <= 2 * interval && Array.isArray(was.ids) &&
    f.target === was.target && f.build === was.build && f.environment === was.environment &&
    f.scope === was.scope && f.ids.some((id) => was.ids.includes(id));
  const now: LiveLook = { at: a.looked_at, ...(a.deployments ? { deployments: a.deployments, checks: a.checks } : {}), target: f.target, environment: f.environment, scope: f.scope, build: f.build, ids: f.ids };
  const first = same ? was : now;
  // a proxy or a network can drop one route of a good build, so a dropped connection never starts a take-back: both looks have to be wrong answers
  const dropped = fails.some((f) => f.dropped);
  if (dropped || first.dropped) return unsure("A connection was closed before the app answered, which something between Loki and the app can do too, so Loki does not say this change broke it.", dropped ? { ...now, dropped: true } : now);
  if (Date.parse(a.looked_at) - Date.parse(first.at) < interval) return unsure(`It was seen to fail once, at ${clock(first.at)}. Loki looks again before it says this change broke it.`, first);
  return { sure: true, why: `Loki read that this change broke it: it failed at ${clock(first.at)} and again at ${clock(a.looked_at)}.`, live_fail: first };
}

async function watching(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  if (r.done.some((k) => k.startsWith("take_back:") || k.startsWith("revert:"))) return takeItBack(r, deps, before);
  const where = placedOn(r, "production").length ? "production" : "staging";
  const targets = placedOn(r, where);
  let observed = r.merge_commit !== null && targets.length > 0;
  if (r.merge_commit !== null) {
    for (const target of targets) {
      const there = deps.there(where, target, r.merge_commit);
      if (there === false) return move(r, deps, before, "stopped", { waits: `The ${where} build of ${target} no longer contains this change.` });
      if (there !== true) observed = false;
    }
  }
  let now: R<JourneysAsked>;
  const partial = r.state === "waiting_for_yes";
  const interrupted = r.steps.findLast(s => !s.ok && s.act === "deploy_production");
  try { now = partial || interrupted ? await deps.journeys("live", true, targets) : await deps.journeys("live"); }
  catch { now = { ok: false, reason: "The live journey check did not finish. Check the app again.", retryable: true }; }
  // said once for the repository, on the change that went live last
  const say = async (why: string): Promise<DeliveryRecord> => {
    if (deps.newest(r)) return hold(r, deps, before, why);
    r.waits = why;
    deps.save(r);
    return r;
  };
  if (!now.ok || !observed || !deps.newest(r)) delete r.live_fail;
  if (!now.ok) return say(now.reason);
  if (observed) looked(r, now.value.looked_at ?? deps.now().toISOString());
  if (!now.value.may) {
    // a failure on what is live does not say by itself which change made it: another change, or a build a person put there, may have
    if (r.live_fail && deps.trustedLook && !deps.trustedLook(r, r.live_fail)) delete r.live_fail;
    const blame = !deps.newest(r) ? null : !observed ?
      { sure: false, why: "The deployment could not be confirmed.", live_fail: null } : blameOf(r, now.value, deps.now().getTime());
    if (blame) {
      r.fails_since ??= deps.now().toISOString();
      const look = observed ? blame.live_fail : null;
      r.live_fail = look && deps.signLook && look !== r.live_fail ? deps.signLook(r, look) : look;
    }
    if (blame?.sure && observed && r.live_fail) {
      if (deps.signLook) {
        r.live_fail = deps.signLook(r, { ...r.live_fail, ...(now.value.deployments ? { deployments: now.value.deployments } : {}), confirmed_at: now.value.looked_at });
        if (!r.live_fail) return say("The two live observations could not be signed. No rollback was started.");
      }
      return takeItBack(r, deps, before);
    }
    return say([LIVE_FAILS, ...now.value.reasons, `${blame?.why ?? "A later change is live too."} So Loki took nothing back. A person decides.`].join(" ") + pressSay(r));
  }
  delete r.fails_since;
  delete r.live_fail;
  if (partial) {
    if (!observed || !deps.newest(r)) return say("The installed part of the rollout could not be confirmed. No other target was changed.");
    return promote(r, deps, before, now.value);
  }
  if (interrupted) return hold(r, deps, before, interrupted.say);
  if (r.watch_until !== null && deps.now().getTime() > Date.parse(r.watch_until)) return observed ? move(r, deps, before, "stayed") : say(`Loki cannot confirm that this change is still in ${where}. The watch stays open.`);
  return hold(r, deps, before, null);
}

/** Local progress flags cannot confirm a remote status. The host adapter
 * rechecks both revisions and the original request on every recovery. */
export async function withdrawQueue(r: DeliveryRecord, deps: DeliverDeps, why: string): Promise<DeliveryRecord> {
  r.withdraw_status = true;
  r.withdraw_reason ??= why;
  delete r.recheck_host;
  r.done = r.done.filter(k => k !== mayKey(r));
  r.waits = `${r.withdraw_reason} Check the original GitHub queue entry and remove it on the host if present. Confirm both policy statuses. An open PR needs signed removal evidence.${r.queue_request?.entry ? "" : " Loki recorded no queue entry for this request: if the host shows none and the pull request still has the same commit, closing it ends this."}`;
  deps.save(r);
  const terminal = await deps.queueTerminal?.(r).catch(() => null);
  if (terminal !== "closed" && terminal !== "merged" && terminal !== "removed") return r;
  delete r.withdraw_status;
  delete r.withdraw_reason;
  const result = terminal === "removed" ? "The original queue entry was removed." : `GitHub reports the pull request ${terminal}.`;
  return move(r, deps, stateSay(r), "stopped", { waits: `${result} Review the outcome before any separate delivery.` });
}

/** The host may have accepted a success even when the reply was lost. Keep the original head
 *  until withdrawal is confirmed. A failed status write must never prevent cancellation of an arm. */
async function withdrawPending(r: DeliveryRecord, deps: DeliverDeps, before: string, why: string): Promise<DeliveryRecord> {
  if (pendingGitHubQueue(r)) return withdrawQueue(r, deps, why);
  const head = r.armed_head ?? r.head;
  const armed = mayBeArmed(r);
  if (armed) r.armed_head = head;
  r.withdraw_status = true;
  r.withdraw_reason ??= why;
  r.done = r.done.filter(k => k !== mayKey(r));
  deps.save(r);
  const status = head && deps.withdrawStatus ? await hostRead(() => deps.withdrawStatus!(head))
    : { ok: false as const, reason: "The original merge status could not be identified. Check the pull request on the host." };
  if (armed) {
    const cancel = await hostRead(() => deps.disarm(r));
    // A successful cancellation response also covers requests the host
    // already merged. Read the resulting state before any retry or deployment.
    const seen = await hostRead(() => deps.look(r));
    if (!seen.ok || (seen.value.state === "open" && seen.value.armed))
      return hold(r, deps, before, cancel.ok ? "The host has not confirmed cancellation of the merge." : cancel.reason);
    if (seen.value.state === "merged") {
      r.intent = null;
      await merged(r, deps, before, seen.value);
    }
  }
  r.armed_head = null;
  r.intent = null;
  // A pending check can recover. Persist that distinction until the host
  // confirms both withdrawal and cancellation, even across lost replies.
  const retry = status.ok && r.recheck_host === true;
  if (status.ok) {
    delete r.withdraw_status;
    delete r.withdraw_reason;
    delete r.recheck_host;
  }
  if (r.state === "merged") {
    if (!status.ok) return hold(r, deps, before, status.reason);
    return move(r, deps, before, "stopped", { waits: "The host merged before cancellation. Deployment stopped for review." });
  }
  if (!armed && !status.ok) return hold(r, deps, before, status.reason);
  const next = !status.ok ? "waiting_for_merge" : !deps.state().on ? "stopped" : retry ? "up_to_date" : "waiting_for_merge";
  return move(r, deps, before, next, { ...(armed || why === HOST_DISARMED ? { act: "disarm" as const } : {}), waits: status.ok ? why : status.reason });
}

/** One delivery step. Revoking a status and cancelling a pending merge can require separate host calls. */
export async function step(record: DeliveryRecord, deps: DeliverDeps): Promise<DeliveryRecord> {
  const r = structuredClone(record);
  if (ended(r)) return r;
  if (r.intent?.press && deps.state().on) return r; // a person's own undo, finished by undoStep
  const before = stateSay(r);
  const queueState = ["answered", "armed", "waiting_for_merge", "merged"].includes(r.state);
  if (pendingGitHubQueue(r) && (!deps.state().on || r.withdraw_status))
    return withdrawQueue(r, deps, r.withdraw_reason ?? "Delivery is off or the queue approval was withdrawn.");
  if (r.queue_request?.github && !deps.githubQueue) return hold(r, deps, before, "The original GitHub queue adapter is required.");
  if (deps.githubQueue && queueState && !r.withdraw_status && !r.intent && deps.state().on) {
    const outcome = await deps.githubQueue(r, r.state === "answered" && deps.mergeTurn(r) && !atLast(r, deps).hold);
    if (outcome && "wait" in outcome) {
      if (outcome.revoke && pendingGitHubQueue(r)) return withdrawQueue(r, deps, outcome.wait);
      if (outcome.revoke && !r.queue_request && deps.withdrawStatus && r.head && r.done.includes(mayKey(r)) && !r.merge_commit)
        return withdrawPending(r, deps, before, outcome.wait);
      return hold(r, deps, before, outcome.wait);
    }
    if (outcome) {
      if (!r.queue_request?.github || r.queue_request.final !== outcome.final || !deps.state().on)
        return hold(r, deps, before, "The final queue confirmation changed.");
      if (r.state !== "merged") return merged(r, deps, before, { merge_commit: outcome.final, merged_by: null });
      if (r.merge_commit !== outcome.final) return hold(r, deps, before, "The merge revision changed.");
      // Continue through the usual sealed receipt, customer and rollout checks.
    }
    if (!outcome && r.queue_request?.github)
      return hold(r, deps, before, "The original queue request still needs host confirmation.");
  }
  if (r.queue_request && !r.queue_request.github && (!deps.rehearsalQueue || !queueState))
    return hold(r, deps, before, "Check the original queue request and host evidence before continuing.");
  if (deps.rehearsalQueue && queueState) {
    if (r.withdraw_status || r.intent || r.queue_request?.github) return hold(r, deps, before, "Review the existing delivery intent before proceeding.");
    return queueStep(r, deps, before);
  }
  if (r.withdraw_status || (r.intent?.act === "post_answer" && deps.withdrawStatus))
    return withdrawPending(r, deps, before, r.withdraw_reason ?? "The merge status could not be confirmed. A person reviews this change.");
  if (!deps.state().on) return switchedOff(r, deps, before);
  if (r.queue_request?.github && ["merged", "preview", "staging", "waiting_for_yes"].includes(r.state) &&
      (!deps.queueGuard || !r.queue_request.final || r.queue_request.final !== r.merge_commit))
    return hold(r, deps, before, "The confirmed queue revision and deployment check are required.");
  if (deps.queueGuard && ["opened", "answering", "up_to_date", "answered", "armed", "waiting_for_merge", "merged", "preview", "staging", "waiting_for_yes"].includes(r.state)) {
    const why = await deps.queueGuard(r).catch(() => "The queue evidence could not be confirmed. Review the pull request on the host.");
    if (why) {
      if (!r.queue_request && deps.withdrawStatus && (mayBeArmed(r) || (r.done.includes(mayKey(r)) && !r.merge_commit))) {
        delete r.recheck_host;
        return withdrawPending(r, deps, before, why);
      }
      // Observing a queue must not post a comment, start a new request or clear a lost reply.
      r.waits = why;
      deps.save(r);
      return r;
    }
  }
  if (r.intent !== null) return afterKill(r, deps, before, r.intent);
  if (r.held) return afterAccept(r, deps, before, r.held);
  switch (r.state) {
    case "opened":
    case "answering":
      return working(r, deps, before);
    case "up_to_date":
      return checkIt(r, deps, before);
    case "answered":
      return armIt(r, deps, before);
    case "armed":
    case "waiting_for_merge":
      return awaitMerge(r, deps, before);
    case "merged": {
      if (r.merge_commit === null) {
        // the host did not say the commit when the merge was seen: ask again, so a change that waited here goes on once it can be read
        const seen = await hostRead(() => deps.look(r));
        if (!seen.ok) return hold(r, deps, before, seen.reason);
        if (seen.value.state !== "merged" || seen.value.merge_commit === null) return hold(r, deps, before, "The merged commit could not be read.");
        r.merge_commit = seen.value.merge_commit;
        // the host names the account that armed a merge, so nobody is named for a change that was ever armed
        if (!r.steps.some((s) => s.act === "arm")) r.merged_by = r.merged_by ?? seen.value.merged_by;
      }
      const seal = await deps.sealed(r.merge_commit);
      if (!seal.ok) return hold(r, deps, before, seal.reason);
      if (!seal.value.verified) return move(r, deps, before, "stopped", { ok: false, waits: seal.value.why ?? "The merged build is not verified." });
      if (r.targets.length === 0) return move(r, deps, before, "stopped", { waits: "The change is merged. No target is set for delivery, so Loki stops here." });
      return deployTo(r, deps, before, "preview");
    }
    case "preview":
      return deployTo(r, deps, before, "staging");
    case "staging": {
      if (r.merge_commit && r.targets.every((t) => {
        const yes = deps.yes(t, r.merge_commit!);
        return !yes.ok && yes.unsupported;
      })) {
        if (!placedOn(r, "staging").length) return move(r, deps, before, "stopped", { waits: "No staging or production target is configured. Delivery ends here." });
        watch(r, deps);
        return move(r, deps, before, "watching");
      }
      const automatic = r.targets.length === 1 && deps.autoRehearse?.({ ...r, state: "waiting_for_yes", waits: null }, r.targets[0]!);
      return move(r, deps, before, "waiting_for_yes", automatic ? { say: AUTO_REHEARSAL } : {});
    }
    case "waiting_for_yes":
      return goLive(r, deps, before);
    case "live":
      watch(r, deps);
      return move(r, deps, before, "watching");
    case "watching":
      return watching(r, deps, before);
    case "stayed":
    case "taken_back":
    case "stopped":
      return r;
  }
}
