// The engine's four lines for a finished run, for the Hub. New file: no file owns turning a stored run (its events and receipt) into the lines the engine words.
// Nothing here words a result: runResultOf builds it from what the run stored, fourLines and LABELS say it, and the Hub shows those words as they are.
import { and, eq } from "drizzle-orm";
import { fourLines, labelOf, leftLine, NO_RERUN_NEXT, runResultOf } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import type { Db } from "../db/migrate.ts";
import { runs } from "../db/schema.ts";
import { readRunJson, runDirFor } from "./diffstat.ts";
import { loadEvents } from "./runs.ts";

export type Who = "you" | "loki" | "nobody";
export interface ResultLines {
  label: string;
  done: string; left: string; who: Who; next: string;
  command: string | null;
  left_items: { id: string; what: string; question: string | null }[];
  left_count: number;
  can_rerun: boolean;
  ended: "finished" | "stopped" | "not_started" | "unfinished";
}

const CACHE_MAX = 500;
const cache = new Map<string, ResultLines>();

/** The four lines of a run that has ended; null for a run that has not (or one this Hub does not know). Cached per run and end time. */
export function resultLines(db: Db, source: string, run: string): ResultLines | null {
  const row = db.select({ endedAt: runs.endedAt }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
  if (!row?.endedAt) return null;
  const key = `${source}/${run}/${row.endedAt}`, hit = cache.get(key);
  if (hit) return hit;
  let lines: ResultLines;
  try {
    const dir = runDirFor(db, source, run);
    const receipt = dir ? readRunJson(dir.runDir, "receipt.json") : null;
    const mergeState = dir ? readRunJson(dir.runDir, "merge-state.json") : null;
    const r = runResultOf({ runId: run, events: loadEvents(db, source, run) as never, receipt, mergeState, ...(dir ? { repoDir: dir.repoReal } : {}) });
    const four = new Map(fourLines(r));
    lines = {
      label: labelOf(r.label).words, done: four.get("Done") ?? "", left: four.get("Left") ?? "", who: r.who, next: r.next.say, command: r.next.command,
      left_items: r.left.slice(0, 5).map((i) => ({ id: i.id, what: leftLine(i), question: i.question ?? null })), left_count: r.left.length,
      can_rerun: r.who === "loki" && r.next.say !== NO_RERUN_NEXT, ended: r.ended,
    };
  } catch { return null; }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, lines);
  return lines;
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
