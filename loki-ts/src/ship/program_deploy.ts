// A change across several repositories, deployed in its order and taken back in reverse (the delivery release).
// New file: environments.ts moves one repository to one environment; nothing owned moving several of them under one signed order.
// The order, the builds and the labels come from the program's signed composite statement (plan/driver.ts programStatement, util/composite_seal.ts), the
// folders from the goal record. Every step is checked before the first one moves. When a step fails, those that moved are taken back. When a step stops with its new
// build there (held for a person, or nobody knows), the steps before it stay: taken back, that build would run against an older one. The same command goes on later.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readEvents } from "../engine10/events.ts";
import { contractOf, HOME_REPO } from "../knowledge/change_order.ts";
import { traceIdOfLog } from "../trace/ids.ts";
import { sendShip } from "../trace/send.ts";
import { programHolds, type ProgramComposite, type ProgramStep } from "../util/composite_seal.ts";
import { commitOf } from "./change.ts";
import { withGate } from "../util/repo_record.ts";
import { linesFor, moveTo, placeOf, prepare, rollBack, running, type MoveEnd, type Place } from "./environments.ts";
import { actOf, appendShip, isMove, newShipId, nowOf, readShip, settled, shipFile, standings, type Environment, type Standing } from "./ledger.ts";

export interface ProgramStepMove { step: string; repo_dir: string; commit: string; ship_id: string | null; end: MoveEnd | "refused" | "not reached" | "not there" /* a take-back found this build was not there */; say: string[] }
export interface ProgramMove { ok: boolean; program: string; target: string; environment: Environment; order: string[]; moved: ProgramStepMove[]; rolled_back: ProgramStepMove[]; refused: string[]; rehearsal: boolean; /** the step whose new build is, or may be, there and was not accepted: the steps before it stay until a person decides */ waits: string | null }
interface Ask { program: string; target: string; environment: Environment; by: string }
interface Walk { statement: ProgramComposite; dirs: Map<string, string>; places: Map<string, Place>; refused: string[]; rehearsal: boolean; /** the run that built each step, by the goal record */ runs: Map<string, string>; /** the trace of those runs: every act of the change stands in it */ trace: string | null }

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const words = (s: ProgramStep): string => s.title || s.name;

/** The folder of a step: the home checkout for ".", the repository's contract step is the folder of that repository. */
function folderOf(home: string, rec: { repos?: Record<string, { path?: string }> }, name: string): string | null {
  const repo = contractOf(name) ?? name;
  if (repo === HOME_REPO || repo === "home") return home;
  const path = rec.repos?.[repo]?.path;
  return path ? (isAbsolute(path) ? path : resolve(home, path)) : null;
}

/** The statement, checked: its signature and rows by `loki verify`'s own reader, and the folders of its steps. Every problem is a sentence in refused. */
async function readProgram(home: string, a: Ask, env: NodeJS.ProcessEnv): Promise<Walk> {
  const walk: Walk = { statement: null as unknown as ProgramComposite, dirs: new Map(), places: new Map(), refused: [], rehearsal: false, runs: new Map(), trace: null };
  const no = (why: string): Walk => (walk.refused.push(why), walk);
  if (!ID.test(a.program)) return no(`${a.program} is not a program id`);
  const file = join(home, ".loki", "milestones", `${a.program}.composite`, "composite.json");
  if (!existsSync(file)) return no(`program ${a.program} has no signed statement here (${file.replace(home, ".")}); it is written when the program is built`);
  const { verifyReceipt } = await import("../engine10/verify_cmd.ts");
  const v = await verifyReceipt(file);
  if (v.verdict !== "VERIFIED") return no(`the statement of program ${a.program} is ${v.verdict === "UNSIGNED" ? "not signed" : v.verdict === "TAMPERED" ? "changed after it was signed" : "not checked"}${v.reasons[0] ? `: ${v.reasons[0]}` : ""}`);
  const statement = JSON.parse(readFileSync(file, "utf8")) as ProgramComposite;
  if (statement.run_id !== a.program && statement.run_id !== `prog-${a.program}`) return no(`the statement kept for program ${a.program} is about another one (${statement.run_id})`); // a good signature on somebody else's order
  walk.statement = statement;
  interface Rec { repos?: Record<string, { path?: string }>; waves?: { parts?: Record<string, { run_id?: string | null; result?: { receipt?: string | null } | null }> }[] }
  let rec: Rec = {};
  try { rec = JSON.parse(readFileSync(join(home, ".loki", "milestones", `${a.program}.json`), "utf8")); } catch { rec = {}; }
  for (const s of statement.steps) {
    const dir = folderOf(home, rec, s.name);
    if (!dir || !existsSync(dir)) { walk.refused.push(`${words(s)}: its checkout is not known here`); continue; }
    walk.dirs.set(s.name, dir);
    const part = (rec.waves ?? []).map((w) => w.parts?.[s.proofs.at(-1)?.part ?? ""]).find((x) => x?.run_id);
    if (part?.run_id) {
      walk.runs.set(s.name, part.run_id);
      const at = part.result?.receipt ? dirname(resolve(home, part.result.receipt)) : join(home, ".loki", "runs", part.run_id);
      walk.trace ??= traceIdOfLog(readEvents(join(at, "events.jsonl")));
    }
    walk.places.set(s.name, placeOf(dir, env));
  }
  return walk;
}

const stepMove = (s: ProgramStep, walk: Walk, end: ProgramStepMove["end"], r: { id?: string | null; say?: string[] } = {}): ProgramStepMove =>
  ({ step: s.name, repo_dir: walk.dirs.get(s.name) ?? "", commit: s.head, ship_id: r.id ?? null, end, say: r.say ?? [] });

function result(a: Ask, walk: Walk, parts: Partial<ProgramMove> & { ok: boolean }): ProgramMove {
  return { program: a.program, target: a.target, environment: a.environment, order: walk.statement?.steps.map((s) => s.name) ?? [], moved: [], rolled_back: [], refused: walk.refused, rehearsal: walk.rehearsal, waits: null, ...parts };
}

/** The folder of a step read again, as the move finds it, with what the move belongs to: this goal, the run that built the step, and the trace of the goal. */
const placeIn = (s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): Place =>
  ({ ...placeOf(walk.dirs.get(s.name)!, env), act: { goal: a.program, work: `program-${a.program}`, ...(walk.runs.has(s.name) ? { run: walk.runs.get(s.name)! } : {}), trace_id: actOfProgram(a, walk, env).trace_id } });
const actOfProgram = (a: Ask, walk: Walk, env: NodeJS.ProcessEnv): ReturnType<typeof actOf> => actOf([], null, env, { goal: a.program, work: `program-${a.program}`, run: `prog-${a.program}`, trace_id: walk.trace });

/** The one move of the program in the ship record of the home repository: written before the first step, again after each one, and when it ended, so a move that is
 *  cut off leaves how far it got. busy: another move of the same place is running, and nothing was written. */
function begin(home: string, a: Ask, walk: Walk, order: string[], reverse: boolean, env: NodeJS.ProcessEnv): { busy: string } | { busy: null; write: (m: ProgramMove, going: boolean) => void; done: (m: ProgramMove) => Promise<void> } {
  const p = placeOf(home, env), id = newShipId(p.now());
  const row = (x: ProgramStepMove): { step: string; ship: string | null; end: string } => ({ step: x.step, ship: x.ship_id, end: x.end });
  const write = (m: ProgramMove, going: boolean): void => void appendShip(p.recordDir, { id, kind: "program", at: p.now().toISOString(), target: a.target, environment: a.environment, commit: null, by: a.by,
    data: { program: a.program, order: m.order, moved: m.moved.map(row), rolled_back: m.rolled_back.map(row), reverse, rehearsal: m.rehearsal, ok: m.ok, waits: m.waits, ...(going ? { end: "started", pid: process.pid } : {}), ...actOfProgram(a, walk, env) } });
  const other = withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const now = running(readShip(p.recordDir), a.target, a.environment);
    if (!now) write(result(a, walk, { ok: false, order }), true);
    return now;
  });
  if (other) return { busy: `${other.id} is moving ${other.kind === "program" ? `program ${String(other.data["program"])}` : "a build"} in ${a.environment} of ${a.target} now; wait for it to end` };
  return { busy: null, write, done: async (m) => { write(m, false); await sendShip([p.recordDir], env); } };
}

/** What a step's place holds now, by the record of its repository. */
function heldNow(s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): { now: Standing | undefined; lines: ReturnType<typeof linesFor> } {
  const p = placeOf(walk.dirs.get(s.name)!, env), t = p.policy.targets.find((x) => x.name === a.target), lines = t ? linesFor(p.lines, t) : p.lines;
  return { now: standings(lines).find((x) => x.target === a.target && x.environment === a.environment), lines };
}
/** This step's build is live there already: its own, or the later build of the same repository in this program. */
function liveThere(s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): Standing | null {
  const { now } = heldNow(s, a, walk, env), steps = walk.statement.steps;
  return now?.state === "live" && steps.slice(steps.indexOf(s)).some((x) => repoOf(x) === repoOf(s) && x.head === now.commit) ? now : null;
}
/** The program's build is there, or under a later one: the newest move that names it left it there. False when it never moved there or went back since. */
function putThere(s: ProgramStep, a: Ask, walk: Walk, env: NodeJS.ProcessEnv): boolean {
  const last = settled(heldNow(s, a, walk, env).lines).findLast((l) => isMove(l) && l.target === a.target && l.environment === a.environment && l.commit === s.head);
  return last !== undefined && nowOf(last)?.commit === s.head;
}

/** The repository a step changes: its contract step is the same repository. */
const repoOf = (s: ProgramStep): string => { const r = contractOf(s.name) ?? s.name; return r === "home" ? HOME_REPO : r; };

/** Moves every step to the environment in the order of the statement; a step whose build is live there already is left as it is. The first step that does not end
 *  accepted stops the walk. With its new build there, or perhaps there, the steps before it stay; else they are taken back in reverse. */
export async function deployProgram(homeDir: string, a: Ask, env: NodeJS.ProcessEnv = process.env): Promise<ProgramMove> {
  const walk = await readProgram(homeDir, a, env);
  if (!walk.statement) return result(a, walk, { ok: false });
  const steps = walk.statement.steps;
  if (a.environment === "production") for (const why of programHolds(walk.statement)) walk.refused.push(`production needs a VERIFIED program: ${why}`);
  for (const s of steps) {
    const p = walk.places.get(s.name);
    if (!p) continue;
    // each build has to be the one that is healthy in the environment before when it moves on, and one place holds one build at a time
    if (a.environment !== "preview" && steps.some((x) => x !== s && repoOf(x) === repoOf(s))) { walk.refused.push(`${words(s)}: this repository changes in two steps, so past preview move each of them by itself, in the order of the program: loki deploy to ${a.environment} --target ${a.target} --commit ${s.head.slice(0, 12)}`); continue; }
    if (s.label !== "VERIFIED") walk.refused.push(`${words(s)} is not VERIFIED (it is ${s.label}), so it is not deployed`);
    if (!s.head || !commitOf(p.repoDir, s.head)) { walk.refused.push(`${words(s)} has no build to deploy: its head ${s.head ? s.head.slice(0, 12) : "is empty"} is not a commit of its checkout`); continue; }
    const t = p.policy.targets.find((x) => x.name === a.target);
    if (!t) { walk.refused.push(`${words(s)}: no target ${a.target} is set up in its .loki/policies.json`); continue; }
    if (t.provider === "rehearsal") walk.rehearsal = true;
    try {
      const got = await prepare(p, { target: a.target, environment: a.environment, commit: s.head });
      for (const why of got.refused) walk.refused.push(`${words(s)}: ${why}`);
    } catch (e) { walk.refused.push(`${words(s)}: ${(e as Error).message.split("\n")[0]}`); }
  }
  if (steps.length === 0) walk.refused.push("the statement names no repository to deploy");
  if (walk.refused.length) return result(a, walk, { ok: false, moved: steps.map((s) => stepMove(s, walk, "refused")) });

  const log = begin(homeDir, a, walk, steps.map((s) => s.name), false, env);
  if (log.busy !== null) { walk.refused.push(log.busy); return result(a, walk, { ok: false, moved: steps.map((s) => stepMove(s, walk, "refused")) }); }
  const moved: ProgramStepMove[] = [];
  let stopped: ProgramStep | null = null, stay = false;
  for (const s of steps) {
    if (stopped) { moved.push(stepMove(s, walk, "not reached")); continue; }
    const there = liveThere(s, a, walk, env);
    if (there) { moved.push(stepMove(s, walk, "accepted", { id: there.deploy, say: ["it was live there already, so it was not moved again"] })); continue; }
    const r = await moveTo(placeIn(s, a, walk, env), { target: a.target, environment: a.environment, commit: s.head });
    const end = r.refused.length ? "refused" : r.end ?? "failed";
    moved.push(stepMove(s, walk, end, { id: r.id, say: [...r.refused, ...r.say] }));
    if (end !== "accepted") { stopped = s; stay = r.unsure === true || heldNow(s, a, walk, env).now?.commit === s.head; }
    log.write(result(a, walk, { ok: false, moved }), true);
  }
  const back: ProgramStepMove[] = [];
  if (stopped && !stay) {
    for (const x of [...moved].reverse().filter((m) => m.end === "accepted")) {
      const s = steps.find((y) => y.name === x.step)!;
      const r = await rollBack(placeIn(s, a, walk, env), { target: a.target, environment: a.environment, by: a.by, reason: `program ${a.program}: ${stopped.name} did not deploy` });
      back.push(stepMove(s, walk, r.refused.length ? "refused" : r.end ?? "failed", { id: r.id, say: [...r.refused, ...r.say] }));
    }
  }
  const m = result(a, walk, { ok: stopped === null, moved, rolled_back: back, waits: stay ? stopped!.name : null });
  await log.done(m);
  return m;
}

/** Takes back, in the reverse order the statement gives, every step whose build is there, stopping at the first that does not go back. A step that was never
 *  reached, or that was taken back by itself, has nothing to take back. */
export async function rollBackProgram(homeDir: string, a: Ask & { reason: string }, env: NodeJS.ProcessEnv = process.env): Promise<ProgramMove> {
  const walk = await readProgram(homeDir, a, env);
  if (!walk.statement) return result(a, walk, { ok: false });
  const steps = walk.statement.steps;
  const order = walk.statement.rollback_order.map((n) => steps.find((s) => s.name === n)).filter((s): s is ProgramStep => !!s);
  for (const s of steps) if (!order.includes(s)) walk.refused.push(`${words(s)} is not in the rollback order of the statement`);
  const here: ProgramStep[] = [];
  for (const s of order) {
    const p = walk.places.get(s.name);
    if (!p) continue;
    const t = p.policy.targets.find((x) => x.name === a.target);
    if (!t) { walk.refused.push(`${words(s)}: no target ${a.target} is set up in its .loki/policies.json`); continue; }
    if (t.provider === "rehearsal") walk.rehearsal = true;
    if (!putThere(s, a, walk, env)) continue;
    here.push(s);
    const now = heldNow(s, a, walk, env).now;
    if (!now?.commit) walk.refused.push(`${words(s)}: nothing Loki put there is in ${a.environment} of ${a.target}`);
    // the first step of a repository in the reverse order is the build that has to be there now: a later build is not this program's to take back
    else if (here.find((x) => repoOf(x) === repoOf(s)) === s && now.commit !== s.head) walk.refused.push(`${words(s)}: ${a.environment} of ${a.target} holds ${now.commit.slice(0, 12)}, not this program's build ${s.head.slice(0, 12)}, so it is not taken back`);
  }
  if (order.length === 0 && !walk.refused.length) walk.refused.push("the statement names no repository to take back");
  if (here.length === 0 && !walk.refused.length) walk.refused.push(`no build of this program is in ${a.environment} of ${a.target}, so there is nothing to take back`);
  if (walk.refused.length) return result(a, walk, { ok: false, rolled_back: order.map((s) => stepMove(s, walk, "refused")) });

  const names = order.map((s) => s.name);
  const log = begin(homeDir, a, walk, names, true, env);
  if (log.busy !== null) { walk.refused.push(log.busy); return result(a, walk, { ok: false, rolled_back: order.map((s) => stepMove(s, walk, "refused")) }); }
  const back: ProgramStepMove[] = [];
  let stopped = false;
  for (const s of order) {
    if (!here.includes(s)) { back.push(stepMove(s, walk, "not there")); continue; }
    if (stopped) { back.push(stepMove(s, walk, "not reached")); continue; }
    const r = await rollBack(placeIn(s, a, walk, env), { target: a.target, environment: a.environment, by: a.by, reason: `program ${a.program}: ${a.reason}` });
    const end = r.refused.length ? "refused" : r.end ?? "failed";
    back.push(stepMove(s, walk, end, { id: r.id, say: [...r.refused, ...r.say] }));
    if (end !== "rolled back") stopped = true;
    log.write(result(a, walk, { ok: false, order: names, rolled_back: back }), true);
  }
  const m = result(a, walk, { ok: !stopped, order: names, rolled_back: back });
  await log.done(m);
  return m;
}
