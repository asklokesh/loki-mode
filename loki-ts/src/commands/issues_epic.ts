// MASS-2: `loki issues run` splits a too-large issue into stacked slices instead of skipping it.
//   1. one Opus planning session returns a JSON split (Engine Law L0: the model decides the slices; the harness only
//      checks the schema, refuses cycles and refuses a slice whose dependencies are not on one stack);
//   2. a split has at most maxSlices() slices (LOKI_SPLIT_MAX_SLICES, default 8); slices run in dependency order, those with satisfied dependencies concurrently up to --parallel, each as a normal engine10 run in its own worktree started on its stack parent's
//      run branch (roots on HEAD), with the PR base set to that parent branch. The PR itself is the run's own PR stage;
//   3. a slice that is not VERIFIED or PARTIAL with a PR stops its dependents and only its dependents (independent slices still run), which are recorded SKIPPED with the reason;
//   4. renderEpicTree prints the epic as a tree of slice, outcome, PR and cost.
import { isPhase, PHASES, type Phase } from "../knowledge/change_order.ts";
import type { GhIssue } from "./issues_run.ts";
import { exitCodeOf, labelCol, partialCostText } from "../engine10/output.ts";
import { sliceHeadLine } from "../util/run_outputs.ts";
import { existsSync, readFileSync } from "node:fs";
import { defaultBudgetsOn, hangSilenceS, type SessionRunner } from "../engine10/types.ts";
import { rerunOnQuota, sessionKind, usageLimitOf, type WaitClock } from "../runner/retry_class.ts";

export interface Slice {
  id: string;
  title: string;
  acceptance: string[];
  depends_on: string[];
  files: string[];
  /** Paths the model listed that were dropped (past the 50-path cap, or too long to be a path); the slice task says how many. */
  files_dropped?: number;
  /** Program mode: the goal line ids (from the program record) this part proves, and the earlier part it re-scopes. */
  lines?: string[];
  supersedes?: string;
  /** Program mode: the old-behaviour test files this (characterization) part writes; sealed once the part is done and landed. */
  seals?: string[];
  /** Program mode, several repositories (fleet lane 10): the repository this part changes (a name; absent: the home repository), and the repositories
   *  its acceptance needs built together (its lines are proven only with their final trees side by side). */
  repo?: string;
  needs?: string[];
  /** Program mode, a change of an interface other repositories use: which step of the change order this part is (knowledge/change_order.ts). */
  phase?: Phase;
}
/** Program mode: a goal line the planner dropped, with its written reason. */
export interface DroppedLine { line: string; reason: string }

/** Program mode: an inventoried file left out of the account, with its written reason. */
export interface ExcludedFile { file: string; reason: string }
/** Program mode extras (wave 1 may carry inventory and goal_lines; any wave may carry exclude). */
export interface ProgramExtras { inventory?: string[]; goal_lines?: string[]; exclude?: ExcludedFile[] }
export type Decomposition = ({ ok: true; slices: Slice[]; parent: Record<string, string | null>; complete?: true; account?: string; dropped?: DroppedLine[] } & ProgramExtras) | { ok: false; reason: string; over?: number; blocked?: string };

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
  runId?: string; // ONE-PR (issues_combine.ts): the slice run's id (its receipt is kept under <receipts dir>/receipts/<id>), its worktree and task text
  worktree?: string;
  task?: string;
}
/** ONE-PR: what the combine step reports to epicOutcome (issues_combine.ts CombineResult, the fields read here). */
export interface CombinedSummary { pr: string | null; branch: string; verdict: string; commits: { id: string }[]; fallback: { id: string; pr: string | null; reason: string }[]; notProven: string[]; reason?: string }

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MIN_SLICES = 2;
/** LOKI_SPLIT_MAX_SLICES: the most slices one split (or one program wave) may have (default 8; real issues span many services). An invalid or
 *  sub-minimum value keeps the default; a user value is used as given. */
export const DEFAULT_MAX_SLICES = 8;
export function maxSlices(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["LOKI_SPLIT_MAX_SLICES"]);
  return Number.isInteger(n) && n >= MIN_SLICES ? n : DEFAULT_MAX_SLICES;
}

const oneLine = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

/** The JSON object in the reply: the whole text, else each fenced block from the last one back (a reply log can repeat the split, fl24), else first "{" to last "}". */
function extractJson(text: string): unknown {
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
const strList = (v: unknown, max: number, merge = false): string[] | null => {
  if (!Array.isArray(v)) return null;
  const items = [...new Set(v.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "" && (merge || x.length <= PATH_MAX)))];
  if (merge && items.length > max) items.splice(max - 1, items.length, items.slice(max - 1).join("; "));
  return items.slice(0, max);
};

export const NO_JSON_REASON = "no JSON object in the reply";
/** Validate the model's split and order it. List fields are repaired (strList); a slice is never invented, merged or renamed. Program mode
 *  (`opt.program`): a wave may hold one part; {complete:true, slices:[], account} is the planner's answer that nothing is left to build; a part
 *  may name the goal lines it proves (lines) and the earlier part it re-scopes (supersedes); a dropped goal line needs a written reason. */
export function parseDecomposition(text: string, env: NodeJS.ProcessEnv = process.env, opt: { program?: boolean } = {}): Decomposition {
  const MAX_SLICES = maxSlices(env), program = opt.program === true, MIN = program ? 1 : MIN_SLICES;
  const j = extractJson(text);
  if (j === undefined || j === null || typeof j !== "object" || Array.isArray(j)) return { ok: false, reason: NO_JSON_REASON };
  const raw = (j as { slices?: unknown }).slices;
  const dropped: DroppedLine[] = [];
  let extras: ProgramExtras = {};
  if (program) {
    const dr = (j as { dropped?: unknown }).dropped;
    if (dr !== undefined && !Array.isArray(dr)) return { ok: false, reason: '"dropped" must be a list of {"line","reason"}' };
    for (const x of (dr ?? []) as unknown[]) {
      const d = x as { line?: unknown; reason?: unknown } | null;
      if (!d || typeof d.line !== "string" || !d.line.trim()) return { ok: false, reason: 'each "dropped" entry names a goal line id in "line"' };
      if (typeof d.reason !== "string" || !d.reason.trim()) return { ok: false, reason: `dropping goal line ${oneLine(d.line)} needs a written reason` };
      dropped.push({ line: oneLine(d.line), reason: oneLine(d.reason) });
    }
    const inv = (j as { inventory?: unknown }).inventory, gl = (j as { goal_lines?: unknown }).goal_lines, ex = (j as { exclude?: unknown }).exclude;
    if (inv !== undefined && strList(inv, Infinity) === null) return { ok: false, reason: '"inventory" must be a list of path patterns' };
    if (gl !== undefined && strList(gl, Infinity, true) === null) return { ok: false, reason: '"goal_lines" must be a list of goal lines' };
    if (ex !== undefined && !Array.isArray(ex)) return { ok: false, reason: '"exclude" must be a list of {"file","reason"}' };
    const exclude: ExcludedFile[] = [];
    for (const x of (ex ?? []) as unknown[]) {
      const e = x as { file?: unknown; reason?: unknown } | null;
      if (!e || typeof e.file !== "string" || !e.file.trim()) return { ok: false, reason: 'each "exclude" entry names an inventoried file in "file"' };
      if (typeof e.reason !== "string" || !e.reason.trim()) return { ok: false, reason: `excluding ${oneLine(e.file)} needs a written reason` };
      exclude.push({ file: oneLine(e.file), reason: oneLine(e.reason) });
    }
    extras = { ...(inv !== undefined && strList(inv, Infinity)!.length ? { inventory: strList(inv, Infinity)! } : {}), ...(gl !== undefined && strList(gl, Infinity, true)!.length ? { goal_lines: strList(gl, Infinity, true)! } : {}), ...(exclude.length ? { exclude } : {}) };
    if ((j as { complete?: unknown }).complete === true) {
      if (raw !== undefined && !(Array.isArray(raw) && raw.length === 0)) return { ok: false, reason: 'a complete answer has "slices": []' };
      const account = (j as { account?: unknown }).account;
      if (typeof account !== "string" || !account.trim()) return { ok: false, reason: 'a complete answer needs an "account" of what was delivered and what was not' };
      return { ok: true, slices: [], parent: {}, complete: true, account: account.trim(), dropped, ...extras };
    }
  }
  if (!Array.isArray(raw)) return { ok: false, reason: 'the JSON has no "slices" array' };
  if (raw.length < MIN) return { ok: false, reason: program ? 'a wave needs at least 1 part, or {"complete":true,"slices":[],"account":"..."}' : `a split needs at least ${MIN_SLICES} slices, got ${raw.length}` };
  if (raw.length > MAX_SLICES) return { ok: false, reason: `a split may have at most ${MAX_SLICES} slices, got ${raw.length}`, over: raw.length };
  const slices: Slice[] = [];
  const seen = new Set<string>();
  for (const [k, r] of raw.entries()) {
    const at = `slice ${k + 1}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: `${at} is not an object` };
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !ID_RE.test(o.id)) return { ok: false, reason: `${at}: id must match ${ID_RE.source}` };
    if (seen.has(o.id)) return { ok: false, reason: `duplicate slice id ${o.id}` };
    seen.add(o.id);
    if (typeof o.title !== "string" || !o.title.trim() || o.title.length > 200) return { ok: false, reason: `${o.id}: title must be a non-empty string of at most 200 characters` };
    const acceptance = strList(o.acceptance, 20, true);
    if (!acceptance || acceptance.length === 0) return { ok: false, reason: `${o.id}: acceptance must be a list holding at least one non-empty string` };
    const deps = o.depends_on === undefined ? [] : strList(o.depends_on, Infinity); // every id is checked below: an unknown one is refused, never dropped
    if (!deps) return { ok: false, reason: `${o.id}: depends_on must be a list of slice ids` };
    const files = o.files === undefined ? [] : strList(o.files, 50);
    if (!files) return { ok: false, reason: `${o.id}: files must be a list of paths` };
    const listed = Array.isArray(o.files) ? new Set(o.files.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "")).size : 0, dropped = listed - files.length;
    let prog: Pick<Slice, "lines" | "supersedes" | "seals" | "repo" | "needs" | "phase"> = {};
    if (program) {
      const lines = o.lines === undefined ? [] : strList(o.lines, Infinity);
      if (!lines) return { ok: false, reason: `${o.id}: lines must be a list of goal line ids` };
      if (o.supersedes !== undefined && o.supersedes !== null && (typeof o.supersedes !== "string" || !ID_RE.test(o.supersedes))) return { ok: false, reason: `${o.id}: supersedes must be the id of an earlier part` };
      const seals = o.seals === undefined || o.seals === null ? [] : strList(o.seals, Infinity);
      if (!seals) return { ok: false, reason: `${o.id}: seals must be a list of test file paths` };
      if (o.repo !== undefined && o.repo !== null && (typeof o.repo !== "string" || !REPO_NAME_RE.test(o.repo.trim()))) return { ok: false, reason: `${o.id}: repo must be the name of one repository` };
      const needs = o.needs === undefined || o.needs === null ? [] : strList(o.needs, Infinity);
      if (!needs || needs.some((n) => !REPO_NAME_RE.test(n))) return { ok: false, reason: `${o.id}: needs must be a list of repository names` };
      if (o.phase !== undefined && o.phase !== null && !isPhase(o.phase)) return { ok: false, reason: `${o.id}: phase must be one of ${PHASES.join(", ")}` };
      const repo = typeof o.repo === "string" && o.repo.trim() !== "" ? o.repo.trim() : null;
      prog = { ...(lines.length ? { lines } : {}), ...(typeof o.supersedes === "string" ? { supersedes: o.supersedes } : {}), ...(seals.length ? { seals } : {}), ...(repo ? { repo } : {}), ...(needs.length ? { needs: [...new Set(needs)] } : {}), ...(isPhase(o.phase) ? { phase: o.phase } : {}) };
    }
    slices.push({ id: o.id, title: oneLine(o.title), acceptance, depends_on: [...new Set(deps)], files, ...(dropped > 0 ? { files_dropped: dropped } : {}), ...prog });
  }
  for (const s of slices) for (const d of s.depends_on) if (!seen.has(d)) return { ok: false, reason: `${s.id} depends on unknown slice ${d}` };

  // Topological order that keeps the model's own order wherever it is valid: each step takes the first slice whose
  // dependencies are done, so a stack runs bottom to top before the next root. Whatever is left is on a cycle.
  const order: Slice[] = [];
  const done = new Set<string>();
  let rest = [...slices];
  while (rest.length) {
    const next = rest.find((s) => s.depends_on.every((d) => done.has(d)));
    if (!next) return { ok: false, reason: `dependency cycle among ${rest.map((s) => s.id).join(", ")}` };
    order.push(next);
    done.add(next.id);
    rest = rest.filter((s) => s !== next);
  }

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
    if (!top && program) { // a program lands each part on its repository's branch, so a part may wait for two that do not build on each other
      parent[s.id] = s.depends_on.at(-1)!;
      continue;
    }
    if (!top) return { ok: false, reason: `${s.id} depends on ${s.depends_on.join(" and ")}, which are not on one stack; a stacked PR has one base` };
    parent[s.id] = top;
  }
  return { ok: true, slices: order, parent, ...(program && dropped.length ? { dropped } : {}), ...(program ? extras : {}) };
}

/** The re-ask sent once when a split came back over the cap: names the cap and the count it got. */
export const overCapNote = (got: number, env: NodeJS.ProcessEnv = process.env): string =>
  `Your previous split had ${got} slices but the limit is ${maxSlices(env)}. Merge related slices so the plan has at most ${maxSlices(env)}, and write the corrected JSON object to the file.`;
/** The re-ask sent once for any other refused split: the exact validation error, so the model corrects that one thing. */
export const invalidSplitNote = (reason: string): string =>
  `Your previous split was refused: ${oneLine(reason)}. Fix that and write the corrected JSON object to the file, in the same form.`;

export const epicTag = (n: number): string => (n > 0 ? `#${n}` : "task");
/** Program mode (a goal delivered as waves of parts): the wave being planned, the program record the planner reads, and the sealed old-behaviour
 *  tests every part must keep green. The record is written by the program driver; the planner only reads it. */
export interface ProgramWave { wave: number; recordPath: string; mustKeepGreen?: readonly string[];
  /** Fleet lane 10: the repositories the program knows besides this one ("." names this one). Absent or empty: one repository, and the brief is unchanged. */
  repos?: readonly { name: string; path: string }[];
  /** What is known of the calls between them and the order a change follows (knowledge/change_order.ts orderBrief). */
  order?: readonly string[] }
/** A repository name a planner may give: a folder or repository name, or owner/name. */
export const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})?$|^\.$/;
const PLAN_RULES = [
  "When a criterion changes behavior an existing test asserts (for example replacing ILIKE search with full-text search), search the repository's tests for it, put that test file in the slice's files, and say in the criterion that the test is updated to the new behavior. Never write \"existing tests still pass\" for behavior the slice replaces: the implementer treats an unnamed existing test as read-only and stops on the contradiction.",
  "Never write a criterion that requires a whole test suite, lint or build to pass (for example \"npm run test passes\"): the repository may already have failures the slice did not cause. Write the slice's own checks (named test files, typecheck of its files) and \"no new failures\", because the harness excuses failures already present on the base commit.",
  "Do not edit, create or delete any repository file. You may read the repository to judge scope.",
];
/** The planner brief for one program wave: plan the next wave from the record, or answer that nothing is left. */
function programBrief(slug: string, i: GhIssue, outPath: string, p: ProgramWave, note: string, max: number): string {
  const k = p.wave, keep = p.mustKeepGreen ?? [];
  return [
    "You are planning the next wave of a program: a goal too large for one run, delivered as waves of parts. Each part becomes one autonomous run that is built, proved and landed on its own before the next wave is planned.",
    `This is wave ${k}. The program record is ${p.recordPath}. Read it first with your own tools: the goal's acceptance lines (each with an id, and whether it is proven, open or dropped), every earlier wave's parts with their outcomes and receipt paths, the sealed old-behaviour tests, and the operator's answers. Read the receipts it names for any part that did not pass.`,
    k === 1 ? "Wave 1: inventory the repository first (its languages, entry points, build and tests). Only when the goal rewrites or replaces existing behaviour that the repository's own tests do not pin, plan characterization parts that pin the current behaviour in tests kept in the repository and leave the code unchanged, before the parts that change it; every later part keeps those tests green. A goal that adds behaviour or changes a few functions needs none." : "",
    k === 1 ? 'Wave 1 also fixes the goal: in "goal_lines" write every checkable line the whole goal must meet (not only this wave\'s), naming the files each line is about by path. When the goal changes or replaces existing code, put in "inventory" the git path patterns of that existing code (for example "src/**/*.cbl"); leave it out for a new build with nothing to keep. A characterization part names in "seals" the old-behaviour test files it writes. Keep one goal line for each thing the person asked for, in their order; do not add lines of your own for how it is built. The record numbers your goal lines in the order you write them, after the ones it already holds: in an empty record the first is L1, the second L2. Use those ids in "lines", and name every goal line in at least one part of this wave unless it has to wait for one.' : "",
    'An inventoried file that no goal line needs goes in "exclude" with a written reason.',
    keep.length ? `These sealed old-behaviour tests must stay green; no part may edit, move or delete them: ${keep.join(", ")}.` : "",
    "Earlier waves are already in the tree: depends_on names only parts of this wave. Give each part ids unique across the program, for example w" + k + "-1.",
    `Use at most ${max} parts in this wave; one part is fine. Each part is a whole run with its own review and proof, so it costs minutes and money: use as few as the goal allows, put points that change the same files in one part, and never plan a part that only writes tests for code another part writes. Prefer parts that can be built at the same time over a chain.`,
    'List in "files" every path the part will write: that list is its write scope. Parts whose lists share no path and that do not depend on each other are built at the same time; a part with an empty list runs alone. A part that writes outside its list is not merged and is built again alone.',
    ...(p.repos?.length ? [`This program changes several repositories. You are in the home repository, named "."; the others are ${p.repos.map((r) => `"${r.name}" (${r.path})`).join(", ")}. A part changes exactly one repository: give "repo": "<name>" on a part that changes another one, and leave it out for the home repository. Its "files" are paths in that repository. A part may depend on a part in another repository; the dependency lands first. A part whose acceptance can only be checked with several repositories built together (for example a client here and its server there) lists them in "needs": ["<name>", "."]; its lines count only when a check passes with those repositories' final trees side by side. Naming a repository not listed here makes the program ask the person where it is before that part runs.`, ...(p.order ?? [])] : []),
    'Name in "lines" the goal line ids from the record that each part proves. A part that ended FAILED or PARTIAL may be re-scoped as a new part with a new id and "supersedes": "<old id>"; the new part carries every goal line the old one held. Never drop a goal line silently: a line you drop goes in "dropped" with a written reason.',
    "When every goal line is proven, or dropped with a reason, and nothing is left to build, answer complete instead of planning a wave.",
    ...PLAN_RULES,
    `Write exactly one JSON object to the file ${outPath} and nothing else to that file, in one of these forms:`,
    `{"slices":[{"id":"w${k}-1","title":"<short title>","acceptance":["<checkable criterion>"],"lines":["<goal line id>"],"depends_on":[],"files":["<every path this part writes>"],"supersedes":null${k === 1 ? ',"seals":[]' : ""}}],"dropped":[{"line":"<goal line id>","reason":"<why>"}]${k === 1 ? ',"goal_lines":["<checkable goal line>"],"inventory":["<path pattern>"]' : ""},"exclude":[{"file":"<inventoried path>","reason":"<why>"}]}`,
    '{"complete":true,"slices":[],"account":"<what was delivered, and what was not and why>"}',
    `Rules: 1-${max} parts, or complete; id matches ${ID_RE.source}; depends_on lists part ids of this wave; no cycles; files may be empty; dropped and exclude may be empty${k === 1 ? "; inventory and seals may be empty" : ""}.`,
    "",
    i.number > 0 ? `Issue ${slug}#${i.number}: ${i.title}` : `Goal: ${i.title}`,
    i.labels.length ? `Labels: ${i.labels.join(", ")}` : "",
    "",
    i.body.slice(0, 12000),
    ...(note ? ["", note] : []),
  ].filter((l, n, a) => l !== "" || (n > 0 && a[n - 1] !== "")).join("\n");
}
export function decomposeBrief(slug: string, i: GhIssue, triageReason: string, outPath: string, note = "", env: NodeJS.ProcessEnv = process.env, program?: ProgramWave): string {
  const MAX_SLICES = maxSlices(env);
  if (program) return programBrief(slug, i, outPath, program, note, MAX_SLICES);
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

/** A slice may carry dependents only when it produced a pushed branch with a PR (a kept run branch when the epic runs without PRs) and its outcome is VERIFIED, PARTIAL, ALREADY_SATISFIED or COMPLETED. A SPEC_CONFLICT, FAILED, BLOCKED, BUDGET_STOP or SKIPPED slice never carries dependents, even with a kept branch (--no-pr). */
export const stacksOn = (r: SliceResult | undefined, needPr = true): boolean => !!r && (!needPr || !!r.pr) && !!r.branch && /^(VERIFIED|PARTIAL|ALREADY_SATISFIED|COMPLETED)\b/.test(r.outcome);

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
      L.push(`${"  ".repeat(lvl)}- ${r.id} ${r.title}: ${r.outcome}, ${r.pr ?? "no PR"}, ${r.cost}`);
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
const BLOCKED_KINDS = new Set(["usage_limit", "quota_exhausted", "auth"]);
interface PlanAsk { repoDir: string; lokiDir: string; provider: string; issue: GhIssue; brief: (outPath: string) => string; signal: AbortSignal; untilMs: number; env: NodeJS.ProcessEnv; onCost?: ((usd: number | null) => void) | undefined; sessions?: SessionRunner | undefined; clock?: WaitClock | undefined }
/** One Opus planning session through the engine's own session runner and the engine's own quota wait (rerunOnQuota, the same call machine.ts
 *  makes for every session): exhausted credit is waited out up to `untilMs`, and the session's failure class is kept, so a caller can tell
 *  "the planner could not answer now" from "the planner answered badly". The session has no time limit unless budgets are on
 *  (defaultBudgetsOn restores the old 600 s). */
async function planSession(a: PlanAsk): Promise<{ text: string; kind: string | null; limit: { line: string; resets: string | null } | null }> {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { envOverride } = await import("../runner/router/decision.ts");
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
  const r = await rerunOnQuota(() => runner.run(opts), sessionKind, a.clock ?? { now: () => Date.now() }, a.signal, a.untilMs);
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

/** What the program planner answered for one wave. Never a bare failure: "not_now" means the planner could not answer now (a usage limit or
 *  exhausted credit that outlasted the wait, a failed login, no reply, a reply refused twice, or the caller's signal), and the program driver keeps
 *  its record open and resumable. It is never a reason to run the whole goal as one run. */
export type WavePlan =
  | ({ kind: "wave"; wave: number; slices: Slice[]; parent: Record<string, string | null>; dropped: DroppedLine[] } & ProgramExtras)
  | ({ kind: "complete"; wave: number; account: string; dropped: DroppedLine[] } & ProgramExtras)
  | { kind: "not_now"; wave: number; cause: "usage_limit" | "quota_exhausted" | "auth" | "no_reply" | "refused" | "stopped"; line: string; resets: string | null };
export interface PlanWaveOpts {
  repoDir: string; lokiDir: string; provider: string; slug: string;
  goal: GhIssue; // the program's goal (number 0 for a text goal)
  program: ProgramWave;
  signal?: AbortSignal; // the driver's cancel
  untilMs?: number; // the user's cap as a deadline; default Infinity (no Loki limit: exhausted credit is waited out)
  env?: NodeJS.ProcessEnv;
  onCost?: (usd: number | null) => void;
  sessions?: SessionRunner; clock?: WaitClock; // test seams
}
/** Program mode: ask the planner for wave `program.wave` (re-asked once with the exact refusal, as splitWithReask does for a split). */
export async function planWave(o: PlanWaveOpts): Promise<WavePlan> {
  const env = o.env ?? process.env, wave = o.program.wave, signal = o.signal ?? new AbortController().signal;
  const ask = (note: string) => planSession({ repoDir: o.repoDir, lokiDir: o.lokiDir, provider: o.provider, issue: o.goal, brief: (out) => decomposeBrief(o.slug, o.goal, "", out, note, env, o.program), signal, untilMs: o.untilMs ?? Infinity, env, onCost: o.onCost, sessions: o.sessions, clock: o.clock });
  const blocked = (r: Awaited<ReturnType<typeof planSession>>): WavePlan | null => {
    if (signal.aborted) return { kind: "not_now", wave, cause: "stopped", line: "the program was stopped while the planner ran", resets: null };
    if (r.kind && BLOCKED_KINDS.has(r.kind)) return { kind: "not_now", wave, cause: r.kind as "usage_limit" | "quota_exhausted" | "auth", line: r.limit?.line ?? `the planner session ended: ${r.kind}`, resets: r.limit?.resets ?? null };
    if (!r.text.trim()) return { kind: "not_now", wave, cause: "no_reply", line: `the planner wrote no answer${r.kind ? ` (${r.kind})` : ""}`, resets: null };
    return null;
  };
  try {
    let r = await ask(""), b = blocked(r);
    if (b) return b;
    let p = parseDecomposition(r.text, env, { program: true });
    if (!p.ok) {
      r = await ask(p.over !== undefined ? overCapNote(p.over, env) : invalidSplitNote(p.reason)); b = blocked(r);
      if (b) return b;
      p = parseDecomposition(r.text, env, { program: true });
    }
    if (!p.ok) return { kind: "not_now", wave, cause: "refused", line: `the planner's wave was refused twice: ${oneLine(p.reason)}`, resets: null };
    const ex: ProgramExtras = { ...(p.inventory ? { inventory: p.inventory } : {}), ...(p.goal_lines ? { goal_lines: p.goal_lines } : {}), ...(p.exclude ? { exclude: p.exclude } : {}) };
    return p.complete ? { kind: "complete", wave, account: p.account ?? "", dropped: p.dropped ?? [], ...ex } : { kind: "wave", wave, slices: p.slices, parent: p.parent, dropped: p.dropped ?? [], ...ex };
  } catch (e) {
    return { kind: "not_now", wave, cause: "no_reply", line: `the planner call failed: ${oneLine(e instanceof Error ? e.message : String(e))}`, resets: null };
  }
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
/** The whole split issue as one run. FAILED (exit 1) when a slice really failed (not VERIFIED, PARTIAL, SKIPPED or SPEC_CONFLICT, and not a budget stop),
 *  else BUDGET_STOP (exit 3) when a slice hit its budget, else PARTIAL (exit 6) when any slice is PARTIAL, or when a slice stopped on its own
 *  SPEC_CONFLICT (a human answer is awaited, nothing crashed) while at least one other slice opened a PR; a SPEC_CONFLICT split with no PR at all
 *  stays FAILED; else VERIFIED (0). Exit codes go through exitCodeOf, so LOKI_DURABLE_STATE applies as on any run. One PR line per slice PR, one
 *  Cost line (splitCost). Printed in the engine's summary wording, so `loki backlog` parses it like any run: it counts a PARTIAL with a PR as done
 *  and adds the cost to its day ledger. */
export function epicOutcome(rows: readonly SliceResult[], planUsd: readonly (number | null)[] = [], env: NodeJS.ProcessEnv = process.env, combined?: CombinedSummary): { outcome: "VERIFIED" | "PARTIAL" | "FAILED" | "BUDGET_STOP"; rc: number; lines: string } {
  const isBudget = (r: SliceResult): boolean => r.budget === true || /^BUDGET_STOP/.test(r.outcome), isConflict = (r: SliceResult): boolean => /^SPEC_CONFLICT\b/.test(r.outcome);
  const prs = rows.filter((r) => r.pr).length, failed = rows.find((r) => !isBudget(r) && !isConflict(r) && !/^(VERIFIED|PARTIAL|SKIPPED)/.test(r.outcome)), budget = rows.find(isBudget), stopped = rows.find(isConflict);
  // FireLater#24: a slice that stopped on its own SPEC_CONFLICT is waiting for an answer, not a crash; with a PR already open the split is PARTIAL. No PR at all keeps FAILED.
  const v0 = failed ? "FAILED" : budget ? "BUDGET_STOP" : stopped ? (prs > 0 ? "PARTIAL" : "FAILED") : rows.some((r) => /^PARTIAL/.test(r.outcome)) ? "PARTIAL" : "VERIFIED";
  // ONE-PR: the combined tree can only lower the verdict (a sealed Wall red on the combined tree, or no combined receipt)
  const lowered = v0 === "VERIFIED" && !!combined?.pr && combined.verdict !== "VERIFIED", outcome = lowered ? "PARTIAL" : v0;
  const why = failed ?? budget ?? stopped ?? rows.find((r) => /^PARTIAL/.test(r.outcome));
  // FireLater#21: a FAILED or budget-stopped split still says what it delivered, and where the stopped slice's change is, so 3 open PRs never read as nothing done.
  const kept = why && !why.pr && why.branch ? `; ${why.id}'s change is on branch ${why.branch}` : "", got = (outcome === "FAILED" || outcome === "BUDGET_STOP" || (outcome === "PARTIAL" && why === stopped)) && prs > 0 ? ` (${prs} of ${rows.length} slices opened a PR${kept})` : "";
  const answer = outcome === "PARTIAL" && why === stopped && why?.reason ? ` (needs an answer: ${oneLine(why.reason.replace(/^spec conflict:\s*/i, "")).slice(0, 160)})` : "";
  // ONE-PR: one PR line per distinct PR (the combined one first), so a combined split prints one PR line for the issue, plus one per fallback slice
  const urls = [...new Set([...(combined?.pr ? [combined.pr] : []), ...rows.filter((r) => r.pr).map((r) => r.pr!)])];
  const reason = why && outcome !== "VERIFIED" ? `slice ${why.id}: ${oneLine(why.outcome)}${answer}${got}` : lowered ? oneLine(combined!.notProven[0] ?? `combined: verdict ${combined!.verdict}`) : null;
  const lines = [`${labelCol("Outcome")}${outcome}`, ...(reason ? [`${labelCol("Reason")}${reason}`] : []),
    ...prLines(urls, 8 - 2 - (reason ? 1 : 0) - (combined ? 1 : 0)), ...(combined ? [`${labelCol("Combined")}${combinedText(combined)}`] : []), `${labelCol("Cost")}${splitCostText(splitCost(rows, planUsd))}`];
  return { outcome, rc: exitCodeOf(outcome, env), lines: `${lines.join("\n")}\n` };
}
/** Program mode: one part's row in the program record (a SliceResult plus where it sits in the program). `landed` is true only when the part's
 *  commit is in the program's target tip; a missing value is not landed. A re-scoped part stays in the account with `superseded_by`. */
export interface ProgramPart extends SliceResult { wave: number; landed?: boolean; superseded_by?: string | null; lines?: string[]; receipt?: string | null; closing?: boolean /* a closing part (re-proves on the final tree): judged only through ProgramState.closing */ }
/** One goal line: proven only with the receipt that proved it (proven_by); dropped only with a written reason. */
export interface ProgramLine { id: string; text: string; state: "proven" | "open" | "dropped"; proven_by?: string | null; reason?: string | null }
/** The sealed old-behaviour tests: their hashes, the commit they were sealed at, whether the old system could be run here, and whether the sealed
 *  versions are green on the final tree. */
export interface ProgramOracle { files: { path: string; sha256: string }[]; sealed_commit: string | null; ran: boolean; green_on_final: boolean }
/** The closing part: every goal line re-proved on one integrated final tree. */
export interface ProgramClosing { id: string; outcome: string; integrated: boolean; receipt?: string | null }
export interface ProgramState {
  parts: readonly ProgramPart[]; // every part of every wave, the closing part's row included, superseded parts included
  acceptance: readonly ProgramLine[];
  oracle: ProgramOracle | null;
  closing: ProgramClosing | null;
  complete: boolean; // the planner answered complete
  uncovered?: readonly string[]; // inventoried old-system files no goal line names and none excluded with a reason
  stopped?: string | null; // why the program stopped early (no progress, the user's cap, cancelled), else null
  joint_holds?: readonly string[]; // several repositories: what holds their composite statement (util/composite_seal.ts programHolds), so the goal never reads higher than it
  nothingToCompare?: boolean; // no existing code to keep (an empty inventory): the oracle rule does not apply and the account says so
}
/** The program's label, with exact labels only (never a prefix: "VERIFIED (not merged)" is not VERIFIED). VERIFIED needs all of: at least one
 *  part, every part VERIFIED and landed or superseded by a VERIFIED landed successor holding every goal line it held, at least one goal line, every
 *  line proven by a receipt and none open or dropped, no uncovered inventory file, the oracle sealed, run and green on the final tree (unless
 *  nothingToCompare: no existing code to keep), the closing part exactly VERIFIED or ALREADY_SATISFIED (a re-prove that changes nothing seals the
 *  latter) on one integrated tree, the planner's complete, and no early stop. The closing part's own row is judged only as the closing part. FAILED: nothing was proven (no VERIFIED landed part and no
 *  proven line). PARTIAL: the rest. `caps` lists every reason it is not VERIFIED; `account` lists every part that is not VERIFIED and landed, with its
 *  receipt path. Cost uses splitCost over every part (superseded ones ran too). */
export function programOutcome(s: ProgramState, planUsd: readonly (number | null)[] = [], env: NodeJS.ProcessEnv = process.env): { outcome: "VERIFIED" | "PARTIAL" | "FAILED"; rc: number; caps: string[]; account: string[]; lines: string } {
  const byId = new Map(s.parts.map((p) => [p.id, p]));
  const verified = (p: ProgramPart): boolean => p.outcome === "VERIFIED" && p.landed === true;
  const satisfied = (p: ProgramPart, seen: Set<string> = new Set()): boolean => {
    if (verified(p)) return true;
    if (!p.superseded_by || seen.has(p.id)) return false;
    seen.add(p.id);
    const next = byId.get(p.superseded_by);
    return !!next && satisfied(next, seen) && (p.lines ?? []).every((l) => (next.lines ?? []).includes(l));
  };
  const caps: string[] = [];
  if (s.parts.length === 0) caps.push("no part ran");
  for (const p of s.parts) if (!p.closing && p.id !== s.closing?.id && !satisfied(p)) caps.push(`part ${p.id}: ${oneLine(p.outcome)}${p.outcome === "VERIFIED" ? " but not landed" : ""}${p.superseded_by ? `, superseded by ${p.superseded_by} without a VERIFIED successor holding its lines` : ""}`);
  if (s.acceptance.length === 0) caps.push("no goal line was recorded");
  for (const l of s.acceptance) {
    if (l.state === "dropped") caps.push(`goal line ${l.id} dropped${l.reason ? `: ${oneLine(l.reason)}` : " with no reason"}`);
    else if (l.state !== "proven" || !l.proven_by) caps.push(`goal line ${l.id} is open`);
  }
  if ((s.uncovered ?? []).length) caps.push(`${s.uncovered!.length} inventoried file${s.uncovered!.length === 1 ? " is" : "s are"} named by no goal line`);
  if (s.nothingToCompare === true) { /* a new build with nothing to preserve: judged on its goal lines on the final tree */ }
  else if (!s.oracle || s.oracle.files.length === 0 || !s.oracle.sealed_commit) caps.push("old behaviour was not sealed");
  else if (!s.oracle.ran) caps.push("behaviour not compared (the old system could not be run here)");
  else if (!s.oracle.green_on_final) caps.push("the sealed old-behaviour tests are not green on the final tree");
  if (!s.closing) caps.push("no closing part re-proved the goal on one integrated tree");
  else if ((s.closing.outcome !== "VERIFIED" && s.closing.outcome !== "ALREADY_SATISFIED") || !s.closing.integrated) caps.push(`closing part ${s.closing.id}: ${oneLine(s.closing.outcome)}${s.closing.integrated ? "" : ", not on one integrated tree"}`);
  if (!s.complete) caps.push("the planner has not answered complete");
  if (s.stopped) caps.push(`stopped: ${oneLine(s.stopped)}`);
  if (caps.length === 0) caps.push(...(s.joint_holds ?? []).map(oneLine));
  const proven = s.parts.some(verified) || s.acceptance.some((l) => l.state === "proven" && !!l.proven_by);
  const outcome = caps.length === 0 ? "VERIFIED" : proven ? "PARTIAL" : "FAILED";
  const account = s.parts.filter((p) => !p.closing && p.id !== s.closing?.id && !verified(p)).map((p) => `${p.id} (wave ${p.wave}): ${oneLine(p.outcome)}${p.superseded_by ? `, superseded by ${p.superseded_by}` : ""}, receipt ${p.receipt ?? "none"}`);
  const urls = [...new Set(s.parts.filter((p) => p.pr).map((p) => p.pr!))];
  const reason = caps.length ? `${caps[0]}${caps.length > 1 ? ` (+${caps.length - 1} more)` : ""}` : null;
  const lines = [`${labelCol("Outcome")}${outcome}`, ...(reason ? [`${labelCol("Reason")}${reason}`] : []), ...prLines(urls, 8 - 2 - (reason ? 1 : 0)), `${labelCol("Cost")}${splitCostText(splitCost(s.parts, planUsd))}`];
  return { outcome, rc: exitCodeOf(outcome, env), caps, account, lines: `${lines.join("\n")}\n` };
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
