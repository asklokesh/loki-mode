// The registry of code hosts: every adapter behind the one SourceControlAdapter contract (adapter.ts). New file: no module listed the hosts. codeHost answers the first
// host that owns a remote by its format, else plain git (git_plain.ts), which owns nothing and can push. The stand-in forge is a test double and is not listed here.
import { HOST_CALLS } from "./adapter.ts";
import type { HostCall, SourceControlAdapter } from "./adapter.ts";
import { githubAdapter, realGh } from "./github.ts";
import { NO_LIST, plainGit } from "./git_plain.ts";
import { NO_THREADS } from "./forgejo.ts";
import { ghHost, loginCommand } from "../util/code_host.ts";
import { OTHER_HOSTS, otherHostFor } from "./other_hosts.ts";
import { runCodeHostConformance } from "./code_host_conformance.ts";

const PLAIN = plainGit();
export const CODE_HOSTS: readonly SourceControlAdapter[] = [githubAdapter(), ...OTHER_HOSTS, PLAIN];

/** GitHub if it owns this remote, else the host its address names or its format shows (other_hosts.ts), else plain git. No network. */
export function codeHost(remote: string, env: NodeJS.ProcessEnv = process.env): SourceControlAdapter {
  return CODE_HOSTS.find((h) => !OTHER_HOSTS.includes(h) && h.owns(remote)) ?? otherHostFor(remote, env) ?? PLAIN;
}

/** What the host for this remote can and cannot do, one plain sentence for each call it cannot. `lists`: whether it can list an owner's repositories (the one
 *  optional call, outside HOST_CALLS), true or the sentence a person is given instead. */
export async function codeHostSays(remote: string, env: NodeJS.ProcessEnv = process.env): Promise<{ system: string; can: string[]; cannot: { call: HostCall; why: string }[]; lists: true | string }> {
  const h = codeHost(remote, env), can = await h.can(remote, env);
  return { system: h.system, can: HOST_CALLS.filter((c) => can[c] === true), cannot: HOST_CALLS.flatMap((c) => (can[c] === true ? [] : [{ call: c, why: String(can[c]) }])), lists: h.listRepositories ? true : NO_LIST };
}

/** The host among `hosts` that lists an owner's repositories on this host name, or null. By format only; no network. */
export function ownerLister(host: string, owner: string, hosts: readonly SourceControlAdapter[] = CODE_HOSTS): SourceControlAdapter | null {
  return hosts.find((h) => h.listRepositories !== undefined && h.owns(`https://${host}/${owner}/x`)) ?? null;
}

/** The host tool's own sign-in command for this remote, to put in a sentence. */
export function signInCommand(remote: string, env: NodeJS.ProcessEnv = process.env): string {
  return codeHost(remote, env).system === "github" ? loginCommand(ghHost(env)) : "sign git in to that host, with a credential helper or an ssh key";
}

/** One host's own test, by name ("git", "github", "gitlab", "forgejo", "bitbucket" or "azure-devops"). Plain git runs its conformance list against a local bare repository. For GitHub it asks only whether the gh
 *  program on this machine is signed in (`gh auth token` reads the kept sign-in; its answer is not used or shown): GitHub itself is not called. */
export async function codeHostTest(name: string, _cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; note: string }> {
  if (name === "github") {
    const { code } = await realGh(["auth", "token"], env);
    if (code === 0) return { ok: true, note: "the gh program on this machine is signed in. GitHub itself was not called, so its calls are not run here." };
    return { ok: false, note: code === 127 ? "the gh program is not on this machine, and GitHub needs it." : "the gh program is not signed in. Sign it in with: gh auth login" };
  }
  const other = OTHER_HOSTS.find((h) => h.system === name);
  if (other) {
    const key = other.secretNames?.find((n) => (env[n] ?? "").trim() !== "");
    return key ? { ok: true, note: `a key is set in ${key}. ${other.system} itself was not called here${other.system === "bitbucket" || other.system === "azure-devops" ? ", and its checks have not been run" : ", so its calls are run only against a stand-in"}.${other.system === "forgejo" ? ` ${NO_THREADS}` : ""}` } : { ok: false, note: `no key is set. Set ${other.secretNames?.[0] ?? "its key"} in the environment.` };
  }
  if (name !== "git") return { ok: false, note: `there is no code host named ${name}` };
  const rows = await runCodeHostConformance("git", env);
  const bad = rows.filter((r) => !r.ok);
  return { ok: bad.length === 0, note: bad.length === 0 ? `all ${rows.length} checks passed on plain git against a local bare repository` : `${bad.length} of ${rows.length} checks failed: ${bad.map((r) => r.check).join("; ")}` };
}
