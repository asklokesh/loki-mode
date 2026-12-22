// The code hosts beyond GitHub and plain git. New file: code_hosts.ts imports the GitHub adapter, which imports the pull request stage, so the stage cannot
// import code_hosts.ts; it imports this one instead. A remote belongs to one of these hosts by its format (gitlab.com, codeberg.org) or because a team named
// its host for the system (host_names.ts). Nothing here reads a key or opens a connection except askHost, which sends no key.
import type { SourceControlAdapter } from "./adapter.ts";
import { forgejoAdapter } from "./forgejo.ts";
import { gitlabAdapter } from "./gitlab.ts";
import { hostSystem } from "./host_names.ts";

export const OTHER_HOSTS: readonly SourceControlAdapter[] = [gitlabAdapter(), forgejoAdapter()];

/** The host that answers this remote, by the system its host was named for, else by its format; null when none. No network. */
export function otherHostFor(remote: string, env: NodeJS.ProcessEnv = process.env): SourceControlAdapter | null {
  const named = hostSystem(remote, env);
  return (named ? OTHER_HOSTS.find((h) => h.system === named) : undefined) ?? OTHER_HOSTS.find((h) => h.owns(remote)) ?? null;
}

/** Ask a server at this address what it is: the system of the first host that says it is one of its own, else null. */
export async function askHost(base: string, fetchImpl?: typeof fetch): Promise<string | null> {
  for (const h of OTHER_HOSTS) if (h.probe && (await h.probe(base, fetchImpl))) return h.system;
  return null;
}
