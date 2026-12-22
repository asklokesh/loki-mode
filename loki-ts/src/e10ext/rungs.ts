// Capability ladder probe and remote host kind (ADR-0007 "Capability ladder and fallbacks per host").
// New file: no module owns the forge capability of a run; engine10-push.sh only asks gh for push rights at publish time (_e10_can_push).
// L0 no push (local work, a patch or a fork PR), L1 git push, L2 the forge pull request API. Probed once at run start with no model call, recorded as
// one "rungs" event with the reason each rung was not reached. Nothing here changes what a run does: a missing rung never fails or stops a job.
import { spawn } from "node:child_process";
import { HOST_CALL_WORDS } from "../integrations/adapter.ts";
import { codeHostSays } from "../integrations/code_hosts.ts";
import { hostOf } from "../integrations/host_names.ts";
import { hostReady, otherHostFor } from "../integrations/other_hosts.ts";

export type HostKind = "github" | "ghes" | "gitlab" | "bitbucket" | "azure" | "plain" | "none";
export interface Remote { kind: HostKind; host: string | null; slug: string | null }

/** Pure: the host kind of a remote URL (scp-style, ssh://, https with user info or a port, a local path). `ghHost`: GH_HOST, when the user set one,
 *  marks that host as GitHub Enterprise Server. A host whose name has "github" in it (not github.com) reads as GitHub Enterprise Server too. */
export function hostKind(url: string | null | undefined, ghHost?: string | null): Remote {
  const u = (url ?? "").trim();
  if (!u) return { kind: "none", host: null, slug: null };
  let host: string | null = null, path = "";
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(u);
  const full = /^(?:ssh|https?|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (full) { host = full[1]!.toLowerCase(); path = full[2]!; } else if (scp && !/^[A-Za-z]:[\\/]/.test(u)) { host = scp[1]!.toLowerCase(); path = scp[2]!; }
  if (!host) return { kind: "plain", host: null, slug: null }; // a local path or file:// URL
  const slugOf = (p: string): string | null => { const m = /^\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(p); return m ? `${m[1]}/${m[2]}` : null; };
  const gh = (ghHost ?? "").trim().toLowerCase();
  if (host === "github.com" || host === "ssh.github.com" || host === "www.github.com") return { kind: "github", host: "github.com", slug: slugOf(path) };
  if (host === "dev.azure.com" || host === "ssh.dev.azure.com" || host.endsWith(".visualstudio.com")) return { kind: "azure", host, slug: null };
  if (host === "bitbucket.org" || /(^|[.-])bitbucket([.-]|$)/.test(host)) return { kind: "bitbucket", host, slug: slugOf(path) };
  if (host === "gitlab.com" || /(^|[.-])gitlab([.-]|$)/.test(host)) return { kind: "gitlab", host, slug: null };
  if ((gh && gh !== "github.com" && host === gh) || /(^|[.-])github([.-]|$)/.test(host)) return { kind: "ghes", host, slug: slugOf(path) };
  return { kind: "plain", host, slug: null };
}

export interface Rungs { v: 1; level: 0 | 1 | 2; host: HostKind; host_name: string | null; reached: string[]; not_reached: { rung: string; reason: string }[]; ms: number;
  /** The calls this host cannot make, as the host itself says (code_hosts.ts); set only for a host that lacks pull request calls. */ lacks?: string[];
  /** The code host beside GitHub that opens this run's pull request (integrations/other_hosts.ts), as people write its name. */ through?: string }
/** The highest rung a recorded probe reached, for other code to call; 0 when the record is missing or unreadable. */
export function rungsOf(r: unknown): 0 | 1 | 2 { const l = (r as { level?: unknown } | null | undefined)?.level; return l === 1 || l === 2 ? l : 0; }

interface Out { code: number | null; out: string }
type Exec = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<Out>;
const realExec: Exec = (cmd, args, o) => new Promise((res) => {
  let out = "", done = false; const fin = (code: number | null): void => { if (!done) { done = true; clearTimeout(t); res({ code, out }); } };
  let child: ReturnType<typeof spawn>;
  try { child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"] }); } catch { res({ code: null, out: "" }); return; }
  const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } fin(null); }, o.timeoutMs);
  child.stdout?.on("data", (d) => { out += String(d); }); child.stderr?.on("data", () => { /* not recorded: may name the remote with credentials */ });
  child.on("error", () => fin(null)); child.on("close", (c) => fin(c));
});

/** Run-start probe: no model call, each step bounded by `timeoutMs`, never throws. L1: `git push --dry-run` of HEAD to a probe branch name on origin
 *  (no prompt: GIT_TERMINAL_PROMPT=0 and ssh BatchMode). L2 (GitHub and GitHub Enterprise Server only): gh can read the repository's permissions,
 *  the same check engine10-push.sh _e10_can_push makes. */
export async function probeRungs(repoDir: string, env: NodeJS.ProcessEnv = process.env, exec: Exec = realExec, timeoutMs = 8000, ready: typeof hostReady = hostReady): Promise<Rungs> {
  const t0 = Date.now(), notReached: Rungs["not_reached"] = [];
  const url = (await exec("git", ["config", "--get", "remote.origin.url"], { cwd: repoDir, env, timeoutMs })).out.trim();
  const remote = hostKind(url, env["GH_HOST"]), other = otherHostFor(url, env);
  if (other) { // its branch and its pull request both go with the one key set for it, so one question answers both rungs
    const no = await ready(repoDir, url, env, timeoutMs).catch(() => null), at = { v: 1 as const, host: remote.kind, host_name: hostOf(url), through: other.title ?? other.system, ms: Date.now() - t0 };
    return no ? { ...at, level: 0, reached: ["L0"], not_reached: [{ rung: "L1", reason: no.say }, { rung: "L2", reason: no.say }] } : { ...at, level: 2, reached: ["L0", "L1", "L2"], not_reached: [] };
  }
  const quiet: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: env["GIT_SSH_COMMAND"] || "ssh -o BatchMode=yes -o ConnectTimeout=5" };
  let l1 = false, l2 = false;
  const p1 = remote.kind === "none" ? Promise.resolve(null) : exec("git", ["push", "--dry-run", "--no-verify", "--porcelain", "origin", `HEAD:refs/heads/loki/rung-probe-${process.pid}`], { cwd: repoDir, env: quiet, timeoutMs });
  const forge = remote.kind === "github" || remote.kind === "ghes";
  const p2 = forge && remote.slug ? exec("gh", ["api", `repos/${remote.slug}`, "--jq", ".permissions.push"], { cwd: repoDir, env: { ...env, ...(remote.kind === "ghes" && remote.host ? { GH_HOST: remote.host } : {}), GH_PROMPT_DISABLED: "1" }, timeoutMs }) : Promise.resolve(null);
  const [r1, r2] = await Promise.all([p1, p2]);
  if (remote.kind === "none") notReached.push({ rung: "L1", reason: "no remote named origin" });
  else if (r1 && r1.code === 0) l1 = true;
  else notReached.push({ rung: "L1", reason: r1?.code === null ? `git push --dry-run did not answer in ${Math.round(timeoutMs / 1000)}s` : "git push --dry-run to origin was refused (no push access, or not signed in)" });
  if (!forge) notReached.push({ rung: "L2", reason: remote.kind === "none" ? "no remote named origin" : `pull request features are not used on ${remote.kind === "plain" ? "a plain git remote" : remote.kind} hosts` });
  else if (!remote.slug) notReached.push({ rung: "L2", reason: "the origin URL names no owner/repository" });
  else if (r2 && r2.code === 0 && /^(true|false)$/.test(r2.out.trim())) l2 = true;
  else notReached.push({ rung: "L2", reason: r2?.code === null ? `gh did not answer in ${Math.round(timeoutMs / 1000)}s` : `gh cannot read ${remote.slug} (gh not installed, not signed in${remote.kind === "ghes" ? ` to ${remote.host}` : ""}, or no access)` });
  const level: Rungs["level"] = l2 ? 2 : l1 ? 1 : 0; // L2 without L1 is a fork pull request
  const lacks = !forge && remote.kind !== "none" ? (await codeHostSays(url, env)).cannot.filter((c) => c.call !== "openOrUpdatePr").map((c) => HOST_CALL_WORDS[c.call]) : undefined; // plain git and the hosts without pull request calls: asked of the host, no network
  return { v: 1, level, host: remote.kind, host_name: remote.host, reached: ["L0", ...(l1 ? ["L1"] : []), ...(l2 ? ["L2"] : [])], not_reached: notReached, ms: Date.now() - t0, ...(lacks ? { lacks } : {}) };
}

/** A run that opens no pull request (--no-pr, or no pull request was asked for) never pushes, so it asks nothing of the network: L0, with the host read from
 *  the local origin URL only. No start line is printed for it. `reason`: why pull requests are off when Loki turned them off itself (gh not signed in). */
export const NO_PR_RUNG_REASON = "no pull request was asked for";
export function noPrRungs(originUrl: string | null | undefined, ghHost?: string | null, reason?: string | null): Rungs {
  const remote = hostKind(originUrl ?? "", ghHost), why = reason?.trim() || NO_PR_RUNG_REASON;
  return { v: 1, level: 0, host: remote.kind, host_name: remote.host, reached: ["L0"], not_reached: [{ rung: "L1", reason: why }, { rung: "L2", reason: why }], ms: 0 };
}

/** The one plain start line: null at L2 on GitHub. Another code host is named with what Loki does there. A host without pull request calls gets one line that
 *  names what it cannot do, built from the host's own can(). */
export function rungsStartLine(r: Rungs): string | null {
  if (r.through) return r.level === 2 ? `loki: this repository is on ${r.through} (${r.host_name}): the work is pushed there as a branch and opened as a ${r.through === "GitLab" ? "merge" : "pull"} request.` : `loki: this repository is on ${r.through} (${r.host_name}), and it cannot be used yet: ${r.not_reached[0]?.reason ?? "it did not answer"}. The job still runs.`;
  if (r.level === 2) return null;
  if (r.host === "gitlab" || r.host === "bitbucket" || r.host === "azure" || r.host === "plain") return `loki: pull request features are not used on this host (${r.host === "plain" ? "plain git" : r.host})${r.lacks?.length ? `; it cannot ${r.lacks.join(", ")}` : ""}; the work stays on a local branch.`;
  const why = r.not_reached.map((n) => `${n.rung}: ${n.reason}`).join("; ");
  return `loki: this run can ${r.level === 1 ? "push a branch but cannot open a pull request" : "not push; the work stays local"} (${why}). The job still runs.`;
}
