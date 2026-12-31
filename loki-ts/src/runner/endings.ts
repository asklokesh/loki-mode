// loki-ts/src/runner/endings.ts -- the five endings of a run or a queue item, decided by rule from facts the caller already holds.
// It reads failure text through retry_class.ts (classifyFailure, usageLimitOf, sdkAuthCause, providerCause) and adds no classifier of its own beyond
// the HTTP status of the code host and the model endpoint, which retry_class.ts does not name.
import { redactSecrets } from "../util/redact.ts";
import { awayOf, classifyFailure, providerCause, sdkAuthCause, usageLimitOf } from "./retry_class.ts";

export type Ending = "done" | "failed" | "not_now" | "held" | "unknown";
export type HoldCause = "access_refused" | "login_expired" | "lost_three_times" | "not_now_24h" | "unknown_act";
export interface EndFacts { rc: number; verdict: string | null; text: string; usageWait?: { resetsAt: string | null } | null; httpStatus?: number | null; openIntents?: number; boxLost?: boolean }
export interface EndDecision { ending: Ending; reason: string; cause: HoldCause | null; not_before: string | null; counts: boolean }

/** The word for a run that `loki start` refused before it began: it is not a run that failed. */
export const NOT_STARTED = "NOT STARTED";
/** The last line a run's output holds that says why: its own `loki:` line when there is one, else its last line. Secrets masked, at most 300 characters. */
export function lastSaid(output: string): string {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.findLast((l) => /^(loki start|loki|engine10|start):\s/.test(l)) ?? lines.at(-1) ?? "";
  return redactSecrets(line.replace(/^(?:loki start|loki|engine10|start):\s*/, "")).slice(0, 300);
}
/** `loki start` exits 2 when it refuses before any run begins (a model the project does not allow, no provider, a run already working there). Why it did,
 *  or null when a run began. */
export function neverStarted(r: { rc: number; output: string; verdict?: string | null; runId?: string | null }): string | null {
  return r.rc !== 2 || r.verdict || r.runId ? null : lastSaid(r.output) || "It exited with code 2 and said nothing.";
}
/** The word for how one run of a list ended: its own verdict, else what its exit says. */
export function verdictWord(r: { rc: number; output: string; verdict?: string | null; runId?: string | null }): string {
  return r.verdict || (r.rc === 0 ? "COMPLETED (no proof verdict)" : neverStarted(r) !== null ? NOT_STARTED : `FAILED (exit ${r.rc})`);
}

/** A not-now item that has waited this long in all becomes held. */
export const NOT_NOW_TOTAL_MS = 24 * 3600_000;
export const ENDING_PLAIN: Record<Ending, string> = {
  done: "Done.",
  failed: "It ran and the checks said no.",
  not_now: "Not now. Loki will come back to it.",
  held: "Held. A person is needed.",
  unknown: "Loki cannot tell whether something it sent arrived. A person needs to look.",
};

const SPREAD_BASE_MS = 60_000, SPREAD_MAX_MS = 30 * 60_000;
/** The longest pause spreadMs gives between two tries: a not_before further ahead waits for a reset the provider named. */
export const SPREAD_LONGEST_MS = SPREAD_MAX_MS * 1.5;
/** 60 s doubling to 30 min by the number of tries, times a random 0.5 to 1.5 so a crowd of items does not come back together. */
export function spreadMs(tries: number, rand: () => number = Math.random): number {
  const n = Number.isFinite(tries) && tries > 0 ? Math.min(Math.floor(tries), 20) : 0;
  const base = Math.min(SPREAD_BASE_MS * 2 ** n, SPREAD_MAX_MS);
  const r = Math.min(Math.max(rand(), 0), 1);
  return Math.round(base * (0.5 + r));
}

// The status of an answer from the code host or the model endpoint, as their own tools print it. A bare number in the output is never read (it is ordinary test text, or the number of a pull request in an address).
const HOST = /(?:api\.github\.com|github\.com|gitlab\.com|bitbucket\.org|api\.anthropic\.com|openrouter\.ai|anthropic|\bgithub api\b)/i;
const STATUS_AFTER_HOST = new RegExp(`${HOST.source}[^\\n]{0,160}?\\b(?:HTTP(?:/[\\d.]+)?|status(?: code)?|error|code)[ :=]{1,3}(401|403|404)\\b`, "i");
const GH_STATUS = /\(HTTP (401|403|404)\)|\bHTTP\/[12](?:\.\d)? (401|403|404)\b|"status":\s*(401|403|404)\b[^\n]{0,80}"type":\s*"(?:authentication_error|permission_error|not_found_error)"/;
const GIT_REFUSED = /remote: (?:Permission to [^\n]* denied|Repository not found)|fatal: (?:Authentication failed|repository '[^']*' not found)|The requested URL returned error: (401|403|404)/;
const GIT_LOGIN = /fatal: Authentication failed|could not read Username|Bad credentials/i;
const HOST_AWAY = /Could not resolve host|Failed to connect to [^\n]{0,80}(?:port|after)|Connection (?:refused|reset by peer|timed out)|RPC failed|early EOF|The remote end hung up unexpectedly/i;

function statusOfText(text: string): number | null {
  const m = GH_STATUS.exec(text) ?? STATUS_AFTER_HOST.exec(text) ?? GIT_REFUSED.exec(text);
  if (!m) return null;
  const n = m.slice(1).find((x) => x !== undefined);
  return n ? Number(n) : GIT_LOGIN.test(text) ? 401 : 403;
}

export function endingOf(f: EndFacts, now: Date, tries = 0, rand: () => number = Math.random): EndDecision {
  const later = (ms: number): string => new Date(now.getTime() + ms).toISOString();
  if ((f.openIntents ?? 0) > 0) return { ending: "unknown", reason: "Something was being sent when the run ended, and Loki cannot tell whether it arrived.", cause: "unknown_act", not_before: null, counts: false };
  if (f.rc === 0) return { ending: "done", reason: "The run finished and its checks passed.", cause: null, not_before: null, counts: false };
  const text = f.text ?? "";
  // A run that reached a verdict below VERIFIED was judged: what its checks printed ("connection refused", a 404 page) is about the project, not about Loki's hosts.
  const judged = f.verdict !== null && f.verdict !== "" && !f.verdict.startsWith("VERIFIED");
  const status = f.httpStatus ?? (judged ? null : statusOfText(text));
  if (status === 401 || status === 403 || status === 404) {
    const login = status === 401 || GIT_LOGIN.test(text);
    return { ending: "held", reason: login ? "The login was refused. Someone needs to sign in again." : "The code host or the model refused access. Someone needs to check the permissions.", cause: login ? "login_expired" : "access_refused", not_before: null, counts: false };
  }
  const exit = { exit: f.rc, stderrTail: text };
  if (sdkAuthCause(text) !== null || providerCause(text)?.startsWith("auth:")) return { ending: "held", reason: "The provider login has expired. Someone needs to sign in again.", cause: "login_expired", not_before: null, counts: false };
  if (f.usageWait || usageLimitOf(exit)) {
    const at = f.usageWait?.resetsAt ? Date.parse(f.usageWait.resetsAt) : NaN;
    const from = Number.isFinite(at) && at > now.getTime() ? at - now.getTime() : 0;
    return { ending: "not_now", reason: "The provider's usage limit was reached. It will try again after the reset.", cause: null, not_before: later(from + spreadMs(tries, rand)), counts: false };
  }
  const away = status !== null && (status === 429 || status >= 500) || !judged && (HOST_AWAY.test(text) || awayOf(exit) !== null || classifyFailure(text).reason === "transient_marker");
  if (away) return { ending: "not_now", reason: "The provider or the code host is not answering right now.", cause: null, not_before: later(spreadMs(tries, rand)), counts: false };
  if (f.boxLost) return { ending: "not_now", reason: "The box the work ran in was lost. It will start again.", cause: null, not_before: later(spreadMs(tries, rand)), counts: false };
  return { ending: "failed", reason: f.verdict ? "It ran and the checks said no." : "It ran and did not finish.", cause: null, not_before: null, counts: true };
}
