// The list behind a Montrics number: a dialog with the number's name, its definition, the rows and the line "N rows, the same N the number counts".
// A row opens its run page and unfolds the run's trace in place. Reads getMontricsRows(address); every figure comes from the server.
import { useEffect, useRef, useState } from "react";
import { downloadMontricsCsv, getMontricsRows, type MontricsRows as MontricsRowsAnswer } from "../api";
import { Button, Dialog, useMedia } from "./Controls";
import { MEDIA } from "../lib/touch";
import { withQuery } from "../lib/router";
import { amountText, hostOf, safeHttpsHref } from "../lib/model";
import { ErrorNote, Loading, Money } from "./Status";
import { DataTable, type Column } from "./Table";
import { TraceTimeline } from "./Run";

type RowView = MontricsRowsAnswer["rows"][number] & { deployment?: { repo: string; environment: string; id: string } };
const deploymentHref = (r: RowView): string | undefined => {
  const d = r.deployment;
  if (r.kind !== "deploy" || !r.repo || !d || d.repo !== `github.com/${r.repo}` || d.id !== r.id ||
      !/^github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(d.repo) || !/^ship-\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(d.id) ||
      !["preview", "staging", "production"].includes(d.environment)) return;
  return withQuery("#live/history", { repo: d.repo, open: `app:${d.repo}|${d.id}`, at: d.environment });
};

/** The cost cell: not measured is words, never 0. */
const costText = (r: RowView): string => (r.usd === null ? "not measured" : `${amountText(r.usd)}${r.priced ? "" : " known; one try has no price"}`);
const whenText = (at: string | null): string => (at ? at.replace("T", " ").slice(0, 16) : "not known");
/** The period and scope of the list. to is exclusive on the wire and printed as the last day inside it. */
const shownText = (s: NonNullable<MontricsRowsAnswer["shown"]>): string =>
  `${s.now ? "Counted now, not over a period" : `${s.from.slice(0, 10)} to ${new Date(Date.parse(s.to) - 1).toISOString().slice(0, 10)} (UTC)`}. Scope: ${s.scope}.`;
export const csvAddress = (address: string): string => address.replace("/v1/montrics/rows?", "/v1/montrics/rows.csv?");

export function MontricsRows({ address, onClose }: { address: string; onClose: () => void }) {
  return <RowsDialog key={address} address={address} onClose={onClose} />;
}

function RowsDialog({ address, onClose }: { address: string; onClose: () => void }) {
  const [page, setPage] = useState<MontricsRowsAnswer | null>(null), [rows, setRows] = useState<RowView[]>([]), [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null), [more, setMore] = useState(false);
  const [again, setAgain] = useState(0);
  const [retryKind, setRetryKind] = useState<"rows" | "more" | "csv">("rows");
  const active = useRef(false), paging = useRef(false);
  const short = useMedia(MEDIA.short);
  useEffect(() => {
    let live = true;
    active.current = true;
    setPage(null); setRows([]); setError(null); setOpen(null);
    getMontricsRows(address).then((r) => { if (live) { setPage(r); setRows(r.rows); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; active.current = false; };
  }, [address, again]);
  const next = async (): Promise<void> => {
    if (!page?.next_cursor || paging.current) return;
    paging.current = true;
    setError(null); setMore(true);
    try {
      const r = await getMontricsRows(`${address}&cursor=${encodeURIComponent(page.next_cursor)}`);
      if (active.current) { setPage(r); setRows((a) => [...a, ...r.rows]); }
    } catch (e) {
      if (active.current) { setRetryKind("more"); setError((e as Error).message); }
    } finally {
      paging.current = false;
      if (active.current) setMore(false);
    }
  };
  const exportRows = (): void => {
    setError(null);
    void downloadMontricsCsv(csvAddress(address), "montrics-rows.csv").catch((e: Error) => {
      if (active.current) { setRetryKind("csv"); setError(e.message); }
    });
  };
  const retry = (): void => {
    if (retryKind === "csv") exportRows();
    else if (retryKind === "more") void next();
    else setAgain((n) => n + 1);
  };
  const key = (r: RowView): string => `${r.kind}-${r.id}-${rows.indexOf(r)}`;
  const shown = rows.find((r) => key(r) === open);
  const deployment = shown && deploymentHref(shown);
  const pr = safeHttpsHref(shown?.pr_url);
  const cols: Column<RowView>[] = [
    { key: "title", label: "Record", cell: (r) => <button type="button" className="lk-long" aria-expanded={open === key(r)} onClick={() => setOpen(key(r) === open ? null : key(r))}>{r.title}</button> },
    { key: "repo", label: "Repository", from: 1280, cell: (r) => r.repo ?? "not known" },
    { key: "result", label: "Result", cell: (r) => r.result },
    { key: "tries", label: "Tries", num: true, from: 1280, cell: (r) => r.tries },
    { key: "cost", label: "Cost", num: true, cell: (r) => (r.usd === null || !r.priced ? costText(r) : <Money usd={r.usd} />) },
    { key: "at", label: "When (UTC)", from: 1280, cell: (r) => whenText(r.at) },
  ];
  return (
    <Dialog title={page ? (page.measure === "accepted_cost" ? page.name : `${page.name}: ${page.total}`) : "Reading the rows"} full={short} held onClose={onClose}
      foot={page ? <><Button kind="plain" onClick={exportRows}>CSV of these rows</Button>{page.next_cursor ? <Button busy={more} onClick={() => void next()}>More rows</Button> : null}</> : undefined}>
      {page ? <p className="lk-f2">{page.say}</p> : null}
      {page?.shown ? <p className="lk-f2 lk-sm lk-long" data-testid="montrics-rows-shown">{shownText(page.shown)}</p> : null}
      {error ? <ErrorNote what={error} action={<Button onClick={retry}>{retryKind === "csv" ? "Retry CSV download" : retryKind === "more" ? "Retry loading more rows" : "Retry loading rows"}</Button>} /> : null}
      {!page && !error ? <Loading what="Reading the rows" rows={3} /> : null}
      {page && rows.length === 0 ? <p className="lk-f2">No source rows match this measure and scope.</p> : null}
      {page && rows.length > 0 ? <DataTable label="The rows behind the number" flush wrap columns={cols} rows={rows} rowId={key} openId={open} onOpen={(r) => setOpen(key(r) === open ? null : key(r))}
        summary={(r) => ({ title: r.title, facts: [r.repo ?? "not known", r.result, costText(r), whenText(r.at)].join(" · ") })} /> : null}
      {shown ? (
        <section className="lk-sect" data-testid="montrics-row-open">
          <h2>{shown.title}</h2>
          <p className="lk-f2 lk-sm">{costText(shown)}. {shown.at ? `${whenText(shown.at)} UTC.` : "Time unavailable."}</p>
          {shown.kind === "deploy" && ["accepted", "live"].includes(shown.result) ?
            <p>Deployment acceptance was recorded. {deployment ? "Open the exact history to review incident and recovery evidence." :
              "An exact deployment history link is unavailable for this row."}</p> : null}
          {deployment ? <p><Button href={deployment} onClick={onClose}>Open exact deployment history</Button></p> : null}
          {shown.source_id && shown.run_id ? <p><Button href={`#run/${encodeURIComponent(shown.source_id)}/${encodeURIComponent(shown.run_id)}`} onClick={onClose}>Open the run page</Button></p> : null}
          {pr ? <p><Button href={pr} icon="ext" target="_blank" rel="noopener noreferrer">Open the pull request</Button> <span className="lk-f3 lk-sm">{hostOf(pr)}</span></p> : null}
          {shown.source_id && shown.run_id ? <TraceTimeline source={shown.source_id} run={shown.run_id} /> : null}
          {shown.piece_id?.startsWith("goal:") ? <p><Button kind="plain" href={`#goal/${encodeURIComponent(shown.piece_id.split(":")[1]!)}`} onClick={onClose}>Open the goal</Button></p> : null}
        </section>
      ) : null}
      {page ? <p className="lk-f3 lk-sm">{page.total} {page.total === 1 ? "row" : "rows"}{page.measure === "accepted_cost" ? ", one for each try the cost is made of." : `, the same ${page.total} the number counts.`}{rows.length < page.total ? ` Showing ${rows.length} of ${page.total}.` : ""}</p> : null}
    </Dialog>
  );
}
