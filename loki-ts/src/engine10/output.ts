// E-13: live stage lines, the 60s heartbeat line, and the end of a run (endOfRun). Pure formatting: callers feed in already-folded numbers (events.ts fold(), section 5), this module never reads events.jsonl itself. Null is never rendered as 0 (section 5, section 10): a missing cost reads "not measured", a partially-priced run reads "partial: $X for N of M sessions" (E-69), and a priced-but-zero-usage session is never shown as a real $0.00.
import { usdText } from "../measures/compute.ts";
import { currentLabel, type EventEnvelope, type Verdict } from "./types.ts";
import { COST_KEY, STAGE_OF, stageRows, type StageKey } from "../measures/stages.ts";
import { clipWords, collapseNotProven, formatClock, formatDuration, formatTokens, shortenNameList } from "../util/term_width.ts"; import { plainHold } from "./hold_labels.ts"; import { faultOf } from "./receipt_story.ts";
export { formatDuration }; // one owner: util/term_width.ts
import { prRefOf } from "../util/receipt_record.ts";
import type { PrBodySection } from "./pr_body.ts"; import { redactSecrets } from "../util/redact.ts"; import { fatalReason } from "../runner/retry_class.ts";
import { conflictReasonOf, summaryCost } from "./events.ts"; import { fourLines, leftLines, lineAsk, type RunResult } from "./hold_labels.ts"; import { flagsFirst, LOKI_OWN_LEAD, ownReason } from "./closure.ts"; import { isBlockingFail } from "../util/failure_memory.ts";
const NAME_WIDTH = 12; // fits "implement" + padding to align the next column
const STATUS_WIDTH = 8; // E-44: "skipped" plus one separating space (7 ran it into the duration)
const LABEL_WIDTH = 12; // fits "NOT PROVEN:" + one space
/** Whether a review ran and what proved the change, from the sealed record (closure.ts verificationStamp): one sentence for the terminal, the issue and
 *  the pull request. A proof is named only under a label that still says the change is proved. null: nothing was sealed. */
export function checkedWords(receipt: Record<string, unknown> | null, label: string): string | null {
  if (!receipt) return null;
  const v = receipt["verified_by"] as { ran?: unknown; proved_by?: unknown } | undefined;
  if (!v || !Array.isArray(v.ran)) return "this record does not say whether a review ran or what proved the change";
  const review = v.ran.find((x): x is string => typeof x === "string" && x.startsWith("review by "));
  const given = label === "VERIFIED" || label === "ALREADY_SATISFIED";
  return `${review ?? "not reviewed"}; ${given && typeof v.proved_by === "string" && v.proved_by !== "none" ? `proved by ${v.proved_by}` : given ? "no single check is recorded as the proof" : "no proof stands behind this label"}`;
}
/** The head and target a VERIFIED label holds for (merge_result.ts valid_for), once the merge there passed. */
export function holdsForWords(receipt: Record<string, unknown> | null, label: string): string | null {
  const m = receipt?.["merge_check"] as { result?: unknown; valid_for?: unknown } | undefined;
  return label === "VERIFIED" && m?.result === "pass" && typeof m.valid_for === "string" ? m.valid_for : null;
}
export interface StageLine {
  /** Elapsed run time (since run.started) when this line is printed. */
  clockS: number;
  /** Display name, e.g. "intake" or the combined "plan+wall". */
  name: string;
  status: "done" | "failed" | "skipped";
  /** null when the stage carries no duration_s (stage.skipped, section 5); never fabricated as 0. */
  durationS: number | null;
  detail: string; spend?: string | null; // run spend so far, from spendSoFar(); absent prints nothing extra
}
/** `[00:11] intake      done   11s   repo map cached, runners: pytest, vitest` */
export function formatStageLine(line: StageLine): string {
  const clock = formatClock(line.clockS);
  const name = line.name.padEnd(NAME_WIDTH);
  const status = line.status.padEnd(STATUS_WIDTH);
  const duration = line.durationS == null ? "not measured" : formatDuration(line.durationS);
  return `[${clock}] ${name}${status}${duration}   ${line.detail}${line.spend ? ` ${line.spend}` : ""}`;
}
/** Run spend so far for a stage line, from the same summaryCost the final Cost line reads: "($0.04 so far)"; partially priced reads "(partial: $X so far)"; nothing priced reads "(spend not measured)", never $0.00. */
export const spendSoFar = (events: EventEnvelope[], lokiRoot?: string): string => { const c = summaryCost(events, false, lokiRoot); return c.usd != null ? `($${c.usd.toFixed(2)} so far)` : c.pc.measured > 0 ? `(partial: $${c.pc.usd.toFixed(2)} so far)` : "(spend not measured)"; };
export interface HeartbeatLine {
  /** Elapsed run time (since run.started) when this line is printed. */
  clockS: number;
  stage: string;
  /** heartbeat event's `waiting_on` (section 5). */
  waitingOn: string;
  /** Time spent in this stage so far. */
  elapsedS: number;
  /** Dollars so far (the spend.now event); null: not measured yet, never 0. Absent prints nothing. */
  usd?: number | null;
  diff?: { files: number; insertions: number; deletions: number } | null;
  /** RM5: the tool the session is waiting on (heartbeat event's `running`); replaces the provider name in the line. */
  running?: { tool: string; elapsed_s: number; what?: string } | null;
}
/** "$0.42 so far", or that it is not measured yet: the one wording of money while a run works. */
export const spentWords = (usd: number | null): string => usd === null ? "spend not measured yet" : `$${usd.toFixed(2)} so far`;
/** RM5: "a command: npm test, 95 s" for a shell command, "the Task tool, 95 s" for any other tool. */
export const runningWords = (r: { tool: string; elapsed_s: number; what?: string }): string => `${r.tool === "Bash" ? "a command" : `the ${r.tool} tool`}${r.what ? `: ${r.what}` : ""}, ${Math.round(r.elapsed_s)} s`;
/** `[01:05] implement   waiting on claude session  1m00s  $0.42 so far  (3 files, +41 -2)` */
export function formatHeartbeatLine(h: HeartbeatLine): string {
  const bits = [`waiting on ${h.running ? runningWords(h.running) : h.waitingOn}`, formatDuration(h.elapsedS)];
  if (h.usd !== undefined) bits.push(spentWords(h.usd));
  if (h.diff) bits.push(`(${h.diff.files} files, +${h.diff.insertions} -${h.diff.deletions})`);
  return `[${formatClock(h.clockS)}] ${h.stage.padEnd(NAME_WIDTH)}${bits.join("  ")}`;
}
// A-110: one outcome name and a fixed exit ladder, mapped at the edge (the receipt keeps its verdict strings). 2 is usage/preflight, returned by main().
export type Outcome = "VERIFIED" | "ALREADY_SATISFIED" | "BUDGET_STOP" | "BLOCKED" | "STALLED" | "NOT_PROVEN" | "FAILED" | "CANCELLED";
export const EXIT: Record<Outcome, number> = { VERIFIED: 0, ALREADY_SATISFIED: 0, FAILED: 1, NOT_PROVEN: 6, BUDGET_STOP: 3, BLOCKED: 4, STALLED: 5, CANCELLED: 130 }; // CANCELLED: SIGINT/SIGTERM during a run, distinct from FAILED (docs/cost-controls.md)
export const exitCodeOf = (o: Outcome, env: NodeJS.ProcessEnv = process.env): number => env.LOKI_DURABLE_STATE === "1" && o !== "CANCELLED" && EXIT[o] !== 0 ? 20 : EXIT[o]; // LOKI_DURABLE_STATE=1: deterministic failures exit 20 like the legacy runner (docs/exit-codes.md); a signal cancel stays retryable
export function outcomeOf(recorded: Verdict, capHit: boolean, stop: string | null, tampered = false, sealed = false): Outcome {
  const verdict = currentLabel(recorded);
  if (tampered) return "FAILED"; // a run whose event log was modified is never VERIFIED, whatever the receipt says
  if (verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED") return verdict;
  return capHit && !sealed ? "BUDGET_STOP" : verdict === "SPEC_CONFLICT" ? "BLOCKED" : stop === "stalled" ? "STALLED" : verdict === "NOT_PROVEN" ? "NOT_PROVEN" : "FAILED"; // FC-21 (d): the Outcome line names the receipt verdict; BUDGET_STOP/STALLED/BLOCKED stay the explicit stop reasons
}
/** The outcome a result ends with. `raw` is what the receipt and the stop reason say; what the result itself found goes before it: work that was there already,
 *  and a label something after the receipt took down (a conflict, a scan that did not finish). */
export const shownOutcome = (r: RunResult, raw: Outcome): Outcome => r.label === "ALREADY_SATISFIED" ? r.label : raw === "VERIFIED" && r.label !== "VERIFIED" ? "NOT_PROVEN" : raw;
/** The events of this attempt only: from the last run.started or run.resumed on, so a resumed run never reads a stop an earlier attempt recorded. */
export const currentAttempt = (ev: readonly EventEnvelope[]): EventEnvelope[] => ev.slice(Math.max(0, ev.findLastIndex((e) => e.type === "run.started" || e.type === "run.resumed")));
/** USAGE-LIMIT: the provider usage limit this attempt stopped on (the worker's escalated usage_limit stop, machine.ts USAGE_LIMIT_STOP), or null. */
export function usageLimitOfRun(ev: readonly EventEnvelope[]): { stage: string; line: string; resets: string | null } | null {
  const d = currentAttempt(ev).findLast((e) => e.type === "escalated" && e.data.stop === "usage_limit")?.data.usage_limit as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object" || typeof d.line !== "string" || d.line.trim() === "") return null;
  return { stage: typeof d.stage === "string" && d.stage ? d.stage : "unknown", line: d.line, resets: typeof d.resets === "string" && d.resets ? d.resets : null };
}
/** USAGE-WAIT: the provider usage-limit waits this attempt made (machine.ts session.waiting, heartbeats left out): how many, and the seconds measured from each
 *  wait's start to the next event that is not part of it (the rerun's first event), or to the last event when the run ended inside the wait. */
export function usageWaitsOf(ev: readonly EventEnvelope[]): { count: number; seconds: number } {
  const at = currentAttempt(ev); let count = 0, seconds = 0;
  at.forEach((e, i) => {
    if (e.type !== "session.waiting" || e.data.reason !== "usage_limit" || e.data.heartbeat === true) return; // a pause also sends session.waiting (reason "paused", util/run_control.ts): never a usage wait
    const end = at.slice(i + 1).find((x) => x.type !== "session.waiting" || x.data.reason !== "usage_limit") ?? at[at.length - 1]!, s = (Date.parse(end.ts) - Date.parse(e.ts)) / 1000;
    count++; if (Number.isFinite(s) && s > 0) seconds += s;
  });
  return { count, seconds };
}
/** USAGE-LIMIT: the one line a paused run prints: the stage, the provider's limit line with the reset it named, why the run did not wait on (USAGE-WAIT), and how to go on. */
export function usagePauseLine(u: { stage: string; line: string; resets: string | null }, waited: { count: number; seconds: number } = { count: 0, seconds: 0 }): string {
  const line = clipWords(u.line, 110), reset = u.resets === null ? "; reset time not reported" : line.includes(u.resets) ? "" : `; resets ${u.resets}`;
  const why = waited.count > 0 ? `; Loki waited ${formatDuration(waited.seconds)} for it and stopped waiting (the limit still held after the reset it named, or a cancel)` : "; a time or cost limit is set for this run, so it did not wait for the reset";
  return `paused by a provider usage limit at stage ${u.stage} (${line}${reset})${why}; nothing was sealed; next loki start offers to resume it (settled stages are kept)`;
}
/** USAGE-WAIT: the note a run that waited out a usage limit and went on by itself carries on its Reason line; "" when it never waited. */
export const usageWaitNote = (w: { count: number; seconds: number }): string => w.count > 0 ? `waited ${formatDuration(w.seconds)} for a provider usage limit to reset${w.count > 1 ? ` (${w.count} waits)` : ""}, then went on by itself` : "";
/** Why the work stalled, in the words of the decision that stopped it (fix_in_run.ts, the next.decided event). */
function stalledWords(ev: readonly EventEnvelope[]): string {
  const why = currentAttempt(ev).findLast((e) => e.type === "next.decided" && (e.data["next"] === "hold" || e.data["next"] === "change_model"))?.data["reason"];
  return typeof why === "string" && why ? `stalled: a fix round left the same failures (${why})` : "stalled: a fix round left the same failures";
}
/** What stopped with nothing to take its place: `asks` is the first one that only lacks a person's yes for its host, `back` the time one of them named for its return. */
export interface NoModel { who: string[]; reason: string; /** stand-ins this machine could not start, with the first words of why */ unable: { name: string; why: string }[]; asks: { name: string; host: string } | null; back: string | null }
/** The one reading of it for the terminal, `loki status` and the Hub; null: no failover, one that found a stand-in, or a session that went well after it. */
export function noModelOf(ev: readonly EventEnvelope[]): NoModel | null {
  const at = currentAttempt(ev), i = at.findLastIndex((e) => e.type === "provider.failover"), d = at[i]?.data;
  if (!d || d["to"] !== null || at.slice(i).some((e) => e.type === "session.ended" && e.data["exit"] === 0)) return null;
  const out = Array.isArray(d["stopped"]) ? d["stopped"].filter((x): x is string => typeof x === "string") : [], host = d["waits_for_yes"], name = d["to_model"], back = d["back_at"];
  return {
    who: out.length ? out : [typeof d["from_model"] === "string" ? d["from_model"] : "the model"], reason: d["reason"] === "rate_limit" ? "it hit its rate limit" : "its provider was not available",
    unable: (Array.isArray(d["not_started"]) ? d["not_started"] : []).flatMap((x: { name?: unknown; why?: unknown } | null) => (typeof x?.name === "string" ? [{ name: x.name, why: String(x.why ?? "").split(/[;\n(]|\. /)[0]!.trim().replace(/\.$/, "") }] : [])),
    asks: typeof host === "string" && host ? { name: typeof name === "string" && name ? name : "the next model", host } : null, back: typeof back === "string" && Number.isFinite(Date.parse(back)) ? back : null,
  };
}
export function noModelSay(m: NoModel): string {
  const many = m.who.length > 1, who = many ? `${m.who.slice(0, -1).join(", ")} and ${m.who.at(-1)}` : m.who[0]!;
  return `${who} stopped answering${many ? "" : ` (${m.reason})`}${m.unable.map((u) => `, ${u.name} could not start (${u.why})`).join("")}, and ${m.asks ? `${m.asks.name} needs a yes${m.asks.host === m.asks.name ? "" : ` for ${m.asks.host}`} before it may take over` : "no other model was there to take over"}`;
}
/** The models line of a sealed run, the one its pull request carries (the seal wrote it): who took over, and a checker that is not Loki's own. */
export const modelsLineOf = (ev: readonly EventEnvelope[]): string | null => { const l = currentAttempt(ev).findLast((e) => e.type === "receipt.sealed")?.data["route_line"]; return typeof l === "string" && l !== "" ? l : null; };
/** Only fixed, user-facing words leave the event log. Older records omit the reason. */
export function budgetHold(reason: unknown): { kind: string; what: string; next: string } | null {
  switch (reason) {
    case "unpriced": return { kind: "missing price", what: "the provider did not report every charge, so Loki cannot tell how much budget remains", next: "Check the missing charges with your provider before continuing the goal" };
    case "ledger": return { kind: "cost record", what: "Loki could not verify the shared cost record or this part's allowance", next: "Check the cost record and reconcile earlier charges before continuing the goal" };
    case "share": return { kind: "part limit", what: "this part used its share of the budget", next: "Review the remaining budget and how it is split between parts" };
    default: return null;
  }
}
const endedWhy = (ev: EventEnvelope[]): string => { const why = currentAttempt(ev).findLast((e) => e.type === "engine.ended")?.data["why"]; return typeof why === "string" && why !== "" ? `: ${why}` : ""; };
export function reasonOf(ev: EventEnvelope[], tampered: boolean, stop: string | null, outcome: Outcome): string | undefined { // A-130: one-line cause, first match wins
  const done = (s: string) => ev.findLast((e) => e.type === "stage.completed" && e.stage === s)?.data, v = done("verify"), checks = (v?.checks ?? []) as { name: string; result: string; first_error?: string; anchor?: string }[], pre = (v?.pre_red_checks ?? []) as string[], bad = checks.find((c) => isBlockingFail(c, pre) && (c as { owner?: string }).owner !== "harness"); const authCause = stop === "fatal:auth" ? String(ev.findLast((e) => e.type === "session.ended" && typeof e.data?.provider_error === "string" && e.data.provider_error !== "")?.data.provider_error ?? "") : ""; // FC-LINT-PRE-RED: a check excused as failing on base is never the reason
  const waits = usageWaitsOf(ev), paused = outcome === "CANCELLED" && usageLimitOfRun(ev) !== null;
  const r0 = EXIT[outcome] === 0 ? "" : tampered ? "event log modified outside the engine" : paused ? usagePauseLine(usageLimitOfRun(ev)!, waits) : outcome === "CANCELLED" ? `cancelled by signal; usage recorded so far is kept; next loki start offers to ${ev.some((e) => e.type === "stage.completed" && e.stage === "intake") ? "resume it (settled stages are kept) or start fresh" : "start fresh"} (any work is on loki/${ev[0]?.run ?? "<id>"})` : stop?.startsWith("fatal:") ? fatalReason(ev, stop, authCause) : outcome === "BLOCKED" ? `spec conflict: ${conflictReasonOf(ev) ?? "see the receipt"}` : noModelOf(ev) ? noModelSay(noModelOf(ev)!) : stop === "stalled" ? stalledWords(ev) : bad ? `${bad.name} failed${bad.first_error ? `: ${bad.first_error}` : ""}${bad.anchor ? ` (at ${bad.anchor})` : ""}` : (ev.some((e) => e.type === "cap.hit") ? budgetHold(ev.findLast((e) => e.type === "cap.hit")?.data["reason"])?.what ?? "cost/time cap reached" : undefined) ?? ownReason(ev.find((e) => e.type === "stage.failed")?.stage, ev.find((e) => e.type === "stage.failed")?.data.reason) ?? (v && !checks.length ? "no tests to run" : stop ?? (ev.some((e) => e.type === "receipt.sealed") ? "" : `${LOKI_OWN_LEAD}engine ended before sealing a receipt${endedWhy(ev)}`)); // RW-03: a cause of Loki's own (a checking or delivery stage failed, a stage's time limit, no receipt) says so, never reads as the change failing
  const note = paused || tampered ? "" : usageWaitNote(waits), r = note ? (r0 ? `${r0} (it ${note})` : note) : r0; // USAGE-WAIT: a run that waited and went on says so, VERIFIED included
  return plainLine(r, paused ? 360 : note ? 280 : 200) || undefined; // USAGE-LIMIT: room for the provider's line, why it stopped waiting and the resume hint
}
/** One printable line from a value that may carry attacker-controlled text (a run id, a log event type): control characters (C0, C1, bidi, zero-width, separators), so terminal escapes, become spaces, secrets are redacted, the length is capped. */
export const plainLine = (v: unknown, max = 200): string => clipWords(redactSecrets(String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u061c\u180e\ufeff]+/g, " ").trim()), max);
export type IntakePhases = Record<string, { ms: number; cached?: boolean } | { skipped: string }>; // intake stage data `intake_timing`: a phase that did not run is skipped, never 0 ms
export interface PreModelTiming { span_s: number; stages: Record<string, number>; intake_phases?: IntakePhases } // D61-1: startMs to first session.started, self-time per stage ("setup" = none open); sums to span_s
/** Every second from startMs to endMs charged to one place: the innermost open stage, else `outside`. The values add up to the whole. */
function chargeStages(events: readonly EventEnvelope[], startMs: number, endMs: number, outside: string): Record<string, number> {
  const stages: Record<string, number> = {}, open: string[] = []; let prev = startMs;
  const charge = (at: number): void => { const n = open.at(-1) ?? outside; stages[n] = (stages[n] ?? 0) + (at - prev) / 1000; prev = at; };
  for (const e of events) { charge(Math.min(Math.max(Date.parse(e.ts) || prev, prev), endMs)); if (e.type === "stage.started" && e.stage) open.push(e.stage); else if (/^stage\.(completed|failed|skipped)$/.test(e.type)) { const i = open.lastIndexOf(String(e.stage)); if (i >= 0) open.splice(i, 1); } }
  charge(endMs); return stages;
}
/** The run's whole time: per stage, and `between stages` for setup, the gaps and what follows the seal. `stages` adds up to `wall_s`. */
export interface RunTimes { wall_s: number; stages: Record<string, number> }
export function runTimes(events: readonly EventEnvelope[], startMs: number, endMs: number): RunTimes {
  const from = events.reduce((m, e) => (e.type === "step" ? Math.min(m, Date.parse(String(e.data["at"])) || m) : m), startMs), end = Math.max(endMs, from);
  const stages = chargeStages(events, from, end, "between stages");
  for (const k of Object.keys(stages)) stages[k] = Math.round(stages[k]! * 1000) / 1000;
  return { wall_s: (end - from) / 1000, stages };
}
export function preModelTiming(events: EventEnvelope[], startMs: number): PreModelTiming | null {
  const cut = events.find((e) => e.type === "session.started"); if (!cut) return null;
  const cutMs = Math.max(startMs, Date.parse(cut.ts)), stages = chargeStages(events.slice(0, events.indexOf(cut)), startMs, cutMs, "setup");
  const ph = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data?.["intake_timing"]; return { span_s: (cutMs - startMs) / 1000, stages, ...(ph && typeof ph === "object" ? { intake_phases: ph as IntakePhases } : {}) };
}
export interface SummaryInput {
  cost: {
    usd: number | null; // null is unmeasured, never 0 (section 10)
    provider: string;
    tokens: number | null;
    /** Cache read tokens and dollars saved vs the plain input rate. undefined: not reported by this caller; null: unmeasured ("cache not measured"); 0 is a real measured zero. */
    cacheReadTokens?: number | null;
    cacheSavedUsd?: number | null;
    /** Shown in parens when usd is null, e.g. "opencode reports no usage". */
    note?: string | null;
    /** E-69: some sessions priced, some not (usd above is null because the run isn't FULLY  measured). Renders "partial: $X for N of M sessions" instead of "not measured". Omit,  or leave  measuredSessions 0, for a run with no priced sessions at all. */
    partialUsd?: number;
    measuredSessions?: number;
    totalSessions?: number;
  };
}
/** The one wording for a cost known for some sessions only (E-69): shared by the receipt and the split rows, so a partial figure never reads NOT RECORDED. */
export const partialCostText = (usd: number, measured: number, total: number): string => `partial: ${usdText(usd)} for ${measured} of ${total} sessions`;
export function labelCol(text: string): string { return `${text}:`.padEnd(LABEL_WIDTH); }
/** The kinds a sealed run's label is held by (receipt.sealed held_by), for notProvenForDisplay; [] when none was recorded. */
export const heldByKindsOf = (events: readonly EventEnvelope[]): string[] => { const h = events.findLast((e) => e.type === "receipt.sealed")?.data.held_by; return Array.isArray(h) ? h.map((x) => String((x as { kind?: unknown } | null)?.kind ?? "")).filter(Boolean) : []; };
/** NOT PROVEN for a person (the terminal summary, the issue comment): reviewer flags first, then split into the items that hold the label (hold_labels.ts
 *  plainHold, the dashboard's own reading) and the rest, each in its recorded order. A reviewer finding of kind DEFECT (or with no kind) that is still open
 *  holds the label (util/label_gate.ts): it prints first as "a reviewer found a fault and it is still open: <place>: <first sentence>" and the word DEFECT is
 *  never shown. Lines are cleaned and a list of code names keeps 5 (shortenNameList). Display only: receipt.json keeps every line in full and nothing here
 *  reads or moves a label. */
const OPEN_FAULT = /^a reviewer's finding is open \([^)]*\): ([\s\S]*)$/;
export function notProvenForDisplay(notProven: readonly string[], verdict: string | null, heldByKinds: readonly string[] = []): { holding: string[]; rest: string[] } {
  const holding: string[] = [], rest: string[] = [];
  for (const raw of collapseNotProven(flagsFirst(notProven)).map((l) => shortenNameList(l.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim()))) {
    const open = OPEN_FAULT.exec(raw);
    if (open) { const f = faultOf(open[1]!); holding.push(`a reviewer found a fault and it is still open: ${f.place ? `${f.place}: ` : ""}${f.first}`); continue; }
    const n = raw.replace(/\bDEFECT\b/g, "fault");
    (plainHold(raw, { verdict, heldByKinds }).holds === "yes" ? holding : rest).push(n);
  }
  return { holding, rest };
}
const HOLD_LINES = 5; // the D48 default output stays short: at most this many holding items get a line of their own
function cacheText(c: SummaryInput["cost"]): string {
  if (c.cacheReadTokens === undefined && c.cacheSavedUsd === undefined) return "";
  return c.cacheReadTokens == null || c.cacheSavedUsd == null ? "; cache not measured" : `; cache read ${formatTokens(c.cacheReadTokens)} tokens, saved $${c.cacheSavedUsd.toFixed(2)}`;
}
/** DELIVER-ENG B: a pull request that was due and not opened: the run's branch, why (the push script's own words, its wrapper prefixes cut), and
 *  the command that publishes the finished run without building it again (util/run_outputs.ts publishFinished, reached by loki start --resume). */
export interface PrFailure { kind: "failed" | "moved" | "policy" | "policy check" | "secret"; /** Why a push or a pull request call failed, as one class. */ class?: PublishClass; branch: string; why: string; publish: string | null /* null: a second try would meet the same refusal (publishableNote) */ }
export const PR_NOT_OPENED = "PR not opened: ";
/** #229: what kept a publish from working. policy: a rule of the host or the repository. auth: no login, or one that may not. no-diff: nothing to open a
 *  pull request for. rate-limit and network: another try may work. autonomy/lib/engine10-push.sh reads it from what the host answered. */
export const PUBLISH_CLASSES = ["policy", "auth", "no-diff", "rate-limit", "network", "other"] as const;
export type PublishClass = (typeof PUBLISH_CLASSES)[number];
const CLASS_MARK = / \[class: ([a-z-]+)\]/;
/** The note of a pull request that was due and not opened, with its class when the push step gave one. */
export const notOpenedNote = (reason: unknown, cls: unknown): string => `${PR_NOT_OPENED}${String(reason)}${PUBLISH_CLASSES.some((c) => c === cls) ? ` [class: ${String(cls)}]` : ""}`;
/** The note of a run that changed nothing: no pull request was due, so it is no failure and nothing can publish it. */
export const NOTHING_CHANGED = "nothing changed, so there is nothing to open";
export const notOpenedWhy = (notProven: readonly string[]): string | null => (notProven.includes(`${PR_NOT_OPENED}${NOTHING_CHANGED}`) ? NOTHING_CHANGED : null);
/** The command that puts a run's work where its pull request is: that pull request's own branch, else a new branch of the run's name. */
export const pushByHand = (run: string, prBranch: string | null): string => (prBranch && prBranch !== run ? `git push origin ${run}:${prBranch}` : `git push -u origin ${run}`);
/** True for a "PR not opened" note a publish can fix (the push or the pull request call failed): never a policy deny, a moved draft (continue:) or a
 *  refused stacked base, which a second try meets again. The one rule for the publish hint and for util/run_outputs.ts publishFinished. */
export const publishableNote = (n: unknown): n is string => typeof n === "string" && n.startsWith(PR_NOT_OPENED) && !/^PR not opened: (policy denied|continue: |nothing to push: |nothing changed, )/.test(n);
export function prFailureOf(notProven: readonly string[], runId: string): PrFailure | null {
  const no = notProven.find((n) => typeof n === "string" && n.startsWith("not pushed: ")); if (no) return { kind: "secret", branch: `loki/${runId}`, why: no.slice("not pushed: ".length), publish: null }; // a secret match (seal.ts secretPushLine): its own words name the place and the command
  const l = notProven.find((n) => typeof n === "string" && n.startsWith(PR_NOT_OPENED)); if (!l || l === `${PR_NOT_OPENED}${NOTHING_CHANGED}`) return null;
  const cls = PUBLISH_CLASSES.find((c) => c === CLASS_MARK.exec(l)?.[1]), why = l.replace(CLASS_MARK, "").slice(PR_NOT_OPENED.length).replace(/^engine10-push(?:-gitlab)?\.sh push-(?:pr|mr) failed \(exit \d+\): /, "").replace(/^engine10-push(?:-gitlab)?: /, "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return { kind: /^policy denied\b/.test(why) ? (/fail-closed/.test(why) ? "policy check" : "policy") : why.startsWith("continue: ") ? "moved" : "failed", ...(cls ? { class: cls } : {}), branch: `loki/${runId}`, why: why || "the push script gave no reason", publish: publishableNote(l) ? `loki start --resume ${runId}` : null };
}
/** An outcome on the terminal: the names docs/exit-codes.md lists, with NOT_PROVEN in the words of the label. */
export const labelWords = (o: string): string => o.replace(/^NOT_PROVEN\b/, "NOT PROVEN");
/** What this attempt kept and did not do again, one line each, at most three; empty for a run that kept nothing. */
export function keptLines(ev: readonly EventEnvelope[]): string[] {
  const at = currentAttempt(ev);
  const built = at.findLast((e) => e.type === "stage.completed" && e.stage === "implement")?.data;
  const from = (built?.["proof_author"] as { reused_from?: unknown } | undefined)?.reused_from;
  const turns = at.filter((e) => e.type === "proof.kept" && e.data["reason"] !== "worse of two runs").length;
  const lines: string[] = [];
  if (typeof from === "string" && from !== "") lines.push(`Kept from run ${plainLine(from, 80)}: its proof ran again here and was not written again.`);
  if (built?.["checks_only"] === true) lines.push("No builder session ran: only the checks that were open were run.");
  if (turns > 0) lines.push(`The proof was not run again after a turn that changed no file (${turns} ${turns === 1 ? "time" : "times"}).`);
  return lines;
}
/** The command that asks the code host to merge a ready change at the sealed commit, pasteable into a shell as it is; null unless every condition holds. */
export function mergeLine(r: RunResult, headSha: string | null, draft: boolean): string | null {
  if (r.label !== "VERIFIED" || r.verdict !== "VERIFIED" || draft || r.done === null || r.left.length !== 0) return null;
  const ref = prRefOf(r.pr_url ?? "");
  if (ref === null || headSha === null || !/^[0-9a-f]{40}$/.test(headSha)) return null;
  return `loki deliver arm ${ref.number} --head ${headSha} --by "$USER"`;
}
/** The pull request's reach section as terminal lines: markup off, indentation kept, repository text on one clean line each. */
const reachLines = (s: PrBodySection): string[] => [`${s.name}:`, ...s.text.split("\n").filter((l) => l !== "").map((l) => `${/^ */.exec(l)![0]}  ${plainLine(l.replace(/\*\*|\u200b/g, ""), 300)}`)];
/** THE end of a run on the terminal: the label, the four lines (each open item on a line of its own), the pull request, what it cost and where the rest is.
 *  The supervisor prints this and nothing else. cost: a caller's own cost words (a partly measured run). more: the file that holds the details. */
export function endOfRun(r: RunResult, o: { draft?: boolean; cost?: string; models?: string | null; more?: string | null; dashboard?: string | null; unsigned?: string | null; kept?: readonly string[]; merge?: string | null; numbers?: { said: readonly string[]; worse: readonly string[] } | null; /** under the label, never part of it */ note?: string | null; /** what the change reaches, when no pull request carries it */ reach?: PrBodySection | null } = {}): string[] {
  const row = (name: string, text: string): string => `${labelCol(name)}${plainLine(text, 600)}`, pad = " ".repeat(LABEL_WIDTH), left = leftLines(r.left); // the lines the Left row counts
  return [row("Outcome", r.label === "CANCELLED" ? "Stopped" : labelWords(r.label)), ...(o.note ? [`${pad}${plainLine(o.note, 300)}`] : []), ...(o.unsigned ? [row("Signed", o.unsigned)] : []), ...fourLines(r).flatMap(([name, text]) => [row(name, text), ...(name === "Left" && left.length > 1 ? [...left.slice(0, HOLD_LINES).map((l) => `${pad}${plainLine(lineAsk(l), 300)}`), ...(left.length > HOLD_LINES ? [`${pad}and ${left.length - HOLD_LINES} more`] : [])] : [])]),
    ...(r.checked ? [row("Checked", r.checked)] : []), ...(r.holds_for ? [row("Holds for", r.holds_for)] : []),
    ...[...(o.numbers?.said ?? []), ...(o.numbers?.worse ?? [])].map((s) => row("Number", s)),
    ...(r.pr_url ? [`${row("PR", r.pr_url)}${o.draft ? " (draft)" : ""}`] : []), ...(o.merge ? [row("Merge", `when the rules of the branch pass: ${o.merge}`)] : []), row("Cost", o.cost ?? (r.cost_usd === null ? "not measured" : `$${r.cost_usd.toFixed(2)}`)), ...(o.models ? [row("Models", o.models)] : []), ...(o.dashboard ? [row("Dashboard", o.dashboard)] : []), ...(o.kept ?? []), ...(o.more ? [row("Details", o.more)] : []), ...(o.reach ? reachLines(o.reach) : [])];
}
/** The one line a run ends with: which part of it took longest, and what that part cost. null when no stage ended.
 *  Dollars print only when every cost event carries them (the unmetered invoker's zero is not a measurement), so a partial sum is never shown as the run's.
 *  They are the run's own sessions only: what reviewers and judges spent is on the Cost row, not in these events. */
export function longestPartLine(events: readonly EventEnvelope[]): string | null {
  const seconds = new Map<StageKey, number>();
  const usd = new Map<StageKey, number>();
  const ultra = new Set<string>();
  const firstBuild = new Set<string>();
  let costs = 0;
  let unpriced = 0;
  for (const e of events) {
    const d = e.data;
    const stage = e.stage ?? "";
    const session = typeof d["session_id"] === "string" ? d["session_id"] : "";
    if ((e.type === "stage.completed" || e.type === "stage.failed") && typeof d["duration_s"] === "number") {
      const key = Object.hasOwn(STAGE_OF, stage) ? STAGE_OF[stage]! : "build";
      seconds.set(key, (seconds.get(key) ?? 0) + d["duration_s"]);
    } else if (e.type === "cost") {
      costs++;
      if (typeof d["usd"] !== "number" || d["source"] === "cli-invoker-unmetered") unpriced++;
      else usd.set(COST_KEY(stage), (usd.get(COST_KEY(stage)) ?? 0) + d["usd"]);
      if (stage === "implement" && session.endsWith("-impl")) firstBuild.add(session);
    } else if (e.type === "session.started" && d["ultracode"]) ultra.add(session);
  }
  const top = [...seconds].sort((a, b) => b[1] - a[1])[0];
  const inStages = [...seconds.values()].reduce((n, s) => n + s, 0);
  if (!top || inStages <= 0) return null;
  // "of" is the run's wall time, setup and the gaps between stages included; never less than the stages claim
  const stamps = events.flatMap((e) => [Date.parse(e.ts), e.type === "step" ? Date.parse(String(e.data["at"])) : NaN]).filter(Number.isFinite);
  const all = Math.max(inStages, stamps.length ? (Math.max(...stamps) - Math.min(...stamps)) / 1000 : 0);
  const name = stageRows([], [], []).rows.find((r) => r.key === top[0])!.name;
  const minutes = (s: number): string => (s / 60).toFixed(s < 60 ? 1 : 0);
  const usdAll = [...usd.values()].reduce((n, v) => n + v, 0);
  const money = costs > 0 && unpriced === 0 ? `, ${(usd.get(top[0]) ?? 0).toFixed(2)} of ${usdAll.toFixed(2)} dollars in the run's own sessions` : "";
  const own = [...firstBuild].some((id) => ultra.has(id)) ? " The first build started its own agents." : "";
  return `Longest part: ${name}, ${minutes(top[1])} min of ${minutes(all)} (${Math.round((top[1] / all) * 100)} percent)${money}.${own}`;
}
export const NO_MODEL_COST = "$0.00 (no model was used)";
/** What the run cost, in the words of the Cost row. */
export function costText(c: SummaryInput["cost"]): string {
  return c.usd != null ? `$${c.usd.toFixed(2)} (${c.provider}, ${c.tokens != null ? `${formatTokens(c.tokens)} tokens` : "tokens not measured"}${cacheText(c)}${c.note ? `; ${c.note}` : ""})`
    : c.measuredSessions && c.measuredSessions === c.totalSessions ? `$${(c.partialUsd ?? 0).toFixed(2)}`
    : c.measuredSessions ? `partial: $${(c.partialUsd ?? 0).toFixed(2)} for ${c.measuredSessions} of ${c.totalSessions ?? c.measuredSessions} sessions` : `not measured${c.note ? ` (${c.note})` : ""}`;
}
