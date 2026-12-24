// MASS-2: `loki issues run` splits a too-large issue into stacked slices instead of skipping it.
//   1. one Opus planning session returns a JSON split (Engine Law L0: the model decides the slices; the harness only
//      checks the schema, refuses cycles and refuses a slice whose dependencies are not on one stack);
//   2. a split has at most maxSlices() slices (LOKI_SPLIT_MAX_SLICES, default 8); slices run in dependency order, those with satisfied dependencies concurrently up to --parallel, each as a normal engine10 run in its own worktree started on its stack parent's
//      run branch (roots on HEAD), with the PR base set to that parent branch. The PR itself is the run's own PR stage;
//   3. a slice that is not VERIFIED or NOT PROVEN with a PR stops its dependents and only its dependents (independent slices still run), which are recorded SKIPPED with the reason;
//   4. renderEpicTree prints the epic as a tree of slice, outcome, PR and cost.
import { extractJson, graphOrder, ID_RE, NO_JSON_REASON, oneLine, readSlice, strList, type Slice } from "../plan/orders.ts";
import { BLOCKED_KINDS, clearOutcome, decomposeReply, invalidSplitNote, lastOutcome, PLAN_RULES, planSession, type DecomposeOutcome, type DecomposeSource, type PlanAsk } from "../plan/planner.ts";
import { prLines, splitCost, splitCostText, type SliceResult } from "../plan/ledger.ts";
// The names that moved to plan/ are handed on, so a caller of this file keeps its import line.
export { extractJson, graphOrder, ID_RE, NO_JSON_REASON, oneLine, readSlice, strList, type Slice } from "../plan/orders.ts";
export { BLOCKED_KINDS, clearOutcome, decomposeReply, invalidSplitNote, lastOutcome, PLAN_RULES, planSession, type DecomposeOutcome, type DecomposeSource, type PlanAsk } from "../plan/planner.ts";
export { prLines, splitCost, splitCostText, type SliceResult } from "../plan/ledger.ts";
import type { GhIssue } from "./issues_run.ts";
import { exitCodeOf, labelCol, labelWords, partialCostText } from "../engine10/output.ts";
import { label, notCounted, type ProofBlock, type Verified } from "../util/label_gate.ts";
import { sliceHeadLine } from "../util/run_outputs.ts";
import { hangSilenceS } from "../engine10/types.ts";

export type Decomposition = { ok: true; slices: Slice[]; parent: Record<string, string | null> } | { ok: false; reason: string; over?: number; blocked?: string };

/** ONE-PR: what the combine step reports to epicOutcome (issues_combine.ts CombineResult, the fields read here). */
export interface CombinedSummary { pr: string | null; branch: string; verdict: string; commits: { id: string }[]; fallback: { id: string; pr: string | null; reason: string }[]; notProven: string[]; reason?: string }

const MIN_SLICES = 2;
/** LOKI_SPLIT_MAX_SLICES: the most slices one split may have (default 8; real issues span many services). An invalid or
 *  sub-minimum value keeps the default; a user value is used as given. */
export const DEFAULT_MAX_SLICES = 8;
export function maxSlices(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["LOKI_SPLIT_MAX_SLICES"]);
  return Number.isInteger(n) && n >= MIN_SLICES ? n : DEFAULT_MAX_SLICES;
}

/** Validate the model's split and order it. List fields are repaired (strList); a slice is never invented, merged or renamed. */
export function parseDecomposition(text: string, env: NodeJS.ProcessEnv = process.env): Decomposition {
  const MAX_SLICES = maxSlices(env);
  const j = extractJson(text);
  if (j === undefined || j === null || typeof j !== "object" || Array.isArray(j)) return { ok: false, reason: NO_JSON_REASON };
  const raw = (j as { slices?: unknown }).slices;
  if (!Array.isArray(raw)) return { ok: false, reason: 'the JSON has no "slices" array' };
  if (raw.length < MIN_SLICES) return { ok: false, reason: `a split needs at least ${MIN_SLICES} slices, got ${raw.length}` };
  if (raw.length > MAX_SLICES) return { ok: false, reason: `a split may have at most ${MAX_SLICES} slices, got ${raw.length}`, over: raw.length };
  const slices: Slice[] = [];
  const seen = new Set<string>();
  for (const [k, r] of raw.entries()) {
    const one = readSlice(r, `slice ${k + 1}`, seen);
    if (typeof one === "string") return { ok: false, reason: one };
    slices.push(one);
  }
  for (const s of slices) for (const d of s.depends_on) if (!seen.has(d)) return { ok: false, reason: `${s.id} depends on unknown slice ${d}` };

  const g = graphOrder(slices);
  if (!g.ok) return { ok: false, reason: `dependency cycle among ${g.cycle.join(", ")}` };
  const order = g.order;

  // A stacked PR has one base: the dependency that already contains every other dependency.
  const ancestors = new Map<string, Set<string>>();
  for (const s of order) {
    const a = new Set<string>();
    for (const d of s.depends_on) {
      a.add(d);
      for (const x of ancestors.get(d)!) a.add(x);
    }
    ancestors.set(s.id, a);
  }
  const parent: Record<string, string | null> = {};
  for (const s of order) {
    if (s.depends_on.length === 0) {
      parent[s.id] = null;
      continue;
    }
    const top = s.depends_on.find((d) => s.depends_on.every((o) => o === d || ancestors.get(d)!.has(o)));
    if (!top) return { ok: false, reason: `${s.id} depends on ${s.depends_on.join(" and ")}, which are not on one stack; a stacked PR has one base` };
    parent[s.id] = top;
  }
  return { ok: true, slices: order, parent };
}

/** The re-ask sent once when a split came back over the cap: names the cap and the count it got. */
export const overCapNote = (got: number, env: NodeJS.ProcessEnv = process.env): string =>
  `Your previous split had ${got} slices but the limit is ${maxSlices(env)}. Merge related slices so the plan has at most ${maxSlices(env)}, and write the corrected JSON object to the file.`;
export const epicTag = (n: number): string => (n > 0 ? `#${n}` : "task");
export function decomposeBrief(slug: string, i: GhIssue, triageReason: string, outPath: string, note = "", env: NodeJS.ProcessEnv = process.env): string {
  const MAX_SLICES = maxSlices(env);
  return [
    i.number > 0 ? "You are planning how an autonomous coding agent should deliver one GitHub issue that is too large for a single pull request." : "You are planning how an autonomous coding agent should deliver one task that holds several independent deliverables, too large for a single build session.",
    `A triage pass judged it too large: ${oneLine(triageReason)}`,
    "Split it into an ordered list of independently verifiable, PR-sized slices. Each slice becomes one pull request, opened as a stack:",
    "a slice that depends on another is built on top of that slice's branch.",
    `Use at most ${MAX_SLICES} slices, and fewer when the issue allows. Prefer independent slices (empty depends_on) that can be built at the same time over a chain: add a dependency only when a slice cannot be built without the other's code. A long serial chain is a failure of the plan, because one failed slice skips everything after it.`,
    "Give a slice several dependencies only when they are already on one chain.",
    ...PLAN_RULES,
    `Write exactly one JSON object to the file ${outPath} and nothing else to that file, in this form:`,
    '{"slices":[{"id":"s1","title":"<short title>","acceptance":["<checkable criterion>"],"depends_on":[],"files":["<path if known>"]}]}',
    `Rules: ${MIN_SLICES}-${MAX_SLICES} slices; id matches ${ID_RE.source}; depends_on lists slice ids; no cycles; files may be empty.`,
    "",
    i.number > 0 ? `Issue ${slug}#${i.number}: ${i.title}` : `Task: ${i.title}`,
    i.labels.length ? `Labels: ${i.labels.join(", ")}` : "",
    "",
    i.body.slice(0, 12000),
    ...(note ? ["", note] : []),
  ].join("\n");
}

/** The text of one slice's engine10 run: one paragraph per field, no list or heading lines, so it stays one run. */
export function sliceTask(slug: string, epic: GhIssue, s: Slice, index: number, total: number, parent: string | null): string {
  return [
    sliceHeadLine(s.id, total, slug, epic.number, s.title),
    (epic.number > 0 ? `This is slice ${index + 1} of a larger issue that was split into ${total} pull requests. Implement only this slice.` : `This is part ${index + 1} of a larger task that was split into ${total} ordered parts. Implement only this part.`) +
      (parent ? ` The branch already contains ${epic.number > 0 ? "slice" : "part"} ${parent} and everything it depends on.` : ""),
    `Acceptance criteria: ${s.acceptance.map((a, k) => `(${k + 1}) ${a}`).join("; ")}`,
    s.files.length ? `Likely files: ${s.files.join(", ")}` : "",
    s.files_dropped ? `${s.files_dropped} more ${s.files_dropped === 1 ? "path was" : "paths were"} listed for this slice and dropped (past the 50-path cap, or too long to be a path); find the rest from the criteria.` : "",
    epic.number > 0 ? `Parent issue: ${oneLine(epic.title)}` : `Whole task: ${oneLine(epic.title)}`,
  ].filter(Boolean).join("\n\n");
}

export function planComment(triageReason: string, slices: readonly Slice[]): string {
  return [
    `Loki triage: too-large (${oneLine(triageReason)}). Loki split it into ${slices.length} stacked pull requests, run in this order:`,
    "",
    ...slices.map((s, k) => `${k + 1}. ${s.id}: ${s.title}${s.depends_on.length ? ` (after ${s.depends_on.join(", ")})` : ""}`),
  ].join("\n");
}

/** A slice may carry dependents only when it produced a pushed branch with a PR (a kept run branch when the epic runs without PRs) and its outcome is VERIFIED, NOT PROVEN, ALREADY_SATISFIED or COMPLETED. A SPEC_CONFLICT, FAILED, BLOCKED, BUDGET_STOP or SKIPPED slice never carries dependents, even with a kept branch (--no-pr). */
export const stacksOn = (r: SliceResult | undefined, needPr = true): boolean => !!r && (!needPr || !!r.pr) && !!r.branch && /^(VERIFIED|NOT_PROVEN|ALREADY_SATISFIED|COMPLETED)\b/.test(r.outcome);

/** Run one epic's slices: every slice whose dependencies are satisfied starts at once, up to `parallel` at a time, so independent roots never wait on each other. runSlice gets the parent's run branch (null for a root). */
export async function runEpicSlices(
  d: Extract<Decomposition, { ok: true }>,
  runSlice: (s: Slice, index: number, baseBranch: string | null) => Promise<SliceResult>,
  onSkip: (r: SliceResult) => void,
  parallel = 1,
  onProgress: (p: EpicProgress) => void = () => {},
  needPr = true,
): Promise<SliceResult[]> {
  const results = new Map<string, SliceResult>();
  const running = new Map<string, Promise<void>>();
  const pending = new Set(d.slices.map((s) => s.id));
  const total = d.slices.length;
  const progress = (): void => onProgress({ done: results.size, running: running.size, waiting: pending.size, total });
  while (pending.size > 0 || running.size > 0) {
    for (const [k, s] of d.slices.entries()) {
      if (!pending.has(s.id) || running.size >= Math.max(1, parallel)) continue;
      if (!s.depends_on.every((dep) => results.has(dep))) continue;
      pending.delete(s.id);
      const bad = s.depends_on.find((dep) => !stacksOn(results.get(dep), needPr));
      if (bad) {
        const why = results.get(bad)!.outcome.split(/[ ,(]/)[0];
        const r: SliceResult = { id: s.id, title: s.title, parent: d.parent[s.id] ?? null, outcome: `SKIPPED (depends on ${bad}, which was ${why})`, pr: null, cost: "-" };
        results.set(s.id, r);
        onSkip(r);
        continue;
      }
      const p = d.parent[s.id] ?? null;
      const base = p ? results.get(p)!.branch! : null;
      const job = runSlice(s, k, base).then((r) => { results.set(s.id, r); running.delete(s.id); progress(); });
      running.set(s.id, job);
      progress();
    }
    if (running.size > 0) await Promise.race(running.values());
    else if (pending.size > 0 && ![...pending].some((id) => d.slices.find((x) => x.id === id)!.depends_on.every((dep) => results.has(dep)))) break;
  }
  return d.slices.map((s) => results.get(s.id)!);
}

export interface EpicProgress { done: number; running: number; waiting: number; total: number }
/** One line for the terminal while an epic's slices run. */
export const progressLine = (n: number, p: EpicProgress): string => `${n > 0 ? `#${n} epic` : "split task"}: ${p.done}/${p.total} ${n > 0 ? "slices" : "parts"} done, ${p.running} running, ${p.waiting} waiting`;

export function renderEpicTree(n: number, title: string, rows: readonly SliceResult[]): string {
  const L = [`### ${n > 0 ? `#${n} ` : ""}${oneLine(title)}`, ""];
  const kids = new Map<string | null, SliceResult[]>();
  for (const r of rows) kids.set(r.parent, [...(kids.get(r.parent) ?? []), r]);
  const walk = (p: string | null, lvl: number): void => {
    for (const r of kids.get(p) ?? []) {
      L.push(`${"  ".repeat(lvl)}- ${r.id} ${r.title}: ${labelWords(r.outcome)}, ${r.pr ?? "no PR"}, ${r.cost}`);
      walk(r.id, lvl + 1);
    }
  };
  walk(null, 0);
  return L.join("\n") + "\n";
}

/** One Opus planning session for a split; returns the JSON text it wrote (or its reply). `onCost` gets each decompose session's cost (null when
 *  unmeasured), so the split's cost line counts the planning sessions too. Exhausted credit is waited out as long as an engine session with no
 *  cap waits (hangSilenceS); a session that still could not answer records its class in lastOutcome().kind. */
export function makeSessionDecompose(repoDir: string, lokiDir: string, provider: string, onCost?: (usd: number | null) => void): (slug: string, issue: GhIssue, triageReason: string, note?: string) => Promise<string> {
  return async (slug, issue, triageReason, note) =>
    (await planSession({ repoDir, lokiDir, provider, issue, brief: (out) => decomposeBrief(slug, issue, triageReason, out, note), signal: new AbortController().signal, untilMs: Date.now() + hangSilenceS() * 1000, env: process.env, onCost })).text;
}

/** The whole split issue as one run. FAILED (exit 1) when a slice really failed (not VERIFIED, NOT PROVEN, SKIPPED or SPEC_CONFLICT, and not a budget stop),
 *  else BUDGET_STOP (exit 3) when a slice hit its budget, else NOT PROVEN (exit 6) when any slice is NOT PROVEN, or when a slice stopped on its own
 *  SPEC_CONFLICT (a human answer is awaited, nothing crashed) while at least one other slice opened a PR; a SPEC_CONFLICT split with no PR at all
 *  stays FAILED; else VERIFIED (0). Exit codes go through exitCodeOf, so LOKI_DURABLE_STATE applies as on any run. One PR line per slice PR, one
 *  Cost line (splitCost). Printed in the engine's summary wording, so `loki backlog` parses it like any run: it counts a NOT PROVEN with a PR as done
 *  and adds the cost to its day ledger. */
export function epicOutcome(rows: readonly SliceResult[], planUsd: readonly (number | null)[] = [], env: NodeJS.ProcessEnv = process.env, combined?: CombinedSummary): { outcome: Verified | "NOT_PROVEN" | "FAILED" | "BUDGET_STOP"; rc: number; lines: string } {
  const isBudget = (r: SliceResult): boolean => r.budget === true || /^BUDGET_STOP/.test(r.outcome), isConflict = (r: SliceResult): boolean => /^SPEC_CONFLICT\b/.test(r.outcome);
  const prs = rows.filter((r) => r.pr).length, failed = rows.find((r) => !isBudget(r) && !isConflict(r) && !/^(VERIFIED|NOT_PROVEN|SKIPPED)/.test(r.outcome)), budget = rows.find(isBudget), stopped = rows.find(isConflict);
  // FireLater#24: a slice that stopped on its own SPEC_CONFLICT is waiting for an answer, not a crash; with a PR already open the split is NOT PROVEN. No PR at all keeps FAILED.
  const v0 = failed ? "FAILED" : budget ? "BUDGET_STOP" : stopped ? (prs > 0 ? "NOT_PROVEN" : "FAILED") : rows.some((r) => /^NOT_PROVEN/.test(r.outcome)) ? "NOT_PROVEN" : "VERIFIED";
  // ONE-PR: the combined tree can only lower the verdict (a sealed Wall red on the combined tree, or no combined receipt)
  const lowered = v0 === "VERIFIED" && !!combined?.pr && combined.verdict !== "VERIFIED", ran = rows.filter((r) => /^VERIFIED/.test(r.outcome)), outcome = label(lowered ? "NOT_PROVEN" : v0, { children: ran.map((r) => r.proof ?? null) });
  const off = v0 === "VERIFIED" && !lowered && outcome !== "VERIFIED" ? ran.find((r) => notCounted({ verdict: "VERIFIED", proof: r.proof }) !== null) : undefined; // FALSE-VERIFIED: the slice said VERIFIED and its receipt holds no check that stands
  const why = failed ?? budget ?? stopped ?? rows.find((r) => /^NOT_PROVEN/.test(r.outcome));
  // FireLater#21: a FAILED or budget-stopped split still says what it delivered, and where the stopped slice's change is, so 3 open PRs never read as nothing done.
  const kept = why && !why.pr && why.branch ? `; ${why.id}'s change is on branch ${why.branch}` : "", got = (outcome === "FAILED" || outcome === "BUDGET_STOP" || (outcome === "NOT_PROVEN" && why === stopped)) && prs > 0 ? ` (${prs} of ${rows.length} slices opened a PR${kept})` : "";
  const answer = outcome === "NOT_PROVEN" && why === stopped && why?.reason ? ` (needs an answer: ${oneLine(why.reason.replace(/^spec conflict:\s*/i, "")).slice(0, 160)})` : "";
  // ONE-PR: one PR line per distinct PR (the combined one first), so a combined split prints one PR line for the issue, plus one per fallback slice
  const urls = [...new Set([...(combined?.pr ? [combined.pr] : []), ...rows.filter((r) => r.pr).map((r) => r.pr!)])];
  const reason = why && outcome !== "VERIFIED" ? `slice ${why.id}: ${labelWords(oneLine(why.outcome))}${answer}${got}` : lowered ? oneLine(combined!.notProven[0] ?? `combined: verdict ${combined!.verdict}`) : off ? `slice ${off.id}: not counted: ${oneLine(notCounted({ verdict: "VERIFIED", proof: off.proof }) ?? "")}` : outcome !== v0 ? "no slice is VERIFIED" : null;
  const lines = [`${labelCol("Outcome")}${labelWords(outcome)}`, ...(reason ? [`${labelCol("Reason")}${reason}`] : []),
    ...prLines(urls, 8 - 2 - (reason ? 1 : 0) - (combined ? 1 : 0)), ...(combined ? [`${labelCol("Combined")}${combinedText(combined)}`] : []), `${labelCol("Cost")}${splitCostText(splitCost(rows, planUsd))}`];
  return { outcome, rc: exitCodeOf(outcome, env), lines: `${lines.join("\n")}\n` };
}
/** ONE-PR: the one Combined line: how many slices the issue's PR holds, and why any slice fell back to its own PR. */
export function combinedText(c: CombinedSummary): string {
  const k = c.commits.length, fb = c.fallback.length;
  if (!c.pr) return `no combined PR: ${oneLine(c.reason ?? "nothing to combine").slice(0, 200)}`;
  const head = `${k} slice${k === 1 ? "" : "s"} in one PR on ${c.branch}`;
  if (fb === 0) return head;
  const reasons = [...new Set(c.fallback.map((f) => oneLine(f.reason)))];
  return `${head}; ${c.fallback.map((f) => f.id).join(", ")} opened ${fb === 1 ? "its own PR" : "their own PRs"}: ${reasons.join("; ").slice(0, 200)}`;
}
