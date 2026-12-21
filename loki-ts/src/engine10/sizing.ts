// A run's size is the model's, read once by the understand call (#971: job kind and S, M, L or XL); the word rule here (sizeTask) is only what stands in when that call gave no answer. And knobs; missing intake inputs size "normal". E-64: the small-task lean path (skip Plan+Wall) and the sonnet-then-escalate model cascade.
import { cascadeV0On } from "../util/wall_knobs.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readRepoMapCache, repoCacheDir, repoKey } from "./cache.ts";
import { speedLikelyFiles } from "../features/speed/lean_select.ts"; import { deliverables } from "../features/decompose.ts";
import { resolveClaudeModel, roleModel, resolveLabelModel } from "../util/claude_model.ts"; import { presetExecutor, routerPreset } from "../runner/router/flag.ts"; import { envOverride } from "../runner/router/decision.ts"; import { isTestFile } from "../util/test_file_text.ts"; import { wallConcurrent } from "../util/wall_knobs.ts";
import { jobOf, type JobKind, type JobSize } from "../util/intent_card.ts";
import { readEvents } from "./events.ts";
import type { RepoMap } from "./repomap.ts";
import type { TestMap, TestRef } from "./types.ts";
import { escapeRegex } from "../util/regex_escape.ts";
/** Repo-map files whose basename appears in the task as an exact token (not inside a longer name like myindex.ts or index.tsx; a trailing sentence period is fine); no keyword scoring, tune from eval data. */
export function namedFiles(task: string, map: RepoMap | null): string[] {
  const text = task.toLowerCase();
  const hit = (map?.files ?? []).filter((f) => new RegExp(`(?<![\\w.-])${escapeRegex(basename(f).toLowerCase())}(?![\\w-]|\\.\\w)`).test(text));
  if (!namedExactOn()) return hit;
  // NAMED-EXACT: a basename every mention of which sits inside a spelled path ("frontend/src/app/(dashboard)/search/page.tsx") names only the files those paths
  // spell, whether or not they exist yet; a bare mention ("fix page.tsx") keeps naming every file with that basename. FireLater#24: "page.tsx" named 54 files.
  // One anchored match per whitespace-separated token that holds a slash: the old global scan restarted at every offset, which made a long slash-free run (a 99 KB PRD's
  // comment block) quadratic (CI timed the L009 99 KB PRD legs out from acc-154 on). Tokens are cut at characters a path never holds, so every spelled path is still found.
  const spelled = text.split(/[^\w@.()[\]\/-]+/).filter((t) => t.includes("/")).flatMap((t) => { const m = /^(?:\.\/)?((?:[\w@.()[\]-]+\/)+[\w@.()[\]-]+\.\w+)$/.exec(t.replace(/[.,;:)\]]+$/, "")); return m ? [m[1]!] : []; });
  return hit.filter((f) => {
    const b = basename(f).toLowerCase();
    if (new RegExp(`(?<![\\w./-])${escapeRegex(b)}(?![\\w-]|\\.\\w)`).test(text)) return true; // a bare mention
    const lf = f.toLowerCase();
    return spelled.some((t) => basename(t) === b && (lf === t || lf.endsWith(`/${t}`) || t.endsWith(`/${lf}`)));
  });
}
/** NAMED-EXACT (LOKI_E10_NAMED_EXACT, default on, =0 opts out): see namedFiles. */
export const namedExactOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_NAMED_EXACT"] ?? "").trim());

/** P12-46: "large" = names more than LARGE_NAMED_FILES distinct non-test files (namedDistinct: "fix index.ts" in a monorepo of nine index.ts is one), or several independent deliverables by structure (features/decompose.ts deliverables); never lean, and an issue ref goes to the MASS-2 split (commands/issues_run.ts startIssueEpic). A large unit never runs in parallel. */
export type TaskSize = "small" | "normal" | "large"; export const LARGE_NAMED_FILES = 8;
/** C-F1 run4 knobs: LOKI_E10_SMALL_MAX_CHARS (positive number, default 600); a missing runner no longer forces normal (default); LOKI_E10_SMALL_NO_RUNNER=0 restores that disqualifier. */
const noted = new Set<string>(); // one stderr note per name=value; a setting that was not honored must be visible, the returned number never changes
const noteOnce = (name: string, raw: string | undefined, why: string): void => { if (raw === undefined || !raw.trim() || noted.has(name + raw)) return; noted.add(name + raw); process.stderr.write(`loki: ${name}="${raw}" ${why}\n`); };
export const smallMaxChars = (env = process.env): number => { const n = Number(env.LOKI_E10_SMALL_MAX_CHARS); if (n > 0) return n; noteOnce("LOKI_E10_SMALL_MAX_CHARS", env.LOKI_E10_SMALL_MAX_CHARS, "is not a positive number; using 600"); return 600; };
/** CONTINUE-FIX: the heading of the block a fix run's task ends with (commands/issues_run.ts continueTaskBlock). A fix run is sized by its findings, not by
 *  the issue text above them (a two-finding fix of an issue that names 19 files sized "large" and paid for a full plan). */
export const FIX_RUN_HEAD = "Fix the open reviewer findings";
export const fixRunScope = (task: string): string => { const i = task.lastIndexOf(`\n## ${FIX_RUN_HEAD}\n`); return i < 0 ? task : task.slice(i + 1); };
export function sizeTask(task: string, map: RepoMap | null, tests: TestMap | null): { size: TaskSize; reasons: string[] } {
  task = fixRunScope(task);
  const named = namedFiles(task, map).length, distinct = namedDistinct(task, map);
  if (distinct > LARGE_NAMED_FILES) return { size: "large", reasons: [`task names ${distinct} distinct files > ${LARGE_NAMED_FILES}: decompose`] }; const st = deliverables(task); if (st.large) return { size: "large", reasons: [`${st.reason}: decompose`] };
  const why = [
    !task.trim() && "no task text", task.length > smallMaxChars() && `task ${task.length} chars > ${smallMaxChars()}`,
    !map && "no repo map", (map?.files.length ?? 0) > 3000 && `repo ${map?.files.length} files > 3000`,
    map?.truncated && "repo map truncated at the file cap", // buildRepoMap caps files at 2000, so the >3000 rule alone never fires
    (!tests || (!tests.runners.length && process.env.LOKI_E10_SMALL_NO_RUNNER === "0")) && "no test runner detected", named > 2 && `task names ${named} files > 2`,
  ].filter((w): w is string => typeof w === "string");
  return why.length ? { size: "normal", reasons: why } : { size: "small", reasons: [`task ${task.length} chars, names ${named} files`] };
}

/** The understand call's size (stages/plan.ts understandFor; plan_or_skip is "plan" only for large), in <runDir>/judged-size.json with the task_sha256 it was read from, so
 *  plan, wall and implement read one size. It is the run's size whenever there is one; sizeTask is only the fallback for a call that was off or gave no answer. */
export interface JudgedSize { size: TaskSize; plan_or_skip: "plan" | "skip"; reason: string; pieces?: number /* #815: how many independent deliverables a large task holds, when the judge counted them */; program?: true /* #827: a large task that needs discovery before its parts can be named, or more ordered runs than one run holds (asked only when the answer is already large) */; title?: string /* CLEAN-TITLE: a short plain title for a free-text task (util/term_width.ts taskTitle) */; job?: { kind: JobKind; size: JobSize } /* #971: what kind of work the model read this as, and its size S to XL */ }
export const JUDGED_SIZE_FILE = "judged-size.json";
export function judgedSizeOf(v: unknown): JudgedSize | null {
  const o = v as Record<string, unknown> | null, size = o?.["size"], pos = o?.["plan_or_skip"], reason = o?.["reason"];
  if ((size !== "small" && size !== "normal" && size !== "large") || (pos !== "plan" && pos !== "skip") || typeof reason !== "string" || !reason.trim()) return null;
  const pc = o?.["pieces"], pieces = size === "large" && typeof pc === "number" && Number.isInteger(pc) && pc >= 2 ? pc : undefined, program = size === "large" && o?.["program"] === true ? true as const : undefined;
  const t = typeof o?.["title"] === "string" ? (o["title"] as string).trim().replace(/^["'`]+|["'`.]+$/g, "").trim() : "", title = t && t.length <= 70 && t.split(/\s+/).length <= 10 && !/[\x00-\x1f\x7f]/.test(t) ? t : undefined; // CLEAN-TITLE: one plain line, short; anything else is dropped
  const jo = jobOf({ reason, ...(o?.["job"] as Record<string, unknown> | undefined) }), job = jo ? { kind: jo.kind, size: jo.size } : undefined;
  return { size, plan_or_skip: pos, reason: reason.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300), ...(pieces ? { pieces } : {}), ...(program ? { program } : {}), ...(title ? { title } : {}), ...(job ? { job } : {}) };
}
/** #815 TEXT SPLIT: off by default (the one measured split, FireLater#24, did worse than the whole run); LOKI_TEXT_SPLIT=1 or `loki start --split` turns it on. */
export const TEXT_SPLIT_ENV = "LOKI_TEXT_SPLIT";
export const textSplitOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env[TEXT_SPLIT_ENV] ?? "").trim());
/** Set on every part run of a split text task: a part never splits again and never repeats the suggestion. */
export const SPLIT_PART_ENV = "LOKI_SPLIT_PART";
/** With the split off: what the run says before the build when the understand call reads a text task as several deliverables. No extra model call. */
export function splitSuggestion(j: JudgedSize | null): string | null {
  if (!j || j.size !== "large") return null;
  if (j.program) return "Loki reads this as a goal too large for one run (XL); it is building it as one. Start it with --program to have it planned, built part by part and shown line by line.";
  return `Loki reads this as ${j.pieces ? String(j.pieces) : "several"} separate pieces of work; it is building them as one. Start it with --split to build them as ordered parts.`;
}
/** The suggestion, kept in the run directory by the supervisor so the plan stage puts it on its event (the Hub's Promised card reads it there). */
export const SPLIT_NOTE_FILE = "split-note.json";
export function splitNoteData(runDir: string | undefined): { split_note?: string } {
  if (!runDir) return {};
  try { const n = (JSON.parse(readFileSync(join(runDir, SPLIT_NOTE_FILE), "utf8")) as { note?: unknown }).note; return typeof n === "string" && n.trim() ? { split_note: n.slice(0, 300) } : {}; } catch { return {}; }
}
/** The size a run uses: the model's, read from the request and the code; the rule's when there is none. Pure. */
export const effectiveSize = (rule: { size: TaskSize; reasons: string[] }, judged: JudgedSize | null): { size: TaskSize; reasons: string[] } => (judged ? { size: judged.size, reasons: [judged.reason] } : rule);
export function readJudgedSize(runDir: string | undefined): JudgedSize | null {
  if (!runDir) return null;
  try { return judgedSizeOf(JSON.parse(readFileSync(join(runDir, JUDGED_SIZE_FILE), "utf8"))); } catch { return null; }
}
/** sizeTask with the run's recorded judgment applied (effectiveSize): plan, wall and implement call this so the run has one size. */
export const sizeFor = (runDir: string | undefined, task: string, map: RepoMap | null, tests: TestMap | null): { size: TaskSize; reasons: string[] } => effectiveSize(sizeTask(task, map, tests), readJudgedSize(runDir));

/** #971: how a size compares with what the finished change turned out to be: the source files it changed, cut where the word rule cuts named files (2 and
 *  LARGE_NAMED_FILES). A run that sealed no file count says nothing. */
export const sizeOfChange = (files: number): TaskSize => (files > LARGE_NAMED_FILES ? "large" : files > 2 ? "normal" : "small");
export interface SizingAgreement { runs: number; model_agrees: number; rule_agrees: number; rows: { run_id: string; model: TaskSize; rule: TaskSize; files: number; outcome: TaskSize }[] }
/** Stored runs (<runs dir>/<run id>/) whose size a model read and whose receipt says how many files the change touched, each with the size the word rule gives
 *  the same request on the same repository map. `loki stats --outcomes` prints it: the measure behind keeping the rule only as the fallback. */
export function sizingAgreement(runsDir: string): SizingAgreement {
  const out: SizingAgreement = { runs: 0, model_agrees: 0, rule_agrees: 0, rows: [] };
  let ids: string[] = [];
  try { ids = readdirSync(runsDir).sort(); } catch { return out; }
  const json = (p: string): Record<string, unknown> | null => { try { return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>; } catch { return null; } };
  for (const id of ids) {
    const dir = join(runsDir, id);
    const judged = readJudgedSize(dir);
    const receipt = judged ? json(join(dir, "receipt.json")) : null;
    const files = (receipt?.["context"] as { changed_files?: unknown } | undefined)?.changed_files;
    const intake = receipt ? readEvents(join(dir, "events.jsonl")).findLast((e) => e.type === "stage.completed" && e.stage === "intake")?.data : undefined;
    const task = intake?.["task"];
    if (!judged || typeof files !== "number" || files < 1 || typeof task !== "string") continue; // no counted file: only new files or tests changed, which the receipt does not count
    const map = loadRepoMap(join(dir, "repomap.json"));
    const rule = sizeTask(task, map, { runners: ["unknown"], tests: [] } as unknown as TestMap).size; // a runner is assumed: its absence is about the repository, not the request
    const outcome = sizeOfChange(files);
    out.rows.push({ run_id: id, model: judged.size, rule, files, outcome });
    out.runs++;
    if (judged.size === outcome) out.model_agrees++;
    if (rule === outcome) out.rule_agrees++;
  }
  return out;
}

/** A task that names more distinct non-test files than this is hard (between the "normal" bar of 2 and the "large" bar of LARGE_NAMED_FILES). */
export const HARD_NAMED_FILES = 4;
/** Distinct non-test files the task names, as written: each path the task spells out (as a whole token, so "src/index.ts" inside
 *  "packages/web/src/index.ts" is not a second one) counts once; a bare basename counts once however many repo files share it, and not
 *  at all when a spelled-out path already has that basename ("fix index.ts" in a monorepo is 1; three spelled-out paths are 3). A leading "./" on a spelled-out path is
 *  allowed ("./src/a.ts" is src/a.ts; "../src/a.ts" is not). A root file has no path to spell out, so its name is a bare basename. */
export function namedDistinct(task: string, map: RepoMap | null): number {
  const text = task.toLowerCase(), named = namedFiles(task, map).filter((f) => !isTestFile(f)).map((f) => f.toLowerCase());
  const spelled = new Set(named.filter((f) => f.includes("/") && new RegExp(`(?<![\\w./-])(?:\\./)?${escapeRegex(f)}(?![\\w-]|\\.\\w)`).test(text)));
  const spelledBase = new Set([...spelled].map((f) => basename(f)));
  return spelled.size + new Set(named.map((f) => basename(f)).filter((b) => !spelledBase.has(b))).size;
}
/** Why a task is hard: sized large. With no model reading of the request (`judged` false) the word rule stands in: a task naming more than HARD_NAMED_FILES
 *  distinct non-test files is hard too, from task evidence only, never repo size. Null otherwise. */
export function hardReason(size: TaskSize, map: RepoMap | null, task: string, judged = false): string | null {
  if (size === "large") return "task sized large";
  if (judged) return null;
  const n = namedDistinct(task, map);
  return n > HARD_NAMED_FILES ? `task names ${n} distinct non-test files > ${HARD_NAMED_FILES}` : null;
}

/** Best-effort RepoMap load from intake's repomap_ref; missing/unreadable is null, never a crash. */
export function loadRepoMap(repomapRef: string | undefined): RepoMap | null {
  try { return repomapRef && existsSync(repomapRef) ? JSON.parse(readFileSync(repomapRef, "utf8")) as RepoMap : null; } catch { return null; }
}

/** E-64: <=maxLines paths from the tree-keyed cache, else intake's repomap_ref; Wall and implement share this. */
export function repoMapText(repoDir: string, tree: string | undefined, repomapRef: string | undefined, maxLines = 200): string {
  const cached = tree ? readRepoMapCache(repoCacheDir(repoKey(null, repoDir)), tree) : null;
  return ((cached ?? loadRepoMap(repomapRef))?.files ?? []).slice(0, maxLines).join("\n");
}

/** E-64: a runner exists AND a named file has an impacted test; false (fail-safe: keep Wall) when nothing is nameable. */
export function hasRelevantTests(task: string, map: RepoMap | null, tests: TestMap | null, impacted: (m: TestMap, files: string[]) => TestRef[]): boolean {
  if (!tests?.runners.length) return false;
  const likely = namedFiles(task, map);
  if (!likely.length) likely.push(...speedLikelyFiles(task, map)); // D61-03: LOKI_SPEED=1 keyword fallback
  return likely.length > 0 && impacted(tests, likely).length > 0;
}

/** Tiny greenfield: size small, short brief, no runner and no existing test. The Wall still runs and authors tests; only the test count is bounded. */
export const WALL_TINY_MAX_CHARS = 300, WALL_TINY_BOUND = "Tiny task: write exactly one test file with at most 6 assertions unless more acceptance lines exist, then exactly one per acceptance line.";
export const isTinyGreenfield = (size: TaskSize, task: string, tests: TestMap | null): boolean => size === "small" && task.length <= WALL_TINY_MAX_CHARS && !tests?.runners.length && !tests?.tests.length;

/** "lean" skips Plan+Wall (one implement session): any small or normal task whose named files have a relevant visible test, which verify runs once at the end; "wall" keeps Wall (large, or no relevant test). */
export type SmallTaskPath = "lean" | "wall"; export const smallTaskPath = (size: TaskSize, relevantTests: boolean): SmallTaskPath => (size !== "large" && relevantTests ? "lean" : "wall");
const knob = (v: string | undefined, words: string[]): boolean => words.includes((v ?? "").toLowerCase());
/** LOKI_E10_PLAN: 0/off/never skips, 1/on/always forces, anything else sizes. */
export const planMode = (env = process.env): "auto" | "always" | "never" =>
  knob(env.LOKI_E10_PLAN, ["0", "off", "never", "false"]) ? "never" : knob(env.LOKI_E10_PLAN, ["1", "on", "always", "true"]) ? "always" : "auto";
/** EVAL-2026-11-05-3: the single-attempt Wall session lost to no Wall (merge-ready 9/20 vs 11/20, 1 false VERIFIED vs 0, higher cost per merge-ready), so it is OFF unless LOKI_E10_WALL=1/on/true opts in. The code stays reachable for a parallel-attempt selector. */
export const wallEnabled = (env = process.env): boolean => knob(env.LOKI_E10_WALL, ["1", "on", "true"]) || (cascadeV0On(env) && !knob(env.LOKI_E10_WALL, ["0", "off", "false"])); // CASCADE-V0: the oracle needs the Wall
/** W1-S3: Wall session cap, 90s small / 180s normal; LOKI_E10_WALL_LIMIT_S overrides at any size (garbage, zero or negative falls back). */
export const wallLimitS = (size: TaskSize, env = process.env): number => {
  const raw = env.LOKI_E10_WALL_LIMIT_S, n = Number(raw), dflt = size === "small" ? 90 : 180;
  if (Number.isFinite(n) && n > 0) return n; // NO-DEFAULT-BUDGET: a user value is never clamped (it was cut to 300)
  noteOnce("LOKI_E10_WALL_LIMIT_S", raw, `is not a positive number; using ${dflt}`); return dflt;
};
/** Engine Law L1 (supersedes D31's sonnet-first default; amended 2026-11-01: Haiku may execute when the user asks, LOKI_ROUTER=auto): the cascade is OFF unless LOKI_E10_CASCADE=1/on/true opts in. Off means implement and fix run on the run's own model, as a raw session would. Escalation only goes up. */
export const cascadeEnabled = (env = process.env): boolean => knob(env.LOKI_E10_CASCADE, ["1", "on", "true"]);
/** Resolves a cli_alias (e.g. "sonnet") to its catalog model id; an id already, or an unknown alias, passes through unchanged. */
export const resolveModelAlias = resolveClaudeModel;
/** LOKI_E10_WALL_TIER (alias or id, default sonnet) resolved via providers/model_catalog.json cli_aliases: the judge tier. The already-done confirmation and the Wall referee
 *  stay on it under LOKI_ROUTER=auto, since either one can end or reshape a run on a single call (a Haiku already-done claim is weak evidence). */
export const wallPinModel = (env = process.env): string => resolveLabelModel(env.LOKI_E10_WALL_TIER || "sonnet");
/** The Wall test author's model: wallPinModel, except under LOKI_ROUTER=auto with no LOKI_E10_WALL_TIER and no model pin, where it is the preset executor (Haiku under --haiku).
 *  Measured: benchmarks/h2h/results/2026-11-02-haiku-wall-916ddc95a.json (bench v2, Wall on Haiku: same pass rate, no false VERIFIED, about a tenth of the Sonnet Wall's cost). */
export const wallModel = (env = process.env): string => (!env.LOKI_E10_WALL_TIER && roleModel("test", env) !== undefined ? roleModel("test", env)! : !env.LOKI_E10_WALL_TIER && routerPreset(env) && envOverride(env) === null ? resolveLabelModel(presetExecutor(env).model) : wallPinModel(env));
/** COST-11: first Wall author rung. Haiku for small/normal tasks, re-authored once on wallModel() when the result is unusable (wall.ts runWall).
 *  Fail-safe: any pin (LOKI_E10_WALL_TIER, LOKI_MODEL_OVERRIDE), concurrent Wall (its base run is not validated at author time), or an unknown/large size uses wallModel() directly, so no escalation applies. */
export const wallFirstModel = (size: TaskSize, env = process.env): string => {
  if (env.LOKI_E10_WALL_TIER || env.LOKI_MODEL_OVERRIDE || wallConcurrent(env) || roleModel("test", env) !== undefined) return wallModel(env); // ROLE-MODELS: a test pin is exact, no Haiku first rung
  return size === "small" || size === "normal" ? resolveLabelModel("haiku") : wallModel(env);
};
/** E-64: the cascade's first implement call pins to the same sonnet alias Wall already uses (E-45). */
export const cascadeImplementModel = wallPinModel;

export { capToRunTier, modelRank, escalationModel, cascadeDowngrade } from "../runner/model_rank.ts"; export { wallConcurrent, wallMaxTokens, wallOutputCap } from "../util/wall_knobs.ts"; // L1 model ordering and the Wall knobs live outside the engine10 line budget
