// The engine's four lines and the measured numbers of a finished run, for the Hub. New file: no file owns turning a stored run (its events and receipt) into the lines the engine words.
// Nothing here words a result: runResultOf builds it from what the run stored, fourLines and LABELS say it, and the Hub shows those words as they are.
import { and, eq } from "drizzle-orm";
import { fourLines, HOLD_LABELS, labelOf, leftLines, NO_RERUN_NEXT, plainHold, runResultOf, WORDS_PR_NEXT } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import type { Db } from "../db/migrate.ts";
import { prState, runs } from "../db/schema.ts";
import { readResult } from "./integrity.ts";
import { readRunJson, runDirFor } from "./diffstat.ts";
import { wordsFolder } from "./repos.ts";
import { loadEvents, loweredFacts } from "./runs.ts";

export type Who = "you" | "loki" | "nobody";
export interface ResultLines {
  label: string;
  /** whether this Hub checked the signature of the run's record */ sig: "checked" | "not_checked";
  done: string; left: string; /** the engine's own line when left was put in plain words, else null */ left_raw: string | null; who: Who; next: string;
  command: string | null;
  left_items: { id: string; what: string; question: string | null; raw: string }[];
  left_count: number;
  can_rerun: boolean;
  ended: "finished" | "stopped" | "not_started" | "unfinished";
  /** one row per number the work was asked to reach, from the run's receipt */ numbers: NumberRow[];
  numbers_worse: string[];
}
export type NumberVerdict = "met" | "within_spread" | "not_met" | "not_measured";
export interface NumberRow { asked: string; before: string; after: string; verdict: NumberVerdict; said: string }

const NOT_MEASURED = "not measured";
const NO_AFTER_SAY = "not measured: the record holds no value after the change";
const NO_SAID_SAY = "not measured: the record holds no sentence for this number";
const VERDICTS: readonly NumberVerdict[] = ["met", "within_spread", "not_met", "not_measured"];

// the receipt's words come from a session's script: one plain line, never more
const text = (x: unknown): string => typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim() : "";
const midOf = (x: unknown): number | null => {
  const mid = x && typeof x === "object" ? (x as { mid?: unknown }).mid : null;
  return typeof mid === "number" && Number.isFinite(mid) ? mid : null;
};
const side = (mid: number | null, unit: string): string => mid === null ? NOT_MEASURED : `${Math.round(mid * 100) / 100}${unit ? ` ${unit}` : ""}`;

/** The numbers of a receipt as the Hub shows them. Nothing is computed: a row can only be read down to not measured, never up to met. Never throws. */
export function numbersOf(receipt: Record<string, unknown> | null): { numbers: NumberRow[]; numbers_worse: string[] } {
  const gauges = Array.isArray(receipt?.gauges) ? receipt.gauges as unknown[] : [];
  const worse = Array.isArray(receipt?.gauges_worse) ? receipt.gauges_worse as unknown[] : [];
  const numbers: NumberRow[] = [];
  for (const entry of gauges) {
    if (!entry || typeof entry !== "object") continue;
    const g = entry as Record<string, unknown>;
    const unit = text(g.unit), after = midOf(g.after);
    let verdict = VERDICTS.find((v) => v === g.verdict) ?? "not_measured";
    let said = text(g.said) || NO_SAID_SAY;
    if (verdict !== "not_measured" && after === null) {
      verdict = "not_measured";
      said = NO_AFTER_SAY;
    }
    numbers.push({ asked: text(g.asked), before: side(midOf(g.before), unit), after: side(after, unit), verdict, said });
  }
  return { numbers, numbers_worse: worse.map(text).filter(Boolean) };
}

const CACHE_MAX = 500;
const cache = new Map<string, ResultLines>();
// lines made without the run's files are used this long only, so a copy that arrives later shows
const NO_FILES_TTL_MS = 60_000;
const madeWithout = new Map<string, number>();

/** The four lines of a run that has ended; null for a run that has not (or one this Hub does not know). Cached per run, end time and what the Hub found out about its record.
 *  pr: the state of the pull request of the piece of work when the caller read it; without it, the state of the run's own. */
export function resultLines(db: Db, source: string, run: string, pr?: string | null): ResultLines | null {
  const row = db.select({ endedAt: runs.endedAt, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, sigChecked: runs.sigChecked, reread: runs.reread, prUrl: runs.prUrl }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (!row?.endedAt) return null;
  const state = pr !== undefined ? pr : row.prUrl ? db.select({ state: prState.state }).from(prState).where(eq(prState.prUrl, row.prUrl)).get()?.state ?? null : null;
  const tampered = row.tampered === 1, attested = row.attested === 1, checked = row.sigChecked === 1;
  const verdict = String(readResult({ verdict: row.verdict, tampered, attested, sig_checked: checked }).word ?? "");
  const key = `${source}/${run}/${row.endedAt}/${row.tampered}${row.attested}${row.sigChecked}${row.reread ?? "?"}`, hit = cache.get(key);
  const shown = (l: ResultLines): ResultLines => { const x = afterPr(l, verdict, state); return x.can_rerun && noNewStart(db, source, run, state) ? { ...x, can_rerun: false } : x; }; // never offered where it would open a second pull request
  if (hit && Date.now() - (madeWithout.get(key) ?? Date.now()) < NO_FILES_TTL_MS) return shown(hit);
  let lines: ResultLines, noFiles = false;
  try {
    const dir = runDirFor(db, source, run);
    noFiles = !dir;
    const receipt = dir ? readRunJson(dir.runDir, "receipt.json") : null;
    const nums = numbersOf(receipt);
    const mergeState = dir ? readRunJson(dir.runDir, "merge-state.json") : null;
    // the engine knows a changed log by its own event; the Hub found the change by reading the log, so it says so the same way
    const events = [...loadEvents(db, source, run), ...(tampered ? [{ type: "tamper.detected", data: {} }] : [])];
    const r = runResultOf({ runId: run, events: events as never, receipt, mergeState, ...(row.reread && !receipt ? { facts: loweredFacts(row.reread) } : {}), ...(dir?.repoReal ? { repoDir: dir.repoReal } : {}) });
    const four = new Map(fourLines(r)), command = r.next.command;
    // a run a person stopped goes on when it is started again, though the engine says the turn is theirs; one stopped by a limit needs a new limit first
    const goesOn = r.ended === "stopped" && !!command && command.startsWith("loki start") && !command.includes("<");
    // one thing left that the hold table knows is said in the table's plain sentence; the engine's own line stays in left_raw
    const only = r.left.length === 1 && HOLD_LABELS.some((h) => h.kinds.includes(r.left[0]!.kind)) ? r.left[0]! : null;
    const engineLeft = four.get("Left") ?? "", plainLeft = only ? plainHold(only.raw, { verdict: r.label, heldByKinds: [] }).plain : null;
    lines = {
      label: labelOf(r.label).words, sig: checked ? "checked" : "not_checked", done: four.get("Done") ?? "", left: plainLeft ?? engineLeft, left_raw: plainLeft ? engineLeft : null, who: r.who, next: r.next.say, command,
      left_items: leftLines(r.left).slice(0, 5).map(({ n: _n, ...line }) => line), left_count: r.left.length,
      can_rerun: !tampered && ((r.who === "loki" && r.next.say !== NO_RERUN_NEXT) || goesOn), ended: r.ended,
      ...nums,
    };
  } catch { return null; }
  if (tampered) lines = { ...lines, label: "TAMPERED", who: "you", numbers: [], numbers_worse: [] };
  else if (verdict === "UNVERIFIED") lines = { ...lines, label: "UNVERIFIED", done: "the run says it is done, but its record is not signed", left: "a signed record of the run", left_raw: null, who: "you", next: "Do not merge it on this record alone: check the change yourself, or start the work again", command: null, can_rerun: false, numbers: [], numbers_worse: [] };
  else if (/^(VERIFIED|ALREADY_SATISFIED) \(/.test(verdict)) lines = { ...lines, done: `${lines.done}; this Hub holds no key to check the signature` };
  if (cache.size >= CACHE_MAX) { const oldest = cache.keys().next().value as string; cache.delete(oldest); madeWithout.delete(oldest); }
  cache.set(key, lines);
  if (noFiles) madeWithout.set(key, Date.now()); else madeWithout.delete(key);
  return shown(lines);
}

/** The lines are the run's own, written before a person merged or closed its pull request: after that nobody has anything to do. A record that does not hold and a question stay as they are. */
function afterPr(lines: ResultLines, verdict: string, state: string | null): ResultLines {
  if ((state !== "merged" && state !== "closed") || /^(TAMPERED|UNVERIFIED|SPEC_CONFLICT)/.test(verdict)) return lines;
  const next = state === "merged" ? "Nothing to do: the pull request was merged" : "Nothing to do: the pull request was closed without a merge";
  return { ...lines, who: "nobody", next, command: null, can_rerun: state === "closed" && lines.can_rerun };
}

/** Why this Hub does not start this run again, or null when it may: it was started from words, it has ended, its pull request is not merged or closed, and this machine
 *  has no record of it, so a start here would begin from nothing and open a second one. On the machine it ran on it goes on with that pull request.
 *  pr: the state of the pull request when the caller read it. */
export function noNewStart(db: Db, source: string, run: string, pr?: string | null): string | null {
  const row = db.select({ endedAt: runs.endedAt, issueRef: runs.issueRef, prUrl: runs.prUrl, originRepo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (!row?.endedAt || !row.prUrl || row.issueRef) return null;
  const state = pr !== undefined ? pr : db.select({ state: prState.state }).from(prState).where(eq(prState.prUrl, row.prUrl)).get()?.state;
  return state === "merged" || state === "closed" || wordsFolder(db, source, run, row.originRepo) ? null : WORDS_PR_NEXT;
}

/** Whose turn it is, by the cheap rule that counts every piece of work: the verdict, the pull request and the run's outcome event, nothing else read. */
export function whoOf(a: { verdict: string; hasPr: boolean; pr: string | null | undefined; outcome: { command?: unknown; ended?: unknown; label?: unknown } | null }): Who {
  const v = a.verdict.toUpperCase(), tested = v === "TESTED" || a.outcome?.label === "TESTED";
  if (/^(STOPPED|CANCELLED)/.test(v) || a.outcome?.ended === "stopped") return "nobody";
  if (v.startsWith("SPEC_CONFLICT")) return "you";
  if (a.hasPr && (a.pr === "merged" || a.pr === "closed")) return "nobody";
  if (v.startsWith("ALREADY_SATISFIED")) return "nobody";
  if (tested) return "you";
  if (v.startsWith("VERIFIED")) return a.hasPr ? "you" : "nobody";
  if (v.startsWith("NOT_PROVEN") || v.startsWith("FAILED")) return "loki";
  return "nobody";
}
