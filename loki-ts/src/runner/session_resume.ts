// MW-2 / CH-03: warm chain (plan, implement, fix 1..n) over one SDK session. plan -> implement is default ON (LOKI_E10_FIX_RESUME=0 opts out); fix rounds stay opt-in (LOKI_E10_FIX_RESUME=1).
// Lives outside engine10/ so the core line budget is untouched. Nothing here feeds a verdict: the seal path
// reads only the engine-recorded mode string and cost-file token counts, never a transcript (see tests/engine10/fix_resume.test.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { safeGit } from "../util/safe_git.ts";
import { classifyExitCause } from "../engine10/session.ts";
import type { RunContext, SessionResult, SessionRunOptions } from "../engine10/types.ts";
import { loopEnded } from "./retry_class.ts";
import { LOOP_PROVIDER } from "./types.ts";

/** Above this many first-turn prompt tokens a chain link starts fresh (a long resumed context costs more per turn than a cold write). */
export const CHAIN_MAX_PROMPT_TOKENS = 100_000;
/** CH-03 / L006: fix rounds resume the chain only with LOKI_E10_FIX_RESUME=1. A resumed round runs at the fix effort policy (high, then xhigh), so round 1 resets the
 *  prompt cache anyway, and 32 real loki-haiku h2h runs (8 tasks x 2 reps x on/off) entered no fix round, so no saving is measured that would justify default-on. */
export const chainEnabled = (): boolean => process.env["LOKI_E10_FIX_RESUME"] === "1";

/** The agents whose session a later process can go on with: the Agent SDK's, and Loki's own loop, which keeps its conversation in .loki/. */
const keepsSessions = (provider: string): boolean => provider === LOOP_PROVIDER || (provider === "claude" && process.env["LOKI_E10_INVOKER"] !== "cli");

/** first_turn_prompt_tokens the stream parser recorded for one iteration's result-cost file, or null. */
export function readFirstTurnTokens(repoDir: string, iterationId: string): number | null {
  try {
    const v = (JSON.parse(readFileSync(join(repoDir, ".loki", "metrics", `result-cost-${iterationId}.json`), "utf8")) as { first_turn_prompt_tokens?: unknown }).first_turn_prompt_tokens;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/** CH-03: whether implement may resume plan's session. Same model, plan exited ok (its output carries a plan), SDK invoker, under 100K. */
export function planChain(ctx: RunContext, implementModel: string, planModel: string): { id: string } | { why: string } {
  if (process.env["LOKI_E10_FIX_RESUME"] === "0") return { why: "LOKI_E10_FIX_RESUME=0" }; // COST-5: plan -> implement is default-on; fix rounds stay opt-in via chainEnabled
  if (ctx.provider !== "claude" || process.env["LOKI_E10_INVOKER"] === "cli") return { why: "provider is not the SDK" };
  const plan = ctx.outputs().plan;
  const planIter = (plan?.iteration_ids as string[] | undefined)?.at(-1);
  if (!plan || typeof plan.plan !== "string" || !planIter) return { why: "plan did not complete" }; // a failed plan stage carries no plan text
  const id = readSessionId(ctx.repoDir, planIter);
  if (!id) return { why: "no plan session id recorded" };
  if (planModel.toLowerCase() !== implementModel.toLowerCase()) return { why: `model changed ${planModel} -> ${implementModel}` };
  const t = readFirstTurnTokens(ctx.repoDir, planIter);
  if (t !== null && t > CHAIN_MAX_PROMPT_TOKENS) return { why: `first turn prompt ${t} tokens above ${CHAIN_MAX_PROMPT_TOKENS}` };
  return { id };
}

/** Where an iteration's session file lives: its run directory (an iteration id starts with its run id), else .loki/sessions/.
 *  Older releases wrote it loose in .loki/; readSessionId still reads there, and migrateSessionFiles moves those files. */
export function sessionFilePath(repoDir: string, iterationId: string): string {
  const loki = join(repoDir, ".loki"), parts = iterationId.split("-");
  for (let n = parts.length - 1; n >= 2; n--) {
    const id = parts.slice(0, n).join("-");
    if (/^e10-[A-Za-z0-9-]+$/.test(id) && existsSync(join(loki, "runs", id))) return join(loki, "runs", id, `e10-session-${iterationId}.json`);
  }
  return join(loki, "sessions", `e10-session-${iterationId}.json`);
}
const legacySessionPath = (repoDir: string, iterationId: string): string => join(repoDir, ".loki", `e10-session-${iterationId}.json`);

/** Moves loose .loki/e10-session-*.json files into their run directory (else .loki/sessions/). A file whose run directory
 *  `isLive` reports as live stays put, so an older release still running there keeps reading it. Best effort; returns the count moved. */
export function migrateSessionFiles(repoDir: string, isLive: (runDir: string) => boolean = () => false): number {
  let moved = 0, names: string[] = [];
  try { names = readdirSync(join(repoDir, ".loki")).filter((n) => /^e10-session-.+\.json$/.test(n)); } catch { return 0; }
  for (const name of names) {
    const iter = name.slice("e10-session-".length, -".json".length), from = legacySessionPath(repoDir, iter), dest = sessionFilePath(repoDir, iter), destDir = dirname(dest);
    if (basename(dirname(destDir)) === "runs" && isLive(destDir)) continue;
    try { mkdirSync(destDir, { recursive: true }); if (existsSync(dest)) rmSync(from, { force: true }); else renameSync(from, dest); moved++; } catch { /* left for the next run */ }
  }
  return moved;
}

/** The provider session id sdkQueryProvider wrote for this iteration, or null (CLI/other providers, missing file). */
export function readSessionId(repoDir: string, iterationId: string): string | null {
  for (const file of [sessionFilePath(repoDir, iterationId), legacySessionPath(repoDir, iterationId)]) {
    try {
      const v = (JSON.parse(readFileSync(file, "utf8")) as { session_id?: unknown }).session_id;
      if (typeof v === "string" && v) return v;
    } catch { /* not at this location */ }
  }
  return null;
}

/** A rerun of a stage (resume from implement or fix) continues the session its killed first attempt recorded under the SAME iteration id.
 *  Only that exact id is read, so an id from another stage, round or run is never reused. Provider rejection is handled by the caller's fresh fallback. */
export const INTERRUPTED_BRIEF = "The previous turn was interrupted before you finished. Check the working tree for the work already done, then continue the task and finish it.";
export function interruptedSession(ctx: RunContext, iterationId: string): { id: string } | { why: string } {
  if (process.env["LOKI_E10_FIX_RESUME"] === "0") return { why: "LOKI_E10_FIX_RESUME=0" };
  if (!keepsSessions(ctx.provider)) return { why: "this agent's sessions end with their process" };
  const id = readSessionId(ctx.repoDir, iterationId);
  return id ? { id } : { why: "no session id recorded" };
}

/** Counterpart of readSessionId: record the session id a finished iteration can be resumed from. A truncated turn is
 *  still resumable (partial work lives in the session). A model_refusal_no_fallback turn is not: the refusal sits in
 *  that session's history, so any stale id is removed and the next iteration starts fresh. Best-effort. */
export function writeSessionId(repoDir: string, iterationId: string, res: { sessionId?: string; refusedNoFallback?: boolean }): void {
  const file = sessionFilePath(repoDir, iterationId);
  try {
    if (res.refusedNoFallback || !res.sessionId) { if (res.refusedNoFallback) for (const f of [file, legacySessionPath(repoDir, iterationId)]) rmSync(f, { force: true }); return; }
    if (readSessionId(repoDir, iterationId) === res.sessionId) return; // idempotent: first frame and stream end write the same id
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ session_id: res.sessionId }));
  } catch { /* best-effort */ }
}

/** MW-2: the new user turn of a resumed round; the session already holds the task, plan and earlier work. */
export function holdoutNote(n: number): string[] { return n > 0 ? [`${n} hidden acceptance check${n === 1 ? "" : "s"} failed. Their content is withheld; re-read the task and make the behavior correct for inputs the visible tests do not cover.`] : []; } // C-C4b: the only form in which a held-out failure reaches a fix brief
/** Both fix briefs end a non-empty failure list with this. */
export const FIX_RUNS_LINE = "After this turn Loki runs the same checks again and compares every failing test with the base commit. Run only the failing check named above until it passes, not the whole suite, and never check out the base commit.";
/** The failure list of both fix briefs; `how[i]` is one extra line under group i. */
export function failureList(groups: { signature: string; count: number; sample: string }[], how: readonly (string | null)[] = []): string[] {
  return groups.map((g, i) => `${i + 1}. (${g.count}x) ${g.signature}\n   sample: ${g.sample}${how[i] ? `\n   ${how[i]}` : ""}`);
}
/** L006: a resumed session still remembers its own test edits, so the brief names the ones the harness restored. */
export function buildFixResumeBrief(groups: { signature: string; count: number; sample: string }[], diffStat: string | null, priorDiagnosis: string | null, holdoutFailed = 0, reverted: string[] = [], hints: string | null = null, how: readonly (string | null)[] = []): string {
  return ["The Fast verify run failed. Fix these grouped failures:", ...failureList(groups, how), ...(groups.length ? [FIX_RUNS_LINE] : []), ...holdoutNote(holdoutFailed),
    ...(reverted.length ? [`The harness restored your edits to these read-only test files after your last turn; they are back to their original content, so do not edit them again: ${[...new Set(reverted)].join(", ")}`] : []), ...(hints ? [hints] : []), `Diff so far:\n${diffStat ?? "(diff stat is not available)"}`, `Your previous diagnosis: ${priorDiagnosis ?? "(none was recorded)"}`].join("\n\n");
}

/** TEN-QUALITY-07: the live diff against the run base, computed fresh each fix round (no stage records one). Stat always; bounded hunks
 *  when `hunks`; untracked files by name (ls-files, no index change). .loki/ excluded. Null when git cannot answer. */
export function currentDiff(repoDir: string, baseSha: string, maxBytes = 6000, hunks = false, skip?: (f: string) => boolean): string | null {
  const ex = [":(exclude).loki", ":(exclude).loki/**"];
  try {
    const parts = [safeGit(repoDir, ["diff", "--stat", baseSha, "--", ".", ...ex]).trimEnd()];
    if (hunks) parts.push(safeGit(repoDir, ["diff", "-U2", baseSha, "--", ".", ...ex]).trimEnd());
    const fresh = safeGit(repoDir, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter((f) => f && f !== ".loki" && !f.startsWith(".loki/") && !skip?.(f));
    if (fresh.length) parts.push(`New untracked files:\n${fresh.join("\n")}`);
    const text = parts.filter(Boolean).join("\n\n") || "(no changes since the run base)";
    if (Buffer.byteLength(text) <= maxBytes) return text;
    const note = "\n[diff truncated at the byte limit]";
    return Buffer.from(text).subarray(0, Math.max(0, maxBytes - Buffer.byteLength(note))).toString("utf8").replace(/�+$/, "") + note;
  } catch { return null; }
}

export interface FixSessionOutcome {
  session: SessionResult;
  mode: string; // "resumed" | "fresh" | "fallback (<reason>)"
  why?: string; // why a flag-on round still started fresh (model changed)
  ids: string[]; // every iteration id this round ran, in order
  sessionId: string | null;
  cacheRead: number;
}

/** Runs one fix round's session. Default: exactly one fresh session. LOKI_E10_FIX_RESUME=1: resume the latest session of the chain (implement, then each fix round)
 *  on the SAME model at the fix effort policy (raising effort over implement's resets the prompt cache); any resume failure starts fresh and records why. */
export async function runFixSession(
  ctx: RunContext, base: Omit<SessionRunOptions, "iterationId" | "brief">, iterationId: string, priorIds: string[],
  chain: { sessionId: string | null; model: string }, actualModel: string, fullBrief: string, resumeBrief: string,
): Promise<FixSessionOutcome> {
  let mode = "fresh", why: string | undefined, resumeId: string | undefined, interrupted = false;
  const own = interruptedSession(ctx, iterationId);
  if ("id" in own) { mode = "resumed (interrupted session)"; resumeId = own.id; interrupted = true; }
  else if (chainEnabled()) {
    if (!keepsSessions(ctx.provider)) mode = "fallback (this agent's sessions end with their process)";
    else if (!chain.sessionId) mode = "fallback (no session id recorded)";
    else if (actualModel !== chain.model) why = `model changed ${chain.model} -> ${actualModel}`; // L1: escalation or downgrade never keeps the old model
    else {
      const last = priorIds.at(-1) ?? (ctx.outputs().implement?.iteration_ids as string[] | undefined)?.at(-1);
      const t = last ? readFirstTurnTokens(ctx.repoDir, last) : null;
      if (t !== null && t > CHAIN_MAX_PROMPT_TOKENS) why = `first turn prompt ${t} tokens above ${CHAIN_MAX_PROMPT_TOKENS}`;
      else { mode = "resumed"; resumeId = chain.sessionId; }
    }
  }
  let iterId = iterationId;
  const ids = [...priorIds, iterId];
  let session = await ctx.sessions.run({ ...base, iterationId: iterId, brief: interrupted ? INTERRUPTED_BRIEF : resumeId ? resumeBrief : fullBrief, ...(resumeId ? { resumeSessionId: resumeId } : {}) });
  if (resumeId && !session.killed && session.exit !== 0 && !loopEnded(session)) { // never blocks: a failed resume reruns fresh with the original brief
    const err = (session as unknown as { stderrTail?: string }).stderrTail ?? "";
    if (interrupted) process.stderr.write(`fix: recorded session ${resumeId} was not resumable, starting a fresh session\n`);
    mode = `fallback (${(/sdk-loop error: ([^\]\n]*)/.exec(err)?.[1] ?? classifyExitCause(session.exit, false)).slice(0, 120)})`;
    iterId = `${iterId}f`; ids.push(iterId);
    session = await ctx.sessions.run({ ...base, iterationId: iterId, brief: fullBrief });
  }
  return { session, mode, ...(why ? { why } : {}), ids, sessionId: readSessionId(ctx.repoDir, iterId), cacheRead: ctx.cost.read(ctx.repoDir, [iterId]).cacheReadTokens };
}
