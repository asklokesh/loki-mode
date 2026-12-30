// loki-ts/src/util/engine_origin.ts -- run-marker and origin-URL helpers the v10 supervisor uses
// (moved out of engine10/supervisor.ts to keep the core under its line cap, D29/D33).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteText } from "./atomic.ts";
import { cleanHost, hostUrl, linkLocal, slugOnHost } from "./code_host.ts";
import { remoteAddress } from "../integrations/host_names.ts";
import { safeGit } from "./safe_git.ts";
import { run, type ShellOpts, type ShellResult } from "./shell.ts";

export function eventsRelPath(runId: string): string {
  return `.loki/runs/${runId}/events.jsonl`;
}
export function writeEngineMarker(repoDir: string, runId: string): void { // EV-1 marker, atomic (temp file in the same dir, then rename)
  const dir = join(repoDir, ".loki");
  atomicWriteText(join(dir, "engine.json"), JSON.stringify({ engine: "v10", run_id: runId, events: eventsRelPath(runId) }) + "\n");
}
/** The repository's git config file as it is now (path, inode, time, size; a worktree's file is its main repository's), found without a git process.
 *  null when that file is not the whole truth or cannot be found: no .git here, a stat that fails, or git pointed elsewhere by the environment. */
export function configStamp(dir: string): { file: string; stamp: string } | null {
  if (process.env["GIT_DIR"] || process.env["GIT_COMMON_DIR"] || process.env["GIT_CONFIG"]) return null;
  try {
    let gitDir = join(dir, ".git");
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
      if (!m) return null;
      gitDir = resolve(dir, m[1]!.trim());
      const common = join(gitDir, "commondir");
      if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, "utf8").trim());
    }
    const file = join(gitDir, "config"), st = statSync(file);
    return { file, stamp: `${file}:${st.ino}:${st.mtimeMs}:${st.size}` };
  } catch { return null; }
}

/** True when only a change to this file can move the remote: it holds the address itself and pulls in no other file (include, includeIf, worktreeConfig). */
export function configDecides(file: string, url: string): boolean {
  try {
    const text = readFileSync(file, "utf8");
    return text.includes(url) && !/\[\s*include|worktreeconfig/i.test(text);
  } catch { return false; }
}

const originHeld = new Map<string, { stamp: string; url: string }>();
/** The address of origin. One that came from the checkout's own config file is kept until that file changes: the Hub asks for it of every checkout with every page. */
export function readOriginUrl(repoDir: string): string | null {
  try {
    const at = resolve(repoDir), now = configStamp(at), held = originHeld.get(at);
    if (now && held?.stamp === now.stamp) return held.url;
    const url = safeGit(repoDir, ["config", "--get", "remote.origin.url"]).trim();
    if (now && url && configDecides(now.file, url)) originHeld.set(at, { stamp: now.stamp, url }); else originHeld.delete(at);
    return url || null;
  } catch {
    return null;
  }
}
/** owner/repo of a remote on github.com, or on the server GH_HOST names (code_host.ts); null for any other. */
export const githubRepoFromUrl = (url: string | null): string | null => slugOnHost(url);
/** An HTTPS authority observed on the same original remote as the run's repository. */
export function runOriginHost(repoDir: string, origin: string | null, repo: string | null): string | null {
  if (!origin || !repo || !/^[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(repo)) return null;
  try {
    const remote = remoteAddress(origin), host = remote && cleanHost(remote.host);
    if (!remote?.web || remote.scheme !== "https" || !host || linkLocal(host) || new URL(origin).host !== host ||
        remote.path.toLowerCase() !== repo.toLowerCase()) return null;
    const configured = safeGit(repoDir, ["config", "--null", "--get-all", "remote.origin.url"], { timeout: 1_000 }).split("\0");
    if (configured.length !== 2 || configured[0] !== origin ||
        safeGit(repoDir, ["remote", "get-url", "origin"], { timeout: 1_000 }).trim() !== origin) return null;
    return host;
  } catch {
    return null;
  }
}
async function sh(argv: readonly string[], opts: ShellOpts): Promise<ShellResult> { try { return await run(argv, opts); } catch { return { stdout: "", stderr: "", exitCode: 127 }; } } // run() throws when argv[0] does not resolve; treated as a failed read
export type PublishMode = "pr" | "fork_pr" | "fork_branch" | "branch" | "local_branch";
export interface PublishPlan { mode: PublishMode; reason: string | null; warning: string | null; compare: string | null }
/** R100-022: what the GitHub API says about publishing to this repo. Pure: `repo` is the parsed `gh api repos/<o>/<r>` body. Null when the body carries no permission data (unauthenticated or unreadable), so no claim is made. */
export function classifyPublish(repoSlug: string, repo: Record<string, any>, login: string | null = null): PublishPlan | null {
  const perms = repo["permissions"]; if (!perms || typeof perms !== "object" || typeof perms.push !== "boolean") return null;
  const name = repoSlug.split("/")[1] ?? ""; // compare root: the repo itself when we can push to it, else the caller's fork (default fork name = repo name); null when the fork owner is unknown
  const mk = (mode: PublishMode, reason: string | null, instead: string): PublishPlan => { const compare = mode === "branch" ? hostUrl(`${repoSlug}/compare`) : mode === "fork_branch" && login ? hostUrl(`${login}/${name}/compare`) : null; return { mode, reason, compare, warning: reason === null ? null : `publish: a PR cannot be opened on ${repoSlug}: ${reason}. The run still does the work and seals; it will ${instead}${compare ? ` (compare URL: ${compare}/<branch>)` : ""}.` }; };
  const push = perms.push === true;
  if (repo["archived"] === true || repo["disabled"] === true) return mk("local_branch", `the repository is ${repo["archived"] === true ? "archived" : "disabled"}`, "keep the result on the local branch");
  if (repo["has_pull_requests"] === false) return push ? mk("branch", "pull requests are disabled on this repository", "push the branch to the repository and print a compare URL") : mk("fork_branch", "pull requests are disabled on this repository", "push the branch to your fork and print a compare URL");
  if (push) return mk("pr", null, "");
  if (repo["allow_forking"] === false) return mk("local_branch", "you have no push access and the repository does not allow forks", "keep the result on the local branch");
  if (repo["pull_request_creation_policy"] === "collaborators_only") return mk("fork_branch", "the repository accepts pull requests from collaborators only and you have no push access", "push the branch to your fork and print a compare URL");
  return mk("fork_pr", null, "");
}
/** One bounded gh read of the repo (plus the login when a fork is needed); null when it cannot be read or parsed. */
export async function probePublish(originUrl: string, env: Record<string, string>): Promise<PublishPlan | null> {
  const slug = githubRepoFromUrl(originUrl); if (!slug) return null;
  const r = await sh(["gh", "api", `repos/${slug}`], { env, timeoutMs: 10000 }); if (r.exitCode !== 0) return null;
  let repo: Record<string, any>; try { repo = JSON.parse(r.stdout) as Record<string, any>; } catch { return null; }
  const first = classifyPublish(slug, repo); if (first?.mode !== "fork_branch") return first;
  const u = await sh(["gh", "api", "user", "--jq", ".login"], { env, timeoutMs: 10000 }); const login = u.exitCode === 0 && /^[A-Za-z0-9-]+$/.test(u.stdout.trim()) ? u.stdout.trim() : null; // fork owner, needed only for the compare URL
  return classifyPublish(slug, repo, login);
}
/** Adds `publish` to <runDir>/preflight.json only when a PR will not open directly, so a full-access run's file is unchanged. */
export function recordPublish(runDir: string, plan: PublishPlan): void {
  if (plan.mode === "pr") return;
  try { const f = join(runDir, "preflight.json"); const j = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; writeFileSync(f, JSON.stringify({ ...j, publish: plan.mode, ...(plan.reason ? { publish_reason: plan.reason } : {}), ...(plan.compare ? { publish_compare: plan.compare } : {}) }) + "\n"); } catch { /* evidence, never a gate */ }
}
/** R100-022: when preflight recorded that a PR cannot open here, say what the run delivers instead (the branch, plus a compare URL when the owner is known). Empty for a normal run or an unreadable file. */
export function publishFallback(runDir: string, branch: string, base?: string | null): string {
  try {
    const j = JSON.parse(readFileSync(join(runDir, "preflight.json"), "utf8")) as { publish?: unknown; publish_reason?: unknown; publish_compare?: unknown };
    if (typeof j.publish !== "string" || j.publish === "pr" || j.publish === "fork_pr") return "";
    const cmp = typeof j.publish_compare === "string" && j.publish_compare.startsWith(hostUrl("")) && /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/compare$/.test(j.publish_compare) ? ` Compare: ${j.publish_compare}/${base ? `${base}...` : ""}${branch}` : "";
    return ` | publish expectation set at intake (${j.publish}${typeof j.publish_reason === "string" ? `: ${j.publish_reason}` : ""}). The work is on branch ${branch}.${cmp}`;
  } catch { return ""; }
}
