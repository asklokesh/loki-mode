// MASS-2: `loki issues run` splits a too-large issue into stacked slices instead of skipping it.
//   1. one Opus planning session returns a JSON split (Engine Law L0: the model decides the slices; the harness only
//      checks the schema, refuses cycles and refuses a slice whose dependencies are not on one stack);
//   2. a split has at most maxSlices() slices (LOKI_SPLIT_MAX_SLICES, default 8); slices run in dependency order, those with satisfied dependencies concurrently up to --parallel, each as a normal engine10 run in its own worktree started on its stack parent's
//      run branch (roots on HEAD), with the PR base set to that parent branch. The PR itself is the run's own PR stage;
//   3. a slice that is not VERIFIED or NOT PROVEN with a PR stops its dependents and only its dependents (independent slices still run), which are recorded SKIPPED with the reason;
//   4. renderEpicTree prints the epic as a tree of slice, outcome, PR and cost.
import type { GhIssue } from "./issues_run.ts";
import { exitCodeOf, labelCol, labelWords, partialCostText } from "../engine10/output.ts";
import { label, notCounted, type ProofBlock, type Verified } from "../util/label_gate.ts";
import { sliceHeadLine } from "../util/run_outputs.ts";
import { existsSync, readFileSync } from "node:fs";
import { defaultBudgetsOn, hangSilenceS, noProgressRounds, type SessionRunner } from "../engine10/types.ts";
import { rerunOnQuota, sessionKind, usageLimitOf, usageResetAtMs, type UsageWait, type WaitClock } from "../runner/retry_class.ts";

export interface Slice {
  id: string;
  title: string;
  acceptance: string[];
  depends_on: string[];
  files: string[];
  /** Paths the model listed that were dropped (past the 50-path cap, or too long to be a path); the slice task says how many. */
  files_dropped?: number;
}
export type Decomposition = { ok: true; slices: Slice[]; parent: Record<string, string | null> } | { ok: false; reason: string; over?: number; blocked?: string };

export interface SliceResult {
  id: string;
  title: string;
  parent: string | null;
  outcome: string;
  pr: string | null;
  cost: string;
  branch?: string | null;
  rc?: number; // the slice run's exit code
  usd?: number | null; // the slice run's own unrounded cost; null when it reported none
  reason?: string; // the slice run's own Reason line (a SPEC_CONFLICT's question), when it printed one
  partial?: { usd: number; measured: number; total: number } | null; // usd is null but some sessions priced: the known dollars (splitCost adds them, the slice still counts unmeasured)
  budget?: boolean; // the slice hit its budget (exit 3, or an Outcome: BUDGET_STOP line when LOKI_DURABLE_STATE maps every failure to 20)
  proof?: ProofBlock | null; // the last rule's record in the slice run's receipt (util/label_gate.ts); a VERIFIED slice without one is not counted
  runId?: string; // ONE-PR (issues_combine.ts): the slice run's id (its receipt is kept under <receipts dir>/receipts/<id>), its worktree and task text
  worktree?: string;
  task?: string;
}
/** ONE-PR: what the combine step reports to epicOutcome (issues_combine.ts CombineResult, the fields read here). */
export interface CombinedSummary { pr: string | null; branch: string; verdict: string; commits: { id: string }[]; fallback: { id: string; pr: string | null; reason: string }[]; notProven: string[]; reason?: string }

export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MIN_SLICES = 2;
/** LOKI_SPLIT_MAX_SLICES: the most slices one split may have (default 8; real issues span many services). An invalid or
 *  sub-minimum value keeps the default; a user value is used as given. */
export const DEFAULT_MAX_SLICES = 8;
export function maxSlices(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["LOKI_SPLIT_MAX_SLICES"]);
  return Number.isInteger(n) && n >= MIN_SLICES ? n : DEFAULT_MAX_SLICES;
}

export const oneLine = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

/** The JSON object in the reply: the whole text, else each fenced block from the last one back (a reply log can repeat the split, fl24), else first "{" to last "}". */
export function extractJson(text: string): unknown {
  const tries = [text.trim()];
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  for (const f of fences.reverse()) tries.push(f[1]!.trim());
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      /* next candidate */
    }
  }
  return undefined;
}

const PATH_MAX = 500;
/** A list of strings, repaired instead of refused (FireLater#24: one 520-character criterion threw the whole split away). Each entry goes on one
 *  line; empty, non-string and duplicate entries are dropped. With `merge` (criteria) nothing the model wrote is lost: no entry is shortened, and
 *  entries past `max` are joined into the last one kept. Without it (paths, ids) an entry over PATH_MAX characters cannot be a path and is dropped,
 *  as are entries past `max`. Null only for a non-list. */
export const strList = (v: unknown, max: number, merge = false): string[] | null => {
  if (!Array.isArray(v)) return null;
  const items = [...new Set(v.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "" && (merge || x.length <= PATH_MAX)))];
  if (merge && items.length > max) items.splice(max - 1, items.length, items.slice(max - 1).join("; "));
  return items.slice(0, max);
};

export const NO_JSON_REASON = "no JSON object in the reply";
/** One slice, or one work order's shared fields (plan/orders.ts): the checked object, or why it is refused. */
export function readSlice(r: unknown, at: string, seen: Set<string>): Slice | string {
  if (!r || typeof r !== "object" || Array.isArray(r)) return `${at} is not an object`;
  const o = r as Record<string, unknown>;
  if (typeof o.id !== "string" || !ID_RE.test(o.id)) return `${at}: id must match ${ID_RE.source}`;
  if (seen.has(o.id)) return `duplicate slice id ${o.id}`;
  seen.add(o.id);
  if (typeof o.title !== "string" || !o.title.trim() || o.title.length > 200) return `${o.id}: title must be a non-empty string of at most 200 characters`;
  const acceptance = strList(o.acceptance, 20, true);
  if (!acceptance || acceptance.length === 0) return `${o.id}: acceptance must be a list holding at least one non-empty string`;
  const deps = o.depends_on === undefined ? [] : strList(o.depends_on, Infinity); // every id is checked by the caller: an unknown one is refused, never dropped
  if (!deps) return `${o.id}: depends_on must be a list of slice ids`;
  const files = o.files === undefined ? [] : strList(o.files, 50);
  if (!files) return `${o.id}: files must be a list of paths`;
  const listed = Array.isArray(o.files) ? new Set(o.files.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "")).size : 0;
  const dropped = listed - files.length;
  return { id: o.id, title: oneLine(o.title), acceptance, depends_on: [...new Set(deps)], files, ...(dropped > 0 ? { files_dropped: dropped } : {}) };
}
/** The dependency order that keeps the model's own order wherever it is valid: each step takes the first item whose dependencies are done, so a stack runs
 *  bottom to top before the next root. Whatever is left is on a cycle. Pure. */
export function graphOrder<T extends { id: string; depends_on: readonly string[] }>(items: readonly T[]): { ok: true; order: T[] } | { ok: false; cycle: string[] } {
  const order: T[] = [];
  const done = new Set<string>();
  let rest = [...items];
  while (rest.length) {
    const next = rest.find((s) => s.depends_on.every((d) => done.has(d)));
    if (!next) return { ok: false, cycle: rest.map((s) => s.id) };
    order.push(next);
    done.add(next.id);
    rest = rest.filter((s) => s !== next);
  }
  return { ok: true, order };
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
/** The re-ask sent once for any other refused split: the exact validation error, so the model corrects that one thing. */
export const invalidSplitNote = (reason: string): string =>
  `Your previous split was refused: ${oneLine(reason)}. Fix that and write the corrected JSON object to the file, in the same form.`;

export const epicTag = (n: number): string => (n > 0 ? `#${n}` : "task");
export const PLAN_RULES = [
  "When a criterion changes behavior an existing test asserts (for example replacing ILIKE search with full-text search), search the repository's tests for it, put that test file in the slice's files, and say in the criterion that the test is updated to the new behavior. Never write \"existing tests still pass\" for behavior the slice replaces: the implementer treats an unnamed existing test as read-only and stops on the contradiction.",
  "Never write a criterion that requires a whole test suite, lint or build to pass (for example \"npm run test passes\"): the repository may already have failures the slice did not cause. Write the slice's own checks (named test files, typecheck of its files) and \"no new failures\", because the harness excuses failures already present on the base commit.",
  "Do not edit, create or delete any repository file. You may read the repository to judge scope.",
];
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

/** fl24 (FireLater#24 on v11.139.0): where one decompose session's reply came from. "file": the JSON file the brief names. "log": no file, so the
 *  session's whole iteration log (the 4096-character summary tail had cut an 11 KB split in two, which read as "no JSON object in the reply").
 *  "summary": only that tail. "none": no file and no text at all (a transport failure, or a denied write with nothing printed). */
export type DecomposeSource = "file" | "log" | "summary" | "none";
export interface DecomposeOutcome { source: DecomposeSource; exit: number | null; killed: boolean; bytes: number; usd: number | null; kind?: string | null }
/** The reply text of one decompose session: the output file when it holds text, else the full iteration log, else the summary tail. */
export function decomposeReply(outPath: string, logPath: string, summary: string | undefined): { text: string; source: DecomposeSource } {
  const read = (p: string): string => { try { return existsSync(p) ? readFileSync(p, "utf8") : ""; } catch { return ""; } };
  const file = read(outPath); if (file.trim()) return { text: file, source: "file" };
  const log = read(logPath); if (log.trim()) return { text: log, source: "log" };
  return summary?.trim() ? { text: summary, source: "summary" } : { text: "", source: "none" };
}
/** The raw outcome of the last decompose session, recorded beside its output file as <out>.outcome.json; splitWithReask reads it through `lastOutcome`. */
let lastDecompose: DecomposeOutcome | null = null;
export const lastOutcome = (): DecomposeOutcome | null => lastDecompose;
export const clearOutcome = (): void => { lastDecompose = null; };

/** A planning session that could not answer for a reason outside the plan: a usage limit, exhausted credit or a failed login. */
export const BLOCKED_KINDS = new Set(["usage_limit", "quota_exhausted", "auth"]);
export interface PlanAsk { repoDir: string; lokiDir: string; provider: string; issue: GhIssue; brief: (outPath: string) => string; signal: AbortSignal; untilMs: number; env: NodeJS.ProcessEnv; onCost?: ((usd: number | null) => void) | undefined; sessions?: SessionRunner | undefined; clock?: WaitClock | undefined; onWait?: ((line: string) => void) | undefined }
/** One Opus planning session through the engine's own session runner and the engine's own quota wait (rerunOnQuota, the same call machine.ts
 *  makes for every session): exhausted credit is waited out up to `untilMs`, and the session's failure class is kept, so a caller can tell
 *  "the planner could not answer now" from "the planner answered badly". The session has no time limit unless budgets are on
 *  (defaultBudgetsOn restores the old 600 s). */
export async function planSession(a: PlanAsk): Promise<{ text: string; kind: string | null; limit: { line: string; resets: string | null } | null }> {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { envOverride } = await import("../runner/router/policy.ts");
  const dir = join(a.lokiDir, "issues-run", "decompose");
  mkdirSync(dir, { recursive: true });
  const stamp = Date.now(), outPath = join(dir, `issue-${a.issue.number}-${stamp}.json`), iterationId = `issues-decompose-${a.issue.number}-${stamp}`;
  let usd: number | null = null;
  const runner = a.sessions ?? (await import("../engine10/session.ts")).createSessionRunner({ provider: a.provider, lokiRoot: a.lokiDir, emit: (type, _stage, data) => { if (type === "cost" && typeof data.usd === "number") usd = (usd ?? 0) + data.usd; } });
  const opts = {
    stage: "plan" as const,
    brief: a.brief(outPath),
    tier: "planning" as const,
    iterationId,
    limitS: defaultBudgetsOn(a.env) ? 600 : Infinity,
    signal: a.signal,
    cwd: a.repoDir,
    // fl24: the brief names this one file under .loki/; unnamed, the engine10 .loki/ run-state deny (v11.137.0) refused the Write and every split since fell back to the reply.
    outputs: [outPath],
    // Opus decides the split (claude only, never over the user's own model override), like the routed plan stage.
    ...(a.provider === "claude" && envOverride(a.env) === null ? { model: "opus" } : {}),
  };
  // With no deadline a plan usage limit is waited out too, as an uncapped run does (engine10/machine.ts usageWait): the planner asks again after the reset.
  const usage: UsageWait<Awaited<ReturnType<typeof runner.run>>> = {
    limitOf: (x) => usageLimitOf(x), resetAtMs: (x, now) => usageResetAtMs(x, now), rerun: () => runner.run(opts), beatMs: 300_000, pastResetLimit: noProgressRounds(a.env),
    onWait: (w) => a.onWait?.(`the provider's usage limit was reached (${w.line}); planning goes on by itself ${w.resetAtMs === null ? "once it answers again" : `after ${new Date(w.resetAtMs).toISOString()}`}`),
  };
  const r = await rerunOnQuota(() => runner.run(opts), sessionKind, a.clock ?? { now: () => Date.now() }, a.signal, a.untilMs, undefined, Number.isFinite(a.untilMs) ? undefined : usage);
  a.onCost?.(usd);
  const kind = r.exit === 0 ? null : sessionKind(r);
  const got = decomposeReply(outPath, join(a.repoDir, ".loki", `iteration-${iterationId}.log`), r.summary); // session.ts writes the log under its cwd's .loki/
  lastDecompose = { source: got.source, exit: r.exit, killed: r.killed === true, bytes: got.text.length, usd, kind };
  try { writeFileSync(`${outPath}.outcome.json`, JSON.stringify(lastDecompose) + "\n"); } catch { /* evidence only */ }
  return { text: got.text, kind, limit: kind === "usage_limit" ? usageLimitOf(r) : null };
}

/** One Opus planning session for a split; returns the JSON text it wrote (or its reply). `onCost` gets each decompose session's cost (null when
 *  unmeasured), so the split's cost line counts the planning sessions too. Exhausted credit is waited out as long as an engine session with no
 *  cap waits (hangSilenceS); a session that still could not answer records its class in lastOutcome().kind. */
export function makeSessionDecompose(repoDir: string, lokiDir: string, provider: string, onCost?: (usd: number | null) => void): (slug: string, issue: GhIssue, triageReason: string, note?: string) => Promise<string> {
  return async (slug, issue, triageReason, note) =>
    (await planSession({ repoDir, lokiDir, provider, issue, brief: (out) => decomposeBrief(slug, issue, triageReason, out, note), signal: new AbortController().signal, untilMs: Date.now() + hangSilenceS() * 1000, env: process.env, onCost })).text;
}

/** The one cost sum of a split: slices that ran (a SKIPPED slice never did) plus the planning sessions, from unrounded figures. `parts` counts
 *  every figure that should exist, `measured` those that do; a slice priced for some sessions only adds its known dollars to usd but stays unmeasured; usd is null when none does, never $0.00 for an unknown. */
export function splitCost(rows: readonly SliceResult[], planUsd: readonly (number | null)[] = []): { usd: number | null; measured: number; parts: number; slices: number; planning: number } {
  const ran = rows.filter((r) => r.cost !== "-"), figures = [...ran.map((r) => (typeof r.usd === "number" ? r.usd : null)), ...planUsd];
  const known = figures.filter((u): u is number => u !== null);
  const part = ran.filter((r) => typeof r.usd !== "number" && r.partial).reduce((a, r) => a + (r.partial?.usd ?? 0), 0), any = known.length > 0 || ran.some((r) => typeof r.usd !== "number" && r.partial);
  return { usd: any ? known.reduce((a, u) => a + u, 0) + part : null, measured: known.length, parts: figures.length, slices: ran.length, planning: planUsd.length };
}
/** The cost text shared by the epic tree footer and the Cost line. */
export function splitCostText(c: ReturnType<typeof splitCost>): string {
  const what = `${c.slices} slice run${c.slices === 1 ? "" : "s"}${c.planning ? ` + ${c.planning} planning session${c.planning === 1 ? "" : "s"}` : ""}`;
  return c.usd === null ? `not measured (${what})` : c.measured < c.parts ? `partial: $${c.usd.toFixed(2)} for ${c.measured} of ${c.parts} (${what})` : `$${c.usd.toFixed(2)} (${what})`;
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
/** D48: at most `room` PR lines (the default output stays within 8 lines); past it the last line counts the rest, which the epic tree above lists. The first line is always a URL, so `loki backlog` still reads it. */
export function prLines(urls: readonly string[], room: number): string[] {
  const r = Math.max(1, room);
  if (urls.length <= r) return urls.map((u) => `${labelCol("PR")}${u}`);
  return [...urls.slice(0, r - 1).map((u) => `${labelCol("PR")}${u}`), `${labelCol("PR")}(+${urls.length - r + 1} more, one per slice; listed in the epic tree above)`];
}
