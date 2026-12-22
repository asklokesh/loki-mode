// The company view (#org/company): the figures of every organisation of a company, side by side, and the rows behind the one a person opens. New file: Org.tsx
// owns one organisation's people and tokens, Spend.tsx one Hub's own money. Nothing is counted here: each figure and the address of its rows come from
// GET /v1/company/analytics, and the open one is the address in the hash (?rows=), so it can be linked.
import { useEffect, useState } from "react";
import { getCompanyFigures, getFigureRows, type CompanyFigures, type Figure, type FigureRows, type FigureSet } from "../api";
import { href, withQuery } from "../lib/router";
import { safePrHref } from "../lib/model";
import { labelClass, labelText } from "../lib/pages";
import { Loading } from "./Shell";

const money = (n: number | null): string => (n === null ? "not measured" : `$${n.toFixed(2)}`);
const number = (n: number | null): string => (n === null ? "not measured" : String(n));
type Column = { name: string; of: (f: FigureSet) => Figure | null; say?: (n: number | null) => string };
const all = (f: FigureSet) => f.scorecard.lines.find((l) => l.category === "all") ?? null;
/** What was built and what it cost, and what became of the changes: two tables, so that the names of the organisations stay on screen. */
const BUILT: Column[] = [
  { name: "Pieces of work", of: (f) => f.work.pieces },
  { name: "Verified", of: (f) => f.work.labels["verified"] ?? null },
  { name: "Tested", of: (f) => f.work.labels["review"] ?? null },
  { name: "Needs work", of: (f) => f.work.labels["work"] ?? null },
  { name: "Spent", of: (f) => f.work.spend_usd, say: money },
  { name: "No full price", of: (f) => f.work.unpriced },
  { name: "Per verified", of: (f) => f.work.cost_per_verified_usd, say: money },
];
const BECAME: Column[] = [
  { name: "Closed", of: (f) => all(f)?.closed ?? null },
  { name: "Stayed", of: (f) => all(f)?.stayed.n ?? null },
  { name: "Reverted", of: (f) => all(f)?.reverted.n ?? null },
];

function Cell({ figure, say = number, since, name }: { figure: Figure | null; say?: Column["say"]; since: string | null; name: string }) {
  if (figure === null) return <>none sent</>;
  return <a className="lnk" href={withQuery("#results/company", { since, rows: figure.rows })} aria-label={`${name}: ${say(figure.value)}. Show the rows`}>{say(figure.value)}</a>;
}

const Figures = ({ lines, columns, since }: { lines: [string, FigureSet][]; columns: Column[]; since: string | null }) => (
  <div className="tw"><table>
    <thead><tr><th>Organisation</th>{columns.map((c) => <th key={c.name} className="num">{c.name}</th>)}</tr></thead>
    <tbody>{lines.map(([name, f]) => (
      <tr key={name}><td>{name}</td>{columns.map((c) => <td key={c.name} className="num"><Cell figure={c.of(f)} say={c.say} since={since} name={`${name}, ${c.name}`} /></td>)}</tr>
    ))}</tbody>
  </table></div>
);

/** The page, pure in its props, so a test can draw it. */
export function CompanyView({ data: d, err, rows, rowsErr, open, since }: { data: CompanyFigures | null; err: string | null; rows: FigureRows | null; rowsErr: string | null; open: string | null; since: string | null }) {
  if (err) return <div className="ask" role="status"><h3>No company figures here</h3><p>{err.charAt(0).toUpperCase() + err.slice(1)}{/[.!?]$/.test(err) ? "" : "."}</p></div>;
  if (!d) return <Loading what="Reading the figures of the company" />;
  const lines: [string, FigureSet][] = [["Whole company", d.total], ...d.organisations.map((o): [string, FigureSet] => [o.org, o])];
  const card = d.total.scorecard;
  return (
    <>
      <p className="plain">What Loki built in every organisation of this company, what it cost, and what became of the changes. Open a figure to see the rows it counts.</p>
      <Figures lines={lines} columns={BUILT} since={since} />
      <h2>What became of the changes</h2>
      {card.repositories === 0
        ? <p className="note">No repository has sent its scorecard yet, so what became of the changes is not known. On a machine with the repositories, run <code className="cmd">loki report scorecard --all --send</code>.</p>
        : <><Figures lines={lines} columns={BECAME} since={since} /><p className="note">From the scorecards of {card.repositories} {card.repositories === 1 ? "repository" : "repositories"}; the oldest answer is from {(card.oldest_sent_at ?? "").slice(0, 10)}. {card.outcomes_read.n} of {card.outcomes_read.of} outcomes could be read. The day chosen above limits the work, not the changes.</p></>}
      <details><summary>How these are counted</summary>
        <p className="note">A piece of work is one issue or one task with every attempt at it, by the label of its newest attempt. Needs work is what is not proven, stopped on a conflict or failed. Per verified is what all finished, fully priced work cost over the pieces of it that were verified. Work with no full price is counted apart, never as $0.</p>
        <p className="note">Closed counts the pull requests Loki opened that were merged or closed. A change stayed when it was merged and {card.stay_days} days passed with no revert, rollback or incident. Reverted counts merged changes that are at least that old, or were reverted sooner. These are the same counts <code className="cmd">loki report scorecard</code> prints for one repository.</p>
      </details>
      {open ? <Rows rows={rows} err={rowsErr} /> : null}
    </>
  );
}

function Rows({ rows: r, err }: { rows: FigureRows | null; err: string | null }) {
  if (err) return <div className="err" role="alert">{err}</div>;
  if (!r) return <Loading what="Reading the rows" />;
  const list = r.work
    ? r.work.map((w) => ({ key: w.id, where: w.origin_repo ?? "", what: w.title, to: href.run(w.latest.source_id, w.latest.run_id), label: w.label, usd: w.cost_usd_total, note: "" }))
    : (r.rows ?? []).map((x, i) => ({ key: `${x.repo} ${x.pr_url ?? x.sha ?? i}`, where: x.repo, what: x.pr_url ?? x.sha ?? "", to: safePrHref(x.pr_url ?? ""), label: x.label ?? "", usd: x.usd, note: x.reverted ? "reverted" : x.state ?? "merged by a person" }));
  return (
    <section aria-label="Rows">
      <h2>{r.total} {r.total === 1 ? "row" : "rows"}</h2>
      {r.total === 0 ? <div className="empty">This figure counts nothing yet.</div> : (
        <div className="tw"><table>
          <thead><tr><th>Repository</th><th>Work or change</th><th>Result</th><th>What became of it</th><th className="num">Cost</th></tr></thead>
          <tbody>{list.map((x) => (
            <tr key={x.key}><td>{x.where}</td><td>{x.to ? <a className="lnk" href={x.to}>{x.what}</a> : x.what}</td><td>{x.label ? <span className={labelClass(x.label)}>{labelText(x.label)}</span> : ""}</td><td>{x.note}</td><td className="num">{x.usd === undefined ? "" : money(x.usd)}</td></tr>
          ))}</tbody>
        </table></div>
      )}
      {list.length < r.total ? <p className="note">The first {list.length} of {r.total}.</p> : null}
    </section>
  );
}

export function Company({ query }: { query: Readonly<Record<string, string>> }) {
  const since = query["since"] ?? null, open = query["rows"] ?? null, company = query["company"] ?? null;
  const [data, setData] = useState<CompanyFigures | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [rows, setRows] = useState<{ of: string; got: FigureRows | null; err: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    setData(null);
    setErr(null);
    getCompanyFigures(company, since).then((d) => { if (live) setData(d); }, (e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [company, since]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    getFigureRows(open).then((got) => { if (live) setRows({ of: open, got, err: null }); }, (e: Error) => { if (live) setRows({ of: open, got: null, err: e.message }); });
    return () => { live = false; };
  }, [open]);
  const mine = rows?.of === open ? rows : null; // never the rows of the figure that was open before
  return <CompanyView data={data} err={err} rows={mine?.got ?? null} rowsErr={mine?.err ?? null} open={open} since={since} />;
}
