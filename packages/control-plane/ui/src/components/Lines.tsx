// Lines: work that starts by itself, one file each (loki/lines/<name>.json in the repository), read from GET /v1/lines and shown on the Work page beside the list. New file:
// no existing component owns "when work starts". A line is said in sentences (when, what, where, what it may do, who owns it
// and who stands in), then its lamp with the server's reason, its last runs with label and cost, and the buttons the server listed. Nothing is counted here: the lamp, the
// pace and every cost are the server's, and a cost it could not measure reads "not measured", never 0.
import { useCallback, useEffect, useState } from "react";
import { getLines, HttpError, type LineRun, type LinesAnswer, type LineView } from "../api";
import { ago } from "../lib/model";
import { labelClass, labelText, usd } from "../lib/pages";
import { href } from "../lib/router";
import { ActionButtons } from "./NeedsYou";
import { EmptyState, Loading } from "./Shell";

export const LINES_EMPTY = "Nothing starts by itself yet. A line is one file in your repository, loki/lines/name.json, that says when work starts, what it is and where it goes.";
export const LINES_NOT_ALLOWED = "Lines are read from the computer that runs this Hub, by the person it belongs to. Open the Hub there.";
const LAMP: Record<LineView["lamp"], [word: string, cls: string]> = { green: ["GREEN", labelClass("VERIFIED")], red: ["RED", labelClass("FAILED")], off: ["OFF", labelClass("")], new: ["NEW", labelClass("")] };
const CAUSE: Record<LineRun["cause"], string> = { schedule: "on schedule", webhook: "from a signed call", once: "started by hand" };
const cost = (n: number | null): string => (n === null ? "not measured" : usd(n));
const stamp = (iso: string | null): string => { if (!iso) return "not scheduled"; const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(); };

function Run({ r }: { r: LineRun }) {
  const word = r.state === "refused" ? "REFUSED" : r.state === "skipped_off" ? "SKIPPED" : r.label ? labelText(r.label) : "STARTED";
  const chip = r.state === "fired" && r.label ? labelClass(r.label) : labelClass(r.state === "refused" ? "FAILED" : "");
  return (
    <li className="ln">
      <span className={chip}>{word}</span>
      <span className="clip">{ago(r.fired_at ?? r.due_at)}, {CAUSE[r.cause]}{r.late ? ", late" : ""}{r.by ? `, by ${r.by}` : ""}. {r.note ? `${r.note} ` : ""}{r.run ? <a className="lnk" href={href.run(r.run.source_id, r.run.run_id)}>Open the run</a> : null}</span>
      {r.state === "fired" ? <span className="ev">{cost(r.usd)}</span> : null}
    </li>
  );
}

/** One line. Pure in its props: the buttons are the server's, run through doAction. */
export function LineCard({ l, onDone }: { l: LineView; onDone: () => void }) {
  const [word, cls] = LAMP[l.lamp];
  return (
    <article className="card" aria-label={l.name}>
      <div className="ihead"><span className="chips"><span className={cls}>{word}</span></span><span className="sub">{l.repo.replace(/^github\.com\//, "")}</span></div>
      <h3 style={{ marginTop: 12 }}>{l.name}</h3>
      <p className="plain">{l.lamp_why}</p>
      {l.moved_from ? <p className="note">This line was moved here from {l.moved_from}.</p> : null}
      <dl className="kv"><dt>When</dt><dd>{l.when}</dd><dt>What</dt><dd>{l.what}</dd><dt>Where</dt><dd>{l.where}</dd><dt>It may</dt><dd>{l.leave}</dd><dt>Owner</dt><dd>{l.owner || "Nobody owns this line yet. Name an owner and a stand-in in its file."}</dd>{l.stand_in ? <><dt>Stand-in</dt><dd>{l.stand_in}</dd></> : null}<dt>Next</dt><dd>{l.off ? "Off, so nothing starts." : stamp(l.next_due)}</dd><dt>Cost</dt><dd>{l.pace_say}{l.usd_total !== null ? `, so far ${usd(l.usd_total)} over ${l.runs_total} run${l.runs_total === 1 ? "" : "s"}` : ""}</dd></dl>
      {l.runs.length > 0 ? <><h4>Last runs</h4><ul className="lines" style={{ listStyle: "none", padding: 0 }}>{l.runs.map((r) => <Run key={r.firing} r={r} />)}</ul></> : <p className="note">It has not started anything yet.</p>}
      {l.actions.length > 0 ? <ActionButtons actions={l.actions} onDone={onDone} /> : null}
      <details><summary>Details</summary><dl className="kv"><dt>File</dt><dd className="mono">{l.file}</dd><dt>Line</dt><dd className="mono">{l.id}</dd>{l.trace_id ? <><dt>Trace</dt><dd className="mono">{l.trace_id}</dd></> : null}</dl></details>
    </article>
  );
}

export interface LinesViewProps { a: LinesAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onDone: () => void }
/** The block: bad files and a stopped keeper said above the rows, then one card per line. */
export function LinesView({ a, error, onRetry, onDone }: LinesViewProps) {
  let body;
  if (error && (error.status === 403 || error.status === 404)) body = <EmptyState say={LINES_NOT_ALLOWED} />;
  else if (!a) body = error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading the lines that start work" rows={2} />;
  else body = (
    <>
      {!a.keeper.alive ? <div className="note warn" role="status">The keeper that starts lines is not running, so nothing starts by itself until it is.{a.keeper.last_tick_at ? ` It last looked ${ago(a.keeper.last_tick_at)}.` : ""}</div> : null}
      {a.bad.map((b) => <div key={`${b.repo} ${b.file}`} className="note warn" role="status">The file {b.file} in {b.repo.replace(/^github\.com\//, "")} could not be read, so it is not a line. {b.why}</div>)}
      {a.lines.length === 0 ? <EmptyState say={LINES_EMPTY} /> : a.lines.map((l) => <LineCard key={l.id} l={l} onDone={onDone} />)}
    </>
  );
  return <section aria-labelledby="lines-h" style={{ marginTop: 24 }}><h2 id="lines-h">Work that starts by itself</h2>{body}</section>;
}

const EVERY_MS = 60_000;
/** Loads the lines, and again after a button and once a minute while the page is open. */
export function Lines({ quiet = false }: { /** say nothing while there is no line, for the page of a Hub that has done no work yet */ quiet?: boolean }) {
  const [a, setA] = useState<LinesAnswer | null>(null), [error, setError] = useState<LinesViewProps["error"]>(null);
  const load = useCallback((): void => { getLines().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, []);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, EVERY_MS); return () => clearInterval(t); }, [load]);
  if (quiet && (!a || a.lines.length + a.bad.length === 0)) return null;
  return <LinesView a={a} error={error} onRetry={load} onDone={load} />;
}
