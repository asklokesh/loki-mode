// Results: the one page for what Loki spent, why runs failed, how well what it delivered held, and (for someone who may read a company) the company's figures.
// New file: four pages said results in four places. The tabs are addresses (#results/spend, /failures, /delivery, /company) and each wraps the component that
// already owned its figures (Spend.tsx, Causes.tsx, Company.tsx; the scorecard moved here from Deploys.tsx), so a figure is still counted or "not measured".
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { getScorecards, HttpError, type RunRow, type Scorecard, type ScoreLine, type WhoAmI } from "../api";
import { day, isRunning, mayReadCompany } from "../lib/model";
import { labelClass, usd } from "../lib/pages";
import { useRoute } from "../lib/router";
import { Causes } from "./Causes";
import { Company } from "./Company";
import { Spend } from "./Spend";
import { EmptyState, Loading } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const ended = (t: string): string => `${t.charAt(0).toUpperCase()}${t.slice(1).replace(/[.\s]+$/, "")}.`;

const share = (x: { n: number; of: number }): string => (x.of ? `${x.n} of ${x.of}` : "none yet");
const KIND = (c: string): string => (c === "all" ? "All changes" : `${c.charAt(0).toUpperCase()}${c.slice(1).replace(/[-_]/g, " ")}`);
const reverts = (l: ScoreLine): string => `${share({ n: l.revert.loki.reverted, of: l.revert.loki.merged })}; people ${share({ n: l.revert.human.reverted, of: l.revert.human.merged })}`;
function Card({ c }: { c: Scorecard }) {
  const all = c.lines[0];
  return (
    <>
      <h2>{c.repo.replace(/^github\.com\//, "")}</h2>
      <p className="lede">{c.closed} closed change{s(c.closed)} with a label{c.since ? ` since ${day(c.since)}` : ""}, {c.open} still open. What became of them was read for {share(c.outcomes_read)}.</p>
      {!all ? <EmptyState say="Nothing has closed yet, so there is nothing to score." /> : <>
        <div className="tiles">
          <div className="card fact"><div className="k">Stayed {c.stay_days} days after the merge</div><div className="v">{share(all.stayed)}</div><div className="s">no revert, rollback or incident</div></div>
          <div className="card fact"><div className="k">Held for no reason</div><div className="v">{share(all.wrong_holds)}</div><div className="s">held changes people merged as they were, and that stayed</div></div>
          <div className="card fact"><div className="k">Cost of a change that stayed</div><div className="v">{all.cost_per_stayed_usd === null ? "not measured" : usd(all.cost_per_stayed_usd)}</div><div className="s">{all.unpriced ? `${all.unpriced} change${s(all.unpriced)} ${all.unpriced === 1 ? "has" : "have"} no measured cost` : "every change of Loki's counted against the ones that stayed"}</div></div>
        </div>
        <div className="card">
          <h3>Reverted, beside what people merged here</h3>
          <p className="plain">Loki {share({ n: all.revert.loki.reverted, of: all.revert.loki.merged })}{all.revert.loki.upper === null ? "" : `, at most ${(all.revert.loki.upper * 100).toFixed(1)}% at 95%`}. People {share({ n: all.revert.human.reverted, of: all.revert.human.merged })}. {ended(all.revert.say)}</p>
        </div>
        <div className="card"><h3>By kind of change</h3>
          <div className="tw"><table>
            <thead><tr><th>Kind</th><th className="num">Closed</th><th>Stayed</th><th>Held for no reason</th><th>Cost of one that stayed</th><th className="num">Questions each</th><th>Minutes to an answer</th><th>Reverted</th></tr></thead>
            <tbody>{c.lines.map((l) => (
              <tr key={l.category}>
                <td>{KIND(l.category)}{l.merge_without_review ? <div className="sub">Your policy lets these merge without a reviewer.</div> : null}</td>
                <td className="num">{l.closed}</td><td>{share(l.stayed)}</td><td>{share(l.wrong_holds)}</td><td>{l.cost_per_stayed_usd === null ? "not measured" : usd(l.cost_per_stayed_usd)}</td>
                <td className="num">{l.asks_per_change ?? "none yet"}</td><td>{l.minutes_to_answer === null ? "none asked" : Math.round(l.minutes_to_answer)}</td><td>{reverts(l)}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <details><summary>By label</summary>
            <div className="tw"><table>
              <thead><tr><th>Label</th><th className="num">Closed</th><th className="num">As delivered</th><th className="num">Edited first</th><th className="num">Not merged</th><th className="num">Reverted</th><th className="num">Checks failed</th><th className="num">After a deploy</th><th className="num">Too early</th></tr></thead>
              <tbody>{Object.entries(all.labels).map(([k, x]) => <tr key={k}><td><span className={labelClass(k)}>{k.replace(/_/g, " ")}</span></td><td className="num">{x.closed}</td><td className="num">{x.as_delivered}</td><td className="num">{x.edited}</td><td className="num">{x.closed_unmerged}</td><td className="num">{x.reverted}</td><td className="num">{x.failed_after_merge}</td><td className="num">{x.after_deploy}</td><td className="num">{x.too_early}</td></tr>)}</tbody>
            </table></div>
          </details>
        </div>
      </>}
    </>
  );
}


export type ResultsTab = "spend" | "failures" | "delivery" | "company";
const TABS: readonly [ResultsTab, string][] = [["spend", "Spend"], ["failures", "Why runs fail"], ["delivery", "Delivery"], ["company", "Company"]];
const LEDE: Partial<Record<ResultsTab, string>> = { spend: "What the money bought. Every figure here comes from the runs this Hub holds.", delivery: "How well what Loki delivered has held, from the pull requests it opened." };

export interface DeliveryViewProps { cards: readonly Scorecard[] | null; err: { status: number; message: string } | null; onRetry: () => void }
/** The Delivery tab, pure in its props. */
export function DeliveryView({ cards, err, onRetry }: DeliveryViewProps) {
  if (err && (err.status === 403 || err.status === 404)) return <EmptyState say="Delivery is read from the computer that runs this Hub, by the person it belongs to. Open the Hub there." next={<a className="btn" href="#work">See all work</a>} />;
  if (err) return <div className="err" role="alert">{err.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  if (!cards) return <Loading what="Reading what became of each change" rows={5} />;
  return cards.length ? <>{cards.map((c) => <Card key={c.repo} c={c} />)}</> : <EmptyState say="No repository on this computer has a finished change to score yet." next={<a className="btn" href="#work">See all work</a>} />;
}

function Delivery() {
  const [cards, setCards] = useState<Scorecard[] | null>(null);
  const [err, setErr] = useState<DeliveryViewProps["err"]>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setErr(null);
    getScorecards().then((x) => { if (live) setCards(x.cards); }).catch((e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [again]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  return <DeliveryView cards={cards} err={err} onRetry={retry} />;
}

export function Results({ tab, runs, tick, repo, who }: { tab: ResultsTab; runs: RunRow[]; tick: number; repo: string | null; who: WhoAmI | null }) {
  const route = useRoute();
  const company = mayReadCompany(who);
  let body: ReactNode;
  if (tab === "spend") body = <Spend runs={runs} tick={tick} />;
  else if (tab === "failures") body = <Causes repo={repo} finished={runs.filter((r) => !isRunning(r)).length} runs={runs} />;
  else if (tab === "delivery") body = <Delivery />;
  else body = company ? <Company query={route.query ?? {}} /> : <EmptyState say="The company's figures are for people who have a role in the company." next={<a className="btn" href="#results/spend">See your spend</a>} />;
  return (
    <section className="page"><div className="dwrap">
      <nav className="tabs views" aria-label="Results">
        {TABS.filter(([k]) => k !== "company" || company || tab === "company").map(([k, label]) => <a key={k} href={`#results/${k}`} aria-current={tab === k ? "page" : undefined}>{label}</a>)}
      </nav>
      {LEDE[tab] ? <p className="lede">{LEDE[tab]}</p> : null}
      {body}
    </div></section>
  );
}
