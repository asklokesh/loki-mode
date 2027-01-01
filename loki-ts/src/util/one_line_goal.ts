// R01 one-line goal: `loki "<goal>"` infers what the user would otherwise have to pass. Kept outside the size-capped engine10 core.
// No new gate, reviewer or evidence format: only defaults (provider, publish mode, the exact next command) for inputs a person left out.
import { claudeSdkReady } from "../commands/doctor.ts";
import { CLI_ENV_VAR } from "../engine10/preflight.ts";
import { DEFAULT_PROVIDER, PROVIDERS } from "../runner/types.ts";
import { BAD_GH_HOST, ghHost, loginCommand, pageRe } from "./code_host.ts";
import { githubRepoFromUrl } from "./engine_origin.ts";
export const PROVIDER_ORDER = PROVIDERS; // providers/loader.sh auto_detect_provider order
const installed = (p: string, env: Record<string, string | undefined>): boolean => !!Bun.which((env[CLI_ENV_VAR[p]!] ?? "").trim() || p, { PATH: env.PATH ?? process.env.PATH ?? "" });
/** The provider to use when the user named none: claude when its CLI resolves or a key can run it on the bundled SDK (L034), else the first installed supported CLI. Null keeps the caller's default (and its install hint). */
export function inferProvider(env: Record<string, string | undefined>, named: boolean): { provider: string; note: string } | null {
  if (named || DEFAULT_PROVIDER !== "claude" || installed("claude", env) || claudeSdkReady(env)) return null;
  const p = PROVIDER_ORDER.find((x) => installed(x, env));
  return p ? { provider: p, note: `provider: claude is not installed, using ${p} (the first supported CLI on PATH; pick another with --provider or LOKI_PROVIDER)` } : null;
}
export type LocalReason = "no_remote" | "gh_unauthenticated" | "host_not_ready";
export type GhState = "missing" | "signed_out";
const ghState = (env: Record<string, string | undefined> = process.env): GhState => (installed("gh", env) ? "signed_out" : "missing");
/** Publish mode from what exists: a PR needs a remote and, for GitHub, a working gh login, for another code host a key that works there (`hostSay`,
 *  integrations/other_hosts.ts hostReady). Without them the run ends on a local branch instead of refusing. say: what that host said. */
export async function publishPlan(origin: string | null, ghReady: () => Promise<boolean>, hostSay?: (origin: string) => Promise<{ stop: boolean; say: string } | null>, env: Record<string, string | undefined> = process.env): Promise<{ noPr: boolean; reason: LocalReason | null; say?: string; gh?: GhState }> {
  if (origin === null || origin === "") return { noPr: false, reason: "no_remote" }; // the PR stage already ends without a PR here; the run is unchanged, only the next command differs
  if (githubRepoFromUrl(origin) !== null && !(await ghReady())) return { noPr: true, reason: "gh_unauthenticated", gh: ghState(env) };
  const other = githubRepoFromUrl(origin) === null && hostSay ? await hostSay(origin).catch(() => null) : null;
  if (other) return { noPr: other.stop, reason: other.stop ? "host_not_ready" : null, say: other.say };
  return { noPr: false, reason: null };
}
/** The one line printed (stderr) when publish mode was inferred; "" when a PR will be opened. */
export function publishNote(reason: LocalReason | null, say?: string, gh?: GhState): string {
  if (say) return reason === "host_not_ready" ? `publish: ${say}, so no pull request will be opened; the result stays on a local branch (put that right and start again to get one)` : `publish: ${say}; Loki asks again when the work is done`;
  const run = loginCommand(ghHost()), local = "so no pull request will be opened; the result stays on a local branch.";
  return reason === "gh_unauthenticated" ? ((gh ?? ghState()) === "missing" ? `publish: gh is not installed, ${local} Install it from https://cli.github.com, then run: ${run}` : `publish: gh is installed but signed out, ${local} Run: ${run}`)
    : reason === "no_remote" ? "publish: no git remote, so the result stays on a local branch (git remote add origin <url> to get a PR next time)" : "";
}
/** A quoted command ("status --help", "config path") is never a goal: prints that command's help and the goal hint, returns 2. Null for real goal text. */
export function refuseCommandGoal(task: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const { commandShapedGoal } = require("../cli/registry.ts") as typeof import("../cli/registry.ts");
  const cmd = commandShapedGoal(task); if (cmd === null) return null;
  process.stderr.write(`loki: "${task.trim().slice(0, 80)}" is a command, not a goal; nothing was started. Help for 'loki ${cmd}':\n`);
  const { REPO_ROOT } = require("./paths.ts") as typeof import("./paths.ts");
  require("node:child_process").spawnSync("bash", [`${REPO_ROOT}/bin/loki`, cmd, "--help"], { stdio: ["ignore", 2, 2], env: { ...env, LOKI_HELP_ONLY: "1" }, timeout: 20000 });
  process.stderr.write(`To run the command, type it without quotes: loki ${task.trim().slice(0, 80)}\nTo give Loki a goal instead, write it as a sentence: loki "<what you want done>"\n`);
  return 2;
}
/** FR01: a pasted or shorthand goal that names one issue becomes the ref the issue path already takes. A copied issue URL keeps its path up to issues/N
 *  (a trailing slash, ?query or #fragment is dropped); "#N", "issue N", and an optional leading verb (fix, resolve, close, implement, solve, address, handle, do, work on)
 *  in front of any ref the caller accepts. "#N" needs a GitHub origin and becomes owner/repo#N there. Null leaves the goal as text: extra words, several lines,
 *  no origin for "#N", or LOKI_GOAL_REF=0. */
export function goalRef(task: string, origin: string | null, isRef: (s: string) => boolean, env: NodeJS.ProcessEnv = process.env): { ref: string; note: string } | null {
  const t = task.trim(); if (env.LOKI_GOAL_REF === "0" || t.includes("\n")) return null;
  const PREFIX = /^(?:(?:please\s+)?(?:fix|resolve|close|implement|solve|address|handle|do|work\s+on)\s+)?(?:(?:the\s+)?(?:github\s+)?issue\s+)?/i;
  const m = PREFIX.exec(t)!, rest = t.slice(m[0].length).replace(/\.$/, ""), issueWord = /issue/i.test(m[0]);
  const cand = rest.match(/^(https?:\/\/\S+?\/(?:-\/)?issues\/\d+)[\/?#]\S*$/i)?.[1] ?? rest;
  let ref: string | null = null;
  if (isRef(cand)) ref = cand;
  else { const n = cand.match(/^#(\d+)$/)?.[1] ?? (issueWord ? cand.match(/^\d+$/)?.[0] : undefined), repo = n ? githubRepoFromUrl(origin) : null; if (n && repo) ref = `${repo}#${n}`; }
  if (!ref || ref === t) return null;
  return { ref, note: `goal: read "${t.slice(0, 80)}" as issue ${ref}` };
}
/** ANYWHERE: the one GitHub repository a start names (owner/repo#N, an issue URL on github.com or on the server GH_HOST names, several refs of one repository, or owner/repo with --label), else null. Tracker refs, other hosts and plain text are null. */
export function startSlug(task: string, label: string | null): string | null {
  const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, words = task.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  if (label !== null) return words.length === 1 && SLUG.test(words[0]!) ? words[0]! : null;
  const one = (w: string): string | null => w.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#\d+$/)?.[1] ?? pageRe("issues", true).exec(w.replace(/^http:/i, "https:").replace(/[?#]\S*$/, ""))?.[1] ?? null;
  const slugs = new Set(words.map(one));
  return slugs.size === 1 && !slugs.has(null) ? [...slugs][0]! : null;
}
/** Why a start on a company's own GitHub server cannot go on, or null: the setting is not a host name, or this checkout's origin is on another server. */
export function hostRefusal(origin: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const host = ghHost(env);
  if (host === null) return BAD_GH_HOST;
  const onGithub = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i.test(origin ?? "");
  return onGithub && host !== "github.com" ? `this checkout's origin is on github.com and GH_HOST (or --host) names ${host}; drop --host, or unset GH_HOST, for this repository` : null;
}
/** Where that start runs. remotes: every remote URL of the current checkout, or null when the folder is not a git checkout. */
export function startPlace(slug: string, remotes: readonly string[] | null): "here" | "clone" {
  if (remotes === null) return "clone";
  const gh = remotes.map((u) => githubRepoFromUrl(u)).filter((r): r is string => r !== null);
  return gh.length > 0 && !gh.some((r) => r.toLowerCase() === slug.toLowerCase()) ? "clone" : "here";
}
