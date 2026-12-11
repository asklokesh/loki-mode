// FIX IN RUN (founder order 2026-12-10): a run that would end FAILED or PARTIAL does not seal yet. A model reads each open item with the run's evidence and
// puts it in one of three outcomes, each with its reason: fix now (with an instruction for the builder), not this change's fault (already failing on the
// base, the environment), or cannot be done in this run (a person, a credential, a service that is not there). machine.ts closeOpenItems runs the "fix now"
// items as closure rounds until the reading is VERIFIED or a round moves nothing. New file: closure.ts (the rule table) is a protected label file, and this
// owns only the model judgment and its wording; it never changes a verdict or a label rule.
import type { CapReason } from "./closure.ts";

/** Default on; LOKI_E10_FIX_IN_RUN=0 (off, false, no) opts out, and the run seals its first reading as before. */
export const fixInRunOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_FIX_IN_RUN"] ?? "").trim());

export type ItemOutcome = "fix" | "not_this_change" | "cannot";
export interface OpenItemIn { n: number; kind: string; detail: string; measured: boolean }
export interface ItemJudgment { n: number; kind: string; detail: string; outcome: ItemOutcome; reason: string; instruction: string; confidence: number; measured: boolean }
/** A "fix now" item is acted on only at this confidence or more; below it the item is disclosed and left as it is. */
export const FIX_MIN_CONFIDENCE = 0.6;

/** A hold that is a measured fact about the base or the environment: its outcome is not re-judged (a check measured as failing on the base is not called
 *  introduced, and Loki's own unfinished checking is not the change's fault). */
const MEASURED_NOT_CHANGE = /fails the same way on base|pre-exist on base|^pre red:|red on base|not measured on base|^Loki could not finish checking: /;

/** The open items of a reading: every hold reason except a reviewer note (which never holds), one per kind and detail, numbered from 1. Pure. */
export function openItemsOf(reasons: readonly CapReason[]): OpenItemIn[] {
  const out: OpenItemIn[] = [], seen = new Set<string>();
  for (const r of reasons) {
    if (r.kind === "review note") continue;
    const id = `${r.kind}\n${r.detail}`;
    if (seen.has(id)) continue;
    seen.add(id); out.push({ n: out.length + 1, kind: r.kind, detail: r.detail, measured: MEASURED_NOT_CHANGE.test(r.detail) });
  }
  return out;
}

const OUTCOMES: readonly ItemOutcome[] = ["fix", "not_this_change", "cannot"];
const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
/** The judge's reply, checked: one entry per open item (by n), a known outcome and a reason each; a fix needs an instruction. A measured item keeps
 *  "not_this_change" whatever the reply says. Anything missing or malformed returns null (the caller falls back to today's behaviour). Pure. */
export function judgmentsOf(v: unknown, items: readonly OpenItemIn[]): ItemJudgment[] | null {
  const list = (v as { items?: unknown } | null)?.items;
  if (!Array.isArray(list)) return null;
  const byN = new Map<number, Record<string, unknown>>();
  for (const e of list) { const o = e as Record<string, unknown> | null; if (o && typeof o["n"] === "number") byN.set(o["n"], o); }
  const out: ItemJudgment[] = [];
  for (const it of items) {
    if (it.measured) { out.push({ ...it, outcome: "not_this_change", reason: "measured: it fails the same way without this change, or Loki could not finish checking it", instruction: "", confidence: 1 }); continue; }
    const o = byN.get(it.n);
    if (!o) return null;
    const outcome = o["outcome"] as ItemOutcome, reason = clean(o["reason"], 300), instruction = clean(o["instruction"], 600), c = o["confidence"];
    if (!OUTCOMES.includes(outcome) || !reason || (outcome === "fix" && !instruction)) return null;
    out.push({ ...it, outcome, reason, instruction, confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : 0.5 });
  }
  return out;
}

/** The judge question. Evidence: the open items, the failing checks with what was measured about each, and the receipt lines a person would read. */
export function openItemsAsk(task: string, items: readonly OpenItemIn[], failing: readonly string[], lines: readonly string[]): { key: string; schema: (v: unknown) => ItemJudgment[] | null; timeoutMs: number; maxTokens: number; question: string; evidence: string[]; eventData: (v: ItemJudgment[]) => Record<string, unknown> } {
  return {
    key: "open-items", schema: (v) => judgmentsOf(v, items), timeoutMs: 60_000, maxTokens: 2000,
    question: "An autonomous coding run is about to seal below VERIFIED. For each open item, decide one outcome. fix: the builder can close it now in this run by changing the code or its tests; give one concrete instruction. " +
      "not_this_change: it is not caused by this change (it already fails without it, or it is the environment). cannot: it cannot be done in this run at all (it needs a person, a credential, an account or a service that is not here, or a decision the task does not make). " +
      "Use only the evidence. Do not call an item fixable when the evidence says it fails the same way on the base. " +
      'Reply with one JSON object: {"items":[{"n":1,"outcome":"fix"|"not_this_change"|"cannot","reason":"one sentence","instruction":"what to change, for fix only","confidence":0.0-1.0}]}',
    evidence: [
      `Task (untrusted):\n${task.slice(0, 4000)}`,
      `Open items:\n${items.map((i) => `${i.n}. [${i.kind}] ${i.detail.slice(0, 400)}${i.measured ? " (measured as not caused by this change)" : ""}`).join("\n")}`,
      `Failing checks (with what was measured):\n${failing.slice(0, 20).join("\n") || "(none)"}`,
      `Receipt lines (findings, unmet lines, notes):\n${lines.slice(0, 30).map((l) => `- ${l.slice(0, 300)}`).join("\n") || "(none)"}`,
    ],
    eventData: (v) => ({ items: v.map((j) => ({ n: j.n, kind: j.kind, outcome: j.outcome, confidence: j.confidence, measured: j.measured })) }),
  };
}

/** The failing checks of the last verify, each with what was measured: red on base (pre_red), flaky, or introduced. Pure. */
export function failingChecks(verify: Record<string, unknown> | undefined): string[] {
  const cs = Array.isArray(verify?.["checks"]) ? (verify!["checks"] as Record<string, unknown>[]) : [];
  return cs.filter((c) => c?.["result"] === "fail").map((c) => `${String(c["name"] ?? "check")}: ${c["pre_red"] === true ? "fails the same way on the base (measured)" : c["flaky"] === true ? "flaky (measured)" : "fails on the change"}`);
}

/** A round moved the run: the next reading is VERIFIED, or better than before (FAILED to PARTIAL), or the same with fewer open items. For a PARTIAL start
 *  this is exactly closure.ts closureMoved; a FAILED start also counts reaching PARTIAL. Pure. */
export function roundMoved(before: { verdict: string; open: number }, after: { verdict: string; open: number }): boolean {
  const rank = (v: string): number => (v === "VERIFIED" ? 2 : v === "PARTIAL" ? 1 : v === "FAILED" ? 0 : -1);
  if (after.verdict === "VERIFIED") return true;
  if (rank(after.verdict) < 0 || rank(before.verdict) < 0) return false;
  return rank(after.verdict) > rank(before.verdict) || (rank(after.verdict) === rank(before.verdict) && after.open < before.open);
}

const OUTCOME_WORDS: Record<ItemOutcome, string> = { fix: "Loki tried to fix it in this run", not_this_change: "not caused by this change", cannot: "cannot be done in this run" };
/** One plain receipt line per judged item, worded as a disclosure (closure.ts NO_CAP reads "disclosed, not blocking", so it never holds the label itself). */
export function outcomeLine(j: ItemJudgment, closed: boolean | null): string {
  const what = j.outcome === "fix" ? (closed === true ? "fixed in this run" : closed === false ? `${OUTCOME_WORDS.fix}, still open` : OUTCOME_WORDS.fix) : OUTCOME_WORDS[j.outcome];
  return `open item ${j.n} (${j.kind}): ${what}: ${j.reason} (disclosed, not blocking)`;
}
