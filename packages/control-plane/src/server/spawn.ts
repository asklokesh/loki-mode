// Start-a-run planning and spawning for the UI (CPE-07). A run is started by spawning the same `loki start` path an operator would type (argv array, no shell).
import { commandFailed } from "./error_words.ts";
import { initEmptyRepo } from "../../../../loki-ts/src/util/first_run_repo.ts";
import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { agentModelVar, LOOP_PROVIDER, REMOVED_PROVIDERS, removedProviderMessage, VALID_PROVIDERS } from "../../../../loki-ts/src/runner/types.ts";
import { findRun, keptRun, listRuns as listRecordRuns, repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { readOriginUrl, runOriginHost } from "../../../../loki-ts/src/util/engine_origin.ts";
import { parseOnce } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { HUB_URL_ENV, isLoopbackHttp } from "../shipper/discover.ts";
import { sourceId as shipSourceId } from "../shipper/ship.ts";
import { actorLabel } from "./actor.ts";

const ISSUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,8}$/;
// A free-text task: whatever a person types to describe the work (quotes, colons, parentheses, "...", several lines). It reaches `loki start` as ONE
// argv element with no shell, the same as the queue's instruction (KI1), so no character needs refusing for safety. Refused: control characters other
// than tab and newline, a leading "-" (the CLI would read it as a flag), and more than TASK_MAX characters.
export const TASK_MAX = 100_000;
/** The /v1/start and /v1/contract body cap: a task at TASK_MAX with every character JSON-escaped (a newline or tab is two) still fits, with room for the options. */
export const START_BODY_MAX = 2 * TASK_MAX + 20_000;
/** A description over this many bytes is too large for one `loki start --brief` argument (Linux caps one at 131072 bytes, MAX_ARG_STRLEN): it is written to
 *  a file and that file is started instead (briefFileArgv); the default engine takes a spec of any size as a file. */
export const BRIEF_ARGV_MAX = 100_000;
const TASK_BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const taskRefusal = (t: string): string | null => t === "" ? "describe the work, or give an issue as owner/repo#N" : t.startsWith("-") ? "the description must not start with a dash" : t.length > TASK_MAX ? `the description is ${t.length} characters; the limit is ${TASK_MAX}` : TASK_BAD.test(t) ? "the description contains a control character; paste it as plain text" : null;
const hasDotDot = (t: string): boolean => t.split(/[\\/\s]/).some((seg) => seg === "..");

/** argv with a `--brief <text>` over BRIEF_ARGV_MAX bytes replaced by a file holding the text (`loki start <file>`), written private at file(); any
 *  other argv unchanged (file() is not called). */
export function briefFileArgv(argv: string[], file: () => string): string[] {
  const i = argv.indexOf("--brief"), text = i >= 0 ? argv[i + 1] : undefined;
  if (text === undefined || Buffer.byteLength(text) <= BRIEF_ARGV_MAX) return argv;
  const f = file();
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); writeFileSync(f, text, { mode: 0o600 });
  return [...argv.slice(0, i), f, ...argv.slice(i + 2)];
}
/** briefFileArgv for a one-off check (a dry run): the file goes in a fresh private temp folder that cleanup() removes. */
export function briefFileArgvOnce(argv: string[]): { argv: string[]; cleanup: () => void } {
  let dir: string | null = null;
  const out = briefFileArgv(argv, () => { dir = mkdtempSync(join(tmpdir(), "loki-hub-brief-")); return join(dir, "brief.md"); });
  return { argv: out, cleanup: () => { if (dir) rmSync(dir, { recursive: true, force: true }); } };
}

/** Child env: the server's own secrets and bind config never reach a spawned run. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, LOKI_NO_BROWSER: "1" };
  for (const k of ["LOKI_CONTROL_TOKEN", "LOKI_CONTROL_DB", "LOKI_CONTROL_HOST", "LOKI_INCIDENT_DIR", "LOKI_INCIDENT_KEY_SHA256", "LOKI_HUB_REHEARSAL_CATALOG_SHA256", "LOKI_HUB_RECEIVER_ATTESTATION_SHA256", "LOKI_HUB_GOAL_RECEIVER", "LOKI_HUB_GOAL_OBSERVER", "LOKI_HUB_GOAL_REQUEST", "LOKI_HUB_GOAL_RESUME", "PORT"]) delete e[k];
  return e;
}

// Optional run fields, each mapped to one known loki flag (or env var) and validated against an allowlist. Nothing else is accepted.
const PROVIDERS = VALID_PROVIDERS; // the CLI's own list (loki start); a removed provider gets the CLI's migration line
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// opencode ids are provider/model, e.g. openrouter/deepseek/deepseek-v3.2 (OpenRouter through opencode).
const OPENCODE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._/:~-]{0,127}$/;
const BUDGET = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// The roles `loki start` takes a model for (--<role>-model; ROLE_FLAG_ENV in loki-ts/src/util/claude_model.ts). helper is left to Loki; escalate is set only by a person's press on a stalled run.
const ROLE_KEYS = ["plan", "dev", "test", "review", "advisor", "escalate"] as const;

/** A run may only start in a git repo, never in HOME or "/" (a "whats going on" composer message once started a coding run in the home directory). Null = allowed. */
export function repoRefusal(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  const dir = real(cwd);
  const home = real(env.HOME || homedir());
  if (dir === "/" || dir === resolve("/")) return "refusing to start a run in the filesystem root; pick a git repository";
  if (dir === home) return "refusing to start a run in your home directory; pick a project repository (a folder with its own .git)";
  for (let d = dir; d !== "/" && d !== home && d !== dirname(d); d = dirname(d)) if (existsSync(join(d, ".git"))) return null;
  return `${cwd} is not a git repository; pick a registered project repository`;
}

export type StartPlan = { ok: true; argv: string[]; cwd: string; env: Record<string, string>; newApp?: string } | { ok: false; error: string; status?: 400 | 409 };

/** A new app's name, and the folder it lives in: LOKI_APPS_DIR, else ~/loki-apps. */
export const NEW_APP = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const appsDir = (env: NodeJS.ProcessEnv = process.env): string => resolve(env.LOKI_APPS_DIR?.trim() || join(env.HOME || homedir(), "loki-apps"));
/** Folders this Hub made for a new app (a preview or a start) that may be used again while nothing but .git is in them. */
const MADE_APPS = new Set<string>();
const onlyGit = (dir: string): boolean => { try { return readdirSync(dir).every((n) => n === ".git"); } catch { return false; } };
/** Free to use again: nothing but .git, and made by this Hub or (after a restart) with no commit beyond the first. */
const freeApp = (dir: string): boolean => {
  if (!onlyGit(dir)) return false;
  if (MADE_APPS.has(dir)) return true;
  try { return Number(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim()) <= 1; } catch { return false; }
};
/** Removes a folder this Hub made for a preview when nothing but .git is in it. True when it is gone or was never made by this Hub. */
export function dropUnusedApp(cwd: string): boolean {
  if (!existsSync(cwd)) return true;
  if (!MADE_APPS.has(cwd) || dirname(cwd) !== appsDir()) return true;
  if (!onlyGit(cwd)) return false;
  try { rmSync(cwd, { recursive: true }); } catch { return false; }
  MADE_APPS.delete(cwd);
  return true;
}
export const APP_EXISTS = "A folder with this name is already there. Pick another name.";
/** Makes the folder of a new app and starts git in it as a first run in an empty folder does (branch main, a first commit, an identity when git has none): a run is refused where nothing is
 *  committed. A folder this Hub made and nobody used yet is used again. */
export async function makeAppFolder(cwd: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (existsSync(cwd)) return freeApp(cwd) ? { ok: true } : { ok: false, error: APP_EXISTS };
  try { mkdirSync(dirname(cwd), { recursive: true }); mkdirSync(cwd); } catch (e) { return { ok: false, error: (e as NodeJS.ErrnoException).code === "EEXIST" ? APP_EXISTS : "Loki could not make the folder for the new app. Check that its parent folder can be written, then press Start again." }; }
  MADE_APPS.add(cwd);
  const r = await initEmptyRepo(cwd, { ...process.env, LOKI_AUTO_GIT_INIT: undefined, LOKI_FIRST_RUN_FILES: undefined });
  if (r.fatal) { try { rmSync(cwd, { recursive: true }); } catch { /* left empty */ } MADE_APPS.delete(cwd); return { ok: false, error: "git could not start the new app's folder. Check that git is installed, then press Start again." }; }
  return { ok: true };
}

/** Registered project paths from ~/.loki/dashboard/projects.json (the `loki projects` registry), existing directories only. */
export function registryRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const j = JSON.parse(readFileSync(join(env.HOME || homedir(), ".loki", "dashboard", "projects.json"), "utf8")) as { projects?: Record<string, { path?: unknown }> };
    return Object.values(j.projects ?? {}).map((p) => (typeof p?.path === "string" ? p.path : "")).filter((p) => p && existsSync(p) && statSync(p).isDirectory());
  } catch { return []; }
}

/** Validate a start request. The repo must be one the server already knows (registry or cwd), never an arbitrary path. */
export function planStart(body: unknown, known: string[], bin = "loki", env: NodeJS.ProcessEnv = process.env): StartPlan {
  const b = (body && typeof body === "object" ? body : {}) as { new_app?: unknown; target?: unknown; repo?: unknown; model?: unknown; provider?: unknown; budget?: unknown; workspace?: unknown; roles?: unknown; split?: unknown; program?: unknown; hub?: unknown };
  if (typeof b.target !== "string") return { ok: false, error: "target must be a string" };
  const target = b.target.trim();
  const issue = ISSUE.test(target);
  const bad = issue ? null : taskRefusal(target);
  if (bad) return { ok: false, error: bad };
  // an issue or a workspace target names a place; in a description ".." is only what a person wrote ("import it from ../utils"), one argument that is never a path
  if ((issue || (b.workspace !== undefined && b.workspace !== "")) && hasDotDot(target)) return { ok: false, error: "target must not contain a .. path segment" };
  let cwd = known[0] ?? process.cwd(); // with no repo named: the Hub's own folder, which every caller lists first
  const newApp = typeof b.new_app === "string" && b.new_app !== "" ? b.new_app : undefined;
  if (b.new_app !== undefined && b.new_app !== "" && newApp === undefined) return { ok: false, error: "The new app's name must be text. Change the name and press Start again." };
  if (newApp !== undefined) {
    if (!NEW_APP.test(newApp)) return { ok: false, error: "A new app's name uses lowercase letters, digits and hyphens, up to 40 characters. Change the name and press Start again." };
    if (b.repo !== undefined && b.repo !== "") return { ok: false, error: "Pick a repository or a new app, not both. Clear one of them and press Start again." };
    if (issue) return { ok: false, error: "An issue belongs to its repository. Pick that repository, or write the idea in words to start a new app." };
    if (b.workspace !== undefined && b.workspace !== "") return { ok: false, error: "A workspace run cannot start a new app. Pick the workspace's repository, or clear the workspace." };
    cwd = join(appsDir(env), newApp);
    if (existsSync(cwd) && !freeApp(cwd)) return { ok: false, status: 409, error: APP_EXISTS };
  } else if (b.repo !== undefined && b.repo !== "") {
    if (typeof b.repo !== "string" || b.repo.includes("\0")) return { ok: false, error: "repo must be a path string" };
    // GET /v1/repos exposes display names only, so a repo may be given as a known path or as the unique display name of a known project.
    const want = resolve(b.repo);
    // The server folder is usually also a registered project, so the same folder arrives twice: one folder is one match, never an ambiguity.
    const paths = [...new Set(known.map((k) => resolve(k)))];
    const named = paths.filter((k) => basename(k) === b.repo);
    const hit = paths.find((k) => k === want) ?? (named.length === 1 ? named[0] : undefined);
    if (!hit) return { ok: false, error: named.length > 1 ? `${named.length} folders on this machine are named ${b.repo}: ${named.join(", ")}. Start the run from the one you mean with loki start` : "repo is not a known project" };
    cwd = hit;
  }
  const refusal = newApp !== undefined ? null : repoRefusal(cwd, env);
  if (refusal) return { ok: false, error: refusal };
  const f = runFlags(b, env);
  if (!f.ok) return f;
  if (b.program === true && issue) return { ok: false, error: GOAL_NOT_ISSUE };
  const { workspace } = f;
  if (workspace !== undefined && b.program === true) return { ok: false, error: "a workspace run cannot be worked as a long goal; start the goal in one repository" };
  if (workspace !== undefined && (f.provider !== undefined || f.budget !== undefined)) return { ok: false, error: "workspace runs do not take provider or budget; set them per repo in loki.yaml" };
  if (workspace !== undefined && f.roleArgs.length > 0) return { ok: false, error: "workspace runs do not take role models; set them per repo in loki.yaml" };
  if (workspace !== undefined && f.env.LOKI_E10_ATTEMPTS !== undefined) return { ok: false, error: "workspace runs do not take more than one try; ask for one try" };
  // A workspace run is `loki workspace run <name> <ref>` (the existing multi-repo path). Otherwise free text goes as an explicit brief, never auto-detected as a PRD path.
  if (workspace !== undefined) return { ok: true, argv: [bin, "workspace", "run", workspace, target], cwd, env: f.env };
  return { ok: true, argv: issue ? [bin, "start", target, ...f.flags] : [bin, "start", "--brief", target, ...f.flags], cwd, env: f.env, ...(newApp !== undefined ? { newApp } : {}) };
}

/** The run options a start carries (provider, model, budget, workspace, per-role models), each validated against its allowlist. flags holds
 *  --provider, --budget and the --<role>-model pairs; env holds the model variable (an agent other than Claude Code reads its model only from its own, agentModelVar). planStart
 *  uses it for a new run and the retry route (routes/control.ts) for the options it carries from the run it retries. */
export type RunOpts = { provider?: unknown; model?: unknown; budget?: unknown; workspace?: unknown; roles?: unknown; split?: unknown /* #815: true adds --split */; program?: unknown /* a long goal: true adds --program */; hub?: unknown /* its parts on runners: true adds --hub */; tries?: unknown /* 2 or more: LOKI_E10_ATTEMPTS, tries in all */ };
/** The most tries the engine makes (MAX_ATTEMPTS in loki-ts/src/features/attempts.ts, which would otherwise lower a larger number without a word). */
const TRIES_MAX = 6;
/** An issue as a long goal, refused here at once and in a page's words: the CLI refuses it too, in its flags' names and only after reading the issue from GitHub. */
export const GOAL_NOT_ISSUE = "A long goal starts from a sentence, not from an issue. Write what you want done, or untick the long goal box. Nothing was started.";
export function runFlags(b: RunOpts, env: NodeJS.ProcessEnv = process.env): { ok: true; flags: string[]; roleArgs: string[]; env: Record<string, string>; provider?: string; model?: string; budget?: string; workspace?: string } | { ok: false; error: string } {
  const opt = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v : "\0bad");
  const provider = opt(b.provider), model = opt(b.model), budget = opt(b.budget), workspace = opt(b.workspace);
  if (provider !== undefined && !PROVIDERS.has(provider)) return { ok: false, error: REMOVED_PROVIDERS.has(provider) ? removedProviderMessage(provider).trim() : "provider must be one of: " + [...PROVIDERS].join(", ") };
  const modelVar = agentModelVar(provider ?? env.LOKI_PROVIDER ?? ""), opencode = modelVar === "LOKI_OPENCODE_MODEL", loop = (provider ?? env.LOKI_PROVIDER) === LOOP_PROVIDER, anyId = opencode || loop;
  if (model !== undefined && !(anyId ? OPENCODE_MODEL : MODEL).test(model)) return { ok: false, error: opencode ? "model must be an opencode provider/model id such as openrouter/deepseek/deepseek-v3.2" : loop ? "model must be a model id such as openrouter/deepseek/deepseek-v3.2, or the id your own server gives it" : "model must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}" };
  if (budget !== undefined && (!BUDGET.test(budget) || Number(budget) <= 0)) return { ok: false, error: "budget must be a positive USD amount such as 5 or 5.00" };
  if (workspace !== undefined && !WORKSPACE.test(workspace)) return { ok: false, error: "workspace must be a workspace name from loki.yaml (letters, digits, _ -)" };
  if (b.split !== undefined && b.split !== null && typeof b.split !== "boolean") return { ok: false, error: "split must be true or false" };
  if (b.program !== undefined && b.program !== null && typeof b.program !== "boolean") return { ok: false, error: "program must be true or false" };
  if (b.hub !== undefined && b.hub !== null && typeof b.hub !== "boolean") return { ok: false, error: "hub must be true or false" };
  if (b.hub === true && b.program !== true) return { ok: false, error: "Runners for the parts go with a long goal: tick the long goal too." };
  if (b.program === true && b.split === true) return { ok: false, error: "choose one: a long goal is already worked in parts, so it does not take split" };
  const tries = b.tries ?? 1;
  if (typeof tries !== "number" || !Number.isInteger(tries) || tries < 1 || tries > TRIES_MAX) return { ok: false, error: `tries must be a whole number from 1 to ${TRIES_MAX}` };
  if (tries > 1 && (b.program === true || b.split === true)) return { ok: false, error: "more than one try is for one run in one piece: untick the long goal or the split, or ask for one try" };
  // Per-role models: one fixed `--<role>-model V` pair each, validated like `model`. An unknown role key is refused, never passed on.
  const roleArgs: string[] = [];
  if (b.roles !== undefined && b.roles !== null) {
    if (typeof b.roles !== "object" || Array.isArray(b.roles)) return { ok: false, error: "roles must be an object such as {\"plan\":\"opus\"}" };
    for (const [k, raw] of Object.entries(b.roles as Record<string, unknown>)) {
      if (!(ROLE_KEYS as readonly string[]).includes(k)) return { ok: false, error: `unknown role '${k}' (${ROLE_KEYS.join(", ")})` };
      const v = opt(raw);
      if (v === undefined) continue;
      if (!(anyId ? OPENCODE_MODEL : MODEL).test(v)) return { ok: false, error: `${k} model must be ${opencode ? "an opencode provider/model id" : loop ? "a model id such as openrouter/deepseek/deepseek-v3.2, or the id your own server gives it" : "haiku, sonnet, opus or a model id"}` };
      roleArgs.push(`--${k}-model`, v);
    }
  }
  const runEnv: Record<string, string> = { ...(model === undefined ? {} : { [modelVar ?? "LOKI_SESSION_MODEL"]: model }), ...(b.program === true ? { LOKI_PLAN_WAIT: process.env.LOKI_PLAN_WAIT ?? "10m" } : {}), ...(tries > 1 ? { LOKI_E10_ATTEMPTS: String(tries) } : {}) }; // a long goal waits for a person to change a line of its plan; the Hub's own setting wins
  const flags = [...(provider !== undefined ? ["--provider", provider] : []), ...(budget !== undefined ? ["--budget", budget] : []), ...roleArgs, ...(b.split === true ? ["--split"] : []), ...(b.program === true && b.hub === true ? ["--hub"] : []), ...(b.program === true ? ["--program"] : [])]; // --program stays the last word: routes/start.ts reads it there
  return { ok: true, flags, roleArgs, env: runEnv, ...(provider !== undefined ? { provider } : {}), ...(model !== undefined ? { model } : {}), ...(budget !== undefined ? { budget } : {}), ...(workspace !== undefined ? { workspace } : {}) };
}

export const MANY_MAX = 20, PARALLEL_MAX = 4, PARALLEL_DEFAULT = 3;
/** A start-issues request with its numbers and options checked. Order of the refusals: numbers, per_run_usd (only when one is given; none means no cost cap), parallel, where, checkout. */
export type ManyBody = { repo: string; numbers: number[]; where: "managed" | "checkout"; checkout: string | null; per_run_usd: number | null; parallel: number };
export function checkMany(body: unknown): { ok: true; b: ManyBody } | { ok: false; error: string } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (typeof b.repo !== "string" || b.repo === "") return { ok: false, error: "repo must be owner/name of a known repository" };
  const n = b.numbers;
  if (!Array.isArray(n) || n.length === 0) return { ok: false, error: "numbers must list at least one issue number" };
  if (n.length > MANY_MAX) return { ok: false, error: `numbers lists at most ${MANY_MAX} issues at once` };
  if (!n.every((x) => typeof x === "number" && Number.isSafeInteger(x) && x > 0 && x < 1e9)) return { ok: false, error: "numbers must be positive whole issue numbers" };
  if (new Set(n).size !== n.length) return { ok: false, error: "numbers must not repeat an issue" };
  // per_run_usd is optional: absent, null or empty means no cost cap (each run continues until it is done); given, it must be a positive amount
  const raw = b.per_run_usd, noCap = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
  const usd = noCap ? "" : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : typeof raw === "string" ? raw.trim() : "\u0000";
  if (!noCap && (!BUDGET.test(usd) || !(Number(usd) > 0))) return { ok: false, error: "per_run_usd must be a positive USD amount per run such as 5 or 5.50, or left empty for no cost cap" };
  const par = b.parallel === undefined || b.parallel === null ? PARALLEL_DEFAULT : b.parallel;
  if (typeof par !== "number" || !Number.isInteger(par) || par < 1 || par > PARALLEL_MAX) return { ok: false, error: `parallel must be a whole number from 1 to ${PARALLEL_MAX}` };
  const where = b.where === undefined ? "managed" : b.where;
  if (where !== "managed" && where !== "checkout") return { ok: false, error: "where must be managed or checkout" };
  const checkout = b.checkout === undefined || b.checkout === null || b.checkout === "" ? null : b.checkout;
  if (where === "checkout" && (typeof checkout !== "string" || !/^[0-9a-f]{16}$/.test(checkout))) return { ok: false, error: "checkout must be the id of a folder that has run Loki on this repository" };
  if (where === "managed" && checkout !== null) return { ok: false, error: "checkout is only for where: checkout" };
  return { ok: true, b: { repo: b.repo, numbers: n as number[], where, checkout: checkout as string | null, per_run_usd: noCap ? null : Number(usd), parallel: par } };
}

/** The shared total a several-issue start is held to: the per-run cap times the count, in whole cents (5.55 x 3 is 16.65, never 16.649999). */
export const manyTotalUsd = (perRun: number, count: number): string => { const c = Math.round(perRun * 100) * count; return c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2); };
/** Plans the one detached `loki start` of a Hub multi-issue start (plan 2026-12-09 section 10). recordDirs are the record directories of the
 *  repository the route resolved (the first that holds record.json is used). Two or more issues: `loki start <ref...> --parallel K --max-cost <total>`.
 *  --max-cost carries the total (per-run cap times the count) and LOKI_START_RUN_CAP_USD the cap per run: the CLI reads it (issues_run.ts
 *  runCapPool) and gives each child its own cap, reserved against the total. One issue: `loki start <ref> --isolation worktree --max-cost <usd>`.
 *  With no per_run_usd neither --max-cost nor LOKI_START_RUN_CAP_USD is passed: no cost cap, each run continues until it is done. cwd is the record directory (not a git repository, so the CLI takes the managed worktree path) or, for where: checkout, the
 *  folder the record registered under that id (kind user, still a git repository, its source id unchanged). argv only, no shell. */
export function planMany(body: unknown, recordDirs: string[], bin = "loki", env: NodeJS.ProcessEnv = process.env): { ok: true; argv: string[]; cwd: string; env: Record<string, string> } | { ok: false; error: string } {
  const m = checkMany(body);
  if (!m.ok) return m;
  const dir = recordDirs.find((d) => { try { return statSync(join(d, "record.json")).isFile(); } catch { return false; } });
  if (!dir) return { ok: false, error: "this repository has no record on this machine yet; run loki start once in a checkout of it" };
  let slug: string, recKey = "";
  try {
    const rec = JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as { id?: unknown; display?: unknown };
    const segs = typeof rec.id === "string" ? rec.id.split("/") : [];
    recKey = typeof rec.id === "string" ? rec.id : "";
    if (segs[0] !== "github.com" || segs.length !== 3) return { ok: false, error: "starting issues needs a GitHub repository" };
    slug = typeof rec.display === "string" && rec.display.toLowerCase() === `${segs[1]}/${segs[2]}` ? rec.display : `${segs[1]}/${segs[2]}`;
  } catch { return { ok: false, error: "this repository's record cannot be read" }; }
  if (!ISSUE.test(`${slug}#1`)) return { ok: false, error: "this repository's name cannot be used in an issue reference" };
  let cwd = dir;
  if (m.b.where === "checkout") {
    let path = "";
    try {
      const j = JSON.parse(readFileSync(join(dir, "checkouts", `${m.b.checkout}.json`), "utf8")) as { path?: unknown; source_id?: unknown; kind?: unknown };
      if (j.source_id === m.b.checkout && j.kind === "user" && typeof j.path === "string") path = j.path;
    } catch { /* not registered */ }
    let real = "";
    try { real = realpathSync(path); } catch { real = ""; }
    if (!real || !statSync(real).isDirectory() || shipSourceId(real) !== m.b.checkout) return { ok: false, error: "checkout is not a folder of this repository on this machine" };
    // never the folder's path in an answer (it goes back to the page and into the audit row); and the folder must still be a clone of THIS repository
    if (repoRefusal(real, env)) return { ok: false, error: "the chosen folder is no longer a git repository; pick another folder or Loki's own copy" };
    let key: string | null = null;
    try { key = repoId(real).key; } catch { key = null; }
    if (key !== recKey) return { ok: false, error: "the chosen folder is not a clone of this repository any more; pick another folder or Loki's own copy" };
    cwd = real;
  }
  const refs = m.b.numbers.map((n) => `${slug}#${n}`), cap = m.b.per_run_usd;
  // no cap given: no --max-cost and no LOKI_START_RUN_CAP_USD, so nothing stops a run for cost (founder rule: complete end to end unless the user set a cap)
  const capArgs = cap === null ? [] : ["--max-cost", refs.length === 1 ? String(cap) : manyTotalUsd(cap, refs.length)];
  const argv = refs.length === 1 ? [bin, "start", refs[0]!, "--isolation", "worktree", ...capArgs] : [bin, "start", ...refs, "--parallel", String(m.b.parallel), ...capArgs];
  // a managed start's cwd is the record directory: git must never find an enclosing work tree above it (a HOME that is itself a repository)
  return { ok: true, argv, cwd, env: { ...(cap === null ? {} : { LOKI_START_RUN_CAP_USD: String(cap) }), LOKI_START_PARALLEL: String(m.b.parallel), ...(m.b.where === "managed" ? { GIT_CEILING_DIRECTORIES: cwd } : {}) } };
}

/** Hub: the command that publishes a finished run whose pull request was not opened (push its branch, open the pull request): `loki start --resume
 *  <run id>` in the run's checkout (loki-ts/src/util/run_outputs.ts publishFinished). The one place its argv is spelled: the publish route
 *  (routes/decisions.ts) runs it and the run page shows it for a terminal. */
export const PUBLISH_ARGV = (bin: string, runId: string): string[] => [bin, "start", "--resume", runId];

/** Run a command to completion (no shell, the stripped child env) and keep its exit code, stdout and stderr apart, each capped at 64 KB. Never
 *  rejects: a command that cannot start or runs past timeoutMs gives exit null and says why in stderr. */
export function runCollect(argv: string[], cwd: string, timeoutMs = 300_000, receipts?: readonly import("../../../../loki-ts/src/ship/environments.ts").WorkerReceipt[]): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const [cmd, ...args] = argv;
    const cap = (s: string): string => (s.length > 65_536 ? s.slice(0, 65_536) : s);
    const refused = { exit: null, stdout: "", stderr: "The Hub could not pass the worker evidence to delivery." };
    try {
      // Only the two fixed Hub step commands receive worker paths. Never pass them in argv or the environment.
      let input: Buffer | undefined;
      if (args.includes("--receipts-stdin")) return done(refused);
      if (receipts?.length) {
        if (args[0] !== "deliver" || args[1] !== "step" || args.at(-1) !== "--json" ||
            !(args.length === 3 || (args.length === 5 && args[2] === "--expected-repo" && receipts.every(w => w.repo === args[3])))) return done(refused);
        input = Buffer.from(JSON.stringify(receipts));
        if (input.length > 1 << 20) return done(refused);
        args.push("--receipts-stdin");
      }
      let sent = !input, failed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const child = execFile(cmd!, args, { cwd, shell: false, timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...childEnv(), LOKI_CONTROL: "0" } }, (e, stdout, stderr) => {
        clearTimeout(timer);
        if (!sent || failed) return done(refused);
        if (!e) return done({ exit: 0, stdout: cap(String(stdout)), stderr: cap(String(stderr)) });
        const ex = e as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        if (ex.killed) return done({ exit: null, stdout: cap(String(stdout ?? "")), stderr: cap(`${stderr ?? ""}\nstopped after ${timeoutMs / 1000} seconds`.trim()) });
        done({ exit: typeof ex.code === "number" ? ex.code : null, stdout: cap(String(stdout ?? "")), stderr: cap(String(stderr ?? "") || (typeof ex.code === "number" ? "" : `could not run ${cmd}: ${ex.message}`)) });
      });
      if (input) {
        const pipe = child.stdin;
        const abort = () => {
          failed = true;
          clearTimeout(timer);
          child.kill();
        };
        if (!pipe) return abort();
        // A delivery may run without a deadline, but its initial evidence transfer must finish promptly.
        timer = setTimeout(abort, 15_000);
        pipe.on("error", abort);
        pipe.once("finish", () => { clearTimeout(timer); sent = true; });
        try { pipe.end(input); } catch { abort(); }
      }
    } catch (e) { done({ exit: null, stdout: "", stderr: `could not run ${cmd}: ${(e as Error).message}` }); }
  });
}

/** How a spawned start ended: the exit code, or the signal that ended it (both null while it runs or when it never started). */
export type OnExit = (code?: number | null, signal?: NodeJS.Signals | null) => void;
/** Spawn detached with no shell; resolves with the pid once the process exists, or an error if it cannot be launched. With o.logFile, stdout and
 *  stderr go to that file (opened 0600, appended; the child writes it directly, so a Hub restart never breaks the run's output), else nowhere. */
export function spawnStart(argv: string[], cwd: string, onExit: OnExit = () => {}, extraEnv: Record<string, string> = {}, o: { logFile?: string } = {}): Promise<{ pid: number } | { error: string }> {
  return new Promise((done) => {
    let fd: number | null = null;
    const closeFd = (): void => { if (fd !== null) { try { closeSync(fd); } catch { /* already closed */ } fd = null; } };
    try {
      const [cmd, ...args] = argv;
      if (o.logFile) { fd = openSync(o.logFile, "a", 0o600); try { fchmodSync(fd, 0o600); } catch { /* best effort */ } }
      const child = spawn(cmd!, args, { cwd, detached: true, stdio: fd === null ? "ignore" : ["ignore", fd, fd], shell: false, env: { ...childEnv(), ...extraEnv } });
      child.once("exit", (code, signal) => onExit(code, signal));
      child.once("error", (e) => { closeFd(); onExit(null, null); done({ error: `could not start loki: ${e.message}` }); });
      child.once("spawn", () => { closeFd(); child.unref(); done({ pid: child.pid ?? 0 }); });
    } catch (e) { closeFd(); done({ error: `could not start loki: ${(e as Error).message}` }); }
  });
}

// ---- HUB-ACTIONS: the truth about a start the Hub spawned (one record per click) ----
// A click that spawns `loki start` (or `loki answer`) gets a start request: its output goes to <requests dir>/<id>.log (0600, under the Hub's own
// state directory, the child env has no Hub token), its exit is kept, and the run it began is found once that run wrote run.started in its own
// events.jsonl. The route waits a few seconds before it answers, so a start the CLI refuses at once (the rerun guard, a bad flag, a folder already
// in use) is answered with the CLI's own sentence, never with "started". GET /v1/start-requests/:id (routes/start.ts) reads the state back.
export type StartState = "starting" | "running" | "refused" | "exited";
export interface FoundRun { run_id: string; source_id: string; folder: string; issue?: number }
export interface StartRequest {
  id: string; kind: string; target: string | null; created_ms: number; pid: number; command: string; cwd: string; recordDir: string | null; issues: number[];
  exit?: number | null; signal?: string | null; ended_ms?: number; log: string | null; runs: FoundRun[]; opts: RunOpts | null;
  note?: { text: string; status: "pending" | "delivered" | "not_delivered"; reason: string | null; run_id?: string };
}
export type IssueRunReference = { number: number; state: "pending" | "missing" | "ambiguous" } | { number: number; state: "exact"; source_id: string; run_id: string };
export interface StartView { id: string; kind: string; state: StartState; run_id: string | null; source_id: string | null; runs: { run_id: string; source_id: string }[]; issue_runs?: IssueRunReference[]; reason: string | null; /** what the command printed, when reason is not all of it */ command_said?: string; exit: number | null; pid: number; command: string; created_at: string; ended_at: string | null; tail: string[]; note: { status: string; reason: string | null } | null }
export const START_WATCH_MS = 4000, START_FIND_MS = 15 * 60_000, START_KEEP = 200;
export const ISSUE_OF = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;

export type LocalIssueBatchPin = {
  host: "github.com"; record_sha256: string;
  checkout?: { source: string; sha256: string };
};
function issueFolderPin(dir: string): string {
  const real = realpathSync(dir), s = statSync(real, { bigint: true });
  if (real !== dir || !s.isDirectory() || s.ino <= 0n || s.birthtimeNs <= 0n) throw new Error("Issue folder identity unavailable");
  return createHash("sha256").update(JSON.stringify([real, String(s.dev), String(s.ino), String(s.birthtimeNs)])).digest("hex");
}
export function localIssueBatchPin(record: string, checkout: string, repo: string): LocalIssueBatchPin | null {
  try {
    const recordFile = join(record, "record.json");
    if (realpathSync(recordFile) !== recordFile) return null;
    const meta: unknown = parseOnce(readFileSync(recordFile, "utf8"), "issue repository record");
    if (!meta || typeof meta !== "object" || !("id" in meta) || meta.id !== "github.com/" + repo) return null;
    const record_sha256 = issueFolderPin(record);
    if (checkout === record) return { host: "github.com", record_sha256 };
    if (runOriginHost(checkout, readOriginUrl(checkout), repo) !== "github.com") return null;
    return { host: "github.com", record_sha256, checkout: { source: shipSourceId(checkout), sha256: issueFolderPin(checkout) } };
  } catch { return null; }
}

/** A stored event and an independent local record must identify the same original issue start. */
export function retainedIssueRun(record: string, pin: LocalIssueBatchPin, repo: string, watch: string,
    number: number, source: string, run: string): boolean {
  if (!/^[a-f0-9]{16}$/.test(source) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(run) || run.includes("..")) return false;
  try {
    const found = findRun(source, run);
    if (!found || found.dir !== record || found.start.issue !== number || found.start.source_id !== source ||
        found.start.kind !== (pin.checkout ? "user" : "managed") ||
        (!pin.checkout && !found.start.path.startsWith(join(record, "worktrees") + sep))) return false;
    const current = localIssueBatchPin(record, pin.checkout ? found.start.path : record, repo);
    if (!current || current.host !== pin.host || current.record_sha256 !== pin.record_sha256 ||
        current.checkout?.source !== pin.checkout?.source || current.checkout?.sha256 !== pin.checkout?.sha256 ||
        (pin.checkout && source !== pin.checkout.source)) return false;
    const copy = keptRun(source, run), dir = join(found.start.path, ".loki", "runs", run);
    const paths = [dir, ...(copy === join(record, "runs", run) ? [copy] : [])];
    return paths.some(folder => {
      const path = join(folder, "events.jsonl");
      try {
        if (realpathSync(path) !== path) return false;
        const fd = openSync(path, "r");
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) return false;
          const bytes = Buffer.alloc(64 * 1024), n = readSync(fd, bytes, 0, bytes.length, 0), newline = bytes.subarray(0, n).indexOf(10);
          if (newline < 0) return false;
          const e = parseOnce(bytes.subarray(0, newline).toString("utf8"), "original issue run") as {
            seq?: unknown; type?: unknown; run?: unknown; data?: Record<string, unknown>;
          } | null;
          return e?.seq === 0 && e.type === "run.started" && e.run === run &&
            e.data?.hub_issue_request === watch && e.data.origin_host === pin.host &&
            typeof e.data.origin_repo === "string" && e.data.origin_repo.toLowerCase() === repo &&
            typeof e.data.issue_ref === "string" && e.data.issue_ref.toLowerCase() === `${repo}#${number}`;
        } finally { closeSync(fd); }
      } catch { return false; }
    });
  } catch { return false; }
}

/** The child env that points a run at the Hub the click came from (discover.ts HUB_URL_ENV), when that Hub is on a loopback http address, and
 *  (RELEASE C) LOKI_STARTED_BY=hub:<who clicked>, which the run records on run.started (e10ext/runner_report.ts startedBy). */
export function hubEnv(requestUrl: string | undefined): Record<string, string> {
  const by = { LOKI_STARTED_BY: `hub:${actorLabel().replace(/[^\w@.:-]+/g, "-").slice(0, 60)}` };
  try { const o = new URL(requestUrl ?? "").origin; return isLoopbackHttp(o) ? { [HUB_URL_ENV]: o, ...by } : by; } catch { return by; }
}

/** The last lines of a log, read from its end (at most 16 KB), secrets redacted, control characters dropped. */
export function logTail(file: string | null, lines = 12): string[] {
  if (!file) return [];
  try {
    const st = statSync(file), n = Math.min(st.size, 16_384), buf = Buffer.alloc(n), fd = openSync(file, "r");
    try { readSync(fd, buf, 0, n, st.size - n); } finally { closeSync(fd); }
    return buf.toString("utf8").split(/\r?\n/).map((l) => redactSecrets(l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")).trimEnd()).filter((l) => l.trim() !== "").slice(-lines);
  } catch { return []; }
}
/** The CLI's own sentence for why it stopped: its last `loki:` or `engine10:` line (prefix dropped), else its last line. */
export function cliReason(tail: string[]): string | null {
  const own = [...tail].reverse().find((l) => /^\s*(loki|engine10|start|loki start):\s/.test(l)) ?? tail[tail.length - 1];
  if (!own) return null;
  const t = own.replace(/^\s*(?:loki start|loki|engine10|start):\s*/, "").trim();
  return t.length > 600 ? `${t.slice(0, 597)}...` : t;
}

/** True when the run's own events.jsonl holds one of the begin events (run.started; run.resumed for a resume) stamped at or after `after`: a run
 *  folder touched since the click (its ship.json, a steer) is not a new run. Reads at most 8 MB. */
const beganIn = (folder: string, run: string, after: number, types: readonly string[], pin?: { id: string; issue: string }): boolean => {
  try {
    const f = join(folder, ".loki", "runs", run, "events.jsonl"), fd = openSync(f, "r"), size = Math.min(statSync(f).size, 8 << 20), buf = Buffer.alloc(size);
    try { readSync(fd, buf, 0, size, 0); } finally { closeSync(fd); }
    for (const l of buf.toString("utf8").split("\n")) {
      if (!l.includes('"run.')) continue;
      try {
        const e = JSON.parse(l) as { type?: unknown; ts?: unknown; data?: { hub_issue_request?: unknown; issue_ref?: unknown } };
        if (typeof e.type !== "string" || !types.includes(e.type) || typeof e.ts !== "string" || Date.parse(e.ts) < after || !Number.isFinite(Date.parse(e.ts))) continue;
        if (!pin || (e.data?.hub_issue_request === pin.id && typeof e.data.issue_ref === "string" && e.data.issue_ref.toLowerCase() === pin.issue)) return true;
      } catch { /* torn line */ }
    }
    return false;
  } catch { return false; }
};
/** The runs a start began: a start line in the record (any issue of the request, started after the click) or a new run folder in the folder it ran
 *  in, each counted only once that run's own events.jsonl holds run.started stamped after the click (a start line alone is written before the rerun
 *  guard; a folder's mtime moves for other reasons). A resume counts its run.resumed. */
export function findStartedRuns(r: Pick<StartRequest, "created_ms" | "cwd" | "recordDir" | "issues" | "kind"> & Partial<Pick<StartRequest, "id" | "target">>): FoundRun[] {
  // An assigned plan is an in-process reservation. Do not attribute an
  // unrelated run discovered by time and directory to its watch.
  if (r.kind === "goal.start" || r.kind === "goal.resume") return [];
  const after = r.created_ms - 2000, out: FoundRun[] = [], seen = new Set<string>(), types = r.kind === "run.resume" ? ["run.resumed"] : ["run.started"];
  const issueStart = r.kind === "run.start_issues";
  const add = (folder: string, run: string, issue?: number): void => {
    const pin = issueStart && r.id && r.target && issue !== undefined ? { id: r.id, issue: `${r.target.toLowerCase()}#${issue}` } : undefined;
    const source_id = shipSourceId(folder), key = issueStart ? `${source_id}/${run}` : run;
    if ((issueStart && !pin) || seen.has(key) || !beganIn(folder, run, after, types, pin)) return;
    seen.add(key); out.push({ run_id: run, source_id, folder, ...(issueStart ? { issue } : {}) });
  };
  if (r.recordDir) {
    for (const { start } of listRecordRuns(r.recordDir)) {
      const at = Date.parse(start.started_at);
      if (!Number.isFinite(at) || at < after || (r.issues.length > 0 && (start.issue === null || !r.issues.includes(start.issue)))) continue;
      add(start.path, start.run_id, start.issue ?? undefined);
    }
  }
  if (!issueStart && r.cwd !== r.recordDir) {
    try {
      const root = join(r.cwd, ".loki", "runs");
      for (const d of readdirSync(root)) { try { if (statSync(join(root, d)).mtimeMs >= after) add(r.cwd, d); } catch { /* vanished */ } }
    } catch { /* no runs folder yet */ }
  }
  return out;
}

/** The Hub's start requests: in memory (the newest START_KEEP), each with its log file on disk. */
export class StartRequests {
  private all = new Map<string, StartRequest>();
  private waiters = new Map<string, (() => void)[]>();
  /** Called once per newly found run of a request (routes/control.ts delivers a send-back note through it). */
  readonly found: ((r: StartRequest, runs: FoundRun[]) => void)[] = [];
  constructor(readonly dir: string | null) {}
  /** A new request and its log file (null when the directory cannot be made: the output is then not kept, which the view says). */
  open(o: { kind: string; target: string | null; cwd: string; recordDir?: string | null; issues?: number[]; opts?: RunOpts | null; note?: string | null }, retainedWatch?: string): StartRequest {
    if (retainedWatch !== undefined && (!(o.kind === "goal.start" || o.kind === "goal.resume") || !/^rq-[0-9]{14}-[a-f0-9]{8}$/.test(retainedWatch)))
      throw new Error("invalid retained start watch");
    const id = retainedWatch ?? `rq-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
    let log: string | null = null;
    if (this.dir) {
      try { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700); log = join(this.dir, `${id}.log`); this.prune(); } catch { log = null; }
    }
    const r: StartRequest = { id, kind: o.kind, target: o.target, created_ms: Date.now(), pid: 0, command: "", cwd: o.cwd, recordDir: o.recordDir ?? null, issues: o.issues ?? [], log, runs: [], opts: o.opts ?? null, ...(o.note ? { note: { text: o.note, status: "pending", reason: null } } : {}) };
    this.all.set(id, r);
    while (this.all.size > START_KEEP) this.all.delete(this.all.keys().next().value!);
    return r;
  }
  get(id: string): StartRequest | undefined { return this.all.get(id); }
  /** The options a Hub start of this run was given (provider, model, budget, roles), or null when the Hub did not start it or did not keep them. */
  optsOf(runId: string): RunOpts | null {
    if (!this.dir || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) return null;
    try { const j = JSON.parse(readFileSync(join(this.dir, "runs", `${runId}.json`), "utf8")) as { opts?: unknown }; return j.opts && typeof j.opts === "object" && !Array.isArray(j.opts) ? j.opts as RunOpts : null; } catch { return null; }
  }
  /** The spawned process exited: keep its code and look once more for the run it began. */
  exited(r: StartRequest, code: number | null | undefined, signal: string | null | undefined): void {
    r.exit = code ?? null; r.signal = signal ?? null; r.ended_ms = Date.now();
    this.look(r); this.wake(r.id);
  }
  /** Looks for the run(s) the request began; tells onFound once per new run. */
  look(r: StartRequest): void {
    const found = findStartedRuns(r).filter((f) => !r.runs.some((x) => x.run_id === f.run_id && (r.kind !== "run.start_issues" || x.source_id === f.source_id)));
    if (found.length === 0) return;
    r.runs.push(...found);
    if (r.opts && this.dir) for (const f of found) { // the options the user gave this start, so a retry of its run carries them (routes/control.ts)
      try { mkdirSync(join(this.dir, "runs"), { recursive: true, mode: 0o700 }); writeFileSync(join(this.dir, "runs", `${f.run_id}.json`), `${JSON.stringify({ request_id: r.id, kind: r.kind, opts: r.opts })}\n`, { mode: 0o600 }); } catch { /* not remembered: a retry carries what the run recorded */ }
    }
    for (const h of this.found) { try { h(r, found); } catch { /* never breaks the watch */ } }
    this.wake(r.id);
  }
  private wake(id: string): void { for (const w of this.waiters.get(id) ?? []) w(); this.waiters.delete(id); }
  /** Started: keep looking for its run in the background (unref'd, every 500 ms, at most START_FIND_MS or until it ended and was looked at). */
  follow(r: StartRequest): void {
    const t = setInterval(() => {
      if (r.runs.length > 0 && (r.exit !== undefined || (r.kind !== "run.start_issues" && r.issues.length <= 1))) { clearInterval(t); return; }
      if (r.exit !== undefined || Date.now() - r.created_ms > START_FIND_MS) { this.look(r); clearInterval(t); return; }
      this.look(r);
    }, 500);
    t.unref();
  }
  /** Waits up to ms for the first answer worth giving: the process ended, or its run wrote run.started. */
  settle(r: StartRequest, ms: number): Promise<void> {
    if (ms <= 0 || r.exit !== undefined || r.runs.length > 0) return Promise.resolve();
    return new Promise((done) => {
      const t = setTimeout(() => { clearInterval(p); done(); }, ms);
      const p = setInterval(() => { this.look(r); if (r.runs.length > 0 || r.exit !== undefined) { clearTimeout(t); clearInterval(p); done(); } }, 150);
      const list = this.waiters.get(r.id) ?? []; list.push(() => { clearTimeout(t); clearInterval(p); done(); }); this.waiters.set(r.id, list);
    });
  }
  view(r: StartRequest): StartView {
    const tail = logTail(r.log), alive = r.exit === undefined;
    // refused needs proof: a non-zero exit code or a signal. An exit that reports neither (a spawn seam's bare callback) is only "exited".
    const failed = (typeof r.exit === "number" && r.exit !== 0) || !!r.signal;
    const state: StartState = r.runs.length > 0 ? (alive ? "running" : "exited") : alive ? "starting" : failed ? "refused" : "exited";
    const reason = state === "refused" ? (cliReason(tail) ?? (r.signal ? `loki stopped on ${r.signal} before its run began` : `loki exited with code ${r.exit} before its run began`))
      : state === "exited" && r.runs.length === 0 ? cliReason(tail) : null;
    const first = r.runs[0], told = reason === null ? null : commandFailed(tail.join("\n"), START_FAILED, reason);
    const issue_runs = r.kind === "run.start_issues" ? r.issues.map((number): IssueRunReference => {
      const matches = r.runs.filter((run) => run.issue === number);
      const match = matches[0];
      if (matches.length === 1 && match) return { number, state: "exact", source_id: match.source_id, run_id: match.run_id };
      return { number, state: matches.length > 1 ? "ambiguous" : alive ? "pending" : "missing" };
    }) : undefined;
    return { id: r.id, kind: r.kind, state, ...(issue_runs ? { issue_runs } : {}), run_id: first?.run_id ?? null, source_id: first?.source_id ?? null, runs: r.runs.map((x) => ({ run_id: x.run_id, source_id: x.source_id })), reason: told?.error ?? null, ...(told?.command_said ? { command_said: told.command_said } : {}), exit: alive ? null : r.exit ?? null, pid: r.pid, command: r.command, created_at: new Date(r.created_ms).toISOString(), ended_at: r.ended_ms ? new Date(r.ended_ms).toISOString() : null, tail: r.log ? tail : ["this start's output was not kept: the Hub could not write its requests folder"], note: r.note ? { status: r.note.status, reason: r.note.reason } : null };
  }
  /** Keeps the newest START_KEEP log files. */
  private prune(): void {
    if (!this.dir) return;
    try {
      const files = readdirSync(this.dir).filter((f) => /^rq-[0-9]{14}-[0-9a-f]{8}\.(log|brief\.md)$/.test(f)), ids = [...new Set(files.map((f) => f.slice(0, 26)))].sort();
      const drop = new Set(ids.slice(0, Math.max(0, ids.length - START_KEEP + 1))); // a request's brief file goes with its log
      for (const f of files) if (drop.has(f.slice(0, 26))) rmSync(join(this.dir, f), { force: true });
    } catch { /* best effort */ }
  }
}

/** Run `loki start ... --dry-run` (no shell) and collect its output: flags validated, preflight run, nothing spent. Output is capped; never rejects. */
export function runCheck(argv0: string[], cwd: string, extraEnv: Record<string, string> = {}, timeoutMs = 60_000): Promise<{ exit: number | null; output: string }> {
  const { argv, cleanup } = briefFileArgvOnce(argv0);
  return new Promise<{ exit: number | null; output: string }>((done) => {
    const [cmd, ...args] = argv;
    const cap = (s: string): string => (s.length > 16_384 ? s.slice(0, 16_384) + "\n[output cut at 16 KB]" : s);
    try {
      execFile(cmd!, args, { cwd, shell: false, timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...childEnv(), LOKI_CONTROL: "0", ...extraEnv } }, (e, stdout, stderr) => {
        const output = cap(`${stdout}${stderr}`.trim());
        if (!e) return done({ exit: 0, output });
        const ex = e as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        if (ex.killed) return done({ exit: null, output: cap(`${output}\nchecking took longer than ${timeoutMs / 1000} seconds and was stopped`.trim()) });
        done({ exit: typeof ex.code === "number" ? ex.code : null, output: output || `could not run loki: ${ex.message}` });
      });
    } catch (e) { done({ exit: null, output: `could not run loki: ${(e as Error).message}` }); }
  }).finally(cleanup);
}

/** Spawns one start for a request and waits up to watchMs for its first true answer (routes/start.ts and routes/control.ts). The request's log
 *  file takes the output; onExit runs after the request has kept the exit. Error: the process could not be launched at all. */
export async function spawnWatched(d: { requests: StartRequests; spawnImpl: typeof spawnStart; watchMs: number }, r: StartRequest, argv: string[], cwd: string, env: Record<string, string>, onExit: OnExit = () => {}): Promise<{ error: string } | { view: StartView }> {
  // a description too large for one argument is started as a file kept beside the request's log, and pruned with it
  argv = briefFileArgv(argv, () => r.log ? r.log.replace(/\.log$/, ".brief.md") : join(cwd, ".loki", "hub-briefs", `${r.id}.md`));
  r.command = argv.slice(1).join(" ");
  const res = await d.spawnImpl(argv, cwd, (code, signal) => { d.requests.exited(r, code, signal); onExit(code, signal); }, env, r.log ? { logFile: r.log } : {});
  if ("error" in res) return res;
  r.pid = res.pid;
  d.requests.follow(r);
  await d.requests.settle(r, d.watchMs);
  return { view: d.requests.view(r) };
}
/** What a page says of a start that ended before its run began, when the command's own line is not one a person reads. */
const START_FAILED = "Loki could not start this, and nothing is running for it. Read what the command said, then start it again.";
/** The click's answer: refused (409, the CLI's own sentence, code cli_refused) when the process already ended non-zero with no run begun, else ok
 *  with the state so far and where to poll. pid and command stay for the older page. */
export function startAnswer(v: StartView, extra: Record<string, unknown> = {}): { status: 200 | 409; body: Record<string, unknown> } {
  const common = { request_id: v.id, state: v.state, run_id: v.run_id, source_id: v.source_id, runs: v.runs, pid: v.pid, command: v.command, poll: `/v1/start-requests/${v.id}`, ...extra };
  if (v.state === "refused") return { status: 409, body: { ok: false, error: v.reason ?? START_FAILED, ...(v.command_said ? { command_said: v.command_said } : {}), code: "cli_refused", exit: v.exit, tail: v.tail, ...common } };
  return { status: 200, body: { ok: true, ...common } };
}
