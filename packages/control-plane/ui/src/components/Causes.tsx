// Why runs fail: the causes `loki improve` ranks, from GET /v1/improve/causes. Each cause leads with its plain sentence, then how often, what it cost
// (or "not measured"), where it is fixed and the next step; a closed Details box holds the layer, cause key, rules, confidence counts and runs.
// New file: no view owns cross-run failure causes (Spend owns money, WorkDetail owns one run). Read only: nothing here changes a run.
import { useEffect, useState } from "react";
import { getCauses, type CauseGroup, type CausesReport } from "../api";
import { setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { useFilterChoices } from "../lib/data";
import { causeCost, causeHowOften, checkCause } from "../lib/model";

/** One cause, plain sentence first. Check names show for a check cause; any other subject (a stop code, a stage) only under Details, which start closed. */
export function CauseCard({ g, rank }: { g: CauseGroup; rank: number }) {
  const subjects = g.subjects.length ? `${g.subjects.map((s) => `${s.subject} (${causeHowOften(s)})`).join("; ")}` : "";
  return (
    <div className="card">
      <h3 className="qsum"><b>{rank}.</b> {g.plain}</h3>
      <small>{causeHowOften(g)}. Cost: {causeCost(g)}.</small>
      <p className="note">Where it is fixed: {g.fix_plain}.</p>
      <p className="note">Next: {g.next_step}</p>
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
export function CausesView({ report, repo, error, bar = null }: { report: CausesReport | null; repo: string | null; error: string | null; bar?: React.ReactNode }) {
  const w = report?.window;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">Why runs{repo ? ` in ${repo}` : ""} ended below VERIFIED, from the records Loki keeps. It reads and advises; it changes no run.</p>
        {bar}
        {error ? <div className="err">{error}</div> : null}
        {!report && !error ? <div className="empty">Loading</div> : null}
        {w ? <p className="note">{w.runs_read} runs read: {w.blamed} below VERIFIED, {w.ok} VERIFIED or already done.</p> : null}
        {report && report.groups.length === 0 ? <div className="empty">No run here ended below VERIFIED for a reason Loki could blame.</div> : null}
        <div>{report?.groups.map((g, i) => <CauseCard key={g.key} g={g} rank={i + 1} />)}</div>
        <p className="note">To see one run step by step, run loki improve why &lt;run&gt; in its repository.</p>
      </div>
    </section>
  );
}

/** Fetches again only when the repository or the number of finished runs changes: a cause changes only when a run ends, and each answer replays up to 200 runs. */
export function Causes({ repo, finished }: { repo: string | null; finished: number }) {
  const [report, setReport] = useState<CausesReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute(), choices = useFilterChoices(), specs = viewSpecs(choices, ["repo", "runner", "actor", "model", "since"]), fv = filterValues(specs, route.query), fk = JSON.stringify(fv); // HUB FILTERS R2: the hash repo wins over the page's
  const r0 = fv.repo ?? repo;
  useEffect(() => { getCauses(r0, fv).then((r) => { setReport(r); setError(null); }).catch((e: Error) => setError(e.message)); }, [r0, finished, fk]); // eslint-disable-line react-hooks/exhaustive-deps
  return <CausesView report={report} repo={r0} error={error} bar={<FilterBar specs={specs} values={fv} onChange={setQuery} />} />;
}
