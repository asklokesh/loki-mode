// Spend and results (#spend): what was spent, how much of the finished work is verified and the cost per verified piece of work (the results of GET /v1/work, the one
// count every page uses), one row per piece of work, and the per-week table of the recorded runs. Work with no full price is counted apart, never as $0. Merge
// columns come from the pull request state GitHub reported (GET /v1/pr-state, on the machine that runs Loki): a run with no pull request is "No PR" and is not in the
// rate; a pull request whose state could not be read is unknown, never "not merged".
import { useState } from "react";
import type { RunRow, ViewFilter, WorkResponse } from "../api";
import { setQuery, useRoute } from "../lib/router";
import { choicesOf, FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { usePrState, useWork } from "../lib/data";
import { mergeWeekly, weekly, workHref, workTitle, type MergeWeek, type PrView } from "../lib/model";
import { labelClass, labelText, latestMoney, perVerifiedCaption, perVerifiedText, spentCaption, spentText, workMoney } from "../lib/pages";

const pct = (x: number): string => `${Math.round(x * 100)}%`;
/** The rate cell: a percentage only from PRs whose state is known; otherwise why there is none. */
function rateCell(m: MergeWeek | undefined): string {
  if (!m) return "no PR";
  if (m.rate !== null) return m.unknown + m.checking > 0 ? `${pct(m.rate)} of ${m.merged + m.open + m.closed} known` : pct(m.rate);
  return m.checking > 0 ? "checking" : m.unknown > 0 ? "unknown" : "no PR";
}
const PIECES = 50;

/** The page, pure in its props (no fetch), so a test can draw it. */
export function SpendView({ work: w, err, runs, prs, onMore, bar = null }: { work: WorkResponse | null; err: string | null; onMore?: () => void; runs: RunRow[]; prs: PrView | null; bar?: React.ReactNode }) {
  const weeks = weekly(runs);
  const merge = mergeWeekly(runs, prs);
  const res = w?.results, left = w ? w.total - w.work.length : 0;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">What the money bought. Every figure here comes from the runs this Hub holds.</p>
        {bar}
        <div className="grid3">
          <div className="card fact"><div className="k">Spent</div><div className="v">{spentText(res)}</div><div className="s">{spentCaption(res)}</div></div>
          <div className="card fact"><div className="k">Verified</div><div className="v">{res ? `${res.verified} of ${res.ended}` : "..."}</div><div className="s">finished pieces of work{res?.unchecked ? `; ${res.unchecked} more say verified, but nobody checked their signature` : ""}</div></div>
          <div className="card fact"><div className="k">Cost per verified piece</div><div className="v">{perVerifiedText(res)}</div><div className="s">{perVerifiedCaption(res)}</div></div>
        </div>

        <div className="card">
          <h2>Where it went</h2>
          <p className="plain">A piece of work is one issue or one task, with every attempt at it. What it cost is the sum of those attempts, the failed ones too. The cost per verified piece divides everything spent on finished work by the pieces that were verified, so work that failed counts against it.</p>
          {err ? <div className="err">{err}</div>
            : !w ? <div className="empty">Loading</div>
            : w.work.length === 0 ? <div className="empty">No work recorded yet.</div>
            : (
              <>
                <div className="tw"><table>
                  <thead><tr><th>Work</th><th>Result now</th><th className="num">Attempts</th><th className="num">Spent</th><th className="num">Last attempt</th></tr></thead>
                  <tbody>{w.work.map((w) => (
                    <tr key={w.id}>
                      <td><a className="lnk" href={workHref(w)}>{workTitle(w)}</a>{w.issue_ref || w.origin_repo ? <div className="sub">{w.issue_ref ?? w.origin_repo}</div> : null}</td>
                      <td><span className={labelClass(w.label)}>{labelText(w.label)}</span></td>
                      <td className="num">{w.attempts}</td><td className="num">{workMoney(w)}</td><td className="num">{latestMoney(w)}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
                {left > 0 && onMore ? <button className="more" onClick={onMore}>Show {Math.min(PIECES, left)} more of {left}</button> : null}
                {w.hidden.count > 0 ? <p className="note">{w.hidden.count} Loki command{w.hidden.count === 1 ? " was" : "s were"} recorded as {w.hidden.count === 1 ? "a run" : "runs"} and {w.hidden.count === 1 ? "is" : "are"} left out of this table, for example {w.hidden.examples.slice(0, 3).map((x) => `"${x}"`).join(", ")}.</p> : null}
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
export function Spend({ runs, tick }: { runs: RunRow[]; tick: number }) {
  const route = useRoute(), keys = ["repo", "runner", "actor", "model", "since"] as const, fv = filterValues(viewSpecs(choicesOf(undefined), keys), route.query);
  const [want, setWant] = useState(PIECES), w = useWork({ ...fv }, tick, want), prs = usePrState(tick);
  return <SpendView work={w.data} err={w.data ? null : w.error} onMore={() => setWant((n) => n + PIECES)} runs={runs.filter((r) => runMatches(r, fv))} prs={prs} bar={<FilterBar specs={viewSpecs(choicesOf(w.data?.facets), keys)} values={fv} onChange={setQuery} />} />;
}
