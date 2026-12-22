// The trace of one run, in plain words: the path goal, work, run, session, then one bar per span (an agent, a model call, a check, an outside act).
// Reads GET /v1/runs/:source/:run/trace through getRunTrace. Nothing here does arithmetic on money or counts.
import { useEffect, useState } from "react";
import { getRunTrace, type RunTrace } from "../api";
import { safeHttpsHref } from "../lib/model";
import { Loading } from "./Shell";

type SpanView = RunTrace["spans"][number];

const durText = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 1) return "under 1s";
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

/** The lane marker: violet for a model call, striped for an act outside, solid for the rest. */
const laneClass = (k: SpanView["kind"]): string => (k === "model_call" ? "m" : k === "act" ? "o" : "");

const FIRST = 60; // a long run has hundreds of steps; the rest open on asking

/** Pure in its props. The bars sit on one shared scale: the earliest start to the latest end among the spans shown. */
export function TraceView({ t, runId }: { t: RunTrace; runId: string }) {
  // by when each began, the longer first, so a stage stands above what ran inside it
  const shown = t.spans.filter((s) => s.kind !== "run").sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Date.parse(b.end) - Date.parse(a.end));
  const [all, setAll] = useState(false);
  const rows = all ? shown : shown.slice(0, FIRST);
  const t0 = Math.min(...shown.map((s) => Date.parse(s.start))), t1 = Math.max(...shown.map((s) => Date.parse(s.end)));
  const span = Number.isFinite(t0) && t1 > t0 ? t1 - t0 : 1;
  const link = safeHttpsHref(t.link);
  const sessions = shown.filter((s) => s.kind === "session");
  return (
    <div className="trace">
      <div className="path">{t.goal_id ? <>Goal <b>{t.goal_id}</b> &rsaquo; </> : null}Work <b>{t.work_id ?? "none"}</b> &rsaquo; run <b>{runId}</b> &rsaquo; session <b>{sessions.length === 0 ? "none recorded" : sessions[0]!.session ?? sessions[0]!.id}</b>{sessions.length > 1 ? ` and ${sessions.length - 1} more` : ""}</div>
      {shown.length === 0 ? <p className="plain">This run recorded no steps yet.</p> : (
        <div className="tl" role="group" aria-label="Timeline of the run: agents, model calls, checks and outside acts in order">
          {rows.map((s) => {
            const a = Date.parse(s.start), b = Date.parse(s.end);
            const left = Number.isFinite(a) ? Math.max(0, Math.min(100, ((a - t0) / span) * 100)) : 0;
            const wide = Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.min(100 - left, ((b - a) / span) * 100)) : 1;
            return (
              <div className="sp" key={s.id}>
                <span>{s.name}{s.ok === false ? " (failed)" : s.ok === null ? " (not known yet)" : ""}</span>
                <span className="lane"><i className={laneClass(s.kind)} style={{ left: `${left}%`, width: `${wide}%` }} /></span>
                <span className="mono">{durText(b - a)}</span>
              </div>
            );
          })}
        </div>
      )}
      {rows.length < shown.length ? <button type="button" className="lnk" onClick={() => setAll(true)}>Show all {shown.length} steps</button> : null}
      {t.missing.length > 0 ? <p className="plain">{t.missing.join(" ")}</p> : null}
      {t.trace_id ? <p className="path">Trace <span className="mono">{t.trace_id}</span>.{" "}
        {link ? <a className="lnk" href={link} target="_blank" rel="noopener noreferrer">Open in your tracing tool</a>
          : "To open it in a tracing tool, set LOKI_TRACE_LINK to that tool's address for a trace id."}</p> : null}
      <p className="sub">Solid: an agent working. Violet: a model call. Striped: an act outside (push, pull request, deploy). No prompt, code or secret is in a trace.</p>
    </div>
  );
}

/** tick: changes while the run is live, so the bars follow it; the last answer stays on screen while the next is read. */
export function TraceTimeline({ source, run, tick }: { source: string; run: string; tick?: unknown }) {
  const [t, setT] = useState<RunTrace | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getRunTrace(source, run).then((r) => { if (live) { setT(r); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [source, run, tick]);
  if (error) return <div className="err" role="alert">{error}</div>;
  if (!t) return <Loading what="Reading the trace" rows={2} />;
  return <TraceView t={t} runId={run} />;
}
