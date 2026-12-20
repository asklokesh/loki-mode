// Spend and results (#spend): measured spend and verified of finished runs (GET /v1/stats), cost per verified change (GET /v1/stats/outcomes),
// one row per piece of work with its attempts and spend (GET /v1/work), and the per-week table computed from the recorded runs. Unpriced runs
// are counted apart, never as $0. Merge columns come from the pull request state GitHub reported (GET /v1/pr-state): a run with no PR link is
// "No PR" and is not in the rate; a PR whose state could not be read is unknown, never "not merged".
import { useEffect, useState } from "react";
import { getOutcomes, getStats, getWork, type CostPerVerified, type RunRow, type StatsReport, type ViewFilter, type WorkResponse } from "../api";
import { href, setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { useFilterChoices } from "../lib/data";
import { mergeWeekly, weekly, type MergeWeek, type PrView } from "../lib/model";
import { labelClass, labelText, latestMoney, usd, workMoney } from "../lib/pages";

const pct = (x: number): string => `${Math.round(x * 100)}%`;
/** The rate cell: a percentage only from PRs whose state is known; otherwise why there is none. */
function rateCell(m: MergeWeek | undefined): string {
  if (!m) return "no PR";
  if (m.rate !== null) return m.unknown + m.checking > 0 ? `${pct(m.rate)} of ${m.merged + m.open + m.closed} known` : pct(m.rate);
  return m.checking > 0 ? "checking" : m.unknown > 0 ? "unknown" : "no PR";
}
const PIECES = 50;

export interface SpendData { stats: StatsReport | null; statsErr: string | null; cpv: CostPerVerified | null; cpvErr: string | null; work: WorkResponse | null; workErr: string | null }

/** The measured spend tile's caption: how many runs were priced and which were left out of the sum. */
export function spendCaption(s: { runs_total: number; cost: { measured_runs: number; partial_runs: number } }): string {
  const priced = s.cost.measured_runs, partial = s.cost.partial_runs, none = Math.max(0, s.runs_total - priced - partial);
  const left = [partial ? `${partial} not fully priced` : "", none ? `${none} with no price` : ""].filter(Boolean).join(", ");
  return `${priced} of ${s.runs_total} run${s.runs_total === 1 ? "" : "s"} priced${left ? `; left out: ${left}` : ""}`;
}

/** The cost per verified change tile's caption. */
export function cpvCaption(c: CostPerVerified | null): string {
  if (!c) return "";
  if (c.value === null) return c.verified_runs === 0 ? "nothing verified yet" : "no priced spend to divide";
  return `${c.spend_usd !== null ? usd(c.spend_usd) : "priced spend"} over ${c.n} verified run${c.n === 1 ? "" : "s"}`;
}

/** The page, pure in its props (no fetch), so a test can draw it. */
export function SpendView({ d, runs, prs, bar = null }: { d: SpendData; runs: RunRow[]; prs: PrView | null; bar?: React.ReactNode }) {
  const [shown, setShown] = useState(PIECES);
  const weeks = weekly(runs);
  const merge = mergeWeekly(runs, prs);
  const s = d.stats, c = d.cpv;
  const work = d.work?.work ?? [];
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">What the money bought. Every figure here comes from the runs this control service holds.</p>
        {bar}
        {d.statsErr ? <div className="err">{d.statsErr}</div> : null}
        {d.cpvErr ? <div className="err">{d.cpvErr}</div> : null}
        <div className="grid3">
          <div className="card fact"><div className="k">Measured spend</div><div className="v">{s ? (s.cost.measured_usd !== null ? usd(s.cost.measured_usd) : "not measured") : "..."}</div><div className="s">{s ? spendCaption(s) : ""}</div></div>
          <div className="card fact"><div className="k">Verified</div><div className="v">{s ? `${s.breakdown.verified} of ${s.runs_finished}` : "..."}</div><div className="s">finished runs</div></div>
          <div className="card fact"><div className="k">Cost per verified change</div><div className="v">{c ? (c.value !== null ? usd(c.value) : "not measured") : "..."}</div><div className="s">{cpvCaption(c)}</div></div>
        </div>

        <div className="card">
          <h2>Read this number honestly</h2>
          <p className="plain">Cost per verified change divides all priced spend by the verified runs, so every failed or repeated attempt counts against it. A run with an unpriced session is left out of spend, never counted as $0. The useful view is per piece of work: how many attempts it took, and what the last one cost.</p>
          {d.workErr ? <div className="err">{d.workErr}</div>
            : !d.work ? <div className="empty">Loading</div>
            : work.length === 0 ? <div className="empty">No work recorded yet.</div>
            : (
              <>
                <div className="tw"><table>
                  <thead><tr><th>Work</th><th>Result now</th><th className="num">Attempts</th><th className="num">Spent</th><th className="num">Last attempt</th></tr></thead>
                  <tbody>{work.slice(0, shown).map((w) => (
                    <tr key={w.id}>
                      <td><a className="lnk" href={href.run(w.latest.source_id, w.latest.run_id)}>{w.title}</a>{w.issue_ref || w.origin_repo ? <div className="sub">{w.issue_ref ?? w.origin_repo}</div> : null}</td>
                      <td><span className={labelClass(w.label)}>{labelText(w.label)}</span></td>
                      <td className="num">{w.attempts}</td><td className="num">{workMoney(w)}</td><td className="num">{latestMoney(w)}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
                {work.length > shown ? <button className="more" onClick={() => setShown((n) => n + PIECES)}>Show {Math.min(PIECES, work.length - shown)} more of {work.length - shown}</button> : null}
                {d.work.hidden.count > 0 ? <p className="note">{d.work.hidden.count} Loki command{d.work.hidden.count === 1 ? " was" : "s were"} recorded as {d.work.hidden.count === 1 ? "a run" : "runs"} and {d.work.hidden.count === 1 ? "is" : "are"} left out of this table, for example {d.work.hidden.examples.slice(0, 3).map((x) => `"${x}"`).join(", ")}.</p> : null}
              </>
            )}
        </div>

        <div className="card">
          <h2>By week</h2>
          {weeks.length === 0 ? <div className="empty">No runs recorded yet.</div> : (
            <div className="tw"><table><thead><tr><th>Week</th><th className="num">Runs</th><th className="num">Verified</th><th className="num">Partial</th><th className="num">Failed</th><th className="num">Spend</th><th className="num">Unpriced</th><th className="num">Merged</th><th className="num">Open</th><th className="num">Closed unmerged</th><th className="num">No PR</th><th className="num">Merge rate</th></tr></thead>
              <tbody>{weeks.map((w) => {
                const m = merge.get(w.start), later = m ? m.unknown + m.checking : 0;
                return <tr key={w.start}><td>{w.label}</td><td className="num">{w.runs}</td><td className="num">{w.verified}</td><td className="num">{w.partial}</td><td className="num">{w.failed}</td><td className="num">${w.usd.toFixed(2)}</td><td className="num">{w.unpriced}</td>
                  <td className="num">{m?.merged ?? 0}</td><td className="num">{m?.open ?? 0}</td><td className="num">{m?.closed ?? 0}</td><td className="num">{m?.none ?? 0}</td>
                  <td className="num" title={later > 0 ? `${later} pull request${later === 1 ? "" : "s"} with no state yet (${m!.checking} checking, ${m!.unknown} unknown), not in the rate` : undefined}>{rateCell(m)}</td></tr>;
              })}</tbody></table></div>
          )}
          <details><summary>How these columns are counted</summary>
            <p className="note">Spend sums runs whose every session was priced. A run with an unpriced session is counted under Unpriced, never as $0.</p>
            <p className="note">Merge columns count finished runs by the state GitHub reports for their pull request. The rate is merged over merged, open and closed unmerged; a run with no pull request link is under No PR and not in it, and a pull request whose state could not be read is left out, never counted as not merged.</p>
          </details>
        </div>
      </div>
    </section>
  );
}

/** HUB FILTERS R2: a run row against a view's filters, client side (the weekly table reads the runs App already holds). Pure. */
export const runMatches = (r: Pick<RunRow, "origin_repo" | "runner" | "actor" | "model" | "started_at">, f: ViewFilter): boolean =>
  (!f.repo || (r.origin_repo ?? "").toLowerCase() === f.repo.toLowerCase()) && (!f.runner || r.runner?.id === f.runner) && (!f.actor || r.actor === f.actor) && (!f.model || r.model === f.model) && (!f.since || (r.started_at ?? "") >= f.since);
export function Spend({ runs, tick, prs }: { runs: RunRow[]; tick: number; prs: PrView | null }) {
  const route = useRoute(), choices = useFilterChoices(), specs = viewSpecs(choices, ["repo", "runner", "actor", "model", "since"]), fv = filterValues(specs, route.query), fk = JSON.stringify(fv); // HUB FILTERS R2
  const [d, setD] = useState<SpendData>({ stats: null, statsErr: null, cpv: null, cpvErr: null, work: null, workErr: null });
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<SpendData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getStats(fv.since ?? null, fv).then((s) => put({ stats: s, statsErr: null })).catch((e: Error) => put({ statsErr: e.message }));
    getOutcomes(fv).then((o) => put({ cpv: o.cost_per_verified_usd ?? null, cpvErr: null })).catch((e: Error) => put({ cpvErr: e.message }));
    getWork({ bucket: "all", repo: fv.repo ?? null, runner: fv.runner, actor: fv.actor, model: fv.model, since: fv.since }).then((w) => put({ work: w, workErr: null })).catch((e: Error) => put({ work: null, workErr: e.message }));
    return () => { alive = false; };
  }, [tick, fk]); // eslint-disable-line react-hooks/exhaustive-deps
  return <SpendView d={d} runs={runs.filter((r) => runMatches(r, fv))} prs={prs} bar={<FilterBar specs={specs} values={fv} onChange={setQuery} />} />;
}
