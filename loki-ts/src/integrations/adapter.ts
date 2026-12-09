// A3: the one adapter interface for outside systems. The core calls these types; only the files beside this one
// (writeback.ts for Jira and Linear, servicenow.ts, github.ts) know a vendor. Every adapter is off until its own
// environment settings are complete, reads credentials from the environment by name at call time, never logs or
// writes a credential, and never throws: a failure comes back as { ok: false } and the caller warns and goes on.
// No adapter result changes a verdict, an exit code or a stage status.

import { createHash } from "node:crypto";

/** One outside call's outcome. `retryable` says whether the same call may succeed later (network error, 5xx, 429). */
export type AdapterResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; reason: string; retryable: boolean };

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

/** Source control. GitHub today, through autonomy/lib/engine10-push.sh (integrations/github.ts). */
export interface OpenPrInput { repoDir: string; branch: string; title: string; bodyFile: string; draft: boolean; pinnedOrigin: string; base?: string | null; env?: NodeJS.ProcessEnv }
export interface SourceControlAdapter {
  readonly system: "github";
  /** Push the branch and open a pull request, or reuse the open one for the branch. */
  openOrUpdatePr(a: OpenPrInput): AdapterResult<{ url: string; existing: boolean | null; local: boolean }>;
  /** Replace a reused pull request's body (and title) and mark it ready unless keepDraft. */
  updatePr(a: { repoDir: string; branch: string; bodyFile: string; url: string; pinnedOrigin: string; keepDraft?: boolean; title?: string; env?: NodeJS.ProcessEnv }): AdapterResult;
  /** The loki/receipt commit status on a head sha. */
  setStatus(a: { repoDir: string; sha: string; state: "success" | "failure"; description: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }): AdapterResult;
}

/** Paging (PagerDuty and the like). A typed seam for the incident lane; no implementation in this lane. */
export interface PagingAdapter {
  readonly system: string;
  enabled(): boolean;
  acknowledge?(incidentId: string): Promise<AdapterResult>;
  note?(incidentId: string, text: string): Promise<AdapterResult>;
  resolve?(incidentId: string): Promise<AdapterResult>;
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

/** https, or http to a loopback host (a local stub or tunnel). Anything else would send credentials in clear. */
export function secureUrl(url: string | undefined): boolean {
  try {
    const u = new URL(url ?? "");
    if (u.protocol === "https:") return true;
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
