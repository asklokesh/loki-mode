// E-13: live stage lines, the 60s heartbeat line, and the end of a run (endOfRun). Pure formatting: callers feed in already-folded numbers (events.ts fold(), section 5), this module never reads events.jsonl itself. Null is never rendered as 0 (section 5, section 10): a missing cost reads "not measured", a partially-priced run reads "partial: $X for N of M sessions" (E-69), and a priced-but-zero-usage session is never shown as a real $0.00.
import type { EventEnvelope, Verdict } from "./types.ts";
import { clipWords, collapseNotProven, formatClock, formatDuration, formatTokens, shortenNameList } from "../util/term_width.ts"; import { plainHold } from "./hold_labels.ts";
export { formatClock, formatDuration, formatTokens }; // one owner: util/term_width.ts
import { redactSecrets } from "../util/redact.ts"; import { fatalReason } from "../runner/retry_class.ts";
import { conflictReasonOf, summaryCost } from "./events.ts"; import { fourLines, holdsNothingLines, holdsNothingText, itemLine, leftLine, type DisplayLabel, type RunResult } from "./hold_labels.ts"; import { flagsFirst, LOKI_OWN_LEAD, ownReason, reviewerFlagsSuffix, couldNotRunSuffix } from "./closure.ts"; import { isBlockingFail } from "../util/failure_memory.ts";
const NAME_WIDTH = 12; // fits "implement" + padding to align the next column
const STATUS_WIDTH = 8; // E-44: "skipped" plus one separating space (7 ran it into the duration)
const LABEL_WIDTH = 12; // fits "NOT PROVEN:" + one space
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
export type Outcome = "VERIFIED" | "ALREADY_SATISFIED" | "BUDGET_STOP" | "BLOCKED" | "STALLED" | "PARTIAL" | "FAILED" | "CANCELLED";
export const EXIT: Record<Outcome, number> = { VERIFIED: 0, ALREADY_SATISFIED: 0, FAILED: 1, PARTIAL: 6, BUDGET_STOP: 3, BLOCKED: 4, STALLED: 5, CANCELLED: 130 }; // CANCELLED: SIGINT/SIGTERM during a run, distinct from FAILED (docs/cost-controls.md)
export const exitCodeOf = (o: Outcome, env: NodeJS.ProcessEnv = process.env): number => env.LOKI_DURABLE_STATE === "1" && o !== "CANCELLED" && EXIT[o] !== 0 ? 20 : EXIT[o]; // LOKI_DURABLE_STATE=1: deterministic failures exit 20 like the legacy runner (docs/exit-codes.md); a signal cancel stays retryable
export function outcomeOf(verdict: Verdict, capHit: boolean, stop: string | null, tampered = false, sealed = false): Outcome {
  if (tampered) return "FAILED"; // a run whose event log was modified is never VERIFIED, whatever the receipt says
  if (verdict === "VERIFIED" || verdict === "ALREADY_SATISFIED") return verdict;
  return capHit && !sealed ? "BUDGET_STOP" : verdict === "SPEC_CONFLICT" ? "BLOCKED" : stop === "stalled" ? "STALLED" : verdict === "PARTIAL" ? "PARTIAL" : "FAILED"; // FC-21 (d): the Outcome line names the receipt verdict; BUDGET_STOP/STALLED/BLOCKED stay the explicit stop reasons
}
/** The outcome a result ends with. `raw` is what the receipt and the stop reason say; what the result itself found goes before it: work that was there already,
 *  and a label something after the receipt took down (a conflict, a scan that did not finish). */
export const shownOutcome = (r: RunResult, raw: Outcome): Outcome => r.label === "ALREADY_SATISFIED" ? r.label : raw === "VERIFIED" && r.label !== "VERIFIED" ? "PARTIAL" : raw;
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
export function reasonOf(ev: EventEnvelope[], tampered: boolean, stop: string | null, outcome: Outcome): string | undefined { // A-130: one-line cause, first match wins
  const done = (s: string) => ev.findLast((e) => e.type === "stage.completed" && e.stage === s)?.data, v = done("verify"), checks = (v?.checks ?? []) as { name: string; result: string; first_error?: string; anchor?: string }[], pre = (v?.pre_red_checks ?? []) as string[], bad = checks.find((c) => isBlockingFail(c, pre) && (c as { owner?: string }).owner !== "harness"); const authCause = stop === "fatal:auth" ? String(ev.findLast((e) => e.type === "session.ended" && typeof e.data?.provider_error === "string" && e.data.provider_error !== "")?.data.provider_error ?? "") : ""; // FC-LINT-PRE-RED: a check excused as failing on base is never the reason
  const waits = usageWaitsOf(ev), paused = outcome === "CANCELLED" && usageLimitOfRun(ev) !== null;
  const r0 = EXIT[outcome] === 0 ? "" : tampered ? "event log modified outside the engine" : paused ? usagePauseLine(usageLimitOfRun(ev)!, waits) : outcome === "CANCELLED" ? `cancelled by signal; usage recorded so far is kept; next loki start offers to ${ev.some((e) => e.type === "stage.completed" && e.stage === "intake") ? "resume it (settled stages are kept) or start fresh" : "start fresh"} (any work is on loki/${ev[0]?.run ?? "<id>"})` : stop?.startsWith("fatal:") ? fatalReason(ev, stop, authCause) : outcome === "BLOCKED" ? `spec conflict: ${conflictReasonOf(ev) ?? "see the receipt"}` : stop === "stalled" ? "stalled: a fix round left the same failures" : bad ? `${bad.name} failed${bad.first_error ? `: ${bad.first_error}` : ""}${bad.anchor ? ` (at ${bad.anchor})` : ""}` : (ev.some((e) => e.type === "cap.hit") ? "cost/time cap reached" : undefined) ?? ownReason(ev.find((e) => e.type === "stage.failed")?.stage, ev.find((e) => e.type === "stage.failed")?.data.reason) ?? (v && !checks.length ? "no tests to run" : stop ?? (ev.some((e) => e.type === "receipt.sealed") ? "" : `${LOKI_OWN_LEAD}engine ended before sealing a receipt`)); // RW-03: a cause of Loki's own (a checking or delivery stage failed, a stage's time limit, no receipt) says so, never reads as the change failing
  const note = paused || tampered ? "" : usageWaitNote(waits), r = note ? (r0 ? `${r0} (it ${note})` : note) : r0; // USAGE-WAIT: a run that waited and went on says so, VERIFIED included
  return plainLine(r, paused ? 360 : note ? 280 : 200) || undefined; // USAGE-LIMIT: room for the provider's line, why it stopped waiting and the resume hint
}
/** One printable line from a value that may carry attacker-controlled text (a run id, a log event type): control characters (C0, C1, bidi, zero-width, separators), so terminal escapes, become spaces, secrets are redacted, the length is capped. */
export const plainLine = (v: unknown, max = 200): string => clipWords(redactSecrets(String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u061c\u180e\ufeff]+/g, " ").trim()), max);
export type IntakePhases = Record<string, { ms: number; cached?: boolean } | { skipped: string }>; // intake stage data `intake_timing`: a phase that did not run is skipped, never 0 ms
export interface PreModelTiming { span_s: number; stages: Record<string, number>; intake_phases?: IntakePhases } // D61-1: startMs to first session.started, self-time per stage ("setup" = none open); sums to span_s
export function preModelTiming(events: EventEnvelope[], startMs: number): PreModelTiming | null {
  const cut = events.find((e) => e.type === "session.started"); if (!cut) return null;
  const cutMs = Math.max(startMs, Date.parse(cut.ts)), stages: Record<string, number> = {}, open: string[] = []; let prev = startMs;
  const charge = (at: number): void => { const n = open.at(-1) ?? "setup"; stages[n] = (stages[n] ?? 0) + (at - prev) / 1000; prev = at; };
  for (const e of events.slice(0, events.indexOf(cut))) { charge(Math.min(Math.max(Date.parse(e.ts), prev), cutMs)); if (e.type === "stage.started" && e.stage) open.push(e.stage); else if (/^stage\.(completed|failed|skipped)$/.test(e.type)) { const i = open.lastIndexOf(String(e.stage)); if (i >= 0) open.splice(i, 1); } }
  charge(cutMs); const ph = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data?.["intake_timing"]; return { span_s: (cutMs - startMs) / 1000, stages, ...(ph && typeof ph === "object" ? { intake_phases: ph as IntakePhases } : {}) };
}
const phasesNote = (t: PreModelTiming): string => t.intake_phases ? ` [intake: ${Object.entries(t.intake_phases).map(([k, v]) => `${k} ${"ms" in v ? `${(v.ms / 1000).toFixed(1)}s${v.cached ? " cached" : ""}` : "skipped"}`).join(", ")}]` : "";
export const formatPreModelLine = (t: PreModelTiming | null, env: NodeJS.ProcessEnv = process.env): string => env.LOKI_SPEED === "0" || !t ? "" : `pre-model ${t.span_s.toFixed(1)}s (${Object.entries(t.stages).filter(([, v]) => v >= 0.05).map(([k, v]) => `${k} ${v.toFixed(1)}s`).join(", ")})${phasesNote(t)}\n`; // flag off: byte-identical output
export interface SummaryInput {
  pr: { url: string; draft: boolean; draftReason?: string | null } | null;
  /** DELIVER-ENG B: the pull request was due and could not be opened (prFailureOf). The PR line then says where the work is, why, and the command
   *  that publishes it; the "PR not opened" note is not listed again with the items. Absent or null: "PR: none" as before. */
  prFailed?: PrFailure | null;
  verdict: Verdict;
  /** A-110: the one name printed on the Outcome line; absent falls back to the receipt verdict. */
  outcome?: Outcome;
  reason?: string; receipt?: { sha: string | null; signed: boolean | null; tampered?: boolean }; // A-130: UNSIGNED/UNCHECKED always shown
  /** Deferred/missing checks (section 9); rendered comma-joined. */
  notProven: string[];
  /** Flaky tests (section 9); rendered as a separate "; flaky ..." clause. */
  flaky: string[];
  /** The kinds seal recorded as holding the label (receipt.sealed held_by, heldByKindsOf): those NOT PROVEN items print first, one per line. */
  heldByKinds?: string[];
  /** #760 F2: the display label (hold_labels.ts displayLabel). Set only for a receipt verdict of PARTIAL: then the Outcome line shows it with its reason,
   *  each holding item follows on its own line, and what holds nothing is one count line. Absent: the summary is as before. */
  display?: DisplayLabel | null;
  /** #765: "Merges into main: yes" (util/base_guard.ts mergeResultLine), printed on its own line right under the PR line. Absent prints nothing. */
  merges?: string | null;
  /** RELEASE A: what the run assumed, as util/run_summary.ts assumedSection renders it for the terminal (a few lines, then where the rest are). Absent prints nothing. */
  assumed?: string | null;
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
    totalSessions?: number; stageShares?: string | null; /* TEN-COST-28: stageShareText line, printed as Spend */ capUsd?: number; // Q17-02: run cap USD when set; the measured Cost line adds "N% of cap $X"
  };
  wallS: number; // no model tier line: the summary reports Loki's own cost only, never a model comparison (the receipt keeps the model)
  stages: { label: string; seconds: number }[]; firstSealed?: boolean; // TEN-UX-11: first sealed PR in repo (METRICS row 14); only literal true marks Time
}
/** The one wording for a cost known for some sessions only (E-69): shared by the receipt and the split rows, so a partial figure never reads NOT RECORDED. */
export const partialCostText = (usd: number, measured: number, total: number, digits = 4): string => `partial: $${usd.toFixed(digits)} for ${measured} of ${total} sessions`;
export function labelCol(text: string): string { return `${text}:`.padEnd(LABEL_WIDTH); }
/** The kinds a sealed run's label is held by (receipt.sealed held_by), for notProvenForDisplay; [] when none was recorded. */
export const heldByKindsOf = (events: readonly EventEnvelope[]): string[] => { const h = events.findLast((e) => e.type === "receipt.sealed")?.data.held_by; return Array.isArray(h) ? h.map((x) => String((x as { kind?: unknown } | null)?.kind ?? "")).filter(Boolean) : []; };
/** NOT PROVEN for a person (the terminal summary, the issue comment): reviewer flags first, then split into the items that hold the label (hold_labels.ts
 *  plainHold, the dashboard's own reading) and the rest, each in its recorded order. Lines are cleaned and a list of code names keeps 5 (shortenNameList).
 *  Display only: receipt.json keeps every line in full and nothing here reads or moves a label. */
export function notProvenForDisplay(notProven: readonly string[], verdict: string | null, heldByKinds: readonly string[] = []): { holding: string[]; rest: string[] } {
  const holding: string[] = [], rest: string[] = [];
  for (const n of collapseNotProven(flagsFirst(notProven)).map((l) => shortenNameList(l.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim()))) (plainHold(n, { verdict, heldByKinds }).holds === "yes" ? holding : rest).push(n);
  return { holding, rest };
}
/** The stderr line of a FAILED run with no pull request. When the summary prints NOT PROVEN (listShown) the list is said once, there; under --json or
 *  --quiet this line is the only place, so it carries the reason. */
export const failedNoPrLine = (runId: string, reason: string, listShown: boolean): string => `engine10: run ${runId} ended FAILED with no PR${listShown ? " (NOT PROVEN below says why)" : `: ${reason}`}`;
const REVIEWER_NOTE_LINE = /^reviewer note|^cross-review note/i; // a reviewer note that holds nothing (xreview.ts disclosureLines); a flag or block line is never one
const HOLD_LINES = 5; // the D48 default output stays short: at most this many holding items get a line of their own
const ALSO_ITEMS = 5; // the "also:" line under them names at most this many, then a count
function cacheText(c: SummaryInput["cost"]): string {
  if (c.cacheReadTokens === undefined && c.cacheSavedUsd === undefined) return "";
  return c.cacheReadTokens == null || c.cacheSavedUsd == null ? "; cache not measured" : `; cache read ${formatTokens(c.cacheReadTokens)} tokens, saved $${c.cacheSavedUsd.toFixed(2)}`;
}
/** DELIVER-ENG B: a pull request that was due and not opened: the run's branch, why (the push script's own words, its wrapper prefixes cut), and
 *  the command that publishes the finished run without building it again (util/run_outputs.ts publishFinished, reached by loki start --resume). */
export interface PrFailure { kind: "failed" | "moved" | "policy" | "policy check" | "secret"; branch: string; why: string; publish: string | null /* null: a second try would meet the same refusal (publishableNote) */ }
export const PR_NOT_OPENED = "PR not opened: ";
/** True for a "PR not opened" note a publish can fix (the push or the pull request call failed): never a policy deny, a moved draft (continue:) or a
 *  refused stacked base, which a second try meets again. The one rule for the publish hint and for util/run_outputs.ts publishFinished. */
export const publishableNote = (n: unknown): n is string => typeof n === "string" && n.startsWith(PR_NOT_OPENED) && !/^PR not opened: (policy denied|continue: )/.test(n);
export function prFailureOf(notProven: readonly string[], runId: string): PrFailure | null {
  const no = notProven.find((n) => typeof n === "string" && n.startsWith("not pushed: ")); if (no) return { kind: "secret", branch: `loki/${runId}`, why: no.slice("not pushed: ".length), publish: null }; // a secret match (seal.ts secretPushLine): its own words name the place and the command
  const l = notProven.find((n) => typeof n === "string" && n.startsWith(PR_NOT_OPENED)); if (!l) return null;
  const why = l.slice(PR_NOT_OPENED.length).replace(/^engine10-push(?:-gitlab)?\.sh push-(?:pr|mr) failed \(exit \d+\): /, "").replace(/^engine10-push(?:-gitlab)?: /, "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return { kind: /^policy denied\b/.test(why) ? (/fail-closed/.test(why) ? "policy check" : "policy") : why.startsWith("continue: ") ? "moved" : "failed", branch: `loki/${runId}`, why: why || "the push script gave no reason", publish: publishableNote(l) ? `loki start --resume ${runId}` : null };
}
/** THE end of a run on the terminal: the label, the four lines (each open item on a line of its own), the pull request, what it cost and where the rest is.
 *  The supervisor prints this and nothing else. cost: a caller's own cost words (a partly measured run). more: the file that holds the details. */
export function endOfRun(r: RunResult, o: { draft?: boolean; cost?: string; more?: string | null; dashboard?: string | null } = {}): string[] {
  const row = (name: string, text: string): string => `${labelCol(name)}${plainLine(text, 600)}`, pad = " ".repeat(LABEL_WIDTH);
  return [row("Outcome", r.label), ...fourLines(r).flatMap(([name, text]) => [row(name, text), ...(name === "Left" && r.left.length > 1 ? [...r.left.slice(0, HOLD_LINES).map((i) => `${pad}${plainLine(leftLine(i), 300)}`), ...(r.left.length > HOLD_LINES ? [`${pad}and ${r.left.length - HOLD_LINES} more`] : [])] : [])]),
    ...(r.pr_url ? [`${row("PR", r.pr_url)}${o.draft ? " (draft)" : ""}`] : []), row("Cost", o.cost ?? (r.cost_usd === null ? "not measured" : `$${r.cost_usd.toFixed(2)}`)), ...(o.dashboard ? [row("Dashboard", o.dashboard)] : []), ...(o.more ? [row("Details", o.more)] : [])];
}
/** What the run cost, in the words of the Cost row. */
export function costText(c: SummaryInput["cost"]): string {
  return c.usd != null ? `$${c.usd.toFixed(2)} (${c.provider}, ${c.tokens != null ? `${formatTokens(c.tokens)} tokens` : "tokens not measured"}${cacheText(c)}${c.note ? `; ${c.note}` : ""}${c.capUsd ? `; ${Math.round((c.usd / c.capUsd) * 100)}% of cap $${c.capUsd.toFixed(2)}` : ""})`
    : c.measuredSessions ? `partial: $${(c.partialUsd ?? 0).toFixed(2)} for ${c.measuredSessions} of ${c.totalSessions ?? c.measuredSessions} sessions` : `not measured${c.note ? ` (${c.note})` : ""}`;
}
/** The run in full, for --verbose (details: without the rows endOfRun prints). Joined by "\n", no trailing newline. */
export function formatSummary(input: SummaryInput, details = false): string {
  const pf = input.pr ? null : input.prFailed ?? null, pad1 = " ".repeat(LABEL_WIDTH);
  if (pf) input = { ...input, notProven: input.notProven.filter((n) => !n.startsWith(PR_NOT_OPENED) && !n.startsWith("not pushed: ")) }; // said once, on the PR line; never one of the items
  const prLine = input.pr
    ? `${labelCol("PR")}${input.pr.url}${input.pr.draft ? (input.pr.draftReason ? ` (draft: ${input.pr.draftReason})` : " (draft)") : ""}` // #760 (b): never "(draft: draft)"
    : pf ? [`${labelCol("PR")}not opened; the work is safe on branch ${pf.branch}`, `${pad1}why: ${clipWords(pf.why, 300)}`, ...(pf.publish ? [`${pad1}publish it: ${pf.publish}`] : [])].join("\n")
    : `${labelCol("PR")}none`;
  const dl = input.verdict === "PARTIAL" && input.display ? input.display : null, pad0 = " ".repeat(LABEL_WIDTH);
  const verdictLine = dl ? `${labelCol("Outcome")}${dl.label}${dl.reason ? ` (${dl.reason})` : ""}` : `${labelCol("Outcome")}${input.outcome ?? input.verdict}${reviewerFlagsSuffix(input.notProven)}${couldNotRunSuffix(input.notProven)}`; // RW-03: the reviewer's open findings are counted beside the label; the label rule is unchanged
  const r = input.receipt;
  const receiptLine = r ? [`${labelCol("Receipt")}${r.tampered ? "TAMPERED (event log modified; receipt not trustworthy)" : r.sha ? `sha256:${r.sha}${r.signed === false ? " (UNSIGNED)" : r.signed === null ? " (UNCHECKED)" : ""}` : "none (UNCHECKED)"}`] : [];
  const np = notProvenForDisplay(input.notProven, input.verdict, input.heldByKinds), flaky = input.flaky.length > 8 ? `flaky ${input.flaky.length} tests (listed in receipt.json)` : input.flaky.length ? `flaky ${input.flaky.join(", ")}` : "";
  const notes = input.verdict === "FAILED" ? np.rest.filter((l) => REVIEWER_NOTE_LINE.test(l)) : []; // #760: a FAILED run counts its reviewer notes instead of listing them
  if (notes.length) np.rest = np.rest.filter((l) => !notes.includes(l));
  const restText = np.rest.join(", ") || (np.holding.length === 0 && input.receipt && !input.receipt.sha ? "everything (no receipt sealed)" : "");
  const restBody = [restText, flaky].filter(Boolean).join("; "); // FC-OUTCOME-FLOOD; an empty list prints no line
  // Printed once: with no item holding the label (a VERIFIED run) the one comma-joined line it always was; otherwise each holding item on its own line
  // (at most HOLD_LINES, then a count), and everything else on one "also:" line under them.
  const pad = " ".repeat(LABEL_WIDTH), held = np.holding.length > HOLD_LINES ? [...np.holding.slice(0, HOLD_LINES), `and ${np.holding.length - HOLD_LINES} more that hold the label (listed in receipt.json)`] : np.holding;
  const alsoText = np.rest.length > ALSO_ITEMS ? `${np.rest.slice(0, ALSO_ITEMS).join(", ")} and ${np.rest.length - ALSO_ITEMS} more; see the receipt or the dashboard` : np.rest.join(", "), alsoBody = [alsoText, flaky].filter(Boolean).join("; ");
  const notesText = notes.length ? `${notes.length} reviewer note${notes.length === 1 ? "" : "s"}: see .loki/review/HANDOFF.md` : "";
  const alsoBody2 = [alsoBody, notesText].filter(Boolean).join("; "), restBody2 = [restBody, notesText].filter(Boolean).join("; ");
  const dlLines = dl ? [...dl.items.slice(0, HOLD_LINES).map((i) => `${pad0}${itemLine(i)}`), ...(dl.items.length > HOLD_LINES ? [`${pad0}and ${dl.items.length - HOLD_LINES} more (listed in .loki/review/HANDOFF.md)`] : []),
    ...((t) => (t ? [`${pad0}${t} hold nothing: see .loki/review/HANDOFF.md`] : []))(holdsNothingText(holdsNothingLines(dl, input.flaky)))] : []; // #765: the same list the Control Plane counts
  const npLines = dl ? [] : held.length > 0 ? [...held.map((l, i) => `${i === 0 ? labelCol("NOT PROVEN") : pad}${l}`), ...(alsoBody2 ? [`${pad}also: ${alsoBody2}`] : [])]
    : restBody2 ? [`${labelCol("NOT PROVEN")}${restBody2}`] : [];
  const stagesStr = input.stages.map((s) => `${s.label} ${formatDuration(s.seconds)}`).join(", ") + ((slow) => (slow ? `; slowest: ${slow.label} ${Math.min(100, Math.round((slow.seconds / input.wallS) * 100))}%` : ""))(input.wallS > 0 ? input.stages.filter((s) => s.seconds > 0).reduce<{ label: string; seconds: number } | null>((a, s) => (a && a.seconds >= s.seconds ? a : s), null) : null); // TEN-SPEED-03: slowest stage share of wall; needs real durations and wall
  const timeLine = `${labelCol("Time")}${formatDuration(input.wallS)} (${stagesStr})${input.firstSealed === true ? " - first sealed PR in this repo" : ""}`;
  return [...(details ? [] : [verdictLine, ...dlLines]), ...(input.reason ? [`${labelCol("Reason")}${input.reason}`] : []), ...(details ? [] : [prLine]), ...(input.merges ? [plainLine(input.merges, 120)] : []), ...receiptLine, ...npLines, ...(input.assumed ? input.assumed.split("\n") : []), ...(details ? [] : [`${labelCol("Cost")}${costText(input.cost)}`]), ...(input.cost.stageShares ? [`${labelCol("Spend")}${input.cost.stageShares}`] : []), timeLine].join("\n");
}
