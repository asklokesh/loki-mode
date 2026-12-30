// The goal record (#827, #964 to #967): one file per goal, .loki/milestones/<first 16 hex of sha256 of the goal text>.json. It holds everything a new process on
// this checkout needs to continue: the frozen goal lines, the product and technical plan, the rounds of work orders, the inventory, the sealed old behaviour, what
// a person was asked and answered, and what was spent. New file: it was the second half of features/speed/run_group.ts, which owns group and milestone runs.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { verifyReceipt as VerifyReceiptFn } from "../engine10/verify_cmd.ts";
import { atomicWriteJson, isRecord, readRecord as readJson, readState } from "../util/atomic.ts";
import { processStartTime } from "../util/run_pid.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { contractOf } from "../knowledge/change_order.ts";
import { consumeSteer, type IntentRevision } from "../util/steer.ts";

const git = (dir: string, args: string[]): string => {
  const r = safeGitSpawn(dir, args, { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout).trim() : "";
};
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const PART_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export { readJson };
export const headSha = (repoDir: string): string | null => git(repoDir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]) || null;
// The milestone record (features/speed/run_group.ts runMilestonesLocal) is the same file with none of a goal's fields.
export interface MilestoneRun { n: number; title: string; run_id: string | null; verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface MilestoneRecord { spec_sha256: string; spec_path: string | null; milestones: MilestoneRun[] }
export const milestoneRecordPath = (repoDir: string, spec: string): string => join(repoDir, ".loki", "milestones", `${createHash("sha256").update(spec).digest("hex").slice(0, 16)}.json`);
export function readMilestoneRecord(path: string, sha: string): MilestoneRecord | null {
  try { const r = JSON.parse(readFileSync(path, "utf8")) as MilestoneRecord; return r && r.spec_sha256 === sha && Array.isArray(r.milestones) ? r : null; } catch { return null; }
}

// ---- PROGRAM RECORD (#827): a goal worked as wave after wave of ordinary runs ----------------------------------------------------------
// The milestone record extended and keyed by sha256 of the goal text (.loki/milestones/<first 16 hex>.json). It holds everything a new process
// on this checkout needs to continue: the waves (each part's planned slice and result, keyed by part id), the append-only acceptance lines,
// the measured inventory, the oracle anchor, the operator's answers and who opened it. Every function that changes it writes it before it
// returns, and a write that fails throws (the previous file stays whole: atomicWriteJson renames). Locking is the driver's (claimFolder).
export type PartState = "planned" | "started" | "done" | "held" | "lost";
export interface PartResult { verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface ProgramPart { id: string; title: string; slice: string; depends_on: string[]; state: PartState; run_id: string | null; worktree: string | null; started_at: string | null; result: PartResult | null; note: string | null;
  /** Set by the goal driver (plan/driver.ts startProgram): the goal line ids the part was handed, the old-behaviour tests it seals, the later
   *  part that re-scoped it, its own measured cost (null when unmeasured) and whether it is the closing part. */
  lines?: string[]; seals?: string[]; superseded_by?: string | null; usd?: number | null; closing?: boolean;
  /** Fleet lane 1: the paths this part may write (from the planner's files; [] overlaps everything, so the part runs alone), its attempt count, its
   *  attempt branch and the commit it was cut from, the paths its last attempt actually touched, what the integrator did with it, and the part it fixes. */
  write_scope?: string[]; attempt?: number; branch?: string | null; base_sha?: string | null; touched?: string[];
  merge?: { state: "merged" | "conflict" | "red" | "outside_scope"; at: string; tree?: string; why?: string; files?: string[]; /** #967: whose fault a failed integration was judged to be. */ fault?: { cause: "order" | "other" | "together" | "environment"; order: string | null; reason: string; by: "model" | "rule" } } | null; fix_of?: string | null;
  /** Fleet lane 5: the attempt runs on a Hub worker. Written before the enqueue (key, branch, base, run id), the item id once the Hub answers; a restart
   *  looks the item up by key instead of enqueueing again. */
  remote?: { key: string; attempt: number; item: string | null; at: string } | null;
  /** Fleet lane 5: the key (kid) whose signature on the remote receipt was accepted when the part landed, and the Hub runner that reported it. */
  signed_by?: { kid: string; runner: string | null } | null;
  /** Fleet lane 10: the repository the part changes, by its name in record.repos; absent for the program's home repository (the record's checkout). */
  repo?: string;
  /** Which step of a change across repositories the part is (knowledge/change_order.ts). */
  phase?: import("../knowledge/change_order.ts").Phase;
  /** #965: what the order needs from another order (named by order id, with the interface it goes through when that order is in another repository) and what it
   *  hands over to the orders after it. */
  inputs?: OrderInput[]; hands_over?: string[];
  /** #967: the checks its receipt recorded as passed, each with the folder it ran in, and the tree they were last run on together with everything before it. */
  commands?: import("./integrate.ts").OrderCommand[]; checked_on?: string | null;
  /** A workspace command is reusable only with the same declared inputs and their current revisions. */
  checked_inputs?: string | null;
  /** #968: the context pack its last attempt started with: sha256 of the pack file beside the record. */
  pack?: { sha256: string; file: string } | null;
  /** What each attempt cost, in order; null: not measured. `usd` above is the sum, or null when one attempt was not measured. */
  spent?: (number | null)[];
  /** The words of each line its last attempt was handed, by line id. A line a person changed since is not shown by that attempt. */
  given?: Record<string, string>;
  /** A person changed the goal's lines while this order waited, so it is not built any more: it stays in the account and asks nothing of the goal. */
  withdrawn?: boolean }
export interface OrderInput { from: string; what: string; interface?: string }
export interface RecordWave { n: number; parts: Record<string, ProgramPart> }
export interface AcceptanceLine { /** Set on a check a part adds for itself: the part's id. A line without it is the goal's own. */ part?: string; id: string; text: string; covers: string[]; added_wave: number; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null;
  /** Fleet lane 1: the tree the line was last shown green on (a check run on the integration tree after a merge, or the closing check), and the target base commit merged into it then. */
  proven_on?: { tree: string; base: string | null } | null;
  /** Fleet lane 10: the repositories this line needs built together (names in record.repos, "." for the home repository), as the planner marked them on
   *  the part that carries it. Such a line is proven only by a check run with those repositories' final trees side by side; absent: one repository. */
  needs?: string[];
  /** Fleet lane 10: the final tree of each repository a spanning line was shown green with, side by side. */
  proven_across?: Record<string, string> | null;
  /** #966: a drop the planner proposed. The line stays open until a person accepts it; `accepted` is on a line a person agreed to drop, and only such a line is dropped. */
  drop?: { reason: string; round: number; at: string } | null; accepted?: { at: string; by: string } | null }
/** #964: the goal's own lines, frozen before the first plan. The hash covers every line's id and words; only a person changes a line, and each change is a new
 *  revision kept in `history`. */
export interface FrozenLines { sha256: string; at: string; revision: number; history: { revision: number; sha256: string; at: string; by: string; change: string }[] }
/** #964: how the goal's lines were read: from the goal's own list, by a model, or the goal's words as one line when neither gave any. */
export interface GoalReading { at: string; source: "goal" | "model" | "words"; job: { kind: string; size: string; reason: string } | null; assumptions: string[] }
export type PlanDepth = "light" | "standard" | "deep";
export interface ProductPlan { for_whom: string; parts: { name: string; must_do: string[]; lines: string[] }[]; not_included: string[] }
export interface TechnicalPlan { structure: string; interfaces: { name: string; between: string[]; contract: string }[]; data: string; risks: { risk: string; answer: string }[] }
export interface GoalPlan { at: string; depth: { level: PlanDepth; reason: string; by: "model" | "rule" }; product: ProductPlan; technical: TechnicalPlan; sha256: string;
  /** When a person was shown the plan before the build, and how: on the terminal, or in the run's output and this record. `waits`: the build waits for their go or the time. `until`: when it starts by itself; null with waits true: it waits for a go. */
  shown: { at: string; on: "terminal" | "record"; waits: boolean; until?: string | null } | null }
/** #966: something only a person can settle, and what they said. */
export interface GoalAsk { id: string; at: string; kind: "question" | "drop" | "plan" | "repository" | "hold"; text: string; lines?: string[]; answered: { at: string; text: string } | null }
/** Fleet lane 10: a repository other than the home one that a program changes: the checkout it was found at, its own program branch (made there without
 *  being checked out, moved only by compare-and-swap), its target base, its integration worktree, the (base, tree) its lines were labelled on, and its
 *  own pull request. */
export interface ProgramRepo { path: string; branch: string | null; base_branch: string | null; integration: { id: string; worktree: string } | null; label_on: { base: string | null; tree: string; at: string } | null;
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string } }
export interface ProgramInventory { patterns: string[]; commit: string | null; files: string[]; excluded: Record<string, string>; measured_at: string }
/** How the oracle was shown to test something: the sealed tests run with the old units removed. */
export type OracleEvidence = { kind: "red_without_old"; command: string; exit_code: number; removed: string[] };
export interface ProgramOracle { ref: string; commit: string; files: { path: string; sha256: string }[]; sealed_by: { part: string; receipt: string }; evidence: OracleEvidence | null }
export interface ProgramAnswer { wave: number; at: string; source: string; text: string; /** #966: its line changes were carried out (plan/ledger.ts applyAnswers). */ applied?: boolean }
export interface CustomerExample { scenario: string; expected: string }
export interface ProgramRecord extends MilestoneRecord {
  examples?: { checks: CustomerExample[]; script_sha256: string | null; approved_sha256: string | null; approval_source?: "terminal" | "supervisor" };
  goal: string; waves: RecordWave[]; acceptance: AcceptanceLine[]; inventory: ProgramInventory | null; oracle: ProgramOracle | null; answers: ProgramAnswer[];
  opened_by: { host: string; pid: number; pid_start: string | null; at: string }; complete: boolean; best: { open: number; counted: number } | null;
  /** Set by the program driver: the branch the program works on, each planner session's cost (null when unmeasured) and when it was first opened. */
  /** Workspace membership and constraints stay attached to this goal, even through a bare restart. Never store credentials here. */
  workspace?: { name: string; revision: string; home: string; members: Record<string, string>; initial_home?: string };
  workspace_result?: import("../util/composite_seal.ts").WorkspaceEvidence;
  constraints?: { provider: string; no_pr: boolean; cap_usd: number; model_sha256: string; ledger_sha256?: string };
  cap_error?: string;
  /** A restart cannot spend the ledger's opening balance, or any later charge, a second time. */
  ledger_open_usd?: number;
  ledger_high_usd?: number;
  branch?: string | null; plan_usd?: (number | null)[]; first_opened?: string;
  /** The sealed old-behaviour tests run on the final tree with the inventoried old files removed: the command, its exit code and the HEAD it ran on. */
  final_check?: { command: string; exit_code: number; head: string } | null;
  /** Shared with lanes F2 and the login helper (read exactly these): what the driver intends (running; stopped on completion, cancel, the no-progress
   *  stop or `loki control stop --all`; held while it waits for a person), why it stopped, the no-progress count, and how many starts in a row resumed
   *  it with no progress since. A stopped program is never continued by a bare start; `loki start --program` with its goal restarts it. */
  wanted?: "running" | "stopped" | "held"; stop_reason?: string | null; no_progress_rounds?: number; resumes_without_progress?: number;
  /** Fleet lane 1: the managed integration worktree (its scratch branch; the program branch moves only by compare-and-swap), the branch the program was
   *  made from (its target base), and the (base, tree) commits the label was computed on. */
  integration?: { id: string; worktree: string } | null; base_branch?: string | null; label_on?: { base: string | null; tree: string; at: string } | null;
  /** Fleet lane 5: parts run on Hub workers (loki start --program --remote): the Hub the driver enqueues to and the origin the workers fetch from and
   *  push to. A bare start that continues the program keeps this mode. The integrator and the label stay with this driver. */
  remote?: { hub: string; origin: string; repo: string } | null;
  /** Fleet lane 10: the one pull request of the program branch. `origin` is pinned when the program first runs with a pull request wanted (the push
   *  script refuses an origin changed since); url, draft and head are written once a pull request was opened or updated for that head. Absent: no
   *  pull request is wanted (--no-pr) or the checkout had no origin. */
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string };
  /** Fleet lane 10: the other repositories this program changes, by name, and the checkout folders the person named with --repo (kept, so a bare start
   *  that continues the program finds them again). Both absent for a program of one repository. */
  repos?: Record<string, ProgramRepo>; repo_folders?: string[];
  /** The calls between the program's repositories, by its names for them, as last read from their manifests and contracts. */
  calls?: import("../knowledge/edges.ts").Edge[];
  /** #964 to #966: how the lines were read, their frozen hash, both plans, what was asked of a person, and when the goal was finished. */
  reading?: GoalReading | null; frozen?: FrozenLines | null; plan?: GoalPlan | null; asks?: GoalAsk[]; finished_at?: string | null;
}
export interface Program { path: string; rec: ProgramRecord }
export class ProgramWriteError extends Error {}

export const programKey = (goal: string): string => sha256(goal.trim());
export const programRecordPath = (repoDir: string, goal: string): string => join(repoDir, ".loki", "milestones", `${programKey(goal).slice(0, 16)}.json`);
/** The durable root for part worktrees, next to the record (never the OS temp folder, which a reboot can clear). */
export const programWorktreeRoot = (p: Program): string => p.path.replace(/\.json$/, ".worktrees");
export const programOracleRef = (rec: ProgramRecord): string => `refs/loki/program/${rec.spec_sha256.slice(0, 16)}/oracle`;
export function isProgram(r: unknown): r is ProgramRecord { const x = r as Partial<ProgramRecord> | null; return !!x && typeof x === "object" && Array.isArray(x.waves) && Array.isArray(x.acceptance) && typeof x.goal === "string"; }
/** Cross-check the shared ledger against the prices saved by the planner and workers. */
export function spentFloor(rec: ProgramRecord): number {
  const charges = [...(rec.plan_usd ?? []), ...rec.waves.flatMap((w) => Object.values(w.parts).flatMap((p) => p.spent ?? []))];
  const known = charges.reduce<number>((total, n) => n !== null && Number.isFinite(n) && n >= 0 ? total + n : Infinity, rec.ledger_open_usd ?? 0);
  return Math.max(rec.ledger_high_usd ?? 0, known);
}
/** The folder beside the goal record that keeps the goal's own judgment calls (their answers, and what they cost). */
export const judgeDir = (recordPath: string): string => recordPath.replace(/\.json$/, ".judge");
export const nowIso = (): string => new Date().toISOString();
const opener = (): ProgramRecord["opened_by"] => ({ host: hostname(), pid: process.pid, pid_start: processStartTime(process.pid), at: nowIso() });

/** Writes the record; throws ProgramWriteError when it cannot (full disk, unwritable folder). A caller never goes on as if it were written. */
/** The fields other writers set on disk while a driver holds the record in memory (`loki control stop --all`, the unattended helper): a value on disk
 *  that differs from what this process last read or wrote was written by someone else, and wins over the memory copy. A stop a person wrote is never
 *  overwritten by the driver's next write. */
const SHARED_FIELDS = ["wanted", "stop_reason", "resumes_without_progress"] as const;
const lastSeen = new Map<string, string>();
const sharedOf = (r: Record<string, unknown>): string => JSON.stringify(SHARED_FIELDS.map((k) => r[k] ?? null));
export function writeProgram(path: string, rec: ProgramRecord): void {
  // `loki answer` appends to the record on disk while a driver holds it in memory: keep every answer row on disk the memory copy lacks (matched on at and text)
  const disk = readJson(path);
  if (disk?.["spec_sha256"] === rec.spec_sha256 && Array.isArray(disk["answers"])) for (const a of disk["answers"] as ProgramAnswer[]) if (a && typeof a.text === "string" && !rec.answers.some((x) => x.at === a.at && x.text === a.text)) rec.answers.push(a);
  const seen = lastSeen.get(path);
  if (disk?.["spec_sha256"] === rec.spec_sha256 && seen !== undefined) { const was = JSON.parse(seen) as unknown[]; SHARED_FIELDS.forEach((k, i) => { const v = disk[k] ?? null; if (JSON.stringify(v) !== JSON.stringify(was[i])) (rec as unknown as Record<string, unknown>)[k] = v ?? undefined; }); }
  try { mkdirSync(dirname(path), { recursive: true }); atomicWriteJson(path, rec); } catch (e) { throw new ProgramWriteError(`the program record ${path} could not be written (${(e as Error).message}); the previous record is unchanged`); }
  lastSeen.set(path, sharedOf(rec as unknown as Record<string, unknown>));
}
/** The record for this goal, else (planText given) an old milestone record keyed by its plan text, adopted as wave 1 (not written). */
export function readProgram(repoDir: string, goal: string, planText?: string): Program | null {
  const path = programRecordPath(repoDir, goal), r = readJson(path);
  if (isProgram(r) && r.spec_sha256 === programKey(goal)) { lastSeen.set(path, sharedOf(r as unknown as Record<string, unknown>)); return { path, rec: r }; }
  const old = planText === undefined ? null : readMilestoneRecord(milestoneRecordPath(repoDir, planText), sha256(planText));
  if (!old) return null;
  const parts: Record<string, ProgramPart> = {};
  for (const m of old.milestones) parts[`m${m.n}`] = { id: `m${m.n}`, title: m.title, slice: m.title, depends_on: [], state: m.verdict === "VERIFIED" ? "done" : "held", run_id: m.run_id, worktree: null, started_at: null, result: { verdict: m.verdict, rc: m.rc, head_sha: m.head_sha, receipt: m.receipt }, note: null };
  return { path, rec: { ...newProgram(goal), spec_path: old.spec_path, milestones: old.milestones, waves: [{ n: 1, parts }] } };
}
function newProgram(goal: string): ProgramRecord {
  return { spec_sha256: programKey(goal), spec_path: null, milestones: [], goal: goal.trim(), waves: [], acceptance: [], inventory: null, oracle: null, answers: [], opened_by: opener(), complete: false, best: null };
}
/** Archive the program record last. If a rename fails, undo our own moves. After a crash,
 *  the pending stamp lets --fresh finish the same archive without mixing two runs. */
export function setAsideProgram(repoDir: string, goal: string, old: Program | null, fresh: boolean, sharedLedger?: string): { path: string; branch?: string } | null {
  const file = programRecordPath(repoDir, goal), base = file.slice(0, -5), pending = base + ".set-aside.pending";
  const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  const retry = present(pending);
  if (!retry && (!fresh || !old)) return null;
  let stamp = new Date().toISOString().replace(/[-:.]/g, "");
  if (retry) {
    const saved = readJson(pending);
    if (saved?.spec_sha256 !== programKey(goal) || typeof saved.stamp !== "string" || !/^\d{8}T\d{9}Z$/.test(saved.stamp))
      throw new ProgramWriteError(`cannot read interrupted archive ${pending}`);
    stamp = saved.stamp;
  }
  const suffix = `-set-aside-${stamp}`, archive = base + "." + suffix.slice(1);
  if (!old) {
    if (!present(file) && readJson(archive + ".json")?.spec_sha256 === programKey(goal)) { unlinkSync(pending); return null; }
    throw new ProgramWriteError("the interrupted archive has no readable goal record");
  }
  if (!fresh) throw new ProgramWriteError("an interrupted archive must finish before this goal can restart. Repeat the start with --fresh");
  const branch = "loki/prog-" + programKey(goal).slice(0, 16);
  const moves: { forward: () => void; back: () => void }[] = [];
  const plan = (from: boolean, to: boolean, name: string, forward: () => void, back: () => void) => {
    if (to && (!retry || from)) throw new ProgramWriteError(`archive destination already exists for ${name}`);
    if (from) moves.push({ forward, back });
  };
  const members = [[".", repoDir], ...Object.entries(old.rec.repos ?? {}).map(([k,r]) => [k, r.path] as const)] as const;
  let home: string | undefined;
  for (const [key, dir] of members) {
    // Derive both ref names. A mutable record cannot choose another branch to rename.
    const from = branch + (contractOf(key) === null ? "" : "-contract"), to = from + suffix;
    const refs = safeGit(dir, ["for-each-ref", "--format=%(refname)", "refs/heads/" + from, "refs/heads/" + to]).split("\n");
    const have = refs.includes("refs/heads/" + from), moved = refs.includes("refs/heads/" + to);
    if (key === "." && (have || moved)) home = to;
    if (have && safeGit(dir, ["worktree", "list", "--porcelain"]).split("\n").includes("branch refs/heads/" + from))
      throw new ProgramWriteError(`switch off ${from} in ${key} before starting fresh`);
    plan(have, moved, key, () => safeGit(dir, ["branch", "-m", from, to]), () => safeGit(dir, ["branch", "-m", to, from]));
  }
  const extras = readdirSync(dirname(file)).filter((n) => n.startsWith(basename(base) + ".")).map((n) => n.slice(basename(base).length))
    .filter((ext) => /^\.(?:parts|ledger|account\.txt|composite|close-\d+\.json|pr-body(?:-[A-Za-z0-9_.-]+)?\.md)$/.test(ext));
  for (const ext of [...extras, ".json"]) {
    const from = base + ext, to = archive + ext;
    if (sharedLedger && ext === ".ledger" && resolve(sharedLedger) === resolve(from)) continue;
    plan(present(from), present(to), ext, () => renameSync(from, to), () => renameSync(to, from));
  }
  if (!retry) atomicWriteJson(pending, { spec_sha256: old.rec.spec_sha256, stamp });
  const done: typeof moves = [];
  try {
    for (const move of moves) { move.forward(); done.push(move); }
  } catch (e) {
    let undone = !retry;
    for (const move of done.reverse()) { try { move.back(); } catch { undone = false; } }
    if (undone) unlinkSync(pending);
    throw new ProgramWriteError(`--fresh could not set aside the program. ${undone ? "Restored the previous run" : "Retry with --fresh to finish the archive"} (${(e as Error).message.split("\n")[0]})`);
  }
  unlinkSync(pending);
  return { path: archive + ".json", branch: home };
}
/** Read or create the goal record and stamp the current process. */
export function openProgram(repoDir: string, goal: string, planText?: string): Program & { created: boolean } {
  const at = programRecordPath(repoDir, goal), why = readState(at, isRecord).why;
  if (why === "unreadable" || why === "wrong shape") throw new ProgramWriteError(`the record of this goal (${at}) cannot be read, so nothing was run. It was left as it is. Fix it, or move it aside to start this goal fresh, then run this again`);
  const found = readProgram(repoDir, goal, planText), p = found ?? { path: programRecordPath(repoDir, goal), rec: newProgram(goal) };
  p.rec.opened_by = opener();
  for (const l of p.rec.acceptance) if (l.state === "dropped" && !l.accepted) Object.assign(l, { state: "open", drop: { reason: l.reason ?? "no reason written", round: l.added_wave, at: nowIso() } }); // #966: a record from before a person had to agree
  writeProgram(p.path, p.rec);
  return { ...p, created: found === null };
}
/** The open (not complete) program for this goal, or with no goal the most recently written open program in this checkout; null when none. Never reads LOKI_NO_RESUME. */
export function openProgramFor(repoDir: string, goal?: string): Program | null {
  if (goal !== undefined && goal.trim() !== "") { const p = readProgram(repoDir, goal); return p && !p.rec.complete && p.rec.wanted !== "stopped" ? p : null; } // a stopped program is never continued by a plain start
  const dir = join(repoDir, ".loki", "milestones");
  let names: string[] = [], best: (Program & { at: number }) | null = null;
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const path = join(dir, n), r = readJson(path);
    if (r === null) process.stderr.write(`loki: ${path} cannot be read, so it was not looked at; it was left as it is\n`);
    if (!isProgram(r) || r.complete || r.wanted === "stopped") continue;
    let at = 0; try { at = statSync(path).mtimeMs; } catch { continue; }
    if (!best || at > best.at) best = { path, rec: r, at };
  }
  return best ? { path: best.path, rec: best.rec } : null;
}
/** The run ids of every part, so a caller does not offer a program's part as a standalone resume. */
export const programRunIds = (rec: ProgramRecord): Set<string> => new Set(rec.waves.flatMap((w) => Object.values(w.parts).map((x) => x.run_id ?? "")).filter(Boolean));
/** The newest planned entry for a part id (a lost or held part may be planned again in a later wave under the same id). */
export function findPart(rec: ProgramRecord, id: string): ProgramPart | null {
  for (let i = rec.waves.length - 1; i >= 0; i--) { const x = rec.waves[i]!.parts[id]; if (x) return x; }
  return null;
}
/** Adds wave n+1 with its parts (ids unique in the wave; a dependency names a part of this wave or an earlier one). */
export function addProgramWave(p: Program, parts: { id: string; title: string; slice: string; depends_on?: string[] }[]): RecordWave {
  const wave: RecordWave = { n: p.rec.waves.length + 1, parts: {} };
  for (const x of parts) {
    if (!PART_ID_RE.test(x.id) || wave.parts[x.id]) throw new Error(`program part id ${JSON.stringify(x.id)} is not a valid unique id`);
    wave.parts[x.id] = { id: x.id, title: x.title, slice: x.slice, depends_on: [...(x.depends_on ?? [])], state: "planned", run_id: null, worktree: null, started_at: null, result: null, note: null };
  }
  for (const x of Object.values(wave.parts)) for (const d of x.depends_on) if (!wave.parts[d] && !findPart(p.rec, d)) throw new Error(`program part ${x.id} depends on unknown part ${d}`);
  p.rec.waves.push(wave); writeProgram(p.path, p.rec);
  return wave;
}
/** Before a part is spawned: its run id (when preset) and worktree go on disk, so a kill -9 or a reboot finds the in-flight part again. */
export function startPart(p: Program, id: string, at: { run_id: string | null; worktree: string | null }): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  Object.assign(x, { state: "started", run_id: at.run_id, worktree: at.worktree, started_at: nowIso(), note: null });
  writeProgram(p.path, p.rec);
}
/** The one landed test, for a local checkout (target HEAD) and an origin (target a fetched remote ref): the recorded, non-null head commit is an ancestor of the target tip. */
export function partLanded(repoDir: string, headSha: string | null, target: string): boolean {
  if (!headSha || !/^[0-9a-f]{7,64}$/.test(headSha)) return false;
  const tip = git(repoDir, ["rev-parse", "--verify", "-q", `${target}^{commit}`]);
  return tip !== "" && safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", headSha, tip], { encoding: "utf8" }).status === 0;
}
/** After a part's run: done only when exactly VERIFIED and landed in target; anything else is held and goes back to the planner. */
export function finishPart(repoDir: string, p: Program, id: string, r: PartResult & { run_id: string | null }, target: string): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  x.run_id = r.run_id ?? x.run_id; x.result = { verdict: r.verdict, rc: r.rc, head_sha: r.head_sha, receipt: r.receipt };
  x.state = r.verdict === "VERIFIED" && partLanded(repoDir, r.head_sha, target) ? "done" : "held";
  writeProgram(p.path, p.rec);
}
/** Keep the scope local to the order and its upstream services. A missing revision disables
 * reuse. This key never substitutes for re-proving goal lines or running the workspace check. */
export function checkInputs(rec: ProgramRecord, order: ProgramPart, revision: (name: string) => string): string | null {
  if (!rec.workspace) return null;
  const orders = new Set([order]), names = new Set<string>(), inputs: unknown[] = [];
  for (const x of orders) {
    const name = x.repo ?? ".";
    names.add(name);
    const lines = (x.lines ?? []).map(id => rec.acceptance.find(l => l.id === id));
    if (lines.some(l => !l)) return null;
    for (const line of lines) for (const need of line?.needs ?? []) names.add(need);
    inputs.push([x.id, name, x.depends_on, x.inputs, x.commands, x.result, lines.map(l => [l?.id, l?.text, l?.needs])]);
    for (const id of [...x.depends_on, ...(x.inputs ?? []).map(i => i.from)]) {
      const dep = findPart(rec, id);
      if (!dep || dep.state !== "done") return null;
      orders.add(dep);
    }
  }
  for (const name of names) {
    const rev = revision(name);
    if (!rev) return null;
    const calls = (rec.calls ?? []).filter(c => c.from === (contractOf(name) ?? name));
    for (const c of calls) if (c.to) names.add(c.to);
    inputs.push([name, rev, calls]);
  }
  return sha256(JSON.stringify([rec.spec_sha256, rec.workspace.revision, rec.examples?.approved_sha256, inputs]));
}
/** Resume (a new process on this checkout): a done part whose commit is no longer in target is lost (a history rewrite), never counted VERIFIED, and
 *  the lines it proved are open again; a started part is in flight (resume its run_id in its worktree); held, lost and planned parts are for the planner. */
export function recoverProgram(repoDir: string, p: Program, target: string, where?: (x: ProgramPart) => { repoDir: string; target: string }): { done: string[]; inFlight: { id: string; run_id: string | null; worktree: string | null }[]; toPlan: string[]; lost: string[] } {
  const res = { done: [] as string[], inFlight: [] as { id: string; run_id: string | null; worktree: string | null }[], toPlan: [] as string[], lost: [] as string[] };
  const latest = new Set<ProgramPart>(p.rec.waves.flatMap((w) => Object.values(w.parts)).map((x) => findPart(p.rec, x.id)!));
  const lose = (x: ProgramPart, reason: string) => {
    x.state = "lost"; x.note = reason; res.lost.push(x.id);
    x.checked_on = null; x.checked_inputs = null;
    for (const l of p.rec.acceptance) if (l.state === "proven" && l.proven_by?.part === x.id)
      Object.assign(l, { state: "open", proven_by: null, proven_on: null, proven_across: null });
  };
  for (const x of latest) {
    const at = where ? where(x) : { repoDir, target }; // fleet lane 10: a part of another repository is measured against that repository's program branch
    if (x.state === "done" && !(x.result?.verdict === "VERIFIED" && partLanded(at.repoDir, x.result.head_sha, at.target))) {
      lose(x, `its commit ${x.result?.head_sha ?? "(none recorded)"} is not in ${at.target}`);
    }
  }
  // A history rewrite takes away the basis for a downstream result even when its own commit survived.
  if (p.rec.workspace) {
    const blocked = new Set([...latest].filter(x => x.state === "lost").map(x => x.id));
    for (const id of blocked) for (const x of latest) {
      if (x.state !== "done" || !(x.depends_on.includes(id) || x.inputs?.some(i => i.from === id))) continue;
      lose(x, `dependency ${id} was lost`); blocked.add(x.id);
    }
    if (res.lost.length) delete p.rec.workspace_result;
  }
  for (const x of latest) {
    if (x.state === "done") res.done.push(x.id);
    else if (x.state === "started") res.inFlight.push({ id: x.id, run_id: x.run_id, worktree: x.worktree });
    else res.toPlan.push(x.id);
  }
  writeProgram(p.path, p.rec);
  return res;
}
/** Appends goal lines (append-only; the same text is never added twice). Returns the ids of the given lines. */
export function addAcceptance(p: Program, wave: number, lines: { text: string; covers?: string[]; part?: string }[]): string[] {
  const ids = lines.map((l) => {
    const text = l.text.trim(); if (!text) throw new Error("an acceptance line needs text");
    const had = p.rec.acceptance.find((a) => a.text === text);
    if (had) { for (const c of l.covers ?? []) if (!had.covers.includes(c)) had.covers.push(c); return had.id; } // the same line again may name the files it covers
    const id = `L${Math.max(0, ...p.rec.acceptance.map((a) => Number(a.id.slice(1)) || 0)) + 1}`; // never an id that was given before
    p.rec.acceptance.push({ id, text, covers: [...(l.covers ?? [])], added_wave: wave, state: "open", proven_by: null, reason: null, ...(l.part ? { part: l.part } : {}) });
    return id;
  });
  writeProgram(p.path, p.rec);
  return ids;
}
export const lineOf = (p: Program, id: string): AcceptanceLine => { const l = p.rec.acceptance.find((a) => a.id === id); if (!l) throw new Error(`no acceptance line ${id}`); return l; };
/** An open line proven by a part's receipt. A dropped line is never proven later. */
export function proveLine(p: Program, id: string, by: { part: string; receipt: string }): void {
  const l = lineOf(p, id); if (l.state === "dropped") throw new Error(`acceptance line ${id} was dropped`);
  if (!by.receipt) throw new Error(`acceptance line ${id} needs a receipt to be proven`);
  Object.assign(l, { state: "proven", proven_by: { part: by.part, receipt: by.receipt } }); writeProgram(p.path, p.rec);
}
/** #966: the planner proposes to drop a line, with a written reason. The line stays open until a person accepts (plan/ledger.ts applyAnswers). */
export function proposeDrop(p: Program, id: string, reason: string, round: number): void {
  const l = lineOf(p, id);
  if (!reason.trim()) throw new Error(`dropping acceptance line ${id} needs a reason`);
  if (l.state !== "open") return;
  l.drop = { reason: reason.trim(), round, at: nowIso() };
  writeProgram(p.path, p.rec);
}
/** A person agreed to drop a line, or dropped it themselves. Only this makes a line dropped. */
export function acceptDrop(p: Program, id: string, by: string, reason?: string): void {
  const l = lineOf(p, id);
  const why = (reason ?? "").trim() || l.drop?.reason || "";
  if (!why) throw new Error(`dropping acceptance line ${id} needs a reason`);
  Object.assign(l, { state: "dropped", proven_by: null, proven_on: null, reason: why, accepted: { at: nowIso(), by } });
  writeProgram(p.path, p.rec);
}
/** Measures the program's subject once (the first wave names the patterns): the tracked files `git ls-files` lists for them, at HEAD. */
export function measureInventory(repoDir: string, p: Program, patterns: string[]): ProgramInventory {
  if (p.rec.inventory) return p.rec.inventory;
  const pats = patterns.map((x) => x.trim()).filter(Boolean); if (!pats.length) throw new Error("an inventory needs at least one pattern");
  const r = safeGitSpawn(repoDir, ["ls-files", "-z", "--", ...pats], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${String(r.stderr ?? "").trim().split("\n")[0]}`);
  p.rec.inventory = { patterns: pats, commit: headSha(repoDir), files: String(r.stdout).split("\0").filter(Boolean).sort(), excluded: {}, measured_at: nowIso() };
  writeProgram(p.path, p.rec);
  return p.rec.inventory;
}
/** Excludes an inventoried file from the account, with a written reason. */
export function excludeFromInventory(p: Program, file: string, reason: string): void {
  const inv = p.rec.inventory; if (!inv || !inv.files.includes(file)) throw new Error(`${file} is not in the program inventory`);
  if (!reason.trim()) throw new Error(`excluding ${file} needs a reason`);
  inv.excluded[file] = reason.trim(); writeProgram(p.path, p.rec);
}
/** Every inventoried file is covered by a line that is not dropped, or excluded with a reason; otherwise the program cannot read VERIFIED (ok false).
 *  measured false: no inventory was taken (not every program has a subject). A measured inventory with no file is not ok: the patterns found nothing. */
export function inventoryAccount(rec: ProgramRecord): { measured: boolean; ok: boolean; covered: string[]; excluded: string[]; uncovered: string[] } {
  const inv = rec.inventory; if (!inv) return { measured: false, ok: true, covered: [], excluded: [], uncovered: [] };
  const by = new Set(rec.acceptance.filter((l) => l.state !== "dropped").flatMap((l) => l.covers)), covered: string[] = [], excluded: string[] = [], uncovered: string[] = [];
  for (const f of inv.files) (by.has(f) ? covered : inv.excluded[f] ? excluded : uncovered).push(f);
  return { measured: true, ok: inv.files.length > 0 && uncovered.length === 0, covered, excluded, uncovered };
}
const blobSha = (repoDir: string, commit: string, path: string): string | null => {
  const r = safeGitSpawn(repoDir, ["cat-file", "blob", `${commit}:${path}`], { maxBuffer: 1 << 30 });
  return r.status === 0 ? createHash("sha256").update(r.stdout).digest("hex") : null;
};
/** Seals the old-behaviour tests (write-once): a ref refs/loki/program/<id>/oracle holds the sealed commit so it survives a rewrite of the target and gc,
 *  and the sha256 of each file's bytes at that commit is recorded. The sealing part's receipt is the anchor: its head_sha must be the sealed commit. */
export function sealProgramOracle(repoDir: string, p: Program, o: { commit: string; files: string[]; sealed_by: { part: string; receipt: string } }): ProgramOracle {
  if (p.rec.oracle) throw new Error("the program oracle is already sealed (seal is write-once)");
  const commit = git(repoDir, ["rev-parse", "--verify", "-q", `${o.commit}^{commit}`]); if (!commit) throw new Error(`cannot resolve the oracle commit ${o.commit}`);
  if (!o.files.length) throw new Error("an oracle needs at least one sealed file");
  if (readJson(resolve(repoDir, o.sealed_by.receipt))?.["head_sha"] !== commit) throw new Error(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${commit}`);
  const files = o.files.map((path) => { const h = blobSha(repoDir, commit, path); if (!h) throw new Error(`${path} is not in commit ${commit}`); return { path, sha256: h }; });
  const ref = programOracleRef(p.rec);
  if (safeGitSpawn(repoDir, ["update-ref", ref, commit], { encoding: "utf8" }).status !== 0) throw new Error(`could not write ${ref}`);
  p.rec.oracle = { ref, commit, files, sealed_by: { ...o.sealed_by }, evidence: null };
  writeProgram(p.path, p.rec);
  return p.rec.oracle;
}
/** Records how the oracle was shown to test something (a measured fact for oracleState, never a caller's boolean). */
export function recordOracleEvidence(p: Program, ev: OracleEvidence): void {
  if (!p.rec.oracle) throw new Error("no program oracle is sealed");
  if (!ev.command.trim() || !Number.isInteger(ev.exit_code) || !ev.removed.length) throw new Error("red_without_old evidence needs the command, its exit code and the removed files");
  p.rec.oracle.evidence = ev; writeProgram(p.path, p.rec);
}
/** available: the ref still holds the sealed commit, every sealed file hashes as recorded at that commit, and the sealing part's receipt verifies with
 *  head_sha equal to that commit. Anything missing or mismatched reads "oracle not available", never passed. ran: available, and the
 *  sealed tests went red (a test failure, not 126, 127 or a signal) with
 *  every inventoried, not excluded file removed. */
export async function oracleState(repoDir: string, rec: ProgramRecord, verifyReceipt: typeof VerifyReceiptFn): Promise<{ available: boolean; ran: boolean; reason: string | null }> {
  const o = rec.oracle, no = (reason: string) => ({ available: false, ran: false, reason: `oracle not available: ${reason}` });
  if (!o) return no("no oracle was sealed");
  if (git(repoDir, ["rev-parse", "--verify", "-q", `${o.ref}^{commit}`]) !== o.commit) return no(`${o.ref} is missing or no longer holds ${o.commit}`);
  for (const f of o.files) if (blobSha(repoDir, o.commit, f.path) !== f.sha256) return no(`${f.path} at ${o.commit.slice(0, 12)} does not match its sealed sha256`);
  const rp = resolve(repoDir, o.sealed_by.receipt), r = readJson(rp);
  if (!r || r["head_sha"] !== o.commit) return no(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${o.commit.slice(0, 12)}`);
  try { if ((await verifyReceipt(rp)).verdict !== "VERIFIED") return no(`the sealing part's receipt ${o.sealed_by.receipt} does not verify`); } catch { return no(`the sealing part's receipt ${o.sealed_by.receipt} could not be verified`); }
  const ev = o.evidence, ok = { available: true, reason: null };
  if (!ev) return { ...ok, ran: false, reason: "oracle strength not measured" };
  const need = (rec.inventory?.files ?? []).filter((f) => !rec.inventory!.excluded[f]), missing = need.filter((f) => !ev.removed.includes(f));
  if (ev.exit_code === 0 || ev.exit_code === 126 || ev.exit_code === 127 || ev.exit_code >= 128) return { ...ok, ran: false, reason: `the sealed tests exited ${ev.exit_code} with the old units removed (${ev.command}), not a test failure` };
  return missing.length ? { ...ok, ran: false, reason: `the red run kept ${missing.length} inventoried file(s), e.g. ${missing[0]}` } : { ...ok, ran: true };
}
/** Before each wave: reads and archives .loki/HUMAN_INPUT.md (util/steer.ts consumeSteer) into record.answers, so every later wave sees it. */
export function takeSteer(repoDir: string, p: Program, wave: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const sink: IntentRevision[] = [], text = consumeSteer(repoDir, env, () => new Date(), sink);
  const bad = sink.find((x) => x.unapplied);
  if (bad) throw new Error(`a steer in .loki/HUMAN_INPUT.md could not be read (${bad.reason ?? "unknown"}); it did not reach the program`);
  if (text === null) return null;
  p.rec.answers.push({ wave, at: nowIso(), source: ".loki/HUMAN_INPUT.md", text });
  try { writeProgram(p.path, p.rec); } catch (e) { throw new ProgramWriteError(`${(e as Error).message}; the steer text is kept in .loki/logs/human-input-*.md`); }
  return text;
}
/** Progress for the stop rule: the open count, among lines that existed before the wave, fell below the best so far. The best so far rises by the
 *  lines first counted at this wave's start that were open then, so lines a wave adds count from the next wave and a re-proven line is not progress. */
export function waveProgress(before: ProgramRecord, after: ProgramRecord): { progress: boolean; best: { open: number; counted: number } } {
  const S = before.acceptance.map((l) => l.id), open = (r: ProgramRecord, id: string): boolean => { const s = r.acceptance.find((l) => l.id === id)?.state; return s !== "proven" && s !== "dropped"; };
  const baseline = (before.best?.open ?? 0) + S.slice(Math.min(before.best?.counted ?? 0, S.length)).filter((id) => open(before, id)).length;
  const now = S.filter((id) => open(after, id)).length;
  return { progress: now < baseline, best: { open: Math.min(baseline, now), counted: S.length } };
}
/** Ends a wave: stores the best so far and writes the record. before is a copy taken at the wave's start (structuredClone(p.rec)). */
export function closeWave(p: Program, before: ProgramRecord): boolean {
  const r = waveProgress(before, p.rec);
  p.rec.best = r.best; writeProgram(p.path, p.rec);
  return r.progress;
}
