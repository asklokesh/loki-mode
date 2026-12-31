// One line at the foot of Montrics: when the numbers were last compared across the places that show them, and what differed.
// "Check now" is shown only to someone the server allows (org:admin or the owner): GET answers the stored report (a new one when it is an hour old), POST makes it again.
import { useCallback, useEffect, useRef, useState } from "react";
import { getMontricsCheck, HttpError, probeWhoami, runMontricsCheck, type DriftReport, type MontricsPage, type WhoAmI } from "../api";
import { useAct } from "../lib/data";
import { ago, day, mayAdminister } from "../lib/model";
import { getCostLimit, removeCostLimit, setCostLimit, type CostAnswer } from "../lib/montrics";
import { Button, TextField } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Note, Tag } from "./Status";
import { Said } from "./Shell";

const mendText = (d: DriftReport["differences"][number]): string => {
  if (d.mended) return `Mended: ${d.mend}.`;
  return d.mend === "none" ? "Not mended; there is nothing to work out again." : `Not mended yet; it can be mended by: ${d.mend}.`;
};

const diffWord = (n: number): string => `${n} ${n === 1 ? "difference" : "differences"}`;

/** Cost per accepted change: every figure and sentence is the server's. data null with missing: the read was refused or is not there. */
export function CostPerChange({ data, missing, limit, busy, onLimit, onSave, onRemove }: { data: CostAnswer | null; missing?: string | null; limit: string; busy?: boolean; onLimit: (v: string) => void; onSave: () => void; onRemove: () => void }) {
  const usd = Number(limit);
  return (
    <>
      <h3>Cost per accepted change</h3>
      {missing ? <p className="lk-f3 lk-sm">{missing}</p> : !data ? <p className="lk-f3 lk-sm" role="status">Reading the cost.</p> : <>
        {data.only_your_repositories ? <p className="lk-f3 lk-sm">Only the repositories you can open.</p> : null}
        {data.windows.length ? <ul>
          {data.windows.map((w) => <li key={w.from}><span className="lk-f3">From {day(w.from)}: </span>{w.say}{w.over === true ? <> <Tag>over</Tag></> : null}</li>)}
        </ul> : <p className="lk-f3 lk-sm">Cost per accepted change is not known.</p>}
        <p className="lk-f3 lk-sm">{data.say}</p>
        {data.available && data.can.set ? <>
          <TextField width="s" label="Limit per accepted change, in US dollars" type="number" min="0" step="any" value={limit} onChange={(e) => onLimit(e.target.value)} />
          <div className="lk-acts">
            <Button small busy={busy} disabled={!(Number.isFinite(usd) && usd > 0)} onClick={onSave}>Save</Button>
            <Button small disabled={busy || data.limit_usd === null} onClick={onRemove}>Remove</Button>
          </div>
        </> : null}
      </>}
    </>
  );
}

function CostSection() {
  const [data, setData] = useState<CostAnswer | null>(null), [missing, setMissing] = useState<string | null>(null), [limit, setLimit] = useState("");
  const { busy, said, act } = useAct();
  const show = (a: CostAnswer): void => { setData(a); setLimit(a.limit_usd === null ? "" : String(a.limit_usd)); };
  useEffect(() => {
    let live = true;
    getCostLimit().then((a) => { if (live) show(a); }, () => { if (live) setMissing("Cost per accepted change is not available on this Hub."); });
    return () => { live = false; };
  }, []);
  return (
    <>
      <CostPerChange data={data} missing={missing} limit={limit} busy={busy} onLimit={setLimit}
        onSave={() => void act(async () => { show(await setCostLimit(Number(limit))); return "Limit saved."; })}
        onRemove={() => void act(async () => { show(await removeCostLimit()); return "Limit removed."; })} />
      <Said said={said} />
    </>
  );
}

export function DriftLine({ check, canCheck }: { check: MontricsPage["check"]; canCheck?: boolean }) {
  const [report, setReport] = useState<DriftReport | null>(null), [allowed, setAllowed] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const { busy, said, act } = useAct();
  useEffect(() => {
    if (canCheck !== undefined) return;
    let live = true;
    probeWhoami().then((r) => {
      if (!live) return;
      const who = r.body as WhoAmI | null;
      setAllowed(r.status === 404 || (r.status === 200 && who?.kind !== "service" && who?.held_to == null && mayAdminister(who)));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [canCheck]);
  // the read is what makes the check: none yet, or one older than an hour, is made now; when it cannot be, the line says what was known
  const [asking, setAsking] = useState(false), [denied, setDenied] = useState(false);
  const readTurn = useRef(0);
  const isOld = (stamp: string | null): boolean => {
    const age = stamp ? Date.now() - Date.parse(stamp) : NaN;
    return !Number.isFinite(age) || age < 0 || age > 3_600_000;
  };
  const look = useCallback((): void => {
    const my = ++readTurn.current;
    setAsking(true); setProblem(null);
    void getMontricsCheck().then((r) => {
      if (my === readTurn.current) { setReport(r); setDenied(false); }
    }, (e: unknown) => {
      if (my !== readTurn.current) return;
      if (e instanceof HttpError && [401, 403, 404].includes(e.status)) { setReport(null); setDenied(true); }
      else setProblem((e as Error).message);
    }).finally(() => { if (my === readTurn.current) setAsking(false); });
  }, []);
  useEffect(() => {
    if (isOld(check.checked_at)) look();
    return () => { ++readTurn.current; };
  }, [check.checked_at, look]);
  const newest = report && (!check.checked_at || Date.parse(report.checked_at) >= Date.parse(check.checked_at)) ? report : null;
  const n = newest ? newest.differences.length : check.differences;
  const when = newest?.checked_at ?? check.checked_at;
  const line = when === null ? asking ? "Comparing recorded metrics." : "No metrics comparison is available."
    : `${isOld(when) ? "Previous comparison" : "Compared"} ${ago(when)}. ${n === null ? "Difference count unavailable" : n === 0 ? "No differences recorded in scope" : diffWord(n)}.`;
  const again = (): void => void act(async () => {
    const my = ++readTurn.current;
    setAsking(false); setProblem(null);
    const r = await runMontricsCheck();
    if (my === readTurn.current) { setReport(r); setDenied(false); }
    return "Metrics comparison recorded.";
  });
  const list = newest?.differences.length ? newest.differences : null;
  const cols: Column<DriftReport["differences"][number]>[] = [
    { key: "what", label: "What", cell: (d) => <span className="lk-long">{d.what}</span> },
    { key: "a", label: "One place", cell: (d) => <span className="lk-long">{d.a.where}: {d.a.value}</span> },
    { key: "b", label: "Another place", cell: (d) => <span className="lk-long">{d.b.where}: {d.b.value}</span> },
    { key: "mend", label: "Mended", cell: mendText },
  ];
  return (
    <section className="lk-sect" data-testid="drift">
      <h2>Metrics reconciliation</h2>
      {denied ? <Note icon="lock">This sign-in cannot read the comparison details.</Note> : <>
        <p className="lk-f3 lk-sm" role="status">{line}</p>
        {newest?.not_compared ? <p className="lk-f3 lk-sm">Some records could not be compared.</p> : null}
        <div className="lk-acts">
          {n || problem || isOld(when) ? <Button small disabled={busy || asking} onClick={look}>{n && !list ? "Show recorded differences" : "Refresh comparison"}</Button> : null}
          {(canCheck ?? allowed) ? <Button small busy={busy} disabled={asking} onClick={again}>Check now</Button> : null}
        </div>
        {(canCheck ?? allowed) ? <p className="lk-f3 lk-sm">A new check can recalculate metrics from stored run events.</p> : null}
      </>}
      <Said said={said} />
      {problem ? <Note tone="bad">{problem}</Note> : null}
      {!denied && list ? <DataTable label={`${diffWord(list.length)} found`} flush wrap columns={cols} rows={list} rowId={(d) => JSON.stringify([d.what, d.a.where, d.b.where])}
        summary={(d) => ({ title: d.what, facts: `${d.a.where}: ${d.a.value} · ${d.b.where}: ${d.b.value} · ${mendText(d)}` })} /> : null}
      <CostSection />
    </section>
  );
}
