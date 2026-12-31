// The moves of a wide change: what Loki does by itself (step) and what a person decides (act, undo). New file: plan/driver.ts moves one goal's parts and
// lands them on one branch; here every repository keeps its own pull request.
//
// The one thing that must hold: after a kill at any point the machine goes on and never starts an item twice. A start is written in two halves. The intent
// (the try, with its number, and the change id every try of this repository carries) is saved BEFORE deps.start is called. A restart that finds a try with no
// request id asks deps.follow, which looks for a run with that change id, and only when none has shown up for a minute starts the same try again (a run takes
// a few seconds to write its first line). What deps.start must give in return: when it returns (or is killed after the run exists), a run with that change id can be found by deps.follow.
// A run that is found this way is never one an earlier try of the same repository already has: the change id is the same for every try.
//
// Nothing here decides or renames a run's label; it is copied from the run. Optional deps that are absent are skipped without an error.
import { usdText } from "../measures/compute.ts";
import { createHash } from "node:crypto";
import { create, type CreateIn } from "./record.ts";
import { changeTry, forecast, isGood, isGoodLabel, isStood, pilotPast } from "./counts.ts";
import { reviewCallers, sampleOut, whyLeft } from "./scope.ts";
import { blockedBy, mergeWaits, ownerFull, ownerNo, pendingCycle, pickPilot, proposeWaves, waitsOf, withNeeds } from "./waves.ts";
import { answerNote, briefFor, editWay, headOfAnswer, runEnvFor, writeWay } from "./way.ts";
import { changeIdOf } from "./record.ts";
import {
  LOKI, type ActAnswer, type Followed, type ItemTry, type RunStory, type UndoLine, type Wave, type WideAct, type WideDeps, type WideEvent, type WideEventKind,
  type WideItem, type WideLeft, type WidePlan, type WideRecord, type WideStage, type Who,
} from "./types.ts";

const lower = (s: string): string => s.toLowerCase();
const findItem = (rec: WideRecord, repo: string): WideItem | undefined => rec.items.find((i) => lower(i.repo) === lower(repo));
const lastTry = (item: WideItem): ItemTry | undefined => item.tries[item.tries.length - 1];
const isRunning = (item: WideItem): boolean => { const t = lastTry(item); return t !== undefined && t.ended_at === null; };
const isSettled = (item: WideItem): boolean => item.state === "ended" || item.state === "left_out";
const waveItems = (rec: WideRecord, w: Wave): WideItem[] => w.repos.map((r) => findItem(rec, r)).filter((i): i is WideItem => i !== undefined);
/** How long a start that was cut off is given to show its run before the same try is started again. */
const RECOVER_AFTER_MS = 60_000;
/** What a try that a stop ended says; going on finds those tries by it. */
const STOPPED_SAID = "Stopped by a person.";
/** A run's label that only says it was stopped. */
const STOPPED_LABEL = /^(STOPPED|CANCELLED)\b/;
const wayApproved = (rec: WideRecord): boolean => rec.way !== null && rec.way.approved_by !== null;

type Clock = Pick<WideDeps, "now" | "emit">;
/** Keeps one event on the record: seq + 1, then deps.emit. The caller saves after. */
function ev(rec: WideRecord, deps: Clock, kind: WideEventKind, by: Who, data: Record<string, unknown>): void {
  rec.seq += 1;
  const e: WideEvent = { seq: rec.seq, at: deps.now(), kind, by, data };
  deps.emit(rec, e);
}
function setStage(rec: WideRecord, stage: WideStage, at: string): void { rec.stage = stage; rec.stage_since = at; }

/** Makes a record and keeps its first event, so every caller starts the same way. */
export function open(o: CreateIn, deps: Clock & Pick<WideDeps, "save">): WideRecord {
  const rec = create(o);
  ev(rec, deps, "wide.created", o.by, { text_sha256: rec.text_sha256, only: rec.only, signs: rec.signs.length, plan: rec.plan, ...(rec.example ? { example: rec.example.kind } : {}) });
  deps.save(rec);
  return rec;
}

// ---------------------------------------------------------------- the pilot and the waves

/** Chooses the pilot and the waves after it. explicit: the repositories a person named. fresh: pick again, the wanted number changed. A pilot that still holds is
 *  kept as it is, so moving one repository in or out asks no model. Only before any wave has started. */
async function replan(rec: WideRecord, deps: Pick<WideDeps, "ask" | "now">, by: Who, explicit: string[] | null, fresh = false): Promise<void> {
  const ins = rec.items.filter((i) => i.place === "in" && i.state !== "left_out");
  const before = rec.waves.find((w) => w.n === 0)?.repos ?? [];
  const keep = ins.filter((i) => i.wave === 0);
  const named = keep.some((i) => (i.pilot_why ?? "").startsWith("Chosen by "));
  let chosen: { repo: string; why: string }[] = [];
  if (explicit !== null) {
    chosen = explicit.map((r) => findItem(rec, r)).filter((i): i is WideItem => i !== undefined).map((i) => ({ repo: i.repo, why: `Chosen by ${by.id}.` }));
  } else if (!fresh && keep.length > 0 && (named || (keep.length === before.length && keep.length >= Math.min(rec.plan.pilot, ins.length)))) {
    chosen = keep.map((i) => ({ repo: i.repo, why: i.pilot_why ?? "" }));
  } else if (rec.plan.pilot > 0 && ins.length > 0) {
    const names = new Set(ins.map((i) => lower(i.repo)));
    const seen = new Set<string>();
    for (const p of await pickPilot(rec, deps.ask)) {
      const it = findItem(rec, p.repo);
      if (!it || !names.has(lower(it.repo)) || seen.has(lower(it.repo))) continue;
      seen.add(lower(it.repo));
      chosen.push({ repo: it.repo, why: p.why });
    }
  }
  chosen = withNeeds(rec, chosen); // what a chosen one needs first comes with it, or the pilot could never end
  for (const i of rec.items) {
    const c = chosen.find((x) => lower(x.repo) === lower(i.repo));
    i.wave = c ? 0 : null;
    i.pilot_why = c ? c.why : null;
  }
  rec.waves = [{ n: 0, repos: chosen.map((c) => c.repo), started_at: null, ended_at: null, let_go_by: null }];
  layWaves(rec);
}

/** The waves after the pilot, laid again from what is in: the pilot as it stands, waves that have started as they are, the rest as proposeWaves has them. */
function layWaves(rec: WideRecord): void {
  const pilot = rec.waves.find((w) => w.n === 0) ?? { n: 0, repos: [], started_at: null, ended_at: null, let_go_by: null };
  const pilotNames = new Set(pilot.repos.map(lower));
  const proposed = proposeWaves(rec);
  rec.waves = [pilot];
  for (const i of rec.items) if (i.wave !== 0) i.wave = null;
  for (const w of proposed) {
    const repos = w.repos.filter((r) => !pilotNames.has(lower(r)));
    for (const r of repos) { const it = findItem(rec, r); if (it) it.wave = w.n; }
    rec.waves.push({ ...w, repos });
  }
}

const itemsHash = (rec: WideRecord): string =>
  createHash("sha256").update(rec.items.map((i) => `${lower(i.repo)}\t${i.place}\t${i.wave ?? "-"}\t${i.reason}`).sort().join("\n")).digest("hex");

// ---------------------------------------------------------------- following runs

/** What a try that did not make it says about itself, when the follow gave it in a field of its own; else the line a refused or unfinished run left. */
function reasonOf(f: Followed, t: ItemTry): string | null {
  if (typeof f.why === "string" && f.why.trim() !== "") return f.why.trim();
  if (isGoodLabel(f.label)) return null;
  return f.waits !== null && f.waits.trim() !== "" ? f.waits.trim() : t.said;
}

/** What a follow may change on a try. */
const seenOf = (t: ItemTry): string => JSON.stringify([t.source_id, t.run_id, t.label, t.pr_url, t.pr_state, t.pr_draft, t.owner_said, t.cost_usd, t.said, t.ended_at, t.why]);
function applyFollowed(rec: WideRecord, deps: Clock, item: WideItem, t: ItemTry, f: Followed): boolean {
  const before = seenOf(t);
  if (f.source_id !== null) t.source_id = f.source_id;
  if (f.run_id !== null) t.run_id = f.run_id;
  if (f.pr_url !== null) {
    if (t.pr_url !== null && t.pr_url !== f.pr_url) { t.told_at = null; t.pr_draft = undefined; }
    t.pr_url = f.pr_url;
    if (t.pr_opened_at === undefined || t.pr_opened_at === null) t.pr_opened_at = deps.now();
  }
  if (f.pr_state !== null) t.pr_state = f.pr_state;
  if (f.pr_draft !== undefined) t.pr_draft = f.pr_draft;
  if (typeof f.owner_said === "string" && f.owner_said.trim() !== "") t.owner_said = f.owner_said.trim();
  if (f.cost_usd !== null) t.cost_usd = f.cost_usd;
  if (t.ended_at === null) {
    t.said = f.ended && f.label !== null ? null : f.waits; // a try that ended with no label keeps the reason
    if (f.ended) {
      t.ended_at = deps.now();
      t.label = f.label;
      const why = reasonOf(f, t);
      if (why !== null) t.why = why;
      // A pass that answers an owner never changes what the repository is: it was ended already, and stays so.
      if (t.kind !== "answer") item.state = "ended";
      ev(rec, deps, "wide.item.ended", LOKI, { repo: item.repo, n: t.n, label: t.label, run_id: t.run_id, pr_url: t.pr_url, cost_usd: t.cost_usd, ...(t.kind === "answer" ? { kind: "answer" } : {}), ...(t.said !== null ? { said: t.said } : {}) });
    }
  }
  return seenOf(t) !== before;
}

/** A try that was saved and has no request id: a start that a kill or a crash cut off. The run it began, if any, is found by the change id. A run that an
 *  earlier try of the same repository already has is not it (every try carries the same change id). */
async function recoverTry(rec: WideRecord, deps: WideDeps, item: WideItem, t: ItemTry): Promise<boolean> {
  const f = await deps.follow(rec, item, t);
  if (f.run_id !== null && item.tries.some((x) => x !== t && x.run_id === f.run_id)) return false;
  if (f.run_id === null && !f.ended) return false;
  ev(rec, deps, "wide.item.started", LOKI, { repo: item.repo, n: t.n, change_id: changeIdOf(rec.id, item.repo), run_id: f.run_id, recovered: true, ...(t.kind === "answer" ? { kind: "answer" } : {}) });
  applyFollowed(rec, deps, item, t, f);
  return true;
}

/** The pull request of a try is still to be read: it is open, or its state was never read. */
const prUnsettled = (t: ItemTry): boolean => t.pr_url !== null && t.pr_state !== "merged" && t.pr_state !== "closed";

/** Reads every try that goes on, finds again the ones a kill cut off, and reads the pull request of every try that ended and is not merged or closed. */
async function refresh(rec: WideRecord, deps: WideDeps): Promise<boolean> {
  let changed = false;
  for (const item of rec.items) {
    const newest = lastTry(item);
    if (!newest) continue;
    const tries = new Set<ItemTry>([newest]);
    const change = changeTry(item);
    if (change) tries.add(change);
    for (const t of tries) {
      if (t.ended_at === null) {
        if (t.request_id === null && t.run_id === null) {
          if (await recoverTry(rec, deps, item, t)) { changed = true; deps.save(rec); }
          continue;
        }
        changed = applyFollowed(rec, deps, item, t, await deps.follow(rec, item, t)) || changed;
      } else if (prUnsettled(t) || (rec.stage === "stopped" && t.run_id !== null && t.cost_usd === null)) {
        changed = applyFollowed(rec, deps, item, t, await deps.follow(rec, item, t)) || changed;
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------- numbers before Go, and the stop at an amount

/** What the tries of this change cost so far, the ones without a price counted as nothing. */
const spentSoFar = (rec: WideRecord): number => rec.items.reduce((n, i) => n + i.tries.reduce((m, t) => m + (t.cost_usd ?? 0), 0), 0);
/** plan.stop_at_usd, when a person set it, is reached: nothing more is started. */
const overAmount = (rec: WideRecord): boolean => typeof rec.plan.stop_at_usd === "number" && rec.plan.stop_at_usd > 0 && spentSoFar(rec) >= rec.plan.stop_at_usd;
const notStarted = (rec: WideRecord): WideItem[] => rec.items.filter((i) => i.place === "in" && (i.state === "none" || i.state === "waiting") && !isRunning(i));
const usd = usdText;

/** The forecast of what is still to run: from the pilot's own runs once it has some, else from the runs this Hub has ended, else no figure. */
function setForecast(rec: WideRecord, deps: Pick<WideDeps, "past">): void {
  const pilot = pilotPast(rec);
  if (pilot.length > 0) { rec.forecast = forecast(rec, pilot, "the pilot"); return; }
  let past: { usd: number; minutes: number }[] = [];
  try { past = (deps.past?.(rec) ?? []).slice(0, 20); } catch { past = []; }
  rec.forecast = forecast(rec, past, past.length > 0 ? "this hub" : "nothing yet");
}

// ---------------------------------------------------------------- starting

/** A refusal that comes from the machine, not from the repository: the host sign-in is gone or the disk is full. Starting again later is the right answer. */
const MACHINE_TROUBLE = /not signed in|sign(?:ed)?[- ]in|log(?:ged)? in|gh auth|authenticat|bad credentials|credentials|HTTP 401|token (?:has )?expired|publickey|could not read (?:username|password)|ENOSPC|no space left|not enough (?:free )?(?:disk )?space|disk (?:is )?full|out of (?:disk )?space|disk space/i;
const isMachineTrouble = (sentence: string): boolean => MACHINE_TROUBLE.test(sentence);

type StartResult = "started" | "ended" | "busy" | { machine: string };
const isMachine = (r: StartResult): r is { machine: string } => typeof r === "object";

/** Starts one try. The intent is saved first; a try that already stands (a restart found it with no request id) is started again only after follow found no run.
 *  An answer try goes on the pull request that is open and leaves the state of the repository as it is. */
async function startTry(rec: WideRecord, deps: WideDeps, item: WideItem, existing: ItemTry | null, answer?: { note: string }): Promise<StartResult> {
  let t = existing;
  const isAnswer = (t?.kind ?? (answer ? "answer" : "change")) === "answer";
  if (t === null) {
    t = {
      n: item.tries.length + 1, request_id: null, source_id: null, run_id: null, started_at: deps.now(), ended_at: null, label: null, pr_url: null,
      pr_state: null, cost_usd: null, way_sha256: wayApproved(rec) ? (rec.way?.sha256 ?? null) : null, note: isAnswer ? (answer?.note ?? null) : item.note, said: null,
      ...(isAnswer ? { kind: "answer" as const } : {}),
    };
    item.tries.push(t);
    if (!isAnswer) item.state = "running";
    deps.save(rec);
  }
  const res = await deps.start(rec, item, briefFor(rec, item), runEnvFor(rec, item));
  if ("request_id" in res) {
    t.request_id = res.request_id;
    if (!isAnswer) { item.note = null; item.blocked = null; item.state = "running"; }
    const head = isAnswer ? headOfAnswer(t) : null;
    ev(rec, deps, isAnswer ? "wide.answer.started" : "wide.item.started", LOKI, { repo: item.repo, n: t.n, change_id: changeIdOf(rec.id, item.repo), request_id: t.request_id, recovered: existing !== null, ...(head !== null ? { head } : {}) });
    deps.save(rec);
    return "started";
  }
  // The repository's own name and folder are in the sentence and say nothing about the machine: one called "login-credentials" is not trouble.
  // Only the folder and the phrases that name the repository are taken out: a short name like "auth" or "space" must not eat the trouble itself.
  const n = item.repo;
  const named = [item.folder, `in ${n}`, `of ${n} is`, `${n} has no checkout`, `${n} is no longer`, `${n} is connected`, `${n} is not connected`, `${n} is not a code`, `${n} is not one of`];
  const said = named.reduce<string>((s, own) => (own ? s.replaceAll(own, "") : s), res.refused);
  if (res.busy === true || isMachineTrouble(said)) {
    // Nothing began and nothing is lost: the try is taken back and the item waits. A machine trouble (sign-in lost, disk full) uses up no try and is held once.
    item.tries.splice(item.tries.indexOf(t), 1);
    if (!isAnswer) { item.state = "waiting"; item.blocked = res.busy === true ? (item.folder ? res.refused.replaceAll(item.folder, item.repo) : res.refused) : null; } // a machine trouble holds the change, which says why
    deps.save(rec);
    return res.busy === true ? "busy" : { machine: res.refused };
  }
  t.ended_at = deps.now();
  t.label = null;
  t.said = res.refused;
  t.why = res.refused;
  if (!isAnswer) item.state = "ended";
  ev(rec, deps, "wide.item.ended", LOKI, { repo: item.repo, n: t.n, label: null, said: res.refused, ...(isAnswer ? { kind: "answer" } : {}) });
  deps.save(rec);
  return "ended";
}

interface Phase { changed: boolean; busy: boolean; machine: string | null; amount: boolean }

/** Finds again the tries a kill left half started, and starts a try again only when no run of it showed up for a minute. */
async function recoverStarts(rec: WideRecord, deps: WideDeps, items: readonly WideItem[], into: Phase): Promise<void> {
  for (const item of items) {
    const t = lastTry(item);
    if (!t || t.ended_at !== null || t.request_id !== null || t.run_id !== null) continue;
    if (await recoverTry(rec, deps, item, t)) { deps.save(rec); into.changed = true; continue; }
    // Its process may have been started just before the kill and not have written its first line yet: wait before the same try is started again.
    if (Date.parse(deps.now()) - Date.parse(t.started_at) < RECOVER_AFTER_MS) { into.busy = true; continue; }
    const r = await startTry(rec, deps, item, t);
    if (isMachine(r)) { into.machine = r.machine; return; }
    if (r === "busy") into.busy = true; else into.changed = true;
  }
}

/** Recovers the tries a kill left half started, then starts what may start. */
async function startPhase(rec: WideRecord, deps: WideDeps, members: WideItem[]): Promise<Phase> {
  const phase: Phase = { changed: false, busy: false, machine: null, amount: false };
  await recoverStarts(rec, deps, members, phase);
  if (phase.machine !== null) return phase;
  let running = rec.items.filter(isRunning).length;
  for (const item of members) {
    if (running >= rec.plan.at_once) break;
    if (item.state !== "waiting" || isRunning(item)) continue;
    if (blockedBy(rec, item).length > 0) continue;
    if (ownerFull(rec, item) !== null) continue;
    if (overAmount(rec)) { phase.amount = true; break; }
    const r = await startTry(rec, deps, item, null);
    if (isMachine(r)) { phase.machine = r.machine; break; }
    if (r === "busy") phase.busy = true;
    else { phase.changed = true; if (r === "started") running++; }
  }
  return phase;
}

// ---------------------------------------------------------------- the owners: told once, answered

/** Owners are told, and answered, only after a person approved the way; with no pilot there is no way to approve, and the approval of the scope is the one. */
export function mayTell(rec: WideRecord): boolean {
  if (wayApproved(rec)) return true;
  const pilot = rec.waves.find((w) => w.n === 0);
  return rec.scope_approved !== null && pilot !== undefined && pilot.repos.length === 0;
}

/** One comment on each open pull request of the change, once. The comment itself is posted by deps.tell, which finds its own marker on the pull request, so a
 *  kill between the post and the note here does not post it twice. */
async function tellOwners(rec: WideRecord, deps: WideDeps): Promise<boolean> {
  if (!deps.tell || !mayTell(rec)) return false;
  let changed = false;
  for (const item of rec.items) {
    const t = changeTry(item);
    if (!t || t.ended_at === null || t.pr_state !== "open" || t.pr_url === null || (t.told_at ?? null) !== null) continue;
    const r = await deps.tell(rec, item, t);
    if (r.told) {
      t.told_at = deps.now();
      ev(rec, deps, "wide.owner.told", LOKI, { repo: item.repo, n: t.n, pr_url: t.pr_url });
      deps.save(rec);
      changed = true;
    } else if (r.said !== null && t.said !== r.said) {
      t.said = r.said; // the row says why nothing was posted
      deps.save(rec);
      changed = true;
    }
  }
  return changed;
}

/** When an owner asked for changes, or a check on the open pull request is red, and the head has not been answered yet, the same start is made again for the
 *  same change id: a try of kind "answer". It is never counted as a failure of the wave, and the same head is never answered twice. */
async function answerPass(rec: WideRecord, deps: WideDeps): Promise<{ changed: boolean; machine: string | null }> {
  const out = { changed: false, machine: null as string | null };
  if (rec.plan.answer_owners === false || !mayTell(rec)) return out;
  const phase: Phase = { changed: false, busy: false, machine: null, amount: false };
  await recoverStarts(rec, deps, rec.items.filter((i) => lastTry(i)?.kind === "answer"), phase);
  out.changed = phase.changed;
  out.machine = phase.machine;
  if (!deps.unanswered || out.machine !== null || overAmount(rec)) return out;
  let running = rec.items.filter(isRunning).length;
  for (const item of rec.items) {
    if (running >= rec.plan.at_once) break;
    const ct = changeTry(item);
    if (item.place !== "in" || item.state === "left_out" || isRunning(item) || !ct || ct.ended_at === null || ct.pr_state !== "open") continue;
    const asked = await deps.unanswered(rec, item, ct);
    if (asked === null || item.tries.some((x) => x.kind === "answer" && x.said !== STOPPED_SAID && headOfAnswer(x) === asked.head)) continue;
    const r = await startTry(rec, deps, item, null, { note: answerNote(asked.head, asked.what) });
    if (isMachine(r)) { out.machine = r.machine; return out; }
    out.changed = true;
    if (r === "started") running++;
  }
  return out;
}

// ---------------------------------------------------------------- the last search

/** Searches every source again for what is left of the old way and writes it on the record. Null: no search is wired here. A person or Loki may call it. */
export async function look(rec: WideRecord, deps: WideDeps, by: Who = LOKI): Promise<WideLeft | null> {
  if (!deps.look) return null;
  const left = await deps.look(rec);
  rec.left = left;
  ev(rec, deps, "wide.left.read", by, { places: left.places, repos_n: left.repos.filter((r) => r.places > 0).length });
  deps.save(rec);
  return left;
}

// ---------------------------------------------------------------- waves

/** The ones a person has to decide about: ended without a good label, and not let stand already. */
function badOnes(rec: WideRecord, w: Wave): WideItem[] {
  return waveItems(rec, w).filter((i) => i.state !== "left_out" && !isGood(i) && !isStood(i));
}
function hold(rec: WideRecord, deps: Clock, why: string, wave: number, repos: string[], more?: { kind: NonNullable<NonNullable<WideRecord["held"]>["kind"]>; waits?: NonNullable<WideRecord["held"]>["waits"]; owner?: string }): void {
  rec.held = { why, wave, repos, ...(more ? { kind: more.kind } : {}), ...(more?.waits ? { waits: more.waits } : {}), ...(more?.owner !== undefined ? { owner: more.owner } : {}) };
  setStage(rec, "held", deps.now());
  ev(rec, deps, "wide.held", LOKI, { why, wave, repos, ...(more ? { kind: more.kind } : {}) });
}
/** The first ended wave that was not let go, or that waits for a person before the next one. */
function gateFailure(rec: WideRecord): { w: Wave; why: string; repos: string[] } | null {
  const last = rec.waves[rec.waves.length - 1];
  for (const w of rec.waves) {
    if (w.ended_at === null || w.let_go_by !== null) continue;
    const bad = badOnes(rec, w);
    if (bad.length > 0) {
      const total = waveItems(rec, w).filter((i) => i.state !== "left_out").length;
      const head = w.n === 0 ? "Pilot" : `Wave ${w.n}`;
      return { w, why: `${head}: ${bad.length} of ${total} did not come out good.`, repos: bad.map((i) => i.repo) };
    }
    if (rec.plan.ask_each_wave && w.n >= 1 && last !== undefined && last.n > w.n) return { w, why: `Wave ${w.n} is in. The next one waits for you.`, repos: [] };
  }
  return null;
}
/** Whether a repository others waited for is merged, left out or let go: the ones that wait only for it start, and the rest are held again. */
function mergeDone(rec: WideRecord, repo: string): boolean {
  const it = findItem(rec, repo);
  if (!it || it.state === "left_out" || it.place !== "in" || isStood(it)) return true;
  const t = changeTry(it);
  return t === undefined || t.pr_url === null || t.pr_state === "merged";
}
function resumeStage(w: WideRecord): WideStage {
  const pilot = w.waves.find((x) => x.n === 0);
  return w.scope_approved === null ? "scoping" : wayApproved(w) || (pilot !== undefined && pilot.repos.length === 0) ? "rolling" : "pilot";
}

/** Holds for the repositories that are good and wait only for their pull request to be merged. */
function holdForMerge(rec: WideRecord, deps: Clock, wave: number, names: readonly string[]): void {
  const dependents = rec.items.filter((i) => i.place === "in" && (i.state === "none" || i.state === "waiting") && i.needs.some((n) => names.some((x) => lower(x) === lower(n)))).length;
  const why = names.length === 1
    ? `${names[0]} is verified and waits for its owners to merge it. ${dependents} ${dependents === 1 ? "repository depends" : "repositories depend"} on it and ${dependents === 1 ? "starts" : "start"} after that.`
    : `${names.length} verified repositories wait for their owners to merge them. ${dependents} ${dependents === 1 ? "repository depends" : "repositories depend"} on them and ${dependents === 1 ? "starts" : "start"} after that.`;
  hold(rec, deps, why, wave, [...names], { kind: "waits_merge", waits: waitsOf(rec, names) });
}

/** Runs one wave a step further. */
async function runWave(rec: WideRecord, deps: WideDeps, w: Wave): Promise<boolean> {
  const members = waveItems(rec, w);
  if (w.started_at === null) {
    w.started_at = deps.now();
    for (const i of members) if (i.state !== "left_out" && i.state !== "ended") i.state = "waiting";
    setForecast(rec, deps);
    ev(rec, deps, "wide.wave.started", LOKI, { n: w.n, repos: w.repos });
    deps.save(rec);
    return true;
  }
  // An owner who said no is asked about before anything more is opened in what is theirs.
  const said = ownerNo(rec);
  if (said) {
    const n = said.repos.length;
    hold(rec, deps, `${said.owner} closed the pull request in ${said.repo}. ${n} more of theirs ${n === 1 ? "has" : "have"} not started.`, w.n, said.repos, { kind: "owner_no", owner: said.owner });
    deps.save(rec);
    return true;
  }
  const s = await startPhase(rec, deps, members);
  let changed = s.changed;
  if (s.machine !== null) {
    hold(rec, deps, s.machine, w.n, [], { kind: "machine" });
    deps.save(rec);
    return true;
  }
  if (s.amount) {
    const left = notStarted(rec).length;
    const total = rec.items.filter((i) => i.place === "in" && i.state !== "left_out").length;
    hold(rec, deps, `Spent ${usd(spentSoFar(rec))} of the ${usd(rec.plan.stop_at_usd ?? 0)} you set. ${left} of ${total} are not started.`, w.n, [], { kind: "amount" });
    deps.save(rec);
    return true;
  }
  if (members.every(isSettled)) {
    w.ended_at = deps.now();
    w.let_go_by = null;
    const good = members.filter(isGood).length;
    ev(rec, deps, "wide.wave.ended", LOKI, { n: w.n, repos: w.repos, good, not_good: members.filter((i) => i.state !== "left_out").length - good });
    deps.save(rec);
    return true;
  }
  if (!s.busy && !rec.items.some(isRunning)) {
    const waiting = members.filter((i) => i.state === "waiting");
    // Someone who may start is kept back only by an owner's limit of open pull requests: that ends when a pull request is merged, so nobody is asked.
    if (waiting.length > 0 && !waiting.some((i) => blockedBy(rec, i).length === 0)) {
      const blockers = [...new Set(waiting.flatMap((i) => blockedBy(rec, i)))];
      const cycle = pendingCycle(rec, waiting);
      const decidable = blockers.filter((r) => { const b = findItem(rec, r); return b !== undefined && b.state === "ended" && !isGood(b) && !isStood(b); });
      const unmerged = [...new Set(waiting.flatMap((i) => mergeWaits(rec, i)))];
      if (cycle.length) hold(rec, deps, `Wave ${w.n}: ${cycle.join(", ")} depend on each other. Leave a member out of this change or stop and plan a compatible first step.`, w.n, cycle);
      else if (decidable.length === 0 && unmerged.length > 0 && unmerged.length === blockers.length) holdForMerge(rec, deps, w.n, unmerged);
      else hold(rec, deps, `Wave ${w.n}: ${waiting.length} wait for ${blockers.length} that did not come out good or are not yet in a wave.`, w.n, decidable);
      deps.save(rec);
      return true;
    }
  }
  return changed;
}

/** Names in the lines the pilot's runs removed, asked of each, that are not signs already. A run that cannot be read gives none. */
async function removedByPilot(rec: WideRecord, deps: WideDeps, members: readonly WideItem[]): Promise<string[]> {
  if (!deps.removed) return [];
  const have = new Set(rec.signs.map((s) => lower(s.query.trim())));
  const out = new Map<string, string>();
  for (const item of members) {
    const t = changeTry(item);
    if (item.state === "left_out" || !t || t.ended_at === null) continue;
    let names: string[] = [];
    try { names = await deps.removed(rec, item, t); } catch { names = []; }
    for (const n of names) { const k = n.trim(); if (k !== "" && !have.has(lower(k)) && !out.has(lower(k))) out.set(lower(k), k); }
  }
  return [...out.values()];
}

async function endOfPilot(rec: WideRecord, deps: WideDeps, w: Wave): Promise<boolean> {
  const members = waveItems(rec, w);
  if (!members.some(isGood) && w.let_go_by === null && members.length > 0) {
    hold(rec, deps, "Not one pilot repository came out good.", 0, badOnes(rec, w).map((i) => i.repo));
    deps.save(rec);
    return true;
  }
  // The round of widening from the pilot: what the runs took out of the code is looked for in the repositories that were left out. Once.
  if (deps.widen && deps.removed && !(rec.rounds ?? []).some((r) => r.from === "pilot")) {
    const extra = await removedByPilot(rec, deps, members);
    if (extra.length > 0) {
      const r = await deps.widen(rec, "pilot", extra);
      ev(rec, deps, "wide.scope.widened", LOKI, { from: "pilot", extra: extra.length, moved: r.moved });
      deps.save(rec);
    }
  }
  const stories: RunStory[] = [];
  for (const item of members) {
    const t = changeTry(item);
    if (item.state === "left_out" || !t || t.ended_at === null) continue;
    stories.push(await deps.story(rec, item, t));
  }
  rec.way = await writeWay(rec, stories, { ask: deps.ask, now: deps.now });
  setForecast(rec, deps);
  setStage(rec, "way_waiting", deps.now());
  ev(rec, deps, "wide.way.written", LOKI, { sha256: rec.way.sha256, from_runs: rec.way.from_runs, not_shown: rec.way.not_shown.length });
  deps.save(rec);
  return true;
}

/** The round of widening from what was found, once the first reading is placed: other wordings of the same thing, until a round moves no repository that an
 *  earlier round did not move already. Loki sets no number of rounds. */
async function widenFound(rec: WideRecord, deps: WideDeps): Promise<void> {
  if (!deps.widen) return;
  const seen = new Set<string>();
  for (;;) {
    const r = await deps.widen(rec, "found", []);
    ev(rec, deps, "wide.scope.widened", LOKI, { from: "found", moved: r.moved });
    const fresh = r.moved.filter((m) => !seen.has(lower(m)));
    for (const m of r.moved) seen.add(lower(m));
    if (fresh.length === 0) return;
  }
}

/** One move. Changes rec in place, saves it and emits through deps. True: something changed, call again. False: nothing to do until time passes or a
 *  person decides. Never decides or renames a label. */
export async function step(rec: WideRecord, deps: WideDeps): Promise<boolean> {
  switch (rec.stage) {
    case "scoping": {
      const r = await deps.scope(rec);
      rec.signs = r.signs;
      rec.items = r.items;
      rec.rounds = [];
      rec.read = { sources: r.read.sources, read: r.read.read, unread: r.read.sources - r.read.read };
      ev(rec, deps, "wide.scope.read", LOKI, { sources: rec.read.sources, read: rec.read.read, unread: rec.read.unread, signs: rec.signs.length });
      await widenFound(rec, deps);
      await sampleOut(rec.items);
      await replan(rec, deps, LOKI, null);
      setForecast(rec, deps);
      ev(rec, deps, "wide.scope.proposed", LOKI, { pilot: rec.waves[0]?.repos ?? [], waves: rec.waves.filter((w) => w.n > 0).map((w) => ({ n: w.n, repos: w.repos })) });
      setStage(rec, "scope_waiting", deps.now());
      deps.save(rec);
      return true;
    }
    case "pilot": {
      let changed = await refresh(rec, deps);
      const w = rec.waves.find((x) => x.n === 0);
      if (!w) return changed;
      if (w.ended_at === null) { if (await runWave(rec, deps, w)) changed = true; if (changed) deps.save(rec); return changed; }
      return (await endOfPilot(rec, deps, w)) || changed;
    }
    case "rolling": {
      let changed = await refresh(rec, deps);
      if (await tellOwners(rec, deps)) changed = true;
      const gf = gateFailure(rec);
      if (gf) { hold(rec, deps, gf.why, gf.w.n, gf.repos); deps.save(rec); return true; }
      const answered = await answerPass(rec, deps);
      if (answered.changed) changed = true;
      if (answered.machine !== null) { hold(rec, deps, answered.machine, rec.waves.find((x) => x.ended_at === null)?.n ?? 0, [], { kind: "machine" }); deps.save(rec); return true; }
      const w = rec.waves.find((x) => x.ended_at === null);
      if (!w) {
        setStage(rec, "done", deps.now());
        ev(rec, deps, "wide.done", LOKI, {});
        deps.save(rec);
        try { await look(rec, deps); } catch { /* the last search is a view; the change is done without it */ }
        return true;
      }
      if (await runWave(rec, deps, w)) changed = true;
      if (changed) deps.save(rec);
      return changed;
    }
    case "held": {
      let changed = await refresh(rec, deps);
      const h = rec.held;
      if (h !== null && h.kind === "waits_merge" && h.waits !== undefined && h.waits.some((x) => mergeDone(rec, x.repo))) {
        rec.held = null;
        setStage(rec, resumeStage(rec), deps.now());
        ev(rec, deps, "wide.let_go", LOKI, { wave: h.wave, stood: [], left_out: [], again: false, merged: true });
        deps.save(rec);
        return true;
      }
      if (await tellOwners(rec, deps)) changed = true;
      const answered = await answerPass(rec, deps);
      if (answered.changed) changed = true;
      if (changed) deps.save(rec);
      return changed;
    }
    case "done": {
      let changed = await refresh(rec, deps);
      // a pull request merged or closed since the last search: the list of what is left says so without a new search
      for (const r of rec.left?.repos ?? []) {
        const what = r.what === "new" ? "new" : whyLeft(rec.items.find((i) => i.repo === r.repo));
        if (what !== r.what) { r.what = what; changed = true; }
      }
      if (await tellOwners(rec, deps)) changed = true;
      const answered = await answerPass(rec, deps);
      if (answered.changed) changed = true;
      // Once no pull request is open any more, the old way is looked for again, so the last search says what is true after the last merge.
      if (changed && !rec.items.some((i) => changeTry(i)?.pr_state === "open")) {
        try { if (await look(rec, deps)) changed = true; } catch { /* a view only */ }
      }
      if (changed) deps.save(rec);
      return changed;
    }
    case "stopped": case "way_waiting": {
      const changed = await refresh(rec, deps);
      if (changed) deps.save(rec);
      return changed;
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------- a person's decisions

type Pending = { by?: Who; kind: WideEventKind; data: Record<string, unknown> };
const no = (status: 400 | 403 | 404 | 409, code: Extract<ActAnswer, { ok: false }>["code"], error: string, repos?: string[]): ActAnswer =>
  repos ? { ok: false, status, code, error, repos } : { ok: false, status, code, error };
const LIMIT_KEYS = ["stop_at_usd", "per_owner_open", "answer_owners"];
const PLAN_KEYS = ["pilot", "wave_size", "ask_each_wave", "at_once", "draft_pr", ...LIMIT_KEYS];
const isCount = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;

function mergePlan(cur: WidePlan, p: Partial<WidePlan>): WidePlan | string {
  for (const k of Object.keys(p)) if (!PLAN_KEYS.includes(k)) return `Unknown setting: ${k}`;
  const n = { ...cur, ...p };
  if (!isCount(n.pilot, 0)) return "The pilot is a whole number, 0 or more.";
  if (n.wave_size !== null && !isCount(n.wave_size, 1)) return "The wave size is a whole number, 1 or more, or not set.";
  if (!isCount(n.at_once, 1)) return "At once is a whole number, 1 or more.";
  if (typeof n.ask_each_wave !== "boolean" || typeof n.draft_pr !== "boolean") return "Ask each wave and draft pull requests are yes or no.";
  if (n.stop_at_usd !== undefined && n.stop_at_usd !== null && !(typeof n.stop_at_usd === "number" && Number.isFinite(n.stop_at_usd) && n.stop_at_usd > 0)) return "The amount to stop at is a number above 0, or not set.";
  if (n.per_owner_open !== undefined && n.per_owner_open !== null && !isCount(n.per_owner_open, 1)) return "Open pull requests per owner is a whole number, 1 or more, or not set.";
  if (n.answer_owners !== undefined && typeof n.answer_owners !== "boolean") return "Answering owners is yes or no.";
  return n;
}

/** One person's decision, for the Hub's routes and the command alike. The caller has made sure that `by` is a person. repos: the repositories they are
 *  held to (lower case), null for no limit. An answer that is not ok changed nothing. */
export async function act(rec: WideRecord, a: WideAct, by: Who, deps: WideDeps, repos: readonly string[] | null): Promise<ActAnswer> {
  if (by.kind !== "person") return no(403, "not_yours", "Only a person may decide this.");
  const mine = repos === null ? null : new Set(repos.map(lower));
  const may = (r: string): boolean => mine === null || mine.has(lower(r));
  if (rec.stage === "done") return no(409, "not_waiting", "This change is over.");
  if (rec.stage === "stopped") {
    if (a.act !== "go" || Object.entries(a).some(([k, v]) => k !== "act" && v !== undefined)) return no(409, "not_waiting", "This change is stopped. Go lets it go on.");
    if (mine !== null) return no(403, "not_yours", "Letting a stopped change go on is for the person who asked or an admin.");
  }
  const w: WideRecord = structuredClone(rec);
  const pending: Pending[] = [];
  const checkCallers = (): void => {
    for (const i of reviewCallers(w.items)) pending.push({ by: LOKI, kind: "wide.scope.changed", data: { repo: i.repo, to: i.place, reason: i.reason } });
  };
  const at = deps.now();
  let answer: ActAnswer = { ok: true };

  if (rec.stage === "stopped") {
    await goOn(w, deps, at, pending);
  } else if (a.act === "stop") {
    if (mine !== null && rec.items.some((i) => !mine.has(lower(i.repo)))) return no(403, "not_yours", "Stopping the whole change is for the person who asked or an admin.");
    if (a.reason.trim() === "") return no(400, "no_reason", "Say why you are stopping.");
    for (const item of w.items) {
      const t = lastTry(item);
      if (!t || t.ended_at !== null) continue;
      await deps.stop(w, item, t);
      t.ended_at = at;
      t.said = STOPPED_SAID;
      if (t.kind !== "answer") item.state = "ended";
    }
    for (const item of w.items) if (item.state === "waiting") item.state = "none"; // nothing waits any more
    w.stopped = { by, at, reason: a.reason.trim(), from: rec.stage };
    w.held = null;
    setStage(w, "stopped", at);
    pending.push({ kind: "wide.stopped", data: { reason: a.reason.trim() } });
  } else if (a.act === "scope") {
    const limitsOnly = a.plan !== undefined && Object.keys(a.plan).length > 0 && Object.keys(a.plan).every((k) => LIMIT_KEYS.includes(k)) && a.set === undefined && a.pilot === undefined && a.go !== true;
    const lateSet = rec.stage === "way_waiting" && a.set !== undefined && a.pilot === undefined && a.plan === undefined && a.go !== true;
    if (rec.stage !== "scope_waiting" && !limitsOnly && !lateSet) return no(409, "not_waiting", "The scope can be changed only while it waits for you.");
    if (mine !== null && (a.pilot !== undefined || a.plan !== undefined || a.go === true)) return no(403, "not_yours", "The pilot, the plan and Go are for the person who asked or an admin.");
    for (const s of a.set ?? []) {
      const item = findItem(w, s.repo);
      if (!item) return no(404, "no_repo", `No repository named ${s.repo} in this change.`);
      if (!may(item.repo)) return no(403, "not_yours", `${item.repo} is not one of yours.`);
      if (s.reason.trim() === "") return no(400, "no_reason", "Say why.");
      if (item.place === "unread") return no(400, "bad_plan", `${item.repo} could not be read, so it can be put neither in nor out. ${item.reason}`);
      if (s.to === "in" && item.folder === null) return no(400, "bad_plan", `${item.repo} has no checkout here, so it cannot go in.`);
      if (lateSet && item.wave === 0) return no(400, "bad_plan", `${item.repo} was tried in the pilot already, so it cannot be moved now.`);
      item.place = s.to;
      if (s.to === "in") delete item.sampled;
      item.placed_by = by;
      item.reason = s.reason.trim();
      pending.push({ kind: "wide.scope.changed", data: { repo: item.repo, to: s.to, reason: item.reason } });
    }
    // Approval can also resume a saved scope that predates the caller check. A refusal still leaves the record untouched.
    if (a.set?.length || a.go) checkCallers();
    const pilotWas = w.plan.pilot;
    if (a.plan !== undefined) {
      const p = mergePlan(w.plan, a.plan);
      if (typeof p === "string") return no(400, "bad_plan", p);
      w.plan = p;
      if (limitsOnly) pending.push({ kind: "wide.scope.changed", data: { plan: a.plan } });
      // An amount that was reached and is raised or taken off lets the change go on at once.
      if (w.held !== null && w.held.kind === "amount" && !overAmount(w)) {
        pending.push({ kind: "wide.let_go", data: { wave: w.held.wave, stood: [], left_out: [], again: false, limit: true } });
        w.held = null;
        setStage(w, resumeStage(w), at);
      }
    }
    let explicit: string[] | null = null;
    if (a.pilot !== undefined) {
      const named: string[] = [];
      for (const r of a.pilot) {
        const item = findItem(w, r);
        if (!item) return no(404, "no_repo", `No repository named ${r} in this change.`);
        if (item.place !== "in") return no(400, "bad_plan", `${item.repo} is not in the change, so it cannot be in the pilot.`);
        if (!named.includes(item.repo)) named.push(item.repo);
      }
      explicit = named;
      if (named.length === 0) w.plan.pilot = 0;
    }
    if (rec.stage === "scope_waiting" && (a.set !== undefined || a.plan !== undefined || a.pilot !== undefined)) {
      await replan(w, deps, by, explicit, w.plan.pilot !== pilotWas);
      setForecast(w, deps);
      pending.push({ kind: "wide.scope.proposed", data: { pilot: w.waves[0]?.repos ?? [], waves: w.waves.filter((x) => x.n > 0).map((x) => ({ n: x.n, repos: x.repos })) } });
    } else if (lateSet) {
      // After the pilot: what a person put in or out is given its place in the waves that have not started.
      for (const i of w.items) if (i.place !== "in" && i.wave !== 0) i.wave = null;
      layWaves(w);
      setForecast(w, deps);
      pending.push({ kind: "wide.scope.proposed", data: { pilot: w.waves[0]?.repos ?? [], waves: w.waves.filter((x) => x.n > 0).map((x) => ({ n: x.n, repos: x.repos })) } });
    }
    if (a.go === true) {
      const ins = w.items.filter((i) => i.place === "in");
      const unsure = w.items.filter((i) => i.place === "unsure").map((i) => i.repo);
      if (unsure.length > 0) return no(400, "unsure_left", "Some repositories are still unsure: put each one in or out.", unsure);
      if (ins.length === 0) return no(400, "nothing_in", "Nothing is in the change yet.");
      const cycle = pendingCycle(w, ins);
      if (cycle.length) return no(409, "bad_plan", "These repositories depend on each other. Revise the scope or plan a compatible first step before approving it.", cycle);
      w.scope_approved = { by, at, items_sha256: itemsHash(w) };
      pending.push({ kind: "wide.scope.approved", data: { items_sha256: w.scope_approved.items_sha256, in: ins.length, pilot: w.waves[0]?.repos ?? [] } });
      const pilot = w.waves.find((x) => x.n === 0);
      if (pilot && pilot.repos.length === 0) {
        pilot.started_at = at; pilot.ended_at = at; pilot.let_go_by = by; // no pilot asked for: no way to approve either
        setStage(w, "rolling", at);
      } else setStage(w, "pilot", at);
    }
  } else if (a.act === "way") {
    if (rec.stage !== "way_waiting" || w.way === null) return no(409, "not_waiting", "The way can be changed only while it waits for you.");
    if (mine !== null) return no(403, "not_yours", "The way is for the person who asked or an admin.");
    if (w.way.approved_by !== null) return no(409, "bad_way", "An approved way cannot be changed. Start a new wide change instead.");
    if (a.text !== undefined) {
      if (a.text.trim() === "") return no(400, "bad_way", "The way cannot be empty.");
      w.way = editWay(w.way, a.text, by, at);
      pending.push({ kind: "wide.way.edited", data: { sha256: w.way.sha256 } });
    }
    if (a.approve === true) {
      checkCallers();
      // The search from the pilot may have found repositories nobody has placed: the way is approved for the repositories that are placed.
      const unsure = w.items.filter((i) => i.place === "unsure").map((i) => i.repo);
      if (unsure.length > 0) return no(400, "unsure_left", "Some repositories are still unsure after the search from the pilot: put each one in or out first.", unsure);
      w.way = { ...w.way, approved_by: by, approved_at: at };
      pending.push({ kind: "wide.way.approved", data: { sha256: w.way.sha256 } });
      setStage(w, "rolling", at);
    }
  } else {
    answer = actGo(w, a, by, at, mine, pending);
  }

  if (!answer.ok) return answer;
  Object.assign(rec, w);
  for (const p of pending) ev(rec, deps, p.kind, p.by ?? by, p.data);
  deps.save(rec);
  return { ok: true };
}

/** A stopped change goes on where it was. What the stop ended is tried again (a new try, the same change id) by the next step, not here. Each such try is
 *  followed first: a run that ended with a label keeps it, and one with a pull request that is not closed is never run again. */
async function goOn(w: WideRecord, deps: WideDeps, at: string, pending: Pending[]): Promise<void> {
  const stoppedAt = w.stopped?.at ?? null, from = w.stopped?.from;
  const reopened = new Set<number>();
  for (const item of w.items) {
    const t = changeTry(item);
    if (item.place === "in" && item.state !== "left_out" && t && t.ended_at !== null && t.label === null && t.said === STOPPED_SAID) {
      const f = await deps.follow(w, item, t);
      if (f.run_id === null || !item.tries.some((x) => x !== t && x.run_id === f.run_id)) {
        applyFollowed(w, deps, item, t, f); // the try has ended: only its run, pull request and cost are taken
        if (f.ended && f.label !== null && (!STOPPED_LABEL.test(f.label) || (t.pr_url !== null && t.pr_state !== "closed"))) {
          t.label = f.label;
          t.said = null;
          const why = reasonOf(f, t);
          if (why !== null) t.why = why;
          pending.push({ by: LOKI, kind: "wide.item.ended", data: { repo: item.repo, n: t.n, label: t.label, run_id: t.run_id, pr_url: t.pr_url, cost_usd: t.cost_usd } });
        }
      }
      if (t.label !== null || (t.pr_url !== null && t.pr_state !== "closed")) continue;
      item.state = "waiting";
      item.note = item.note ?? t.note;
      if (item.wave !== null) reopened.add(item.wave);
    }
  }
  for (const rw of w.waves) {
    if (reopened.has(rw.n)) { rw.ended_at = null; rw.let_go_by = null; }
    if (rw.started_at !== null && rw.ended_at === null) for (const i of waveItems(w, rw)) if (i.state === "none") i.state = "waiting";
  }
  w.stopped = null;
  const unapproved = from === undefined && w.way !== null && !wayApproved(w);
  // Stopped by an older version while the scope waited: what a person put in and out is kept, not read again.
  const scoped = from === undefined && w.scope_approved === null && w.items.length > 0;
  setStage(w, from === "scope_waiting" || from === "way_waiting" ? from : scoped ? "scope_waiting" : unapproved ? "way_waiting" : resumeStage(w), at);
  pending.push({ kind: "wide.resumed", data: { stopped_at: stoppedAt, from: from ?? null } });
}

function actGo(w: WideRecord, a: Extract<WideAct, { act: "go" }>, by: Who, at: string, mine: Set<string> | null, pending: Pending[]): ActAnswer {
  if (w.stage !== "held" || w.held === null) return no(409, "not_waiting", "Nothing is waiting for you here.");
  const held = w.held;
  if (mine !== null && held.repos.some((r) => !mine.has(lower(r)))) return no(403, "not_yours", "This hold also concerns repositories that are not yours.");
  if ((a.others === true || a.use_version !== undefined) && held.kind !== "waits_merge") return no(409, "not_waiting", "No repository waits for a merge here.");
  if (held.kind === "amount" && overAmount(w)) return no(400, "bad_plan", `The amount you set (${usd(w.plan.stop_at_usd ?? 0)}) is reached. Raise it, or take it off, before the change goes on.`);
  const heldNames = new Set(held.repos.map(lower));
  const chosen = new Map<string, { do: "again" | "leave_out" | "stand"; note: string | null }>();
  for (const d of a.items ?? []) {
    const item = findItem(w, d.repo);
    if (!item || !heldNames.has(lower(item.repo))) return no(404, "no_repo", `${d.repo} is not part of this hold.`);
    chosen.set(lower(item.repo), { do: d.do, note: d.note ?? a.note ?? null });
  }
  // The owner closed it: nobody sends it again by one decision for all. It stands as the owner's answer.
  const closed = (r: string): boolean => { const it = findItem(w, r); return it !== undefined && changeTry(it)?.pr_state === "closed"; };
  if (a.all !== undefined) for (const r of held.repos) if (!chosen.has(lower(r))) chosen.set(lower(r), { do: a.all === "again" && closed(r) ? "stand" : a.all, note: a.note ?? null });
  // The others can go before the merge: what waits for a merge is let stand.
  if (a.others === true) for (const r of held.repos) if (!chosen.has(lower(r))) chosen.set(lower(r), { do: "stand", note: null });
  if (mine !== null && held.repos.length === 0) return no(403, "not_yours", "Letting the change go on is for the person who asked or an admin.");
  const undecided = held.repos.filter((r) => !chosen.has(lower(r)));
  if (undecided.length > 0) return no(400, "undecided", "Each repository needs a decision: try again, leave out, or let it stand.", undecided);
  const ownerSaidNo = held.kind === "owner_no";
  if (ownerSaidNo && held.repos.some((r) => chosen.get(lower(r))?.do === "stand")) return no(400, "undecided", "Nothing has run there, so nothing can stand: send each one anyway, or leave it out.", held.repos);
  const reopened: number[] = [];
  const stood: string[] = [];
  const leftOut: string[] = [];
  for (const r of held.repos) {
    const item = findItem(w, r);
    const d = chosen.get(lower(r));
    if (!item || !d) continue;
    if (d.do === "again" && ownerSaidNo) {
      // Sent although the owner said no: it may never have run. A wave that has not started takes it when it starts.
      item.note = d.note !== null && d.note.trim() !== "" ? d.note.trim() : item.note;
      if (w.waves.some((x) => x.n === item.wave && x.started_at !== null)) { item.state = "waiting"; reopened.push(item.wave!); }
    } else if (d.do === "again") {
      const t = lastTry(item);
      if (!t || t.ended_at === null) return no(409, "ended", `${item.repo} has no ended run to try again.`);
      item.state = "waiting";
      item.note = d.note !== null && d.note.trim() !== "" ? d.note.trim() : null;
      if (item.wave !== null) reopened.push(item.wave);
      pending.push({ kind: "wide.item.again", data: { repo: item.repo, n: item.tries.length + 1, note: item.note } });
    } else if (d.do === "leave_out") {
      item.state = "left_out";
      leftOut.push(item.repo);
      pending.push({ kind: "wide.item.left_out", data: { repo: item.repo } });
    } else {
      const t = changeTry(item);
      if (t) t.stood = by;
      stood.push(item.repo);
    }
  }
  if (ownerSaidNo && held.owner !== undefined) w.owner_no = [...new Set([...(w.owner_no ?? []), held.owner])];
  const version = typeof a.use_version === "string" ? a.use_version.trim() : "";
  if (version !== "") w.use_version = version;
  for (const n of reopened) { const rw = w.waves.find((x) => x.n === n); if (rw) { rw.ended_at = null; rw.let_go_by = null; } }
  // Deciding about one's own repositories does not let the next wave go for everybody else.
  if (reopened.length === 0 && mine === null && held.kind !== "machine" && held.kind !== "amount") { const hw = w.waves.find((x) => x.n === held.wave); if (hw && hw.ended_at !== null) hw.let_go_by = by; }
  pending.push({ kind: "wide.let_go", data: { wave: held.wave, stood, left_out: leftOut, again: reopened.length > 0, ...(a.others === true ? { others: true } : {}), ...(version !== "" ? { use_version: true } : {}) } });
  w.held = null;
  // Held while the repositories were still being read: they are read again. With no pilot there is no way to approve.
  setStage(w, resumeStage(w), at);
  return { ok: true };
}

// ---------------------------------------------------------------- taking it back

/** What taking the change back does in each repository that has an ended run, newest wave first; with apply, does it through the run's own undo. A repository
 *  that was answered is taken back newest pass first, the change itself last. When not one can be undone, nothing is applied and wide.undo.applied is not
 *  written. */
export async function undo(rec: WideRecord, o: { apply: boolean; only: readonly string[] | null }, by: Who, deps: WideDeps, repos: readonly string[] | null): Promise<UndoLine[]> {
  if (by.kind !== "person") throw new Error("Only a person may take a change back.");
  const mine = repos === null ? null : new Set(repos.map(lower));
  const only = o.only === null ? null : new Set(o.only.map(lower));
  const todo: { item: WideItem; i: number; k: number; t: ItemTry }[] = [];
  rec.items.forEach((item, i) => {
    if (!((mine === null || mine.has(lower(item.repo))) && (only === null || only.has(lower(item.repo))))) return;
    const made = [...item.tries].reverse().find((x) => x.kind !== "answer" && x.ended_at !== null && x.run_id !== null);
    if (!made) return;
    const after = item.tries.filter((x) => x.kind === "answer" && x.ended_at !== null && x.run_id !== null && item.tries.indexOf(x) > item.tries.indexOf(made)).reverse();
    after.forEach((t, k) => todo.push({ item, i, k, t }));
    todo.push({ item, i, k: after.length, t: made });
  });
  todo.sort((a, b) => (b.item.wave ?? -1) - (a.item.wave ?? -1) || b.i - a.i || a.k - b.k);
  let lines: UndoLine[] = [];
  for (const x of todo) lines.push(await deps.undo(rec, x.item, x.t, false));
  ev(rec, deps, "wide.undo.planned", by, { repos: lines.map((l) => l.repo), can: lines.filter((l) => l.can).length });
  deps.save(rec);
  if (o.apply && lines.some((l) => l.can)) {
    const applied: UndoLine[] = [];
    for (let k = 0; k < todo.length; k++) {
      const x = todo[k];
      const l = lines[k];
      if (!x || !l) continue;
      applied.push(l.can ? await deps.undo(rec, x.item, x.t, true) : l);
    }
    lines = applied;
    ev(rec, deps, "wide.undo.applied", by, { repos: lines.filter((l) => l.can).map((l) => l.repo), lines: lines.map((l) => ({ repo: l.repo, run_id: l.run_id, what: l.what })) });
    deps.save(rec);
  }
  return lines;
}
