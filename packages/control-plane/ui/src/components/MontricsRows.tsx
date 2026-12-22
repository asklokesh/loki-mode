// The list behind a Montrics number: a dialog with the number's name, its definition, the rows and the line "N rows, the same N the number counts".
// A row opens its run page and unfolds the run's trace in place. Reads getMontricsRows(address); every figure comes from the server.
import { Fragment, useEffect, useRef, useState } from "react";
import { downloadMontricsCsv, getMontricsRows, type MontricsRows as MontricsRowsAnswer } from "../api";
import { Loading } from "./Shell";
import { TraceTimeline } from "./TraceTimeline";

type RowView = MontricsRowsAnswer["rows"][number];
const KIND_HEAD: Record<RowView["kind"], string> = { work: "Work", session: "Session", deploy: "Deploy" };

/** The cost cell: not measured is words, never 0. */
const costText = (r: RowView): string => (r.usd === null ? "not measured" : `$${r.usd.toFixed(2)}${r.priced ? "" : " known; one try has no price"}`);
const whenText = (at: string | null): string => (at ? at.replace("T", " ").slice(0, 16) : "not known");
export const csvAddress = (address: string): string => address.replace("/v1/montrics/rows?", "/v1/montrics/rows.csv?");

export function MontricsRows({ address, onClose }: { address: string; onClose: () => void }) {
  const dlg = useRef<HTMLDialogElement>(null), back = useRef<Element | null>(null);
  const [page, setPage] = useState<MontricsRowsAnswer | null>(null), [rows, setRows] = useState<RowView[]>([]), [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null), [more, setMore] = useState(false);

  useEffect(() => {
    back.current = document.activeElement;
    const d = dlg.current;
    if (d && !d.open) { try { d.showModal(); } catch { d.setAttribute("open", ""); } }
    return () => { if (d?.open) d.close(); (back.current as HTMLElement | null)?.focus?.(); };
  }, []);
  useEffect(() => {
    let live = true;
    setPage(null); setRows([]); setError(null); setOpen(null);
    getMontricsRows(address).then((r) => { if (live) { setPage(r); setRows(r.rows); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [address]);

  const next = async (): Promise<void> => {
    if (!page?.next_cursor) return;
    setMore(true);
    try { const r = await getMontricsRows(`${address}&cursor=${encodeURIComponent(page.next_cursor)}`); setPage(r); setRows((a) => [...a, ...r.rows]); } catch (e) { setError((e as Error).message); } finally { setMore(false); }
  };
  const key = (r: RowView, i: number): string => `${r.kind}-${r.id}-${i}`;
  return (
    <dialog ref={dlg} className="mrows" aria-labelledby="mrows-h" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === dlg.current) onClose(); }}>
      <div className="dh">
        <h2 id="mrows-h">{page ? `${page.name}: ${page.total}` : "Reading the rows"}</h2>
        {page ? <p className="plain">{page.say}</p> : null}
        <button type="button" className="btn" onClick={onClose}>Close</button>
      </div>
      <div className="db">
        {error ? <div className="err" role="alert">{error}</div> : null}
        {!page && !error ? <Loading what="Reading the rows" rows={3} /> : null}
        {page && rows.length === 0 ? <p className="plain">This number counts nothing here.</p> : null}
        {page && rows.length > 0 ? (
          <div className="tw"><table className="stack"><thead><tr><th>{KIND_HEAD[rows[0]!.kind]}</th><th>Repository</th><th>Result</th><th>Tries</th><th>Cost</th><th>When (UTC)</th></tr></thead>
            <tbody>{rows.map((r, i) => {
              const k = key(r, i), canTrace = !!r.source_id && !!r.run_id, on = open === k;
              return (
                <Fragment key={k}><tr id={`mr-${i}`}>
                  <td data-l={KIND_HEAD[r.kind]}>
                    {canTrace ? <button type="button" className="lnk" aria-expanded={on} onClick={() => setOpen(on ? null : k)}>{r.title}</button> : r.title}
                    {canTrace ? <> <a className="lnk" href={`#run/${encodeURIComponent(r.source_id!)}/${encodeURIComponent(r.run_id!)}`} onClick={onClose}>Open the run page</a></> : null}
                    {r.piece_id?.startsWith("goal:") ? <> <a className="lnk" href={`#goal/${encodeURIComponent(r.piece_id.split(":")[1]!)}`} onClick={onClose}>Open the goal</a></> : null}
                  </td>
                  <td data-l="Repository">{r.repo ?? "not known"}</td>
                  <td data-l="Result">{r.result}</td>
                  <td data-l="Tries">{r.tries}</td>
                  <td data-l="Cost">{costText(r)}</td>
                  <td data-l="When (UTC)">{whenText(r.at)}</td>
                </tr>
                {on && canTrace ? <tr><td colSpan={6}><TraceTimeline source={r.source_id!} run={r.run_id!} /></td></tr> : null}</Fragment>
              );
            })}</tbody></table></div>
        ) : null}
        {page ? (
          <p className="plain">{page.total} {page.total === 1 ? "row" : "rows"}, the same {page.total} the number counts.{" "}
            {rows.length < page.total ? `Showing ${rows.length} of ${page.total}. ` : ""}
            <button type="button" className="lnk" onClick={() => void downloadMontricsCsv(csvAddress(address), "montrics-rows.csv").catch((e: Error) => setError(e.message))}>CSV of these rows</button>
            {page.next_cursor ? <> <button type="button" className="btn" disabled={more} onClick={() => void next()}>More rows</button></> : null}
          </p>
        ) : null}
      </div>
    </dialog>
  );
}
