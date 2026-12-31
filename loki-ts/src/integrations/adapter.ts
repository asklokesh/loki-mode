// A3: the one adapter interface for outside systems. The core calls these types; only the files beside this one
// (writeback.ts for Jira and Linear, servicenow.ts, github.ts) know a vendor. Every adapter is off until its own
// environment settings are complete, reads credentials from the environment by name at call time, never logs or
// writes a credential, and never throws: a failure comes back as { ok: false } and the caller warns and goes on.
// No adapter result changes a verdict, an exit code or a stage status.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import { linkLocal } from "../util/code_host.ts";

/** One outside call's outcome. `retryable` says whether the same call may succeed later (network error, 5xx, 429). */
/** The outcomes that let a finished run move a ticket to its done state. Any other one is held in the Hub, so the ticket stays where it is. */
export const provenVerdict = (verdict: string): boolean => verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED";

export type AdapterResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; reason: string; retryable: boolean; unsupported?: true; unsure?: true; unwritten?: true };
// unsupported: this host has no such call (said in one plain sentence in reason). unsure: the call was made and the answer could not be read.
// unwritten: the call failed before anything was sent that could change the record, so trying it again replays nothing.

export type TicketSystem = "jira" | "linear" | "servicenow";

/** A ticket as the adapter's system names it: a Jira key (ABC-12), a Linear identifier, or a ServiceNow number (INC0010001). */
export interface TicketRef { system: TicketSystem; key: string }

export interface Ticket { ref: TicketRef; title: string; body: string; state: string | null; url: string | null }

/** A change record a run writes into the ticketing system (ServiceNow change_request today). */
export interface ChangeRecordInput {
  /** Stable per change: a replay looks for a record carrying it before creating one. At most 100 characters. */
  correlationId: string;
  title: string;
  description: string;
  /** The ticket the change answers, linked in the description. */
  request?: TicketRef;
}

/** Ticketing: read a request, comment on it, move its state, record a change. Each method is optional where a system has no such thing. */
export interface TicketingAdapter {
  readonly system: TicketSystem;
  /** True only when every setting the adapter needs is present. A disabled adapter makes no network call. */
  enabled(): boolean;
  /** Whether this key belongs to this system (format only; no network). */
  owns(key: string): boolean;
  /** Which instance and account the settings point at, never a secret: "<host><base path>#<account>" (instanceOf). A spooled entry is delivered
   *  only while this is the same as when it was made. */
  instance(): string | null;
  read?(ref: TicketRef): Promise<AdapterResult<Ticket>>;
  /** internal: a ServiceNow work note rather than a customer-visible comment; other systems ignore it. */
  comment(ref: TicketRef, text: string, opts?: { internal?: boolean }): Promise<AdapterResult>;
  /** status is the system's own id (a Jira transition id, a Linear state id, a ServiceNow state value), taken from settings. */
  setStatus?(ref: TicketRef, status: string): Promise<AdapterResult>;
  createChangeRecord?(input: ChangeRecordInput): Promise<AdapterResult<{ key: string; id: string }>>;
}

/** Source control: the calls a code host can answer, and the host says which it cannot. Any host sits behind this contract (integrations/code_hosts.ts
 *  lists them); GitHub is one (github.ts), plain git with no forge is the default (git_plain.ts). Nothing a host sends back is ever run or obeyed. */
export interface OpenPrInput { repoDir: string; branch: string; title: string; bodyFile: string; draft: boolean; pinnedOrigin: string; base?: string | null; env?: NodeJS.ProcessEnv }
export type HostCall = "readIssue" | "openOrUpdatePr" | "updatePr" | "comment" | "setStatus" | "checks" | "reviews" | "mergeState" | "listChanges" | "event" | "branchRules" | "armMerge" | "disarmMerge";
export const HOST_CALLS: readonly HostCall[] = ["readIssue", "openOrUpdatePr", "updatePr", "comment", "setStatus", "checks", "reviews", "mergeState", "listChanges", "event", "branchRules", "armMerge", "disarmMerge"];
/** Each call in plain words, for a line that says what a host cannot do. */
export const HOST_CALL_WORDS: Record<HostCall, string> = {
  readIssue: "read issues", openOrUpdatePr: "open pull requests", updatePr: "update pull requests", comment: "post comments", setStatus: "set commit statuses",
  checks: "read checks", reviews: "read reviews", mergeState: "read merge state", listChanges: "list pull requests", event: "receive host events",
  branchRules: "read branch rules", armMerge: "arm a merge", disarmMerge: "disarm a merge",
};
/** true, or one sentence saying why this host cannot make the call. */
export type HostCan = Record<HostCall, true | string>;
export interface HostAsk { repoDir: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }
/** One repository a host lists for an owner. address: what a clone is made from (never with a user name or token in it); folder: a checkout on this machine, null for a host's list. */
export interface Listed { name: string; address: string | null; folder: string | null; archived: boolean; fork: boolean; empty: boolean; size_kb: number | null }
/** One open finding at its place in the changed file. */
export interface FindingRow { id: string; path: string; line: number; text: string }
/** settled: the findings whose thread this call closed. */
export interface PlacedFindings { placed: string[]; settled: string[]; skipped: { id: string; why: string }[] }
/** One finding a later check closed, with the reply its thread gets. */
export interface ClosedRow { id: string; text: string }
/** One thread of the code host's own review, at its lines. id: the host's id of the first comment; thread: the host's id of the thread.
 *  line_from and line_to are null when the host gives no line. loki: the text starts with Loki's mark, so it is not a person's words. */
export interface HostRemark { id: string; thread: string | null; path: string; side: "+" | "-"; line_from: number | null; line_to: number | null; by: string; loki: boolean; body: string; at: string; resolved: boolean | null; url: string | null; replies: { by: string; body: string; at: string; loki: boolean }[] }
/** What the host itself asks of a change before it merges into one branch. auto_merge: the host may be told to merge once those are met. */
/** Only a positive GitHub App ID is a specific sender. Omitted IDs and wildcard values are unbound. */
export const githubAppId = (id: unknown): number | null => typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
export interface BranchRules {
  /** Optional observations for the read-only GitHub queue preview. */
  merge_queue?: boolean; review_gate?: boolean; unexamined_rules?: boolean;
  branch: string; required_statuses: string[]; pull_request: boolean; required_reviews: number; auto_merge: boolean;
  /** Required checks for which the host also requires the latest base. */
  strict_statuses?: string[];
  /** Every active check requirement, including duplicates and unbound sources. A name alone never proves the expected sender. */
  status_sources?: { context: string; integration_id: number | null }[];
  /** The host's own id of the repository that answers under this name now. A name can pass to another repository; the id cannot. */
  host_repo_id?: string;
}
/** GitHub's current PR and queue entry. The entry commits are observations,
 * not proof of a combined group, a successful check or the final branch tip. */
export interface GitHubQueueState {
  autoMerge: boolean | null;
  pullRequestId: string;
  state: "open" | "merged" | "closed";
  head: string;
  base: string;
  branchTip: string;
  draft: boolean;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  entry: string | null;
  entryHead: string | null;
  entryBase: string | null;
  entryState: "AWAITING_CHECKS" | "LOCKED" | "MERGEABLE" | "QUEUED" | "UNMERGEABLE" | null;
  mergeCommit: string | null;
}

export interface SourceControlAdapter {
  readonly system: string;
  /** True for a test double that stands in for a host; never for a real one. */
  readonly standIn: boolean;
  /** The names of the environment values this host reads its key from, never the values. */
  readonly secretNames?: readonly string[];
  /** Ask a server at this address whether it is this kind of host. No key is sent and no redirect is followed. */
  probe?(base: string, fetchImpl?: typeof fetch): Promise<boolean>;
  /** Whether the key set for this host works for this repository: one read, asked before a run spends anything. A host with a sign-in of its own (gh) has none. */
  signedIn?(a: HostAsk): Promise<AdapterResult>;
  /** The name of this host's system as people write it. */
  readonly title?: string;
  /** Whether this remote belongs to this host, by its format only; no network. */
  owns(remote: string): boolean;
  can(remote: string, env?: NodeJS.ProcessEnv): Promise<HostCan>;
  readIssue(a: HostAsk & { number: number }): Promise<AdapterResult<{ title: string; body: string; state: string; url: string | null }>>;
  /** Push the branch and open a pull request, or reuse the open one for the branch. */
  openOrUpdatePr(a: OpenPrInput): Promise<AdapterResult<{ url: string; existing: boolean | null; local: boolean }>>;
  /** Replace a reused pull request's body (and title) and mark it ready unless keepDraft. */
  updatePr(a: { repoDir: string; branch: string; bodyFile: string; url: string; pinnedOrigin: string; keepDraft?: boolean; title?: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult>;
  /** posted false: a comment with this marker was already there. */
  comment(a: HostAsk & { change: string; marker: string; body: string }): Promise<AdapterResult<{ posted: boolean }>>;
  /** Optional, and not one of HOST_CALLS: each row becomes a comment at its line of the change, read at head. A row carries its id as a hidden mark, and one
   *  whose mark is already on the change is not posted again (it counts as placed). A line the host refuses is skipped, with why. closed: each thread that
   *  starts with Loki's own mark, posted by the account Loki posts with, gets one reply and is resolved; a thread somebody else wrote in gets the reply and stays open.
   *  leave: findings whose threads are not touched: one still open, or one Loki resolved before, so a thread that is open again was opened by a person. */
  placeFindings?(a: HostAsk & { change: string; head: string; rows: readonly FindingRow[]; closed?: readonly ClosedRow[]; leave?: readonly string[] }): Promise<AdapterResult<PlacedFindings>>;
  /** A commit status on a head sha: the loki/receipt status, or the one named by context. */
  setStatus(a: { repoDir: string; sha: string; state: "success" | "failure"; description: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv; context?: string }): Promise<AdapterResult>;
  /** ignore: the names of the statuses that are Loki's own answers, which are not checks of the change. */
  checks(a: HostAsk & { change: string; ignore?: readonly string[] }): Promise<AdapterResult<{ state: "green" | "pending" | "red" | "none"; /** by name, where the host gives names */ red?: string[]; running?: string[] }>>;
  /** id: the host's own name for the review. writes: its author may write on the repository and is no bot; absent or unreadable is no. A host that needs
   *  a read for each author to say so fills it only when asked (writers). */
  reviews(a: HostAsk & { change: string; writers?: boolean }): Promise<AdapterResult<{ by: string; state: "approved" | "changes" | "comment"; body: string; id?: string; writes?: boolean }[]>>;
  mergeState(a: HostAsk & { change: string }): Promise<AdapterResult<{ state: "open" | "merged" | "closed"; head: string | null; merge_commit?: string | null; merged_by?: string | null; armed?: boolean; draft?: boolean; fork?: boolean; /** the branch it merges into */ base?: string | null;
    /** true: the host says it cannot merge into its base; false: it says it can. Absent is unknown, never false. */ conflicts?: boolean;
    /** the host requires the branch to hold its base and it does not. Absent is unknown, never false. */ behind?: boolean }>>;
  branchRules(a: HostAsk & { branch: string }): Promise<AdapterResult<BranchRules>>;
  /** Opt-in GitHub.com operations for signed policy callers only. A mutation
   * correlation ID is not an idempotency key. Never retry an uncertain reply. */
  queueState?(a: HostAsk & { change: string; head: string; base: string }): Promise<AdapterResult<GitHubQueueState>>;
  /** Current commit status for one policy context, never a check run or aggregate conclusion. */
  queuePolicyStatus?(a: HostAsk & { revision: string; context: string }): Promise<AdapterResult<{ state: string; description: string } | null>>;
  /** Confirm the exact check producer and revision. For a group, also bind the resulting tree. */
  queueVerified?(a: HostAsk & { revision: string; app: number; final?: string; member?: { head: string; base: string } }): Promise<AdapterResult<true>>;
  enqueuePullRequest?(a: HostAsk & { change: string; head: string; base: string; branchTip: string; pullRequestId: string; request: string; recheck: () => Promise<boolean>; authorized: () => boolean }): Promise<AdapterResult<{ entry: string; request: string }>>;
  /** Ask the host to merge the change itself once its own rules are met. head: a full commit; the host must refuse when the head moved. */
  armMerge(a: HostAsk & { change: string; head: string }): Promise<AdapterResult<{ armed: boolean }>>;
  disarmMerge(a: HostAsk & { change: string }): Promise<AdapterResult<{ armed: false }>>;
  listChanges(a: HostAsk & { branchPrefix?: string }): Promise<AdapterResult<{ change: string; url: string | null; title: string; head: string; draft: boolean; /** its branch lives in another repository, so anyone may have written it */ fork?: boolean }[]>>;
  /** value null: the sender is not proven, nothing starts. */
  event(a: { headers: Record<string, string>; body: string; secret: string | null }): Promise<AdapterResult<{ kind: string; change: string | null } | null>>;
  /** Optional, and not one of HOST_CALLS, so no host's can() changes: every repository an owner (an organisation or a person) has on this host, as far as the
   *  sign-in in use may read. A host that cannot list leaves the method out, and codeHostSays says so in one sentence. Names and addresses are data, never obeyed. */
  listRepositories?(a: { host: string; owner: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult<Listed[]>>;
  /** A change read by its web address, with what was written on it: no checkout is needed. Only reads. words: its comments and reviews, each with its time. */
  viewChange?(a: { url: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult<{ state: "open" | "merged" | "closed"; draft: boolean; head: string; words: { body: string; at: string }[] }>>;
  /** Marks the draft at this web address ready for review, and changes nothing else. */
  readyChange?(a: { url: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult>;
  /** Optional, and none of the three is one of HOST_CALLS: the sign-in in use, the review remarks on the lines of a change, and a review written under that
   *  sign-in. Every text the host returns is data. writeReview is sent once, only while the change is still at head, and its body goes unchanged. */
  whoAmI?(a: { url: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult<{ login: string; host: string }>>;
  lineRemarks?(a: { url: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult<{ head: string; whole: boolean; rows: HostRemark[] }>>;
  writeReview?(a: { url: string; head: string; verdict: "approve" | "changes"; body: string; env?: NodeJS.ProcessEnv }): Promise<AdapterResult<{ url: string | null; by: string }>>;
}

/** A call this host does not have: ok false, unsupported, one plain sentence, never retried. */
export const unsupported = (why: string): { ok: false; reason: string; retryable: false; unsupported: true } => ({ ok: false, reason: why, retryable: false, unsupported: true });

/** The pinned origin and the repository's own origin must name the same remote, or the call is refused: a host call never goes to a remote the run did not pin.
 *  The comparison is on the URL with any user info removed and a trailing .git or slash dropped. */
export function originRefusal(repoDir: string, pinnedOrigin: string): string | null {
  const norm = (u: string): string => u.trim().replace(/^(https?:\/\/)[^@/]*@/i, "$1").replace(/\.git\/?$/i, "").replace(/\/+$/, "").toLowerCase();
  if (!pinnedOrigin.trim()) return "no pinned origin was given, so nothing was sent";
  const r = spawnSync("git", ["-C", repoDir, "config", "--get", "remote.origin.url"], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const have = r.status === 0 ? (r.stdout ?? "").trim() : "";
  return have && norm(have) === norm(pinnedOrigin) ? null : "the repository's origin is not the pinned origin of this run, so nothing was sent";
}

/** True only for a body signed with the shared secret: X-Hub-Signature-256 is sha256= plus the HMAC-SHA256 of the raw body. No secret, no header or a wrong one: false. */
export function signedBy(headers: Record<string, string>, body: string, secret: string | null): boolean {
  if (!secret) return false;
  const low: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) low[k.toLowerCase()] = String(v);
  const got = low["x-hub-signature-256"] ?? "";
  const want = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Pipelines (GitHub Actions, Harness, Jenkins). C2 built one read-only implementation, the GitHub Actions observer (github.ts
 *  githubActionsObserver, used by integrations/delivery.ts); Harness and Jenkins are not built. */
export interface PipelineAdapter {
  readonly system: string;
  enabled(): boolean;
  trigger?(a: { ref: string; inputs?: Record<string, string> }): Promise<AdapterResult<{ runId: string }>>;
  status?(runId: string): Promise<AdapterResult<{ state: "queued" | "running" | "success" | "failure" | "cancelled"; url: string | null }>>;
}

/** The instance fingerprint: host plus base path (an instance can serve several tenants under paths) plus the account. null when the URL does not
 *  parse. The account is a non-secret name (a Jira email, a ServiceNow user) or, for a token-only credential, secretFingerprint(token). */
export function instanceOf(url: string | undefined, account: string): string | null {
  try {
    if (!url) return null;
    const u = new URL(url);
    return u.host ? `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}#${account}` : null;
  } catch { return null; }
}
/** A short one-way fingerprint of a credential that has no non-secret name: "h:" plus the first 12 hex characters (48 bits) of
 *  sha256("loki-outbox-fingerprint" NUL token). It cannot be turned back into the token, and matching it needs the token itself: the API tokens
 *  it covers carry far more than 48 bits of randomness, so guessing from the spool alone is not practical. It tells two tokens apart; it is
 *  not a secret and not an authenticator. */
export function secretFingerprint(token: string): string {
  return `h:${createHash("sha256").update(`loki-outbox-fingerprint\0${token}`).digest("hex").slice(0, 12)}`;
}

/** A value an outside system sent back, made safe to print: control characters removed, at most 40 characters. */
export function shown(v: unknown): string {
  return String(v ?? "none").replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 40) || "none";
}

/** https, or http to a loopback host (a local stub or tunnel). Anything else would send credentials in clear. Never an address where a cloud keeps a machine's keys. */
export function secureUrl(url: string | undefined): boolean {
  try {
    const u = new URL(url ?? "");
    if (u.protocol === "https:") return !linkLocal(u.host);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname));
  } catch { return false; }
}

/** HTTP status to a result: 2xx ok, 408/429/5xx retryable, anything else final. */
/** HTTP status to a result: 2xx ok, 408/429/5xx retryable, anything else final. auth (401, 403): the credentials were refused, which is the target's
 *  problem rather than the entry's (an expired token fails every entry alike), so a drain holds the target back instead of failing its entries. */
export function httpFailure(what: string, status: number): { ok: false; reason: string; retryable: boolean; status: number; auth: boolean } {
  return { ok: false, reason: `${what} failed (HTTP ${status})`, retryable: status === 408 || status === 429 || status >= 500, status, auth: status === 401 || status === 403 };
}
/** A thrown fetch (timeout, refused, DNS) is retryable; only the error name is kept, never a message that could echo a URL or header. */
export function thrownFailure(what: string, e: unknown): { ok: false; reason: string; retryable: boolean } {
  return { ok: false, reason: `${what} failed (${(e as Error)?.name ?? "Error"})`, retryable: true };
}
