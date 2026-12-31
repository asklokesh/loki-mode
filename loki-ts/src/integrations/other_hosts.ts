// The code hosts beyond GitHub and plain git. New file: code_hosts.ts imports the GitHub adapter, which imports the pull request stage, so the stage cannot
// import code_hosts.ts; it imports this one instead. A remote belongs to one of these hosts by its format (gitlab.com, codeberg.org) or because a team named
// its host for the system (host_names.ts). Bitbucket
// is answered by format only once LOKI_BITBUCKET_TOKEN is set. Only askHost, which sends no key, and hostReady open a connection.
import { AsyncLocalStorage } from "node:async_hooks";
import type { StandInForge } from "./git_plain.ts";
import type { SourceControlAdapter } from "./adapter.ts";
import { bitbucketAdapter } from "./bitbucket.ts";
import { forgejoAdapter } from "./forgejo.ts";
import { azureDevopsAdapter } from "./azure_devops.ts";
import { gitlabAdapter } from "./gitlab.ts";
import { hostOf, hostSystem, remoteAddress } from "./host_names.ts";
import { ghHost, GITHUB } from "../util/code_host.ts";

export const OTHER_HOSTS: readonly SourceControlAdapter[] = [gitlabAdapter(), forgejoAdapter(), bitbucketAdapter(), azureDevopsAdapter()];
/** A host that answers a remote by its format only once its key is set: without one the remote is treated as it was with no adapter at all. */
const configured = (h: SourceControlAdapter, env: NodeJS.ProcessEnv): boolean => (h.system !== "bitbucket" && h.system !== "azure-devops") || (h.secretNames ?? []).some((n) => (env[n] ?? "").trim() !== "");

// Only the current rehearsal can see these file-backed hosts. Never register them globally.
const rehearsing = new AsyncLocalStorage<readonly StandInForge[]>();
export function withStandInForges<T>(forges: readonly StandInForge[], run: () => Promise<T>): Promise<T> {
  return rehearsing.run(forges, run);
}

/** The host that answers this remote, by the system its host was named for, else by its format; null when none. No network. */
export function otherHostFor(remote: string, env: NodeJS.ProcessEnv = process.env): SourceControlAdapter | null {
  const local = rehearsing.getStore()?.find(f => f.bare === remote && f.adapter.owns(remote));
  if (local) return local.adapter;
  const named = hostSystem(remote, env);
  return (named ? OTHER_HOSTS.find((h) => h.system === named) : undefined) ?? OTHER_HOSTS.find((h) => h.owns(remote) && configured(h, env)) ?? null;
}

/** Ask a server at this address what it is: the system of the first host that says it is one of its own, else null. */
export async function askHost(base: string, fetchImpl?: typeof fetch): Promise<string | null> {
  for (const h of OTHER_HOSTS) if (h.probe && (await h.probe(base, fetchImpl))) return h.system;
  return null;
}

/** What stands between this repository and a pull request on its own code host, asked before a run spends anything; null when nothing does, or when the origin
 *  is GitHub's or a path on this machine. stop: a second try at the end of the run would meet the same thing. Waits at most `ms` for the server: no answer in
 *  that time says so and stops nothing. */
export async function hostReady(repoDir: string, origin: string, env: NodeJS.ProcessEnv = process.env, ms = 8000): Promise<{ stop: boolean; say: string } | null> {
  const host = otherHostFor(origin, env), name = hostOf(origin), at = remoteAddress(origin);
  if (!name || !at || (!host && (name === GITHUB || name === ghHost(env)))) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), ms); });
  try {
    if (host) {
      const r = host.signedIn ? await Promise.race([host.signedIn({ repoDir, pinnedOrigin: origin, env }), late]) : null;
      if (r === "late") return { stop: false, say: `${host.title ?? host.system} at ${name} did not answer yet` };
      return !r || r.ok ? null : { stop: !r.retryable, say: r.reason };
    }
    const system = await Promise.race([askHost(`${at.scheme}://${at.host}`), late]), is = OTHER_HOSTS.find((h) => h.system === system);
    return is ? { stop: true, say: `${name} is a ${is.title ?? is.system} server and is not named as one on this machine yet (name it once with: loki doctor --repo --name-host ${is.system})` } : null;
  } finally { clearTimeout(timer); }
}
