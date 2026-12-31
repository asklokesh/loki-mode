// What verify-pr reads about a pull request on a code host other than GitHub, once verify_pr.ts calls it. New file: verify_pr.ts reads GitHub through gh and no module read a change on
// another host. A host answers when its adapter (code_hosts.ts, other_hosts.ts) also carries the PullReads members; one that does not is refused with a
// reason. GitHub never comes through here, and no GitHub token is read here. What a host cannot say is unknown: no linked issue gives a check, and a Loki
// receipt that cannot be judged keeps VERIFIED and TESTED off the result.
import type { PrMeta, PrRef } from "../commands/verify_pr.ts";
import { ghHost, GITHUB } from "../util/code_host.ts";
import { SENTINEL_PREFIX } from "../util/credential_env.ts";
import { runIdOfComment } from "../util/receipt_surface.ts";
import { type AdapterResult, secureUrl, type SourceControlAdapter } from "./adapter.ts";
import { remoteAddress } from "./host_names.ts";
import { otherHostFor } from "./other_hosts.ts";

/** `remote` is the repository's address on the host the person typed; `change` is the pull request's number there. */
export interface PullAsk { remote: string; change: string; env?: NodeJS.ProcessEnv }
export interface PullFacts {
  state: "open" | "closed" | "merged";
  headSha: string;
  targetBranch: string;
  /** The commit the target branch points at now, read from the branch itself and not from what the change recorded. */
  targetSha: string;
  /** Null when it could not be read. */
  defaultBranch: string | null;
  author: string | null;
  /** Where git fetches from, when it is not the repository address with .git. It must be on the same host. */
  cloneUrl?: string;
}
/** The members an adapter adds to the one code host contract (adapter.ts) so that verify-pr can read its pull requests. Both calls only read. */
export interface PullReads {
  /** How git signs in to fetch, and the ref that holds a change's head where the host keeps one. */
  pullAccess?: { user: string; headRef?(change: number): string };
  readPull?(a: PullAsk): Promise<AdapterResult<PullFacts>>;
  /** The text of every comment on the change, all pages. */
  pullComments?(a: PullAsk): Promise<AdapterResult<string[]>>;
}
type Host = SourceControlAdapter & PullReads;
export type HostPullRef = PrRef & { host: string; system: string };

/** The review findings of this change cannot be judged; the message is the whole reason. */
export class FindingsUnknown extends Error {}

const PULL = /^\/(.+?)\/(?:-\/merge_requests|pulls|pull-requests|pullrequest)\/(\d{1,9})(?:\/.*)?$/;
const remoteOf = (ref: { host: string; repo: string }): string => `https://${ref.host}/${ref.repo}`;

/** An https pull request address on a host another adapter owns (by its format or because it was named), else null. Never github.com or the GH_HOST server. No network. */
export function parseHostPull(s: string, env: NodeJS.ProcessEnv = process.env): HostPullRef | null {
  let u: URL;
  try { u = new URL(s.trim()); } catch { return null; }
  const host = u.host.toLowerCase(), m = PULL.exec(u.pathname);
  if (u.protocol !== "https:" || u.username || u.password || !m || host === GITHUB || host === ghHost(env)) return null;
  const repo = m[1]!, number = Number(m[2]);
  if (number < 1 || !repo.includes("/") || repo.split("/").some((x) => !/^[A-Za-z0-9_][A-Za-z0-9_.%-]*$/.test(x) || x.includes(".."))) return null;
  const adapter = otherHostFor(remoteOf({ host, repo }), env);
  return adapter ? { repo, number, host, system: adapter.system } : null;
}

const adapterOf = (ref: HostPullRef, env: NodeJS.ProcessEnv): Host | null => {
  const a = otherHostFor(remoteOf(ref), env);
  return a && a.system === ref.system ? a : null;
};

/** What the fetch of the commits needs: the host's own key (never a GitHub one), and only for an https address. */
export function pullAccess(ref: HostPullRef, env: NodeJS.ProcessEnv = process.env): { token: string | null; user: string; headRef: string | null; keyName: string } {
  const a = adapterOf(ref, env), keyName = a?.secretNames?.[0] ?? "";
  const key = keyName ? (env[keyName] ?? "").trim() : "";
  const token = /^[\x21-\x7e]+$/.test(key) && !key.startsWith(SENTINEL_PREFIX) && secureUrl(remoteOf(ref)) ? key : null;
  return { token, user: a?.pullAccess?.user ?? "x-access-token", headRef: a?.pullAccess?.headRef?.(ref.number) ?? null, keyName };
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface HostPull {
  meta: PrMeta & { issuesUnread: string };
  current(): Promise<{ head: string; target: string } | null>;
  /** Null when no comment carries a Loki receipt. Throws FindingsUnknown otherwise: the comments were not read, or a receipt is there that cannot be judged. */
  findings(): Promise<null>;
}

/** Reads the pull request once. `blocked` is why the check cannot start. */
export async function readHostPull(ref: HostPullRef, env: NodeJS.ProcessEnv = process.env): Promise<HostPull | { blocked: string }> {
  const a = adapterOf(ref, env), title = a?.title ?? ref.system;
  if (!a?.readPull) return { blocked: `verify-pr cannot read pull requests on ${title} yet` };
  const ask: PullAsk = { remote: remoteOf(ref), change: String(ref.number), env };
  const read = async (): Promise<PullFacts | { blocked: string }> => {
    const r = await a.readPull!(ask);
    if (!r.ok) return { blocked: r.reason };
    const f = r.value;
    return SHA.test(f.headSha) && SHA.test(f.targetSha) && f.targetBranch ? f : { blocked: `${title} did not give the commits of this pull request and its target` };
  };
  const f = await read();
  if ("blocked" in f) return f;
  if (f.state === "merged") return { blocked: `the pull request is merged and ${title} does not show which commit it was merged onto, so it was not judged` };
  const cloneUrl = f.cloneUrl ?? `${remoteOf(ref)}.git`;
  const at = remoteAddress(cloneUrl);
  if (!cloneUrl.startsWith("https://") || at?.host !== ref.host) return { blocked: `${title} named a clone address on another host, so nothing was fetched` };
  return {
    meta: {
      baseSha: f.targetSha, targetSha: f.targetSha, headSha: f.headSha, cloneUrl, issueRefs: [], change: null,
      ...(f.author ? { author: f.author } : {}),
      sideBase: f.defaultBranch === null ? null : f.targetBranch === f.defaultBranch ? undefined : f.targetBranch,
      issuesUnread: `linked issues cannot be read on ${title}, so no check from an issue was used`,
    },
    async current() {
      const now = await read().catch(() => null);
      return now && !("blocked" in now) && now.state !== "merged" ? { head: now.headSha, target: now.targetSha } : null;
    },
    async findings() {
      const r = a.pullComments ? await a.pullComments(ask) : null;
      if (!r?.ok) throw new FindingsUnknown(`the comments of the pull request could not be read${r ? ` (${r.reason})` : ""}, so Loki does not know whether its own review left a finding open: run it again`);
      if (r.value.some((body) => runIdOfComment(body) !== null)) throw new FindingsUnknown(`the pull request carries a Loki receipt, and its findings cannot be judged on ${title}, so Loki does not know whether one is still open`);
      return null;
    },
  };
}
