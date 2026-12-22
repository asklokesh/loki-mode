// The moves of a wide change: what Loki does by itself (step) and what a person decides (act, undo). New file: plan/driver.ts moves one goal's parts and
// lands them on one branch; here every repository keeps its own pull request.
//
// The one thing that must hold: after a kill at any point the machine goes on and never starts an item twice. A start is written in two halves. The intent
// (the try, with its number, and the change id every try of this repository carries) is saved BEFORE deps.start is called. A restart that finds a try with no
// request id asks deps.follow, which looks for a run with that change id, and only when none has shown up for a minute starts the same try again (a run takes
// a few seconds to write its first line). What deps.start must give in return: when it returns (or is killed after the run exists), a run with that change id can be found by deps.follow.
import { createHash } from "node:crypto";
import { create, type CreateIn } from "./record.ts";
import { isGood, isStood } from "./counts.ts";
import { blockedBy, pickPilot, proposeWaves, withNeeds } from "./waves.ts";
import { briefFor, editWay, runEnvFor, writeWay } from "./way.ts";
import { changeIdOf } from "./record.ts";
import {
  LOKI, type ActAnswer, type Followed, type ItemTry, type RunStory, type UndoLine, type Wave, type WideAct, type WideDeps, type WideEvent, type WideEventKind,
  type WideItem, type WidePlan, type WideRecord, type WideStage, type Who,
} from "./types.ts";

const lower = (s: string): string => s.toLowerCase();
const findItem = (rec: WideRecord, repo: string): WideItem | undefined => rec.items.find((i) => lower(i.repo) === lower(repo));
const lastTry = (item: WideItem): ItemTry | undefined => item.tries[item.tries.length - 1];
const isRunning = (item: WideItem): boolean => { const t = lastTry(item); return t !== undefined && t.ended_at === null; };
const isSettled = (item: WideItem): boolean => item.state === "ended" || item.state === "left_out";
const waveItems = (rec: WideRecord, w: Wave): WideItem[] => w.repos.map((r) => findItem(rec, r)).filter((i): i is WideItem => i !== undefined);
/** How long a start that was cut off is given to show its run before the same try is started again. */
const RECOVER_AFTER_MS = 60_000;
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
  ev(rec, deps, "wide.created", o.by, { text_sha256: rec.text_sha256, only: rec.only, signs: rec.signs.length, plan: rec.plan });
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
  const pilotNames = new Set(chosen.map((c) => lower(c.repo)));
  for (const i of rec.items) {
    const c = chosen.find((x) => lower(x.repo) === lower(i.repo));
    i.wave = c ? 0 : null;
    i.pilot_why = c ? c.why : null;
  }
  rec.waves = [{ n: 0, repos: chosen.map((c) => c.repo), started_at: null, ended_at: null, let_go_by: null }];
  const proposed = proposeWaves(rec);
  for (const w of proposed) {
    const repos = w.repos.filter((r) => !pilotNames.has(lower(r)));
    for (const r of repos) { const it = findItem(rec, r); if (it) it.wave = w.n; }
    rec.waves.push({ ...w, repos });
  }
}

const itemsHash = (rec: WideRecord): string =>
  createHash("sha256").update(rec.items.map((i) => `${lower(i.repo)}\t${i.place}\t${i.wave ?? "-"}\t${i.reason}`).sort().join("\n")).digest("hex");

// ---------------------------------------------------------------- following runs

function applyFollowed(rec: WideRecord, deps: Clock, item: WideItem, t: ItemTry, f: Followed): boolean {
  const before = JSON.stringify([t.source_id, t.run_id, t.label, t.pr_url, t.pr_state, t.cost_usd, t.said, t.ended_at]);
  if (f.source_id !== null) t.source_id = f.source_id;
  if (f.run_id !== null) t.run_id = f.run_id;
  if (f.pr_url !== null) t.pr_url = f.pr_url;
  if (f.pr_state !== null) t.pr_state = f.pr_state;
  if (f.cost_usd !== null) t.cost_usd = f.cost_usd;
  if (t.ended_at === null) {
    t.said = f.ended && f.label !== null ? null : f.waits; // a try that ended with no label keeps the reason
    if (f.ended) {
      t.ended_at = deps.now();
      t.label = f.label;
      item.state = "ended";
      ev(rec, deps, "wide.item.ended", LOKI, { repo: item.repo, n: t.n, label: t.label, run_id: t.run_id, pr_url: t.pr_url, cost_usd: t.cost_usd, ...(t.said !== null ? { said: t.said } : {}) });
    }
  }
  return JSON.stringify([t.source_id, t.run_id, t.label, t.pr_url, t.pr_state, t.cost_usd, t.said, t.ended_at]) !== before;
}

/** Reads every try that goes on, and the pull request of every try that ended and is not merged or closed. */
async function refresh(rec: WideRecord, deps: WideDeps): Promise<boolean> {
  let changed = false;
  for (const item of rec.items) {
    const t = lastTry(item);
    if (!t) continue;
    if (t.ended_at === null) {
      if (t.request_id === null && t.run_id === null) continue; // the start path looks for it by change id
      changed = applyFollowed(rec, deps, item, t, await deps.follow(rec, item, t)) || changed;
    } else if ((t.pr_url !== null && t.pr_state !== "merged" && t.pr_state !== "closed") || (rec.stage === "stopped" && t.run_id !== null && t.cost_usd === null)) {
      changed = applyFollowed(rec, deps, item, t, await deps.follow(rec, item, t)) || changed;
    }
  }
  return changed;
}

// ---------------------------------------------------------------- starting

type StartResult = "started" | "ended" | "busy";
/** Starts one try. The intent is saved first; a try that already stands (a restart found it with no request id) is started again only after follow found no run. */
async function startTry(rec: WideRecord, deps: WideDeps, item: WideItem, existing: ItemTry | null): Promise<StartResult> {
  let t = existing;
  if (t === null) {
    t = {
      n: item.tries.length + 1, request_id: null, source_id: null, run_id: null, started_at: deps.now(), ended_at: null, label: null, pr_url: null,
      pr_state: null, cost_usd: null, way_sha256: wayApproved(rec) ? (rec.way?.sha256 ?? null) : null, note: item.note, said: null,
    };
    item.tries.push(t);
    item.state = "running";
    deps.save(rec);
  }
  const res = await deps.start(rec, item, briefFor(rec, item), runEnvFor(rec, item));
  if ("request_id" in res) {
    t.request_id = res.request_id;
    item.note = null;
    item.state = "running";
    ev(rec, deps, "wide.item.started", LOKI, { repo: item.repo, n: t.n, change_id: changeIdOf(rec.id, item.repo), request_id: t.request_id, recovered: existing !== null });
    deps.save(rec);
    return "started";
  }
  if (res.busy === true) {
    // Nothing began and nothing is lost: the try is taken back and the item waits for the next pass.
    item.tries.splice(item.tries.indexOf(t), 1);
    item.state = "waiting";
    deps.save(rec);
    return "busy";
  }
  t.ended_at = deps.now();
  t.label = null;
  t.said = res.refused;
  item.state = "ended";
  ev(rec, deps, "wide.item.ended", LOKI, { repo: item.repo, n: t.n, label: null, said: res.refused });
  deps.save(rec);
  return "ended";
}

/** Recovers the tries a kill left half started, then starts what may start. */
async function startPhase(rec: WideRecord, deps: WideDeps, members: WideItem[]): Promise<{ changed: boolean; busy: boolean }> {
  let changed = false;
  let busy = false;
  for (const item of members) {
    const t = lastTry(item);
    if (!t || t.ended_at !== null || t.request_id !== null || t.run_id !== null) continue;
    const f = await deps.follow(rec, item, t);
    if (f.run_id !== null || f.ended) {
      if (t.request_id === null && t.run_id === null) ev(rec, deps, "wide.item.started", LOKI, { repo: item.repo, n: t.n, change_id: changeIdOf(rec.id, item.repo), run_id: f.run_id, recovered: true });
      applyFollowed(rec, deps, item, t, f);
      deps.save(rec);
      changed = true;
      continue;
    }
    // Its process may have been started just before the kill and not have written its first line yet: wait before the same try is started again.
    if (Date.parse(deps.now()) - Date.parse(t.started_at) < RECOVER_AFTER_MS) { busy = true; continue; }
    const r = await startTry(rec, deps, item, t);
    if (r === "busy") busy = true; else changed = true;
  }
  let running = rec.items.filter(isRunning).length;
  for (const item of members) {
    if (running >= rec.plan.at_once) break;
    if (item.state !== "waiting" || isRunning(item)) continue;
    if (blockedBy(rec, item).length > 0) continue;
    const r = await startTry(rec, deps, item, null);
    if (r === "busy") busy = true;
    else { changed = true; if (r === "started") running++; }
  }
  return { changed, busy };
}

// ---------------------------------------------------------------- waves

/** The ones a person has to decide about: ended without a good label, and not let stand already. */
function badOnes(rec: WideRecord, w: Wave): WideItem[] {
  return waveItems(rec, w).filter((i) => i.state !== "left_out" && !isGood(i) && !isStood(i));
}
function hold(rec: WideRecord, deps: Clock, why: string, wave: number, repos: string[]): void {
  rec.held = { why, wave, repos };
  setStage(rec, "held", deps.now());
  ev(rec, deps, "wide.held", LOKI, { why, wave, repos });
}
/** The first ended wave that was not let go, or that waits for a person before the next one. */
function gateFailure(rec: WideRecord): { w: Wave; why: string; repos: string[] } | null {
  const last = rec.waves[rec.waves.length - 1];
  for (const w of rec.waves) {
    if (w.ended_at === null || w.let_go_by !== null) continue;
    const bad = badOnes(rec, w);
    if (bad.length > 0) {
      const total = waveItems(rec, w).filter((i) => i.state !== "left_out").length;
      return { w, why: w.n === 0 ? `Pilot: ${bad.length} of ${total} did not come out good.` : `Wave ${w.n}: ${bad.length} of ${total} did not come out good.`, repos: bad.map((i) => i.repo) };
    }
    if (rec.plan.ask_each_wave && w.n >= 1 && last !== undefined && last.n > w.n) return { w, why: `Wave ${w.n} is in. The next one waits for you.`, repos: [] };
  }
  return null;
}

/** Runs one wave a step further. */
async function runWave(rec: WideRecord, deps: WideDeps, w: Wave): Promise<boolean> {
  const members = waveItems(rec, w);
  if (w.started_at === null) {
    w.started_at = deps.now();
    for (const i of members) if (i.state !== "left_out" && i.state !== "ended") i.state = "waiting";
    ev(rec, deps, "wide.wave.started", LOKI, { n: w.n, repos: w.repos });
    deps.save(rec);
    return true;
  }
  const s = await startPhase(rec, deps, members);
  let changed = s.changed;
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
    if (waiting.length > 0) {
      const blockers = [...new Set(waiting.flatMap((i) => blockedBy(rec, i)))];
      const decidable = blockers.filter((r) => { const b = findItem(rec, r); return b !== undefined && b.state === "ended" && !isGood(b) && !isStood(b); });
      hold(rec, deps, `Wave ${w.n}: ${waiting.length} wait for ${blockers.length} that did not come out good or are not yet in a wave.`, w.n, decidable);
      deps.save(rec);
      return true;
    }
  }
  return changed;
}

async function endOfPilot(rec: WideRecord, deps: WideDeps, w: Wave): Promise<boolean> {
  const members = waveItems(rec, w);
  if (!members.some(isGood) && w.let_go_by === null && members.length > 0) {
    hold(rec, deps, "Not one pilot repository came out good.", 0, badOnes(rec, w).map((i) => i.repo));
    deps.save(rec);
    return true;
  }
  const stories: RunStory[] = [];
  for (const item of members) {
    const t = lastTry(item);
    if (item.state === "left_out" || !t || t.ended_at === null) continue;
    stories.push(await deps.story(rec, item, t));
  }
  rec.way = await writeWay(rec, stories, { ask: deps.ask, now: deps.now });
  setStage(rec, "way_waiting", deps.now());
  ev(rec, deps, "wide.way.written", LOKI, { sha256: rec.way.sha256, from_runs: rec.way.from_runs, not_shown: rec.way.not_shown.length });
  deps.save(rec);
  return true;
}

/** One move. Changes rec in place, saves it and emits through deps. True: something changed, call again. False: nothing to do until time passes or a
 *  person decides. Never decides or renames a label. */
export async function step(rec: WideRecord, deps: WideDeps): Promise<boolean> {
  switch (rec.stage) {
    case "scoping": {
      const r = await deps.scope(rec);
      rec.signs = r.signs;
      rec.items = r.items;
      rec.read = { sources: r.read.sources, read: r.read.read, unread: r.read.sources - r.read.read };
      ev(rec, deps, "wide.scope.read", LOKI, { sources: rec.read.sources, read: rec.read.read, unread: rec.read.unread, signs: rec.signs.length });
      await replan(rec, deps, LOKI, null);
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
      const gf = gateFailure(rec);
      if (gf) { hold(rec, deps, gf.why, gf.w.n, gf.repos); deps.save(rec); return true; }
      const w = rec.waves.find((x) => x.ended_at === null);
      if (!w) {
        setStage(rec, "done", deps.now());
        ev(rec, deps, "wide.done", LOKI, {});
        deps.save(rec);
        return true;
      }
      if (await runWave(rec, deps, w)) changed = true;
      if (changed) deps.save(rec);
      return changed;
    }
    case "held": case "done": case "stopped": case "way_waiting": {
      const changed = await refresh(rec, deps);
      if (changed) deps.save(rec);
      return changed;
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------- a person's decisions

type Pending = { kind: WideEventKind; data: Record<string, unknown> };
const no = (status: 400 | 403 | 404 | 409, code: Extract<ActAnswer, { ok: false }>["code"], error: string, repos?: string[]): ActAnswer =>
  repos ? { ok: false, status, code, error, repos } : { ok: false, status, code, error };
const PLAN_KEYS = ["pilot", "wave_size", "ask_each_wave", "at_once", "draft_pr"];
const isCount = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;

function mergePlan(cur: WidePlan, p: Partial<WidePlan>): WidePlan | string {
  for (const k of Object.keys(p)) if (!PLAN_KEYS.includes(k)) return `Unknown setting: ${k}`;
  const n = { ...cur, ...p };
  if (!isCount(n.pilot, 0)) return "The pilot is a whole number, 0 or more.";
  if (n.wave_size !== null && !isCount(n.wave_size, 1)) return "The wave size is a whole number, 1 or more, or not set.";
  if (!isCount(n.at_once, 1)) return "At once is a whole number, 1 or more.";
  if (typeof n.ask_each_wave !== "boolean" || typeof n.draft_pr !== "boolean") return "Ask each wave and draft pull requests are yes or no.";
  return n;
}

/** One person's decision, for the Hub's routes and the command alike. The caller has made sure that `by` is a person. repos: the repositories they are
 *  held to (lower case), null for no limit. An answer that is not ok changed nothing. */
export async function act(rec: WideRecord, a: WideAct, by: Who, deps: WideDeps, repos: readonly string[] | null): Promise<ActAnswer> {
  if (by.kind !== "person") return no(403, "not_yours", "Only a person may decide this.");
  const mine = repos === null ? null : new Set(repos.map(lower));
  const may = (r: string): boolean => mine === null || mine.has(lower(r));
  if (rec.stage === "done" || rec.stage === "stopped") return no(409, "not_waiting", "This change is over.");
  const w: WideRecord = structuredClone(rec);
  const pending: Pending[] = [];
  const at = deps.now();
  let answer: ActAnswer = { ok: true };

  if (a.act === "stop") {
    if (mine !== null && rec.items.some((i) => !mine.has(lower(i.repo)))) return no(403, "not_yours", "Stopping the whole change is for the person who asked or an admin.");
    if (a.reason.trim() === "") return no(400, "no_reason", "Say why you are stopping.");
    for (const item of w.items) {
      const t = lastTry(item);
      if (!t || t.ended_at !== null) continue;
      await deps.stop(w, item, t);
      t.ended_at = at;
      t.said = "Stopped by a person.";
      item.state = "ended";
    }
    for (const item of w.items) if (item.state === "waiting") item.state = "none"; // nothing waits any more
    w.stopped = { by, at, reason: a.reason.trim() };
    w.held = null;
    setStage(w, "stopped", at);
    pending.push({ kind: "wide.stopped", data: { reason: a.reason.trim() } });
  } else if (a.act === "scope") {
    if (rec.stage !== "scope_waiting") return no(409, "not_waiting", "The scope can be changed only while it waits for you.");
    if (mine !== null && (a.pilot !== undefined || a.plan !== undefined || a.go === true)) return no(403, "not_yours", "The pilot, the plan and Go are for the person who asked or an admin.");
    for (const s of a.set ?? []) {
      const item = findItem(w, s.repo);
      if (!item) return no(404, "no_repo", `No repository named ${s.repo} in this change.`);
      if (!may(item.repo)) return no(403, "not_yours", `${item.repo} is not one of yours.`);
      if (s.reason.trim() === "") return no(400, "no_reason", "Say why.");
      if (item.place === "unread") return no(400, "bad_plan", `${item.repo} could not be read, so it can be put neither in nor out. ${item.reason}`);
      if (s.to === "in" && item.folder === null) return no(400, "bad_plan", `${item.repo} has no checkout here, so it cannot go in.`);
      item.place = s.to;
      item.placed_by = by;
      item.reason = s.reason.trim();
      pending.push({ kind: "wide.scope.changed", data: { repo: item.repo, to: s.to, reason: item.reason } });
    }
    const pilotWas = w.plan.pilot;
    if (a.plan !== undefined) {
      const p = mergePlan(w.plan, a.plan);
      if (typeof p === "string") return no(400, "bad_plan", p);
      w.plan = p;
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
    if (a.set !== undefined || a.plan !== undefined || a.pilot !== undefined) {
      await replan(w, deps, by, explicit, w.plan.pilot !== pilotWas);
      pending.push({ kind: "wide.scope.proposed", data: { pilot: w.waves[0]?.repos ?? [], waves: w.waves.filter((x) => x.n > 0).map((x) => ({ n: x.n, repos: x.repos })) } });
    }
    if (a.go === true) {
      const ins = w.items.filter((i) => i.place === "in");
      const unsure = w.items.filter((i) => i.place === "unsure").map((i) => i.repo);
      if (unsure.length > 0) return no(400, "unsure_left", "Some repositories are still unsure: put each one in or out.", unsure);
      if (ins.length === 0) return no(400, "nothing_in", "Nothing is in the change yet.");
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
      w.way = { ...w.way, approved_by: by, approved_at: at };
      pending.push({ kind: "wide.way.approved", data: { sha256: w.way.sha256 } });
      setStage(w, "rolling", at);
    }
  } else {
    answer = actGo(w, a, by, at, mine, pending);
  }

  if (!answer.ok) return answer;
  Object.assign(rec, w);
  for (const p of pending) ev(rec, deps, p.kind, by, p.data);
  deps.save(rec);
  return { ok: true };
}

function actGo(w: WideRecord, a: Extract<WideAct, { act: "go" }>, by: Who, at: string, mine: Set<string> | null, pending: Pending[]): ActAnswer {
  if (w.stage !== "held" || w.held === null) return no(409, "not_waiting", "Nothing is waiting for you here.");
  const held = w.held;
  if (mine !== null && held.repos.some((r) => !mine.has(lower(r)))) return no(403, "not_yours", "This hold also concerns repositories that are not yours.");
  const heldNames = new Set(held.repos.map(lower));
  const chosen = new Map<string, { do: "again" | "leave_out" | "stand"; note: string | null }>();
  for (const d of a.items ?? []) {
    const item = findItem(w, d.repo);
    if (!item || !heldNames.has(lower(item.repo))) return no(404, "no_repo", `${d.repo} is not part of this hold.`);
    chosen.set(lower(item.repo), { do: d.do, note: d.note ?? a.note ?? null });
  }
  if (a.all !== undefined) for (const r of held.repos) if (!chosen.has(lower(r))) chosen.set(lower(r), { do: a.all, note: a.note ?? null });
  if (mine !== null && held.repos.length === 0) return no(403, "not_yours", "Letting the change go on is for the person who asked or an admin.");
  const undecided = held.repos.filter((r) => !chosen.has(lower(r)));
  if (undecided.length > 0) return no(400, "undecided", "Each repository needs a decision: try again, leave out, or let it stand.", undecided);
  const reopened: number[] = [];
  const stood: string[] = [];
  const leftOut: string[] = [];
  for (const r of held.repos) {
    const item = findItem(w, r);
    const d = chosen.get(lower(r));
    if (!item || !d) continue;
    if (d.do === "again") {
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
      const t = lastTry(item);
      if (t) t.stood = by;
      stood.push(item.repo);
    }
  }
  for (const n of reopened) { const rw = w.waves.find((x) => x.n === n); if (rw) { rw.ended_at = null; rw.let_go_by = null; } }
  // Deciding about one's own repositories does not let the next wave go for everybody else.
  if (reopened.length === 0 && mine === null) { const hw = w.waves.find((x) => x.n === held.wave); if (hw && hw.ended_at !== null) hw.let_go_by = by; }
  pending.push({ kind: "wide.let_go", data: { wave: held.wave, stood, left_out: leftOut, again: reopened.length > 0 } });
  w.held = null;
  const pilot = w.waves.find((x) => x.n === 0);
  // Held while the repositories were still being read: they are read again. With no pilot there is no way to approve.
  setStage(w, w.scope_approved === null ? "scoping" : wayApproved(w) || (pilot !== undefined && pilot.repos.length === 0) ? "rolling" : "pilot", at);
  return { ok: true };
}

// ---------------------------------------------------------------- taking it back

/** What taking the change back does in each repository that has an ended run, newest wave first; with apply, does it through the run's own undo. When not one
 *  can be undone, nothing is applied and wide.undo.applied is not written. */
export async function undo(rec: WideRecord, o: { apply: boolean; only: readonly string[] | null }, by: Who, deps: WideDeps, repos: readonly string[] | null): Promise<UndoLine[]> {
  if (by.kind !== "person") throw new Error("Only a person may take a change back.");
  const mine = repos === null ? null : new Set(repos.map(lower));
  const only = o.only === null ? null : new Set(o.only.map(lower));
  const todo = rec.items
    .map((item, i) => ({ item, i, t: [...item.tries].reverse().find((x) => x.ended_at !== null && x.run_id !== null) }))
    .filter((x): x is { item: WideItem; i: number; t: ItemTry } => x.t !== undefined)
    .filter((x) => (mine === null || mine.has(lower(x.item.repo))) && (only === null || only.has(lower(x.item.repo))))
    .sort((a, b) => (b.item.wave ?? -1) - (a.item.wave ?? -1) || b.i - a.i);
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
