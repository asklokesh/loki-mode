// loki improve loop: a ranked cause becomes a candidate change on this machine, watched first, applied only on counted evidence, taken back if
// it does not help. New file: no module owns candidate changes and their counts. Imports CORE (improve.ts, blame.ts) and the lesson store it
// applies through (pr_lessons.ts, used inside function bodies only: pr_lessons.ts imports this module back). Never improve_causes.ts or
// improve_data.ts. It starts by itself at the first step (observe: it counts and applies nothing). Writes only under the repository's improve
// store (loop.json, history.jsonl) and ~/.loki/improve/switch.json. What became of the runs' pull requests is read from the repository record
// (measures/kept.ts). No model call, no network call; it never changes a label, a check or a verdict.
// Two more candidates change what a run is given: the model it starts on and a prompt pack (a standards pack whose rules join the brief). Each is
// replayed against the stored run records, then a person tries it, then a person keeps it or takes it back: the loop makes none of those moves.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ruleMode, type RuleMode } from "../engine10/closure.ts";
import { modelRank } from "../runner/model_rank.ts";
import { nextAllowed, policyInForce, sameModel } from "../runner/router/policy.ts";
import type { LoadedPack } from "../util/knowledge.ts";
import { atomicWriteJson, withFileLockSync } from "../util/atomic.ts";
import { cleanQuoted } from "../util/redact.ts";
import { homeLokiDir } from "../util/paths.ts";
import { isDemoted, loadLessons, runLessonLine } from "../util/pr_lessons.ts";
import { isSettled, kept, settledOf, stayedOf, takenBack } from "../measures/kept.ts";
import { readOutcomes, recordDir, repoId, type RunOutcome } from "../util/repo_record.ts";
import { deployEnds, isMove, readShipJournal, sessionProblem, settled, type ActIds } from "../ship/ledger.ts";
import type { BlameLayer } from "./blame.ts";
import {
  fixPlaceOf, improveDir, improveMaxOpen, improveMinObserve, improveMinTrial, improveWindow, loopMode, readRunDir, recordBlameKey, recordOf,
  runLessonIdsOf, switchPath, wrongBlameRuns, type AppliedItem, type CandidateKind, type ImproveRecord, type LaneMain, type RunInput, runsHere,
} from "./improve.ts";

export type CandidateState = "observe" | "ready" | "trial" | "kept" | "rolled_back" | "retired";
interface ProductionTally { incidents: number; recovered: number; unknown: number }
export interface Tally { runs: string[]; n: number; recurred: number; verified: number; settled: number; kept: number; taken_back: number; production?: ProductionTally }
/** One later counted run of a candidate: which tally it is in, whether the target came back, whether the run was VERIFIED. */
export interface TallyRow { run: string; in: "observe" | "trial"; back: boolean; verified: boolean }
/** prompt_pack is proposed by a person and never written to a run's applied list: which runs carried it is read from their own events. */
export type LoopKind = CandidateKind | "prompt_pack";
/** What the stored run records say about a change before anyone tries it. `with_*`: recorded runs that already had it. No model is run. */
export interface Replay { at: string; runs: number; reach: number; back: number; verified: number; with_runs: number; with_back: number; with_verified: number }
export interface Candidate {
  id: string;                  // "c-" + first 12 hex of sha256(kind \0 layer \0 cause \0 target)
  kind: LoopKind;
  layer: BlameLayer; cause: string;
  target: string;              // lesson: the lesson id. setup_fact: cause + "\0" + subject. route_raise: the model the runs were on. prompt_pack: name@version
  also: string[];              // lesson only: other lesson ids with exactly the same source runs (one cause seen as many lines), at most 30
  text: string;                // what a session would be told, one line, at most 300 characters
  advise_only: boolean;        // true for setup_fact, and for route_raise until a replay gives a person something to try
  to?: string;                 // route_raise: the model a trial starts the work on
  replay?: Replay;
  trial_at?: string;           // route_raise and prompt_pack: when a person started the trial
  pack_sha256?: string;        // prompt_pack: the stored copy of the pack that was proposed
  state: CandidateState;
  created_at: string; source_runs: string[];
  observe: Tally;              // later counted runs where it would have applied (advice: later counted runs)
  trial: Tally;                // later counted runs where it was applied
  decided_at: string | null; reason: string | null;
  // additive (this lane): what the tallies are computed from, so a run marked wrong later can be taken out again
  source_tasks: string[];      // task_sha256 of each source run, in source_runs order
  seen_tasks: string[];        // tasks already counted for this candidate (sources and later counted runs): one run per task
  later: number;               // later counted runs, reached or not (the retire-after-10 rule)
  rows: TallyRow[];            // the tallies' rows, at most ROWS_MAX, oldest dropped first
}
export interface SeenRun {
  run_id: string; task_sha256: string | null; verdict: string | null; layer: BlameLayer | null; cause: string | null; subject: string | null; lesson_ids: string[]; applied: AppliedItem[];
  // additive (this lane): the rest of the record the loop needs, so a step never rereads a run it already tallied
  status: "ok" | "blamed" | "skipped"; run_kind: string; key: string | null; model: string | null; started_at: string | null; steps: string[];
  packs?: string[]; // name@version of the standards packs the brief loaded
}
export interface LoopLedger { v: 1; recent: SeenRun[]; candidates: Candidate[]; waiting?: number }   // ~/.loki/improve/<repo key>/loop.json; recent = the runs already tallied, at most LOKI_IMPROVE_WINDOW rows; waiting: qualifying causes with no free place
export interface LoopEvent { at: string; id: string; from: CandidateState | null; to: CandidateState; by: "loop" | "person"; who?: string; mode: RuleMode; reason: string; observe: Tally; trial: Tally }   // history.jsonl, append only

/** The file reads the loop makes, one seam so a test can count them (C2b) or make one throw (C9). */
export interface LoopIo { exists(p: string): boolean; read(p: string): string; readRun(runsDir: string, runId: string): RunInput; outcomes(repoDir: string, env: NodeJS.ProcessEnv): Map<string, RunOutcome>; now(): Date }
export const loopIo: LoopIo = { exists: (p) => existsSync(p), read: (p) => readFileSync(p, "utf8"), readRun: (d, id) => readRunDir(d, id), outcomes: (repo, env) => readOutcomes(recordDir(repoId(repo), env)), now: () => new Date() };

/** Later counted runs a candidate in observe may see before it is retired for want of reach. */
export const RETIRE_AFTER = 10;
/** The target must come back in at least this many observed runs before a lesson is worth a trial. */
export const MIN_BACK = 2;
const ROWS_MAX = 200, TASKS_MAX = 500, ALSO_MAX = 30, RUN_END_MAX = 5;
const LIVE: ReadonlySet<CandidateState> = new Set(["observe", "ready", "trial", "kept"]);
const STATES: ReadonlySet<string> = new Set(["observe", "ready", "trial", "kept", "rolled_back", "retired"]);
const KINDS: ReadonlySet<string> = new Set(["lesson", "setup_fact", "route_raise"]);
const CANDIDATE_KINDS: ReadonlySet<string> = new Set([...KINDS, "prompt_pack"]);

export const ledgerPath = (repoDir: string): string => join(improveDir(repoDir), "loop.json");
export const historyPath = (repoDir: string): string => join(improveDir(repoDir), "history.jsonl");
const envOff = (env: NodeJS.ProcessEnv): boolean => (env["LOKI_IMPROVE_LOOP"] ?? "").trim() !== "" && ruleMode("LOKI_IMPROVE_LOOP", "observe", env) === "off";
/** LOKI_NO_PR_LESSONS=1 blocks every lesson; LOKI_PR_LESSONS=1 already puts every matching lesson in every brief, so the loop has no lesson to decide. */
const lessonsBlocked = (env: NodeJS.ProcessEnv): "none" | "user" | null => (env["LOKI_NO_PR_LESSONS"] === "1" ? "none" : env["LOKI_PR_LESSONS"] === "1" ? "user" : null);
const sha12 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);
export const candidateId = (kind: LoopKind, layer: BlameLayer, cause: string, target: string): string => `c-${sha12(`${kind}\0${layer}\0${cause}\0${target}`)}`;
const emptyTally = (): Tally => ({ runs: [], n: 0, recurred: 0, verified: 0, settled: 0, kept: 0, taken_back: 0 });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A ledger read back from disk, every field checked. Null when it is not a ledger (the caller treats that as corrupt). */
function parseLedger(raw: string): LoopLedger | null {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!isObj(j) || j["v"] !== 1 || !Array.isArray(j["recent"]) || !Array.isArray(j["candidates"])) return null;
  const recent: SeenRun[] = (j["recent"] as unknown[]).filter(isObj).filter((r) => typeof r["run_id"] === "string").map((r) => ({
    run_id: String(r["run_id"]), task_sha256: strOrNull(r["task_sha256"]), verdict: strOrNull(r["verdict"]), layer: strOrNull(r["layer"]) as BlameLayer | null, cause: strOrNull(r["cause"]), subject: strOrNull(r["subject"]),
    lesson_ids: strs(r["lesson_ids"]), applied: (Array.isArray(r["applied"]) ? r["applied"] : []).filter(isObj).filter((a) => typeof a["id"] === "string").map((a) => ({ id: String(a["id"]), kind: (KINDS.has(String(a["kind"])) ? a["kind"] : "lesson") as CandidateKind, mode: (["observe", "applied", "user"].includes(String(a["mode"])) ? a["mode"] : "observe") as AppliedItem["mode"] })),
    status: (["ok", "blamed", "skipped"].includes(String(r["status"])) ? r["status"] : "skipped") as SeenRun["status"], run_kind: typeof r["run_kind"] === "string" ? r["run_kind"] : "unknown",
    key: strOrNull(r["key"]), model: strOrNull(r["model"]), started_at: strOrNull(r["started_at"]), steps: strs(r["steps"]), packs: strs(r["packs"]),
  }));
  const tally = (t: unknown): Tally => {
    if (!isObj(t)) return emptyTally();
    const p = t["production"];
    const production = isObj(p) && ["incidents", "recovered", "unknown"].every(k => Number.isSafeInteger(p[k]) && Number(p[k]) >= 0)
      && Number(p["recovered"]) <= Number(p["incidents"])
      ? { incidents: Number(p["incidents"]), recovered: Number(p["recovered"]), unknown: Number(p["unknown"]) }
      : p === undefined ? undefined : { incidents: 0, recovered: 0, unknown: 1 };
    return {
      runs: strs(t["runs"]), n: Number(t["n"]) || 0, recurred: Number(t["recurred"]) || 0, verified: Number(t["verified"]) || 0,
      settled: Number(t["settled"]) || 0, kept: Number(t["kept"]) || 0, taken_back: Number(t["taken_back"]) || 0,
      ...(production ? { production } : {}),
    };
  };
  const candidates: Candidate[] = [];
  for (const c of (j["candidates"] as unknown[]).filter(isObj)) {
    if (typeof c["id"] !== "string" || !CANDIDATE_KINDS.has(String(c["kind"])) || !STATES.has(String(c["state"])) || typeof c["target"] !== "string" || typeof c["cause"] !== "string") return null;
    candidates.push({
      id: c["id"], kind: c["kind"] as LoopKind, layer: String(c["layer"]) as BlameLayer, cause: c["cause"], target: c["target"], also: strs(c["also"]), text: String(c["text"] ?? ""),
      advise_only: c["kind"] === "prompt_pack" ? false : c["kind"] === "route_raise" ? !(c["advise_only"] === false && typeof c["to"] === "string") : c["kind"] !== "lesson" || c["advise_only"] !== false,
      ...(typeof c["to"] === "string" ? { to: c["to"] } : {}), ...(typeof c["trial_at"] === "string" ? { trial_at: c["trial_at"] } : {}),
      ...(typeof c["pack_sha256"] === "string" ? { pack_sha256: c["pack_sha256"] } : {}), ...(isObj(c["replay"]) ? { replay: c["replay"] as unknown as Replay } : {}),
      state: c["state"] as CandidateState, created_at: String(c["created_at"] ?? ""), source_runs: strs(c["source_runs"]), observe: tally(c["observe"]), trial: tally(c["trial"]),
      decided_at: strOrNull(c["decided_at"]), reason: strOrNull(c["reason"]), source_tasks: strs(c["source_tasks"]), seen_tasks: strs(c["seen_tasks"]), later: Number(c["later"]) || 0,
      rows: (Array.isArray(c["rows"]) ? c["rows"] : []).filter(isObj).filter((r) => typeof r["run"] === "string").map((r) => ({ run: String(r["run"]), in: r["in"] === "trial" ? "trial" : "observe", back: r["back"] === true, verified: r["verified"] === true })),
    });
  }
  return { v: 1, recent, candidates, ...(typeof j["waiting"] === "number" ? { waiting: j["waiting"] } : {}) };
}
const newLedger = (): LoopLedger => ({ v: 1, recent: [], candidates: [] });

/** What the loop keeps of one run. Reads nothing but the run input it is given. */
export function seenOf(repoDir: string, input: RunInput, rec: ImproveRecord = recordOf(input)): SeenRun {
  const p = rec.blame?.primary ?? null;
  const steps = [...new Set((rec.blame?.steps ?? []).map((s) => `${s.cause}\0${s.subject === null ? "" : cleanQuoted(s.subject, 120)}`))].slice(0, 10);
  return {
    run_id: rec.run_id, task_sha256: rec.task_sha256, verdict: rec.verdict, layer: p?.layer ?? null, cause: p?.cause ?? null, subject: p?.subject ? cleanQuoted(p.subject, 120) : null,
    lesson_ids: rec.status === "skipped" ? [] : runLessonIdsOf(repoDir, input.events), applied: rec.applied, status: rec.status, run_kind: rec.run_kind, key: recordBlameKey(rec),
    model: rec.model ? cleanQuoted(rec.model, 120) : null, started_at: input.events.find((e) => e.type === "run.started")?.ts ?? rec.at, steps,
    packs: [...new Set(input.events.filter((e) => e.type === "standards.brief").flatMap((e) => strs(e.data["packs"])))].slice(0, 20),
  };
}

type Production = "incident" | "recovered" | "unknown";
interface Results {
  pull: ReadonlyMap<string, { kept: boolean; taken_back: boolean }>;
  production: (run: string) => Production | undefined;
}

/** Attribute only signed payment incidents and recovery to a unique production deployment. */
function productionOf(repoDir: string, env: NodeJS.ProcessEnv, now: number): Results["production"] {
  try {
    const id = repoId(repoDir), dir = recordDir(id, env), journal = readShipJournal(dir);
    if (!journal.complete) return () => "unknown";
    const lines = journal.lines.filter(l => l.environment === "production" && l.data["rehearsal"] !== true);
    const latest = settled(lines);
    const deploys = latest.filter(l => l.kind === "deploy");
    if (!deploys.length) return () => undefined;
    const pending = new Set(latest.filter(l => isMove(l) && l.data["end"] === "started").map(l => l.target));
    const ends = new Map(deployEnds(lines).map(d => [d.id, d]));
    if (ends.size && [...ends.values()].every(d => d.status === "unconfirmed")) return run =>
      deploys.some(d => (d.data.ids as Partial<ActIds> | undefined)?.run === run) ? "unknown" : undefined;
    // read here and not at the top: ship/after_ship.ts reaches this module back, and a load that began in ship/ met names not set yet
    const { paymentIncidents } = require("../ship/after_ship.ts") as typeof import("../ship/after_ship.ts");
    const incidents = paymentIncidents(dir, id.key);
    if (!isDeepStrictEqual(journal, readShipJournal(dir))) return () => "unknown";
    const byRun = new Map<string, Production>();
    for (const deploy of deploys) {
      const run = (deploy.data["ids"] as Partial<ActIds> | undefined)?.run;
      if (typeof run !== "string" || !run) continue;
      const done = ends.get(deploy.id), started = Date.parse(deploy.at);
      const duplicate = byRun.has(run) || deploys.some(other => other !== deploy && other.target === deploy.target && other.commit === deploy.commit);
      byRun.set(run, "unknown");
      if (duplicate || !deploy.target || pending.has(deploy.target) || !deploy.commit || deploy.data["verified"] !== true ||
          !(started <= now) || !done || (done.status !== "live" && done.status !== "taken_back") ||
          !done.acts.every(at => Date.parse(at) <= now)) continue;
      const matching = incidents.filter(i => i.deploy_id === deploy.id && i.target === deploy.target &&
        i.environment === deploy.environment && i.release === deploy.commit);
      if (!matching.length || matching.some(i => !(started <= Date.parse(i.opened) && Date.parse(i.opened) <= now))) continue;
      const recovered = matching.every(i => {
        const at = Date.parse(i.recovered_at ?? "");
        return Date.parse(i.opened) <= at && at <= now;
      });
      byRun.set(run, recovered ? "recovered" : "incident");
    }
    return run => byRun.get(run);
  } catch {
    return () => "unknown";
  }
}

function resultsOf(repoDir: string, env: NodeJS.ProcessEnv, now: number): Results {
  const out = new Map<string, { kept: boolean; taken_back: boolean }>();
  try {
    for (const [run, o] of loopIo.outcomes(repoDir, env)) {
      const x = settledOf(o, stayedOf(o, now));
      if (isSettled(x)) out.set(run, { kept: kept(x), taken_back: takenBack(x) });
    }
  } catch { /* no record: nothing has settled */ }
  return { pull: out, production: productionOf(repoDir, env, now) };
}
const tallyOf = (rows: readonly TallyRow[], tally: "observe" | "trial", wrong: ReadonlySet<string>, results: Results): Tally => {
  const r = rows.filter((x) => x.in === tally && !wrong.has(x.run)), done = r.flatMap((x) => results.pull.get(x.run) ?? []);
  const production = { incidents: 0, recovered: 0, unknown: 0 };
  for (const row of r) {
    const outcome = results.production(row.run);
    if (outcome === "incident" || outcome === "recovered") production.incidents++;
    if (outcome === "recovered") production.recovered++;
    if (outcome === "unknown") production.unknown++;
  }
  return { runs: r.map((x) => x.run), n: r.length, recurred: r.filter((x) => x.back).length, verified: r.filter((x) => x.verified).length,
    settled: done.length, kept: done.filter((x) => x.kept).length, taken_back: done.filter((x) => x.taken_back).length,
    ...(production.incidents || production.unknown ? { production } : {}) };
};
/** A run that may teach or test a candidate: a task to tell runs apart, not an evaluation or test run, and not a blame a person marked wrong. */
const usable = (r: SeenRun, wrong: ReadonlySet<string>): boolean => r.task_sha256 !== null && r.run_kind !== "eval" && r.run_kind !== "test" && !wrong.has(r.run_id);
/** An advice candidate is `kept` only because a person accepted it: Loki never decides one itself. */
const accepted = (c: Candidate): boolean => c.advise_only && c.state === "kept";
const REFUSED = "refused by a person";
const userLessons = (r: SeenRun): boolean => r.applied.some((a) => a.mode === "user");
/** A change a person tries and then keeps or takes back: a prompt pack, or a model raise that has been replayed. */
const personRun = (c: Candidate): boolean => c.kind === "prompt_pack" || (c.kind === "route_raise" && !c.advise_only);
const hasCause = (c: Candidate, r: SeenRun): boolean => r.steps.some((k) => k.startsWith(`${c.cause}\0`));
/** Did this recorded run have the change (its model, or the pack in its brief)? Null: it says nothing about this change. */
function hadIt(c: Candidate, r: SeenRun): boolean | null {
  if (c.kind === "prompt_pack") return !!r.packs?.includes(c.target);
  if (r.model === null) return null;
  return c.to && sameModel(r.model, c.to) ? true : r.model === c.target ? false : null;
}
/** The problem the change is for: a pack, a run held on the model's work; a model raise, the same cause. */
const cameAgain = (c: Candidate, r: SeenRun): boolean => (c.kind === "prompt_pack" ? r.status === "blamed" && r.layer === "model" : hasCause(c, r));
const countsFor = (c: Candidate, r: SeenRun): boolean => (r.status === "ok" && r.verdict === "VERIFIED") || (r.status === "blamed" && r.layer === c.layer); // a run blamed on another layer says nothing about this change
/** Did the candidate's target come back in this run? Counted per target, never per cause group. */
function cameBack(c: Candidate, r: SeenRun): boolean {
  if (c.kind === "lesson") return r.lesson_ids.includes(c.target);
  if (c.kind === "setup_fact") return r.steps.includes(c.target);
  return r.model === c.target && r.steps.some((k) => k.startsWith(`${c.cause}\0`));
}

/** One later run against one candidate. Returns true when the candidate changed. */
function tallyRun(c: Candidate, r: SeenRun, wrong: ReadonlySet<string>): boolean {
  if (!LIVE.has(c.state) || r.started_at === null || !(r.started_at > c.created_at) || c.source_runs.includes(r.run_id) || !usable(r, wrong)) return false;
  if (c.seen_tasks.includes(r.task_sha256!) || (c.kind === "lesson" && userLessons(r))) return false;
  if (!countsFor(c, r)) return false;
  c.later += 1;
  c.seen_tasks = [...c.seen_tasks, r.task_sha256!].slice(-TASKS_MAX);
  let tally: TallyRow["in"] | null = "observe";
  if (c.kind === "lesson") { const a = r.applied.find((x) => x.id === c.target && x.kind === "lesson"); tally = a?.mode === "applied" ? "trial" : a?.mode === "observe" ? "observe" : null; } // reach: the brief matched it
  if (personRun(c)) {
    const had = hadIt(c, r);
    const side: TallyRow["in"] | null = had === null ? null : !had ? "observe" : c.trial_at && r.started_at > c.trial_at ? "trial" : null;
    if (side) c.rows = [...c.rows, { run: r.run_id, in: side, back: cameAgain(c, r), verified: r.status === "ok" && r.verdict === "VERIFIED" }].slice(-ROWS_MAX);
    return true;
  }
  const after = accepted(c) && r.started_at > c.decided_at!; // started after the person accepted the advice
  if (after) tally = "trial";
  // accepted model advice changes the model, so the same cause on any model is the problem coming back
  const back = after && c.kind === "route_raise" ? r.steps.some((k) => k.startsWith(`${c.cause}\0`)) : cameBack(c, r);
  if (tally) c.rows = [...c.rows, { run: r.run_id, in: tally, back, verified: r.status === "ok" && r.verdict === "VERIFIED" }].slice(-ROWS_MAX);
  return true;
}

/** The trial test: the target came back less often than while observed, VERIFIED is not lower, and, when both sides have settled pull requests, the
 *  share reviewed or checked that stood is not lower. Integer cross products, no float. */
function holdsUp(trial: Tally, obs: Tally): boolean {
  if (trial.n === 0 || obs.n === 0) return false;
  return trial.recurred * obs.n < obs.recurred * trial.n && trial.verified * obs.n >= obs.verified * trial.n
    && (trial.settled === 0 || obs.settled === 0 || trial.kept * obs.settled >= obs.kept * trial.settled);
}
/** The evidence the test rested on, in counts, as the end of a sentence (no closing period). */
function restsOn(trial: Tally, obs: Tally): { joined: boolean; say: string } {
  if (trial.settled === 0) return { joined: false, say: "No pull request of a run with it has settled yet, so this rests on labels only" };
  const withIt = `${trial.kept} of ${trial.settled} settled pull requests of runs with it were reviewed or checked and stood`;
  if (obs.settled === 0) return { joined: true, say: `${withIt}; none of a run before it has settled yet, so this rests on labels only` };
  return { joined: true, say: `${withIt}, against ${obs.kept} of ${obs.settled} before` };
}
const withEvidence = (head: string, trial: Tally, obs: Tally): string => { const e = restsOn(trial, obs); return e.joined ? `${head}, and ${e.say}` : `${head}. ${e.say}`; };

interface Ctx { now: string; mode: RuleMode; wrong: ReadonlySet<string>; results: Results; blocked: "none" | "user" | null; minObserve: number; minTrial: number; maxOpen: number; repoDir: string }
type Move = { c: Candidate; from: CandidateState | null; to: CandidateState; by: "loop" | "person"; who?: string; reason: string };

function move(c: Candidate, to: CandidateState, reason: string, ctx: Ctx, moves: Move[], by: "loop" | "person" = "loop"): void {
  moves.push({ c, from: c.state, to, by, reason });
  c.state = to; c.reason = reason; c.decided_at = ctx.now;
}
const countWords = (t: Tally): string => `came back in ${t.recurred} of ${t.n}`;
const productionUnknown = (c: Candidate): boolean => !!(c.observe.production?.unknown || c.trial.production?.unknown);
const productionConcern = (c: Candidate): boolean => productionUnknown(c) || !!c.trial.production?.incidents;

/** The state changes one step makes, after the tallies are up to date. */
function transitions(l: LoopLedger, ctx: Ctx, moves: Move[]): void {
  const lessonStore = l.candidates.some((c) => c.kind === "lesson" && (c.state === "trial" || c.state === "kept")) ? loadLessons(ctx.repoDir) : [];
  for (const c of l.candidates) {
    if (!LIVE.has(c.state) || (c.kind === "lesson" && ctx.blocked)) continue;
    c.observe = tallyOf(c.rows, "observe", ctx.wrong, ctx.results); c.trial = tallyOf(c.rows, "trial", ctx.wrong, ctx.results);
    if (personRun(c)) continue; // a person tries, keeps and takes back these: the counts above are all the loop adds
    const live = c.source_runs.map((r, i) => ({ r, t: c.source_tasks[i] ?? r })).filter((x) => !ctx.wrong.has(x.r));
    if (live.length < 2 || new Set(live.map((x) => x.t)).size < 2) { move(c, "retired", "fewer than 2 of its source runs are left after a blame was marked wrong", ctx, moves); continue; }
    if (c.kind === "lesson" && (c.state === "trial" || c.state === "kept")) {
      const lesson = lessonStore.find((x) => x.id === c.target);
      if (lesson && isDemoted(lesson)) { move(c, "rolled_back", "the lesson store stopped using this lesson: it was in briefs and no run with it was VERIFIED", ctx, moves); continue; }
    }
    if (c.state === "observe") {
      if (c.observe.n >= ctx.minObserve) {
        if (c.observe.recurred >= MIN_BACK) { if (!c.advise_only) move(c, "ready", `it reached ${c.observe.n} later runs and ${countWords(c.observe)}`, ctx, moves); }
        else move(c, "retired", `it reached ${c.observe.n} later runs and came back in only ${c.observe.recurred}`, ctx, moves);
      } else if (c.later >= RETIRE_AFTER) move(c, "retired", `it reached only ${c.observe.n} of ${c.later} later runs`, ctx, moves);
    } else if (c.state === "trial" && c.trial.n >= ctx.minTrial) {
      if (!holdsUp(c.trial, c.observe)) move(c, "rolled_back", withEvidence(`with it the target ${countWords(c.trial)} runs (${c.trial.verified} VERIFIED), against ${c.observe.recurred} of ${c.observe.n} before (${c.observe.verified} VERIFIED)`, c.trial, c.observe), ctx, moves);
      else if (!productionConcern(c)) move(c, "kept", withEvidence(`it did not get worse: ${countWords(c.observe)} runs before, ${countWords(c.trial)} with it`, c.trial, c.observe), ctx, moves);
    } else if (c.state === "kept" && !c.advise_only) {
      // the newest runs with it, and the newest of them that have settled (results arrive weeks after the run)
      const rows = c.rows.filter((x) => x.in === "trial" && !ctx.wrong.has(x.run));
      const last = tallyOf(rows.slice(-ctx.minTrial), "trial", ctx.wrong, ctx.results), done = tallyOf(rows.filter((x) => ctx.results.pull.has(x.run)).slice(-ctx.minTrial), "trial", ctx.wrong, ctx.results);
      const newest: Tally = { ...last, settled: done.settled, kept: done.kept, taken_back: done.taken_back };
      if (newest.n >= ctx.minTrial && !holdsUp(newest, c.observe)) move(c, "rolled_back", withEvidence(`on its newest ${newest.n} runs with it the target ${countWords(newest)} (${newest.verified} VERIFIED), against ${c.observe.recurred} of ${c.observe.n} before (${c.observe.verified} VERIFIED)`, newest, c.observe), ctx, moves);
    }
  }
  if (ctx.mode === "enforce" && !ctx.blocked && !l.candidates.some((c) => c.state === "trial")) {
    const next = l.candidates.filter((c) => c.state === "ready" && c.kind === "lesson" && !c.advise_only && !productionUnknown(c)).sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1))[0];
    if (next) move(next, "trial", "the loop is in enforce mode and this was the oldest ready candidate", ctx, moves);
  }
}

interface Proposal { c: Candidate; tasks: number; runs: number }
/** The rank of the model a run could be moved to (the last one the model policy allows; it reads the environment, so it is computed here). */
const topRankOf = (models: readonly (string | null)[]): number => modelRank(policyInForce("claude", models.find((m): m is string => !!m) ?? "opus").build.at(-1)!);

/** New candidates from the runs already tallied: one target shared by 2 or more blamed runs on 2 or more distinct tasks. */
function proposals(l: LoopLedger, ctx: Ctx): { fresh: Proposal[] } {
  const rows = l.recent.filter((r) => r.status === "blamed" && usable(r, ctx.wrong));
  const have = new Set(l.candidates.map((c) => c.id)), covered = new Set(l.candidates.filter((c) => c.kind === "lesson").flatMap((c) => [c.target, ...c.also]));
  const out: Proposal[] = [];
  const mk = (kind: CandidateKind, layer: BlameLayer, cause: string, target: string, src: SeenRun[], text: string, also: string[] = []): void => {
    const id = candidateId(kind, layer, cause, target);
    if (have.has(id)) return; // a retired or rolled-back candidate is never proposed again from the same runs
    const tasks = src.map((r) => r.task_sha256!);
    out.push({ c: {
      id, kind, layer, cause, target, also, text: cleanQuoted(text, 300), advise_only: kind !== "lesson", state: "observe", created_at: ctx.now, source_runs: src.map((r) => r.run_id),
      observe: emptyTally(), trial: emptyTally(), decided_at: null, reason: null, source_tasks: tasks, seen_tasks: [...new Set(tasks)], later: 0, rows: [],
    }, tasks: new Set(tasks).size, runs: src.length });
  };
  const enough = (src: SeenRun[]): boolean => src.length >= 2 && new Set(src.map((r) => r.task_sha256)).size >= 2;
  const mostCause = (src: SeenRun[]): string => { const n = new Map<string, number>(); for (const r of src) n.set(r.cause ?? "", (n.get(r.cause ?? "") ?? 0) + 1); return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0]; };

  // lesson: a model run whose own events teach a RECURRING run lesson; one candidate per set of source runs
  if (!ctx.blocked) {
    const byId = new Map<string, SeenRun[]>();
    for (const r of rows) if (r.layer === "model" && !userLessons(r)) for (const id of r.lesson_ids) if (!covered.has(id)) byId.set(id, [...(byId.get(id) ?? []), r]);
    const bySet = new Map<string, { ids: string[]; src: SeenRun[] }>();
    for (const [id, src] of byId) {
      if (!enough(src)) continue;
      const k = src.map((r) => r.run_id).sort().join("\0"), g = bySet.get(k);
      if (g) g.ids.push(id); else bySet.set(k, { ids: [id], src });
    }
    const store = bySet.size ? loadLessons(ctx.repoDir) : [];
    for (const { ids, src } of bySet.values()) {
      const models = src.map((r) => r.model);
      if (fixPlaceOf({ layer: "model", models, hasRunLesson: true, topRank: topRankOf(models) }) !== "brief_or_lesson") continue; // no stronger default model and no setting here: training data, not a lesson
      const [target, ...also] = ids.sort(), lesson = store.find((x) => x.id === target);
      mk("lesson", "model", mostCause(src), target!, src, lesson ? runLessonLine(lesson).replace(/^- /, "").trim() : `a lesson from earlier runs (${target})`, also.slice(0, ALSO_MAX));
    }
  }
  // setup fact (advice only): a tool or environment cause with a subject, every source run reached a session (it has a task)
  const bySetup = new Map<string, SeenRun[]>();
  for (const r of rows) if ((r.layer === "tool" || r.layer === "environment") && r.cause && r.subject) { const t = `${r.cause}\0${r.subject}`; bySetup.set(t, [...(bySetup.get(t) ?? []), r]); }
  for (const [t, src] of bySetup) if (enough(src)) { const [cause, subject] = t.split("\0") as [string, string]; mk("setup_fact", src[0]!.layer!, cause, t, src, `Runs here stop on the same setup problem (${cause}: ${subject}). Fix it on this machine or in the checkout before the next run.`); }
  // route raise (advice only): the fix place is the model the work starts on
  const byRoute = new Map<string, SeenRun[]>();
  for (const r of rows) if (r.model && r.cause && (r.layer === "routing" || (r.layer === "model" && r.lesson_ids.length === 0))) { const k = `${r.layer}\0${r.cause}\0${r.model}`; byRoute.set(k, [...(byRoute.get(k) ?? []), r]); }
  for (const [k, src] of byRoute) {
    if (!enough(src)) continue;
    const [layer, cause, model] = k.split("\0") as [BlameLayer, string, string];
    if (layer === "model" && fixPlaceOf({ layer, models: src.map((r) => r.model), hasRunLesson: false, topRank: topRankOf(src.map((r) => r.model)) }) !== "route") continue;
    mk("route_raise", layer, cause, model, src, `Runs on ${model} keep ending the same way (${cause}). Starting the work on a stronger model is the change to try: loki start --dev-model <model>.`);
  }
  return { fresh: out.sort((a, b) => b.tasks - a.tasks || b.runs - a.runs || (a.c.id < b.c.id ? -1 : 1)) };
}

/** The step's work on a ledger it already holds the lock for. Pure but for the run reads (through loopIo) and the lesson store reads. */
export function stepLedger(l: LoopLedger, repoDir: string, env: NodeJS.ProcessEnv, mode: RuleMode, maxRuns: number): { moves: Move[]; changed: boolean } {
  const at = loopIo.now();
  const ctx: Ctx = { now: at.toISOString(), mode, wrong: new Set(), results: resultsOf(repoDir, env, at.getTime()), blocked: lessonsBlocked(env), minObserve: improveMinObserve(env), minTrial: improveMinTrial(env), maxOpen: improveMaxOpen(env), repoDir };
  const before = new Map(l.candidates.map((c) => [c.id, JSON.stringify([c.observe, c.trial])]));
  const window = improveWindow(env), seen = new Set(l.recent.map((r) => r.run_id));
  let runs: { id: string; dir: string }[] = [];
  try { runs = runsHere(repoDir, env).slice(-window); } catch { runs = []; }
  const fresh: SeenRun[] = [];
  for (const { id, dir } of runs.filter((x) => !seen.has(x.id)).slice(0, Math.max(0, maxRuns))) { // oldest unseen first; the next step catches up on the rest
    let r: SeenRun;
    try {
      const input = loopIo.readRun(dirname(dir), id), rec = recordOf(input);
      if (rec.skip === "running") continue; // its owner is alive and it has no final record: a later step reads it
      r = seenOf(repoDir, input, rec);
    } catch { r = { run_id: id, task_sha256: null, verdict: null, layer: null, cause: null, subject: null, lesson_ids: [], applied: [], status: "skipped", run_kind: "unknown", key: null, model: null, started_at: null, steps: [] }; } // a folder that cannot be read is kept as skipped, so it never eats the next step's budget
    fresh.push(r);
  }
  const keys = new Map<string, string>();
  for (const r of [...l.recent, ...fresh]) if (r.key) keys.set(r.run_id, r.key);
  ctx.wrong = wrongBlameRuns(repoDir, keys);
  const moves: Move[] = [];
  let changed = fresh.length > 0;
  for (const r of fresh) for (const c of l.candidates) if (!(c.kind === "lesson" && ctx.blocked) && tallyRun(c, r, ctx.wrong)) changed = true;
  l.recent = [...l.recent, ...fresh].slice(-window);
  const { fresh: props } = proposals(l, ctx), open = l.candidates.filter((c) => c.state === "observe" || c.state === "ready").length, free = Math.max(0, ctx.maxOpen - open);
  for (const p of props.slice(0, free)) { l.candidates.push(p.c); moves.push({ c: p.c, from: null, to: "observe", by: "loop", reason: `${p.runs} runs on ${p.tasks} tasks share it` }); }
  const waiting = Math.max(0, props.length - free);
  if ((l.waiting ?? 0) !== waiting) { changed = true; if (waiting) l.waiting = waiting; else delete l.waiting; }
  transitions(l, ctx, moves);
  for (const c of l.candidates) { // the tallies shown are the ones the rows give now (a wrong mark takes a run out)
    c.observe = tallyOf(c.rows, "observe", ctx.wrong, ctx.results); c.trial = tallyOf(c.rows, "trial", ctx.wrong, ctx.results);
    if (before.get(c.id) !== JSON.stringify([c.observe, c.trial])) changed = true;
  }
  return { moves, changed: changed || moves.length > 0 };
}

function writeOut(repoDir: string, l: LoopLedger, moves: readonly Move[], mode: RuleMode, now: string): void {
  mkdirSync(improveDir(repoDir), { recursive: true });
  atomicWriteJson(ledgerPath(repoDir), l);
  if (!moves.length) return;
  const lines = moves.map((m) => JSON.stringify({ at: now, id: m.c.id, from: m.from, to: m.to, by: m.by, ...(m.who ? { who: m.who } : {}), mode, reason: m.reason, observe: m.c.observe, trial: m.c.trial } satisfies LoopEvent)).join("\n") + "\n";
  appendFileSync(historyPath(repoDir), lines);
}

type Held = { ledger: LoopLedger; existed: boolean };
/** Reads the ledger under the lock; a corrupt one is kept beside it as loop.json.bad and the loop starts again from an empty ledger. */
function readHeld(repoDir: string): Held {
  const p = ledgerPath(repoDir);
  if (!loopIo.exists(p)) return { ledger: newLedger(), existed: false };
  const raw = loopIo.read(p), l = parseLedger(raw);
  if (l) return { ledger: l, existed: true };
  try { atomicWriteJson(`${p}.bad`, { raw: raw.slice(0, 1 << 20) }); } catch { /* the copy is evidence only */ }
  return { ledger: newLedger(), existed: false };
}

/** One step of the loop over new run folders; the first one makes the ledger. Never throws; null when the switch is off or the lock is held.
 *  With the switch off nothing is read or written (C2b). At run end (wait false) a held lock means another step is running: this one does nothing
 *  and the next step catches up. */
export function stepLoop(repoDir: string, env: NodeJS.ProcessEnv = process.env, o: { maxRuns?: number; wait?: boolean } = {}): LoopLedger | null {
  return stepLoopDetail(repoDir, env, o).ledger;
}
export function stepLoopDetail(repoDir: string, env: NodeJS.ProcessEnv = process.env, o: { maxRuns?: number; wait?: boolean } = {}): { ledger: LoopLedger | null; busy: boolean } {
  try {
    if (envOff(env)) return { ledger: null, busy: false };
    const mode = loopMode(env);
    if (mode === "off") return { ledger: null, busy: false };
    const maxRuns = o.maxRuns ?? (o.wait ? improveWindow(env) : RUN_END_MAX);
    try {
      return withFileLockSync(ledgerPath(repoDir), () => {
        const h = readHeld(repoDir), r = stepLedger(h.ledger, repoDir, env, mode, maxRuns);
        if (r.changed || !h.existed) writeOut(repoDir, h.ledger, r.moves, mode, loopIo.now().toISOString());
        return { ledger: h.ledger, busy: false };
      }, o.wait ? { timeoutMs: 10_000 } : { timeoutMs: 0, pollMs: 1 });
    } catch (e) { return { ledger: null, busy: /timed out/.test(String((e as Error)?.message ?? e)) }; }
  } catch { return { ledger: null, busy: false }; }
}

/** The brief's one read: loop.json only, no lock, no step; [] when off, absent or unreadable. Lesson candidates only, in a live state. */
export function liveLessonCandidates(repoDir: string, env: NodeJS.ProcessEnv = process.env): Candidate[] {
  try {
    if (envOff(env) || env["LOKI_NO_PR_LESSONS"] === "1") return [];
    const p = ledgerPath(repoDir);
    if (!loopIo.exists(p)) return [];
    if (loopMode(env) === "off") return [];
    const l = parseLedger(loopIo.read(p));
    return l ? l.candidates.filter((c) => c.kind === "lesson" && !c.advise_only && LIVE.has(c.state) && !(c.state === "kept" && productionConcern(c))) : [];
  } catch { return []; }
}

// ---- routing and prompt packs: replay over the stored records, and what a run start reads

const packPath = (repoDir: string, sha: string): string => join(improveDir(repoDir), "packs", `${sha.slice(0, 12)}.json`);
/** read at the call and not at the top, as for ship/after_ship.ts above: this module is reached from the lesson store */
const knowledge = (): typeof import("../util/knowledge.ts") => require("../util/knowledge.ts") as typeof import("../util/knowledge.ts");

/** The stored copy of a proposed pack, only while its bytes are the ones proposed. */
function storedPack(repoDir: string, c: Candidate): LoadedPack | null {
  try {
    if (!c.pack_sha256) return null;
    const text = loopIo.read(packPath(repoDir, c.pack_sha256));
    if (createHash("sha256").update(text).digest("hex") !== c.pack_sha256) return null;
    const v = knowledge().validatePack(JSON.parse(text));
    return "pack" in v && `${v.pack.name}@${v.pack.version}` === c.target ? { ...v.pack, source: `improvement loop ${c.id}` } : null;
  } catch { return null; }
}

/** Kept, or on trial with fewer runs than a decision needs: after that the change waits, off, for a person to keep it. */
function inForce(repoDir: string, env: NodeJS.ProcessEnv): Candidate[] {
  try {
    if (envOff(env) || !loopIo.exists(ledgerPath(repoDir)) || loopMode(env) === "off") return [];
    const l = parseLedger(loopIo.read(ledgerPath(repoDir))), min = improveMinTrial(env);
    return l ? l.candidates.filter((c) => personRun(c) && ((c.state === "kept" && !productionConcern(c)) || (c.state === "trial" && c.trial.n < min))) : [];
  } catch { return []; }
}
/** The model raise a person is trying or kept here, newest decision first, or null. The caller applies it only where neither a person nor the
 *  project named a model, and only within what they allow. */
export function liveRoute(repoDir: string, env: NodeJS.ProcessEnv = process.env): { id: string; from: string; to: string; state: CandidateState } | null {
  const c = inForce(repoDir, env).filter((x) => x.kind === "route_raise" && x.to).sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at)))[0];
  return c ? { id: c.id, from: c.target, to: c.to!, state: c.state } : null;
}
/** The prompt packs a person is trying or kept here. */
export function livePacks(repoDir: string, env: NodeJS.ProcessEnv = process.env): LoadedPack[] {
  return inForce(repoDir, env).filter((c) => c.kind === "prompt_pack").flatMap((c) => storedPack(repoDir, c) ?? []);
}

/** Counts the change against the runs already on record, one per task. `rows` are the runs it would have changed: the "before" side of a trial. */
function replayOver(c: Candidate, l: LoopLedger, wrong: ReadonlySet<string>, now: string): { out: Replay; rows: TallyRow[]; tasks: string[] } {
  const out: Replay = { at: now, runs: l.recent.length, reach: 0, back: 0, verified: 0, with_runs: 0, with_back: 0, with_verified: 0 };
  const tasks = new Set<string>(), rows: TallyRow[] = [];
  for (const r of l.recent) {
    if (r.status === "skipped" || !usable(r, wrong) || !countsFor(c, r)) continue;
    const had = hadIt(c, r), back = cameAgain(c, r), verified = r.status === "ok" && r.verdict === "VERIFIED";
    if (had === null) continue;
    if (had) { out.with_runs++; if (back) out.with_back++; if (verified) out.with_verified++; continue; }
    if (tasks.has(r.task_sha256!)) continue;
    tasks.add(r.task_sha256!);
    out.reach++; if (back) out.back++; if (verified) out.verified++;
    rows.push({ run: r.run_id, in: "observe", back, verified });
  }
  return { out, rows, tasks: [...tasks] };
}
const replaySay = (c: Candidate, p: Replay): string => {
  const had = c.kind === "prompt_pack" ? "had this pack in their brief" : `started on ${c.to}`;
  return `Replay of ${p.runs} recorded runs (records only, no model run): of ${p.reach} it would have changed, ${p.back} had the problem and ${p.verified} ended VERIFIED. ${p.with_runs ? `Of ${p.with_runs} recorded runs that ${had}, ${p.with_back} had it and ${p.with_verified} ended VERIFIED.` : `No recorded run ${had}.`}`;
};

/** A person proposes a prompt pack file as a candidate. Nothing is added to any run until they try it. */
export function proposePack(repoDir: string, file: string, by: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; say: string } {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  try {
    const session = sessionProblem(env);
    if (session) return no(session);
    const mode = envOff(env) ? "off" : loopMode(env);
    if (mode === "off") return no("the loop is off, so nothing is proposed. Turn it on with: loki improve loop observe");
    const k = knowledge(), path = resolve(repoDir, file);
    if (!statSync(path).isFile() || statSync(path).size > k.STD_LIMITS.packBytes) return no(`a pack is one file of at most ${k.STD_LIMITS.packBytes} bytes`);
    const text = readFileSync(path, "utf8"), v = k.validatePack(JSON.parse(text));
    if ("error" in v) return no(`not a standards pack: ${cleanQuoted(v.error, 240)}`);
    if (!v.pack.rules.length) return no("this pack has no rules, so it would add nothing to a brief");
    if (k.standardsConfigured(repoDir, env) && k.loadStandardsPacks(repoDir, env).packs.some((p) => p.name === v.pack.name)) return no(`a pack named ${v.pack.name} is already in use here, so the two could not be told apart`);
    const sha = createHash("sha256").update(text).digest("hex"), target = `${v.pack.name}@${v.pack.version}`;
    return withFileLockSync(ledgerPath(repoDir), () => {
      const l = readHeld(repoDir).ledger, id = candidateId("prompt_pack", "model", "", `${target}@${sha}`), at = loopIo.now().toISOString();
      if (l.candidates.some((c) => c.id === id)) return no(`${id} is that pack already. See it with: loki improve loop`);
      mkdirSync(join(improveDir(repoDir), "packs"), { recursive: true });
      writeFileSync(packPath(repoDir, sha), text);
      const c: Candidate = {
        id, kind: "prompt_pack", layer: "model", cause: "", target, also: [], text: cleanQuoted(`the prompt pack ${target}: ${v.pack.rules.length} rule${v.pack.rules.length === 1 ? "" : "s"} added to the brief`, 300),
        advise_only: false, state: "observe", created_at: at, source_runs: [], observe: emptyTally(), trial: emptyTally(), decided_at: null, reason: null,
        source_tasks: [], seen_tasks: [], later: 0, rows: [], pack_sha256: sha,
      };
      l.candidates.push(c);
      writeOut(repoDir, l, [{ c, from: null, to: "observe", by: "person", who: cleanQuoted(by, 80), reason: "proposed by a person" }], mode, at);
      return { ok: true, say: `${id} is proposed. No run uses it yet. Check it against the recorded runs: loki improve loop replay ${id}` };
    }, { timeoutMs: 10_000 });
  } catch (e) { return no(`the pack could not be proposed: ${cleanQuoted(String((e as Error)?.message ?? e), 200)}`); }
}

// ---- the one view and the one act (the Hub and the command line), then the command: loki improve loop [promote|accept|refuse|rollback <id>] [off|observe|enforce]

const STATE_PLAIN: Readonly<Record<CandidateState, string>> = {
  observe: "Watching", ready: "Ready to try", trial: "On trial", kept: "Kept", rolled_back: "Taken back", retired: "Retired",
};
const KIND_PLAIN: Readonly<Record<LoopKind, string>> = { lesson: "a note for the next session", setup_fact: "advice about your setup (Loki never applies it)", route_raise: "advice about the model (Loki never applies it)", prompt_pack: "a prompt pack you proposed" };
const TRIAL_ROUTE = "a change of the starting model that you decide on";
const MODE_PLAIN: Readonly<Record<RuleMode, string>> = {
  off: "The improvement loop is off here: nothing is read, applied or written.",
  observe: "The improvement loop is on in observe mode: Loki counts, and a note reaches a run only when a person tries it.",
  enforce: "The improvement loop is on in enforce mode: Loki tries a ready lesson by itself, one at a time, and takes it back when it does not help.",
};
const ORDER: readonly CandidateState[] = ["trial", "kept", "ready", "observe", "rolled_back", "retired"];
const NOTE = "What the counts mean: they compare runs before and after, on different tasks, with small counts. This is not a controlled test, so Loki only reports the counts and never says a change helped.";
const COLD = "Loki has read no run here yet, so there is nothing to learn from.";
const BUSY = "Another Loki process is updating the loop; try again in a moment.";

export type LoopAct = "try" | "accept" | "refuse" | "take_back" | "replay" | "keep";
export interface CandidateView { id: string; state: CandidateState; state_say: string; kind: LoopKind; kind_say: string; text: string; evidence: string; observe: Tally; trial: Tally; can: LoopAct[]; why: string | null; created_at: string }
export interface LoopView { mode: RuleMode; mode_say: string; runs_read: number; candidates: CandidateView[]; waiting: number; say: string; note: string }

/** The counts behind one candidate, as sentences. */
function evidenceOf(c: Candidate, env: NodeJS.ProcessEnv): string {
  if (personRun(c)) {
    const min = improveMinTrial(env), say = [c.replay ? replaySay(c, c.replay) : "Not replayed against the recorded runs yet."];
    if (c.state === "trial" || c.state === "kept") say.push(c.trial.n === 0 ? "No run with it has been counted yet." : `With it, the problem ${countWords(c.trial)} runs (${c.trial.verified} VERIFIED); without it, ${countWords(c.observe)} (${c.observe.verified} VERIFIED). These are counts, not proof.`);
    if (c.state === "trial") say.push(c.trial.n < min ? `Too few runs to tell: it takes ${min}.` : "The trial has its runs: no further run gets the change until you keep it.");
    for (const [label, p] of [["Without it", c.observe.production], ["With it", c.trial.production]] as const) {
      if (p?.incidents) say.push(`${label}, signed evidence linked payment incidents to ${p.incidents} runs and verified recovery for ${p.recovered} of those runs.`);
      if (p?.unknown) say.push(`${label}, production evidence was unresolved for ${p.unknown} runs.`);
    }
    return say.join(" ");
  }
  const out = [`Seen on ${c.source_runs.length} runs over ${new Set(c.source_tasks).size} tasks.`];
  const min = improveMinTrial(env), tooFew = `Too few runs to tell: it takes ${min}.`;
  if (c.kind !== "lesson" && (accepted(c) || c.trial.n > 0)) {
    out.push(c.trial.n === 0 ? "No later run has been counted since you accepted it." : `Since you accepted it, the same problem ${countWords(c.trial)} later runs.`);
    if (c.trial.n < min) out.push(tooFew);
    else out.push(c.observe.n === 0 ? "No later run was counted before you accepted it, so there is nothing to compare with." : `Before that, it ${countWords(c.observe)}. These are counts, not proof that the advice made the difference.`);
  } else if (c.kind !== "lesson") out.push(c.observe.n === 0 ? "No later run counted yet." : `Later runs counted: ${c.observe.n}; the same problem ${countWords(c.observe)}.`);
  else if (c.state === "observe") out.push(c.observe.n === 0 ? `No later run has matched it yet; it needs ${improveMinObserve(env)} before it can be tried.` : `Later runs it would have applied to: ${c.observe.n} of the ${improveMinObserve(env)} it needs; the mistake ${countWords(c.observe)}.`);
  else {
    out.push(`Before the note, the mistake ${countWords(c.observe)} runs (${c.observe.verified} VERIFIED). ${c.trial.n === 0 ? "The note has not been in a run yet." : `With the note, it ${countWords(c.trial)} runs (${c.trial.verified} VERIFIED).`}`);
    if (c.trial.n > 0 && !productionConcern(c)) out.push(`${restsOn(c.trial, c.observe).say}.`);
    if (c.state !== "ready" && c.trial.n < min) out.push(tooFew);
    if ((c.state === "trial" || c.state === "kept") && productionConcern(c)) out.push("Production evidence needs review before this note counts as a successful trial.");
    else if (c.state === "kept") out.push("Kept: it did not get worse. Loki keeps checking it on the newest runs and takes it back if that changes.");
  }
  for (const [label, p] of [["Before the change", c.observe.production], ["With the change", c.trial.production]] as const) {
    if (p?.incidents) out.push(`${label}, signed evidence linked payment incidents to ${p.incidents} runs and verified recovery for ${p.recovered} of those runs.`);
    if (p?.unknown) out.push(`${label}, production evidence was unresolved for ${p.unknown} runs.`);
  }
  if (c.replay && c.kind === "route_raise") out.push(c.to ? replaySay(c, c.replay) : "Replayed: no stronger model is allowed here, so there is nothing to try.");
  return out.join(" ");
}

function viewOf(l: LoopLedger | null, mode: RuleMode, env: NodeJS.ProcessEnv): LoopView {
  const base = { mode, mode_say: MODE_PLAIN[mode], note: NOTE };
  if (!l) return { ...base, runs_read: 0, candidates: [], waiting: 0, say: "" };
  const blocked = lessonsBlocked(env), onTrial = l.candidates.some((c) => c.state === "trial");
  const sorted = [...l.candidates].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  const candidates = sorted.map((c): CandidateView => ({
    id: c.id, state: c.state, state_say: personRun(c) && c.state === "trial" && c.trial.n >= improveMinTrial(env) ? "Waiting for your decision" : accepted(c) ? "Accepted" : c.reason === REFUSED ? "Refused" : c.state === "kept" && productionConcern(c) ? "Production evidence needs review" : STATE_PLAIN[c.state], kind: c.kind, kind_say: c.kind === "route_raise" && !c.advise_only ? TRIAL_ROUTE : KIND_PLAIN[c.kind], text: c.text, evidence: evidenceOf(c, env), observe: c.observe, trial: c.trial,
    can: mode === "off" ? [] : c.state === "trial" || c.state === "kept" ? [...(personRun(c) && c.state === "trial" && c.trial.n >= improveMinTrial(env) ? ["keep" as const] : []), "take_back" as const] : c.state === "observe" || c.state === "ready"
      ? [...(c.state === "observe" && (c.kind === "prompt_pack" || (c.kind === "route_raise" && c.advise_only)) ? ["replay" as const] : []),
        ...(c.advise_only ? ["accept" as const] : c.state === "ready" && !onTrial && (c.kind !== "lesson" || !blocked) ? ["try" as const] : []), "refuse" as const] : [],
    why: !LIVE.has(c.state) && c.reason ? `${c.reason}.` : null, created_at: c.created_at,
  }));
  const waiting = l.waiting ?? 0, read = l.recent.length, counted = l.recent.filter((r) => r.status !== "skipped").length;
  const say: string[] = [];
  if (blocked === "user") say.push("LOKI_PR_LESSONS=1 is set: every matching lesson is already in every brief, so the loop has no lesson to decide here. Advice is still counted.");
  if (blocked === "none") say.push("LOKI_NO_PR_LESSONS=1 is set: no lesson candidate is counted or applied. Advice is still counted.");
  if (read === 0) say.push(COLD);
  else {
    say.push(`It has read ${read} run${read === 1 ? "" : "s"} here (${counted} finished and not skipped).`);
    if (!l.candidates.length) say.push("No candidate yet: a cause has to end 2 runs on 2 different tasks here first.");
  }
  if (waiting) say.push(`${waiting} more cause${waiting === 1 ? "" : "s"} qualify and wait for a free place (at most ${improveMaxOpen(env)} are watched at once).`);
  return { ...base, runs_read: read, candidates, waiting, say: say.join(" ") };
}

/** Steps the loop and gives what both readers print. With the loop off nothing is read or written. */
function look(repoDir: string, env: NodeJS.ProcessEnv): { view: LoopView; ledger: LoopLedger | null; busy: boolean } {
  const r = stepLoopDetail(repoDir, env, { wait: true });
  const mode: RuleMode = envOff(env) ? "off" : loopMode(env);
  let ledger = r.ledger;
  if (!ledger && r.busy) { try { ledger = parseLedger(loopIo.read(ledgerPath(repoDir))); } catch { ledger = null; } }
  const view = viewOf(ledger, mode, env);
  if (!ledger && mode !== "off") view.say = r.busy ? BUSY : "The loop's files could not be written under ~/.loki.";
  return { view, ledger, busy: r.busy };
}

/** The loop as the Hub and the command line say it. Steps the loop, makes the ledger when there is none, never throws. */
export function loopView(repoDir: string, env: NodeJS.ProcessEnv = process.env): LoopView {
  try { return look(repoDir, env).view; } catch { return { mode: "off", mode_say: "The improvement loop could not be read here.", runs_read: 0, candidates: [], waiting: 0, say: "", note: NOTE }; }
}

/** A person replays a model raise or a pack, accepts advice, tries a ready candidate (accept does the same for a note), keeps a finished trial of a
 *  model raise or pack, refuses a proposal, or takes one back. Refused in an agent session; `by` is kept on the history line. */
export function decide(repoDir: string, id: string, what: LoopAct, by: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; say: string } {
  const no = (say: string): { ok: boolean; say: string } => ({ ok: false, say });
  try {
    const session = sessionProblem(env);
    if (session) return no(session);
    const mode = envOff(env) ? "off" : loopMode(env);
    if (mode === "off") return no("the loop is off, so nothing is applied or taken back. Turn it on with: loki improve loop observe");
    return withFileLockSync(ledgerPath(repoDir), () => {
      const l = readHeld(repoDir).ledger, c = l.candidates.find((x) => x.id === id);
      if (!c) return no(`no candidate ${cleanQuoted(id, 120)} here. See them with: loki improve loop`);
      const ctx: Ctx = { now: loopIo.now().toISOString(), mode, wrong: new Set(), results: { pull: new Map(), production: () => undefined }, blocked: lessonsBlocked(env), minObserve: improveMinObserve(env), minTrial: improveMinTrial(env), maxOpen: improveMaxOpen(env), repoDir };
      const moves: Move[] = [];
      let say: string;
      if (what === "replay") {
        if (c.kind !== "route_raise" && c.kind !== "prompt_pack") return no(`${c.id} is not a model change or a prompt pack, so there is nothing to replay`);
        moves.push(...stepLedger(l, repoDir, env, mode, improveWindow(env)).moves); // read the runs not read yet
        if (c.state !== "observe") return no(`${c.id} is ${STATE_PLAIN[c.state].toLowerCase()}; only one still being watched is replayed`);
        if (c.kind === "route_raise") {
          const p = policyInForce("claude", c.target, env), next = nextAllowed(p, c.target);
          // a model that checks a run never builds it: such a raise would not be applied, so it is not offered
          if (next && !Object.values(p.checker).some((x) => x.model !== "" && sameModel(x.model, next))) c.to = next; else delete c.to;
        }
        const wrong = wrongBlameRuns(repoDir, new Map(l.recent.flatMap((r) => (r.key ? [[r.run_id, r.key] as const] : []))));
        const got = replayOver(c, l, wrong, ctx.now);
        c.replay = got.out;
        const enough = got.out.back >= MIN_BACK && (c.kind === "prompt_pack" || !!c.to);
        if (enough) { // only then do the replayed runs become its counts: advice that stays advice keeps the counts it had
          c.advise_only = false;
          c.rows = got.rows.slice(-ROWS_MAX);
          c.seen_tasks = [...new Set([...c.seen_tasks, ...got.tasks])].slice(-TASKS_MAX);
          c.observe = tallyOf(c.rows, "observe", wrong, resultsOf(repoDir, env, Date.parse(ctx.now)));
          move(c, "ready", `replayed by a person: ${got.out.back} of ${got.out.reach} recorded runs had the problem`, ctx, moves, "person");
        }
        say = `${c.kind === "route_raise" && !c.to ? "No stronger model is allowed here. " : replaySay(c, c.replay)} ${enough ? `Try it: loki improve loop promote ${c.id}` : `There is nothing to try yet: it takes ${MIN_BACK} recorded runs with the problem.`}`;
      } else if (what === "keep") {
        if (!personRun(c) || c.state !== "trial") return no(`${c.id} is not a model change or prompt pack on trial, so there is nothing to keep`);
        if (c.trial.n < ctx.minTrial) return no(`${c.id} has ${c.trial.n} of the ${ctx.minTrial} trial runs a decision needs`);
        move(c, "kept", "kept by a person", ctx, moves, "person");
        say = `${c.id} is kept. Take it back any time: loki improve loop rollback ${c.id}`;
      } else if (what === "refuse") {
        if (c.state !== "observe" && c.state !== "ready") return no(`${c.id} is ${STATE_PLAIN[c.state].toLowerCase()}, so there is nothing to refuse. What was accepted or is on trial is undone with: loki improve loop rollback ${c.id}`);
        move(c, "rolled_back", REFUSED, ctx, moves, "person");
        say = `${c.id} is refused: it is not proposed again here.`;
      } else if (what === "accept" && c.advise_only) {
        if (c.state !== "observe") return no(`${c.id} is ${accepted(c) ? "already accepted" : STATE_PLAIN[c.state].toLowerCase()}, so it cannot be accepted`);
        move(c, "kept", "accepted by a person", ctx, moves, "person");
        say = `${c.id} is accepted. Loki changes nothing itself: do what it says. Later runs that hit the same problem are counted under: loki improve loop`;
      } else if (what === "try" || what === "accept") {
        if (c.advise_only) return no(`${c.id} is advice only: Loki never applies it to a run. Act on it yourself: ${c.text} Then record it with: loki improve loop accept ${c.id}`);
        if (ctx.blocked === "none" && c.kind === "lesson") return no("LOKI_NO_PR_LESSONS=1 is set, so no lesson reaches a brief; unset it to try one");
        if (ctx.blocked === "user" && c.kind === "lesson") return no("LOKI_PR_LESSONS=1 is set, so every matching lesson is already in every brief; there is nothing to promote");
        if (c.state !== "ready") return no(`${c.id} is ${STATE_PLAIN[c.state].toLowerCase()}. Only a ready candidate can be tried: ${c.kind === "lesson" ? `it needs ${ctx.minObserve} later runs it would have applied to, and its target back in ${MIN_BACK} of them` : `replay it first with: loki improve loop replay ${c.id}`}`);
        const other = l.candidates.find((x) => x.state === "trial");
        if (other) return no(`${other.id} is already on trial; with two notes in one brief neither count could be read. Take it back first: loki improve loop rollback ${other.id}`);
        move(c, "trial", "promoted by a person", ctx, moves, "person");
        if (personRun(c)) c.trial_at = ctx.now;
        say = personRun(c) ? `${c.id} is on trial for the next ${ctx.minTrial} runs it reaches. Then it waits for you: loki improve loop keep ${c.id}, or rollback ${c.id}.` : `${c.id} is on trial: from the next run on, a brief it matches carries "${c.text}". Loki decides after ${ctx.minTrial} runs with it, and takes it back by itself if the target does not come back less often.`;
      } else {
        if (c.state !== "trial" && c.state !== "kept") return no(`${c.id} is ${STATE_PLAIN[c.state].toLowerCase()}, not on trial or kept, so there is nothing to take back`);
        move(c, "rolled_back", "taken back by a person", ctx, moves, "person");
        say = personRun(c) ? `${c.id} is taken back: no run gets it from the next one on.` : c.advise_only ? `${c.id} is taken back: its runs are no longer counted. Loki changed nothing, so undo your own change if you made one.` : `${c.id} is taken back: no brief carries it from the next run on.`;
      }
      for (const m of moves) if (m.by === "person") m.who = cleanQuoted(by, 80);
      writeOut(repoDir, l, moves, mode, ctx.now);
      return { ok: true, say };
    }, { timeoutMs: 10_000 });
  } catch { return no("another Loki process is updating the loop; try again in a moment"); }
}

function readHistory(repoDir: string, max: number): LoopEvent[] {
  if (max <= 0) return [];
  try { return readFileSync(historyPath(repoDir), "utf8").split("\n").filter(Boolean).slice(-max).flatMap((x) => { try { return [JSON.parse(x) as LoopEvent]; } catch { return []; } }); } catch { return []; }
}

/** The plain text of `loki improve loop`: the view's sentences; --detail adds ids, layer, cause, target, the tallies and the history. Counts only:
 *  it never says that a change fixed or helped anything. */
export function renderLoop(v: LoopView, o: { detail: boolean; ledger: LoopLedger; history: readonly LoopEvent[] }): string {
  const out: string[] = [v.mode_say];
  if (v.say) out.push(v.say);
  const live = v.candidates.filter((c) => LIVE.has(c.state)), closed = v.candidates.filter((c) => !LIVE.has(c.state));
  const block = (c: CandidateView, i: number): string[] => {
    const lines = [`  ${i}. ${c.state_say}: ${c.kind_say}.`, `     "${c.text}"`, `     ${c.evidence}`];
    if (c.can.includes("replay")) lines.push(`     Replay it against the recorded runs: loki improve loop replay ${c.id}`);
    if (c.can.includes("try")) lines.push(`     Try it: loki improve loop promote ${c.id}`);
    if (c.can.includes("keep")) lines.push(`     Keep it: loki improve loop keep ${c.id}`);
    if (c.can.includes("accept")) lines.push(`     Accept it once you have done it: loki improve loop accept ${c.id}`);
    if (c.can.includes("refuse")) lines.push(`     Refuse it: loki improve loop refuse ${c.id}`);
    if (c.can.includes("take_back")) lines.push(`     Take it back any time: loki improve loop rollback ${c.id}`);
    if (c.why) lines.push(`     Why: ${c.why}`);
    const full = o.detail ? o.ledger.candidates.find((x) => x.id === c.id) : undefined;
    if (full) {
      lines.push(`     id ${full.id}, kind ${full.kind}, layer ${full.layer}, cause ${JSON.stringify(full.cause)}, target ${JSON.stringify(full.target.replace("\0", " | "))}${full.also.length ? `, ${full.also.length} more lesson ids with the same runs` : ""}`);
      lines.push(`     observe ${JSON.stringify(full.observe)}, trial ${JSON.stringify(full.trial)}, later runs ${full.later}, source runs ${full.source_runs.join(" ")}`);
    }
    return lines;
  };
  if (live.length) { out.push("", "Candidates:"); live.forEach((c, i) => out.push(...block(c, i + 1))); }
  const shownClosed = o.detail ? closed : closed.slice(0, 5);
  if (shownClosed.length) { out.push("", "Closed:"); shownClosed.forEach((c, i) => out.push(...block(c, live.length + i + 1))); }
  out.push("", v.note);
  if (o.detail && o.history.length) {
    out.push("", "History (newest last):");
    for (const h of o.history) out.push(`  ${h.at} ${h.id} ${h.from ?? "new"} -> ${h.to} by ${h.who ?? h.by} (${h.mode}): ${h.reason}`);
  }
  return out.join("\n") + "\n";
}

const ACTS: Readonly<Record<string, LoopAct>> = { promote: "try", accept: "accept", refuse: "refuse", rollback: "take_back", replay: "replay", keep: "keep" };
const SUBS = new Set([...Object.keys(ACTS), "propose", "off", "observe", "enforce"]);
const say = (s: string): string => cleanQuoted(s, 120);

export const runLoop: LaneMain = async (argv) => {
  const env = process.env, repoDir = process.cwd();
  let json = false, detail = false;
  const pos: string[] = [];
  for (const a of argv) {
    if (a === "--json") json = true;
    else if (a === "--detail") detail = true;
    else if (a.startsWith("-")) { process.stderr.write(`loki improve loop: unknown flag ${say(a)}\n`); return 2; }
    else pos.push(a);
  }
  const sub = pos[0];
  if (sub !== undefined && !SUBS.has(sub)) { process.stderr.write(`loki improve loop: unknown subcommand '${say(sub)}'. Run 'loki improve --help'.\n`); return 2; }
  const act = sub === undefined ? undefined : ACTS[sub];
  if (act || sub === "propose" ? pos.length !== 2 : pos.length > 1) { process.stderr.write(`loki improve loop: usage: loki improve loop [replay|promote|keep|accept|refuse|rollback <id>] [propose <pack.json>] [off|observe|enforce] [--json] [--detail]\n`); return 2; }

  if (sub === "off" || sub === "observe" || sub === "enforce") {
    try { mkdirSync(join(homeLokiDir(), "improve"), { recursive: true }); atomicWriteJson(switchPath(), { mode: sub, at: loopIo.now().toISOString() }); }
    catch (e) { process.stderr.write(`loki improve loop: could not write the switch: ${say(String((e as Error)?.message ?? e))}\n`); return 2; }
    process.stdout.write(`The loop switch is now ${sub} for every repository on this machine.\n`);
    const ev = (env["LOKI_IMPROVE_LOOP"] ?? "").trim();
    if (ev && ruleMode("LOKI_IMPROVE_LOOP", "observe", env) !== sub) process.stdout.write(`LOKI_IMPROVE_LOOP=${say(ev)} is set in this shell and wins over the switch.\n`);
    if (sub === "off") return 0;
  }

  if (act || sub === "propose") {
    const by = (env["LOKI_ACTOR"] ?? env["USER"] ?? "").trim() || "a person at the command line";
    const r = act ? decide(repoDir, pos[1]!, act, by, env) : proposePack(repoDir, pos[1]!, by, env);
    (r.ok ? process.stdout : process.stderr).write(`${r.ok ? "" : "loki improve loop: "}${r.say}\n`);
    return r.ok ? 0 : 2;
  }

  const { view, ledger, busy } = look(repoDir, env);
  if (!ledger && view.mode !== "off") { process.stderr.write(`loki improve loop: ${busy ? BUSY : view.say}\n`); return 0; }
  const history = ledger ? readHistory(repoDir, detail || json ? 50 : 0) : [];
  if (json) process.stdout.write(JSON.stringify({ schema: "loki.improve.loop/1", mode: view.mode, ledger, history, view }, null, 2) + "\n");
  else if (!ledger) process.stdout.write(`${view.mode_say}\nTurn it on here: loki improve loop observe\n`);
  else process.stdout.write(renderLoop(view, { detail, ledger, history }));
  return 0;
};
