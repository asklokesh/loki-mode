// Loki 10 state machine (ENGINE.md section 4): stage table, Plan || Wall, optional() loader, stage limits, global cap, stop reasons (stalled, fatal). Siblings arrive only through RunContext; stages come from ./stages/<name>.ts.
import { startStep } from "../util/steps.ts";
import { joinUnderstood, runReading } from "../util/intent_card.ts";
import { spawnSync } from "node:child_process";
import { boxDriverName } from "../runner/box/open.ts";
import { BOX_KILL_GRACE_MS } from "../runner/worker_proc.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { baseDepsLinker } from "../util/base_guard.ts";
import { isAbsolute, join, relative, resolve } from "node:path"; import { closeToSessions } from "../util/withheld.ts";
import { noteRegenerated, regenDropOn } from "../e10ext/commit_filter.ts"; import { bytecodeRemovals, noteIntakeBytecode, sweepRunBytecode } from "../features/runner_config.ts";
import { readEvents } from "./events.ts"; import { hooks, settleWithin } from "./hooks.ts"; import { cascadeIntroducedOn, cascadeV0On, wallConcurrent } from "../util/wall_knobs.ts"; import { attemptModel, CASCADE_INTRODUCED_LEAD, cascadeIntroducedTail, cascadeWallNote, wallFailedOf } from "../features/attempts.ts"; import { builderCanClose, lineCheckFailed, ordersOf, closureMoved, closureRounds, closureStop, CLOSURE_ROUNDS_BUILT, failureClasses, recordClosureRound, verifiedBounds, verifiedOn } from "./closure.ts"; import { judgeOff } from "../features/opus_consult.ts"; import { wallEnabled } from "./sizing.ts";
import { QUICK_ONLY_NOTE } from "../e10ext/select.ts"; import { safeGit, treeDiffStat, treeSnapshot } from "../util/safe_git.ts"; import { growthFact, noteBuilt, recordRound } from "./rounds_record.ts";
import { assumptionOf, consultAvailable, judge, neverStopActive, readConsults, type NeverStopRecord } from "../features/opus_consult.ts";
import { awayOf, rerunOnQuota, sessionKind, usageLimitOf, usageResetAtMs, type UsageWait } from "../runner/retry_class.ts"; import { INTERRUPTED_BRIEF, interruptedSession } from "../runner/session_resume.ts";
import { LOKI_ASKS } from "./hold_labels.ts"; import { issueAcceptanceOf } from "../util/intent_card.ts"; import { REGISTRY } from "./registry.ts"; import { cachedRerun, checkCouldNotRun, labelAsks } from "./proof_rerun.ts"; import { environmentShaped } from "./failures.ts";
import { readRunControl, runControlBoundary } from "../util/run_control.ts"; import { readAllowedHosts } from "../runner/container_network.ts"; import { timeBudgetNote, timeNoteOn } from "../util/run_cap.ts"; import { FINISH_LINE, issueRunBrief } from "../e10ext/context.ts"; import { discardedData, withSteer } from "../util/steer.ts"; import { declinedLines, linesNamed } from "./stages/xreview.ts"; import { attemptDeps, QUESTION_HOLD_LEAD, questionSentence, restoreReadOnly, savedImplementBrief, type ReadOnlyFile } from "./stages/implement.ts"; import { AttemptsRestoreError, attemptsEarly, attemptsK, isClean, MIN_ATTEMPT_WINDOW_S, runExtraAttempts, signalNotProven, type AttemptSignal } from "../features/attempts.ts"; import { buildModelNow, type Escalation, escalateBuild, nextBuildModel, policyInForce } from "../runner/router/policy.ts"; import { blindChecks, eventForLog, builderWords, decideNext, isBlind, type NextDecision, nextEvent, type NextState, type NextStep, noStrongerLine, NO_STRONGER_LEAD } from "./fix_in_run.ts"; import { removeHoldout } from "../util/holdout.ts"; import { distrustGreenBase } from "./stages/wall.ts";
import { backstopS, clockHold, defaultBudgetsOn, DEEP_IMPLEMENT_LIMIT_S, DEFAULT_CAP_S, hangSilenceS, MAX_FIX_ROUNDS, noProgressRounds, STAGE_BUDGETS, VERIFY_STOPPED_NOTE, type EventType, type Obj, type RunContext, type Stage, type StageName, type StageResult } from "./types.ts";
import { treeFingerprint } from "../util/anti_loop.ts"; import { changedFiles, newFailingIds, stallSame, stallSignature, SUITE_FIX_SKIP_NOTE, suiteSkipHolds } from "../util/check_result.ts"; import { NOOP_FIX_LINE, noopFixHolds, repeatedNoopFix } from "../util/anti_loop.ts"; import { deliverOverWallConflict, wallOnlyAfterFix, wallSignature } from "../util/conflict_resume.ts";
import { PROVE_MIN_S, proveApplies, proveBudgetS, proveReserveOfS, proveNotRun, proveScope, recheckProve, type ProveRecord } from "./stages/prove.ts"; import { capCeilingS } from "../util/run_cap.ts"; import { parseCapUsd } from "../e10ext/budget_cap.ts";

/** WC-01b: optional split halves a wall stage may carry (see wall.ts `stage.split`). */
interface WallSplit { author(ctx: RunContext, signal: AbortSignal): Promise<{ kind: string } & Record<string, unknown>>; install(ctx: RunContext, a: never, baseDir: string): StageResult; }
/** The receipt line of a commit whose files no finished verify read: it holds the label, which would otherwise rest on the files before it. */
const COMMIT_NOT_MEASURED = "the files changed around the commit (the repository's commit hook) and Loki did not finish checking them again";
/** Run order. An array is a parallel group. fix is driven by the verify loop, deep is detached (supervisor). */
export const FLOW: readonly (StageName | readonly StageName[])[] = [
  "intake", ["plan", "wall"], "implement", "verify", "commit", "seal", "pr",
];
/** Stages that still run after the cap or an early exit. */
const TAIL: readonly StageName[] = ["commit", "seal", "pr"];
/** Local extension of RunContext (not in types.ts): lets seal and pr see that the cap fired. */
export interface MachineRunContext extends RunContext { capHit(): boolean; verifyDeadlineMs?: number /* RW-01: when the running verify stage will be stopped (its limit or the run cap, whichever is first), so it can size its suites to finish before that */; lookUntilMs?: number /* under a time limit: when a look at the pages has to be over, so that what comes after it still has its time */; proveBudgetS?: number /* Q1 PROVE: the stage budget the machine sized from the run time left */; }
export interface MachineOptions {
  /** Resolves a stage; default imports stages/<name>.ts and takes its `stage` (or default) export. */
  load?: (name: StageName) => Promise<Stage | null>;
  /** Run order override; the worker passes FLOW without "pr" (Rule of Two: pr runs in the supervisor). */
  flow?: typeof FLOW;
  /** FC-21b: called once after plan||wall (or wall alone); returns the sized cap in seconds. */
  resize?: () => number;
  /** Run start in epoch ms; the cap counts from here. Defaults to now. */
  startedAtMs?: number;
  /** P12-07i: outputs of stages already settled before an interrupt; seeded so later stages see them and the flow skips them. */
  restored?: Partial<Record<StageName, Obj>>;
}
export interface MachineResult {
  outputs: Partial<Record<StageName, Obj>>;
  capHit: boolean;
  /** Why the run ended early: "intake failed", "stalled" (a fix round left the same failures), "fatal:<auth|quota_exhausted>", USAGE_LIMIT_STOP. */
  stopped: string | null;
  /** USAGE-LIMIT: set with stopped = USAGE_LIMIT_STOP; the stage whose session hit the limit, the provider's line and the reset it named. */
  usageLimit?: UsageLimitHit;
}
/** USAGE-LIMIT: a session ended on a plan or account usage limit. The run stops there: the cut stage records no result (stage.failed, never a
 *  stage.completed, so no fix round or attempt is counted), commit and seal never run, and the supervisor closes the run as a resumable stop. */
export const USAGE_LIMIT_STOP = "usage_limit";
export interface UsageLimitHit { stage: string; line: string; resets: string | null }
class UsageLimitCut extends Error { constructor() { super("usage limit"); } }
/** Dynamically imports an optional module. Absent file: null. A present file that fails to load throws. */
export async function optional<T = Record<string, unknown>>(path: string): Promise<T | null> {
  const abs = isAbsolute(path) ? path : join(import.meta.dir, path);
  // ponytail: file-existence check, so a module that fails to load is never mistaken for an absent one
  if (!existsSync(abs)) return null;
  return (await import(abs)) as T;
}
function defaultLoader(dir: string) {
  return async (name: StageName): Promise<Stage | null> => {
    const reg = dir === join(import.meta.dir, "stages") ? REGISTRY[`./stages/${name}.ts`] : undefined;
    const mod = (reg ? await reg() : await optional(join(dir, `${name}.ts`))) as { stage?: Stage; default?: Stage } | null;
    return mod ? (mod.stage ?? mod.default ?? null) : null;
  };
}
const harnessOnlyFail = (d: Obj | undefined): boolean => { const f = (Array.isArray(d?.checks) ? (d.checks as Obj[]) : []).filter((c) => c?.result === "fail"); return f.length > 0 && f.every((c) => c.owner === "harness"); }; // a harness-owned failure never feeds a fix round or a STALLED stop
/** FireLater#21: verify's blocking checks are all collateral checks failing the same way on base (collateral_same_error), plus any full suite (which repeats them); a
 *  re-verify after the fix round decides, so a full-suite failure the change caused still blocks there. */
export const onlyCollateralRed = (d: Obj | undefined): boolean => { const col = Array.isArray(d?.collateral_same_error) ? (d.collateral_same_error as unknown[]).map(String) : [], b = Array.isArray(d?.blocking_checks) ? (d.blocking_checks as unknown[]).map(String) : []; return col.length > 0 && b.length > 0 && b.every((n) => col.includes(n) || n.startsWith("full suite")); };
/** fl24 (FireLater#24): every failing check verify did not excuse is red on base by every id with no failure naming the change (verify's base_red_checks,
 *  repo_profile.ts baseRedById). Only then is a fix round's "these failures pre-exist on base" stop believed; any other failing check keeps SPEC_CONFLICT. */
export const onlyBaseRed = (d: Obj | undefined): boolean => {
  const red = new Set(Array.isArray(d?.base_red_checks) ? (d.base_red_checks as unknown[]).map(String) : []), pre = new Set(Array.isArray(d?.pre_red_checks) ? (d.pre_red_checks as unknown[]).map(String) : []);
  const live = (Array.isArray(d?.checks) ? (d.checks as Obj[]) : []).filter((c) => c?.result === "fail" && !pre.has(String(c.name)));
  return red.size > 0 && live.length > 0 && live.every((c) => red.has(String(c.name)));
};
/** The words a fix round uses when it stops because the failures were already there before the change (FireLater#24: "exist identically on clean HEAD"). */
export const PRE_EXISTING_CLAIM = /\bpre-?exist|\balready (?:fail|red|broken)|\bidentical(?:ly)?\b|\bon (?:the )?(?:clean |unmodified |original )?(?:base|HEAD|main|master)\b|\bbefore (?:this|the|my|any) change|\bnot caused by\b|\bunrelated to (?:this|the) (?:change|task)/i;
export const BASE_RED_CONFLICT = "a fix round stopped saying the remaining failures pre-exist on base; every failing id is red on base and no failure names a changed file or symbol, so they are excused as pre-existing (error text not compared, not proven unrelated to this change)";
/** What the run itself recorded on the verify `last` that the full pass `now` replaces, put on `now`: that the work stalled and no stronger model is allowed, and
 *  what a fix round changed nothing for (both only while a check still fails), the skipped fix round, and the excuse of a fix round's base-red stop. The excuse is
 *  judged again on `now`: it stands only when every failure the full pass itself did not excuse is red on base by its own reading (onlyBaseRed) and was excused
 *  before, or is a full suite, which a round does not run. Every line is a hold, so nothing here lifts a label. Pure. */
export function carriedToFullPass(last: Obj | undefined, now: Obj): Obj {
  const strs = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []), had = strs(last?.not_proven), have = strs(now.not_proven), checks = Array.isArray(now.checks) ? (now.checks as Obj[]) : [], red = checks.some((c) => c?.result === "fail");
  const lines = had.filter((n) => !have.includes(n) && ((red && (n.startsWith(NO_STRONGER_LEAD) || NOOP_FIX_LINE.test(n))) || (n === SUITE_FIX_SKIP_NOTE && suiteSkipHolds(now))));
  const out: Obj = lines.length ? { ...now, not_proven: [...have, ...lines] } : now;
  if (!had.some((n) => n.startsWith(BASE_RED_CONFLICT)) || !onlyBaseRed(now)) return out;
  const pre = strs(now.pre_red_checks), excused = new Set(strs(last?.pre_red_checks)), names = checks.filter((c) => c?.result === "fail" && !pre.includes(String(c.name))).map((c) => String(c.name));
  if (!names.every((n) => excused.has(n) || n.startsWith("full suite"))) return out;
  return { ...out, pre_red_checks: [...pre, ...names], failures_grouped: [], blocking_checks: [], not_proven: [...strs(out.not_proven), `${BASE_RED_CONFLICT}: ${names.join(", ")}`] };
}
/** Cost step b: every blocking group is a full-suite failure or a startup failure: a second fix round rarely fixes a suite the change did not touch or a runner that never started (failures.ts environmentShaped), so one round is the cap there. */
/** G5: the fix loop's full-suite-only stop. From round 2 on, when only full suites are red, the loop stops only if the full suite's NEW failing ids did not shrink
 *  since the round before (suiteNow >= suitePrev); a suite whose new ids are still falling gets its next round. Round 1 is never stopped here (suiteSkip owns it). */
/** G5 fix-loop progress: fewer NEW failing ids than the best so far, or more checks that ran than ever before (a round that makes a not_run check run, showing
 *  its real failing ids, unblocked it: summary-parse review D3). The count of failing ids is bounded; the count of checks that ran is not (a round can add a test
 *  file every time), so it counts as progress only when the failure changed (`same` false). */
export const checksRan = (d: Obj | undefined): number => (Array.isArray(d?.checks) ? (d!.checks as Obj[]) : []).filter((c) => c?.result !== "not_run").length;
export const fixRoundMoved = (newNow: number, ranNow: number, fewestNew: number, mostRan: number, same = false): boolean => newNow < fewestNew || (ranNow > mostRan && !same);
const CANCELLED_STOP = "cancelled by request";
export const suiteOnlyStop = (round: number, onlySuiteRed: boolean, suiteNow: number, suitePrev: number): boolean => round > 1 && onlySuiteRed && suiteNow >= suitePrev;
export const onlyFullSuiteRed = (d: Obj | undefined): boolean => Array.isArray(d?.failures_grouped) && d.failures_grouped.length > 0 && (d.failures_grouped as { signature?: unknown; sample?: unknown }[]).every((g) => String(g.signature ?? "").startsWith("full suite") || environmentShaped([{ signature: String(g.signature ?? ""), sample: String(g.sample ?? "") }]));
/** LOKI_E10_SUITE_FIX_SKIP (default on; =0/off/false opts out): no fix round at all when every blocking group is a full-suite or startup failure (onlyFullSuiteRed),
 *  no failing full-suite id names a file the change edited, no held-out check failed, and a targeted test of the change ran and passed. On the v11.137 Haiku bench arms, 21 such first rounds turned none of their runs
 *  green (18 made no edit). The skip is a NOT PROVEN line on the receipt and the verify stays red, so such a run is never VERIFIED. */
/** CASCADE-V0: the concurrent Wall's pre-implement snapshot was unavailable (too big, too slow: dev2-coreutils). The base run uses a fresh checkout of the base commit instead,
 *  with the head's dependency dirs linked where they are safe to share, so the oracle still runs. Tracked files only: what the snapshot would have held untracked is missing. */
export const FRESH_BASE_NOTE = "Wall base run used a fresh checkout of the base commit (the pre-implement snapshot was unavailable): untracked and ignored files, such as built artifacts, were not there";
export function freshBaseCheckout(repoDir: string, baseSha: string): string | null {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "e10-wallbase-fresh-"));
    safeGit(repoDir, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--force", dir, baseSha], { stdio: "ignore", repoDrivers: true });
    baseDepsLinker(dir, repoDir)(dir);
    return dir;
  } catch { if (dir) rmSync(dir, { recursive: true, force: true }); return null; }
}
export { haikuIndepFixOn } from "./stages/verify.ts"; import { fixGateOf } from "./stages/verify.ts"; // FIX-GATE: the gate predicate lives beside the independent set it reads, and verify records its reading
export const suiteFixSkipEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SUITE_FIX_SKIP"] ?? "").trim());
export const suiteOnlyRed = (d: Obj | undefined): boolean => {
  const checks = Array.isArray(d?.checks) ? (d.checks as Obj[]) : [], changed = (Array.isArray(d?.changed_files) ? d.changed_files : []).map(String).filter((f) => f && !f.startsWith(".loki/"));
  const namesChanged = checks.some((c) => c?.result === "fail" && String(c.name ?? "").startsWith("full suite") && (Array.isArray(c.ids) ? c.ids : []).some((i) => changed.some((f) => String(i).includes(f)))); // a failing id in a file the change edited is the change's own failure: the round runs
  return onlyFullSuiteRed(d) && !namesChanged && !(Number(d?.holdout_failed ?? 0) > 0) && checks.some((c) => c?.result === "pass" && typeof c.n === "number" && c.n > 0 && !/^(full suite|lint:|security scan|select-tests|holdout)/.test(String(c.name ?? "")));
};
/** No fix round for a red the change did not make: every failure a round would get is a check whose failures repeat their ids and whole texts from the base commit
 *  (repo_profile.ts same_as_base), and nothing held out or carried is open. A comparison that could not be made never counts, nor does a request that speaks of a
 *  failure or names a failing test: that red may be the work. Only the sessions change: the check still holds the label. */
export const SAME_AS_BASE_NOTE = "every failure left was there before the change, with the same tests and the same error text, and the request does not ask to repair it";
const REPAIR_ASKED = /\b(?:fix|bug|repair|fail|broke|break|red|green|pass|crash|panic|error|wrong|regress)|\btests?\b/i;
export const sameAsBaseRed = (d: Obj | undefined, task: string): boolean => {
  const names = Array.isArray(d?.blocking_checks) ? (d.blocking_checks as unknown[]).map(String) : [], groups = Array.isArray(d?.failures_grouped) ? (d.failures_grouped as Obj[]) : [], exo = (d?.exogenous_attribution ?? {}) as Record<string, { state?: string; same_as_base?: boolean }>;
  if (!names.length || groups.length !== names.length || groups.some((g) => g.carried) || Number(d?.holdout_failed ?? 0) > 0 || !names.every((n) => exo[n]?.state === "not comparable" && exo[n]?.same_as_base === true)) return false;
  const said = task.toLowerCase(), ids = (Array.isArray(d?.checks) ? (d.checks as Obj[]) : []).filter((c) => names.includes(String(c.name))).flatMap((c) => (Array.isArray(c.ids) ? c.ids.map(String) : []));
  return task.trim() !== "" && !REPAIR_ASKED.test(task) && !ids.some((i) => said.includes(i.split(/::| > /).pop()!.toLowerCase()));
};
export const hasFailures = (d: Obj | undefined): boolean => (Array.isArray(d?.failures_grouped) && d.failures_grouped.length > 0 && !harnessOnlyFail(d)) || (typeof d?.holdout_failed === "number" && d.holdout_failed > 0); // C-C4b: a held-out failure is only an opaque count
/** EXP-0010: an attempt's user-visible outcome before seal (verify red, a spec conflict, verify's and the fix rounds' NOT PROVEN lines), the rank input of features/attempts.ts. */
export const attemptSignalOf = (o: Partial<Record<string, Obj>>, conflict: boolean): AttemptSignal => ({ red: hasFailures(o.verify), conflict, notProven: signalNotProven([...(Array.isArray(o.verify?.not_proven) ? o.verify.not_proven : []), ...(Array.isArray(o.fix?.not_proven) ? o.fix.not_proven : [])]) });
/** The fix loop's input after a verify stopped at its limit: the earlier failure groups minus those whose check the stopped verify saw pass
 *  (FireLater#24: fix round 2 was fed a Wall failure the stopped verify had already seen pass, 27 of 27). A group belongs to the check whose
 *  name is its signature or prefixes it (verify.ts: `${name} ${first_error}`). */
export function stillFailing(groups: unknown, kept: unknown): unknown[] {
  const g = Array.isArray(groups) ? (groups as { signature?: unknown }[]) : [], green = (Array.isArray(kept) ? (kept as Obj[]) : []).filter((c) => c?.result === "pass" || c?.result === "flaky").map((c) => String(c.name));
  return g.filter((x) => { const s = String(x?.signature ?? ""); return !green.some((n) => s === n || s.startsWith(`${n} `)); });
}
// Only already_satisfied short-circuits to the tail. spec_conflict still runs verify (E-98b) but no fix round (FC-FIX-OVER-CONFLICT); seal reads implement.exit off outputs for the verdict.
const earlyExit = (d: Obj): boolean => d.already_satisfied === true;
/** After a cap or limit kill, how long the machine waits for the aborted stage to settle before moving on. */
const KILL_GRACE_MS = 2000;
/** RW-01: verify's limit is the run time left before the tail (commit, seal, pr), bounded above. It no longer holds back a fix round's 180 s: a verify cut
 *  short has nothing reliable to hand a fix round, and a fix round is sized from what verify leaves anyway (fixLimitS). opencode#63152 (cap 900 s, 355 s
 *  gone before verify): 155 s became 335 s. The upper bound (LOKI_E10_VERIFY_MAX_S, default 900) is for a long cap: opencode#63310 spent 21m26s in one verify
 *  of a 3600 s run. A value under the stage floor is honoured (tests, and an operator who wants a short verify). */
export const VERIFY_MAX_S = 900;
/** D1: the ceiling on the after-build standards time when the run has no time budget (LOKI_STANDARDS_DEADLINE_S, default 20 s, is the usual bound). */
const STANDARDS_UNBOUNDED_S = 300;
/** D1: the wait beyond the evaluation time before seal goes on without the checks. */
const STANDARDS_GRACE_S = 5;
const VERIFY_TAIL_S = STAGE_BUDGETS.commit.limitS + STAGE_BUDGETS.seal.limitS + STAGE_BUDGETS.pr.limitS;
export function verifyLimitFor(floorS: number, softS: number, elapsedS: number, env: NodeJS.ProcessEnv = process.env): number {
  const v = Number((env["LOKI_E10_VERIFY_MAX_S"] ?? "").trim()), max = Number.isFinite(v) && v >= 1 ? Math.floor(v) : defaultBudgetsOn(env) ? VERIFY_MAX_S : Infinity; // NO-DEFAULT-BUDGET: no verify maximum unless the user sets one (LOKI_E10_VERIFY_MAX_S, --verify-max-time); a user run cap still bounds it through softS
  return Math.min(Math.max(floorS, Math.floor(softS - elapsedS - VERIFY_TAIL_S)), max);
}
export { newFailingIds } from "../util/check_result.ts"; // G5: the one owner is check_result.ts (seal reads it too)
/** What an extra-attempts window leaves for the re-verify and the tail (commit, seal, pr). */
const ATTEMPTS_TAIL_S = STAGE_BUDGETS.verify.limitS + STAGE_BUDGETS.commit.limitS + STAGE_BUDGETS.seal.limitS + STAGE_BUDGETS.pr.limitS;
export function softCapS(capS: number): number { const plain = (capS * 14) / 15, budget = backstopS(capS) - ((STAGE_BUDGETS.commit.targetS ?? 0) + (STAGE_BUDGETS.seal.targetS ?? 0) + KILL_GRACE_MS / 1000 + 2); return Math.max(0, Math.min(plain, budget)); } // tightens 14/15 of capS so commit+seal's tail (plus a 2s margin: this clock starts after worker boot, the backstop's starts at spawn) fits before the backstop; when the tail can never fit at all (budget < 0), 0 still maximizes the gap to the backstop instead of the old plain-point fallback, which left as little as 0.17s to seal (E-67 round 5 REJECT finding 1)
/** Stages that write to the working tree; only these journal a diff_stat. The concurrent wall (split) path runs beside implement and installs into a base copy, so a before/after delta would be implement's: it journals none (unmeasured). */
const TREE_STAGES: ReadonlySet<string> = new Set(["wall", "implement", "prove", "fix"]); // prove: its repair resumes edit the tree

export async function runMachine(ctx: RunContext, opts: MachineOptions = {}): Promise<MachineResult> {
  const load = opts.load ?? defaultLoader(join(import.meta.dir, "stages"));
  const outputs: Partial<Record<StageName, Obj>> = {};
  const partials: Partial<Record<StageName, Obj>> = {}; // latest evidence a running stage published (verify), kept if the stage is stopped
  let capHit = false, fatal: string | null = null; if (opts.restored) Object.assign(outputs, opts.restored);
  const logged = opts.restored ? readEvents(join(ctx.runDir, "events.jsonl")) : []; // a run that goes on: what the stopped run wrote
  const inFlow = new Set((opts.flow ?? FLOW).flat());
  for (const stage of ["plan", "wall"] as const) { // a skipped stage keeps its NOT PROVEN lines: it is not run again, and seal reads them from its output
    const d = inFlow.has(stage) || outputs[stage] ? undefined : logged.findLast((e) => e.type === "stage.skipped" && e.stage === stage)?.data;
    if (d && Array.isArray(d["not_proven"])) outputs[stage] = d;
  }
  const dirty = logged.some((e) => e.type === "stage.started" && e.stage === "implement"); // the tree may be half built: no base reading is taken from it
  const toLog = ctx.emit;
  ctx.emit = (type, stage, data) => toLog(type, stage, eventForLog(type, stage, data, outputs as Parameters<typeof eventForLog>[3]));
  if (opts.restored?.wall && !opts.restored.commit) restoreReadOnly((opts.restored.wall.readOnlyFiles as ReadOnlyFile[] | undefined) ?? []); // a run stopped inside a fix round left its blind tests out of the tree (stages/fix.ts hideBlindTests): they are back before anything is checked
  let limited: UsageLimitHit | null = null; const limitCtl = new AbortController(); // USAGE-LIMIT: the first limit hit; aborting limitCtl cuts every running stage
  let startMs = opts.startedAtMs ?? ctx.clock.now(); // moved forward by the time a person took to answer (holdClock)
  if (ctx.startedAtMs === undefined) ctx.startedAtMs = startMs;
  const timeline: NonNullable<typeof ctx.timeline> = ctx.timeline ??= [], intentRevs = ctx.intentRevisions ??= [];
  let capAtMs = startMs + softCapS(ctx.capS) * 1000; // 14/15 of capS for the default/deep caps; see softCapS above
  const capCtl = new AbortController();
  // RELEASE A ASK ONCE: time spent waiting for a person's answer counts against no time cap and no stage limit. The cap timer and every running stage's
  // limit timer stop while holdClock runs; afterwards each goes on with what it had left, and the run start and the cap move forward by the wait. ctx.startedAtMs
  // keeps the real start (the receipt reads it); ctx.heldMs (on sctx too: stages get that copy) carries the wait, so a limit measured from the start subtracts it (xreview.ts roomS).
  const held = clockHold((heldMs) => { startMs += heldMs; capAtMs += heldMs; ctx.heldMs = sctx.heldMs = (ctx.heldMs ?? 0) + heldMs; ctx.emit("person.waited", null, { wait_s: Math.round(heldMs / 1000) }); }), stageTimer = held.timer;
  const holdClock = held.hold;
  let capTimer = stageTimer(() => capCtl.abort(), Math.max(0, capAtMs - ctx.clock.now())); // NO-DEFAULT-BUDGET: no cap (Infinity) arms nothing
  // NO-DEFAULT-BUDGET: Loki sets no stage limit, round count or turn cap of its own (only LOKI_E10_DEFAULT_BUDGETS=1 restores them); a user time limit
  // bounds the run through capS alone (the soft cap, and implement and verify sized from the time left); loops end on no progress (noProgressRounds).
  ctx.build ??= { model: String(readEvents(join(ctx.runDir, "events.jsonl")).findLast((e) => e.type === "route.escalated")?.data["to"] ?? "") || policyInForce(ctx.provider, ctx.model).build[0]! }; // the model the build is on, shared by every copy of this context; a run that goes on is where it was moved to
  const unbounded = !defaultBudgetsOn(); // a --deep run too (its 2700 s cap, 1800 s implement and stage limits are budgets)
  let implementStartMs: number | null = null;
  const withTimeNote = (brief: string, limitS: number): string => brief.endsWith(FINISH_LINE) ? `${brief.slice(0, -FINISH_LINE.length)}${timeBudgetNote(limitS)}\n\n${FINISH_LINE}` : `${brief}\n\n${timeBudgetNote(limitS)}`;
  // USAGE-WAIT: a run with no time or dollar cap the user set waits out a plan usage limit and goes on by itself; a capped run pauses at the limit, resumable, as before.
  const userCapped = (): boolean => Number.isFinite(capAtMs) || Number(parseCapUsd(process.env["LOKI_E10_MAX_COST_USD"])) > 0;
  /** A session limit the user set (LOKI_E10_WALL_LIMIT_S, sizing.ts wallLimitS) is kept when Loki drops its own default limits (NO-DEFAULT-BUDGET). */
  const userSessionLimit = (stage: string): boolean => stage === "wall" && Number(process.env["LOKI_E10_WALL_LIMIT_S"]) > 0;
  type SessionCall = Parameters<typeof ctx.sessions.run>[0]; type SessionRun = ReturnType<typeof ctx.sessions.run>;
  const withDiskNote = (brief: string): string => brief.includes(INTERRUPTED_BRIEF) ? brief : brief.endsWith(FINISH_LINE) ? `${brief.slice(0, -FINISH_LINE.length)}${INTERRUPTED_BRIEF}\n\n${FINISH_LINE}` : `${brief}\n\n${INTERRUPTED_BRIEF}`;
  /** True only when the session's own record was read and holds no token; an unreadable record is not proof. */
  const noTokens = (id: string): boolean => {
    try {
      const c = ctx.cost.read(ctx.repoDir, [id]);
      return !c.tokensMeasured && c.inputTokens + c.outputTokens + c.cacheReadTokens + (c.cacheCreationTokens ?? 0) === 0;
    } catch { return false; }
  };
  const usageWait = (imp: SessionCall, call: (x: SessionCall) => SessionRun): UsageWait<Awaited<SessionRun>> => {
    let waitedMs = 0, triedMs = 0, treeBefore: string | null = null; // NET-WAIT: the facts of the last try after a lost connection
    const goOn = async (): Promise<Awaited<SessionRun>> => {
      const own = interruptedSession(ctx, imp.iterationId);
      if ("id" in own) { const s = await call({ ...imp, brief: INTERRUPTED_BRIEF, resumeSessionId: own.id }); if (s.killed || s.exit === 0 || sessionKind(s) === "usage_limit" || awayOf(s)) return s; } // a resume that fails another way starts fresh, as runFixSession does
      return call({ ...imp, brief: withDiskNote(imp.brief) });
    };
    return {
    limitOf: (x) => usageLimitOf(x), resetAtMs: (x, now) => usageResetAtMs(x, now),
    onWait: (w) => {
      const away = w.reason === "provider_away", triesAt = new Date(ctx.clock.now() + w.leftMs).toISOString();
      if (away && !w.beat) waitedMs = w.leftMs;
      ctx.emit("session.waiting" as EventType, imp.stage, { reason: w.reason, provider_line: w.line, ...(away ? { tries_again_at: triesAt } : { resets: w.resets, resets_at: w.resetAtMs === null ? null : new Date(w.resetAtMs).toISOString() }), wait_s: Math.round(w.leftMs / 1000), heartbeat: w.beat });
      if (!w.beat) process.stderr.write(away ? `loki: the model provider cannot be reached at stage ${imp.stage} (${w.line}); waiting, trying again at ${triesAt}; the run goes on by itself\n` : `loki: provider usage limit at stage ${imp.stage} (${w.line}); waiting ${w.resetAtMs === null ? `${Math.round(w.leftMs / 1000)} s, then trying again` : `until ${new Date(w.resetAtMs).toISOString()}`}; the run goes on by itself\n`);
    },
    // After the wait the same session goes on when the provider recorded its id (a killed session's resume convention); else a fresh one starts with the note that work is already in the tree.
    rerun: async () => {
      treeBefore = treeFingerprint(ctx.repoDir, ctx.baseSha);
      const at = ctx.clock.now(), s = await goOn();
      triedMs = ctx.clock.now() - at;
      return s;
    },
    // NET-WAIT: a try whose record says no token was used never reached the provider: it paid nothing, so it is waited out however long the provider's own retries took.
    // Else a try that lasted longer than the wait before it reached the provider; with the same tree after it, another try would pay for the same again.
    sameAsBefore: () => !noTokens(imp.iterationId) && triedMs > waitedMs && treeBefore !== null && treeFingerprint(ctx.repoDir, ctx.baseSha) === treeBefore,
    beatMs: Math.min(300_000, hangSilenceS() * 500), // under half the supervisor's hang window (worker_proc.ts hang guard), never more than 5 minutes
    pastResetLimit: noProgressRounds(),
    cancelled: () => readRunControl(ctx.runDir) === "cancel",
  }; };
  const startedIds = new Set<string>(); // TEN-COST-11 r3: every session this run started, whatever its stage later returned; seal unions these into the cost read so a killed or failed stage's spend is never lost
  const sessions = { run: async (o0: Parameters<typeof ctx.sessions.run>[0]) => {
    if (limited) return { exit: null, markers: { done: false, alreadyDone: null, specConflict: null }, durationS: 0, killed: true }; // USAGE-LIMIT: no session starts after a limit
    startedIds.add(o0.iterationId);
    if (o0.aside) { const a = await ctx.sessions.run(o0); if (ctx.overCap?.()) capCtl.abort(); return a; } // no quota wait and no stop classification; the person's dollar cap still holds
    const n0 = intentRevs.length, o = withSteer(unbounded && !userSessionLimit(o0.stage) ? { ...o0, limitS: Infinity } : o0, ctx.repoDir, intentRevs, { runId: ctx.runId, onDiscard: (d) => ctx.emit("steer.discarded", o0.stage, discardedData(d)) }); // operator steer (.loki/HUMAN_INPUT.md), consumed once; a Hub direction for another run is discarded
    if (intentRevs.length > n0) ctx.emit("intent.revised", o.stage, { revisions: intentRevs }); // P12-07h will seed ctx from these on re-entry; durable in events.jsonl
    const left = implementStartMs === null ? Infinity : Math.max(1, implementBudgetS - (ctx.clock.now() - implementStartMs) / 1000), imp = o.stage === "implement" ? { ...o, limitS: Math.min(Math.max(o.limitS, implementBudgetS), left) } : o;
    const call = (x: SessionCall): SessionRun => ctx.sessions.run(x.stage === "implement" && typeof x.brief === "string" && x.limitS > 0 && Number.isFinite(x.limitS) && !issueRunBrief(ctx.provider, outputs.intake?.source) && timeNoteOn() ? { ...x, brief: withTimeNote(x.brief, x.limitS) } : x);
    const waitKind = (x: Awaited<SessionRun>): string | null => { const k = sessionKind(x); return k !== "usage_limit" && k !== "auth" && k !== "quota_exhausted" && awayOf(x) ? "provider_away" : k; }; // NET-WAIT: only the wait reads this; every other reader keeps sessionKind
    const r = await rerunOnQuota(() => call(imp), waitKind, ctx.clock, imp.signal, Number.isFinite(capAtMs) ? capAtMs : ctx.clock.now() + hangSilenceS() * 1000, () => ctx.overCap?.() === true || readRunControl(ctx.runDir) === "cancel", userCapped() ? undefined : usageWait(imp, call)); // FC-21 (c): the time note goes after the byte-stable prefix and body; FC-21b A2: a resumed session gets only the budget left, and the note sits BEFORE the closing FINISH_LINE
    const k = r.exit === 0 ? null : sessionKind(r as { exit: number; stderrTail?: string }); // P12-09: quota waits and reruns inside rerunOnQuota; it is fatal only if no cap ended the wait
    if (k === "quota_exhausted" && fatal === null && readRunControl(ctx.runDir) === "cancel") { // a person ended the wait: the run ends as their cancel, never as spent credit
      fatal = CANCELLED_STOP;
      void runControlBoundary(ctx.runDir, (t, d) => ctx.emit(t as EventType, null, d ?? {}));
    }
    if (k === "auth" || (k === "quota_exhausted" && !capReached())) fatal ??= `fatal:${k}`; if (ctx.overCap?.() || (k === "quota_exhausted" && capReached())) capCtl.abort(); // D60-5: dollar cap reached, stop the running stage too
    const lim = k === "usage_limit" ? usageLimitOf(r as { exit: number | null; killed?: boolean; stderrTail?: string }) : null;
    if (lim && !limited) { limited = { stage: o.stage, ...lim }; limitCtl.abort(); } // USAGE-LIMIT: not a failure of the stage; the run stops here
    return r;
  } };
  const sctx: MachineRunContext = { ...ctx, sessions, holdClock, implementLeftS: () => implementStartMs === null ? Infinity : implementBudgetS - (ctx.clock.now() - implementStartMs) / 1000, outputs: () => ({ ...outputs }), capHit: () => capHit, sessionIds: () => [...startedIds], partial: (n, d) => { partials[n] = d; } };
  const elapsedS = (): number => (ctx.clock.now() - startMs) / 1000;
  /** FC-21b: the one post-plan resize. Never below the current cap or the elapsed time; recomputes capAtMs and re-arms the soft-cap timer. */
  const applyResize = (proposedS: number): void => {
    if (!(proposedS > ctx.capS) || proposedS <= elapsedS() || capCtl.signal.aborted) return;
    ctx.capS = sctx.capS = proposedS; capAtMs = startMs + softCapS(proposedS) * 1000; capTimer.clear();
    capTimer = stageTimer(() => capCtl.abort(), Math.max(0, capAtMs - ctx.clock.now()));
    ctx.emit("cap.sized", null, { cap_s: proposedS });
  };
  // The timer alone can miss a cap that has just passed (it fires a tick later), so check the clock too.
  const capReached = (): boolean => capCtl.signal.aborted || ctx.clock.now() >= capAtMs || ctx.overCap?.() === true;
  /** Marks the cap; emits cap.hit once per run even when a parallel group is killed. */
  const markCap = (name: StageName): void => {
    if (capHit) return;
    capHit = true;
    const reason = ctx.costStop?.() ?? (ctx.clock.now() >= capAtMs ? "time" : null);
    ctx.emit("cap.hit", name, { elapsed_s: elapsedS(), ...(reason && { reason }) });
  };
  const proveReserveS = (): number => (proveScope(ctx.provider, outputs) ? proveReserveOfS() : 0); // Q1 PROVE: 0 on every run the stage does not own, so their budgets are unchanged
  let implementBudgetS = 0; const implementLimitS = (floorS: number): number => Math.max(floorS, Math.floor(softCapS(ctx.capS) - elapsedS() - (STAGE_BUDGETS.verify.limitS ?? 0) - proveReserveS())); // leaves verify's window (and the prove stage's budget) before the soft cap
  // A fix round scales with the task the plan sized: the cap grows with the packages and files in scope (run_cap.ts), so a round on a 1490 s
  // FireLater-sized cap gets 298 s instead of being killed at 180 s; a default 900 s cap keeps 180 s, and a round never gets more than twice that.
  const fixLimitS = (baseS: number): number => unbounded ? Infinity : Math.max(baseS, Math.min(2 * baseS, Math.round((baseS * ctx.capS) / DEFAULT_CAP_S)));
  const verifyLimitS = (floorS: number): number => verifyLimitFor(floorS, softCapS(ctx.capS), elapsedS()); // verify gets the run budget left too, so the checks that prove the task are not cut at a fixed 120s; the soft cap still stops it
  /** Runs one stage; returns its result, or null when it was skipped. */
  /** FIX IN RUN: the reading closeOpenItems kept. The seal stage then publishes exactly it (one evaluation per run, as a run with nothing open had
   *  before), instead of evaluating again. Used once; null means the seal stage evaluates as always. */
  let sealKept: import("./stages/seal.ts").SealEvaluation | null = null;
  const toldHosts = new Set<string>();
  const hostsNow = async (): Promise<void> => {
    for (const h of await readAllowedHosts(ctx.repoDir)) {
      if (toldHosts.has(h.host)) continue;
      toldHosts.add(h.host);
      ctx.emit("network.allowed", null, { host: h.host, by: h.by, until: h.until, grant: h.grant });
    }
  };
  /** Where no fix round follows a verify, what it found on a changed page is on the record only: it counts as no failure. */
  const pagesAside = async (): Promise<void> => { if (outputs.verify?.page_check) outputs.verify = (await import("../integrations/before_after.ts")).pagesLeftOpen(outputs.verify); };
  /** Bytecode caches the run made are removed before a stage or a reading; `own`: after one of Loki's measurements, for what it wrote itself. */
  const sweep = (own = false): void => { sweepRunBytecode(ctx.repoDir, ctx.runDir, ctx.baseSha, own); };
  if (!opts.restored?.intake) noteIntakeBytecode(ctx.repoDir, ctx.runDir);
  const runStage = async (name: StageName, underCap: boolean): Promise<StageResult | null> => {
    if (limited) throw new UsageLimitCut(); // USAGE-LIMIT: nothing runs after a limit, the tail (commit, seal) included
    const st0 = await load(name), kept = name === "seal" ? sealKept : null; if (name === "seal") sealKept = null;
    const st = st0 && kept ? { ...st0, run: async (): Promise<StageResult> => kept.publish() } : st0;
    if (!st) {
      ctx.emit("stage.skipped", name, { reason: "module not present" });
      return null;
    }
    if (underCap && capReached()) { markCap(name); return null; }
    if (name === "fix") await hostsNow(); // fix rounds run inside one step of the flow, for hours at times: a host taken back is gone at the next round
    const limitS0 = name === "implement" ? (ctx.deep ? DEEP_IMPLEMENT_LIMIT_S : st.limitS >= STAGE_BUDGETS.implement.limitS ? implementLimitS(st.limitS) : st.limitS) : (name === "verify" && st.limitS >= STAGE_BUDGETS.verify.limitS ? verifyLimitS(st.limitS) : name === "fix" ? fixLimitS(st.limitS) : name === "prove" ? (sctx.proveBudgetS ?? st.limitS) : st.limitS) + (st.extraLimitS?.(sctx) ?? 0), limitS = unbounded && !(name === "verify" || (name === "implement" && Number.isFinite(ctx.capS))) ? Infinity : limitS0; /* a user time limit still sizes implement and verify from the time left */ if (name === "implement") { implementBudgetS = limitS; implementStartMs = ctx.clock.now(); } // FC-19: implement gets the run budget left, not a fixed 480s
    ctx.emit("stage.started", name, { target_s: st.targetS, limit_s: limitS, ...(name === "wall" ? { start_ms: ctx.clock.now() } : {}) });
    const t0 = ctx.clock.now();
    if (name === "verify") sctx.verifyDeadlineMs = Date.now() + Math.max(0, Math.min(limitS * 1000, underCap ? capAtMs - ctx.clock.now() : Infinity));
    sctx.lookUntilMs = Number.isFinite(capAtMs) ? Date.now() + capAtMs - ctx.clock.now() - 1000 * (name === "verify" ? VERIFY_TAIL_S : STAGE_BUDGETS.seal.limitS) : undefined;
    const dur = (): number => (ctx.clock.now() - t0) / 1000;
    const snapBefore = TREE_STAGES.has(name) || (name === "verify" && regenDropOn()) ? treeSnapshot(ctx.repoDir) : null; // RD: verify too, so a file only a check rewrote is known
    const ctl = new AbortController();
    let why: "limit" | "cap" | "usage" | null = null;
    const kill = (w: "limit" | "cap" | "usage"): void => { if (!why) { why = w; ctl.abort(); } };
    const limitTimer = stageTimer(() => kill("limit"), limitS * 1000);
    const onCap = (): void => kill("cap"), onUsage = (): void => kill("usage");
    limitCtl.signal.addEventListener("abort", onUsage);
    if (underCap) {
      if (capCtl.signal.aborted) onCap();
      else capCtl.signal.addEventListener("abort", onCap);
    }
    const aborted = new Promise<null>((res) => ctl.signal.addEventListener("abort", () => res(null)));
    let r: StageResult | null;
    let p: Promise<StageResult> | undefined;
    delete partials[name];
    if (name !== "intake") sweep();
    try {
      p = st.run(sctx, ctl.signal);
      p.catch(() => {}); // a stage that rejects after being aborted is ignored
      r = ctl.signal.aborted ? null : await Promise.race([p, aborted]);
    } catch (err) {
      r = { status: "failed", data: {}, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      limitTimer.clear();
      capCtl.signal.removeEventListener("abort", onCap); limitCtl.signal.removeEventListener("abort", onUsage);
    }
    if (name === "verify" || name === "seal") sweep(true); // not after a stage with a session that writes: what it left counts as there before the next measurement
    if (limited) why = "usage" as "limit" | "cap" | "usage"; // a stage that settled after its session hit the limit is cut too: its result is never kept
    if (why) {
      // Bounded grace so a killed stage is not still running when commit starts.
      if (why === "cap") markCap(name);
      let settled = null as StageResult | null;
      if (p) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          p.then((x) => { settled = x; }, () => {}),
          new Promise<void>((res) => { graceTimer = setTimeout(res, boxDriverName(process.env) === "container" ? BOX_KILL_GRACE_MS : KILL_GRACE_MS); }), // a session in a box brings its last work back first
        ]);
        clearTimeout(graceTimer);
      }
      if (why === "usage") { const hit = limited as UsageLimitHit | null; ctx.emit("stage.failed", name, { duration_s: dur(), reason: `usage limit: ${hit?.line ?? "reached"}`, usage_limit: true }); timeline.push({ stage: name, startMs: t0, endMs: ctx.clock.now() }); throw new UsageLimitCut(); } // no outputs[name], no fix round, no killed-implement record: resume reruns this stage
      r = { status: "failed", data: {}, reason: why, killed: true };
      const kept = name === "verify" ? (settled?.status === "completed" ? settled.data : partials.verify) : undefined;
      if (kept) { const prev = outputs.verify; outputs.verify = { ...kept, failures_grouped: stillFailing(prev?.failures_grouped, kept.checks), holdout_failed: prev?.holdout_failed ?? 0, not_proven: [...(Array.isArray(kept.not_proven) ? kept.not_proven : []), VERIFY_STOPPED_NOTE[why]], stopped_at: why, duration_s: dur() }; } // the checks that ran stay in the receipt; the note keeps the verdict below VERIFIED; the fix loop reads the earlier groups minus those the stopped verify saw pass
      if (name === "implement" && why === "limit") { const ro = (outputs.wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? [], reverted = restoreReadOnly(ro).map((f) => relative(ctx.repoDir, f)); outputs.implement = { exit: "killed", limit_s: limitS, elapsed_s: dur(), ...(reverted.length ? { tests_reverted: reverted } : {}) }; } // FC-21 (a): the work that exists is verified, and seal reads exit=killed so the verdict can never be VERIFIED
      if (name === "fix") outputs.fix = settled?.status === "completed" ? { ...settled.data, killed: true } : { ...outputs.fix, round: Number(outputs.fix?.round ?? 0) + 1, killed: true }; // a killed round still counts, so the next round gets its own iteration id instead of resuming the killed session
    }
    const res = r as StageResult;
    if (res.status === "completed") {
      const durationS = dur();
      res.data.duration_s = durationS; outputs[name] = res.data; if (name === "plan") joinUnderstood(outputs.intake, res.data); // RELEASE A: the understand call's decisions and assumptions join intake's (in place: the record is shared) // RECEIPT-TRUTH: seal sums time.stages from outputs, so every stage records its own duration_s here; same object (not a copy) because intake mutates its own data after the stage ends (D61-04)
      const diff_stat = snapBefore ? treeDiffStat(ctx.repoDir, snapBefore, treeSnapshot(ctx.repoDir)) : null; // absent = unmeasured or no change, never a fabricated zero
      if (regenDropOn()) noteRegenerated(ctx.runDir, name, ((diff_stat?.paths as { path: string }[] | undefined) ?? []).map((p) => p.path)); // RD: a check's writes join the set, a model stage's writes leave it
      ctx.emit("stage.completed", name, { ...res.data, duration_s: durationS, ...(diff_stat ? { diff_stat } : {}) });
    } else if (res.status === "skipped") {
      if (Array.isArray(res.data.not_proven)) outputs[name] = res.data; // TEN-COST-09: a skip that disclosed what it left unproven reaches seal
      if (name === "plan") joinUnderstood(outputs.intake, res.data); // RELEASE A: the understand lines of a skipped plan stage still join intake's assumptions
      ctx.emit("stage.skipped", name, { ...res.data, reason: res.reason ?? "skipped by stage" });
    } else {
      ctx.emit("stage.failed", name, { ...res.data, duration_s: dur(), reason: res.reason ?? "failed" });
    }
    timeline.push({ stage: name, startMs: t0, endMs: ctx.clock.now() });
    return res;
  };
  /** EXP-0010: the first implement attempt ended with the repo's checks red (fix rounds included). Run k more attempts in parallel (on the session model, or one LOKI_E10_ATTEMPT_MODELS entry each) and keep the best by features/attempts.ts.
   *  `changed`: another attempt's tree is now in the primary (the caller re-verifies it); `ran`: extra sessions started. Never throws: any failure keeps the incumbent tree and says why in implement.attempts. */
  const scaffoldNow = (): void => { if (!hooks.scaffold || outputs.implement?.exit !== "done") return; try { const sc = hooks.scaffold(ctx.repoDir, ctx.baseSha, String(outputs.intake?.task ?? ""), String(outputs.implement.summary_tail ?? ""), runReading(outputs.intake)); if (sc && typeof sc.skipped === "string") { if (!outputs.implement.scaffold) outputs.implement = { ...outputs.implement, scaffold_skipped: sc.skipped }; } else if (sc) { outputs.implement = { ...outputs.implement, scaffold: sc }; ctx.emit("scaffold.applied", "implement", sc); } } catch { /* best-effort: a scaffold failure never stops the run */ } }; // idempotent: a tree that already carries the fragment writes nothing
  const extraAttempts = async (): Promise<{ changed: boolean; ran: boolean }> => {
    const impl = outputs.implement, model = typeof impl?.model === "string" ? impl.model : ctx.model, k = attemptsK(model), none = { changed: false, ran: false };
    if (k === 0 || !impl || (impl.exit !== "done" && impl.exit !== "spec_conflict")) return none;
    const note = (why: string): typeof none => { outputs.implement = { ...impl, attempts: { skipped: why } }; return none; };
    if (readRunControl(ctx.runDir) === "cancel") return note("a stop was asked for"); // no paid session starts after a stop
    const brief0 = savedImplementBrief(ctx);
    if (!brief0) return note("the implement brief was not saved");
    const wallNote = cascadeV0On() ? cascadeWallNote(outputs.verify) : null, introTail = !wallNote && cascadeIntroducedOn() ? cascadeIntroducedTail(ctx.runDir) : null; // CASCADE-V0: the retry is told that independent tests failed, never what they are; VERIFY-PLAN V11: else verify's own introduced failures
    const brief = wallNote ? `${brief0}\n\n${wallNote}` : introTail ? `${brief0}\n\n${CASCADE_INTRODUCED_LEAD}\n${introTail}` : brief0;
    const room = Math.floor(softCapS(ctx.capS) - elapsedS() - ATTEMPTS_TAIL_S), limitS = unbounded ? Infinity : Math.min(STAGE_BUDGETS.implement.limitS, room);
    if (limitS < MIN_ATTEMPT_WINDOW_S) return note(`not enough run time left (${Math.max(room, 0)}s)`);
    if (capReached()) return note("cost or time cap reached");
    implementBudgetS = limitS; implementStartMs = ctx.clock.now(); // the session wrapper clamps an implement session to the window left since implementStartMs
    const t0 = ctx.clock.now(), wallFiles = ((outputs.wall?.files as { path: string }[] | undefined) ?? []).map((f) => resolve(ctx.repoDir, f.path));
    const reopen = closeToSessions(wallFiles); // the independent tests are in the first attempt's tree while the other attempts work
    try {
      // Each extra attempt gets Loki's normal verify on its tree; the first attempt's own verify (fix rounds included) is its score. The winner's verify and fix outputs are what seal reads.
      const saved = new Map<number, { verify?: Obj; fix?: Obj }>([[0, { verify: outputs.verify, fix: outputs.fix }]]), first = attemptSignalOf(outputs, impl.exit === "spec_conflict");
      const score = async (i: number): Promise<AttemptSignal> => {
        if (i === 0) return first;
        delete outputs.fix; // a fresh attempt gets the complete verify, never a fix round's round-scope one
        const v = await runStage("verify", true); await pagesAside();
        saved.set(i, { verify: outputs.verify });
        return v?.status === "completed" ? attemptSignalOf(outputs, false) : { red: true, conflict: false, notProven: ["verify did not complete"] };
      };
      const r = await runExtraAttempts(sctx, capCtl.signal, attemptDeps(sctx, k, brief, limitS, model), score);
      const w = saved.get(r.winner) ?? saved.get(0)!;
      outputs.verify = w.verify; if (w.fix) outputs.fix = w.fix; else delete outputs.fix;
      const { spec_conflict_reason: _c, ...rest } = impl; // an extra attempt that won was never in the first attempt's conflict
      outputs.implement = { ...(r.tookExtra ? { ...rest, exit: "done" } : impl), attempts: { ...r.summary, ...(wallNote ? { cascade: { trigger: "wall", from: String(impl.model ?? ctx.model), to: attemptModel(1, model) ?? "session model" } } : {}) }, iteration_ids: [...(Array.isArray(impl.iteration_ids) ? impl.iteration_ids as string[] : []), ...r.ids] };
      ctx.emit("attempts.selected", "implement", (outputs.implement as Obj).attempts as Obj); // CASCADE-V0: the cascade marker rides on the same event
      return { changed: r.tookExtra, ran: r.launched > 0 };
    } catch (err) {
      if (err instanceof AttemptsRestoreError) { outputs.implement = { ...impl, exit: "killed", attempts: { error: err.message } }; process.stderr.write(`loki: ${err.message}; the run cannot be sealed as delivered work\n`); return { changed: false, ran: true }; } // exit=killed: seal never reads this as VERIFIED (FC-21 (a))
      return note(`attempts could not run: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`); }
    finally { reopen(); timeline.push({ stage: "implement", startMs: t0, endMs: ctx.clock.now() }); }
  };
  /** OUTSIDE CHECK (stages/implement.ts outsideLate): the implement stage starts the session itself, except while a Wall is still being written; and an extra attempt can win
   *  over a first one that left no script. The tree that goes to verify then gets its one session here. */
  const outsideNow = async (): Promise<void> => {
    const impl = outputs.implement, pa = impl?.proof_author as { status?: unknown; reused_from?: unknown; outside?: unknown; failed_here?: unknown } | undefined; if (impl?.exit !== "done" || (pa && (pa.reused_from === undefined || pa.outside === true || pa.failed_here === true /* a new script would hide what the kept one found */) /* else nobody recorded who wrote the script an earlier run left */ && (pa.status === "script" || !(impl.attempts as Obj | undefined)?.winner)) || capReached() || fatal || limited) return;
    const { outsideDue, outsideLate } = await import("./stages/implement.ts"); if (!outsideDue(sctx)) return;
    const t0 = ctx.clock.now(), done = await outsideLate(sctx, capCtl.signal, impl); timeline.push({ stage: "implement", startMs: t0, endMs: ctx.clock.now() });
    if (!limited) { outputs.implement = done; ctx.emit("proof.author", "implement", done.proof_author as Obj); } // the stage's own record is already written, so this one says it; a session a usage limit cut is started again when the run goes on
  };
  /** Q1 PROVE: once, after implement and before the first verify, on the runs stages/prove.ts proveApplies names (issue runs, implement done).
   *  It gets the run time left before verify's window and the tail; with too little, or when it does not complete, its record says why and seal caps the label. */
  const proveNow = async (): Promise<void> => {
    const room = Math.floor(softCapS(ctx.capS) - elapsedS() - (STAGE_BUDGETS.verify.limitS ?? 0) - (STAGE_BUDGETS.commit.limitS + STAGE_BUDGETS.seal.limitS + STAGE_BUDGETS.pr.limitS)); // verify's floor and the tail; a fix round gets what verify leaves
    if (room < PROVE_MIN_S) { outputs.prove = proveNotRun("not_run", `not enough run time left before verify (${Math.max(room, 0)}s; the stage needs ${PROVE_MIN_S}s)`) as unknown as Obj; ctx.emit("stage.skipped", "prove", { ...outputs.prove, reason: "not enough run time left" }); return; }
    sctx.proveBudgetS = Math.min(proveBudgetS(), room);
    const r = await runStage("prove", true);
    if (r?.status !== "completed") outputs.prove = proveNotRun("killed", r ? String(r.reason ?? "failed") : "the stage did not start (run cap)") as unknown as Obj; // a killed or failed stage leaves no data: the record keeps seal from reading it as proved
  };
  /** True when the flow must jump to the tail (commit, seal, pr). */
  const mustJump = (name: StageName, r: StageResult | null): boolean => {
    if (capHit) return true;
    if (!r) return false;
    if (r.status === "failed") return r.reason !== "limit" && name !== "plan" && name !== "wall" && name !== "verify" && name !== "fix";
    return r.status === "completed" && (earlyExit(r.data) || outputs.intake?.already_satisfied === true); // D61-04: a deferred already-done hit lands on intake's data mid-implement
  };
  // WC-01b: by default (LOKI_E10_WALL_CONCURRENT=0 restores sequential) the Wall is authored alongside plan and implement, then installed once before verify.
  interface WallJob { fresh?: boolean; /* CASCADE-V0: the snapshot failed, the base run uses a fresh base checkout */ snap: Promise<string | null>; split: WallSplit; promise: Promise<{ kind: string } & Record<string, unknown>>; ctl: AbortController; aborted: Promise<null>; t0: number; timer: { clear: () => void }; why: () => "limit" | "cap" | null; onCap: () => void; }
  let wallJob: WallJob | null = null;
  const closeWallJob = (j: WallJob): void => { j.timer.clear(); capCtl.signal.removeEventListener("abort", j.onCap); };
  const dropSnap = (j: WallJob): void => { j.snap.then((d) => { if (d) rmSync(d, { recursive: true, force: true }); }, () => {}); };
  const abortWall = (): void => { const j = wallJob; wallJob = null; if (!j) return; closeWallJob(j); dropSnap(j); j.ctl.abort(); j.promise.catch(() => {}); }; // an abort before install installs nothing (E-54)
  const startWallAuthor = async (): Promise<boolean> => {
    if (!hooks.wall) return false;
    const st = await load("wall") as (Stage & { split?: WallSplit }) | null;
    if (!st?.split) return false;
    const ctl = new AbortController(); let why: "limit" | "cap" | null = null;
    const kill = (w: "limit" | "cap"): void => { if (!why) { why = w; ctl.abort(); } };
    const timer = stageTimer(() => kill("limit"), (unbounded ? Infinity : st.limitS) * 1000), onCap = (): void => kill("cap");
    if (capCtl.signal.aborted) onCap(); else capCtl.signal.addEventListener("abort", onCap);
    const aborted = new Promise<null>((res) => ctl.signal.addEventListener("abort", () => res(null)));
    ctx.emit("stage.started", "wall", { target_s: st.targetS, limit_s: st.limitS, start_ms: ctx.clock.now() });
    const promise = st.split.author(sctx, ctl.signal); promise.catch(() => {});
    wallJob = { snap: dirty ? Promise.resolve(null) : hooks.wall!.snapshotTree(ctx.repoDir, ctl.signal), fresh: dirty, split: st.split, promise, ctl, aborted, t0: ctx.clock.now(), timer, why: () => why, onCap }; timeline.push({ stage: "wall", startMs: wallJob.t0, endMs: wallJob.t0 });
    return true;
  };
  /** Awaits the author, then installs once against a pre-implement tree snapshot. Returns the wall result (also recorded in outputs/events). */
  const installWallJob = async (): Promise<void> => {
    const j = wallJob; if (!j) return; wallJob = null;
    const dur = (): number => (ctx.clock.now() - j.t0) / 1000;
    let r: StageResult;
    try {
      const a = await Promise.race([j.promise, j.aborted]); closeWallJob(j);
      if (!a) { dropSnap(j); r = { status: "failed", data: {}, reason: j.why() ?? "aborted", killed: true }; }
      else if (a.kind === "done") { dropSnap(j); r = a.result as StageResult; }
      else {
        const snap = await j.snap, fresh = !snap && j.fresh ? freshBaseCheckout(ctx.repoDir, ctx.baseSha) : null, base = snap ?? fresh; // unproven base run is never trusted: no snapshot and no fresh checkout, no install (nothing is dropped silently)
        if (!base) r = { status: "failed", data: {}, reason: "wall base snapshot unavailable: nothing installed" };
        else try {
          const w = a as unknown as { contents: Map<string, string>; targetDir: string };
          mkdirSync(join(base, relative(ctx.repoDir, w.targetDir)), { recursive: true });
          for (const [n, c] of w.contents) writeFileSync(join(base, relative(ctx.repoDir, w.targetDir), n), c, "utf8");
          r = j.split.install(sctx, a as never, base);
          if (fresh) r = { ...r, data: { ...r.data, base_checkout: "fresh", not_proven: [...(Array.isArray(r.data.not_proven) ? r.data.not_proven as string[] : []), FRESH_BASE_NOTE] } };
          const changed = hooks.wall!.changedSinceBase(ctx.repoDir, ctx.baseSha);
          if (r.status === "completed") {
            const touched = (changed ?? []).filter((f) => !f.startsWith(".loki/") && !f.startsWith(`${relative(ctx.repoDir, w.targetDir)}/loki_wall_`));
            // Fail closed: a base run that passes while implement changed files is not trusted as "already satisfied" (the base copy could still resolve into live code); verify decides.
            const unsure = changed === null || touched.length > 0, d = r.data, b0 = d.base_run as { pass?: number; fail?: number; not_run?: number };
            const green = typeof b0.pass === "number" && b0.pass > 0 && b0.fail === 0 && (b0.not_run ?? 0) === 0;
            const d1 = unsure && green && d.reproduction_green_on_base !== true ? distrustGreenBase(d) : d; // shared fail-closed mechanism (wall.ts distrustGreenBase)
            r = { ...r, data: { ...d1, base_run: { ...(d1.base_run as Obj), ...(changed === null || changed.some((f) => hooks.wall!.manifests.test(f)) ? { deps: "head" } : {}) } } };
          }
        } finally { rmSync(base, { recursive: true, force: true }); if (fresh) { try { safeGit(ctx.repoDir, ["worktree", "prune"]); } catch { /* best effort */ } } }
      }
    } catch (err) { r = { status: "failed", data: {}, reason: err instanceof Error ? err.message : String(err) }; }
    if (r.status === "completed") { outputs.wall = r.data; ctx.emit("stage.completed", "wall", { ...r.data, duration_s: dur() }); }
    else if (r.status === "skipped") { if (Array.isArray(r.data.not_proven)) outputs.wall = r.data; ctx.emit("stage.skipped", "wall", { ...r.data, reason: r.reason ?? "skipped by stage" }); } // TEN-COST-09: a skip that disclosed what it left unproven reaches seal, as runStage does
    else ctx.emit("stage.failed", "wall", { ...r.data, duration_s: dur(), reason: r.reason ?? "failed" });
  };
  /** verify, then the prover's scripts, on the files as they are now. False: verify did not run to its end, so no label may rest on this tree. */
  const remeasure = async (): Promise<boolean> => {
    if (fatal || capHit || (await runStage("verify", true))?.status !== "completed") return false;
    await pagesAside(); await proveAgain(); sweep(true); return true;
  };
  /** THE FULL PASS: the label reads only a complete verify, and the prover's whole run, on the tree of the final commit. Rounds (a fix round, a commit hook round, a closure round)
   *  measure only what they changed (stages/verify.ts verify_scope "round"), so on every road that reaches the seal stage (first seal, after a closure round, resume) this runs the
   *  complete verify and the prover's run once when the last verify is not complete on the files of the commit as they stand. outputs.fix is taken away for that call, all but the number
   *  of fix rounds that ran, so the verify is complete and still knows a round had its turn; what the run recorded on the verify it replaces is carried over (carriedToFullPass). A kept reading (sealKept) is read again on the new measurement; one that cannot be is dropped, so the seal stage reads what was measured.
   *  The test is on the record (verify_scope and tree), never on who calls: no flag, env or road skips it. When the run is stopped or at its cap the pass does not run and
   *  seal reads the gap (closure.ts fullPassGap). */
  const fullPass = async (): Promise<void> => {
    if (outputs.implement?.exit !== "done" || outputs.implement?.already_satisfied === true || outputs.commit === undefined || outputs.commit.failed === true) return;
    sweep(); // a cache removed here was there after the last verify: its mark is then behind, and it runs again
    const v = outputs.verify, { editedBetween } = await import("./stages/xreview.ts"), delivered = ((): string[] | null => { try { return safeGit(ctx.repoDir, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", ctx.baseSha, "HEAD", "--", ".", ":(exclude).loki"]).split("\0").filter(Boolean); } catch { return null; } })();
    if (v?.verify_scope === "complete" && v.full_suite_deferred !== true && v.stopped_at === undefined && typeof v.tree === "string" && Number(v.bytecode_mark ?? 0) === bytecodeRemovals(ctx.runDir) && delivered !== null && editedBetween(ctx.repoDir, v.tree, "HEAD", delivered, null)?.length === 0) return; // the files of the change, byte for byte: a file the commit left out is no part of what is delivered
    if (fatal || capHit || capReached()) { sealKept = null; return; }
    const kept: Obj | undefined = outputs.fix, last = outputs.verify; outputs.fix = { full_pass_after: typeof kept?.round === "number" ? kept.round : 0 }; // the count only, never `round`: roundScope then reads no round and the verify stays complete; and no candidate follows this one, so it puts no full suite off
    const ok = await remeasure(); if (kept) outputs.fix = kept; else delete outputs.fix;
    if (outputs.verify && outputs.verify !== last) outputs.verify = carriedToFullPass(last, outputs.verify);
    const k = sealKept; sealKept = null;
    if (ok && k) { const again = await reading(k.review); if (!("failed" in again)) sealKept = again; }
  };
  const reading = async (since: import("./stages/seal.ts").SealReview | null | undefined): Promise<Awaited<ReturnType<typeof import("./stages/seal.ts").evaluateSeal>>> => {
    const ended = startStep("the reading of the change, before it is sealed");
    try { sweep(); const r = await (await import("./stages/seal.ts")).evaluateSeal(sctx, capCtl.signal, since); sweep(true); return r; } finally { ended(); }
  };
  const proveAgain = async (): Promise<void> => { if (outputs.prove) outputs.prove = await recheckProve(sctx, outputs.prove as unknown as ProveRecord, fatal || capHit ? 0 : unbounded ? proveBudgetS() : Math.floor(softCapS(ctx.capS) - elapsedS() - (STAGE_BUDGETS.commit.limitS + STAGE_BUDGETS.seal.limitS + STAGE_BUDGETS.pr.limitS)), capCtl.signal) as unknown as Obj; };
  /** THE COMMIT, of the run's change and of a closure round's, from the first result of the commit stage. A hook that refuses is answered like any other check:
   *  its words go to the session, the fix is verified and the commit is tried again, until noProgressRounds() rounds in a row brought no refusal the hook had
   *  not given before (seal.ts refusalKey) or the session changed nothing. Files the hook itself rewrote are verified before anything reads the commit.
   *  `measured`: how the last verify made here ended; null when none was needed. */
  const commitChange = async (c: StageResult | null): Promise<{ c: StageResult | null; measured: boolean | null }> => {
    const seen = new Set<string>(); let measured: boolean | null = null, still = 0;
    for (let round = 1; c?.status === "failed" && typeof c.data.hook_refused === "string" && outputs.implement?.exit === "done" && !fatal && !capReached(); round++) {
      const said = c.data.hook_refused, key = String(c.data.hook_key), tree = treeSnapshot(ctx.repoDir);
      still = seen.has(key) ? still + 1 : 0; if (still >= noProgressRounds()) break; seen.add(key);
      ctx.emit("loop.repeat", "fix", { reason: "the repository's commit hook refused the change", round, hook: said });
      outputs.fix = { ...outputs.fix, closure_pending: { round, items: [{ kind: "commit hook refused", why: `${said}\nInstruction: change the code so the repository's own commit hook accepts it. Do not edit, skip or turn off the hook.` }] } }; await runStage("fix", true);
      if (treeSnapshot(ctx.repoDir) === tree) break;
      measured = await remeasure(); c = await runStage("commit", false);
    }
    if (c?.status === "completed" && outputs.commit?.hook_rewrote === true) measured = await remeasure();
    return { c, measured };
  };
  /** RW-03 closure rounds, and FIX IN RUN (on with the judges; LOKI_JUDGE=off turns it off): after commit and before seal, a run whose reading is FAILED or
   *  NOT PROVEN keeps working. A model (fix_in_run.ts, the "open-items" judge) reads each open item and its evidence and puts it in one outcome: fix now (with
   *  an instruction), not this change's fault, or cannot be done in this run. A round is one session on the fix-now items, a verify on the round's own scope
   *  (it runs only what failed, could not run or is affected; VERIFIED rests on the one complete verify of fullPass, never on a round), the proof re-check, a commit and a new reading. A round that changed nothing, or
   *  whose reading did not move (closureMoved, or from FAILED: NOT PROVEN, or fewer items), is undone by a reset
   *  to the head before it, so the published head is the sealed one and the label can only improve. With the judge unavailable: --verified keeps its rule
   *  table (closure.ts orderOf), the default seals its first reading as before. The kept reading is what the seal stage publishes (sealKept).
   *  A round that was undone does not end the work: nextStep decides whether a different idea or a stronger model gets the same items. */
  let closureFrom: { t0: number; spent0: ReturnType<typeof ctx.cost.read> } | null = null; // where the run's first closure round started: the user's caps count every round of the run
  let closureNotes: (() => void) | null = null; // the receipt's lines about the rounds, written once the full pass after them was read
  /** `start`: the reading to go on from (the one the full pass gave after kept rounds); absent, the work is read first. */
  const closeOpenItems = async (start: import("./stages/seal.ts").SealEvaluation | null = null): Promise<boolean> => { // true when a round was kept (the published reading is better than the first)
    const { refusedText, shownByRound } = await import("./stages/seal.ts"), fir = await import("./fix_in_run.ts"), { judge } = await import("../features/opus_consult.ts"), { ADJUDICATE_MIN_CONFIDENCE, mergeDefects, sameFinding, saveLedger } = await import("./stages/xreview.ts");
    const bounds = verifiedBounds(), { t0, spent0 } = (closureFrom ??= { t0: ctx.clock.now(), spent0: ctx.cost.read(ctx.repoDir, [...startedIds]) }), roundsBefore = closureRounds().filter((r) => r.session).length, useJudge = !judgeOff(), verified = verifiedOn();
    const tokensOf = (c: { inputTokens: number; outputTokens: number }): number => c.inputTokens + c.outputTokens;
    outputs.fix ??= {}; // the holder every reading's snapshot shares: lines added to it below reach whichever reading is published
    const holder: Obj = outputs.fix;
    const note = (line: string): void => { const f = outputs.fix ?? holder; f.not_proven = [...((f.not_proven as string[] | undefined) ?? []), line]; };
    const judged = new Map<string, import("./fix_in_run.ts").ItemJudgment>(), asked = new Set<string>(); let roundsRun = 0, roundsKept = 0, firstVerdict = "";
    const tried = new Set<NextStep>(), earlier: string[] = []; let again: NextDecision | null = null; // the step decided after a round that was undone
    let ev = start ?? await reading(await (await import("./review_since.ts")).reviewSince(sctx));
    for (let round = 1; ; round++) {
      if ("failed" in ev) { sealKept = null; return false; } // the seal stage evaluates and fails as it always did
      sealKept = ev; if (!firstVerdict) firstVerdict = ev.verdict;
      if (ev.verdict !== "NOT_PROVEN" && ev.verdict !== "FAILED") break;
      if (!useJudge && !(verified && ev.verdict === "NOT_PROVEN")) break;
      if (capReached() || fatal || limited) break;
      const open = fir.openItemsOf(ev.reasons), kinds = open.map((i) => i.kind);
      let work: { kind: string; why: string; detail: string }[] = [], legacy: ReturnType<typeof ordersOf> | null = null;
      const js = useJudge && open.length ? (open.every((i) => i.measured) ? fir.judgmentsOf({ items: [] }, open) : await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "seal", emit: (t, st, d) => ctx.emit(t as EventType, st as StageName | null, d) }, fir.openItemsAsk(String(outputs.intake?.task ?? ""), open, fir.checkEvidence(outputs as Parameters<typeof fir.checkEvidence>[0], cachedRerun(ctx.repoDir, ctx.runDir)), ev.notProven, blindChecks(outputs as Parameters<typeof blindChecks>[0]), growthFact(ctx.runDir), fir.measuredNow(ctx.runDir, ctx.repoDir)))) : null;
      const proofRun = (): { ranAndFailed: { item: string }[]; gauges?: { n: number; verdict: string }[] } | null => { const r = cachedRerun(ctx.repoDir, ctx.runDir); return r && { ranAndFailed: (r.checks ?? []).filter((c) => !c.ok && !checkCouldNotRun(c)), gauges: r.gauges }; };
      const lineRan = (line: string): boolean => lineCheckFailed(line, labelAsks(ctx.provider, outputs.intake, outputs.plan, ctx.repoDir).asks, proofRun()), canClose = (i: { kind: string; detail: string }): boolean => builderCanClose(i, lineRan, () => (proofRun()?.ranAndFailed.length ?? 0) > 0);
      if (js) {
        for (const j of js) judged.set(`${j.kind}\n${j.detail}`, j.outcome === "fix" && !canClose(j) ? { ...j, outcome: "cannot" as const, reason: "a change to the code cannot close it; it needs a check or a person" } : j);
        const blind = blindChecks(outputs as Parameters<typeof blindChecks>[0]);
        const fixNow = js.filter((j) => j.outcome === "fix" && j.confidence >= ADJUDICATE_MIN_CONFIDENCE);
        work = fixNow.filter(canClose).map((j) => ({ kind: j.kind, detail: j.detail, why: `${builderWords(j.kind, j.detail, blind)}\nInstruction: ${j.instruction}` }));
        const why = (work.length || !fixNow.length ? js.find((j) => (j.outcome === "fix") === work.length > 0)?.reason : undefined) ?? "no open item can be closed by a change here";
        if (!again) ctx.emit("next.decided", "seal", { round: round - 1, next: work.length ? "send_back" : "hold", reason: why, by: open.every((i) => i.measured) || (!work.length && fixNow.length > 0) ? "rule" : "model" /* a rule decided: measured holds only, or no item a builder can close */, fallback: false, model: buildModelNow(sctx), next_model: nextBuildModel(sctx) });
        if (!work.length) { recordClosureRound({ round, open_before: kinds, session: false, open_after: kinds, verdict_after: ev.verdict, kept: false, seconds: 0, stop: fixNow.length ? "no open item is one a change to the code can close" : "the model found nothing this run can fix" }); break; }
      } else if (verified && ev.verdict === "NOT_PROVEN") { // the rule table, as before the judge (also the fallback when the judge gives no usable answer)
        legacy = ordersOf(ev.reasons); // a hold that waits on a person or this machine is left open; the others are still worked
        const blind = blindChecks(outputs as Parameters<typeof blindChecks>[0]);
        work = legacy.items.filter((i) => i.order === "build" && canClose({ kind: i.kind, detail: i.why })).map((i) => ({ kind: i.kind, detail: i.why, why: builderWords(i.kind, i.why, blind) }));
        if (!work.length && !legacy.items.some((i) => i.order === "check")) {
          if (legacy.items.length || (round === 1 && legacy.waiting.length)) recordClosureRound({ round, open_before: kinds, session: false, open_after: kinds, verdict_after: ev.verdict, kept: false, seconds: 0, stop: `no open item is one a change to the code can close${legacy.waiting.length ? `; still open: ${legacy.waiting.join("; ")}` : ""}` });
          break;
        }
        if (!again) ctx.emit("next.decided", "seal", { round: round - 1, next: "send_back", reason: "open items a change can close", by: "rule", fallback: true, model: buildModelNow(sctx), next_model: nextBuildModel(sctx) });
      } else break; // no usable judgment in default mode: the first reading is sealed, as before
      const before = { verdict: ev.verdict, open: legacy ? legacy.items.length : open.length };
      const now = ctx.cost.read(ctx.repoDir, [...startedIds]);
      const stop = closureStop(bounds, { rounds: roundsBefore + roundsRun, elapsedS: (ctx.clock.now() - t0) / 1000, usd: now.usd === null || spent0.usd === null ? null : now.usd - spent0.usd, tokens: tokensOf(now) - tokensOf(spent0) }); // the user's caps only (NO-DEFAULT-BUDGET)
      if (stop) { recordClosureRound({ round, open_before: kinds, session: false, open_after: kinds, verdict_after: ev.verdict, kept: false, seconds: 0, stop }); break; }
      const r0 = ctx.clock.now(), saved: { verify: Obj | undefined; fix: Obj | undefined; prove: Obj | undefined; commit: Obj | undefined } = { verify: outputs.verify, fix: outputs.fix, prove: outputs.prove, commit: outputs.commit };
      let head0 = ""; try { head0 = safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(); } catch { break; }
      roundsRun++; noteBuilt(ctx.runDir, ctx.repoDir, ctx.baseSha);
      // Tracked files already modified before the round (a person editing the checkout during the run): their content now, so the undo can leave them
      // exactly as they were. The round's commit stage takes every tracked change, theirs included.
      const preDirty = new Map<string, string>();
      try { for (const f of safeGit(ctx.repoDir, ["-c", "core.quotePath=false", "diff", "--name-only", "HEAD", "--", ".", ":(exclude).loki"]).split("\n").filter(Boolean)) { let h = "deleted"; try { h = safeGit(ctx.repoDir, ["hash-object", "--", f]).trim(); } catch { /* deleted in the tree */ } preDirty.set(f, h); } } catch { /* none known */ }
      const loose = (): string[] => safeGit(ctx.repoDir, ["ls-files", "-o", "-z", "--exclude-standard", "--", ".", ":(exclude).loki"]).split("\0").filter(Boolean);
      sweep(); const tree0 = treeSnapshot(ctx.repoDir); let loose0: string[] = []; try { loose0 = loose(); } catch { /* tree0 then decides alone */ }
      ctx.emit("loop.repeat", "fix", { reason: "closure round", round, closure: true, items: work.map((w) => w.kind) });
      if (work.length) {
        for (const d of ev.defects) if (work.some((w) => w.kind === "review defect" && w.detail.startsWith(`${d.id}: `))) d.handed = true; // on the record of this reading and of every later one, also when the round is undone
        saveLedger(ctx.runDir, ev.defects);
        const moved = again?.next === "change_model" ? escalateBuild(sctx, "fix", again.reason, again.by) : null;
        outputs.fix = { ...outputs.fix, step_back: again?.next === "another_approach", moved_up: moved ?? undefined, ...(again?.next === "another_approach" ? { diagnoses: [...earlier] } : {}), closure_pending: { round, items: work } };
        await runStage("fix", true);
      }
      const builderSaid = String(outputs.fix?.diagnosis ?? "nothing").slice(0, 400);
      const disputed = putToPerson(work, declinedLines(String(outputs.fix?.diagnosis ?? ""))); for (const d of disputed) asked.add(d); // a reviewer finding the builder answered with a reason is the person's to settle
      // D2: a round whose session changed nothing is not measured again. Nothing: the same HEAD and the same tree, tracked and untracked, as before the round
      const untouched = work.length > 0 && tree0 !== null && (() => { try { return safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim() === head0 && treeSnapshot(ctx.repoDir) === tree0; } catch { return false; } })();
      const gone = !untouched && (() => { try { const now = new Set(loose()); return loose0.some((f) => !now.has(f)); } catch { return true; } })(); // a file taken away reaches what no diff names: the verify is then complete
      let measured = false; // true only when this round's own complete verify ran to its end: the label is never read again from an older measurement
      if (!untouched) {
        const keptFix: Obj | undefined = outputs.fix; if (!work.length || gone) delete outputs.fix; // a session's round: verify's round scope on what it changed (e10ext/select.ts roundScope, affected); no session: complete
        measured = await remeasure(); if (keptFix) outputs.fix = keptFix;
      }
      const done = untouched ? null : await commitChange(await runStage("commit", false)), c = done?.c ?? null, committed = c?.status === "completed" && outputs.commit?.committed === true; // whatever the session left is committed
      measured = done?.measured ?? measured; const words = typeof c?.data.hook_refused === "string" ? c.data.hook_refused : null, refused = typeof c?.data.refused_sha === "string" ? c.data.refused_sha : null;
      const commitFail = words !== null ? `closure round ${round}: the repository's commit hook refused its change, so it is not in this commit: ${refusedText(words, ctx.runId, true)}` : c?.status === "failed" ? `closure round ${round}: its commit failed (${String((c.data as Obj | undefined)?.commit_error ?? c.reason ?? "git commit failed")}); its change is not in this commit` : null;
      outputs.commit = committed ? { ...outputs.commit, scope_notes: [...new Set([...((saved.commit?.scope_notes as string[] | undefined) ?? []), ...((outputs.commit?.scope_notes as string[] | undefined) ?? [])])] } : saved.commit;
      if (measured && outputs.verify?.verify_scope === "round") outputs.verify = { ...outputs.verify, not_proven: ((outputs.verify.not_proven as string[] | undefined) ?? []).filter((n) => n !== QUICK_ONLY_NOTE) }; // this reading only decides whether the round moved the work; what is published is read again after the full pass (fullPass), and the verify keeps its scope "round" for seal
      const next = measured && !commitFail ? await reading(ev.review) : null, /* CLOSURE-FOLLOW (#842): the review reads only what this round changed since the kept reading */ read = next !== null && !("failed" in next) ? next : null;
      const afterOpen = read ? (legacy ? ordersOf(read.reasons).items.length : fir.openItemsOf(read.reasons).length) : before.open, verdictAfter = read ? read.verdict : next === null ? "not measured" : "FAILED";
      const moved = read !== null && (closureMoved(before.open, afterOpen, verdictAfter) || (!legacy && before.verdict === "FAILED" && (verdictAfter === "NOT_PROVEN" || (verdictAfter === "FAILED" && afterOpen < before.open))));
      let roundPaths: string[] = []; // what the round's commit changed, read before an undo moves HEAD back
      if (committed) { try { roundPaths = safeGit(ctx.repoDir, ["-c", "core.quotePath=false", "diff", "--name-only", head0, "HEAD"]).split("\n").filter(Boolean); } catch { /* the round's paths are not known */ } }
      if (!moved) { // undo: back to the head and the measurements of the last kept reading, so what is published is exactly that reading's head
        // Only what the round committed is undone: its reverse diff is applied to the index and the tree, then HEAD moves back with a soft reset, so a
        // file the user had modified outside the change (the run may be in their own checkout) is never touched. A round that did not commit is left
        // as the old code left it (Loki changes no file). Any failure falls back to the old revert, and seal then reads the tree as it is.
        let undone = !committed, reverted = false;
        if (committed || refused !== null) { // a refused round is still staged: it is taken out of the folder the same way, since its ref keeps it
          try {
            const head1 = refused ?? safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
            if (head1 !== head0) {
              if (refused !== null) try { safeGit(ctx.repoDir, ["update-index", "-q", "--refresh"]); } catch { /* git apply names what does not match */ } // the commit stage put the index back without file times
              // a file the person had modified before the round is kept as they left it; when the round also changed it, the two cannot be told apart
              const keep: string[] = [];
              for (const f of safeGit(ctx.repoDir, ["-c", "core.quotePath=false", "diff", "--name-only", head0, head1]).split("\n").filter(Boolean)) {
                const was = preDirty.get(f); if (was === undefined) continue;
                let now = "deleted"; try { now = safeGit(ctx.repoDir, ["rev-parse", `${head1}:${f}`]).trim(); } catch { /* deleted in the round's commit */ }
                if (now !== was) throw new Error(`the round changed ${f}, which was already modified before it`);
                keep.push(f);
              }
              const back = spawnSync("git", ["-C", ctx.repoDir, "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", head1, head0, "--", ".", ...keep.map((f) => `:(exclude,literal)${f}`)], { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
              if (back.status !== 0) throw new Error("git diff failed");
              if (back.stdout.length > 0) { const ap = spawnSync("git", ["-C", ctx.repoDir, "apply", "--index", "--whitespace=nowarn"], { input: back.stdout, encoding: "buffer" }); if (ap.status !== 0) throw new Error("git apply failed"); }
              safeGit(ctx.repoDir, ["reset", "-q", "--soft", head0]);
              if (keep.length) safeGit(ctx.repoDir, ["reset", "-q", head0, "--", ...keep]); // unstaged again, their content in the tree untouched
            }
            undone = safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim() === head0;
          } catch { undone = !committed; }
          if (!undone) { // the old undo: one revert commit on top; the kept reading's head is then not the tip, so seal reads again
            try { const head1 = safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), [n = "loki", e = "loki@loki.invalid"] = safeGit(ctx.repoDir, ["log", "-1", "--format=%an%x00%ae", head1]).trim().split("\0"); if (head1 !== head0) safeGit(ctx.repoDir, ["-c", `user.name=${n}`, "-c", `user.email=${e}`, "revert", "--no-edit", head1]); undone = true; reverted = true; }
            catch { try { safeGit(ctx.repoDir, ["revert", "--abort"]); } catch { /* nothing in progress */ } }
          }
        }
        if (reverted) sealKept = null;
        if (undone) { saveLedger(ctx.runDir, ev.defects) /* what the undone round was read as goes with it */; outputs.verify = saved.verify; outputs.prove = saved.prove; outputs.fix = saved.fix ?? holder; outputs.commit = saved.commit ? { ...saved.commit, ...(committed ? { scope_notes: [...((saved.commit.scope_notes as string[] | undefined) ?? []), `closure round ${round} closed nothing and was undone`] } : {}) } : saved.commit; }
        const kept = (ev as import("./stages/seal.ts").SealEvaluation).defects, stray = undone ? (read?.defects ?? []).filter((d) => !d.closed && !kept.some((x) => !x.closed && (x.id === d.id || sameFinding(x.text, d.text)))) : [];
        if (stray.length) { // a finding the round's read made, wherever its place is, or opened again: it can be about the work that stands, so it stays, on the tree it was read on. The next reading asks about each whose place the undo changed, and closes it when it went with the round
          saveLedger(ctx.runDir, mergeDefects(kept, stray, true));
          if (!reverted) { const re = await reading(ev.review); if ("failed" in re) { sealKept = null; return roundsKept > 0; } ev = re; sealKept = re; }
        }
        if (!undone) { sealKept = null; note(`closure round ${round} closed nothing and could not be undone: its change is in this commit`); } // the seal stage then reads the tree as it is
        if (commitFail) note(commitFail); if (words !== null) (outputs.fix ?? holder).hook_refused = [refusedText(words, ctx.runId, true)];
      } else {
        roundsKept++;
        const findings = work.filter((w) => /^review /.test(w.kind)).length;
        if (findings > 0 && committed) { // #769: a finding that was fixed is checked against a test that failed before the fix
          const shown = await shownByRound(sctx, head0, safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim()).catch(() => [] as string[]);
          note(`closure round ${round}: ${findings} reviewer finding${findings === 1 ? "" : "s"} went back to the builder; ${shown.length ? `${shown.slice(0, 5).join(", ")} fails on the code before the fix and passes after it` : "no test shows the fix, so the review read it again"} (disclosed, not blocking)`);
        }
      }
      if (work.length) recordRound(ctx.runDir, ctx.repoDir, ctx.baseSha, { loop: "closure", raised: work.map((w) => w.detail), closed: read ? work.map((w) => w.detail).filter((x) => !read.reasons.some((r) => r.detail === x)).slice(0, Math.max(0, before.open - afterOpen)) : null, declined: disputed.length, paths: roundPaths, kept: moved }); // ROUNDS: the same facts a review round leaves (rounds_record.ts)
      recordClosureRound({ round, open_before: kinds, session: work.length > 0, open_after: read ? fir.openItemsOf(read.reasons).map((i) => i.kind) : kinds, verdict_after: verdictAfter, kept: moved, seconds: Math.round((ctx.clock.now() - r0) / 1000), ...(moved ? {} : { stop: untouched ? "the builder changed nothing" : words !== null ? "the commit hook refused the round's change" : commitFail ? "the round's commit failed" : measured ? "the round closed nothing" : "the round's verify did not finish" }) });
      if (moved && read) { ev = read; outputs.fix ??= holder; tried.clear(); again = null; continue; }
      // The round is undone, so the same reading stands. Whether a different idea or a stronger model gets the same items is one decision; without a judge the rule stops here.
      if (disputed.length) { sealKept = null; break; } // read once more, with the question in place of the finding
      if (!sealKept || words !== null || commitFail || !work.length || capReached() || fatal || limited) break;
      const signal = untouched ? "the round changed no file" : measured ? "the round closed none of the open items and was undone" : "the round's checks did not finish and it was undone";
      if (again?.next === "change_model") tried.clear(); else tried.add(again?.next ?? "send_back");
      earlier.push(`round ${round} (${(again?.next ?? "send_back").replace(/_/g, " ")}): ${signal}. The builder said: ${builderSaid}`);
      again = await nextStep("seal", { round: roundsRun, failing: work.map((w) => `${w.kind}\n${w.why}`), earlier, signal, stalled: true, grace: false, tried });
      if (again.next === "ask_person") { holdQuestion(`${LOKI_ASKS}${again.question}${again.choices ? ` Choices: ${again.choices.join("; ")}.` : ""}`); sealKept = null; break; } // the work stands; the question goes on the result, and the reading is made again with it
      if (again.next === "hold") { if (again.by === "rule" && nextBuildModel(sctx) === null) note(`${noStrongerLine({ model: buildModelNow(sctx) }, again.reason)} (disclosed, not blocking)`); break; }
      if (again.next === "change_model" && nextBuildModel(sctx) === null) { needsStronger(again.reason); sealKept = null; break; }
    }
    const lastEv = ev; closureNotes = !judged.size ? null : () => { // the receipt says, per item, what the model decided and whether a round closed it; plain words, never a hold by themselves
      const last = sealKept ?? ("failed" in lastEv ? null : lastEv), still = new Set(last ? fir.openItemsOf(last.reasons).map((i) => `${i.kind}\n${i.detail}`) : []); // with no kept reading the last one stands for it: an item is called fixed only when a reading no longer has it
      for (const [k, j] of judged) if (j.outcome === "fix" || still.has(k)) note(fir.outcomeLine(j, asked.has(j.detail) ? "asked" : j.outcome === "fix" ? !still.has(k) : null));
      note(`fix in run: ${roundsRun} round${roundsRun === 1 ? "" : "s"} run, ${roundsKept} kept; the first reading was ${firstVerdict}, the published one is ${sealKept?.verdict ?? "read again at seal"} (disclosed, not blocking)`);
    };
    return roundsKept > 0;
  };
  const saysClosure = (): void => { closureNotes?.(); closureNotes = null; };
  /** WHAT NEXT (#931): one decision after a check that did not pass, by the model the policy names (else the one that judges the run's other questions), with
   *  the rule as fallback. The event says what was decided, why and by whom. */
  const nextStep = async (stage: "fix" | "seal", s: Omit<NextState, "task" | "canAsk" | "model" | "nextModel" | "usd">): Promise<NextDecision> => {
    const full: NextState = { ...s, task: String(outputs.intake?.task ?? ""), canAsk: !neverStopActive(), model: buildModelNow(sctx), nextModel: nextBuildModel(sctx), usd: ctx.cost.read(ctx.repoDir, [...startedIds]).usd, size: growthFact(ctx.runDir) };
    const d = await decideNext({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage, emit: (t, st, x) => ctx.emit(t as EventType, st as StageName | null, x) }, full, policyInForce(ctx.provider, ctx.model).what_next, judge);
    ctx.emit("next.decided", stage, nextEvent(full, d));
    return d;
  };
  /** The checks that did not pass, as the builder may see them: a blind check is a count, never its content. */
  const failingForBuilder = (): string[] => {
    const blind = blindChecks(outputs as Parameters<typeof blindChecks>[0]), groups = Array.isArray(outputs.verify?.failures_grouped) ? (outputs.verify.failures_grouped as { signature?: unknown; sample?: unknown }[]) : [];
    const shown = groups.filter((g) => !isBlind(String(g.signature ?? ""), blind)), hidden = groups.length - shown.length + Number(outputs.verify?.holdout_failed ?? 0);
    const fc = failureClasses(outputs as Parameters<typeof failureClasses>[0]), said = (what: string, xs: readonly string[]): string[] => (xs.length ? [`${what}: ${xs.filter((x) => !isBlind(x, blind)).slice(0, 10).join(", ") || "an independent check"}`] : []);
    return [...shown.map((g) => `${String(g.signature ?? "")}\n${String(g.sample ?? "")}`), ...(hidden > 0 ? [`${hidden} independent check${hidden === 1 ? "" : "s"} of the request failed (content withheld)`] : []), ...said("caused by the change", fc.introduced), ...said("failed the same way before the change", fc.pre_existing), ...said("not known whether the change caused it", fc.unknown.map((u) => u.name))];
  };
  /** The run stops here with one question for the person (`loki answer` goes on with it). */
  const askPerson = (d: NextDecision): void => {
    const asked = { spec_conflict_reason: d.question!, spec_conflict_question: { summary: d.question!, choices: d.choices ?? [] } };
    outputs.implement = { ...outputs.implement, exit: "spec_conflict", asked_person: true, ...asked };
    outputs.fix = { ...outputs.fix, ...asked };
    ctx.emit("stage.completed", "fix", { ...outputs.fix, asked_person: true });
  };
  /** Puts one question for the person on the result of finished work: it holds the label as their decision, never as work to run again. */
  const holdQuestion = (question: string, inPlaceOf?: string): void => {
    const rs = (outputs.implement?.review_state ?? {}) as Obj, open = (Array.isArray(rs.still_open) ? (rs.still_open as string[]) : []).filter((x) => x !== inPlaceOf);
    outputs.implement = { ...outputs.implement, review_state: { ...rs, ...(rs.still_open === null ? { open_unsaid: true } : {}), still_open: [...open, `${QUESTION_HOLD_LEAD}${question}`.slice(0, 300)] } }; // open_unsaid: the hold of a follow-up that never said what is closed stays beside the question
  };
  /** Reviewer findings the builder answered with a written reason become questions for the person, and the next review is told so. The findings it moved. */
  const putToPerson = (work: readonly { kind: string; detail: string }[], answers: ReadonlyMap<number, string>): string[] => {
    const asks = issueAcceptanceOf(outputs.intake), found = work.flatMap((w, i) => (answers.has(i + 1) && /^review /.test(w.kind) && !w.detail.includes(QUESTION_HOLD_LEAD) ? [{ detail: w.detail, finding: w.detail.replace(/^reviewer finding still open after the fix: /, "").replace(/^cross-review \w+ \([^)]*\):\s*/, ""), answer: answers.get(i + 1)! }] : []));
    for (const f of found) {
      const question = questionSentence(f.finding, f.answer, null);
      holdQuestion(question, f.finding);
      const rs = outputs.implement!.review_state as Obj;
      rs.questions = [...(Array.isArray(rs.questions) ? rs.questions : []), { finding: f.finding, answer: f.answer, question, lines: linesNamed(f.finding, asks) }];
    }
    return found.map((f) => f.detail);
  };
  /** Records that the work stalled and nobody allowed a stronger model: the person decides whether one may be used. */
  const needsStronger = (reason: string): void => {
    const line = noStrongerLine({ model: buildModelNow(sctx) }, reason), had = Array.isArray(outputs.verify?.not_proven) ? (outputs.verify.not_proven as string[]) : [];
    if (!had.includes(line)) outputs.verify = { ...outputs.verify, not_proven: [...had, line] };
  };
  try {
    /** ALREADY THERE (stages/plan.ts): the run builds nothing. Its evidence joins intake's record, which the commit, the seal and the result read, and the
     *  tests that ran on this code are the run's checks. True when the plan found it, on a first run and on one that goes on after a stop alike. */
    const foundThere = (): boolean => {
      const built = outputs.implement?.already_satisfied === true, p = built ? outputs.implement : outputs.plan, stop = p?.stop as import("./already_done.ts").AlreadyStop | undefined; if (p?.already_satisfied !== true || !stop || !outputs.intake) return false;
      outputs.intake = { ...outputs.intake, already_satisfied: true, evidence: stop.evidence, issue_preflight: { ...(outputs.intake.issue_preflight as Obj | undefined), stop } };
      outputs.verify = { checks: p.checks ?? [], flaky: [], failures_grouped: [], changed_files: [], ...(built ? { already_satisfied: true } : {}) }; return true; // a build's claim: the seal also runs the checks that session left
    };
    let jumped = foundThere(), resized = false, stopped: string | null = null;
    const sigs: string[] = [];
    const sigOf = (d: Obj | undefined, r?: StageResult | null): string => r && r.status !== "completed" ? `verify-crashed-${sigs.length}` : JSON.stringify([...((d?.failures_grouped ?? []) as { signature?: string; carried?: boolean }[]).filter((g) => !g.carried).map((g) => stallSignature(String(g.signature))).sort(), `holdout_failed=${d?.holdout_failed ?? 0}`]); // a crashed or timed-out verify leaves outputs.verify stale: record a marker that never matches (A-113b)
    for (const step of opts.flow ?? FLOW) {
      const group = (typeof step === "string" ? [step] : [...step]) as StageName[];
      let todo = group;
      if (wallJob && (jumped || capReached())) abortWall();
      const isTail = todo.every((n) => TAIL.includes(n));
      if (jumped && !isTail) continue;
      if (!isTail && !jumped && await runControlBoundary(ctx.runDir, (t, d) => ctx.emit(t as EventType, null, d ?? {}))) { jumped = true; stopped = CANCELLED_STOP; continue; } // P12-10: pause/cancel read at stage boundaries only
      await hostsNow(); // before each stage, tail stages too: what a person allows or takes back holds from here
      if (!isTail && capReached()) markCap(todo[0] as StageName);
      if (capHit && !isTail) { jumped = true; continue; }
      if ((wallConcurrent() || dirty) && wallEnabled() && todo.includes("wall") && (todo.includes("plan") || dirty) && !wallJob && await startWallAuthor()) todo = todo.filter((n) => n !== "wall"); // the Wall is now a background job, joined before verify
      if (wallJob && todo.includes("implement") && !(await (wallJob as WallJob).snap) && cascadeV0On()) (wallJob as WallJob).fresh = true; // CASCADE-V0: the oracle still runs, on a fresh base checkout at install
      else if (wallJob && todo.includes("implement") && !(wallJob as WallJob).fresh && !(await (wallJob as WallJob).snap)) { const j = wallJob as WallJob, t0 = j.t0; abortWall(); ctx.emit("stage.failed", "wall", { duration_s: (ctx.clock.now() - t0) / 1000, reason: "wall base snapshot unavailable: nothing installed" }); } // the base copy must be complete before implement edits the tree; no copy means no Wall
      if (wallJob && todo[0] === "verify") await installWallJob(); // FC-VACUOUS-WALL-GREEN: a Wall green on base no longer ends the run here
      if (todo[0] === "verify" && !outputs.verify && !jumped) scaffoldNow(); // LOKI_E10_SCAFFOLD: the deterministic release-note fragment, before the first verify so verify and the commit see it
      if (todo[0] === "verify" && !outputs.verify && !jumped) await outsideNow();
      if (todo[0] === "verify" && !outputs.verify && !jumped && !outputs.prove && proveApplies(ctx.provider, outputs)) await proveNow(); // Q1 PROVE: after implement's continue loop and review turn, before verify // LOKI_E10_SCAFFOLD: the deterministic release-note fragment, before the first verify so verify and the commit see it
      if (todo[0] === "seal" && !jumped) await fullPass(); // the full pass before any reading of the work, and again after the closure rounds below, whichever road reached the seal stage: it does nothing when the last verify was complete on this tree
      if (todo[0] === "seal" && CLOSURE_ROUNDS_BUILT && (verifiedOn() || !judgeOff()) && !jumped && !capHit && !fatal && (stopped === null || (stopped === "stalled" && !judgeOff())) && outputs.implement?.exit === "done" && outputs.commit !== undefined && outputs.commit.failed !== true) {
        const keptRound = await closeOpenItems(); if (keptRound && stopped === "stalled") stopped = null; // a kept round answered the stall
        const { openItemsOf } = await import("./fix_in_run.ts"), itemsNow = (): ReturnType<typeof openItemsOf> => openItemsOf((sealKept as import("./stages/seal.ts").SealEvaluation | null)?.reasons ?? []), known = new Set(itemsNow().map((i) => `${i.kind}\n${i.detail}`));
        await fullPass(); saysClosure();
        if (keptRound && itemsNow().some((i) => !i.measured && !known.has(`${i.kind}\n${i.detail}`))) { await closeOpenItems(sealKept); await fullPass(); saysClosure(); } // the rounds measured only what they touched: a break the full pass finds in the rest goes back to the builder, once
        if (/^(1|on|true|yes)$/i.test((process.env["LOKI_STANDARDS"] ?? "").trim())) sealKept = null;
      } // RW-03 and FIX IN RUN; a standards pack (run next) changes what seal reads, so seal then reads again
      if (todo[0] === "seal" && hooks.standards && !(capHit || fatal !== null || stopped !== null || capReached())) { const roomS = Math.max(0, unbounded ? STANDARDS_UNBOUNDED_S : Math.floor(softCapS(ctx.capS) - elapsedS() - (STAGE_BUDGETS.seal.limitS + STAGE_BUDGETS.pr.limitS))); let pending: Promise<void> | null = null; try { pending = hooks.standards({ repoDir: ctx.repoDir, runDir: ctx.runDir, baseSha: ctx.baseSha, budgetS: roomS, changed: () => changedFiles(ctx.repoDir, ctx.baseSha), emit: (t, d) => ctx.emit(t as EventType, null, d) }); } catch (e) { process.stderr.write(`loki: standards checks skipped: ${String((e as Error)?.message ?? e).slice(0, 200)}\n`); } if (pending) { const how = await settleWithin(pending, (roomS + STANDARDS_GRACE_S) * 1000); if (how !== "done") process.stderr.write(`loki: standards checks ${how === "timeout" ? `did not finish in ${roomS + STANDARDS_GRACE_S}s` : "failed"}; the run seals without them\n`); } } // D1 STANDARDS PACKS: after commit (and the closure rounds), before seal; null with no pack (nothing awaited); bounded by the time left before seal and pr plus a grace; writes no output, so seal reads what it would have read
      const all = await Promise.allSettled(todo.map((n) => runStage(n, !isTail))), cut = all.find((x) => x.status === "rejected"); // allSettled: a parallel stage cut by a usage limit still settles before the run stops
      if (cut) throw (cut as PromiseRejectedResult).reason;
      const results = all.map((x) => (x as PromiseFulfilledResult<StageResult | null>).value);
      if (todo[0] === "intake" && results[0]?.status === "failed" && !capHit) {
        return { outputs, capHit, stopped: "intake failed" };
      }
      if (todo.includes("commit")) {
        const { c, measured } = await commitChange(results[todo.indexOf("commit")] ?? null); results[todo.indexOf("commit")] = c;
        if (measured === false && outputs.verify) outputs.verify = { ...outputs.verify, not_proven: [...((outputs.verify.not_proven as string[] | undefined) ?? []), COMMIT_NOT_MEASURED] };
        if (c?.status === "failed") { // a failed commit never advances to pr; seal writes the receipt with the hook's words or the git error
          outputs.commit = { ...c.data, failed: true }; await runStage("seal", false);
          return { outputs, capHit, stopped: "commit failed" };
        }
      }
      if (opts.resize && !resized && (todo.includes("plan") || group.includes("wall"))) { resized = true; try { const sized = opts.resize(), add = Number(process.env["LOKI_E10_CAP_FIXED_S"]) > 0 ? 0 : proveReserveS(); applyResize(add > 0 ? Math.max(sized, Math.min(sized + add, capCeilingS(!(Number(parseCapUsd(process.env["LOKI_E10_MAX_COST_USD"])) > 0)))) : sized); } catch { /* an unreadable plan scope keeps the current cap */ } } // Q1 PROVE: a sized cap grows by the stage budget, never past the cap ceiling; an explicit cap does not grow
      if (fatal) { stopped = fatal; jumped = true; continue; }
      if ((outputs.plan?.out_of_repo === true || outputs.plan?.question_blocked === true) && !jumped) { // FC-OUT-OF-REPO and RELEASE A ASK ONCE: seal reads implement.exit, so BLOCKED (not in this repository, or a question no default settles) reuses the spec-conflict path and `loki answer` resumes it
        outputs.implement = { exit: "spec_conflict", spec_conflict_reason: outputs.plan.spec_conflict_reason ?? (outputs.plan.out_of_repo === true ? "out-of-repo" : "a question before the build"), changed_files: [] };
        jumped = true; continue;
      }
      if (outputs.plan?.intent_declined === true) return { outputs, capHit, stopped: "intent declined" }; // T3: user answered n at the intent card
      if (((todo.includes("plan") || todo.includes("implement")) && foundThere()) || todo.some((n, i) => mustJump(n, results[i] ?? null))) { jumped = true; continue; }
      if (todo[0] === "verify") {
        sigs.push(sigOf(outputs.verify, results[0]));
        let attemptsRan = false;
        const cascadeNow = cascadeV0On() && !fatal && !capHit && (wallFailedOf(outputs.verify) || (cascadeIntroducedOn() && failureClasses(outputs).introduced.length > 0)); // VERIFY-PLAN V11: or an introduced failure, behind its own knob // CASCADE-V0: only the Wall's own failing tests start the next model, before any fix round
        if (cascadeNow || (!cascadeV0On() && attemptsEarly() && !fatal && !capHit && hasFailures(outputs.verify) && /haiku/i.test(String(outputs.implement?.model ?? ctx.model)))) { // EXP-0010 early: a red first attempt on Haiku gets its parallel attempts BEFORE any fix round; a green winner leaves nothing for the fix loop below
          const x = await extraAttempts(); attemptsRan = x.ran;
          if (x.changed) { scaffoldNow(); await outsideNow(); const v = await runStage("verify", true); sigs.push(sigOf(outputs.verify, v)); }
        }
        // WHAT NEXT (#931): each check that did not pass is followed by one decision (fix_in_run.ts decideNext). `signal` is why the rule would not go on; it
        // hands the question to the model and ends nothing by itself.
        // G5: progress = fewer measured NEW failing ids than the best so far, or a check that had not run now ran; a full-suite-only red also needs the suite's new ids to shrink
        let fewestNew = newFailingIds(outputs.verify).size, mostRan = checksRan(outputs.verify), stillRounds = 0, suitePrev = Infinity, suiteNow = newFailingIds(outputs.verify, true).size;
        const suiteSkip = suiteFixSkipEnabled() && !fatal && !capHit && outputs.implement?.exit === "done" && hasFailures(outputs.verify) && suiteOnlyRed(outputs.verify);
        // INDEP-GATE LOKI_E10_HAIKU_INDEP_FIX (default on, =0 opts out): a Haiku run gets no fix round unless an independent check failed (verify.ts independent_fail:
        // the Wall, a targeted test the diff touches, or a base-green test now red). dev2: rounds ran on 11 of 20 Loki-Haiku runs and flipped none of the losses. Fire marker: verify.fix_gate.
        const indepSkip = !fatal && !capHit && hasFailures(outputs.verify) && fixGateOf(outputs.verify, `${String(outputs.implement?.model ?? "")} ${ctx.model}`).startsWith("closed");
        let signal: string | null = indepSkip ? "no independent check failed" : suiteSkip ? SUITE_FIX_SKIP_NOTE : null;
        let stalled = false, grace = false, rounds = 0, extraRounds = 0, noop = false;
        const tried = new Set<NextStep>(), earlier: string[] = [];
        while (!fatal && !capHit && !(outputs.implement?.attempts as Obj | undefined)?.error && hasFailures(outputs.verify) && outputs.implement?.exit !== "spec_conflict" && outputs.implement?.exit !== "external") { // CW-12: an external change is never rewritten by a fix session, the failing Wall is the verdict; FC-FIX-OVER-CONFLICT: seal pins SPEC_CONFLICT on implement.exit, so a fix round can only spend or paper over the conflict
          if (!unbounded && rounds >= MAX_FIX_ROUNDS + extraRounds) break; // the round count the person asked for (LOKI_E10_DEFAULT_BUDGETS=1)
          const sameRed = signal === null && sameAsBaseRed(outputs.verify, String(outputs.intake?.task ?? "")); if (sameRed) signal = SAME_AS_BASE_NOTE;
          const d = await nextStep("fix", { round: rounds, failing: failingForBuilder(), earlier, signal, stalled, grace, tried });
          const moved = d.next === "change_model" ? escalateBuild(sctx, "fix", d.reason, d.by) : null;
          if (d.next === "ask_person") { askPerson(d); break; }
          if (d.next === "hold" || (d.next === "change_model" && moved === null)) {
            if (d.next === "change_model" || (stalled && d.by === "rule")) needsStronger(d.reason);
            if (rounds === 0 && indepSkip) { outputs.verify = { ...outputs.verify, fix_gate: "haiku: no independent check failed, no fix round" }; ctx.emit("loop.repeat", "fix", { reason: "haiku: no independent check failed (LOKI_E10_HAIKU_INDEP_FIX)", round: 0, skipped: true }); }
            if (sameRed) ctx.emit("loop.repeat", "fix", { reason: SAME_AS_BASE_NOTE, round: rounds, skipped: true });
            if (rounds === 0 && suiteSkip) { if (suiteSkipHolds(outputs.verify)) outputs.verify = { ...outputs.verify, not_proven: [...(Array.isArray(outputs.verify?.not_proven) ? outputs.verify.not_proven : []), SUITE_FIX_SKIP_NOTE] }; ctx.emit("loop.repeat", "fix", { reason: SUITE_FIX_SKIP_NOTE, round: 0, skipped: true }); }
            if (noop) { // RELEASE D2: the items the last round was handed and left as they were become holds with that reason
              const handed = noopFixHolds(outputs.verify, outputs.fix?.round);
              if (outputs.verify) outputs.verify = { ...outputs.verify, not_proven: [...(Array.isArray(outputs.verify.not_proven) ? outputs.verify.not_proven : []), ...handed] };
              ctx.emit("loop.repeat", "fix", { reason: "the fix round changed nothing in the tree", round: outputs.fix?.round ?? null, holds: handed.length });
              process.stderr.write("loki: the fix round changed nothing in the tree; stopping the fix loop (its items are held)\n");
            }
            if (stalled) stopped = "stalled";
            break;
          }
          if (d.next !== "send_back") extraRounds++; // with a round count, a different idea or a stronger model gets a round of its own
          outputs.fix = { ...outputs.fix, step_back: d.next === "another_approach", moved_up: moved ?? undefined };
          const builder = buildModelNow(sctx), wallBefore = wallSignature(outputs, ctx.repoDir);
          const fx = await runStage("fix", true);
          rounds++;
          noop = false;
          if (!fx || mustJump("fix", fx) || fatal) break;
          if (fx.status === "skipped") break; // RELEASE D2: a fix stage that did not run (rounds used up, nothing to fix) changed nothing; another verify of the same tree only spends
          { // a changed page's problem is told once and holds nothing: when it was all the round was given, a round that left the files alone ends the loop, and its conflict is none
            const { pagesLeftOpen } = await import("../integrations/before_after.ts"), rest = pagesLeftOpen(outputs.verify);
            if (rest !== outputs.verify && !hasFailures(rest)) { if (repeatedNoopFix(outputs.fix)) { outputs.verify = rest; outputs.fix = { ...outputs.fix, exit: "done" }; break; } if (outputs.fix?.exit === "spec_conflict") outputs.fix = { ...outputs.fix, exit: "done" }; }
          }
          { const ns = (outputs.implement?.never_stop as (NeverStopRecord & { pending?: boolean })[] | undefined) ?? [], last = ns[ns.length - 1]; if (last?.pending && fx.status === "completed") { delete last.pending; last.assumption = assumptionOf(String(outputs.fix?.diagnosis ?? "")); last.consulted = readConsults(ctx.runDir).some((c) => c.stage.startsWith("fix") && c.advice !== null); } } // LOKI_E10_OPUS_CONSULT: the round after a settled fix conflict names the choice it made
          // FireLater#21: a fix-round conflict over failures verify showed failing the same way on base, in tests that only import a named file, is checked by one
          // re-verify (no model session): after this round those failures are pre-existing, so a run with nothing else failing is delivered capped, never SPEC_CONFLICT.
          // fl24 (FireLater#24): the same re-verify when the round's conflict says the failures pre-exist on base and verify's own evidence agrees (onlyBaseRed). If the
          // re-verify still shows only such failures they are pre-existing red, never the run's SPEC_CONFLICT: excused with a NOT PROVEN line (caps VERIFIED),
          // delivered as the PR policy allows. The claim alone excuses nothing: a failing check outside base_red_checks keeps the conflict (fail-safe).
          const baseRedClaim = fx.status === "completed" && outputs.fix?.exit === "spec_conflict" && PRE_EXISTING_CLAIM.test(String(outputs.fix?.spec_conflict_reason ?? "")) && onlyBaseRed(outputs.verify);
          if (fx.status === "completed" && outputs.fix?.exit === "spec_conflict" && (onlyCollateralRed(outputs.verify) || baseRedClaim)) {
            const v = await runStage("verify", true); if (mustJump("verify", v)) break; if (!hasFailures(outputs.verify)) break;
            if (baseRedClaim && onlyBaseRed(outputs.verify)) {
              const vo = outputs.verify!, pre = Array.isArray(vo.pre_red_checks) ? (vo.pre_red_checks as unknown[]).map(String) : [], names = ((vo.checks as Obj[] | undefined) ?? []).filter((c) => c?.result === "fail" && !pre.includes(String(c.name))).map((c) => String(c.name));
              outputs.verify = { ...vo, pre_red_checks: [...pre, ...names], failures_grouped: [], blocking_checks: [], not_proven: [...(Array.isArray(vo.not_proven) ? vo.not_proven : []), `${BASE_RED_CONFLICT}: ${names.join(", ")}`] };
              ctx.emit("spec.conflict", "fix", { delivered: true, round: rounds, pre_existing: names, reason: String(outputs.fix?.spec_conflict_reason ?? "").slice(0, 300) });
              break;
            }
          }
          if (fx.status === "completed" && outputs.fix?.exit === "spec_conflict" && neverStopActive()) { // LOKI_E10_OPUS_CONSULT never-stop: never pinned as the run's conflict; a round left gets the never-stop brief (and the consult), the last round delivers the tree as it is to seal (capped at NOT PROVEN, FAILED while red)
            const more = rounds < MAX_FIX_ROUNDS + extraRounds;
            outputs.implement = { ...outputs.implement, never_stop: [...((outputs.implement?.never_stop as unknown[] | undefined) ?? []), { stage: "fix", conflict: String(outputs.fix.spec_conflict_reason ?? "unspecified"), assumption: null, consulted: false, ...(more ? { pending: true } : {}) }] };
            if (more) continue;
            break;
          }
          if (fx.status === "completed" && outputs.fix?.exit === "spec_conflict" && outputs.verify?.full_suite_deferred === true) await runStage("verify", true); // no candidate follows a conflict, so the full suite this one put off runs now (no model session): seal measures the conflict by it
          if (fx.status === "completed" && outputs.fix?.exit === "spec_conflict") { outputs.implement = { ...outputs.implement, exit: "spec_conflict", spec_conflict_reason: outputs.fix.spec_conflict_reason ?? null }; break; } // FC-FIX-CONFLICT-STALLED: a confirmed fix-round conflict is the implement conflict for seal, output and the supervisor
          const settle = (why: string, o: { stalled: boolean; grace?: boolean }): void => { // the round moved nothing: what was tried is not offered again until something moves
            signal = why; stalled = o.stalled; grace = o.grace === true;
            if (d.next === "change_model") tried.clear(); else tried.add(d.next);
            earlier.push(`round ${rounds} (${d.next.replace(/_/g, " ")}, on ${builder}): ${why}. The builder said: ${String(outputs.fix?.diagnosis ?? "nothing").slice(0, 400)}`);
          };
          noop = fx.status === "completed" && repeatedNoopFix(outputs.fix);
          if (noop) { // the tree is the one the last verify read, so it is not measured again
            if (wallOnlyAfterFix(outputs, ctx.repoDir)) break; // only Loki's own Wall is red and the round left it as it was: the delivery below decides, as for a round that did not move the Wall
            if (onlyCollateralRed(outputs.verify)) { const v = await runStage("verify", true); sigs.push(sigOf(outputs.verify, v)); if (mustJump("verify", v) || !hasFailures(outputs.verify)) break; } // every blocking check is red on base with the same error: one session-free re-verify lets the after-a-fix-round rule excuse it, as a fix-round conflict over the same reds gets above
            stillRounds++;
            settle("the round changed no file", { stalled: true });
            continue;
          }
          const v = await runStage("verify", true);
          sigs.push(sigOf(outputs.verify, v));
          const same = hasFailures(outputs.verify) && sigs.length >= 2 && stallSame(sigs[sigs.length - 2]!, sigs[sigs.length - 1]!);
          const now = newFailingIds(outputs.verify).size, ran = checksRan(outputs.verify), better = fixRoundMoved(now, ran, fewestNew, mostRan, same);
          suitePrev = suiteNow; suiteNow = newFailingIds(outputs.verify, true).size;
          if (better) { fewestNew = Math.min(now, fewestNew); mostRan = Math.max(ran, mostRan); stillRounds = 0; } else stillRounds++;
          if (mustJump("verify", v)) break;
          if (wallOnlyAfterFix(outputs, ctx.repoDir) && wallSignature(outputs, ctx.repoDir) === wallBefore) break; // only Loki's own Wall still fails, the same tests the same way, while the repo's own tests pass: the round made no progress on it, so delivery below decides; a round that moved the Wall gets the rounds left
          const left = unbounded && stillRounds < noProgressRounds();
          if (suiteOnlyStop(rounds + 1, onlyFullSuiteRed(outputs.verify), suiteNow, suitePrev)) settle("only the full test suite is still red, and this round did not lower its new failures", { stalled: false });
          else if (same) settle("the same checks fail the same way as before this round", { stalled: true, grace: left || (rounds === 1 && consultAvailable(ctx.runDir)) }); // LOKI_E10_OPUS_CONSULT: a red verify after the first fix round gets the one consult in round 2 before any stall stop
          else if (!better && unbounded && !left) settle(`${stillRounds} rounds in a row did not lower the number of failing checks`, { stalled: false });
          else {
            signal = null; stalled = false; grace = false; tried.clear();
            earlier.push(`round ${rounds} (${d.next.replace(/_/g, " ")}, on ${builder}): ${better ? "fewer checks fail" : "other checks fail now"}`);
          }
        }
        { const red = hasFailures(outputs.verify); await pagesAside(); if (stopped === "stalled" && red && !hasFailures(outputs.verify)) stopped = null; } // however the loop ended, with a round or without one
        if (!fatal && !capHit && (stopped === null || stopped === "stalled") && !attemptsRan && !cascadeV0On() && !isClean(attemptSignalOf(outputs, outputs.implement?.exit === "spec_conflict"))) { // EXP-0010: a first attempt that is not clean (red, a conflict, or NOT PROVEN lines) gets N-1 more in parallel (not again when the early switch already ran them)
          const x = await extraAttempts();
          if (x.ran) stopped = null; // the fix rounds' stall was answered by fresh attempts: the best tree is delivered as NOT PROVEN when still red, never reported as a stall
          if (x.changed) { scaffoldNow(); await outsideNow(); const v = await runStage("verify", true); sigs.push(sigOf(outputs.verify, v)); } // verify judges the winner's tree
        }
        const wasConflict = outputs.implement?.exit === "spec_conflict";
        if (!fatal && !capHit && stopped === null && await deliverOverWallConflict(outputs, ctx.repoDir, () => runStage("verify", true), (path, why) => ctx.emit("wall.arbitrated", "wall", { path, discarded: why }), { runDir: ctx.runDir, restored: (v) => ctx.emit("stage.completed", "verify", { ...v, restored: true }) }) && wasConflict) ctx.emit("spec.conflict", "implement", { delivered: true, reason: outputs.implement?.spec_conflict_reason ?? null }); // a Wall defect never discards correct code (util/conflict_resume.ts)
        await pagesAside();
        await proveAgain(); // Q1 PROVE: a fix round, a rule completion or another attempt changed the tree the scripts ran on: rerun them, or cap
        if (fatal) { stopped = fatal; jumped = true; }
        if (capHit) jumped = true;
      }
    }
    return { outputs, capHit, stopped };
  } catch (err) {
    if (err instanceof UsageLimitCut && limited) return { outputs, capHit, stopped: USAGE_LIMIT_STOP, usageLimit: limited };
    throw err;
  } finally {
    abortWall();
    capTimer.clear(); removeHoldout(ctx.runId, ctx.repoDir);
  }
}
