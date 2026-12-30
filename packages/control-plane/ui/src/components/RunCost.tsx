// What a run costs: the quote before it starts (PriceQuote, from the contract's estimate) and the money while it goes and after (RunCost, GET /v1/cost/run). New file: the Cost
// expression in StartBox.tsx held a dead end, and no component owns what a finished run bought. Every number is the server's from stored records; a part with no number says its
// sentence, never a zero.
import { useState } from "react";
import { HttpError, type ContractView } from "../api";
import { getRunCost, type RunCostAnswer } from "../lib/calls";
import { usd } from "../lib/pages";
import { useLive } from "../lib/touch";
import { Button } from "./Controls";
import { ErrorNote, FactList, Loading } from "./Status";

const minutesWord = (m: number): string => { const n = Math.max(1, Math.round(m)); return `about ${n} minute${n === 1 ? "" : "s"}`; };
interface Quote { usd_low: number; usd_high: number; minutes: number | null; source?: string; runs?: number; size?: "large" }

/** The quote as one sentence: "About $A to $B, about M minutes, from N runs here", or the server's sentence when it has no number. */
export const quoteLine = (q: Quote | null, say: string | null): string => {
  if (!q) return say ?? "No number yet for a first run of this size.";
  const from = typeof q.runs === "number" && q.runs > 0 ? `, from ${q.runs} run${q.runs === 1 ? "" : "s"} ${q.source === "other-projects" ? "of this size in other projects" : "here"}` : "";
  return `About ${usd(q.usd_low)} to ${usd(q.usd_high)}${q.size === "large" ? " for a large issue" : ""}${typeof q.minutes === "number" ? `, ${minutesWord(q.minutes)}` : ""}${from}.`;
};

/** The Cost fact of the start box. Pure in its props. */
export function PriceQuote({ c }: { c: Pick<ContractView, "estimate" | "raw"> }) {
  const line = c.raw["estimate_line"], say = typeof line === "string" && line.trim() ? line.trim() : null;
  return <FactList items={[["Cost", quoteLine(c.estimate, say)]]} />;
}

export interface RunCostViewProps { a: RunCostAnswer | null; error: { status: number; message: string } | null; onRetry: () => void }
export function RunCostView({ a, error, onRetry }: RunCostViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <p className="lk-f3 lk-sm">Your sign-in may not read what this run cost.</p>;
  if (!a) return error ? <ErrorNote title="Not read" what={error.message} action={<Button onClick={onRetry}>Try again</Button>} /> : <Loading what="Reading what it cost" rows={1} />;
  if (a.running) return a.pace && (a.pace.usd !== null || a.spend_reason) ? <p className="lk-text" role="status">{a.pace.say}</p> : null;
  const b = a.bought;
  const partial = a.spend_coverage === "partial";
  if (!b && a.spent_usd === null) return <p className="lk-f3 lk-sm">{a.spend_reason ?? "Not measured: this run recorded no cost."}</p>;
  return (
    <FactList items={[
      [partial ? "Known charges" : "Cost", a.spent_usd !== null ? `${usd(a.spent_usd)}${typeof a.minutes === "number" ? `, ${minutesWord(a.minutes)}` : ""}${a.quoted ? `; quoted ${usd(a.quoted.usd_low)} to ${usd(a.quoted.usd_high)}` : ""}` : null],
      ["Cost coverage", a.spend_reason ?? null],
      ["Per finished line", partial ? "Unavailable while the run total is incomplete." : b?.per_line_usd != null ? `${usd(b.per_line_usd)}${b.lines_done !== null ? ` over ${b.lines_done} line${b.lines_done === 1 ? "" : "s"}` : ""}` : null],
      ["Per merged change", b?.per_merged_usd != null ? `${usd(b.per_merged_usd)} over ${b.tries} ${b.tries === 1 ? "try" : "tries"}` : b?.merged === true ? "Unavailable. At least one attempt has incomplete or conflicting cost records." : null],
      ["Spent on fixing it again in this run", b?.own_retries_usd != null ? usd(b.own_retries_usd) : null],
      ["In words", b && a.spent_usd === null && b.say ? b.say : null],
    ]} />
  );
}

/** Reads once at the start and, while the run goes, again every 15 seconds and when the page comes back. */
export function RunCost({ source, run }: { source: string; run: string }) {
  return <LiveCost key={`${source}/${run}`} source={source} run={run} />;
}
function LiveCost({ source, run }: { source: string; run: string }) {
  const [a, setA] = useState<RunCostAnswer | null>(null), [error, setError] = useState<RunCostViewProps["error"]>(null);
  const read = (): Promise<void> => getRunCost(source, run).then((x) => { setA(x); setError(null); }, (e: unknown) => {
    setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
    throw e; // so useLive does not count it as a read that succeeded
  });
  useLive(read, 15_000, !a || a.running); // the cost of a run that ended does not move, so it is read once
  return <RunCostView a={a} error={error} onRetry={() => void read().catch(() => undefined)} />;
}
