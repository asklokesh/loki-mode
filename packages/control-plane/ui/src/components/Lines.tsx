// Recurring jobs (lines in the code): work that starts by itself, one file each (loki/jobs/<name>.json in the repository), read from GET /v1/jobs and shown as one of the lists of
// Work. New file: no existing component owns "when work starts". A job is said in sentences (when, what, where, what it may do, who owns it and who stands in), then
// how it is doing with the server's reason, its last starts with label and cost, and the buttons the server listed. Nothing is counted here: the words, the
// pace and every cost are the server's, and a cost it could not measure reads "not measured", never 0.
import { useCallback, useEffect, useState } from "react";
import { getLines, HttpError, type LineRun, type LinesAnswer, type LineView } from "../api";
import { ago } from "../lib/model";
import { labelClass, labelText, usd } from "../lib/pages";
import { href } from "../lib/router";
import { ActionButtons } from "./NeedsYou";
import { EmptyState, Loading } from "./Shell";

export const JOBS_EMPTY = "Nothing starts by itself yet. In the folder of your repository, make a recurring job with this command. It writes one file, loki/jobs/nightly.json, that you can change later.";
export const JOBS_ADD = 'loki control jobs add nightly --when "every day at 02:00" --what "what Loki should do, or owner/repo#12"';
export const JOBS_NOT_ALLOWED = "Your sign-in may not read the recurring jobs of this Hub. Ask the person who runs it.";
const LAMP: Record<LineView["lamp"], string> = { green: labelClass("VERIFIED"), red: labelClass("FAILED"), off: labelClass(""), new: labelClass(""), waits: labelClass("NOT_PROVEN") };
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

/** One job. Pure in its props: the buttons are the server's, run through doAction. */
export function LineCard({ l, onDone }: { l: LineView; onDone: () => void }) {
  return (
    <article className="card" aria-label={l.name}>
      <div className="ihead"><span className="chips"><span className={LAMP[l.lamp]}>{l.lamp_word.toUpperCase()}</span></span><span className="sub">{l.repo.replace(/^github\.com\//, "")}</span></div>
      <h3 style={{ marginTop: 12 }}>{l.name}</h3>
      <p className="plain">{l.lamp_why}</p>
      <dl className="kv"><dt>When</dt><dd>{l.when}</dd><dt>What</dt><dd>{l.what}</dd><dt>Where</dt><dd>{l.where}</dd><dt>It may</dt><dd>{l.leave}</dd><dt>Owner</dt><dd>{l.owner}</dd>{l.stand_in ? <><dt>Stand-in</dt><dd>{l.stand_in}</dd></> : null}<dt>Next</dt><dd>{l.next_due ? stamp(l.next_due) : l.call ? "When a signed web call arrives." : "Nothing is set to start."}</dd><dt>Cost</dt><dd>{l.usd_total === null ? "Not measured." : `${usd(l.usd_total)} so far over ${l.usd_runs} run${l.usd_runs === 1 ? "" : "s"} with a known price, of ${l.runs_total} started${l.pace_usd_week === null ? "" : `; ${l.pace_say}`}.`}</dd></dl>
      {l.runs.length > 0 ? <><h4>Last starts</h4><ul className="lines" style={{ listStyle: "none", padding: 0 }}>{l.runs.map((r) => <Run key={r.firing} r={r} />)}</ul></> : <p className="note">It has not started anything yet.</p>}
      {l.actions.length > 0 ? <ActionButtons actions={l.actions} onDone={onDone} /> : null}
      <details><summary>Details</summary><dl className="kv"><dt>File</dt><dd className="mono">{l.file}</dd><dt>Id</dt><dd className="mono">{l.id}</dd>{l.call ? <><dt>Web call</dt><dd><span className="mono">{l.call}</span>. A sender posts here and signs each call with the secret the file names.</dd></> : null}{l.on_by ? <><dt>Turned on by</dt><dd>{l.on_by}</dd></> : null}{l.moved_from ? <><dt>Before</dt><dd>An old schedule, {l.moved_from.replace(/^schedules\.json:/, "")}</dd></> : null}{l.trace_id ? <><dt>Trace</dt><dd className="mono">{l.trace_id}</dd></> : null}</dl></details>
    </article>
  );
}

export interface LinesViewProps { a: LinesAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onDone: () => void }
/** The block: bad files and a stopped keeper said above the rows, then one card per job. */
export function LinesView({ a, error, onRetry, onDone }: LinesViewProps) {
  let body;
  if (error && (error.status === 403 || error.status === 404)) body = <EmptyState say={JOBS_NOT_ALLOWED} />;
  else if (!a) body = error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading the recurring jobs" rows={2} />;
  else body = (
    <>
      {!a.keeper.alive ? <div className="note warn" role="status">The Hub has not looked at the recurring jobs for a while, so nothing starts by itself until it does.{a.keeper.last_tick_at ? ` It last looked ${ago(a.keeper.last_tick_at)}.` : ""}</div> : null}
      {a.bad.map((b) => <div key={`${b.repo} ${b.file}`} className="note warn" role="status">The file {b.file} in {b.repo.replace(/^github\.com\//, "")} could not be read, so it starts nothing: {b.why.replace(/\.$/, "")}.</div>)}
      {a.jobs.length === 0 ? <EmptyState say={JOBS_EMPTY} next={<code className="mono" style={{ overflowWrap: "anywhere" }}>{JOBS_ADD}</code>} /> : a.jobs.map((l) => <LineCard key={l.id} l={l} onDone={onDone} />)}
    </>
  );
  return <section aria-labelledby="lines-h" style={{ marginTop: 24 }}><h2 id="lines-h">Recurring jobs</h2><p className="plain">Work that starts by itself, at its time or on a signed web call.</p>{body}</section>;
}

const EVERY_MS = 60_000;
/** Loads the jobs, and again after a button and once a minute while the page is open. */
export function Lines({ quiet = false }: { /** say nothing while there is no job, for the page of a Hub that has done no work yet */ quiet?: boolean }) {
  const [a, setA] = useState<LinesAnswer | null>(null), [error, setError] = useState<LinesViewProps["error"]>(null);
  const load = useCallback((): void => { getLines().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, []);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, EVERY_MS); return () => clearInterval(t); }, [load]);
  if (quiet && (!a || a.jobs.length + a.bad.length === 0)) return null;
  return <LinesView a={a} error={error} onRetry={load} onDone={load} />;
}
