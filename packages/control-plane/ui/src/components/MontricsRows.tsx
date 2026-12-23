// The list behind a Montrics number: a dialog with the number's name, its definition, the rows and the line "N rows, the same N the number counts".
// A row opens its run page and unfolds the run's trace in place. Reads getMontricsRows(address); every figure comes from the server.
import { useEffect, useState } from "react";
import { downloadMontricsCsv, getMontricsRows, type MontricsRows as MontricsRowsAnswer } from "../api";
import { Button, Dialog, useMedia } from "./Controls";
import { MEDIA } from "../lib/touch";
import { ErrorNote, Loading, Money } from "./Status";
import { DataTable, type Column } from "./Table";
import { TraceTimeline } from "./Run";

type RowView = MontricsRowsAnswer["rows"][number];
const KIND_HEAD: Record<RowView["kind"], string> = { work: "Work", session: "Session", deploy: "Deploy" };

/** The cost cell: not measured is words, never 0. */
const costText = (r: RowView): string => (r.usd === null ? "not measured" : `$${r.usd.toFixed(2)}${r.priced ? "" : " known; one try has no price"}`);
const whenText = (at: string | null): string => (at ? at.replace("T", " ").slice(0, 16) : "not known");
export const csvAddress = (address: string): string => address.replace("/v1/montrics/rows?", "/v1/montrics/rows.csv?");

export function MontricsRows({ address, onClose }: { address: string; onClose: () => void }) {
  const [page, setPage] = useState<MontricsRowsAnswer | null>(null), [rows, setRows] = useState<RowView[]>([]), [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null), [more, setMore] = useState(false);
  const short = useMedia(MEDIA.short);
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
  const key = (r: RowView): string => `${r.kind}-${r.id}-${rows.indexOf(r)}`;
  const shown = rows.find((r) => key(r) === open);
  const cols: Column<RowView>[] = [
    { key: "title", label: rows[0] ? KIND_HEAD[rows[0].kind] : "Work", cell: (r) => r.title },
    { key: "repo", label: "Repository", from: 1280, cell: (r) => r.repo ?? "not known" },
    { key: "result", label: "Result", cell: (r) => r.result },
    { key: "tries", label: "Tries", num: true, from: 1280, cell: (r) => r.tries },
    { key: "cost", label: "Cost", num: true, cell: (r) => (r.usd === null ? "not measured" : <Money usd={r.usd} />) },
    { key: "at", label: "When (UTC)", from: 1280, cell: (r) => whenText(r.at) },
  ];
  return (
    <Dialog title={page ? `${page.name}: ${page.total}` : "Reading the rows"} full={short} held onClose={onClose}
      foot={page ? <><Button kind="plain" onClick={() => void downloadMontricsCsv(csvAddress(address), "montrics-rows.csv").catch((e: Error) => setError(e.message))}>CSV of these rows</Button>{page.next_cursor ? <Button busy={more} onClick={() => void next()}>More rows</Button> : null}</> : undefined}>
      {page ? <p className="lk-f2">{page.say}</p> : null}
      {error ? <ErrorNote what={error} /> : null}
      {!page && !error ? <Loading what="Reading the rows" rows={3} /> : null}
      {page && rows.length === 0 ? <p className="lk-f2">This number counts nothing here.</p> : null}
      {page && rows.length > 0 ? <DataTable label="The rows behind the number" flush wrap columns={cols} rows={rows} rowId={key} openId={open} onOpen={(r) => setOpen(key(r) === open ? null : key(r))}
        summary={(r) => ({ icon: "list", title: r.title, facts: [r.repo ?? "not known", r.result, costText(r), whenText(r.at)].join(" · ") })} /> : null}
      {shown ? (
        <section className="lk-sect" data-testid="montrics-row-open">
          <h2>{shown.title}</h2>
          <p className="lk-f2 lk-sm">{costText(shown)}. {whenText(shown.at)} UTC.</p>
          {shown.source_id && shown.run_id ? <><p><Button href={`#run/${encodeURIComponent(shown.source_id)}/${encodeURIComponent(shown.run_id)}`} onClick={onClose}>Open the run page</Button></p><TraceTimeline source={shown.source_id} run={shown.run_id} /></> : null}
          {shown.piece_id?.startsWith("goal:") ? <p><Button kind="plain" href={`#goal/${encodeURIComponent(shown.piece_id.split(":")[1]!)}`} onClick={onClose}>Open the goal</Button></p> : null}
        </section>
      ) : null}
      {page ? <p className="lk-f3 lk-sm">{page.total} {page.total === 1 ? "row" : "rows"}, the same {page.total} the number counts.{rows.length < page.total ? ` Showing ${rows.length} of ${page.total}.` : ""}</p> : null}
    </Dialog>
  );
}
