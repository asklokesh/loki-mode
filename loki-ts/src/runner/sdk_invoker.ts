// v8 Phase 1: the raw-SDK "judge" path.
//
// The bridge that replaces a `claude -p --json-schema` one-shot judge call with a
// pure-HTTPS `@anthropic-ai/sdk` call (zero binary). One prompt in, one
// schema-constrained JSON object out. No tool loop, no filesystem, no subprocess.
//
// This is the deploy-at-scale layer: enterprise containers / Autonomi SaaS run
// this with just ANTHROPIC_API_KEY (or a gateway/Bedrock/Vertex base URL) and no
// `claude` binary. The agentic RARV dev loop is a SEPARATE, later phase on the
// Agent SDK; do NOT route agentic work through here.
//
// Contract: judgeJson() returns the parsed object matching `schema`, or null on
// ANY failure (missing key, refusal, truncation, transport error, no API key).
// Callers MUST fail closed on null (the bash sites already do: inconclusive /
// REJECT / block). It NEVER throws for a normal failure. judgeJsonOutcome()
// returns the same call as a typed JudgeOutcome naming the cause.

import { claudeThinkingAccepted, isClaudeModel, noteRoleSkip, providerOf, roleNamesModel } from "../util/claude_model.ts"; import { maskForModel, redactSecrets } from "../util/redact.ts";
import { inferenceGeoParam } from "../providers/model_routes.ts";
import { agentModelVar } from "./types.ts";
import { claudeCallEnv, claudeCallOverlay } from "../util/credential_env.ts";
import { assertStaticSchema, normalizeEnumValue } from "../council/finding_schema.ts";
import { spawn } from "node:child_process";
import { constants, tmpdir } from "node:os";
import { basename } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
// The SDK is loaded lazily inside try/catch: a bundle that reaches this module but never calls a model (the control
// plane's server, built without loki-ts's node_modules) must still build, and bun leaves a try-wrapped dynamic import of
// a package it cannot resolve as a runtime import. A missing SDK means no client, which every caller already handles.
let _sdk: typeof Anthropic | null = null;
type SchemaTransform = (schema: Record<string, unknown>) => Record<string, unknown>;
let _toApiSchema: SchemaTransform | null = null; // #250: the SDK's own transformJSONSchema (the one its zod/json-schema helpers use)
async function loadSdk(): Promise<typeof Anthropic | null> {
  if (_sdk) return _sdk;
  try { _sdk = (await import("@anthropic-ai/sdk")).default; } catch { _sdk = null; }
  return _sdk;
}
async function loadSchemaTransform(): Promise<SchemaTransform | null> {
  if (_toApiSchema) return _toApiSchema;
  try { _toApiSchema = (await import("@anthropic-ai/sdk/lib/transform-json-schema")).transformJSONSchema; } catch { _toApiSchema = null; }
  return _toApiSchema;
}
void loadSdk(); // eager, as the static import was: sync callers (sdkJudgeAvailable) see a client once the module settles
import { estimateTokens } from "../providers/price_table.ts";
import { appendChildLedger, budgetedChild, childRemaining, ChildBudgetStop, callTimes, type LedgerRecord, recordFromClaudeResult, recordFromUsage, runChildCli, sumChildLedger, unmeasuredRecord, withCharsSent, withChildLedger } from "../util/child_ledger.ts";
import { parseCapUsd } from "../e10ext/budget_cap.ts";
import { clampThinkingForEffort } from "../providers/claude_flags.ts";
import { oauthDevEnabled, readFreshOauthToken, OAUTH_BETA_HEADER } from "./oauth_dev.js";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface JudgeParams {
  prompt: string;
  shared?: string; // a part that is the same for several calls: sent before the prompt as its own block, marked for the prompt cache
  schema: Record<string, unknown>; // JSON Schema (draft-07); Loki's loki-ts/data/*.json
  model: string; // full model id, resolved from the catalog
  effort?: Effort;
  maxTokens?: number; // default sized by effort (EFFORT_MAX_TOKENS), 4096 without one
  thinking?: Anthropic.ThinkingConfigParam; // forwarded to the request unchanged; unset sends nothing
  timeoutMs?: number;
  system?: string;
  ledger?: { lokiDir: string; phase: string; stage?: string; thinkingClamp?: string }; // COST-WALL: append this call's usage to .loki/metrics/child-sessions.jsonl
}

// Thinking tokens count against max_tokens, so a 4096 cap shared by adaptive thinking and the answer starves an xhigh/max judge.
export const EFFORT_MAX_TOKENS: Record<Effort, number> = { low: 4096, medium: 8192, high: 16384, xhigh: 64000, max: 64000 };
// The SDK refuses a non-streaming request above this cap; the catch below would turn that throw into a silent null.
export const STREAM_ABOVE_TOKENS = 21_333;
export const judgeMaxTokens = (effort?: Effort, maxTokens?: number): number => maxTokens ?? (effort ? EFFORT_MAX_TOKENS[effort] : 4096);

/** One judge request: streamed (finalMessage) above STREAM_ABOVE_TOKENS, else messages.create. */
async function sendJudge(c: Anthropic, body: Anthropic.MessageCreateParamsNonStreaming, timeoutMs: number, headers?: Record<string, string>): Promise<Anthropic.Message> {
  // A hidden SDK retry would skip the live preflight and may follow an unpriced attempt.
  const opts = { timeout: timeoutMs, ...(headers ? { headers } : {}), ...(childRemaining() !== null ? { maxRetries: 0 } : {}) };
  // A stream's timeout covers only the connection; the signal bounds the whole turn.
  return body.max_tokens > STREAM_ABOVE_TOKENS ? c.messages.stream(body, { ...opts, signal: AbortSignal.timeout(timeoutMs) }).finalMessage() : c.messages.create(body, opts);
}

export interface PromptTokens { tokens: number; source: "measured" | "estimated"; ratio?: number }
type TokenCounter = (req: { model: string; system?: string; prompt: string }) => Promise<number>;

// Running measured/estimated ratio for this process: calibrates the chars/4 estimator for later calls.
let calib = { sum: 0, n: 0 };
let counterOverride: TokenCounter | null = null;
// The count runs before the judge call, so it must never add more than this: one attempt, hard-bounded.
const COUNT_TIMEOUT_MS = 3_000;
let countTimeoutMs = COUNT_TIMEOUT_MS;

/** TEST SEAM: inject a fake count_tokens counter (null restores the real one) and reset calibration. Production code must never call this. */
export function __setTokenCounterForTests(fn: TokenCounter | null, timeoutMs = COUNT_TIMEOUT_MS): void { counterOverride = fn; countTimeoutMs = timeoutMs; calib = { sum: 0, n: 0 }; }

/** chars/4 scaled by the mean measured ratio so far (1 before any measurement). */
export function estimatePromptTokens(text: string): number {
  return Math.ceil(estimateTokens(text) * (calib.n ? calib.sum / calib.n : 1));
}

/** Measure judge prompt tokens with messages.countTokens (API key present); on absence or error fall back to the calibrated estimate, labelled "estimated". Never throws. */
export async function measurePromptTokens(c: Anthropic, model: string, prompt: string, system?: string): Promise<PromptTokens> {
  const text = `${system ?? ""}${prompt}`;
  const est = estimateTokens(text);
  try {
    let n: number | null = null;
    // Only the first-party endpoint serves count_tokens: a gateway/proxy base URL never receives it.
    if (process.env["ANTHROPIC_API_KEY"] && onDefaultEndpoint(c)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("count_tokens timeout")), countTimeoutMs); });
      try {
        const count = counterOverride
          ? counterOverride({ model, prompt, ...(system ? { system } : {}) })
          : c.messages.countTokens({ model, ...(system ? { system } : {}), messages: [{ role: "user", content: prompt }] }, { timeout: countTimeoutMs, maxRetries: 0 }).then((r) => r.input_tokens);
        n = await Promise.race([count, bound]);
      } finally { clearTimeout(timer); }
    }
    if (typeof n === "number" && Number.isFinite(n) && n > 0 && est > 0) {
      const ratio = n / est;
      calib.sum += ratio; calib.n++;
      return { tokens: n, source: "measured", ratio };
    }
  } catch { /* unavailable or errored: fall through to the estimate */ }
  return { tokens: estimatePromptTokens(text), source: "estimated" };
}

function withPromptTokens<T extends LedgerRecord>(rec: T, pt?: PromptTokens): T {
  if (!pt) return rec;
  rec.prompt_tokens = pt.tokens;
  rec.prompt_tokens_source = pt.source;
  if (pt.ratio !== undefined) rec.token_ratio = pt.ratio;
  return rec;
}

/** COST-WALL: a judge call that threw may still have spent (timeout after the request was accepted): record an unmeasured line, a lower bound never a zero. No-op without params.ledger. */
export function noteJudgeFailure(ledger: JudgeParams["ledger"], model: string, outcome = "transport", maxTokens?: number, pt?: PromptTokens, chars?: number, started?: number): void {
  if (!ledger) return;
  appendChildLedger(ledger.lokiDir, { ...withCharsSent(withPromptTokens(unmeasuredRecord(ledger.phase, model, "sdk-judge"), pt), chars), outcome, ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }), ...(ledger.thinkingClamp ? { thinking_clamp: ledger.thinkingClamp } : {}), ...callTimes(started, ledger.stage) });
}

/** COST-WALL: one ledger line per SDK judge call, priced from the response usage (the API returns tokens, not dollars). No-op without params.ledger. */
export function noteJudgeUsage(ledger: JudgeParams["ledger"], model: string, msg: { usage?: unknown } | null | undefined, outcome?: string, maxTokens?: number, pt?: PromptTokens, chars?: number, started?: number): number | undefined {
  if (!ledger) return;
  const rec = withCharsSent(withPromptTokens(recordFromUsage(ledger.phase, model, (msg?.usage ?? null) as Record<string, unknown> | null), pt), chars);
  if (outcome) rec.outcome = outcome;
  if (ledger.thinkingClamp) rec.thinking_clamp = ledger.thinkingClamp;
  if (maxTokens !== undefined) rec.max_tokens = maxTokens; // output_tokens against max_tokens shows a cap that truncated the answer
  appendChildLedger(ledger.lokiDir, { ...rec, ...callTimes(started, ledger.stage) });
  return rec.usd;
}

// Same shape as JudgeParams but with no schema: a free-form text turn (grill
// questions, prd enrichment). The output is prose, not a schema-constrained
// object, so there is nothing to parse.
export type TextParams = Omit<JudgeParams, "schema">;

// Lazy singleton: constructing the client reads ANTHROPIC_API_KEY. Absent key ->
// we return null from judgeJson rather than throwing, so a missing key degrades
// to the bash/deterministic fallback exactly like an unsupported CLI flag does.
// Cache ONLY a successfully-constructed client. We deliberately do NOT cache the
// no-key/failure state: the key may be injected LATE (enterprise container /
// SaaS that sets ANTHROPIC_API_KEY after this module loads), and a permanently
// cached null would keep the SDK route disabled for the whole process. Reading
// the env and constructing the client are both cheap, so re-probing when we do
// not yet hold a client costs nothing and is correct under late injection.
let _client: Anthropic | null = null;
function client(): Anthropic | null {
  if (_client !== null) return _client;
  const key = process.env["ANTHROPIC_API_KEY"];
  if (key) {
    try {
      // Bound retries (default is 2): a slow judge site must not stack
      // timeout-retries under the OS-level ceiling the bash caller wraps us in.
      // One retry tolerates a transient blip without letting worst-case latency
      // balloon (council review, security-arch lens).
      _client = _sdk ? new _sdk({ apiKey: key, maxRetries: 1 }) : null;
    } catch {
      _client = null;
    }
    return _client;
  }
  // DEV-ONLY OAuth fallback (LOKI_SDK_OAUTH_DEV=1, no API key): use the developer's
  // existing `claude` login (a claude.ai OAuth token) so the SDK route can be
  // exercised in development without a standalone API key. The token expires
  // ~hourly and is not refreshed here, so we build a FRESH client each call
  // (never cache it -- a cached client would keep a token that expires mid-run)
  // and fail closed to null when no fresh token is available. Inert in production
  // (flag unset) and whenever an API key is present (handled above).
  if (oauthDevEnabled()) {
    const token = readFreshOauthToken();
    if (!token) return null;
    try {
      if (!_sdk) return null;
      return new _sdk({
        authToken: token,
        maxRetries: 1,
        // The Messages API requires this beta header to accept a claude.ai OAuth
        // bearer token (verified live 2026-07-15).
        defaultHeaders: { "anthropic-beta": OAUTH_BETA_HEADER },
      });
    } catch {
      return null;
    }
  }
  return null;
}

// Return whether an SDK judge client can be CONSTRUCTED (an API key is present,
// or a fresh dev-OAuth token under LOKI_SDK_OAUTH_DEV). This does NOT probe the
// network -- a true result means "we can attempt a call", not "the endpoint is
// reachable"; judgeJson/judgeText still fail closed to null on any transport
// error. Callers use this to decide the SDK-vs-bash branch before spending.
export function sdkJudgeAvailable(): boolean {
  return client() !== null;
}

/**
 * Drop the cached client so the next call re-reads ANTHROPIC_API_KEY.
 *
 * TEST SEAM. The singleton is deliberately process-lifetime (see the comment on
 * `_client`: a key can be injected late, so we must not cache the no-key state).
 * That is correct in production and wrong under a test runner, where every file
 * shares one process: a sibling test that sets ANTHROPIC_API_KEY populates the
 * singleton, and a later test that DELETES the env var still sees a live client.
 * The failure is order-dependent, so it reproduces in CI and not locally --
 * exactly the kind of flake that reads as a real regression and costs a release
 * cycle to chase.
 *
 * Production code must never call this; it only exists so a test can restore the
 * clean-process assumption it is entitled to.
 */
export function __resetSdkClientForTests(): void {
  _client = null;
}

/** TEST SEAM: inject a stub client. Production code must never call this. */
export function __setSdkClientForTests(stub: unknown): void {
  _client = stub as Anthropic;
}

// Stop reasons are HTTP 200, not errors (handling-stop-reasons). Every judge
// call resolves to ONE typed outcome so a truncated or refused vote is named,
// never a bare null.
export type JudgeOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "truncated" }
  | { kind: "refused"; category: string | null }
  | { kind: "context_exceeded" }
  | { kind: "malformed" }
  | { kind: "schema_violation"; path: string } // #250: valid JSON that breaks a bound of the ORIGINAL schema the API does not enforce
  | { kind: "budget" } // toolLessCall only: the run dollar cap was already reached, no request was sent
  | { kind: "transport" }
  | { kind: "unsupported"; reason: string }; // toolLessCall only: ROLE-MODELS, an opencode role names a non-Claude model and this call runs on the Anthropic API only; no request was sent

/** Compact name for a non-ok outcome (stderr line, ledger field): "refused:cyber", "truncated". */
export function describeJudgeOutcome(o: JudgeOutcome<unknown>): string {
  return o.kind === "refused" && o.category ? `refused:${o.category}` : o.kind === "unsupported" ? `unsupported: ${o.reason}` : o.kind === "schema_violation" ? `schema_violation: ${o.path}` : o.kind;
}

// Server-side fallback (refusals-and-fallback): the API re-runs a refused turn
// on a fallback model. Beta header plus "fallbacks": "default". Not available
// on Batches (retries here are always synchronous). An allowlist: only the
// Claude 5 Fable, Opus and Sonnet ids support it; Haiku 5.5, older models and
// unknown overrides (for example claude-opus-4-8) never send "fallbacks".
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const TRUNCATION_RETRY_CAP = Math.max(...Object.values(EFFORT_MAX_TOKENS)); // the effort table's ceiling, so an xhigh/max default is never capped below its own size

function fallbackEligible(model: string): boolean {
  return /^claude-(opus|sonnet)-5(-\d+)?$/i.test(model); // FABLE-RAW-API: a Fable call is never re-run on another model; a refusal is reported (fableFailure)
}
/** FABLE-RAW-API: a Fable tool-less call that fails or is refused on /v1/messages says so on stderr with the API's own text (redacted), so a refusal is
 *  visible and never mistaken for a swap; other models keep their quiet outcome records. */
function fableFailure(model: string, what: string): void {
  if (/fable/i.test(model)) process.stderr.write(`loki: ${model} on the raw API: ${redactSecrets(what).replace(/\s+/g, " ").slice(0, 400)} (not retried on another model)\n`);
}

// Refusal categories the default fallback does NOT retry (claude-api model
// migration guide): Sonnet 5.x retries only cyber and frontier_llm; Opus 5.x
// never retries reasoning_extraction. Fable per-category routing is unpublished
// server-side, so retry-all is assumed and fail-safe (a wasted retry, never a
// lost one). A null category is tried: unknown.
function fallbackCovers(model: string, category: string | null): boolean {
  if (category === null) return true;
  if (/^claude-sonnet-/i.test(model)) return category === "cyber" || category === "frontier_llm";
  if (/^claude-opus-/i.test(model)) return category !== "reasoning_extraction";
  return true;
}

// Server-side fallback is an Anthropic API feature. A gateway or proxy base URL
// (ANTHROPIC_BASE_URL or the client's own) may reject the beta field, so only
// the default endpoint gets it.
const DEFAULT_BASE_URL = "https://api.anthropic.com";
function onDefaultEndpoint(c: Anthropic): boolean {
  const raw = (c as { baseURL?: unknown }).baseURL;
  const url = (typeof raw === "string" && raw ? raw : process.env["ANTHROPIC_BASE_URL"] || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return url.toLowerCase() === DEFAULT_BASE_URL;
}

// A 400/413 "prompt is too long" is a context overflow, not a transport fault.
function isContextOverflow(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown; error?: unknown } | null;
  if (!e || (e.status !== 400 && e.status !== 413)) return false;
  let detail = String(e.message ?? "");
  try { detail += " " + JSON.stringify(e.error ?? ""); } catch { /* unserializable body */ }
  return /prompt is too long|too long|context (window|length)|exceed(s|ed)? .*(context|token|limit)/i.test(detail);
}

function createWithFallback(
  c: Anthropic,
  body: Anthropic.MessageCreateParamsNonStreaming,
  timeoutMs: number,
): Promise<Anthropic.Message> {
  // The dev-OAuth client carries its own default anthropic-beta header; a
  // per-request header replaces it, so re-send it alongside the fallback beta.
  const beta = process.env["ANTHROPIC_API_KEY"] ? FALLBACK_BETA : `${OAUTH_BETA_HEADER},${FALLBACK_BETA}`;
  return sendJudge(c, { ...body, fallbacks: "default" } as Anthropic.MessageCreateParamsNonStreaming, timeoutMs, { "anthropic-beta": beta });
}

function classifyStop(msg: Anthropic.Message): JudgeOutcome<string> {
  const text = (msg.content ?? [])
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  switch (msg.stop_reason) {
    case "max_tokens":
      return { kind: "truncated" };
    case "refusal":
      return { kind: "refused", category: (msg.stop_details as { category?: string } | null)?.category ?? null };
    case "model_context_window_exceeded":
      return { kind: "context_exceeded" };
    case "end_turn":
    case "stop_sequence":
      return text.trim() ? { kind: "ok", value: text } : { kind: "malformed" };
    default:
      // tool_use, pause_turn, null: text may exist but the turn is not a finished answer.
      return { kind: "malformed" };
  }
}

// Shared core for judgeJson/judgeText. Recovery, bounded to 3 calls:
//   truncated -> ONE retry with a larger max_tokens
//   refused   -> ONE retry with server-side fallback (eligible models only)
// Anything else is returned as its named outcome. Never throws.
/** #741: the one gate of the judges, the consults and every tool-less call: what is sent holds no token. */
const outbound = <P extends { prompt: string; system?: string; shared?: string }>(p: P): P => ({ ...p, prompt: maskForModel(p.prompt), ...(p.system ? { system: maskForModel(p.system) } : {}), ...(p.shared ? { shared: maskForModel(p.shared) } : {}) });
/** Why Loki's own Claude calls may not be made in this run (#997), or null. */
async function claudeRefusal(): Promise<string | null> {
  const { endpointRefusal } = await import("../util/company_endpoints.ts"), { modelEndpoint } = await import("./providers.ts");
  return endpointRefusal(modelEndpoint("claude", process.env));
}
async function runJudge(asked: JudgeParams | TextParams, schema: Record<string, unknown> | null, charged?: (usd: number | undefined) => void): Promise<JudgeOutcome<string>> {
  const notListed = await claudeRefusal();
  if (notListed !== null) return { kind: "unsupported", reason: notListed };
  const params = outbound(asked);
  return budgetedChild<JudgeOutcome<string>>(() => judgeCalls(params, schema, charged), () => ({ kind: "budget" }));
}
async function judgeCalls(params: JudgeParams | TextParams, schema: Record<string, unknown> | null, charged?: (usd: number | undefined) => void): Promise<JudgeOutcome<string>> {
  await loadSdk();
  const c = client();
  if (!c) return { kind: "transport" };
  const { prompt, shared, model, effort, timeoutMs = 120_000, system } = params;
  // The thinking type is effort-dependent per model: clamp it so the request is never a 400, and record the clamp on the ledger line.
  const { thinking, clamp } = clampThinkingForEffort(model, params.thinking, effort);
  const ledger = params.ledger && clamp ? { ...params.ledger, thinkingClamp: `${clamp.from}->${clamp.to}@${clamp.effort} (max ${clamp.max})` } : params.ledger;

  const pt = ledger ? await measurePromptTokens(c, model, shared ? `${shared}\n\n${prompt}` : prompt, system) : undefined;
  const sent = (system ?? "").length + (shared ?? "").length + prompt.length;
  const content: Anthropic.MessageParam["content"] = shared ? [{ type: "text", text: shared, cache_control: { type: "ephemeral" } }, { type: "text", text: prompt }] : prompt;
  let max = judgeMaxTokens(effort, params.maxTokens);
  let retriedTruncation = false;
  let usedFallback = false;
  let refused: Extract<JudgeOutcome<string>, { kind: "refused" }> | null = null;
  for (let call = 0; call < 3; call++) {
    if (childRemaining() === 0) return { kind: "budget" };
    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: max,
      ...(system ? { system } : {}),
      ...(thinking ? { thinking: thinking as Anthropic.ThinkingConfigParam } : {}),
      messages: [{ role: "user", content }],
      // LOKI_INFERENCE_GEO is billed at 1.1x (us) only if the request carries it.
      ...(inferenceGeoParam() ? { inference_geo: inferenceGeoParam() } : {}),
      // messages.create with output_config.format = { type: 'json_schema', schema }
      // constrains the model to emit JSON matching the schema. Verified against
      // @anthropic-ai/sdk@0.111.0 (JSONOutputFormat, OutputConfig). Free-form
      // text turns send effort only.
      ...(schema || effort
        ? { output_config: { ...(effort ? { effort } : {}), ...(schema ? { format: { type: "json_schema" as const, schema } } : {}) } }
        : {}),
    };
    let msg: Anthropic.Message;
    const started = Date.now();
    try {
      msg = usedFallback
        ? await createWithFallback(c, body, timeoutMs)
        : await sendJudge(c, body, timeoutMs);
    } catch (err) {
      // A throw, unlike a stop_reason. If the fallback retry threw after a
      // refusal, the refusal is the real answer; do not downgrade it to transport.
      if (usedFallback && refused) {
        noteJudgeFailure(ledger, model, describeJudgeOutcome(refused), max, pt, sent, started);
        return refused;
      }
      if (isContextOverflow(err)) {
        noteJudgeFailure(ledger, model, "context_exceeded", max, pt, sent, started);
        return { kind: "context_exceeded" };
      }
      noteJudgeFailure(ledger, model, "transport", max, pt, sent, started);
      fableFailure(model, err instanceof Error ? err.message : String(err));
      return { kind: "transport" };
    }
    const outcome = classifyStop(msg);
    if (outcome.kind === "refused") fableFailure(model, `refused${outcome.category ? ` (${outcome.category})` : ""}`);
    const billed = typeof msg.model === "string" && msg.model ? msg.model : model;
    const usd = noteJudgeUsage(ledger, billed, msg, describeJudgeOutcome(outcome), max, pt, sent, started);
    charged?.(usd);

    if (outcome.kind === "truncated" && !retriedTruncation && Math.min(max * 2, TRUNCATION_RETRY_CAP) > max) {
      retriedTruncation = true;
      max = Math.min(max * 2, TRUNCATION_RETRY_CAP);
      continue;
    }
    if (outcome.kind === "refused" && !usedFallback && fallbackEligible(model) && onDefaultEndpoint(c) && fallbackCovers(model, outcome.category)) {
      usedFallback = true;
      refused = outcome;
      continue;
    }
    return outcome;
  }
  return { kind: "transport" };
}

const isRec = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const jsonType = (x: unknown): string => x === null ? "null" : Array.isArray(x) ? "array" : typeof x === "number" && Number.isInteger(x) ? "integer" : typeof x;

/** #250: the path where `v` first breaks schema `s`, or null. The API enforces only what transformJSONSchema keeps (it moves bounds such as
 *  minLength, maximum and maxItems into the description), so the answer is re-checked here against the ORIGINAL schema. Covers type, enum
 *  (case-normalized, as every tally reads it), string length, number range, array size and items, required, properties, additionalProperties false and anyOf. */
export function schemaViolation(v: unknown, s: unknown, at = "$"): string | null {
  if (!isRec(s)) return null;
  const num = (k: string): number | null => typeof s[k] === "number" ? (s[k] as number) : null;
  const t = s["type"], types = t === undefined ? null : (Array.isArray(t) ? t : [t]), jt = jsonType(v);
  if (types && !types.some((x) => x === jt || (x === "number" && jt === "integer"))) return `${at} (type)`;
  if (Array.isArray(s["enum"]) && !s["enum"].some((e) => normalizeEnumValue(e) === normalizeEnumValue(v))) return `${at} (enum)`;
  if (Array.isArray(s["anyOf"]) && !s["anyOf"].some((b) => schemaViolation(v, b, at) === null)) return `${at} (anyOf)`;
  if (typeof v === "string") {
    const n = [...v].length, lo = num("minLength"), hi = num("maxLength");
    if ((lo !== null && n < lo) || (hi !== null && n > hi)) return `${at} (length)`;
  }
  if (typeof v === "number") {
    const lo = num("minimum"), hi = num("maximum");
    if ((lo !== null && v < lo) || (hi !== null && v > hi)) return `${at} (range)`;
  }
  if (Array.isArray(v)) {
    const lo = num("minItems"), hi = num("maxItems");
    if ((lo !== null && v.length < lo) || (hi !== null && v.length > hi)) return `${at} (items)`;
    for (let i = 0; i < v.length; i++) { const bad = schemaViolation(v[i], s["items"], `${at}[${i}]`); if (bad) return bad; }
  }
  if (isRec(v)) {
    const props = isRec(s["properties"]) ? s["properties"] : {};
    for (const k of Array.isArray(s["required"]) ? s["required"] : []) if (typeof k === "string" && !(k in v)) return `${at}.${k} (required)`;
    for (const [k, x] of Object.entries(v)) {
      if (k in props) { const bad = schemaViolation(x, props[k], `${at}.${k}`); if (bad) return bad; }
      else if (s["additionalProperties"] === false) return `${at}.${k} (additionalProperties)`;
    }
  }
  return null;
}

/** Run a one-shot schema-constrained judge call and return its typed outcome. */
export async function judgeJsonOutcome(params: JudgeParams): Promise<JudgeOutcome<Record<string, unknown>>> {
  // #295: a schema carrying a literal the static schema files do not (run data, a secret) is refused before it reaches the API's 24h schema cache.
  try { assertStaticSchema(params.schema); } catch (e) { process.stderr.write(`[judge] ${(e as Error).message}\n`); return { kind: "malformed" }; }
  // #250: the API rejects keywords such as minLength, maximum and maxItems, so the request carries the SDK's strict form of the schema.
  const toApiSchema = await loadSchemaTransform();
  if (!toApiSchema) return { kind: "transport" }; // no SDK: no client either, the same outcome runJudge would return
  let apiSchema: Record<string, unknown>;
  try { apiSchema = toApiSchema(params.schema); } catch (e) { process.stderr.write(`[judge] schema: ${(e as Error).message}\n`); return { kind: "malformed" }; }
  const o = await runJudge(params, apiSchema);
  if (o.kind !== "ok") return o;
  let obj: unknown;
  try {
    obj = JSON.parse(o.value);
  } catch {
    // The schema-constrained turn should always be valid JSON; if a provider/
    // gateway returned prose, fail closed rather than guess.
    return { kind: "malformed" };
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { kind: "malformed" };
  const bad = schemaViolation(obj, params.schema);
  if (bad) { process.stderr.write(`[judge] answer breaks the schema at ${bad}\n`); return { kind: "schema_violation", path: bad }; }
  return { kind: "ok", value: obj as Record<string, unknown> };
}

/**
 * Run a one-shot schema-constrained judge call via the raw Anthropic SDK.
 * Returns the parsed object (typed loosely as Record) or null on any non-ok
 * outcome. Callers that need the cause use judgeJsonOutcome.
 */
export async function judgeJson(params: JudgeParams): Promise<Record<string, unknown> | null> {
  const o = await judgeJsonOutcome(params);
  return o.kind === "ok" ? o.value : null;
}

/** Free-form sibling of judgeJsonOutcome. */
export async function judgeTextOutcome(params: TextParams): Promise<JudgeOutcome<string>> {
  return runJudge(params, null);
}

/**
 * Run a one-shot FREE-FORM text call via the raw Anthropic SDK (no schema).
 * The sibling of judgeJson for prose sites (grill, prd-enrich) whose callers
 * parse the text themselves. Returns the concatenated text, or null on any
 * non-ok outcome -- same single failure signal, so callers fail closed to their
 * existing claude/deterministic path.
 */
export async function judgeText(params: TextParams): Promise<string | null> {
  const o = await judgeTextOutcome(params);
  return o.kind === "ok" ? o.value : null;
}

// ---- toolLessCall: the one tool-less completion primitive (PR0) ----------------------------------------------------------
// A single completion with no tools and no agent loop, for the small deterministic-first calls (executable spec, token diet).
// Thinking is the lever: on Haiku it was about 55% of a small call's dollars. Two routes, one outcome type and one ledger:
//   api key (or the dev OAuth token): messages.create through runJudge, thinking "off" -> {type:"disabled"} (low effort on a model that cannot turn it off), "low" -> adaptive at effort low.
//   subscription: one Agent SDK query() with tools [], maxTurns 1, no setting sources, no session file, thinking and effort mirrored.
// Measured 2026-11-05 on claude-haiku-5-5 through the Agent SDK/CLI: thinking:{type:"disabled"} (--thinking=disabled),
// CLAUDE_CODE_DISABLE_THINKING=1 and MAX_THINKING_TOKENS=0 all left thinking on for a prompt that triggers it; the result's
// thinking_tokens is recorded on the ledger line so a run shows what thinking really cost on either route.
export interface ToolLessParams {
  model: string; // full model id
  system?: string;
  prompt: string;
  shared?: string; // a part that is the same for several calls: on the API route its own block before the prompt, marked for the prompt cache; on the Agent SDK route it stands before the prompt
  maxTokens: number;
  thinking: "off" | "low";
  timeoutMs?: number;
  cwd?: string; // Agent SDK route: a directory with no project settings to read; default os tmpdir
  ledger?: { lokiDir: string; phase: string; stage?: string }; // default: LOKI_DIR and phase "toolless"; no directory means no line
  noCache?: boolean; // Agent SDK route: a one-shot call whose prompt is never reused writes no prompt cache (DISABLE_PROMPT_CACHING=1); a 1h cache write costs 2x the input rate
}
export interface ToolLessResult { outcome: JudgeOutcome<string>; route: "api" | "agent-sdk"; usd: number | null; thinkingTokens: number | null }

type ToolLessQuery = (args: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<Record<string, unknown>>;
let queryOverride: ToolLessQuery | null = null;
/** TEST SEAM: replace the Agent SDK query(). Production code must never call this. */
export function __setToolLessQueryForTests(fn: ToolLessQuery | null): void { queryOverride = fn; }

/** Dollars still available under the run cap (LOKI_E10_MAX_COST_USD), or null with no cap. Counts the seeded prior spend and this run's child ledger lines; the live stage meter in the worker stays the authority for stage sessions. */
export function toolLessRemainingUsd(env: NodeJS.ProcessEnv, lokiDir: string | undefined): number | null {
  const cap = parseCapUsd(env["LOKI_E10_MAX_COST_USD"]);
  if (cap === null) return null;
  const runId = env["LOKI_E10_RUN_ID"];
  if (!lokiDir || !runId) return 0; // a cap that cannot be metered (no ledger dir or run id) refuses rather than never tripping
  const seed = Number(env["LOKI_E10_SPENT_USD"]);
  const spent = (Number.isFinite(seed) && seed > 0 ? seed : 0) + sumChildLedger(lokiDir, runId).partialUsd;
  return Math.max(cap - spent, 0);
}

/** What a tool-less call sends for its thinking. A model whose thinking cannot be turned off (the catalog lists no "disabled" type for it and nothing to send
 *  in its place: Opus 5.5, and every 5.6 model) answers 400 to "disabled", so "off" is low effort there, with room for the thinking the answer limit now also covers. */
export function toolLessThinking(mode: "off" | "low", model: string, maxTokens: number): { thinking: Anthropic.ThinkingConfigParam; effort?: Effort; maxTokens: number } {
  if (mode === "off" && claudeThinkingAccepted(model, "disabled")) return { thinking: { type: "disabled" }, maxTokens };
  return { thinking: { type: "adaptive" }, effort: "low", maxTokens: mode === "off" ? maxTokens + EFFORT_MAX_TOKENS.low : maxTokens };
}

/** T201: what a failed tool-less Agent SDK call left: the exception (class, message, HTTP status when it carries one), the CLI's stderr tail, the elapsed time and whether our own timeout fired. */
export interface ToolLessFailure { class: string; message: string; status?: number; stderr?: string; elapsed_ms: number; timed_out: boolean; attempt: number }
export function toolLessFailure(e: unknown, stderr: string, startedMs: number, timedOut: boolean, attempt: number): ToolLessFailure {
  const err = e as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; constructor?: { name?: string } } | null;
  const cls = err ? (typeof err.name === "string" && err.name !== "Error" ? err.name : err.constructor?.name ?? "Error") : "NoResult";
  const status = err ? (typeof err.status === "number" ? err.status : typeof err.statusCode === "number" ? err.statusCode : undefined) : undefined;
  const msg = err ? String(err.message ?? err).replace(/\s+/g, " ").slice(0, 500) : "the stream ended without a result message";
  const tail = stderr.trim().slice(-2000);
  return { class: cls, message: msg, ...(status !== undefined ? { status } : {}), ...(tail ? { stderr: tail } : {}), elapsed_ms: Date.now() - startedMs, timed_out: timedOut, attempt };
}
/** T201: how a failed tool-less call is treated. "output_cap": the CLI refused a reply longer than CLAUDE_CODE_MAX_OUTPUT_TOKENS ("response exceeded the N output token maximum");
 *  that is the cap, not the network, so it is reported as truncated and never retried. "transient": HTTP 408/409/429/5xx, overloaded, rate limited, a reset or refused connection,
 *  a socket hang-up or a DNS failure; retried with backoff. Anything else (auth, our own timeout, an unknown error) is "fatal": no retry, recorded. Measured (fix-t201, load average
 *  30 to 40): 9 of 12 concurrent remedy checks at a 50-token cap failed with the output-cap error, 0 of 12 at 256; none failed for a network or auth reason. */
export type ToolLessFailureKind = "output_cap" | "transient" | "fatal";
export function classifyToolLessFailure(f: Pick<ToolLessFailure, "message" | "status" | "stderr" | "timed_out">): ToolLessFailureKind {
  const t = `${f.message} ${f.stderr ?? ""}`;
  if (/exceeded the \d+ output token maximum|CLAUDE_CODE_MAX_OUTPUT_TOKENS/i.test(t)) return "output_cap";
  if (f.timed_out) return "fatal"; // our own deadline: the time is spent, a retry would double it
  if (f.status !== undefined && (f.status === 408 || f.status === 409 || f.status === 429 || f.status >= 500)) return "transient";
  if (/\b(?:429|500|502|503|504|529)\b|overloaded|rate.?limit|too many requests|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network error|fetch failed|connection (?:reset|closed|error)/i.test(t)) return "transient";
  return "fatal";
}
export const TOOLLESS_MAX_ATTEMPTS = 3;
let backoffOverride: ((attempt: number) => number) | null = null;
/** TEST SEAM: replace the retry backoff (ms per attempt). Production code must never call this. */
export function __setToolLessBackoffForTests(fn: ((attempt: number) => number) | null): void { backoffOverride = fn; }
const backoffMs = (attempt: number): number => backoffOverride ? backoffOverride(attempt) : Math.round(1000 * 3 ** (attempt - 1) * (0.75 + Math.random() * 0.5)); // about 1 s, then 3 s
/** The Agent SDK route with the T201 retry: a transient failure is retried up to TOOLLESS_MAX_ATTEMPTS calls in all with backoff; an output-cap failure is truncated; anything else stops. */
async function toolLessViaAgentSdkRetrying(p: ToolLessParams, ledger: ToolLessParams["ledger"], remaining: number | null): Promise<ToolLessResult & { failure?: ToolLessFailure }> {
  for (let attempt = 1; ; attempt++) {
    const r = await budgetedChild<ToolLessResult & { failure?: ToolLessFailure }>(
      (left) => toolLessViaAgentSdk(p, ledger, left === null || remaining === null ? left ?? remaining : Math.min(left, remaining), attempt),
      () => ({ outcome: { kind: "budget" }, route: "agent-sdk", usd: null, thinkingTokens: null }),
    );
    if (!r.failure) return r;
    const kind = classifyToolLessFailure(r.failure);
    if (kind === "output_cap") return { ...r, outcome: { kind: "truncated" } };
    if (kind !== "transient" || attempt >= TOOLLESS_MAX_ATTEMPTS) return r;
    await new Promise((res) => setTimeout(res, backoffMs(attempt)));
  }
}
async function toolLessViaAgentSdk(p: ToolLessParams, ledger: ToolLessParams["ledger"], remaining: number | null, attempt = 1): Promise<ToolLessResult & { failure?: ToolLessFailure }> {
  const prompt = p.shared ? `${p.shared}\n\n${p.prompt}` : p.prompt;
  const started = Date.now(), sent = (p.system ?? "").length + prompt.length; let stderr = "", timedOut = false;
  let result: Record<string, unknown> | null = null;
  const fail = (e: unknown): ToolLessResult & { failure: ToolLessFailure } => {
    const failure = toolLessFailure(e, stderr, started, timedOut, attempt);
    const held = result ? recordFromClaudeResult(ledger?.phase ?? "toolless", result, "sdk-toolless") : null; // a result that came before the throw carries what was spent
    if (held && !held.model) held.model = p.model;
    if (ledger) appendChildLedger(ledger.lokiDir, { ...withCharsSent(held ?? unmeasuredRecord(ledger.phase, p.model, "sdk-toolless"), sent), outcome: classifyToolLessFailure(failure) === "output_cap" ? "truncated" : "transport", error: failure, ...callTimes(started, ledger.stage) });
    return { outcome: { kind: "transport" }, route: "agent-sdk", usd: typeof held?.usd === "number" ? held.usd : null, thinkingTokens: null, failure };
  };
  try {
    const q = queryOverride ?? ((await import("@anthropic-ai/claude-agent-sdk")).query as unknown as ToolLessQuery);
    const sdkExe = queryOverride ? null : await (await import("./agent_fetch.ts")).agentBinary(process.env); // #901: fetched once on first use when no binary is installed
    const { thinking, effort, maxTokens } = toolLessThinking(p.thinking, p.model, p.maxTokens);
    const env: Record<string, string> = await claudeCallEnv(process.env); // SESSION-KEEP (#827): no secret the one-turn call has no use for (credential_env.ts)
    for (const k of Object.keys(env)) if (k.startsWith("LOKI_E10_")) delete env[k];
    env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = String(maxTokens); // the Agent SDK has no max-tokens option; the CLI reads this env
    if (p.noCache) env["DISABLE_PROMPT_CACHING"] = "1";
    const ac = new AbortController(), timer = setTimeout(() => { timedOut = true; ac.abort(); }, p.timeoutMs ?? 120_000);
    let text = "";
    try {
      for await (const m of q({ prompt, options: {
        model: p.model, cwd: p.cwd ?? tmpdir(), tools: [], maxTurns: 1, settingSources: [], strictMcpConfig: true, persistSession: false, // strict: with no settings source the person's claude.ai connectors still connect
        ...(sdkExe ? { pathToClaudeCodeExecutable: sdkExe } : {}),
        systemPrompt: p.system ?? "", title: "loki-toolless", // a fixed title: the SDK otherwise spends a second Haiku call naming the session
        thinking, ...(effort ? { effort } : {}), env, abortController: ac, stderr: (d: string) => { stderr = (stderr + d).slice(-8000); }, // T201: keep the CLI's stderr tail for the failure record
        ...(remaining !== null ? { maxBudgetUsd: remaining } : {}),
      } })) {
        if (m["type"] === "assistant") for (const b of ((m["message"] as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [])) if (b.type === "text" && typeof b.text === "string") text += b.text;
        if (m["type"] === "result") result = m;
      }
    } catch (e) {
      if (result?.["subtype"] !== "error_max_budget_usd") throw e; // the SDK throws after a budget stop's result: that is a budget outcome, not a failure
    } finally { clearTimeout(timer); }
    if (!result) return fail(null);
    const rec = recordFromClaudeResult(ledger?.phase ?? "toolless", result, "sdk-toolless");
    const mu = result["modelUsage"] as Record<string, { thinkingTokens?: number }> | undefined;
    const thinkingTokens = mu ? Object.values(mu).reduce((t, u) => t + (typeof u?.thinkingTokens === "number" ? u.thinkingTokens : 0), 0) : null;
    const sub = String(result["subtype"] ?? "");
    const outcome: JudgeOutcome<string> = sub === "success" && result["is_error"] !== true
      ? (text.trim() || typeof result["result"] === "string" && (result["result"] as string).trim() ? { kind: "ok", value: text.trim() ? text : String(result["result"]) } : { kind: "malformed" })
      : sub === "error_max_budget_usd" ? { kind: "budget" } : { kind: "transport" };
    if (rec && ledger) appendChildLedger(ledger.lokiDir, { ...withCharsSent(rec, sent), outcome: describeJudgeOutcome(outcome), max_tokens: maxTokens, ...(thinkingTokens !== null ? { thinking_tokens: thinkingTokens } : {}), ...callTimes(started, ledger.stage) });
    return { outcome, route: "agent-sdk", usd: rec && typeof rec.usd === "number" ? rec.usd : null, thinkingTokens };
  } catch (e) { return fail(e); }
}

/** The same completion on the installed Claude Code CLI (LOKI_E10_INVOKER=cli: the tests' stub, legacy installs): `claude -p` with no tools and no settings
 *  source, priced into the child ledger from its JSON answer. SESSION-KEEP (#827): the inherited environment minus every secret such a call has no use for. */
export async function toolLessViaCli(asked: { model: string; system: string; prompt: string; timeoutMs: number; signal?: AbortSignal; ledger: { lokiDir: string; phase: string; stage?: string } }): Promise<{ text: string | null; usd: number | null; outcome: "ok" | "failed" | "transport" | "budget" }> {
  const p = outbound(asked); // #741: every text that leaves for a model is masked here
  try {
    const r = await withChildLedger(runChildCli, p.ledger.lokiDir, p.ledger.phase, p.model, p.system.length + p.prompt.length, p.ledger.stage)([process.env["LOKI_CLAUDE_CLI"] || "claude", "-p", p.prompt, "--output-format", "json", "--tools", "", "--model", p.model, "--system-prompt", p.system,
      "--strict-mcp-config", "--setting-sources", "", "--settings", '{"disableAllHooks":true}'], { timeoutMs: p.timeoutMs, group: true, ...(p.signal ? { signal: p.signal } : {}), env: await claudeCallOverlay() });
    const j = JSON.parse(r.stdout) as { result?: unknown; is_error?: boolean; total_cost_usd?: number };
    const ok = r.exitCode === 0 && !j.is_error && typeof j.result === "string";
    return { text: ok ? (j.result as string) : null, usd: typeof j.total_cost_usd === "number" ? j.total_cost_usd : null, outcome: ok ? "ok" : "failed" };
  } catch (e) {
    return { text: null, usd: null, outcome: e instanceof ChildBudgetStop ? "budget" : "transport" };
  }
}

/** Options whose value the program keeps for itself. A server definition may hold the token that server needs, so it is passed on as written. */
const KEPT_BY_PROGRAM: ReadonlySet<string> = new Set(["--mcp-config", "--settings"]);
/** How long a pipe with nothing in it is waited for: Claude Code's own patience with its standard input. */
const STDIN_WAIT_MS = 3_000;

/** What was piped into the command, which the program adds to its prompt; null when nothing is there to read, so the program gets this process's own input. */
async function pipedText(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const parts: Buffer[] = [];
  let first = true;
  const chunks = process.stdin[Symbol.asyncIterator]();
  for (;;) {
    const next = chunks.next() as Promise<IteratorResult<Buffer>>;
    const got = first ? await Promise.race([next, new Promise<null>((r) => setTimeout(() => r(null), STDIN_WAIT_MS))]) : await next;
    first = false;
    if (got === null || got.done) return Buffer.concat(parts).toString("utf8");
    parts.push(Buffer.from(got.value));
  }
}

/** `loki internal model-call <claude|opencode> [its arguments]` (#741): the one way the shell and Python commands of Loki (migrate, heal, docs, agent, review, grill,
 *  quickstart, edit, chat, plan, the wiki, magic) start a model program. Every text it is given, piped input included, is masked first; its answer goes straight to
 *  the caller, its exit code is this command's, and its environment and folder are the caller's. An endpoint the organisation did not list gets nothing (#997). */
export async function modelCall(args: readonly string[]): Promise<number> {
  const [program = "", ...given] = args;
  if (program === "pi" && given.length === 3 && given[0] === "--bounded") {
    const { localPiEdit } = await import("./agent_loop.ts");
    return localPiEdit(given[1]!, given[2]!, await pipedText());
  }
  const provider = basename(program);
  if (provider !== "claude" && provider !== "opencode") {
    process.stderr.write("Usage: loki internal model-call <claude|opencode> [arguments]\n");
    return 2;
  }
  const { endpointRefusal } = await import("../util/company_endpoints.ts");
  const { modelEndpoint } = await import("./providers.ts");
  const refused = endpointRefusal(modelEndpoint(provider, process.env));
  if (refused !== null) {
    process.stderr.write(`loki: nothing was sent to the model: ${refused}\n`);
    return 2;
  }
  const bounded = program === "claude" && given[0] === "--bounded";
  if (bounded) given.shift();
  const argv = given.map((a, i) => (KEPT_BY_PROGRAM.has(given[i - 1] ?? "") ? a : outbound({ prompt: a }).prompt));
  const piped = await pipedText();
  const clean = piped === null ? "" : outbound({ prompt: piped }).prompt;
  if (bounded && clean !== piped) {
    process.stderr.write("loki: bounded edit refused because input would be masked. Nothing was sent.\n");
    return 2;
  }
  Object.assign(globalThis, { [Symbol.for("loki.ownsStopSignals")]: true }); // cli.ts: a stop is the program's to answer, and this command ends with it
  return new Promise((done) => {
    const child = spawn(program, argv, { stdio: [piped === null ? "inherit" : "pipe", "inherit", "inherit"] });
    process.on("SIGTERM", () => child.kill("SIGTERM")); // Ctrl-C reaches both: they are in one process group
    child.once("error", (e) => {
      process.stderr.write(`loki: could not start ${provider}: ${e.message}\n`);
      done(127);
    });
    child.once("close", (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
    child.stdin?.on("error", () => { /* the program ended without reading it */ });
    child.stdin?.end(clean);
  });
}

/** One tool-less completion: no tools, no agent loop, thinking off or low, priced into the child ledger (so the receipt and the run's dollar cap count it). Never throws. */
export async function toolLessCall(asked: ToolLessParams): Promise<ToolLessResult> {
  const p = outbound(asked);
  const lokiDir = p.ledger?.lokiDir ?? process.env["LOKI_DIR"];
  const ledger = lokiDir ? { lokiDir, phase: p.ledger?.phase ?? "toolless", ...(p.ledger?.stage ? { stage: p.ledger.stage } : {}) } : undefined;
  const remaining = toolLessRemainingUsd(process.env, lokiDir);
  if (agentModelVar(providerOf(process.env)) && !isClaudeModel(p.model) && roleNamesModel(p.model)) { const reason = `${p.model} is not a Claude model and this call runs on the Anthropic API only (${providerOf(process.env)} run)`; noteRoleSkip(p.ledger?.phase ?? "toolless", reason); return { outcome: { kind: "unsupported", reason }, route: "api", usd: null, thinkingTokens: null }; } // ROLE-MODELS: skipped with the reason, never sent to the wrong API
  const refused = await claudeRefusal();
  if (refused !== null) { noteRoleSkip(p.ledger?.phase ?? "toolless", refused); return { outcome: { kind: "unsupported", reason: refused }, route: "api", usd: null, thinkingTokens: null }; }
  await loadSdk();
  if (remaining !== null && remaining <= 0) return { outcome: { kind: "budget" }, route: client() ? "api" : "agent-sdk", usd: null, thinkingTokens: null };
  if (client() === null) return toolLessViaAgentSdkRetrying(p, ledger, remaining);
  const { thinking, effort, maxTokens } = toolLessThinking(p.thinking, p.model, p.maxTokens);
  // Track this call's own responses, including retries. Ledger differences also
  // contain concurrent calls, or turns that were queued ahead of ours.
  let usd: number | null = null;
  const outcome = await runJudge({ prompt: p.prompt, ...(p.shared ? { shared: p.shared } : {}), model: p.model, maxTokens, thinking, ...(effort ? { effort } : {}), ...(p.system ? { system: p.system } : {}), ...(p.timeoutMs ? { timeoutMs: p.timeoutMs } : {}), ...(ledger ? { ledger } : {}) }, null, (amount) => { if (amount !== undefined) usd = (usd ?? 0) + amount; });
  return { outcome, route: "api", usd, thinkingTokens: null };
}
