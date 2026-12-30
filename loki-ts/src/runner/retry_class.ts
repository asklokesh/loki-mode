// loki-ts/src/runner/retry_class.ts -- failure classification for provider sessions.
//
// classifyFailure separates a TRANSIENT failure (worth retrying) from a
// NON-RETRYABLE one (retrying only burns tokens and wall-clock). An
// UNRECOGNIZED failure classifies as TRANSIENT; only a positively-identified
// permanent error is non_retryable.

import { redactSecrets } from "../util/redact.ts";
import type { EventEnvelope } from "../engine10/types.ts";
export type RetryClass = "transient" | "non_retryable";

// Positively-identified PERMANENT failures. Every pattern here must describe a
// condition that CANNOT change by retrying the identical request:
//   - credentials absent/invalid  -> same result every time
//   - a model/endpoint that does not exist -> same result every time
//   - a malformed request the engine itself built -> same result every time
//   - hard quota exhaustion (distinct from a rate limit, which IS transient)
//
// Deliberately conservative. Anything ambiguous is left out so it falls through
// to transient. A false "non_retryable" is the expensive mistake (it abandons
// recoverable work); a false "transient" merely costs one more retry.
//
// SCAN-TARGET HAZARD, and this is why the patterns below are narrower than they
// look like they "should" be. The text handed to classifyFailure is the agent's
// ENTIRE captured output (the caller reads capturedOutputPath, the
// same file the completion-promise check parses) -- up to 64KB of
// the agent's own prose, test logs, and fixtures. It is NOT a provider error
// envelope. So any pattern that is also ordinary APPLICATION vocabulary matches
// an agent that merely BUILT that feature: a bare "401" appears in every auth
// test log, "permission denied" and "payment required" appear in ordinary UI
// copy. Those alternatives were removed because they fired on benign output and
// aborted healthy runs outright (the run terminates, it does not just skip a
// retry). What remains is provider-specific wire text that an application
// building the feature has no reason to emit.
//
// The rule for anything added here: it must be a string the PROVIDER emits when
// rejecting the request, not a string an app can legitimately print. When in
// doubt, leave it out -- omission costs one retry, inclusion can kill a build.
const NON_RETRYABLE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["auth", /\b(?:invalid[_ -]?api[_ -]?key|invalid[_ -]?x-api-key|authentication[_ -]?(?:failed|error))/i],
  ["unknown_model", /\b(?:model[_ -]?not[_ -]?found|unknown[_ -]?model|does not exist.{0,20}model)/i],
  ["bad_request", /\b(?:invalid[_ -]?request[_ -]?error|malformed[_ -]?request)/i],
  // "quota"/"billing" = the account is out of funds; unlike a rate limit this
  // does not clear on its own within a run.
  ["quota_exhausted", /\b(?:insufficient[_ -]?(?:quota|credit|funds)|billing[_ -]?(?:hard[_ -]?limit|issue)|credit[_ -]?balance[_ -]?(?:is[_ -]?)?too[_ -]?low|exceeded your current quota|check your plan and billing details)/i],
];

/** A lost connection to the model provider, the one list every reader takes it from. `codes` count anywhere in a provider-written line. `words` carry no code, so
 *  they count only as the whole text of the engine's own line (the SDK's two wrappers allowed), never inside a longer sentence, a model's text or a test's output. */
export const LOST_CONNECTION = {
  codes: "ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up",
  words: /^\[sdk-loop error: (?:Claude Code returned an error result: )?(?:API Error: )?(?:Connection error|fetch failed|network error|terminated|other side closed|premature close|(?:The )?socket connection was closed unexpectedly)\.?\]$/i,
} as const;

// Explicitly TRANSIENT markers that must win even if a permanent-looking word
// appears nearby. A rate limit is the classic case: it often carries a 4xx and
// quota-adjacent wording, but it absolutely does clear with time, and treating
// it as permanent would abandon healthy builds.
const TRANSIENT_OVERRIDE = new RegExp(String.raw`\b(?:rate[_ -]?limit|429\b|overloaded|please try again|temporarily unavailable|timeout|timed out|${LOST_CONNECTION.codes}|502\b|503\b|504\b|529\b|bad gateway|gateway time-?out|service unavailable)`, "i");

// Provider billing wording that is unambiguous even when sent with a 429: OpenAI
// and Google models (reachable through opencode) return exhausted-funds errors under 429, so this must beat the
// override. Deliberately narrow: bare "insufficient quota" or RESOURCE_EXHAUSTED
// also appear in per-minute rate limits and stay transient.
const BILLING_STRONG = /\b(?:insufficient_quota|check your plan and billing details)/i;

export type RetryDecision = {
  readonly klass: RetryClass;
  /** Which rule matched, for logs/telemetry. "unrecognized" when none did. */
  readonly reason: string;
};

export function classifyFailure(text: string): RetryDecision {
  const t = text ?? "";
  if (t.trim() === "") return { klass: "transient", reason: "empty_output" };

  if (BILLING_STRONG.test(t)) return { klass: "non_retryable", reason: "quota_exhausted" };

  // Transient overrides are checked next so a rate limit is never mistaken for
  // a permanent quota failure.
  if (TRANSIENT_OVERRIDE.test(t)) return { klass: "transient", reason: "transient_marker" };

  for (const [reason, re] of NON_RETRYABLE_PATTERNS) {
    if (re.test(t)) return { klass: "non_retryable", reason };
  }

  // Unrecognized -> retry, preserving existing behavior exactly.
  return { klass: "transient", reason: "unrecognized" };
}

// P12-09: quota exhaustion is a bounded wait-then-rerun of the SAME provider call, not a fatal stop.
// Only the call is repeated (never the stage), so no stage side effect runs twice. Auth stays fatal.
const SDK_ERR = /\[sdk-loop error: [^\n]*?(?:(Failed to authenticate|API key is invalid|Not logged in)|(credit balance))/; // the SDK's real wording, matched only on its own error line
/** FC-AGENT-TEXT-FORGES-ENGINE-MARKER: the marker readers (SDK_ERR, sdkAuthCause, session.ts) trust `[sdk-loop error: ...` as engine-written. Every piece of agent-controlled text (assistant blocks, result text, a provider CLI's stdout) passes through here before it reaches the iteration log, so only the parser and the SDK catch path can write that marker. */
export function neutralizeEngineMarkers(text: string): string {
  return text.replaceAll("[sdk-loop error:", "[agent-text sdk-loop error:");
}
/** The provider's own text from a `Failed to authenticate (...)` sdk-loop line, or null; the one reader of the line the stream parser writes. */
export function sdkAuthCause(text: string): string | null {
  const m = /^\[sdk-loop error: Failed to authenticate(?: \([a-z_]+\))?(?:: ([^\n]*))?\]$/m.exec(text);
  return m ? redactSecrets((m[1] ?? "").trim()) : null; // provider_error lands in events.jsonl unredacted, so redact here
}
/** Loki's own loop ended the turn itself (agent_loop.ts): the session was resumed and ran, so it is not a failed resume to pay for again from the start. */
export const loopEnded = (r: { stderrTail?: string }): boolean => /^(?:stuck: |the model server returns the call of )/m.test(r.stderrTail ?? "");

export const QUOTA_WAIT_BASE_MS = 30_000;
export const QUOTA_WAIT_MAX_MS = 300_000;

// USAGE-LIMIT: a plan or account usage limit (the weekly, daily or 5-hour window) ends a session with no work done and clears only at the reset
// the provider names. Read from provider-written text only: the stream parser's own `[sdk-loop error: usage limit...]` line (written from the
// structural rate_limit frame), or a provider CLI's stderr line in the provider's own wording. rerunOnQuota waits it out only when its caller passes a UsageWait (an uncapped run).
const USAGE_MARK = /^\[sdk-loop error: usage limit(?: \([a-z_ ]+\))?(?:: ([^\n]*))?\]$/gm;
const USAGE_TEXT = /\b(?:you(?:'|’)ve hit your (?:[a-z0-9-]+ )?limit|(?:claude )?(?:ai )?usage limit reached)\b/i;
const RESETS = /\bresets?\s+(?:at\s+)?(.{1,80}?)\s*$/i;
const ERR_LINE = /^\[sdk-loop error: /, SDK_USAGE_LINE = /^\[sdk-loop error: usage limit(?: \([a-z_ ]+\))?(?:: [^\n]*)?\]$/;
/** RETRY-WATCHDOG: true when an engine error marker that is not a usage-limit marker follows the last usage-limit marker in `t`. */
function laterErrorMarker(t: string): boolean {
  const lines = t.split("\n"), last = lines.findLastIndex((l) => SDK_USAGE_LINE.test(l.trim()));
  return last >= 0 && lines.slice(last + 1).some((l) => ERR_LINE.test(l.trim()) && !SDK_USAGE_LINE.test(l.trim()));
}
export const CONTINUED_AFTER_LIMIT_MARKER = "[sdk-loop error: continued after usage limit]";
/** RETRY-WATCHDOG: the tail a session hands the classifier: its engine error markers. CONTINUED_AFTER_LIMIT_MARKER is among them when the stream parser saw the session go on after a limit
 *  (a normal assistant turn after the limit frame: it waited the limit out). The parser writes it from the frames, never from the limit's wording, and agent text cannot forge `[sdk-loop error:`,
 *  so usageLimitOf then reads the session as the failure it ended in, not a limit; a session that ends at the limit is a usage limit whatever the provider's words are. */
export function limitMarkerTail(logText: string): string {
  return (logText.match(/^\[sdk-loop error: .*\]$/gm) ?? []).join("\n");
}
const cleanLine = (s: string): string => redactSecrets(s.replace(/\s+/g, " ").trim()).slice(0, 200);
const AWAY = new RegExp(String.raw`\b(?:${LOST_CONNECTION.codes})\b`, "i");
/** NET-WAIT: the engine-written line that says a failed session lost its model provider (redacted, at most 200 characters), else null. Read from limitMarkerTail only, so agent text and tool output never count. */
export function awayOf(r: { exit: number | null; killed?: boolean; stderrTail?: string }): string | null {
  if (r.exit === 0 || r.exit === null || r.killed) return null;
  const line = limitMarkerTail(r.stderrTail ?? "").split("\n").find((l) => AWAY.test(l) || LOST_CONNECTION.words.test(l));
  return line === undefined ? null : cleanLine(line.replace(/^\[sdk-loop error: |\]$/g, ""));
}
/** USAGE-LIMIT: the provider's limit line (redacted, at most 200 characters) and the reset it names ("Nov 18 at 12pm (America/New_York)", or null), for a failed session that hit a usage limit; null otherwise.
 *  The marker carrying the provider's own wording wins over the rate_limit_event marker, which only carries the reset time. */
export function usageLimitOf(r: { exit: number | null; killed?: boolean; stderrTail?: string }): { line: string; resets: string | null } | null {
  if (r.exit === 0 || r.exit === null || r.killed) return null;
  const t = r.stderrTail ?? "", marks = [...t.matchAll(USAGE_MARK)].map((m) => (m[1] ?? "").trim());
  if (marks.length && laterErrorMarker(t)) return null; // RETRY-WATCHDOG: a session that waited at a limit, went on and failed another way is that other failure, never a usage limit
  const raw = marks.length ? (marks.find((x) => USAGE_TEXT.test(x)) ?? marks.find((x) => x !== "") ?? "usage limit reached") : t.split("\n").find((l) => USAGE_TEXT.test(l));
  if (raw === undefined) return null;
  const line = cleanLine(/^resets?\b/i.test(raw) ? `usage limit reached, ${raw}` : raw);
  const reset = RESETS.exec(line) ?? marks.map((x) => RESETS.exec(cleanLine(x))).find((x) => x !== null) ?? null;
  return { line, resets: reset ? reset[1]! : null };
}
/** USAGE-WAIT: the earliest reset any usage-limit line of this session names that parses to a time after `nowMs` (epoch ms), else null. Every marker is read, not
 *  only the one usageLimitOf quotes: the wording marker's reset ("Nov 18 at 12pm (America/New_York)": no year) does not parse, the rate_limit_event marker's ISO one does. */
export function usageResetAtMs(r: { exit: number | null; killed?: boolean; stderrTail?: string }, nowMs: number): number | null {
  if (!usageLimitOf(r)) return null;
  const t = r.stderrTail ?? "", texts = [...[...t.matchAll(USAGE_MARK)].map((m) => m[1] ?? ""), ...t.split("\n").filter((l) => USAGE_TEXT.test(l))];
  const at = texts.map((x) => RESETS.exec(x.replace(/\s+/g, " ").trim())).map((m) => (m ? Date.parse(m[1]!) : NaN)).filter((ms) => Number.isFinite(ms) && ms > nowMs);
  return at.length ? Math.min(...at) : null;
}
/** "auth" | "quota_exhausted" | "usage_limit" | other classifyFailure reason for a failed session; null on success. */
export function sessionKind(r: { exit: number | null; stderrTail?: string }): string | null {
  if (r.exit === 0) return null;
  if (usageLimitOf(r)) return "usage_limit"; // before SDK_ERR: a limit line quoting "credit balance" is still a limit, never a quota wait
  const t = r.stderrTail ?? "", sdk = SDK_ERR.exec(t);
  return sdk ? (sdk[1] ? "auth" : "quota_exhausted") : classifyFailure(t).reason;
}

// The one place a failed session's tail becomes a user-facing cause. Uses sessionKind (never a second regex set),
// so the terminal Reason names the same class the fatal stop keys on. Null when no auth or credit class matches.
const CAUSE_FIX: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  claude: { auth: "run `claude auth login`, or unset ANTHROPIC_API_KEY", quota_exhausted: "add credit at console.anthropic.com or wait for the plan reset" },
  opencode: { auth: "run `opencode auth login`, or export OPENROUTER_API_KEY for openrouter/<vendor>/<model> ids", quota_exhausted: "add credit to the model provider account (OpenRouter: openrouter.ai/settings/credits) or wait for the plan reset" },
  codex: { auth: "check OPENAI_API_KEY (its own login is not used)", quota_exhausted: "add credit at platform.openai.com" },
  gemini: { auth: "check GEMINI_API_KEY (its own login is not used)", quota_exhausted: "check the billing of the key's project in Google AI Studio" },
};
const CAUSE_FIX_DEFAULT: Readonly<Record<string, string>> = { auth: "re-authenticate the provider CLI (see `loki doctor`)", quota_exhausted: "add credit to the provider account or wait for the plan reset" };
export function providerCause(tail: string | undefined, provider = "claude"): string | null {
  const t = tail ?? "";
  if (t.trim() === "") return null;
  const klass = sessionKind({ exit: 1, stderrTail: t });
  if (klass !== "auth" && klass !== "quota_exhausted") return null;
  const line = t.split("\n").find((l) => sessionKind({ exit: 1, stderrTail: l }) === klass) ?? t.split("\n")[0]!;
  const clean = redactSecrets(line.replace(/\[sdk-loop error: ?|\]\s*$/g, "").replace(/\s+/g, " ").trim()).slice(0, 200);
  const fix = (CAUSE_FIX[provider] ?? CAUSE_FIX_DEFAULT)[klass] ?? CAUSE_FIX_DEFAULT[klass]!;
  return `${klass}: ${clean} (fix: ${fix})`;
}

// The fatal stop keeps its fixed prefix (nextOf keys on it) and appends the provider's own line + fix when the failed stage recorded one (classifyExitCause, providerCause below).
export function fatalReason(ev: EventEnvelope[], stop: string, authCause: string): string {
  const base = ({ "fatal:quota_exhausted": "provider credit exhausted", "fatal:auth": "provider authentication failed" } as Record<string, string>)[stop] ?? stop;
  const klass = stop.slice("fatal:".length), r = [...ev].reverse().find((e) => e.type === "stage.failed" && typeof e.data.reason === "string" && (e.data.reason as string).startsWith(`${klass}: `))?.data.reason as string | undefined;
  return r ? `${base}: ${r.slice(klass.length + 2)}` : authCause ? `${base}: ${authCause}` : base;
}
export type WaitClock = { now(): number; sleep?(ms: number, signal?: AbortSignal): Promise<void> };
const realSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((res) => {
  const t = setTimeout(res, Math.max(0, ms));
  signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
});

/** USAGE-WAIT: how an uncapped run waits out a plan usage limit (machine.ts passes one only when no user time or dollar cap is set). */
export interface UsageWait<R> {
  /** The provider's limit line and reset for a usage-limited result (usageLimitOf), null when the result is not one. */
  limitOf(r: R): { line: string; resets: string | null } | null;
  /** The reset as epoch ms when it parses to a time after nowMs (usageResetAtMs); null means poll with the 30 s to 300 s backoff. */
  resetAtMs(r: R, nowMs: number): number | null;
  /** Called when a wait starts (beat false) and then at most every beatMs while it lasts (beat true), so the supervisor's hang rule and a person see a wait, not silence. */
  onWait(w: { reason: "usage_limit" | "provider_away"; line: string; resets: string | null; resetAtMs: number | null; leftMs: number; beat: boolean }): void;
  /** NET-WAIT: asked after a rerun that ends provider_away again; true when that try reached the provider and changed nothing, so the result is returned. */
  sameAsBefore?(r: R): boolean;
  /** The call after a wait (machine.ts: continue the session when the provider recorded its id, else start fresh). */
  rerun(r: R): Promise<R>;
  beatMs: number;
  /** Reruns after a PARSED reset that still return usage_limit before the wait gives up and returns the limit (noProgressRounds()). */
  pastResetLimit: number;
  /** True when a person asked to cancel; checked every USAGE_POLL_MS. */
  cancelled?(): boolean;
}
export const USAGE_RESET_SLACK_MS = 60_000, USAGE_POLL_MS = 5_000;

/**
 * Runs `run`; while it reports quota_exhausted, waits (exponential, via clock.sleep) and runs it again.
 * Bounded by `untilMs` (the run cap) and `signal`: when the next wait would pass the deadline it sleeps
 * to the deadline and returns the quota result, so the caller ends budget_stopped, never waits forever.
 * With `usage` (an uncapped run), a usage_limit result is waited out with no deadline: to the provider's reset plus 60 s when it parses to a time
 * in the future, else the same 30 s to 300 s backoff, then `usage.rerun`. It returns the limit result (the caller's resumable pause) on a cancel,
 * on `signal` or `stop`, and when usage.pastResetLimit reruns after a parsed reset in a row still hit the limit.
 * With `usage`, a "provider_away" result (a lost connection) is waited out with the same backoff and no deadline, unless usage.sameAsBefore says the last try went in a circle.
 * Every wait, the quota wait included, ends on a cancel, `signal` or `stop`.
 */
export async function rerunOnQuota<R>(run: () => Promise<R>, kindOf: (r: R) => string | null, clock: WaitClock, signal: AbortSignal | undefined, untilMs: number, stop?: () => boolean, usage?: UsageWait<R>): Promise<R> {
  const sleep = clock.sleep ?? realSleep;
  let r = await run();
  const start = clock.now(); let slept = 0; // a clock that never advances still spends the requested waits, so the loop is bounded by untilMs
  const nowMs = (): number => Math.max(clock.now(), start + slept);
  const ended = (): boolean => signal?.aborted === true || stop?.() === true || usage?.cancelled?.() === true;
  let qi = 0, ui = 0, ai = 0, pastReset = 0;
  /** One wait of an uncapped run, with its beats; false when a cancel, `signal` or `stop` ended it. */
  const waitOut = async (u: UsageWait<R>, w: { reason: "usage_limit" | "provider_away"; line: string; resets: string | null; resetAtMs: number | null }, until: number): Promise<boolean> => {
    u.onWait({ ...w, leftMs: until - nowMs(), beat: false });
    let beatAt = nowMs();
    while (!ended() && nowMs() < until) { // the clock is read every step, so a machine that slept past the reset goes on at once
      const step = Math.min(USAGE_POLL_MS, until - nowMs());
      await sleep(step, signal); slept += step;
      if (ended()) return false;
      if (nowMs() - beatAt >= u.beatMs && nowMs() < until) { beatAt = nowMs(); u.onWait({ ...w, leftMs: until - nowMs(), beat: true }); }
    }
    return !ended();
  };
  for (;;) {
    if (ended()) return r;
    const k = kindOf(r);
    if (k === "quota_exhausted") {
      const left = untilMs - nowMs(), wait = Math.min(QUOTA_WAIT_BASE_MS * 2 ** qi++, QUOTA_WAIT_MAX_MS);
      if (wait >= left) { for (let n = 0; n < 5 && clock.now() < untilMs && !ended(); n++) await sleep(Math.max(0, untilMs - clock.now()), signal); return r; } // a timer that fires early is re-armed, so the caller sees the deadline as reached
      await sleep(wait, signal); slept += wait;
      if (ended()) return r; // a cancel, or stop (the dollar cap), checked between waits
      r = await run();
      continue;
    }
    if (k === "provider_away" && usage) {
      const line = awayOf(r as { exit: number | null; killed?: boolean; stderrTail?: string }) ?? "connection lost";
      if (!(await waitOut(usage, { reason: "provider_away", line, resets: null, resetAtMs: null }, nowMs() + Math.min(QUOTA_WAIT_BASE_MS * 2 ** ai++, QUOTA_WAIT_MAX_MS)))) return r;
      r = await usage.rerun(r);
      if (kindOf(r) === "provider_away" && usage.sameAsBefore?.(r)) return r;
      continue;
    }
    const lim = k === "usage_limit" && usage ? usage.limitOf(r) : null;
    if (!usage || !lim) return r;
    const at = usage.resetAtMs(r, nowMs()), until = at !== null ? at + USAGE_RESET_SLACK_MS : nowMs() + Math.min(QUOTA_WAIT_BASE_MS * 2 ** ui++, QUOTA_WAIT_MAX_MS);
    if (!(await waitOut(usage, { reason: "usage_limit", line: lim.line, resets: lim.resets, resetAtMs: at }, until))) return r;
    r = await usage.rerun(r);
    // A parsed reset has passed and the limit holds (this wait ran to a parsed reset, or the rerun names a reset already past): after pastResetLimit such
    // reruns in a row the caller pauses, resumable. Waits to an unparsed reset (the backoff) never count: with no reset to measure, polling goes on.
    const named = kindOf(r) === "usage_limit" ? usage.resetAtMs(r, -Infinity) : null;
    if (kindOf(r) === "usage_limit" && (at !== null || (named !== null && named <= nowMs())) && ++pastReset >= usage.pastResetLimit) return r;
  }
}
