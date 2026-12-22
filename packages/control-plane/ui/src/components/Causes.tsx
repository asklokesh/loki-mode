// Why runs fail: the causes `loki improve` ranks, from GET /v1/improve/causes. Each cause leads with its plain sentence, then how often, what it cost
// (or "not measured"), where it is fixed and the next step; a closed Details box holds the layer, cause key, rules, confidence counts and runs.
// New file: no view owns cross-run failure causes (Spend owns money, WorkDetail owns one run). Read only: nothing here changes a run.
import { useEffect, useState } from "react";
import { getCauses, type CauseGroup, type CausesReport, type RunRow } from "../api";
import { href, setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { useFilterChoices } from "../lib/data";
import { causeCost, causeHowOften, checkCause } from "../lib/model";

const FLAG = /\s*\([^)]*--[^)]*\)|\s--[a-z-]+/g;
const OF_RUN: Readonly<Record<string, string>> = {
  loki_bug: "Report it to Loki with the run id; the run's record shows what happened.",
  tool_or_setup: "Fix the setup the run's record names, then run it again.",
  not_known: "Open a run and mark the blame if you can tell whose it is.",
};
/** The advice of one cause: where a run of it is on this Hub, the sentence has a link that opens the run instead of a command to type; every other sentence
 *  keeps its words with the flag names left out. */
export function adviceOf(g: CauseGroup, runs: readonly RunRow[]): { say: string; to: string | null } {
  const row = runs.find((r) => g.runs.includes(r.run_id));
  const say = OF_RUN[g.fix];
  return row && say ? { say, to: href.run(row.source_id, row.run_id) } : { say: g.next_step.replace(FLAG, ""), to: null };
}

/** One cause, plain sentence first. Check names show for a check cause; any other subject (a stop code, a stage) only under Details, which start closed. */
export function CauseCard({ g, rank, runs = [] }: { g: CauseGroup; rank: number; runs?: readonly RunRow[] }) {
  const advice = adviceOf(g, runs);
  const subjects = g.subjects.length ? `${g.subjects.map((s) => `${s.subject} (${causeHowOften(s)})`).join("; ")}` : "";
  return (
    <div className="card">
      <h2 className="qsum"><b>{rank}.</b> {g.plain}</h2>
      <small>{causeHowOften(g)}. Cost: {causeCost(g)}.</small>
      <p className="note">Where it is fixed: {g.fix_plain}.</p>
      <p className="note">Next: {advice.say}{advice.to ? <> <a className="lnk" href={advice.to}>Open the run</a></> : null}</p>
      {subjects && checkCause(g) ? <p className="note">Most often: {subjects}</p> : null}
      {g.note ? <p className="note">{g.note}</p> : null}
      <details className="qdetails"><summary>Details</summary>
        <div className="checkout mono">
          <div>layer: {g.layer}</div>
          <div>cause: {g.cause}</div>
          <div>rules: {g.rules.join(", ")}</div>
          <div>confidence: recorded {g.confidence.recorded}, mapped {g.confidence.mapped}, wording {g.confidence.wording}</div>
          {subjects && !checkCause(g) ? <div>subjects: {subjects}</div> : null}
          <div>runs: {g.runs.join(", ")}</div>
        </div>
      </details>
    </div>
  );
}

/** The whole page for one report (no fetch, so it renders the same in a test). */
export function CausesView({ report, repo, error, bar = null, runs = [] }: { report: CausesReport | null; repo: string | null; error: string | null; bar?: React.ReactNode; runs?: readonly RunRow[] }) {
  const w = report?.window;
  return (
    <>
        <p className="note">Why runs{repo ? ` in ${repo}` : ""} ended below VERIFIED, from the records Loki keeps. It reads and advises; it changes no run.</p>
        {bar}
        {error ? <div className="err">{error}</div> : null}
        {!report && !error ? <div className="empty">Loading</div> : null}
        {w ? <p className="note">{w.runs_read} runs read: {w.blamed} below VERIFIED, {w.ok} VERIFIED or already done.</p> : null}
        {report && report.groups.length === 0 ? <div className="empty">No run here ended below VERIFIED for a reason Loki could blame.</div> : null}
        <div>{report?.groups.map((g, i) => <CauseCard key={g.key} g={g} rank={i + 1} runs={runs} />)}</div>
    </>
  );
}

/** Fetches again only when the repository or the number of finished runs changes: a cause changes only when a run ends, and each answer replays up to 200 runs. */
export function Causes({ repo, finished, runs = [] }: { repo: string | null; finished: number; runs?: readonly RunRow[] }) {
  const [report, setReport] = useState<CausesReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute(), choices = useFilterChoices(), specs = viewSpecs(choices, ["repo", "runner", "actor", "model", "since"]), fv = filterValues(specs, route.query), fk = JSON.stringify(fv); // HUB FILTERS R2: the hash repo wins over the page's
  const r0 = fv.repo ?? repo;
  useEffect(() => { getCauses(r0, fv).then((r) => { setReport(r); setError(null); }).catch((e: Error) => setError(e.message)); }, [r0, finished, fk]); // eslint-disable-line react-hooks/exhaustive-deps
  return <CausesView report={report} repo={r0} error={error} runs={runs} bar={<FilterBar specs={specs} values={fv} onChange={setQuery} />} />;
}
