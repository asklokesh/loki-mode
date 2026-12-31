// A3: the GitHub source-control adapter (adapter.ts SourceControlAdapter). It wraps, and does not replace, the credentialed push child
// autonomy/lib/engine10-push.sh through the helpers the pr stage already uses (engine10/stages/pr.ts runPushPr, runPrReady, runReceiptStatus):
// the same pinned origin, token scoping, timeouts and URL checks. The pr stage keeps calling those helpers directly inside util/outbox.ts runOnce,
// byte for byte as before; this adapter is the interface later lanes (campaigns, delivery) call. An origin on another code host goes through that host's adapter in the stage.
import { spawn } from "node:child_process";
import type { AdapterResult, ClosedRow, GitHubQueueState, HostAsk, HostCall, HostCan, HostRemark, Listed, SourceControlAdapter, PipelineAdapter } from "./adapter.ts";
import { HOST_CALLS, githubAppId, originRefusal, signedBy } from "./adapter.ts";
import { DEFAULT_PUSH_SH, runPrReady, runPushPr, runReceiptStatus } from "../engine10/stages/pr.ts";
import { cleanHost, ghHost, linkLocal, loginCommand, slugOnHost } from "../util/code_host.ts";
import { parseOnce } from "../util/receipt_signer.ts";

/** One gh call: fixed argv, no shell. Everything gh returns is data. */
export type GhExec = (argv: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, maxBytes?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
/** The real gh: spawned with an argv list, never through a shell. */
/** The exit code given for a gh that a signal ended. */
const KILLED = 137;
export const realGh: GhExec = (argv, env, timeoutMs, maxBytes) => new Promise((res) => {
  let stdout = "", stderr = "", done = false;
  const fin = (code: number): void => { if (!done) { done = true; res({ code, stdout, stderr }); } };
  let child: ReturnType<typeof spawn>;
  try { child = spawn("gh", argv, { env: { ...(env ?? process.env), GH_PROMPT_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"], ...(timeoutMs ? { timeout: timeoutMs } : {}) }); } catch { fin(127); return; }
  let bytes = 0;
  const read = (data: Buffer, output: boolean) => {
    if (done) return;
    bytes += data.length;
    if (maxBytes !== undefined && bytes > maxBytes) { child.kill(); fin(KILLED); return; }
    if (output) stdout += String(data);
    else stderr += String(data);
  };
  child.stdout?.on("data", d => read(d, true));
  child.stderr?.on("data", d => read(d, false));
  child.on("error", () => fin(127)); child.on("close", (c) => fin(c ?? KILLED));
});

const CHANGE = /^\d{1,9}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const CONTEXT = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,99}$/;
const PR_ADDRESS = /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;
/** A pull request's address in its parts: server, owner, name, number. */
const PR_PARTS = /^https:\/\/([A-Za-z0-9][A-Za-z0-9.-]{0,252}(?::\d{1,5})?)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d{1,9})$/;
/** The call may or may not have reached GitHub. */
const CUT = /\bEOF\b|connection reset|broken pipe|timeout|timed out|HTTP 5\d\d/i;
const MARKER = /^[A-Za-z0-9_.:-]{1,100}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const NO_GH = "gh is not signed in on this machine, so GitHub cannot be reached. Sign it in with: gh auth login";
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SIGNED_OUT = /gh auth login|not logged in|authentication|HTTP 401|bad credentials|requires? authentication/i;
interface ThreadComment { body?: unknown; viewerDidAuthor?: unknown; databaseId?: unknown; createdAt?: unknown; url?: unknown; author?: { login?: unknown } | null }
interface Thread { id?: unknown; isResolved?: unknown; path?: unknown; line?: unknown; startLine?: unknown; diffSide?: unknown; comments?: { nodes?: ThreadComment[]; pageInfo?: { hasNextPage?: unknown } } }
/** What GitHub answers for a written review. */
type Written = { html_url?: unknown; user?: { login?: unknown } | null } | null;
// https://docs.github.com/en/graphql/reference/pulls
const QUEUE_READ = `query($owner:String!,$name:String!,$number:Int!) {
  repository(owner:$owner,name:$name) {
    nameWithOwner
    pullRequest(number:$number) {
      id number state headRefOid baseRefName isDraft isCrossRepository reviewDecision
      baseRef { name target { oid } }
      mergeCommit { oid }
      autoMergeRequest { enabledAt } isInMergeQueue mergeQueue { id }
      mergeQueueEntry { id state pullRequest { id } headCommit { oid } baseCommit { oid } }
    }
  }
}`;
const QUEUE_SUBMIT = `mutation($pullRequestId:ID!,$head:GitObjectID!,$request:String!) {
  enqueuePullRequest(input:{pullRequestId:$pullRequestId,expectedHeadOid:$head,clientMutationId:$request,jump:false}) {
    clientMutationId mergeQueueEntry { id pullRequest { id number headRefOid baseRefName repository { nameWithOwner } } }
  }
}`;
const queueId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_+.=:/-]{1,256}$/.test(v);
const queueOid = (v: unknown): v is string => typeof v === "string" && COMMIT.test(v) && !/^0+$/.test(v);
type QueueCommit = { oid?: unknown } | null;
type QueuePull = {
  id?: unknown; number?: unknown; state?: unknown; headRefOid?: unknown; baseRefName?: unknown;
  isDraft?: unknown; isCrossRepository?: unknown; reviewDecision?: unknown;
  baseRef?: { name?: unknown; target?: QueueCommit }; mergeCommit?: QueueCommit;
  autoMergeRequest?: unknown; isInMergeQueue?: unknown; mergeQueue?: { id?: unknown } | null;
  mergeQueueEntry?: { id?: unknown; state?: unknown; pullRequest?: { id?: unknown }; headCommit?: QueueCommit; baseCommit?: QueueCommit } | null;
};

const THREADS = "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line startLine diffSide comments(first:100){pageInfo{hasNextPage} nodes{body viewerDidAuthor databaseId createdAt url author{login}}}}}}}}";
const REPLY = "mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){clientMutationId}}";
const RESOLVE = "mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){clientMutationId}}";
const text = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : "");

/** Ruleset observation is deliberately weaker than approval. It never reads a
 * PR verdict, signs policy, enqueues a change or sets a status. */
export async function observeMergeQueue(host: Pick<SourceControlAdapter, "branchRules">, ask: HostAsk & { branch: string }, context: string) {
  const read = await host.branchRules(ask);
  const base = { observation_only: true, may_merge: false };
  if (!read.ok || read.value.merge_queue === undefined)
    return { ...base, state: "unknown", say: "GitHub did not confirm the branch rules. Check repository access and the branch name." };
  const r = read.value;
  const pins = r.status_sources?.filter(s => s.context.toLowerCase() === context.toLowerCase()) ?? [];
  const app = pins[0]?.integration_id;
  const facts = { ...base, branch: r.branch, queue_required: r.merge_queue, required_checks: r.required_statuses.length,
    required_reviews: r.required_reviews, app_id: app && pins.every(p => p.integration_id === app) ? app : null };
  const report = (state: string, say: string) => ({ ...facts, state, say });
  if (!r.merge_queue) return report("no_queue", "No merge queue rule was found for this branch.");
  if (!r.pull_request) return report("missing_rule", "No pull request rule was confirmed.");
  if (r.required_reviews || r.review_gate) return report("review_required", "Branch rules require review. Keep the host review gate in place.");
  if (r.unexamined_rules) return report("unknown", "Review additional GitHub rules before planning queue admission.");
  if (!r.required_statuses.includes(context) || !facts.app_id) return report("missing_check", "Check the required Loki status and its GitHub App source.");
  return report("queue_configured", "Queue and check rules found. Confirm the trusted App, pull request and combined revision separately. No merge requested.");
}

function readQueueObservation(payload: unknown, slug: string, a: { change: string; head: string; base: string }, repositoryId?: number): GitHubQueueState | null {
  const response = payload as { errors?: unknown; data?: { repository?: { nameWithOwner?: unknown; databaseId?: unknown; pullRequest?: QueuePull } } } | null;
  const repo = response?.data?.repository, pr = repo?.pullRequest;
  if (response?.errors !== undefined || typeof repo?.nameWithOwner !== "string" ||
      repo.nameWithOwner.toLowerCase() !== slug.toLowerCase() || (repositoryId !== undefined && repo.databaseId !== repositoryId) ||
      !pr || !queueId(pr.id) ||
      pr.number !== Number(a.change) || pr.headRefOid !== a.head || pr.baseRefName !== a.base ||
      pr.baseRef?.name !== a.base || !queueOid(pr.baseRef.target?.oid) ||
      typeof pr.isDraft !== "boolean" || pr.isCrossRepository !== false ||
      (pr.reviewDecision !== null && pr.reviewDecision !== "APPROVED" && pr.reviewDecision !== "REVIEW_REQUIRED" && pr.reviewDecision !== "CHANGES_REQUESTED") ||
      (pr.state !== "OPEN" && pr.state !== "MERGED" && pr.state !== "CLOSED")) return null;
  const entry = pr.mergeQueueEntry;
  if (repositoryId !== undefined && pr.autoMergeRequest !== null) {
    const auto = pr.autoMergeRequest as { enabledAt?: unknown } | undefined;
    if (typeof auto?.enabledAt !== "string" || !Number.isFinite(Date.parse(auto.enabledAt))) return null;
  }
  if (typeof pr.isInMergeQueue !== "boolean" || pr.isInMergeQueue !== !!entry ||
      (pr.state === "OPEN" && !queueId(pr.mergeQueue?.id)) || (pr.state !== "OPEN" && entry !== null) ||
      (pr.state === "MERGED" ? !queueOid(pr.mergeCommit?.oid) : pr.mergeCommit !== null)) return null;
  const value: GitHubQueueState = {
    autoMerge: pr.autoMergeRequest === null ? false : pr.autoMergeRequest ? true : null,
    pullRequestId: pr.id, state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
    head: a.head, base: a.base, branchTip: pr.baseRef.target.oid, draft: pr.isDraft, reviewDecision: pr.reviewDecision,
    entry: null, entryHead: null, entryBase: null, entryState: null,
    mergeCommit: pr.state === "MERGED" && queueOid(pr.mergeCommit?.oid) ? pr.mergeCommit.oid : null,
  };
  if (entry === null) return value;
  if (!entry || !queueId(entry.id) || entry.pullRequest?.id !== pr.id ||
      (entry.state !== "AWAITING_CHECKS" && entry.state !== "LOCKED" && entry.state !== "MERGEABLE" &&
       entry.state !== "QUEUED" && entry.state !== "UNMERGEABLE") ||
      (entry.headCommit !== null && !queueOid(entry.headCommit?.oid)) ||
      (entry.baseCommit !== null && !queueOid(entry.baseCommit?.oid))) return null;
  return { ...value, entry: entry.id, entryState: entry.state,
    entryHead: queueOid(entry.headCommit?.oid) ? entry.headCommit.oid : null,
    entryBase: queueOid(entry.baseCommit?.oid) ? entry.baseCommit.oid : null };
}

type EnterpriseQueueObservation = HostAsk & { host: string; branch: string; repositoryId: number; pr?: { change: string; head: string } };

/** One deliberately read-only call path. Existing queue methods and their
 * mutation authority stay on GitHub.com. */
export async function observeEnterpriseMergeQueue(a: EnterpriseQueueObservation, context: string, gh: GhExec = realGh) {
  const env = a.env ?? process.env, host = ghHost(env);
  const reading = { observation_only: true as const, may_merge: false as const };
  const unknown = (say: string) => ({ ...reading, state: "unknown", say });
  try {
    const origin = new URL(a.pinnedOrigin);
    const slug = slugOnHost(a.pinnedOrigin, env);
    if (!host || host === "github.com" || host.endsWith(".ghe.com") || linkLocal(host) ||
        cleanHost(a.host) !== a.host || a.host !== host || origin.protocol !== "https:" || origin.host !== host ||
        origin.username || origin.password || origin.search || origin.hash || !slug || !SLUG.test(slug) ||
        originRefusal(a.repoDir, a.pinnedOrigin) || !BRANCH.test(a.branch) ||
        !Number.isSafeInteger(a.repositoryId) || a.repositoryId < 1 ||
        (a.pr && (!/^[1-9]\d{0,8}$/.test(a.pr.change) || !queueOid(a.pr.head))))
      return unknown("Use the exact enrolled enterprise HTTPS origin, GH_HOST, repository ID and optional full PR head.");
    const [owner, name] = slug.split("/");
    const childEnv = { ...env, GH_HOST: host, GH_TOKEN: undefined, GITHUB_TOKEN: undefined };
    const repoPath = `repos/${slug}`;
    const rulesPath = repoPath + `/rules/branches/${a.branch}`;
    const encodedRules = repoPath + `/rules/branches/${encodeURIComponent(a.branch)}`;
    const read = (args: string[]) => gh(["api", "--hostname", host, ...args], childEnv, 15_000, 262_144);
    const opened = (result: Awaited<ReturnType<GhExec>>): unknown =>
      result.code === 0 && Buffer.byteLength(result.stdout) <= 262_144 ? parseOnce(result.stdout, "enterprise queue evidence") : null;
    const matches = (payload: unknown) => {
      const row = payload as { id?: unknown; full_name?: unknown } | null;
      return row?.id === a.repositoryId && typeof row.full_name === "string" && row.full_name.toLowerCase() === slug.toLowerCase();
    };
    if (!matches(opened(await read([repoPath]))))
      return unknown("The enterprise server did not confirm the exact repository ID and name.");
    const observer = githubAdapter({ gh: async argv => {
      if (argv[0] !== "api" || argv.length !== 2 || (argv[1] !== repoPath && argv[1] !== rulesPath))
        return { code: 1, stdout: "", stderr: "" };
      const response = await read([argv[1] === rulesPath ? encodedRules : repoPath]);
      const payload = opened(response);
      if (payload === null || (argv[1] === repoPath && !matches(payload))) return { code: 1, stdout: "", stderr: "" };
      return response;
    } });
    const rules = await observeMergeQueue(observer, a, context);
    if (rules.state === "unknown") return unknown("The enterprise server did not confirm complete branch rules for this repository.");
    let pull: GitHubQueueState | undefined;
    if (a.pr) {
      const payload = opened(await read(["graphql", "-f", `query=${QUEUE_READ.replace("nameWithOwner", "nameWithOwner databaseId")}`,
        "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${a.pr.change}`]));
      pull = readQueueObservation(payload, slug, { ...a.pr, base: a.branch }, a.repositoryId) ?? undefined;
      if (!pull || pull.autoMerge === null)
        return unknown("The enterprise server did not confirm that exact pull request and queue state. Queue fields may be unavailable on this server.");
    }
    if (!matches(opened(await read([repoPath]))) || originRefusal(a.repoDir, a.pinnedOrigin))
      return unknown("The repository identity changed during observation. Check the origin and repository ID before retrying.");
    return { ...rules, host, repo: slug.toLowerCase(), repository_id: a.repositoryId,
      ...(pull ? { pull: { number: Number(a.pr!.change), ...pull } } : {}) };
  } catch {
    return unknown("Enterprise queue evidence was unavailable or incomplete. Check access and the server's supported API.");
  }
}

/** scriptPath: the push script (tests inject a stub). gh: the one gh runner (tests inject a stub). Failures are final for the call (the script's own exit
 *  reason); a caller that wants retries spools them. The three calls that exist are the push child's, unchanged and made async; the others use gh with a fixed argv. */
export function githubAdapter(o: { scriptPath?: string; gh?: GhExec } = {}): SourceControlAdapter {
  const scriptPath = o.scriptPath ?? DEFAULT_PUSH_SH, gh = o.gh ?? realGh;
  const fail = (reason: string, retryable = false): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable });
  /** The repository gh is asked about: only the pinned origin, only on the server GH_HOST names, only when the repo's own origin agrees. */
  const target = (a: HostAsk): { slug: string; env: NodeJS.ProcessEnv } | { err: string } => {
    const env = a.env ?? process.env, slug = slugOnHost(a.pinnedOrigin, env), refused = originRefusal(a.repoDir, a.pinnedOrigin);
    if (refused) return { err: refused };
    return slug && SLUG.test(slug) ? { slug, env } : { err: "the pinned origin is not a GitHub repository on the server gh is set to" };
  };
  /** signIn: say a missing sign-in as such. all: read the whole answer, however long. */
  const run = async (argv: string[], env: NodeJS.ProcessEnv, what: string, timeoutMs?: number, o: { signIn?: boolean; all?: boolean } = {}): Promise<{ ok: true; json: unknown } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
    const r = await gh(argv, env, timeoutMs);
    if (o.signIn && r.code !== 0 && (r.code === 127 || SIGNED_OUT.test(r.stderr))) return fail(NO_GH);
    if (r.code !== 0) { const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr); return fail(`${what} failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, limited || r.code !== 1); }
    try { return { ok: true, json: JSON.parse(o.all ? r.stdout : r.stdout.slice(0, 2_000_000)) }; } catch { return { ok: false, reason: `${what} returned unreadable output`, retryable: true, unsure: true }; }
  };
  /** A gh call that changes something: exit 0 is done, a cut connection is unsure. */
  const act = async (argv: string[], env: NodeJS.ProcessEnv, what: string, timeoutMs?: number): Promise<{ ok: true; value: undefined } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
    const r = await gh(argv, env, timeoutMs);
    if (r.code === 0) return { ok: true, value: undefined };
    if (r.code === KILLED || CUT.test(r.stderr)) return { ok: false, reason: `${what} was cut off, so it is not known whether it took effect`, retryable: true, unsure: true };
    const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr);
    return fail(`${what} failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, limited || r.code !== 1);
  };
  /** A queued change has no auto-merge request and merges all the same, so this is asked for on its own. No answer is never "not queued". */
  const queued = async (t: { slug: string; env: NodeJS.ProcessEnv }, change: string): Promise<{ ok: true; value: boolean } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
    const [owner, name] = t.slug.split("/");
    const r = await gh(["api", "graphql", "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isInMergeQueue}}}",
      "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${change}`], t.env);
    if (r.code !== 0 && /isInMergeQueue.{0,20}doesn't exist/.test(r.stderr + r.stdout)) return { ok: true, value: false }; // a server with no merge queues
    let value: unknown;
    try { value = r.code === 0 ? JSON.parse(r.stdout)?.data?.repository?.pullRequest?.isInMergeQueue : undefined; } catch { value = undefined; }
    return typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "GitHub did not say whether this change is in a merge queue", retryable: true, unsure: true };
  };
  const queueState: NonNullable<SourceControlAdapter["queueState"]> = async (a) => {
    const t = target(a);
    if ("err" in t) return fail(t.err);
    if (ghHost(t.env) !== "github.com" || !/^[1-9]\d{0,8}$/.test(a.change) || !queueOid(a.head) || !BRANCH.test(a.base))
      return fail("GitHub queue lookup needs a pinned GitHub.com repository, pull request, full head and branch.");
    const [owner, name] = t.slug.split("/");
    const unknown = () => fail("GitHub did not confirm the pull request and its queue entry. Review the host before continuing.");
    try {
      const read = await run(["api", "--hostname", "github.com", "graphql", "-f", `query=${QUEUE_READ}`,
        "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${a.change}`], t.env, "reading the merge queue", 15_000);
      if (!read.ok) return read;
      const value = readQueueObservation(read.json, t.slug, a);
      return value ? { ok: true, value } : unknown();
    } catch { return unknown(); }
  };
  /** Every review thread of a pull request, page by page, with its head. host: the server of the address asked about; none leaves gh's own.
   *  whole is false when a thread holds more comments than one page, or the paging could not go on. */
  const readThreads = async (owner: string, name: string, number: number, env: NodeJS.ProcessEnv, host?: string): Promise<{ ok: true; threads: Thread[]; head: string; whole: boolean } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
    const threads: Thread[] = [];
    let head = "", whole = true;
    for (let after: string | null = null; ;) {
      const r = await run(["api", ...(host ? ["--hostname", host] : []), "graphql", "-f", `query=${THREADS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, ...(after ? ["-f", `after=${after}`] : [])], env, "reading the threads", undefined, { signIn: host !== undefined, all: true });
      if (!r.ok) return r;
      const pull = (r.json as { data?: { repository?: { pullRequest?: { headRefOid?: unknown; reviewThreads?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } } } } }).data?.repository?.pullRequest;
      const page = pull?.reviewThreads;
      if (!page || !Array.isArray(page.nodes)) return { ok: false, reason: "The threads of this pull request could not be read.", retryable: true, unsure: true };
      head ||= text(pull?.headRefOid, 64);
      const got = page.nodes as Thread[];
      threads.push(...got);
      if (got.some((t) => t?.comments?.pageInfo?.hasNextPage === true)) whole = false;
      if (page.pageInfo?.hasNextPage !== true) break;
      const next = typeof page.pageInfo.endCursor === "string" ? page.pageInfo.endCursor : null;
      if (!next || next === after) { whole = false; break; }
      after = next;
    }
    return { ok: true, threads, head, whole };
  };
  /** A pull request's address, only on the server gh is set to, so no token goes anywhere else. */
  const address = (url: string, env: NodeJS.ProcessEnv): { host: string; owner: string; name: string; number: number } | { err: string } => {
    const m = PR_PARTS.exec(url);
    if (!m || !OWNER.test(m[2]!) || !SLUG.test(`${m[2]}/${m[3]}`)) return { err: "This is not the web address of a pull request." };
    if (m[1]!.toLowerCase() !== ghHost(env)) return { err: "This pull request is not on the server gh is set to." };
    return { host: m[1]!.toLowerCase(), owner: m[2]!, name: m[3]!, number: Number(m[4]) };
  };
  /** One comment of a thread as data. */
  const remark = (c: ThreadComment): HostRemark["replies"][number] => {
    const body = text(c.body, 65_536), at = text(c.createdAt, 40);
    return { by: text(c.author?.login, 100) || "ghost", body, at: ISO.test(at) ? at : "", loki: body.startsWith("<!-- loki") };
  };
  /** The review threads of a pull request, then one reply and a resolve for each closed finding's own thread, and the resolve alone where the reply is already there. Whatever cannot be read or sent is left as it is, with why. */
  const settle = async (slug: string, number: number, closed: readonly ClosedRow[], open: ReadonlySet<string>, env: NodeJS.ProcessEnv, settled: string[], skipped: { id: string; why: string }[]): Promise<void> => {
    const [owner, name] = slug.split("/") as [string, string];
    const read = await readThreads(owner, name, number, env);
    if (!read.ok) { for (const c of closed) skipped.push({ id: c.id, why: "the threads of this pull request could not be read" }); return; }
    const threads = read.threads;
    const ours = (c: ThreadComment | undefined, mark: string): boolean => c?.viewerDidAuthor === true && typeof c.body === "string" && c.body.startsWith(mark);
    for (const th of threads) {
      const said = th?.comments?.nodes ?? [];
      const id = ours(said[0], "<!-- loki-finding:") ? /^<!-- loki-finding:([A-Za-z0-9_.:-]{1,100}) -->/.exec(said[0]!.body as string)?.[1] : undefined;
      if (typeof th?.id !== "string" || th.isResolved !== false || !id || open.has(id)) continue;
      const reply = `<!-- loki-closed:${id} -->`, alone = th.comments?.pageInfo?.hasNextPage !== true && said.every((x) => ours(x, "<!-- loki"));
      if (said.some((x) => ours(x, reply))) {
        if (!alone) continue; // answered once, and a person wrote here: it stays theirs. Else the resolve did not go through, so it gets the resolve alone.
      } else {
        const c = closed.find((x) => x.id === id);
        if (!c) continue;
        const sent = await act(["api", "graphql", "-f", `query=${REPLY}`, "-f", `thread=${th.id}`, "-f", `body=${reply}\n${c.text}`], env, "the reply");
        if (!sent.ok) { skipped.push({ id, why: sent.reason }); continue; }
        if (!alone) continue; // somebody else wrote here: it stays open
      }
      const done = await act(["api", "graphql", "-f", `query=${RESOLVE}`, "-f", `thread=${th.id}`], env, "resolving the thread");
      if (done.ok) settled.push(id); else skipped.push({ id, why: done.reason });
    }
  };
  return {
    system: "github",
    title: "GitHub",
    standIn: false,
    owns: (remote) => slugOnHost(remote, process.env) !== null,
    async can(remote, env = process.env): Promise<HostCan> {
      const signed = slugOnHost(remote, env) !== null && (await gh(["auth", "status", "--hostname", ghHost(env)!], env)).code === 0; // only this server: another's expired sign-in is not ours
      return Object.fromEntries(HOST_CALLS.map((c: HostCall) => [c, c === "event" || signed ? true : NO_GH])) as HostCan;
    },
    async readIssue(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!Number.isInteger(a.number) || a.number < 1) return fail("the issue number is not a positive whole number");
      const r = await run(["issue", "view", String(a.number), "--repo", t.slug, "--json", "title,body,state,url"], t.env, "gh issue view");
      if (!r.ok) return r;
      const j = r.json as Record<string, unknown>;
      return { ok: true, value: { title: text(j["title"], 500), body: text(j["body"], 200_000), state: text(j["state"], 20).toLowerCase(), url: typeof j["url"] === "string" && /^https:\/\//.test(j["url"]) ? j["url"] : null } };
    },
    async openOrUpdatePr(a): Promise<AdapterResult<{ url: string; existing: boolean | null; local: boolean }>> {
      const r = runPushPr({ ...a, scriptPath });
      return r.ok ? { ok: true, value: { url: r.url, existing: r.existing, local: r.localOk } } : { ok: false, reason: r.reason, retryable: false };
    },
    async updatePr(a): Promise<AdapterResult> {
      const r = runPrReady({ ...a, scriptPath });
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: r.reason, retryable: false };
    },
    async comment(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change) || !MARKER.test(a.marker)) return fail("the change number or the marker is not in a form Loki will send");
      const tag = `<!-- loki:${a.marker} -->`;
      const seen = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "comments"], t.env, "gh pr view");
      if (!seen.ok) return seen;
      const list = (seen.json as { comments?: { body?: unknown }[] }).comments;
      if (!Array.isArray(list)) return { ok: false, reason: "gh pr view returned no comment list, so the comment was not posted", retryable: true, unsure: true };
      if (list.some((c) => typeof c.body === "string" && c.body.includes(tag))) return { ok: true, value: { posted: false } };
      const r = await gh(["pr", "comment", a.change, "--repo", t.slug, "--body", `${tag}\n${a.body}`], t.env);
      return r.code === 0 ? { ok: true, value: { posted: true } } : fail(`gh pr comment failed (gh exit ${r.code})`, r.code !== 1);
    },
    async placeFindings(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change) || !COMMIT.test(a.head)) return fail("the change number or the head is not in a form Loki will send");
      const comments = `repos/${t.slug}/pulls/${a.change}/comments`;
      const seen = a.rows.length ? await gh(["api", "--paginate", comments, "--jq", ".[].body"], t.env) : { code: 0, stdout: "", stderr: "" };
      if (seen.code !== 0) return { ok: false, reason: `the comments of this pull request could not be read (gh exit ${seen.code}), so no finding was placed`, retryable: true, unsure: true };
      const placed: string[] = [], skipped: { id: string; why: string }[] = [];
      for (const row of a.rows) {
        if (!MARKER.test(`finding-${row.id}`)) { skipped.push({ id: row.id, why: "its id is not in a form Loki will send" }); continue; }
        const tag = `<!-- loki-finding:${row.id} -->`; // "<!-- loki-" is how every reader of comments knows Loki's own text, which never starts a run
        if (seen.stdout.includes(tag)) { placed.push(row.id); continue; }
        const r = await gh(["api", "-X", "POST", comments, "-f", `body=${tag}\n${row.text}`, "-f", `commit_id=${a.head}`, "-f", `path=${row.path}`, "-F", `line=${Math.trunc(row.line)}`, "-f", "side=RIGHT"], t.env);
        if (r.code === 0) placed.push(row.id); else skipped.push({ id: row.id, why: /HTTP 422/.test(r.stderr) ? "the code host refused this line" : `gh exit ${r.code}` });
      }
      const settled: string[] = [];
      if (a.closed) await settle(t.slug, Number(a.change), a.closed, new Set([...a.rows.map((r) => r.id), ...(a.leave ?? [])]), t.env, settled, skipped);
      return { ok: true, value: { placed, settled, skipped } };
    },
    async setStatus(a): Promise<AdapterResult> {
      if (a.context !== undefined) {
        const t = target(a); if ("err" in t) return fail(t.err);
        if (!COMMIT.test(a.sha) || !CONTEXT.test(a.context)) return fail("the head or the status name is not in a form Loki will send");
        return act(["api", "-X", "POST", `repos/${t.slug}/statuses/${a.sha}`, "-f", `state=${a.state}`, "-f", `context=${a.context}`, "-f", `description=${a.description.slice(0, 140)}`], t.env, "gh api statuses");
      }
      return runReceiptStatus({ ...a, scriptPath }) ? { ok: true, value: undefined } : { ok: false, reason: "commit status loki/receipt not set", retryable: false };
    },
    async checks(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await gh(["pr", "checks", a.change, "--repo", t.slug, "--json", "name,bucket"], t.env); // exits 8 while checks are pending and 1 when one failed; the list is still printed
      let rows: unknown; try { rows = JSON.parse(r.stdout.slice(0, 500_000)); } catch { rows = null; }
      if (!Array.isArray(rows)) return /no checks reported/i.test(r.stderr) ? { ok: true, value: { state: "none" } } : { ok: false, reason: `the checks of this pull request could not be read from GitHub (gh exit ${r.code})`, retryable: true, unsure: true };
      if (![0, 1, 8].includes(r.code) || rows.some((x) => !x || typeof x.name !== "string" || !x.name.trim() || typeof x.bucket !== "string" || !/^(pass|fail|pending|skipping|cancel)$/i.test(x.bucket))) {
        return { ok: false, reason: "GitHub did not give a complete list of check results", retryable: true, unsure: true };
      }
      if ((r.code === 1 && !rows.some((x) => /^(fail|cancel)$/i.test(x.bucket))) || (r.code === 8 && !rows.some((x) => /^pending$/i.test(x.bucket)))) {
        return { ok: false, reason: "The GitHub check results disagree with the command exit status", retryable: true, unsure: true };
      }
      const seen = (rows as { name: string; bucket: string }[]).filter((x) => !a.ignore?.includes(x.name) && x.bucket.toLowerCase() !== "skipping").map((x) => ({ name: text(x.name, 200), bucket: x.bucket.toLowerCase() }));
      const red = seen.filter((x) => x.bucket === "fail" || x.bucket === "cancel").map((x) => x.name);
      const running = seen.filter((x) => x.bucket === "pending").map((x) => x.name);
      return { ok: true, value: { state: seen.length === 0 ? "none" : red.length ? "red" : running.length ? "pending" : "green", red, running } };
    },
    async reviews(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "reviews"], t.env, "gh pr view");
      if (!r.ok) return r;
      const list = (r.json as { reviews?: { id?: unknown; author?: { login?: unknown }; state?: unknown; body?: unknown }[] } | null)?.reviews;
      if (!Array.isArray(list) || list.some((v) => !v || typeof v.state !== "string" || !/^(APPROVED|CHANGES_REQUESTED|COMMENTED|PENDING|DISMISSED)$/.test(v.state) || ((v.state === "APPROVED" || v.state === "CHANGES_REQUESTED") && !text(v.author?.login, 100)))) return { ok: false, reason: "gh pr view returned an incomplete review list", retryable: true, unsure: true };
      const rows = list.map((v) => ({ by: text(v.author?.login, 100), state: v.state === "APPROVED" ? "approved" as const : v.state === "CHANGES_REQUESTED" ? "changes" as const : "comment" as const, body: text(v.body, 20_000), ...(typeof v.id === "string" ? { id: text(v.id, 100) } : {}) }));
      if (!a.writers) return { ok: true, value: rows };
      const { canWrite } = await import("../util/pr_lessons.ts"), seen = new Map<string, boolean>(), value: ((typeof rows)[number] & { writes?: boolean })[] = [];
      for (const v of rows) value.push(v.state !== "changes" ? v : { ...v, writes: !/\[bot\]$/i.test(v.by) && (await canWrite((args) => gh(args, t.env), t.slug, v.by, seen)) });
      return { ok: true, value };
    },
    async mergeState(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "state,headRefOid,baseRefName,mergeCommit,mergedBy,autoMergeRequest,isDraft,isCrossRepository,mergeable,mergeStateStatus"], t.env, "gh pr view");
      if (!r.ok) return r;
      const j = (r.json ?? {}) as { state?: unknown; headRefOid?: unknown; baseRefName?: unknown; mergeCommit?: { oid?: unknown } | null; mergedBy?: { login?: unknown } | null; autoMergeRequest?: unknown; isDraft?: unknown; isCrossRepository?: unknown; mergeable?: unknown; mergeStateStatus?: unknown }, st = String(j.state ?? "").toUpperCase();
      if (st !== "OPEN" && st !== "MERGED" && st !== "CLOSED") return { ok: false, reason: "gh pr view gave a state Loki does not know", retryable: false, unsure: true };
      if (st === "OPEN" && j.autoMergeRequest !== null && (typeof j.autoMergeRequest !== "object" || Array.isArray(j.autoMergeRequest)))
        return { ok: false, reason: "gh pr view did not confirm the auto-merge state", retryable: true, unsure: true };
      let armed = j.autoMergeRequest !== null && typeof j.autoMergeRequest === "object";
      if (st === "OPEN" && !armed) {
        const q = await queued(t, a.change);
        if (!q.ok) return q;
        armed = q.value;
      }
      // Only an open one can still be merged; a word GitHub gives that says neither leaves conflicts unknown.
      const open = st === "OPEN", conflicts = open && (j.mergeable === "CONFLICTING" || j.mergeStateStatus === "DIRTY") ? true : open && j.mergeable === "MERGEABLE" ? false : undefined;
      return { ok: true, value: { state: st === "OPEN" ? "open" : st === "MERGED" ? "merged" : "closed", head: typeof j.headRefOid === "string" && COMMIT.test(j.headRefOid) ? j.headRefOid : null,
        merge_commit: typeof j.mergeCommit?.oid === "string" && COMMIT.test(j.mergeCommit.oid) ? j.mergeCommit.oid : null,
        ...(conflicts === undefined ? {} : { conflicts }), ...(open && j.mergeStateStatus === "BEHIND" ? { behind: true } : {}),
        ...(typeof j.isDraft === "boolean" ? { draft: j.isDraft } : {}), ...(typeof j.isCrossRepository === "boolean" ? { fork: j.isCrossRepository } : {}),
        merged_by: text(j.mergedBy?.login, 100) || null, armed, base: typeof j.baseRefName === "string" && BRANCH.test(j.baseRefName) ? j.baseRefName : null } };
    },
    /** The rules GitHub applies to the branch, and whether the repository allows auto-merge. Anything that cannot be read is unsure, never "no rules". */
    async branchRules(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!BRANCH.test(a.branch)) return fail("the branch name is not one Loki will send");
      const unsure = (reason: string): { ok: false; reason: string; retryable: boolean; unsure: true } => ({ ok: false, reason, retryable: true, unsure: true });
      const rules = await run(["api", `repos/${t.slug}/rules/branches/${a.branch}`], t.env, "gh api rules");
      if (!rules.ok) return unsure(rules.reason);
      const repo = await run(["api", `repos/${t.slug}`], t.env, "gh api repos");
      if (!repo.ok) return unsure(repo.reason);
      const allow = (repo.json as { allow_auto_merge?: unknown } | null)?.allow_auto_merge;
      // 30 is one page: a full page may not be the whole list.
      if (!Array.isArray(rules.json) || rules.json.length >= 30 || typeof allow !== "boolean") return unsure("the rules of this branch could not be read in full");
      const statuses = new Set<string>(), strict = new Set<string>();
      const sources: { context: string; integration_id: number | null }[] = [];
      let pull = false, reviews = 0, queue = false, gate = false, other = false;
      for (const x of rules.json as ({ type?: unknown; parameters?: { required_status_checks?: unknown; strict_required_status_checks_policy?: unknown; required_approving_review_count?: unknown; require_code_owner_review?: unknown; require_last_push_approval?: unknown; required_reviewers?: unknown } } | null)[]) {
        if (!x || typeof x.type !== "string" || !x.type) return unsure("GitHub returned an unreadable branch rule");
        if (x.type === "merge_queue") queue = true;
        else if (x.type !== "pull_request" && x.type !== "required_status_checks") other = true;
        if (x?.type === "pull_request") {
          const p = x.parameters;
          if (p?.require_code_owner_review || p?.require_last_push_approval || (Array.isArray(p?.required_reviewers) && p.required_reviewers.length)) gate = true;
          if (typeof p?.require_code_owner_review !== "boolean" || typeof p?.require_last_push_approval !== "boolean" ||
              (p.required_reviewers !== undefined && !Array.isArray(p.required_reviewers))) other = true;
          pull = true;
          const n = x.parameters?.required_approving_review_count;
          if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return unsure("GitHub returned an unknown number of required reviews");
          reviews = Math.max(reviews, n);
        }
        if (x.type !== "required_status_checks") continue;
        const checks = x.parameters?.required_status_checks, fresh = x.parameters?.strict_required_status_checks_policy;
        if (!Array.isArray(checks) || (fresh !== undefined && typeof fresh !== "boolean")) return unsure("GitHub returned incomplete status requirements");
        for (const c of checks as ({ context?: unknown; integration_id?: unknown } | null)[]) {
          if (typeof c?.context !== "string" || !c.context.trim()) return unsure("GitHub returned an unreadable required check");
          statuses.add(c.context);
          sources.push({ context: c.context, integration_id: githubAppId(c.integration_id) });
          if (fresh === true) strict.add(c.context);
        }
      }
      return { ok: true, value: { branch: a.branch, required_statuses: [...statuses], strict_statuses: [...strict], status_sources: sources, pull_request: pull, required_reviews: reviews, auto_merge: allow, merge_queue: queue, review_gate: gate, unexamined_rules: other,
        ...(typeof (repo.json as { node_id?: unknown }).node_id === "string" ? { host_repo_id: (repo.json as { node_id: string }).node_id } : {}) } };
    },
    queueState,
    async queuePolicyStatus(a) {
      const t = target(a);
      if ("err" in t) return fail(t.err);
      const unknown = () => fail("GitHub did not confirm the current queue policy status.");
      if (ghHost(t.env) !== "github.com" || !queueOid(a.revision) || !CONTEXT.test(a.context)) return unknown();
      try {
        const page = await run(["api", "--hostname", "github.com",
          `repos/${t.slug}/commits/${a.revision}/status?per_page=100`], t.env, "reading the queue policy status", 15_000);
        if (!page.ok) return unknown();
        const data = page.json as { sha?: unknown; total_count?: unknown; statuses?: unknown };
        if (data?.sha !== a.revision || !Array.isArray(data.statuses) || data.statuses.length !== data.total_count ||
            data.statuses.length >= 100 || data.statuses.some(s => typeof s?.context !== "string")) return unknown();
        const matches = data.statuses.filter(s => s.context.toLowerCase() === a.context.toLowerCase());
        if (!matches.length) return { ok: true, value: null };
        const [status] = matches;
        if (matches.length !== 1 || status.context !== a.context || typeof status.description !== "string" ||
            !["success", "failure", "error", "pending"].includes(status.state)) return unknown();
        return { ok: true, value: { state: status.state as string, description: status.description as string } };
      } catch { return unknown(); }
    },
    async queueVerified(a) {
      const t = target(a);
      if ("err" in t) return fail(t.err);
      const unknown = () => fail("The latest Loki verify result, App or delivered tree could not be confirmed.");
      if (ghHost(t.env) !== "github.com" || !queueOid(a.revision) || !githubAppId(a.app) ||
          (a.final !== undefined && !queueOid(a.final))) return unknown();
      const read = async (path: string) => {
        const r = await run(["api", "--hostname", "github.com", `repos/${t.slug}/${path}`], t.env, "reading queue evidence", 15_000);
        return r.ok ? r.json : null;
      };
      try {
        // A skipped or neutral job can satisfy a host requirement. Only a
        // unique success from the signed producer counts as proof here.
        const successfulCheck = async (): Promise<number | null> => {
          const checks = await read(`commits/${a.revision}/check-runs?check_name=Loki%20verify&filter=latest&per_page=100`) as
            { total_count?: unknown; check_runs?: unknown } | null;
          if (checks?.total_count !== 1 || !Array.isArray(checks.check_runs) || checks.check_runs.length !== 1) return null;
          const [c] = checks.check_runs;
          return c?.name === "Loki verify" && c.app?.id === a.app && c.head_sha === a.revision &&
            c.status === "completed" && c.conclusion === "success" && Number.isSafeInteger(c.id) && c.id > 0
            ? c.id : null;
        };
        const check = await successfulCheck();
        if (check === null) return unknown();
        if (a.member) {
          const { head, base } = a.member;
          if (!queueOid(head) || !queueOid(base) || head === base || head === a.revision || base === a.revision) return unknown();
          const group = await read(`git/commits/${a.revision}`) as
            { sha?: unknown; parents?: unknown; tree?: { sha?: unknown } } | null;
          if (group?.sha !== a.revision || !Array.isArray(group.parents) || group.parents.length !== 2 ||
              group.parents[0]?.sha !== base || group.parents[1]?.sha !== head || !queueOid(group.tree?.sha)) return unknown();
          const pr = await read(`git/commits/${head}`) as { sha?: unknown; tree?: { sha?: unknown } } | null;
          if (pr?.sha !== head || pr.tree?.sha !== group.tree.sha) return unknown();
        }
        if (a.final && a.final !== a.revision) {
          const tree = async (revision: string) => {
            const obj = await read(`git/commits/${revision}`) as { sha?: unknown; tree?: { sha?: unknown } } | null;
            return obj?.sha === revision && queueOid(obj.tree?.sha) ? obj.tree.sha : null;
          };
          const [group, final] = await Promise.all([tree(a.revision), tree(a.final)]);
          if (!group || group !== final) return unknown();
        }
        // A rerun or revoked result can supersede the check while reading
        // Git objects. Accept only the same successful run at both reads.
        if ((a.member || a.final && a.final !== a.revision) && await successfulCheck() !== check) return unknown();
        return { ok: true, value: true };
      } catch { return unknown(); }
    },
    async enqueuePullRequest(a) {
      if (!queueId(a.pullRequestId) || typeof a.request !== "string" || !MARKER.test(a.request)) return fail("The queue request identity is invalid.");
      const current = await queueState(a);
      if (!current.ok) return fail(current.reason);
      const pr = current.value;
      if (pr.pullRequestId !== a.pullRequestId || pr.state !== "open" || pr.draft || pr.entry !== null ||
          pr.branchTip !== a.branchTip ||
          pr.reviewDecision === "CHANGES_REQUESTED" || pr.reviewDecision === "REVIEW_REQUIRED")
        return fail("The pull request changed, requires review or is already queued. Check the host before continuing.");
      const t = target(a);
      if ("err" in t) return fail(t.err);
      if (!a.authorized?.() || !a.recheck || !(await a.recheck().catch(() => false)) || !a.authorized())
        return fail("The signed queue permission or required checks changed before submission.");
      const uncertain = () => ({ ok: false as const, retryable: false, unsure: true as const,
        reason: "GitHub did not confirm the queue request. Inspect the original request before taking further action." });
      try {
        const sent = await run(["api", "--hostname", "github.com", "graphql", "-f", `query=${QUEUE_SUBMIT}`,
          "-f", `pullRequestId=${a.pullRequestId}`, "-f", `head=${a.head}`, "-f", `request=${a.request}`],
          t.env, "requesting a queue entry", 15_000);
        if (!sent.ok) return uncertain();
        const result = sent.json as { errors?: unknown; data?: { enqueuePullRequest?: {
          clientMutationId?: unknown; mergeQueueEntry?: { id?: unknown; pullRequest?: QueuePull & { repository?: { nameWithOwner?: unknown } } }
        } } } | null;
        const payload = result?.data?.enqueuePullRequest, entry = payload?.mergeQueueEntry, pull = entry?.pullRequest;
        if (result?.errors !== undefined || payload?.clientMutationId !== a.request || !queueId(entry?.id) ||
            pull?.id !== a.pullRequestId || pull.number !== Number(a.change) || pull.headRefOid !== a.head ||
            pull.baseRefName !== a.base || typeof pull.repository?.nameWithOwner !== "string" ||
            pull.repository.nameWithOwner.toLowerCase() !== t.slug.toLowerCase()) return uncertain();
        return { ok: true, value: { entry: entry.id, request: a.request } };
      } catch { return uncertain(); }
    },
    /** GitHub's own auto-merge, held to the head that was read. Never --admin, never a force flag, never a merge without --auto. */
    async armMerge(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change) || !COMMIT.test(a.head)) return fail("the change number or the head is not in a form Loki will send");
      const r = await act(["pr", "merge", a.change, "--repo", t.slug, "--auto", "--merge", "--match-head-commit", a.head], t.env, "arming the merge with gh");
      return r.ok ? { ok: true, value: { armed: true } } : r;
    },
    async disarmMerge(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await act(["pr", "merge", a.change, "--repo", t.slug, "--disable-auto"], t.env, "disarming the merge with gh");
      // gh's exit code does not decide: the pull request is read back, after a command that failed too (it may have had no auto-merge request).
      // The queue is read before the pull request, so a queue that merges between the reads shows as merged.
      const before = await queued(t, a.change);
      const seen = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "state,autoMergeRequest"], t.env, "gh pr view");
      const j = seen.ok ? (seen.json as { state?: unknown; autoMergeRequest?: unknown } | null) : null;
      const off = j?.state === "OPEN" && j.autoMergeRequest === null;
      // and again after it, for a change that entered the queue meanwhile
      const q = before.ok && !before.value ? await queued(t, a.change) : before;
      if (!q.ok) return off ? { ...q, reason: "auto-merge is already off for this change, but GitHub did not say whether it is in a merge queue. Check the queue on GitHub" } : q;
      if (q.value) return { ok: false, reason: "this change is in the merge queue, which Loki cannot take it out of. Remove it from the queue on GitHub", retryable: true };
      if (off) return { ok: true, value: { armed: false } };
      if (!r.ok) return r;
      if (!seen.ok) return { ok: false, reason: `gh took the command to disarm, but the pull request could not be read back: ${seen.reason}`, retryable: true, unsure: true };
      if (j?.state === "MERGED" || j?.state === "CLOSED") return { ok: false, reason: `this change is ${j.state.toLowerCase()} already, so there was no merge to disarm`, retryable: false };
      return { ok: false, reason: "gh took the command to disarm, but GitHub does not show auto-merge as off", retryable: true, unsure: true };
    },
    async listChanges(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      const r = await run(["pr", "list", "--repo", t.slug, "--state", "open", "--limit", "1000", "--json", "number,url,title,headRefName,isDraft,isCrossRepository"], t.env, "gh pr list");
      if (!r.ok) return r;
      if (!Array.isArray(r.json)) return { ok: false, reason: "gh pr list returned no list", retryable: true, unsure: true };
      const rows = (r.json as { number?: unknown; url?: unknown; title?: unknown; headRefName?: unknown; isDraft?: unknown; isCrossRepository?: unknown }[])
        .filter((x) => Number.isInteger(x.number) && typeof x.headRefName === "string" && (!a.branchPrefix || x.headRefName.startsWith(a.branchPrefix)))
        .map((x) => ({ change: String(x.number), url: typeof x.url === "string" && /^https:\/\//.test(x.url) ? x.url : null, title: text(x.title, 500), head: String(x.headRefName), draft: x.isDraft === true, ...(x.isCrossRepository === true ? { fork: true } : {}) }));
      return { ok: true, value: rows };
    },
    /** gh lists an organisation's repositories and a person's alike, paging itself; only what the sign-in may read comes back. The address of each is made here
     *  from its owner/name, never taken from what GitHub sent. */
    async listRepositories(a): Promise<AdapterResult<Listed[]>> {
      const env = a.env ?? process.env, host = ghHost(env);
      if (!OWNER.test(a.owner)) return fail("the owner name is not one Loki will send to gh");
      if (host === null || a.host.toLowerCase() !== host) return fail("this is not the GitHub server gh is set to (GH_HOST), so it was not asked");
      const r = await gh(["repo", "list", a.owner, "--limit", "1000000", "--json", "nameWithOwner,isArchived,isFork,isEmpty,diskUsage"], env);
      if (r.code !== 0) {
        if (SIGNED_OUT.test(r.stderr)) return fail(`gh is not signed in on this machine, so GitHub cannot be reached. Sign it in with: ${loginCommand(host)}`);
        if (/could not resolve to an? (organization|user)|HTTP 404|not found/i.test(r.stderr)) return fail(`GitHub has no owner named ${a.owner} that this sign-in can see`);
        const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr);
        return fail(`gh repo list failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, limited || r.code !== 1);
      }
      let rows: unknown;
      try { rows = JSON.parse(r.stdout.slice(0, 100_000_000)); } catch { return { ok: false, reason: "gh repo list returned unreadable output", retryable: true, unsure: true }; }
      if (!Array.isArray(rows)) return { ok: false, reason: "gh repo list returned no list", retryable: true, unsure: true };
      const seen = new Set<string>(), listed: Listed[] = [];
      for (const x of rows as { nameWithOwner?: unknown; isArchived?: unknown; isFork?: unknown; isEmpty?: unknown; diskUsage?: unknown }[]) {
        const name = typeof x.nameWithOwner === "string" ? x.nameWithOwner : "";
        if (!SLUG.test(name) || seen.has(name.toLowerCase())) continue; // a name that is not owner/name is not a repository Loki will clone
        seen.add(name.toLowerCase());
        listed.push({ name, address: `https://${host}/${name}.git`, folder: null, archived: x.isArchived === true, fork: x.isFork === true, empty: x.isEmpty === true,
          size_kb: typeof x.diskUsage === "number" && Number.isFinite(x.diskUsage) && x.diskUsage >= 0 ? Math.round(x.diskUsage) : null });
      }
      return { ok: true, value: listed };
    },
    async viewChange(a) {
      if (!PR_ADDRESS.test(a.url)) return fail("this is not the web address of a pull request");
      const r = await run(["pr", "view", a.url, "--json", "state,isDraft,headRefOid,comments,reviews"], a.env ?? process.env, "gh pr view", 20_000);
      if (!r.ok) return r;
      const j = r.json as { state?: unknown; isDraft?: unknown; headRefOid?: unknown; comments?: unknown; reviews?: unknown }, st = String(j.state ?? "").toLowerCase();
      if (st !== "open" && st !== "merged" && st !== "closed") return { ok: false, reason: "gh pr view gave a state Loki does not know", retryable: false, unsure: true };
      const rows = [j.comments, j.reviews].flatMap((v) => (Array.isArray(v) ? v : [])) as { body?: unknown; createdAt?: unknown; submittedAt?: unknown }[];
      return { ok: true, value: { state: st, draft: j.isDraft === true, head: text(j.headRefOid, 64), words: rows.map((x) => ({ body: text(x.body, 20_000), at: String(x.createdAt ?? x.submittedAt ?? "") })) } };
    },
    async readyChange(a) {
      if (!PR_ADDRESS.test(a.url)) return fail("this is not the web address of a pull request");
      return act(["pr", "ready", a.url], a.env ?? process.env, "gh pr ready", 30_000);
    },
    async whoAmI(a) {
      const env = a.env ?? process.env, at = address(a.url, env);
      if ("err" in at) return fail(at.err);
      const r = await run(["api", "--hostname", at.host, "user"], env, "reading the sign-in", undefined, { signIn: true });
      if (!r.ok) return r;
      const login = (r.json as { login?: unknown } | null)?.login;
      if (typeof login !== "string" || !OWNER.test(login)) return { ok: false, reason: "reading the sign-in gave no name Loki can read", retryable: false, unsure: true };
      return { ok: true, value: { login, host: at.host } };
    },
    async lineRemarks(a) {
      const env = a.env ?? process.env, at = address(a.url, env);
      if ("err" in at) return fail(at.err);
      const read = await readThreads(at.owner, at.name, at.number, env, at.host);
      if (!read.ok) return read;
      if (!COMMIT.test(read.head)) return { ok: false, reason: "The threads of this pull request could not be read.", retryable: true, unsure: true };
      let whole = read.whole;
      const rows: HostRemark[] = [], line = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
      for (const th of read.threads) {
        const [first, ...rest] = th?.comments?.nodes ?? [];
        if (!first) continue;
        const id = first.databaseId;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) { whole = false; continue; } // no id a reply could name
        const to = line(th.line), url = text(first.url, 2_000);
        rows.push({ id: String(id), thread: text(th.id, 200) || null, path: text(th.path, 4_096), side: th.diffSide === "LEFT" ? "-" : "+",
          line_from: to === null ? null : line(th.startLine) ?? to, line_to: to, ...remark(first), resolved: typeof th.isResolved === "boolean" ? th.isResolved : null,
          url: url.startsWith("https://") ? url : null, replies: rest.map(remark) });
      }
      return { ok: true, value: { head: read.head, whole, rows } };
    },
    async writeReview(a) {
      const env = a.env ?? process.env, at = address(a.url, env);
      if ("err" in at) return fail(at.err);
      const moved = "The pull request changed since you read it. Read what changed, then answer again.";
      if (!COMMIT.test(a.head)) return fail(moved);
      if (a.verdict === "changes" && !a.body.trim()) return fail("A request for changes needs your words. Write what should change.");
      const now = await run(["pr", "view", a.url, "--json", "headRefOid,state"], env, "reading the pull request", undefined, { signIn: true });
      if (!now.ok) return { ...now, retryable: false };
      const seen = now.json as { headRefOid?: unknown; state?: unknown } | null;
      if (String(seen?.state ?? "").toUpperCase() !== "OPEN") return fail("This pull request is no longer open, so no review was written.");
      if (seen?.headRefOid !== a.head) return fail(moved);
      // The one write: straight through gh, never through a retry.
      const r = await gh(["api", "--hostname", at.host, "-X", "POST", `repos/${at.owner}/${at.name}/pulls/${at.number}/reviews`, "-f", `commit_id=${a.head}`, "-f", `event=${a.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES"}`, "-f", `body=${a.body}`], env);
      if (r.code !== 0) {
        if (r.code === KILLED || CUT.test(r.stderr)) return { ok: false, reason: "The review was sent and the answer was cut off, so it is not known whether GitHub took it. Look at the pull request before you answer again.", retryable: false, unsure: true };
        if (/HTTP 422/.test(r.stderr)) return fail("GitHub refused this review. It does not let the writer of a pull request approve it.");
        if (r.code === 127 || SIGNED_OUT.test(r.stderr)) return fail(NO_GH);
        return fail(`writing the review failed (${/rate limit|HTTP 429|secondary rate/i.test(r.stderr) ? "GitHub rate limit" : `gh exit ${r.code}`})`);
      }
      let j: Written = null;
      try { j = JSON.parse(r.stdout) as Written; } catch { j = null; } // exit 0: written, even when the answer cannot be read
      const url = text(j?.html_url, 2_000);
      return { ok: true, value: { url: url.startsWith("https://") ? url : null, by: text(j?.user?.login, 100) } };
    },
    async event(a) {
      if (!signedBy(a.headers, a.body, a.secret)) return { ok: true, value: null };
      const low: Record<string, string> = {}; for (const [k, v] of Object.entries(a.headers)) low[k.toLowerCase()] = String(v);
      let n: unknown = null;
      try { const j = JSON.parse(a.body) as { pull_request?: { number?: unknown }; issue?: { number?: unknown }; number?: unknown }; n = j.pull_request?.number ?? j.issue?.number ?? j.number ?? null; } catch { return { ok: true, value: null }; }
      return { ok: true, value: { kind: (low["x-github-event"] ?? "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown", change: typeof n === "number" && Number.isInteger(n) && n > 0 ? String(n) : null } };
    },
  };
}

// C2 DELIVERY: the GitHub Actions pipeline observer (adapter.ts PipelineAdapter.observe). Read-only, through gh with a fixed argv and no shell
// (the Control Plane passes its repos.ts defaultGh, the CLI its own): two reads per pull request, `gh pr view` for the merge commit and
// `gh run list --commit` for the configured workflow's run on it. Everything GitHub returns is untrusted: ids must be digits, a status is mapped
// from a closed set, a URL is kept only when it is https://github.com/<repo>/actions/runs/<id>, and no text from GitHub reaches a shell.
export interface ObservedRun { id: string; status: "started" | "succeeded" | "failed"; url: string | null; startedAt: string | null }
export interface PipelineObservation { merged: boolean; mergeCommit: string; run: ObservedRun | null }
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** A gh failure in one short line: the rate limit named as such, never the raw stderr (it may echo a URL or token scope). */
export function ghFailure(what: string, r: { code: number; stderr: string }): AdapterResult<never> {
  const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr);
  return { ok: false, reason: `${what} failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, retryable: limited || r.code !== 1 };
}
export function githubActionsObserver(gh: GhExec, workflow: string): PipelineAdapter & { observe(a: { repo: string; pr: number }): Promise<AdapterResult<PipelineObservation | null>> } {
  return {
    system: "github_actions",
    enabled: () => true,
    async observe(a) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/.test(a.repo) || !Number.isInteger(a.pr) || a.pr < 1) return { ok: true, value: null };
      const v = await gh(["pr", "view", String(a.pr), "--repo", a.repo, "--json", "state,mergedAt,mergeCommit"]);
      if (v.code !== 0) return ghFailure("gh pr view", v);
      let pr: { state?: unknown; mergedAt?: unknown; mergeCommit?: { oid?: unknown } | null };
      try { pr = JSON.parse(v.stdout.slice(0, 100_000)) as typeof pr; } catch { return { ok: false, reason: "gh pr view returned unreadable output", retryable: true }; }
      const oid = typeof pr.mergeCommit?.oid === "string" && /^[0-9a-f]{40}$/.test(pr.mergeCommit.oid) ? pr.mergeCommit.oid : "";
      const merged = String(pr.state ?? "").toUpperCase() === "MERGED" && oid !== "";
      if (!merged) return { ok: true, value: { merged: false, mergeCommit: "", run: null } };
      const l = await gh(["run", "list", "--repo", a.repo, "--workflow", workflow, "--commit", oid, "--limit", "100", "--json", "databaseId,status,conclusion,url,createdAt,headSha"]);
      if (l.code !== 0) return ghFailure("gh run list", l);
      let runs: unknown;
      try { runs = JSON.parse(l.stdout.slice(0, 500_000)); } catch { return { ok: false, reason: "gh run list returned unreadable output", retryable: true }; }
      // a skipped run did no deploying: it is neither a success nor a failure
      const first = Array.isArray(runs) ? (runs as Array<Record<string, unknown>>).find((r) => r && r.headSha === oid && String(r.conclusion ?? "").toLowerCase() !== "skipped" && (typeof r.databaseId === "number" || (typeof r.databaseId === "string" && /^\d{1,20}$/.test(r.databaseId)))) : undefined;
      if (!first) return { ok: true, value: { merged: true, mergeCommit: oid, run: null } };
      const id = String(first.databaseId);
      const st = String(first.status ?? "").toLowerCase(), con = String(first.conclusion ?? "").toLowerCase();
      const status: ObservedRun["status"] = st !== "completed" ? "started" : con === "success" ? "succeeded" : "failed";
      const url = typeof first.url === "string" && first.url.toLowerCase() === `https://github.com/${a.repo}/actions/runs/${id}`.toLowerCase() ? first.url : null;
      const startedAt = typeof first.createdAt === "string" && ISO.test(first.createdAt) ? first.createdAt : null;
      return { ok: true, value: { merged: true, mergeCommit: oid, run: { id, status, url, startedAt } } };
    },
  };
}
