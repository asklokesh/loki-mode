// Start-a-run planning and spawning for the UI (CPE-07). A run is started by spawning the same `loki start` path an operator would type (argv array, no shell).
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { REMOVED_PROVIDERS, removedProviderMessage, VALID_PROVIDERS } from "../../../../loki-ts/src/runner/types.ts";

const ISSUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,8}$/;
// A free-text task: letters, digits, spaces and a small punctuation set. No colon, quotes, backticks, $, ;, &, |, <, >, parens, braces, backslash or control chars.
const TASK = /^[A-Za-z0-9][A-Za-z0-9 .,_/#@+=-]{0,499}$/;
const hasDotDot = (t: string): boolean => t.split(/[\\/ ]/).some((seg) => seg.startsWith(".."));

/** Child env: the server's own secrets and bind config never reach a spawned run. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, LOKI_NO_BROWSER: "1" };
  for (const k of ["LOKI_CONTROL_TOKEN", "LOKI_CONTROL_DB", "LOKI_CONTROL_HOST", "PORT"]) delete e[k];
  return e;
}

// Optional run fields, each mapped to one known loki flag (or env var) and validated against an allowlist. Nothing else is accepted.
const PROVIDERS = VALID_PROVIDERS; // the CLI's own list (loki start); a removed provider gets the CLI's migration line
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// opencode ids are provider/model, e.g. openrouter/deepseek/deepseek-v3.2 (OpenRouter through opencode).
const OPENCODE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._/:~-]{0,127}$/;
const BUDGET = /^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// The roles `loki start` takes a model for (--<role>-model; ROLE_FLAG_ENV in loki-ts/src/util/claude_model.ts). helper and escalate are left to Loki.
const ROLE_KEYS = ["plan", "dev", "test", "review", "advisor"] as const;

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

export type StartPlan = { ok: true; argv: string[]; cwd: string; env: Record<string, string> } | { ok: false; error: string };

/** Registered project paths from ~/.loki/dashboard/projects.json (the `loki projects` registry), existing directories only. */
export function registryRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const j = JSON.parse(readFileSync(join(env.HOME || homedir(), ".loki", "dashboard", "projects.json"), "utf8")) as { projects?: Record<string, { path?: unknown }> };
    return Object.values(j.projects ?? {}).map((p) => (typeof p?.path === "string" ? p.path : "")).filter((p) => p && existsSync(p) && statSync(p).isDirectory());
  } catch { return []; }
}

/** Validate a start request. The repo must be one the server already knows (registry or cwd), never an arbitrary path. */
export function planStart(body: unknown, known: string[], bin = "loki", env: NodeJS.ProcessEnv = process.env): StartPlan {
  const b = (body && typeof body === "object" ? body : {}) as { target?: unknown; repo?: unknown; model?: unknown; provider?: unknown; budget?: unknown; workspace?: unknown; roles?: unknown };
  if (typeof b.target !== "string") return { ok: false, error: "target must be a string" };
  const target = b.target.trim();
  const issue = ISSUE.test(target);
  if (!issue && !TASK.test(target)) return { ok: false, error: "target must be owner/repo#N or a plain task (letters, digits, spaces, . , _ / # @ + = -)" };
  if (hasDotDot(target)) return { ok: false, error: "target must not contain a .. path segment" };
  let cwd = process.cwd();
  if (b.repo !== undefined && b.repo !== "") {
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
  const refusal = repoRefusal(cwd, env);
  if (refusal) return { ok: false, error: refusal };
  const opt = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v : "\0bad");
  const provider = opt(b.provider), model = opt(b.model), budget = opt(b.budget), workspace = opt(b.workspace);
  if (provider !== undefined && !PROVIDERS.has(provider)) return { ok: false, error: REMOVED_PROVIDERS.has(provider) ? removedProviderMessage(provider).trim() : "provider must be one of: " + [...PROVIDERS].join(", ") };
  const opencode = (provider ?? env.LOKI_PROVIDER) === "opencode";
  if (model !== undefined && !(opencode ? OPENCODE_MODEL : MODEL).test(model)) return { ok: false, error: opencode ? "model must be an opencode provider/model id such as openrouter/deepseek/deepseek-v3.2" : "model must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}" };
  if (budget !== undefined && (!BUDGET.test(budget) || Number(budget) <= 0)) return { ok: false, error: "budget must be a positive USD amount such as 5 or 5.00" };
  if (workspace !== undefined && !WORKSPACE.test(workspace)) return { ok: false, error: "workspace must be a workspace name from loki.yaml (letters, digits, _ -)" };
  if (workspace !== undefined && (provider !== undefined || budget !== undefined)) return { ok: false, error: "workspace runs do not take provider or budget; set them per repo in loki.yaml" };
  // Per-role models: one fixed `--<role>-model V` pair each, validated like `model`. An unknown role key is refused, never passed on.
  const roleArgs: string[] = [];
  if (b.roles !== undefined && b.roles !== null) {
    if (typeof b.roles !== "object" || Array.isArray(b.roles)) return { ok: false, error: "roles must be an object such as {\"plan\":\"opus\"}" };
    for (const [k, raw] of Object.entries(b.roles as Record<string, unknown>)) {
      if (!(ROLE_KEYS as readonly string[]).includes(k)) return { ok: false, error: `unknown role '${k}' (${ROLE_KEYS.join(", ")})` };
      const v = opt(raw);
      if (v === undefined) continue;
      if (!(opencode ? OPENCODE_MODEL : MODEL).test(v)) return { ok: false, error: `${k} model must be ${opencode ? "an opencode provider/model id" : "haiku, sonnet, opus or a model id"}` };
      roleArgs.push(`--${k}-model`, v);
    }
    if (workspace !== undefined && roleArgs.length > 0) return { ok: false, error: "workspace runs do not take role models; set them per repo in loki.yaml" };
  }
  const runEnv: Record<string, string> = model === undefined ? {} : opencode ? { LOKI_OPENCODE_MODEL: model } : { LOKI_SESSION_MODEL: model }; // opencode reads -m only from LOKI_OPENCODE_MODEL
  // A workspace run is `loki workspace run <name> <ref>` (the existing multi-repo path). Otherwise free text goes as an explicit brief, never auto-detected as a PRD path.
  if (workspace !== undefined) return { ok: true, argv: [bin, "workspace", "run", workspace, target], cwd, env: runEnv };
  const flags = [...(provider !== undefined ? ["--provider", provider] : []), ...(budget !== undefined ? ["--budget", budget] : []), ...roleArgs];
  return { ok: true, argv: issue ? [bin, "start", target, ...flags] : [bin, "start", "--brief", target, ...flags], cwd, env: runEnv };
}

/** Hub: the command that publishes a finished run whose pull request was not opened (push its branch, open the pull request): `loki start --resume
 *  <run id>` in the run's checkout (loki-ts/src/util/run_outputs.ts publishFinished). The one place its argv is spelled: the publish route
 *  (routes/decisions.ts) runs it and the run page shows it for a terminal. */
export const PUBLISH_ARGV = (bin: string, runId: string): string[] => [bin, "start", "--resume", runId];

/** Run a command to completion (no shell, the stripped child env) and keep its exit code, stdout and stderr apart, each capped at 64 KB. Never
 *  rejects: a command that cannot start or runs past timeoutMs gives exit null and says why in stderr. */
export function runCollect(argv: string[], cwd: string, timeoutMs = 300_000): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const [cmd, ...args] = argv;
    const cap = (s: string): string => (s.length > 65_536 ? s.slice(0, 65_536) : s);
    try {
      execFile(cmd!, args, { cwd, shell: false, timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...childEnv(), LOKI_CONTROL: "0" } }, (e, stdout, stderr) => {
        if (!e) return done({ exit: 0, stdout: cap(String(stdout)), stderr: cap(String(stderr)) });
        const ex = e as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        if (ex.killed) return done({ exit: null, stdout: cap(String(stdout ?? "")), stderr: cap(`${stderr ?? ""}\nstopped after ${timeoutMs / 1000} seconds`.trim()) });
        done({ exit: typeof ex.code === "number" ? ex.code : null, stdout: cap(String(stdout ?? "")), stderr: cap(String(stderr ?? "") || `could not run ${cmd}: ${ex.message}`) });
      });
    } catch (e) { done({ exit: null, stdout: "", stderr: `could not run ${cmd}: ${(e as Error).message}` }); }
  });
}

/** Spawn detached with no shell; resolves with the pid once the process exists, or an error if it cannot be launched. */
export function spawnStart(argv: string[], cwd: string, onExit: () => void = () => {}, extraEnv: Record<string, string> = {}): Promise<{ pid: number } | { error: string }> {
  return new Promise((done) => {
    try {
      const [cmd, ...args] = argv;
      const child = spawn(cmd!, args, { cwd, detached: true, stdio: "ignore", shell: false, env: { ...childEnv(), ...extraEnv } });
      child.once("exit", onExit);
      child.once("error", (e) => { onExit(); done({ error: `could not start loki: ${e.message}` }); });
      child.once("spawn", () => { child.unref(); done({ pid: child.pid ?? 0 }); });
    } catch (e) { done({ error: `could not start loki: ${(e as Error).message}` }); }
  });
}

/** Run `loki start ... --dry-run` (no shell) and collect its output: flags validated, preflight run, nothing spent. Output is capped; never rejects. */
export function runCheck(argv: string[], cwd: string, extraEnv: Record<string, string> = {}, timeoutMs = 60_000): Promise<{ exit: number | null; output: string }> {
  return new Promise((done) => {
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
  });
}
