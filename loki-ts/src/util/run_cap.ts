// FC-21b (2): the run wall-clock cap scales with the plan's scope, not the task text. Pure; the CLI gathers the signals.
// An explicit cap (LOKI_E10_CAP_S or loki.yaml budgets.run_cap_s) is fixed: never shrunk or grown, and it wins over the ceiling.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CAP_S, defaultBudgetsOn, envCapS, warnBadCap, workRoadOn } from "../engine10/types.ts";
import { dependentsOf } from "../project_model/graph.ts";
import type { ProjectApi } from "../project_model/api.ts";
import { lokiYamlTexts, yamlKey } from "./yaml_key.ts";

export const PLAN_SCOPE_FILE = "plan-scope.json";
export const MAX_SCOPE_BYTES = 256 * 1024;
const CEILING_SUBSCRIPTION_S = 3600, CEILING_DOLLAR_S = 2400, PER_PACKAGE_S = 450, PER_FILE_S = 20, FREE_FILES = 3;
/** The most a sized cap can reach: 3600 on a subscription (time is the only guard), 2400 with a dollar cap. */
export const capCeilingS = (subscription: boolean): number => (subscription ? CEILING_SUBSCRIPTION_S : CEILING_DOLLAR_S);
/** The fixed cap (explicit env, then loki.yaml), or undefined when the cap is sized. */
export const fixedCapS = (explicitS?: number, yamlS?: number | null): number | undefined => (explicitS && explicitS > 0 ? explicitS : yamlS && yamlS > 0 ? yamlS : undefined);

/** Seconds from the plan scope: 900 + 450 per extra package (owners plus their dependents) + 20 per file beyond 3, clamped to [DEFAULT_CAP_S, ceiling]. No scope or no model sizes as one package. */
export function scopeCapS(files: string[], api: ProjectApi | null, subscription: boolean): number {
  const roots = new Set<string>();
  if (api?.known()) for (const f of files) { const r = api.packageRootOf(f); if (r !== null) roots.add(r); }
  const p = roots.size === 0 ? 1 : roots.size + (api ? dependentsOf(api.model, [...roots]).length : 0);
  const raw = DEFAULT_CAP_S + PER_PACKAGE_S * (p - 1) + PER_FILE_S * Math.max(0, files.length - FREE_FILES);
  return Math.min(capCeilingS(subscription), Math.max(DEFAULT_CAP_S, raw));
}
export type ScopeRead = { status: "ok"; text: string } | { status: "missing" | "not_file" | "too_big" | "unreadable" };
/** The ONE guarded reader of <runDir>/plan-scope.json: regular file only (no symlink, directory or device), at most MAX_SCOPE_BYTES. Never throws. */
export function readScopeText(runDir: string): ScopeRead {
  const p = join(runDir, PLAN_SCOPE_FILE);
  try {
    let st;
    try { st = lstatSync(p); } catch (e) { return { status: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" }; }
    if (!st.isFile()) return { status: "not_file" };
    if (st.size > MAX_SCOPE_BYTES) return { status: "too_big" };
    return { status: "ok", text: readFileSync(p, "utf8") };
  } catch { return { status: "unreadable" }; }
}
/** A skipped small plan still gives the scope guard its plan-scope.json: the files the task names, never an empty list (that reads as out-of-repo). An existing file is kept. */
export function seedPlanScope(runDir: string, files: string[]): void {
  if (!files.length || existsSync(join(runDir, PLAN_SCOPE_FILE))) return;
  mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, PLAN_SCOPE_FILE), JSON.stringify({ files }), "utf8");
}
/** The files the plan session named in <runDir>/plan-scope.json ({"files":[...]}); empty when missing, rejected by the guarded reader, or malformed. Never reads model prose. */
export function readPlanScope(runDir: string): string[] {
  const r = readScopeText(runDir);
  if (r.status !== "ok") return [];
  try {
    const j = JSON.parse(r.text) as { files?: unknown };
    return Array.isArray(j.files) ? [...new Set(j.files.filter((f): f is string => typeof f === "string" && f.trim() !== "").map((f) => f.trim()))] : [];
  } catch { return []; }
}
/** The one post-plan resize. S4 calls it after plan (or wall) with the worker's model; a fixed cap is returned untouched. */
/** ISSUE-ROOM (LOKI_E10_ISSUE_CAP_FACTOR, default 1.5; 1 restores the old size): a whole-issue run gets half again the time the plan's scope sizes, never past
 *  the ceiling. The scope cap was sized on single-fix tasks; an issue run also proves every acceptance item and closes what Loki hands back. Two Haiku runs
 *  with every item met in Loki's own proof run were cut off at the implement limit (about 1250 s) while closing a handed-back gap. It is a ceiling, not a
 *  wait: a run that finishes sooner ends sooner. */
export const issueCapFactor = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number((env["LOKI_E10_ISSUE_CAP_FACTOR"] ?? "").trim()); return (env["LOKI_E10_ISSUE_CAP_FACTOR"] ?? "").trim() !== "" && Number.isFinite(n) && n >= 1 && n <= 4 ? n : 1.5; };
/** ISSUE-FLOOR (LOKI_E10_ISSUE_MIN_CAP_S, default 2400; 0 turns it off): a whole-issue run is never sized below 40 minutes, whatever the plan's file count
 *  says. The size counts files the plan names, and a plan that names few (a new API in one service) sized a run at about 22 minutes; the session was cut
 *  off at 1230 s before its proof had passed once, and 0 of 9 items counted. A ceiling, not a wait. */
export const issueMinCapS = (env: NodeJS.ProcessEnv = process.env): number => { const v = (env["LOKI_E10_ISSUE_MIN_CAP_S"] ?? "").trim(), n = Number(v); return v !== "" && Number.isFinite(n) && n >= 0 ? n : 2400; };
/** RW-02 ONE ROAD: the runs that get the issue room and floor: an issue (its issue.json in the run directory, or supplied as a file in LOKI_E10_ISSUE_JSON) and a
 *  text task on the work road (types.ts WORK_ROAD_ENV). Such a task proves every acceptance item and closes what Loki hands back exactly as an issue run does; six
 *  measured text runs on unfamiliar repositories sat at the 900 s single-fix cap. */
export const issueCapRule = (runDir: string, env: NodeJS.ProcessEnv = process.env): boolean => existsSync(join(runDir, "issue.json")) || workRoadOn(env) || (!!env["LOKI_E10_ISSUE_JSON"] && existsSync(env["LOKI_E10_ISSUE_JSON"]));
/** RELEASE A CAP SIZING: the files the understand call and its content search named (<runDir>/understand.json "files", engine10/stages/plan.ts), read here
 *  because a small or normal task no longer runs the plan session whose plan-scope.json sized the cap. Regular file only, at most MAX_SCOPE_BYTES; [] otherwise. */
export function understandFiles(runDir: string): string[] {
  const p = join(runDir, "understand.json");
  try { const st = lstatSync(p); if (!st.isFile() || st.size > MAX_SCOPE_BYTES) return []; const j = JSON.parse(readFileSync(p, "utf8")) as { files?: unknown }; return Array.isArray(j.files) ? [...new Set(j.files.filter((f): f is string => typeof f === "string" && f.trim() !== "").map((f) => f.trim()))] : []; } catch { return []; }
}
/** The cap after plan: sized on the plan scope's files together with the understand call's files (scopeCapS only grows with more files, so a run that still
 *  has a plan session is never sized below the plan scope alone, and one without has the understand files in its place). A fixed cap wins. */
export function resizeCap(runDir: string, api: ProjectApi | null, subscription: boolean, fixedS?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (fixedS && fixedS > 0) return fixedS;
  const sized = scopeCapS([...new Set([...readPlanScope(runDir), ...understandFiles(runDir)])], api, subscription);
  return issueCapRule(runDir, env) ?Math.min(capCeilingS(subscription), Math.max(issueMinCapS(), Math.round(sized * issueCapFactor()))) : sized;
}
/** budgets.run_cap_s from loki.yaml text (a two-level read, like budgets.per_run). */
export function yamlRunCapS(text: string): number | null {
  const raw = yamlKey(text, "budgets", "run_cap_s");
  if (raw === null || raw.trim() === "") return null;
  const v = Number(raw);
  if (Number.isInteger(v) && v > 0) return v;
  warnBadCap("budgets.run_cap_s", raw);
  return null;
}
/** RUN-DEADLINE (LOKI_RUN_DEADLINE_S, or `loki start --max-time <s>`): an outer wall-clock limit the run must finish inside (a CI job timeout, the bench's
 *  20-minute kill). When set, the run cap is fixed at the time left of it minus DEADLINE_MARGIN_S, never more than any other fixed cap, so every stage is
 *  budgeted inside it and the machine's soft cap seals the current diff (cap.hit, NOT PROVEN "time ran out") about a minute before the deadline instead of
 *  being killed with no receipt (dev4: all 4 cap kills ran a 3600 s budget under a 1200 s kill). Measured from this process's start. Unset: unchanged. */
export const DEADLINE_MARGIN_S = 30, DEADLINE_MIN_CAP_S = 60;
/** NO-DEFAULT-BUDGET: the user's time-limit flags (`--max-time` -> LOKI_RUN_DEADLINE_S, `--verify-max-time` -> LOKI_E10_VERIFY_MAX_S). A duration is whole
 *  seconds, or a number with s, m or h (90m, 2h); null for anything else, so a bad value is refused, never read as "no limit". */
export const TIME_FLAGS: Readonly<Record<string, string>> = { "--max-time": "LOKI_RUN_DEADLINE_S", "--verify-max-time": "LOKI_E10_VERIFY_MAX_S" };
export function parseDurationS(raw: string | undefined): number | null {
  const m = /^\s*(\d+)\s*([smh]?)\s*$/.exec(raw ?? ""); if (!m) return null;
  const n = Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1); return n > 0 ? n : null;
}
export function deadlineCapS(env: NodeJS.ProcessEnv = process.env, uptimeS: number = process.uptime()): number | undefined {
  const raw = env.LOKI_RUN_DEADLINE_S; if (raw === undefined || raw.trim() === "") return undefined;
  const v = Number(raw); if (!Number.isFinite(v) || v <= 0) { warnBadCap("LOKI_RUN_DEADLINE_S", raw); return undefined; }
  return Math.max(DEADLINE_MIN_CAP_S, Math.floor(v - uptimeS - DEADLINE_MARGIN_S));
}
/** The cap the run starts with: a fixed cap if one is set, else DEFAULT_CAP_S (no plan exists yet; the worker resizes once after plan). Best effort: unreadable yaml falls back to the default. */
export function resolveRunCapS(repoDir: string, subscription: boolean, env: NodeJS.ProcessEnv = process.env): { capS: number; fixedS?: number; ceilingS: number } {
  const texts = lokiYamlTexts(repoDir);
  const first = texts.find((t) => yamlKey(t, "budgets", "run_cap_s") !== null); // the first file that sets the key wins, like resolveCap
  const yamlS = first !== undefined ? yamlRunCapS(first) : null;
  const set = fixedCapS(envCapS(env.LOKI_E10_CAP_S) ?? undefined, yamlS), dl = deadlineCapS(env), fixedS = dl === undefined ? set : Math.min(set ?? dl, dl);
  // NO-DEFAULT-BUDGET: no user time limit means no cap at all (Infinity). A limit the user set but wrote unusably (LOKI_E10_CAP_S, budgets.run_cap_s or
  // LOKI_RUN_DEADLINE_S, each already warned about) fails closed to the sized default cap, as before; so does LOKI_E10_DEFAULT_BUDGETS=1.
  const badLimit = (env.LOKI_E10_CAP_S ?? "").trim() !== "" || (first !== undefined && yamlS === null) || (env.LOKI_RUN_DEADLINE_S ?? "").trim() !== "";
  if (fixedS === undefined && !badLimit && !defaultBudgetsOn(env)) return { capS: Infinity, ceilingS: Infinity };
  return { capS: fixedS ?? DEFAULT_CAP_S, fixedS, ceilingS: fixedS ?? capCeilingS(subscription) };
}
/** The line appended to the implement brief (after the cache-stable prefix) so the model can checkpoint. */
/** Haiku arm measurement knob (LOKI_E10_TIME_NOTE=0/off/false/no): no time-budget sentence on implement or its resumes; the stage limit is enforced as before. */
export const timeNoteOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_TIME_NOTE"] ?? "").trim());
export const timeBudgetNote = (limitS: number): string => `Time budget: about ${Math.max(1, Math.round(limitS / 60))} minutes left for this session. Work in small steps, keep the test suite passing at every checkpoint, and leave the tree in a working state when time runs out.`;
/** FC-OUT-OF-REPO: the plan session's own statement that the change has no in-repo target. Fires only when plan-scope.json parsed and names zero files; a missing or malformed scope is unknown, never out-of-repo. */
export function planOutOfRepo(runDir: string): { reason: string } | null {
  const r = readScopeText(runDir);
  if (r.status !== "ok") return null;
  try {
    const j = JSON.parse(r.text) as { files?: unknown; out_of_repo?: unknown };
    if (!Array.isArray(j.files) || j.files.some((f) => typeof f === "string" && f.trim() !== "")) return null;
    const why = typeof j.out_of_repo === "string" ? j.out_of_repo.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300) : "";
    return { reason: why || "the plan named no in-repo target files" };
  } catch { return null; }
}
/** FC-OUT-OF-REPO: the plan brief line that lets the planner declare it. */
export const outOfRepoInstruction = (scopePath: string): string => `If the requested change has no target in this repository (for example the code lives in a hosted service or another repo), write {"files":[],"out_of_repo":"<one sentence why>"} to ${scopePath} and do not guess files.`;
/** FC-NO-PUSH-UNVERIFIED: the one line printed when a run that is neither VERIFIED nor NOT PROVEN (a NOT PROVEN run opens a labelled draft PR) keeps its branch local. */
export const localBranchNote = (runId: string, verdict: string, repoDir: string): string => `loki: run ${runId} sealed ${verdict}, not verified: branch loki/${runId} stays local (not pushed); inspect it in ${repoDir}\n`;
