// FIX IN RUN (founder order 2026-12-10): a run that would end FAILED or NOT PROVEN does not seal yet. A model reads each open item with the run's evidence and
// puts it in one of three outcomes, each with its reason: fix now (with an instruction for the builder), not this change's fault (already failing on the
// base, the environment), or cannot be done in this run (a person, a credential, a service that is not there). machine.ts closeOpenItems runs the "fix now"
// items as closure rounds until the reading is VERIFIED or a round moves nothing. New file: closure.ts (the rule table) is a protected label file, and this
// owns only the model judgment and its wording; it never changes a verdict or a label rule.
import type { CapReason } from "./closure.ts";
import { type Cause, NO_MERGE_NOTE } from "./hold_labels.ts";
import type { ProofRerun } from "./proof_rerun.ts";

export type ItemOutcome = "fix" | "not_this_change" | "cannot";
/** `measured`: the cause is on record and it is not the change (the machine, Loki itself, or a person's choice), so no session is spent on it. */
export interface OpenItemIn { n: number; kind: string; detail: string; measured: boolean; cause: Cause }
export interface ItemJudgment { n: number; kind: string; detail: string; outcome: ItemOutcome; reason: string; instruction: string; confidence: number; measured: boolean; cause: Cause }

/** The open items of a reading: every hold reason except a reviewer note (which never holds), one per kind and detail, numbered from 1. Pure. */
export function openItemsOf(reasons: readonly CapReason[]): OpenItemIn[] {
  const out: OpenItemIn[] = [], seen = new Set<string>();
  for (const r of reasons) {
    if (r.kind === "review note") continue;
    const id = `${r.kind}\n${r.detail}`;
    if (seen.has(id)) continue;
    seen.add(id); out.push({ n: out.length + 1, kind: r.kind, detail: r.detail, measured: r.cause !== "change" || r.detail.startsWith(NO_MERGE_NOTE), cause: r.cause });
  }
  return out;
}

const NOT_CHANGE: Record<Cause, string> = { change: "the target moved while this run worked; the next start merges it in as its first task" /* the one measured item of the change (openItemsOf) */, environment: "what this check needs is not on this machine or did not start", loki: "Loki could not finish checking it", person: "it is a choice only a person can make" };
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
    if (it.measured) { out.push({ ...it, outcome: "not_this_change", reason: it.cause === "environment" && /\bbase\b/i.test(it.detail) ? "it came out the same without the change" : NOT_CHANGE[it.cause], instruction: "", confidence: 1 }); continue; }
    const o = byN.get(it.n);
    if (!o) return null;
    const outcome = o["outcome"] as ItemOutcome, reason = clean(o["reason"], 300), instruction = clean(o["instruction"], 600), c = o["confidence"];
    if (!OUTCOMES.includes(outcome) || !reason || (outcome === "fix" && !instruction)) return null;
    out.push({ ...it, outcome, reason, instruction, confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : 0.5 });
  }
  return out;
}

/** The judge question. Evidence: the open items, the failing checks with what was measured about each, and the receipt lines a person would read. */
export function openItemsAsk(task: string, items: readonly OpenItemIn[], ran: readonly string[], lines: readonly string[]): { key: string; schema: (v: unknown) => ItemJudgment[] | null; timeoutMs: number; maxTokens: number; question: string; evidence: string[]; eventData: (v: ItemJudgment[]) => Record<string, unknown> } {
  return {
    key: "open-items", schema: (v) => judgmentsOf(v, items), timeoutMs: 60_000, maxTokens: 2000,
    question: "An autonomous coding run is about to seal below VERIFIED. For each open item, decide one outcome. fix: the builder can close it now in this run by changing the code or its tests; give one concrete instruction. " +
      "not_this_change: it is not caused by this change (it already fails without it, or it is the environment). cannot: it cannot be done in this run at all (it needs a person, a credential, an account or a service that is not here, or a decision the task does not make). " +
      "Use only the evidence. Do not call an item fixable when the evidence says it fails the same way on the base. " +
      'Reply with one JSON object: {"items":[{"n":1,"outcome":"fix"|"not_this_change"|"cannot","reason":"one sentence","instruction":"what to change, for fix only","confidence":0.0-1.0}]}',
    evidence: [
      `Task (untrusted):\n${task.slice(0, 4000)}`,
      `Open items:\n${items.map((i) => `${i.n}. [${i.kind}] ${i.detail.slice(0, 400)}${i.measured ? " (measured as not caused by this change)" : ""}`).join("\n")}`,
      `What Loki ran and what came out:\n${ran.slice(0, 20).join("\n") || "(nothing that did not pass)"}`,
      `Receipt lines (findings, unmet lines, notes):\n${lines.slice(0, 30).map((l) => `- ${l.slice(0, 300)}`).join("\n") || "(none)"}`,
    ],
    eventData: (v) => ({ read: ran.slice(0, 20).map((l) => l.split("\n")[0]!.slice(0, 160)), items: v.map((j) => ({ n: j.n, kind: j.kind, outcome: j.outcome, confidence: j.confidence, measured: j.measured })) }),
  };
}

/** The evidence behind the open items: each check that did not pass with its measured base result, its failing tests, its first error or the reason it did not
 *  run, then each step of the proof that failed in Loki's own run. Pure. */
export function checkEvidence(verify: Record<string, unknown> | undefined, proof: Pick<ProofRerun, "lines"> | null = null): string[] {
  const cs = (Array.isArray(verify?.["checks"]) ? verify!["checks"] : []) as Record<string, unknown>[], pre = new Set((Array.isArray(verify?.["pre_red_checks"]) ? verify!["pre_red_checks"] : []) as string[]);
  const text = (v: unknown): string => (typeof v === "string" && v ? `\n  ${v.slice(0, 400)}` : ""), ids = (v: unknown): string => (Array.isArray(v) && v.length ? `\n  failing: ${v.slice(0, 5).join("; ")}${v.length > 5 ? ` and ${v.length - 5} more` : ""}` : "");
  return [...cs.filter((c) => c?.["result"] !== "pass").map((c) => { const n = String(c["name"] ?? "check"); return `${n}: ${c["result"] === "fail" ? (pre.has(n) ? "fails the same way on the base (measured)" : "fails on the change") : c["result"] === "flaky" ? "failed once, then passed (measured)" : "did not run"}${ids(c["ids"])}${text(c["first_error"])}${text(c["reason"])}`; }),
    ...Object.entries(proof?.lines ?? {}).filter(([, l]) => l.failed > 0).map(([n, l]) => `proof, requirement ${n}: ${l.failed} step(s) failed in Loki's own run${text(l.first_failed)}`)];
}

const OUTCOME_WORDS: Record<ItemOutcome, string> = { fix: "Loki tried to fix it in this run", not_this_change: "not caused by this change", cannot: "cannot be done in this run" };
/** One plain receipt line per judged item, worded as a disclosure (closure.ts NO_CAP reads "disclosed, not blocking", so it never holds the label itself). */
export function outcomeLine(j: ItemJudgment, closed: boolean | null): string {
  const what = j.outcome === "fix" ? (closed === true ? "fixed in this run" : closed === false ? `${OUTCOME_WORDS.fix}, still open` : OUTCOME_WORDS.fix) : OUTCOME_WORDS[j.outcome];
  return `open item ${j.n} (${j.kind}): ${what}: ${j.reason} (disclosed, not blocking)`;
}
