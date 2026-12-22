// What a run costs: the quote before it starts (PriceQuote, from the contract's estimate) and the money while it goes and after (RunCost, GET /v1/cost/run). New file: the Cost
// expression in StartBox.tsx held a dead end, and no component owns what a finished run bought. Every number is the server's from stored records; a part with no number says its
// sentence, never a zero.
import { useEffect, useState } from "react";
import { HttpError, type ContractView } from "../api";
import { getRunCost, type RunCostAnswer } from "../lib/calls";
import { usd } from "../lib/pages";
import { Loading } from "./Shell";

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
  return <div className="fact"><div className="k">Cost</div><div className="s">{quoteLine(c.estimate, say)}</div></div>;
}

export interface RunCostViewProps { a: RunCostAnswer | null; error: { status: number; message: string } | null; onRetry: () => void }
export function RunCostView({ a, error, onRetry }: RunCostViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <p className="note">Your sign-in may not read what this run cost.</p>;
  if (!a) return error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading what it cost" rows={1} />;
  if (a.running) return a.pace && a.pace.usd !== null ? <p className="plain" role="status">{a.pace.say}</p> : null; // the card around it already says what is spent, or that nothing is measured
  const b = a.bought;
  if (!b && a.spent_usd === null) return <p className="note">Not measured: this run recorded no cost.</p>;
  return (
    <dl className="kv">
      {a.spent_usd !== null ? <><dt>Cost</dt><dd>{usd(a.spent_usd)}{typeof a.minutes === "number" ? `, ${minutesWord(a.minutes)}` : ""}{a.quoted ? `; quoted ${usd(a.quoted.usd_low)} to ${usd(a.quoted.usd_high)}` : ""}</dd></> : null}
      {b?.per_line_usd != null ? <><dt>Per finished line</dt><dd>{usd(b.per_line_usd)}{b.lines_done !== null ? ` over ${b.lines_done} line${b.lines_done === 1 ? "" : "s"}` : ""}</dd></> : null}
      {b?.per_merged_usd != null ? <><dt>Per merged change</dt><dd>{usd(b.per_merged_usd)} over {b.tries} {b.tries === 1 ? "try" : "tries"}</dd></> : null}
      {b?.own_retries_usd != null ? <><dt>Spent on fixing it again in this run</dt><dd>{usd(b.own_retries_usd)}</dd></> : null}
      {b && a.spent_usd === null && b.say ? <><dt>In words</dt><dd>{b.say}</dd></> : null}
    </dl>
  );
}

/** Reads once at the start and, while the run goes, again every 15 seconds. */
export function RunCost({ source, run }: { source: string; run: string }) {
  const [a, setA] = useState<RunCostAnswer | null>(null), [error, setError] = useState<RunCostViewProps["error"]>(null), [n, setN] = useState(0);
  const retry = (): void => setN((x) => x + 1);
  useEffect(() => {
    let live = true, going = true; // the cost of a run that ended does not move, so it is read once
    const read = (): void => { getRunCost(source, run).then((x) => { if (live) { going = x.running; setA(x); setError(null); } }, (e: unknown) => { if (live) setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); }); };
    read();
    const t = setInterval(() => { if (!document.hidden && live && going) read(); }, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [source, run, n]);
  return <RunCostView a={a} error={error} onRetry={retry} />;
}
