// The one step that moves a change from opened to live. New file: no module did; integrations/delivery.ts is the record and the pipeline observer.
// Kill-safe as wide/machine.ts is: the intent of an outside act is saved BEFORE the act. A restart that finds an intent never repeats the act; it looks
// at the host, records the act as done when the look shows it, and otherwise waits for a person.
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AdapterResult } from "../integrations/adapter.ts";
import type { ActIds, Environment } from "./ledger.ts";
import { STAY_DAYS } from "../measures/kept.ts";
import { askGrant, type Act, type GrantAnswer } from "../util/grants.ts";
import { writeAtomic } from "../util/repo_record.ts";

export const DELIVER_STATES = ["opened", "answering", "up_to_date", "answered", "armed", "waiting_for_merge", "merged", "preview", "staging", "waiting_for_yes", "live", "watching", "stayed", "taken_back", "stopped"] as const;
export type DeliverStateName = (typeof DELIVER_STATES)[number];
export type DeliverAct = "answer" | "post_answer" | "arm" | "disarm" | "deploy_preview" | "deploy_staging" | "deploy_production" | "take_back" | "revert" | "take_kind_back" | "pause";
export type DeliverUndo = "disarm" | "revert" | "take_back_preview" | "take_back_staging" | "take_back_production";
/** by null: Loki. */
export interface DeliverStep { n: number; at: string; state: DeliverStateName; act: DeliverAct | null; by: string | null; say: string; ok: boolean; undo: DeliverUndo | null; undone: boolean; ids: ActIds; trace_id: string | null }
/** press: a person's own undo of step n, and the process that does it. Loki finishes it when that process died. */
export interface DeliverIntent { key: string; act: DeliverAct; at: string; press?: { by: string; n: number; host: string; pid: number; start: string } }
export interface DeliveryRecord { v: 1; repo: string; change: string; pr_url: string; branch: string; base: string; title: string; category: string | null; run_id: string | null; ids: ActIds; trace_id: string | null; state: DeliverStateName; head: string | null; armed_head: string | null; merge_commit: string | null; merged_by: string | null; opened_at: string; merged_at: string | null; live_at: string | null; watch_until: string | null; ended_at: string | null; targets: string[]; waits: string | null; intent: DeliverIntent | null; /** since when a journey fails on what is live; the change that went live last carries it */ fails_since?: string | null; /** the first of the two looks that must both fail before a change is blamed */ live_fail?: LiveLook | null; done: string[]; /** how often an answer that did not finish was tried, by its key */ tries?: Record<string, number>; spent_usd: number; answers: number; steps: DeliverStep[] }
type R<T = undefined> = AdapterResult<T>;
/** How many minutes one look at the live app holds, and the least time between the two looks that blame a change. */
export const JOURNEYS_EVERY = 10;
export interface LiveLook { at: string; target: string; build: string; ids: string[]; dropped?: true }
/** A journey that fails in one place of the live app. ids: the failing journeys this build can be blamed for; none, and `why` says why not. */
export interface LiveFail { target: string; environment: Environment; build: string; ids: string[]; why: string | null; /** every one of the ids failed on a closed connection, none on a wrong answer */ dropped?: true }
export interface JourneysAsked { may: boolean; reasons: string[]; fails?: LiveFail[]; /** when the journeys ran: a kept answer keeps its time, so it stays one look */ looked_at?: string }
export interface DeliverDeps {
  now(): Date;
  /** The person's leave for a preview deploy of a goal; askGrant when absent. */
  grant?(a: Act): Promise<GrantAnswer>;
  /** The signed line, read again on every call. */
  state(): { on: boolean; targets: string[]; until: string | null; limit_usd: number | null; spent_usd: number; unmeasured?: boolean };
  save(r: DeliveryRecord): void;
  emit(r: DeliveryRecord, s: DeliverStep): void;
  /** false while another change of this repository is in answered or armed. */
  mergeTurn(r: DeliveryRecord): boolean;
  /** No later change of this repository is live or being watched: the one change that speaks about what is live. */
  newest(r: DeliveryRecord): boolean;
  look(r: DeliveryRecord): Promise<R<{ state: "open" | "merged" | "closed"; head: string | null; merge_commit: string | null; merged_by: string | null; checks: "green" | "pending" | "red" | "none"; behind: boolean; open_remarks: number; armed: boolean; base?: string | null }>>;
  rules(r: DeliveryRecord): Promise<R<{ requires_status: boolean; auto_merge: boolean; say: string }>>;
  /** unfinished: the run ended without an answer. tried false when a person stopped it, or none was started: that is no failed try. */
  answer(r: DeliveryRecord): Promise<R<{ head: string | null; usd: number | null; left: number; unfinished?: { tried: boolean } }>>;
  sealed(commit: string): Promise<R<{ verified: boolean; why: string | null }>>;
  /** first: asked before a production deploy, so a place that holds no build yet has nothing that could fail. */
  journeys(at: string, first?: boolean): Promise<R<JourneysAsked>>;
  /** The answer now, reported on the commit. Asked again before a merge is armed and for as long as it is. */
  mergeAnswer(r: DeliveryRecord, head: string): Promise<R<{ may: boolean; category: string; reasons: string[] }>>;
  arm(r: DeliveryRecord, head: string): Promise<R>;
  disarm(r: DeliveryRecord): Promise<R>;
  deploy(environment: Environment, target: string, commit: string): Promise<R<{ end: "accepted" | "held" | "rolled back" | "failed"; say: string }>>;
  /** A named person's signed yes for this target and build, or null. ok false with unsupported: the target has no production place. */
  yes(target: string, commit: string): R<{ by: string } | null>;
  /** Only ever this change's build: another one that is there now is left alone. */
  takeBack(environment: Environment, target: string, commit: string, why: string): Promise<R<{ say: string; moved?: false }>>;
  /** What the signed record says is in the place: true, this build runs there; false, it does not; null, not known. */
  there(environment: Environment, target: string, commit: string): boolean | null;
  revert(r: DeliveryRecord): Promise<R<{ pr_url: string }>>;
  /** The pull request that reverts this change, or null when the host has none. */
  reverted(r: DeliveryRecord): Promise<R<{ pr_url: string } | null>>;
  takeKindBack(r: DeliveryRecord, why: string): Promise<R>;
  pause(why: string): R;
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
  watching: "The change is live and Loki is watching that it stays healthy.",
  stayed: "The change went live and stayed healthy.",
  taken_back: "The change was taken back.",
  stopped: "Loki stopped working on this change.",
};
export function stateSay(r: DeliveryRecord): string {
  return r.waits ?? SENTENCE[r.state];
}

/** The code host may still merge this change by itself. */
export const mayBeArmed = (r: DeliveryRecord): boolean => !ended(r) && (r.armed_head !== null || r.state === "armed" || r.intent?.act === "arm");
export const ended = (r: DeliveryRecord): boolean => r.state === "stayed" || r.state === "taken_back" || r.state === "stopped";

export function undoOf(r: DeliveryRecord, n: number): DeliverUndo | null {
  const s = r.steps.find((x) => x.n === n);
  if (!s || s.undone || r.state === "taken_back") return null;
  if (s.undo === "disarm" && r.armed_head === null) return null;
  return s.undo;
}

export function actsByPerson(r: DeliveryRecord): number {
  return r.steps.filter((s) => s.by !== null && s.by !== "").length;
}

export function deliveredFact(r: DeliveryRecord): { id: string; repo: string; change: string; title: string; run_id: string | null; opened_at: string; live_at: string | null; acts: number; taken_back: boolean } {
  return { id: `${r.repo}#${r.change}`, repo: r.repo, change: r.change, title: r.title, run_id: r.run_id, opened_at: r.opened_at, live_at: r.live_at, acts: actsByPerson(r), taken_back: r.state === "taken_back" };
}

export function newRecord(a: { repo: string; change: string; pr_url: string; branch: string; base: string; title: string; head: string | null; run_id: string | null; ids: ActIds; trace_id: string | null; targets: string[]; now: Date }): DeliveryRecord {
  return {
    v: 1, repo: a.repo, change: a.change, pr_url: a.pr_url, branch: a.branch, base: a.base, title: a.title, category: null, run_id: a.run_id, ids: a.ids, trace_id: a.trace_id,
    state: "opened", head: a.head, armed_head: null, merge_commit: null, merged_by: null, opened_at: a.now.toISOString(), merged_at: null, live_at: null, watch_until: null,
    ended_at: null, targets: [...a.targets], waits: null, intent: null, done: [], spent_usd: 0, answers: 0, steps: [],
  };
}

const CHANGE_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;
export function readRecords(recordDir: string): DeliveryRecord[] & { unreadable: number } {
  const dir = join(recordDir, "deliver");
  const out = Object.assign([] as DeliveryRecord[], { unreadable: 0 });
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const r = JSON.parse(readFileSync(join(dir, name), "utf8")) as DeliveryRecord;
      const whole = r.v === 1 && `${r.change}.json` === name && (DELIVER_STATES as readonly string[]).includes(r.state) && Array.isArray(r.steps) && Array.isArray(r.done) && Array.isArray(r.targets);
      if (!whole) throw new Error("not a delivery record");
      out.push(r);
    } catch {
      out.unreadable += 1;
    }
  }
  return out;
}

export function writeRecord(recordDir: string, r: DeliveryRecord): void {
  if (!CHANGE_FILE_RE.test(r.change)) throw new Error("this change id cannot name a file");
  const dir = join(recordDir, "deliver");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, `${r.change}.json`), `${JSON.stringify(r, null, 2)}\n`);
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
  return failed.length ? `${NOT_ALL_BACK} ${failed.join(" ")}` : null;
};
const HALF = "Loki had begun to take this change back and did not finish, so a person looks.";
/** An act was cut off and nobody has said how it ended, so a step while off has something to tell. */
export const owesAnEnd = (r: DeliveryRecord): boolean => !ended(r) && r.intent !== null && !r.intent.press;
/** What a person is asked while a journey fails on what is live: since when, what fails on which build, and the step whose undo takes this change back. Null when nothing fails. */
export const liveFails = (r: DeliveryRecord): { at: string; say: string; step: number | null } | null =>
  r.state === "watching" && r.fails_since && r.waits?.startsWith(LIVE_FAILS) ? { at: r.fails_since, say: r.waits.split(PRESS)[0]!, step: pressable(r) } : null;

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

/** One transition or one act, written down as a step. */
async function move(r: DeliveryRecord, deps: DeliverDeps, before: string, to: DeliverStateName, o: { act?: DeliverAct; by?: string | null; ok?: boolean; waits?: string | null; undo?: DeliverUndo | null; /** the words of this step, when the record says something wider */ say?: string } = {}): Promise<DeliveryRecord> {
  const changed = r.state !== to;
  const at = deps.now().toISOString();
  r.state = to;
  r.waits = o.waits ?? null;
  if (ended(r)) r.ended_at = at;
  const undo = o.undo !== undefined ? o.undo : changed ? (UNDO_OF_STATE[to] ?? null) : null;
  const s: DeliverStep = { n: r.steps.length + 1, at, state: to, act: o.act ?? null, by: o.by ?? null, say: o.say ?? (to === "waiting_for_merge" && r.steps.at(-1)?.say === stateSay(r) ? SENTENCE.waiting_for_merge : stateSay(r)), ok: o.ok ?? true, undo, undone: false, ids: r.ids, trace_id: r.trace_id };
  r.steps.push(s);
  deps.save(r);
  deps.emit(r, s);
  return keep(r, deps, before);
}

/** The one way an outside act is done. null: delivery reads as off, nothing was done. An unsure result keeps the intent, so the act is never repeated. */
async function outside<T>(r: DeliveryRecord, deps: DeliverDeps, act: DeliverAct, key: string, run: () => Promise<R<T>> | R<T>, evenOff = false): Promise<R<T> | null> {
  if (!evenOff && !deps.state().on) return null;
  r.intent = { key, act, at: deps.now().toISOString() };
  deps.save(r);
  const res = await run();
  if (res.ok) r.done.push(key);
  if (res.ok || !res.unsure) r.intent = null;
  return res;
}

type Place = { environment: Environment; target: string };
type End = { end: "done"; place?: Place } | { end: "not" } | { end: "unknown"; why: string };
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
    const there = back === undefined || commit === null ? null : deps.there(back.environment, back.target, commit);
    if (there === null) return { end: "unknown", why: unknown };
    return there ? { end: "not" } : { end: "done", place: back };
  }
  const put = places.find((p) => intent.key === `deploy_${p.environment}:${p.target}:${commit}`);
  if (put === undefined || commit === null || deps.there(put.environment, put.target, commit) !== true) return { end: "unknown", why: unknown };
  return { end: "done", place: put };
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
      say = `This change is in ${place!.environment} of ${place!.target}.`;
      undo = `take_back_${place!.environment}`;
      tail = ` ${say}`;
      if (place!.environment === "production") {
        const yes = deps.yes(place!.target, r.merge_commit!);
        by = yes.ok ? (yes.value?.by ?? null) : null;
        r.live_at ??= deps.now().toISOString();
      }
    }
    await move(r, deps, before, r.state, { act: intent.act, by, undo, say });
  }
  return `${tail}${pressSay(r)}`;
}

/** Delivery reads as off: an act that was cut off is told as it ended, an armed merge is disarmed (the one act done while off), then the record stops. */
async function switchedOff(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  if (r.intent?.act === "pause") {
    r.intent = null;
    const end = notBack(r);
    return move(r, deps, before, end ? "stopped" : "taken_back", { act: "pause", waits: end });
  }
  const open = r.intent;
  const tail = open && !open.press && open.act !== "arm" && open.act !== "disarm" ? await toldWhenOff(r, deps, before, open) : "";
  if (!mayBeArmed(r)) return move(r, deps, before, "stopped", { waits: `${OFF}${tail}` });
  r.armed_head ??= r.head; // an arm whose end is not known counts as armed until the host says otherwise
  const res = await outside(r, deps, "disarm", `disarm:${r.armed_head}:${r.steps.length}`, () => deps.disarm(r), true);
  if (res && !res.ok) {
    const seen = await deps.look(r);
    if (!seen.ok || (seen.value.state === "open" && seen.value.armed)) return hold(r, deps, before, res.reason);
    r.intent = null;
    if (seen.value.state === "merged") {
      await merged(r, deps, before, seen.value);
      return move(r, deps, before, "stopped", { waits: `${OFF}${tail} The code host had already merged this change.` });
    }
  }
  r.armed_head = null;
  return move(r, deps, before, "stopped", { act: "disarm", waits: `${OFF}${tail}` });
}

/** Said of an act whose end nothing shows. */
export const endUnknown = (act: DeliverAct): string => `An act was started and its end is not known: ${act.replace(/_/g, " ")}. A person looks.`;
/** A process died inside an act: it is done again only when a look shows that it did not happen. */
async function afterKill(r: DeliveryRecord, deps: DeliverDeps, before: string, intent: DeliverIntent): Promise<DeliveryRecord> {
  const unknown = endUnknown(intent.act);
  if (intent.act !== "answer" && intent.act !== "post_answer" && intent.act !== "arm" && intent.act !== "disarm") return afterMerge(r, deps, before, intent, unknown);
  const was = r.armed_head;
  if (intent.act === "arm") r.armed_head = r.head;
  const seen = await deps.look(r);
  if (!seen.ok) return hold(r, deps, before, seen.reason);
  const v = seen.value;
  const moved = v.head !== null && v.head !== r.head;
  if (v.state !== "open") {
    r.intent = null;
    if (v.state === "merged") return merged(r, deps, before, v);
    r.armed_head = null;
    return move(r, deps, before, "stopped", { waits: CLOSED });
  }
  if (intent.act === "arm" && v.armed) {
    r.done.push(intent.key);
    r.intent = null;
    return move(r, deps, before, "armed", { act: "arm" });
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
    r.intent = null;
    if (v.armed) return awaitMerge(r, deps, before); // it did not happen, and taking back is never held up
    r.done.push(intent.key);
    r.armed_head = null;
    return move(r, deps, before, "opened", { act: "disarm" });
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
  const commit = r.merge_commit;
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
  const put = (seen as { place: Place }).place; // a deploy that is read at all is read as arrived
  r.done.push(intent.key);
  if (put.environment !== "production") return placed(r, deps, before, put.environment, intent.act);
  const yes = deps.yes(put.target, commit!);
  return move(r, deps, before, r.state, { act: intent.act, by: yes.ok ? (yes.value?.by ?? null) : null, undo: "take_back_production" });
}

async function merged(r: DeliveryRecord, deps: DeliverDeps, before: string, v: { merge_commit: string | null; merged_by: string | null }): Promise<DeliveryRecord> {
  r.merge_commit = v.merge_commit;
  r.merged_by = v.merged_by;
  r.merged_at = deps.now().toISOString();
  r.armed_head = null;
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
async function lookFirst(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<{ over: DeliveryRecord } | { v: Seen }> {
  const seen = await deps.look(r);
  if (!seen.ok) return { over: await hold(r, deps, before, seen.reason) };
  const v = seen.value;
  if (v.state === "merged") return { over: await merged(r, deps, before, v) };
  if (v.state === "closed") {
    r.armed_head = null;
    return { over: await move(r, deps, before, "stopped", { waits: CLOSED }) };
  }
  // a branch that is only behind is brought up to date when Loki may merge it, not while a person has to
  const stale = v.behind && r.state !== "waiting_for_merge" && r.done.includes(mayKey(r));
  if ((v.head ?? r.head) === r.head && (v.base ?? r.base) === r.base && v.checks !== "red" && v.open_remarks === 0 && !stale) return { v };
  const armed = r.armed_head !== null;
  const over = await disarmed(r, deps, before);
  if (over) return { over };
  r.head = v.head ?? r.head;
  r.base = v.base ?? r.base;
  return { over: await move(r, deps, before, "opened", armed ? { act: "disarm" } : {}) };
}

/** An answer that does not finish is tried this often for one state of a pull request, then a person looks. */
export const ANSWER_TRIES = 3;
const TRIES_AGAIN = `Loki's answer did not finish. Loki tries again, ${ANSWER_TRIES} times in all while this pull request stays as it is.`;
const TRIED = `Loki tried ${ANSWER_TRIES} times to answer and did not finish, so it starts no new run until this pull request changes. A person looks at what is left.`;
async function working(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const seen = await deps.look(r);
  if (!seen.ok) return hold(r, deps, before, seen.reason);
  const v = seen.value;
  if (v.state === "closed") return move(r, deps, before, "stopped", { waits: CLOSED });
  if (v.state === "merged") return merged(r, deps, before, v);
  r.head = v.head ?? r.head;
  r.base = v.base ?? r.base;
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
  const seal = await deps.sealed(head);
  if (!seal.ok) return hold(r, deps, before, seal.reason);
  if (!seal.value.verified) return hold(r, deps, before, seal.value.why ?? "This build is not verified.");
  const journeys = await deps.journeys(head);
  if (!journeys.ok) return hold(r, deps, before, journeys.reason);
  const res = await outside(r, deps, "post_answer", `post_answer:${head}:${r.answers}:${r.steps.length}`, () => deps.mergeAnswer(r, head));
  if (!res) return r;
  if (!res.ok) return hold(r, deps, before, res.reason);
  r.category = res.value.category;
  const may = res.value.may && journeys.value.may;
  if (may) r.done.push(mayKey(r));
  const why = may ? null : (res.value.reasons[0] ?? journeys.value.reasons[0] ?? "A person merges this change.");
  return move(r, deps, before, "answered", { act: "post_answer", waits: why });
}

async function armIt(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const head = r.head;
  if (r.done.includes(offKey(r))) return move(r, deps, before, "waiting_for_merge", { waits: HOST_DISARMED });
  if (head === null || !r.done.includes(mayKey(r))) return move(r, deps, before, "waiting_for_merge", { waits: r.waits });
  const first = await lookFirst(r, deps, before);
  if ("over" in first) return first.over;
  if (first.v.checks === "pending") return hold(r, deps, before, "The checks on the code host are still running.");
  const rules = await deps.rules(r);
  if (!rules.ok) return rules.unsupported ? move(r, deps, before, "waiting_for_merge", { waits: rules.reason }) : hold(r, deps, before, rules.reason);
  if (!rules.value.requires_status || !rules.value.auto_merge) return move(r, deps, before, "waiting_for_merge", { waits: rules.value.say });
  if (!deps.mergeTurn(r)) return hold(r, deps, before, "Another change of this repository merges first.");
  const no = await mayStill(r, deps, before, head);
  if (no) return no;
  const res = await outside(r, deps, "arm", `arm:${head}:${r.steps.length}`, () => deps.arm(r, head));
  if (!res) return r;
  if (!res.ok) return res.unsure ? hold(r, deps, before, res.reason) : move(r, deps, before, "waiting_for_merge", { act: "arm", ok: false, waits: res.reason });
  r.armed_head = head;
  if (!deps.state().on) return switchedOff(r, deps, before); // turned off while the host was being asked
  return move(r, deps, before, "armed", { act: "arm" });
}

async function awaitMerge(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const first = await lookFirst(r, deps, before);
  if ("over" in first) return first.over;
  if (r.armed_head !== null && !first.v.armed) {
    r.armed_head = null; // it holds no other change up any more
    r.done.push(offKey(r));
    return move(r, deps, before, "waiting_for_merge", { waits: HOST_DISARMED });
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
  return r.state === "armed" ? hold(r, deps, before, null) : keep(r, deps, before);
}

/** A build arrived in preview or staging. The state moves when the last target is there. */
function placed(r: DeliveryRecord, deps: DeliverDeps, before: string, environment: "preview" | "staging", act: DeliverAct): Promise<DeliveryRecord> {
  const last = r.targets.every((t) => r.done.includes(`deploy_${environment}:${t}:${r.merge_commit}`));
  return move(r, deps, before, last ? environment : r.state, { act, undo: `take_back_${environment}` });
}

/** One place per call: preview after the merge, then staging. */
async function deployTo(r: DeliveryRecord, deps: DeliverDeps, before: string, environment: "preview" | "staging"): Promise<DeliveryRecord> {
  const commit = r.merge_commit;
  if (commit === null) return hold(r, deps, before, "The merged commit could not be read.");
  const keyOf = (target: string): string => `deploy_${environment}:${target}:${commit}`;
  const target = r.targets.find((t) => !r.done.includes(keyOf(t)));
  if (target === undefined) return move(r, deps, before, environment);
  // a preview of a goal asks first; with no Hub, or no grant ever given for the goal (the answer has a code), it goes on as before
  if (environment === "preview" && r.ids.goal !== null) {
    const g = await (deps.grant ?? askGrant)({ goal: r.ids.goal, action: "deploy.preview", environment: "preview", repo: r.repo, target, run: r.run_id ?? r.change });
    if (!g.allowed && !g.code) return hold(r, deps, before, g.ask);
  }
  const act = `deploy_${environment}` as const;
  const res = await outside(r, deps, act, keyOf(target), () => deps.deploy(environment, target, commit));
  if (!res) return r;
  if (!res.ok && !res.unsupported) return hold(r, deps, before, res.reason);
  if (!res.ok) r.done.push(keyOf(target), `no_${environment}:${target}`);
  if (res.ok && res.value.end !== "accepted") return move(r, deps, before, "stopped", { act, ok: false, waits: res.value.say });
  return placed(r, deps, before, environment, act);
}

function watch(r: DeliveryRecord, deps: DeliverDeps): void {
  const from = r.live_at === null ? deps.now().getTime() : Date.parse(r.live_at);
  r.watch_until = new Date(from + STAY_DAYS * DAY_MS).toISOString();
}

/** Production has one door: a yes that names a person. */
async function goLive(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const commit = r.merge_commit;
  if (commit === null) return hold(r, deps, before, "The merged commit could not be read.");
  const now = await deps.journeys("live", true);
  if (!now.ok) return hold(r, deps, before, now.reason);
  if (!now.value.may) return hold(r, deps, before, "What is live now fails a journey, so nothing new goes live yet.");
  const keyOf = (target: string): string => `deploy_production:${target}:${commit}`;
  const settled = (target: string): boolean => r.done.includes(keyOf(target)) || r.done.includes(`no_production:${target}`);
  const arrived = async (o: { act?: DeliverAct; by?: string | null }): Promise<DeliveryRecord> => {
    if (r.targets.some((t) => r.done.includes(keyOf(t)))) {
      r.live_at = deps.now().toISOString();
      return move(r, deps, before, "live", o);
    }
    watch(r, deps);
    return move(r, deps, before, "watching", o);
  };
  for (const target of r.targets) {
    if (settled(target)) continue;
    const yes = deps.yes(target, commit);
    if (!yes.ok && yes.unsupported) {
      r.done.push(`no_production:${target}`);
      continue;
    }
    if (!yes.ok) return hold(r, deps, before, yes.reason);
    const by = yes.value?.by.trim();
    if (!by) return hold(r, deps, before, null);
    const res = await outside(r, deps, "deploy_production", keyOf(target), () => deps.deploy("production", target, commit));
    if (!res) return r;
    if (!res.ok) return hold(r, deps, before, res.reason);
    if (res.value.end !== "accepted") return move(r, deps, before, "stopped", { act: "deploy_production", by, ok: false, waits: res.value.say });
    if (r.targets.every(settled)) return arrived({ act: "deploy_production", by });
    return move(r, deps, before, r.state, { act: "deploy_production", by, undo: "take_back_production" });
  }
  return arrived({});
}

/** A take-back: watching starts one only when blameOf is sure, and goes on with one that had begun. Take back each place, then propose the revert, then take the kind back, then pause. One per call; a part the host or target refuses for good is passed. */
async function takeItBack(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  const commit = r.merge_commit;
  if (commit === null) return hold(r, deps, before, "The merged commit could not be read.");
  const at = r.targets.map((target) => {
    const environment: Environment = r.done.includes(`deploy_production:${target}:${commit}`) ? "production" : "staging";
    return { target, environment, key: `take_back:${environment}:${target}:${commit}` };
  });
  const places = at.filter((p) => p.environment === "production" || !r.done.includes(`no_staging:${p.target}`));
  const end = notBack(r);
  const part = async <T>(act: DeliverAct, key: string, run: () => Promise<R<T>> | R<T>, to: DeliverStateName, say?: string | ((value: T) => string)): Promise<DeliveryRecord> => {
    const res = await outside(r, deps, act, key, run);
    if (!res) return r;
    if (!res.ok && (res.unsure || res.retryable)) return hold(r, deps, before, res.reason);
    if (!res.ok) r.done.push(key);
    return move(r, deps, before, to, { act, ok: res.ok, waits: act === "pause" && end ? (res.ok ? end : `${end} ${res.reason}`) : res.ok ? (act === "pause" ? null : TAKING_BACK) : res.reason, ...(res.ok && say && !(act === "pause" && end) ? { say: typeof say === "function" ? say(res.value) : say } : {}) });
  };
  const place = places.find((p) => !r.done.includes(p.key));
  if (place) return part("take_back", place.key, () => deps.takeBack(place.environment, place.target, commit, TAKING_BACK), "watching", (v) => (v.moved === false ? `A journey fails on what is live. ${v.say}` : `A journey fails on what is live, so Loki took the build back from ${place.environment} of ${place.target}.`));
  if (!r.done.includes(`revert:${commit}`)) return part("revert", `revert:${commit}`, () => deps.revert(r), "watching", REVERT_OPEN);
  if (!r.done.includes(`take_kind_back:${r.change}`)) return part("take_kind_back", `take_kind_back:${r.change}`, () => deps.takeKindBack(r, TAKING_BACK), "watching", "Loki took back what this kind of change may do by itself.");
  await deps.tell(r, end ?? SENTENCE.taken_back); // said before the pause: nothing is posted once delivery reads as off
  return part("pause", `pause:${r.change}`, () => deps.pause(`a journey fails on what is live, so the change of pull request ${r.change} was taken back`), end ? "stopped" : "taken_back", "The change was taken back and delivery of this repository is paused.");
}

const clock = (at: string): string => `${at.slice(0, 16).replace("T", " ")} UTC`;
/** Whether this change broke what fails on the live app. Sure only when its own build is the live one in every failing place, the journey passed on the build
 *  before and never on this one, and it gave a wrong answer on two separate looks. Everything else is not sure, and `why` says which part is missing. */
export function blameOf(r: DeliveryRecord, a: JourneysAsked): { sure: boolean; why: string; live_fail: LiveLook | null } {
  const unsure = (why: string, live_fail: LiveLook | null = null) => ({ sure: false, why, live_fail });
  const fails = a.fails ?? [];
  if (!fails.length || !a.looked_at) return unsure("Loki cannot tell which change broke it.");
  for (const f of fails) {
    if (f.build !== r.merge_commit) return unsure(`Build ${f.build.slice(0, 12)} is live on ${f.target}, and it is not the build of this change.`);
    if (!r.done.includes(`deploy_${f.environment}:${f.target}:${r.merge_commit}`)) return unsure(`This change did not put that build on ${f.target} itself.`);
    if (!f.ids.length) return unsure(f.why ?? "Loki cannot tell which change broke it.");
  }
  const was = r.live_fail;
  const same = was && fails.some((f) => f.target === was.target && f.build === was.build && f.ids.some((id) => was.ids.includes(id)));
  const now: LiveLook = { at: a.looked_at, target: fails[0]!.target, build: fails[0]!.build, ids: fails[0]!.ids };
  const first = same ? was : now;
  // a proxy or a network can drop one route of a good build, so a dropped connection never starts a take-back: both looks have to be wrong answers
  const dropped = fails.some((f) => f.dropped);
  if (dropped || first.dropped) return unsure("A connection was closed before the app answered, which something between Loki and the app can do too, so Loki does not say this change broke it.", dropped ? { ...now, dropped: true } : now);
  if (Date.parse(a.looked_at) - Date.parse(first.at) < JOURNEYS_EVERY * 60_000) return unsure(`It was seen to fail once, at ${clock(first.at)}. Loki looks again before it says this change broke it.`, first);
  return { sure: true, why: `Loki read that this change broke it: it failed at ${clock(first.at)} and again at ${clock(a.looked_at)}.`, live_fail: first };
}

async function watching(r: DeliveryRecord, deps: DeliverDeps, before: string): Promise<DeliveryRecord> {
  if (r.done.some((k) => k.startsWith("take_back:") || k.startsWith("revert:"))) return takeItBack(r, deps, before);
  const now = await deps.journeys("live");
  // said once for the repository, on the change that went live last
  const say = async (why: string): Promise<DeliveryRecord> => {
    if (deps.newest(r)) return hold(r, deps, before, why);
    r.waits = why;
    deps.save(r);
    return r;
  };
  if (!now.ok) return say(now.reason);
  if (!now.value.may) {
    // a failure on what is live does not say by itself which change made it: another change, or a build a person put there, may have
    const blame = deps.newest(r) ? blameOf(r, now.value) : null;
    if (blame) {
      r.fails_since ??= deps.now().toISOString();
      r.live_fail = blame.live_fail;
    }
    if (blame?.sure) return takeItBack(r, deps, before);
    return say([LIVE_FAILS, ...now.value.reasons, `${blame?.why ?? "A later change is live too."} So Loki took nothing back. A person decides.`].join(" ") + pressSay(r));
  }
  delete r.fails_since;
  delete r.live_fail;
  if (r.watch_until !== null && deps.now().getTime() > Date.parse(r.watch_until)) return move(r, deps, before, "stayed");
  return hold(r, deps, before, null);
}

/** At most one outside act per call. */
export async function step(record: DeliveryRecord, deps: DeliverDeps): Promise<DeliveryRecord> {
  const r = structuredClone(record);
  if (ended(r)) return r;
  if (r.intent?.press && deps.state().on) return r; // a person's own undo, finished by undoStep
  const before = stateSay(r);
  if (!deps.state().on) return switchedOff(r, deps, before);
  if (r.intent !== null) return afterKill(r, deps, before, r.intent);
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
        const seen = await deps.look(r);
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
    case "staging":
      return move(r, deps, before, "waiting_for_yes");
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
