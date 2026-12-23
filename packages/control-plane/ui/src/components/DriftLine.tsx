// One line at the foot of Montrics: when the numbers were last compared across the places that show them, and what differed.
// "Check now" is shown only to someone the server allows (org:admin or the owner): GET answers the stored report (a new one when it is an hour old), POST makes it again.
import { useEffect, useState } from "react";
import { getMontricsCheck, probeWhoami, runMontricsCheck, type DriftReport, type MontricsPage, type WhoAmI } from "../api";
import { useAct } from "../lib/data";
import { ago, mayAdminister } from "../lib/model";
import { Button } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Note } from "./Status";
import { Said } from "./Shell";

const mendText = (d: DriftReport["differences"][number]): string => {
  if (d.mended) return `Mended: ${d.mend}.`;
  return d.mend === "none" ? "Not mended; there is nothing to work out again." : `Not mended yet; it can be mended by: ${d.mend}.`;
};

const diffWord = (n: number): string => `${n} ${n === 1 ? "difference" : "differences"}`;

export function DriftLine({ check, canCheck }: { check: MontricsPage["check"]; canCheck?: boolean }) {
  const [report, setReport] = useState<DriftReport | null>(null), [allowed, setAllowed] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const { busy, said, act } = useAct();
  useEffect(() => {
    if (canCheck !== undefined) return;
    let live = true;
    probeWhoami().then((r) => { if (live && r.status === 200) setAllowed(mayAdminister(r.body as WhoAmI)); else if (live && r.status === 404) setAllowed(true); }).catch(() => undefined);
    return () => { live = false; };
  }, [canCheck]);
  // the read is what makes the check: none yet, or one older than an hour, is made now; when it cannot be, the line says what was known
  const stale = check.checked_at === null || Date.now() - Date.parse(check.checked_at) > 3_600_000;
  const [asking, setAsking] = useState(stale);
  useEffect(() => { if (stale) getMontricsCheck().then(setReport).catch(() => undefined).finally(() => setAsking(false)); }, [stale]);
  const n = report ? report.differences.length : check.differences;
  const when = report ? report.checked_at : check.checked_at;
  const line = when === null ? asking ? "Comparing the places that show these numbers." : "Not checked yet." : `Checked ${ago(when)}: ${n === 0 ? "everything agrees" : diffWord(n ?? 0)}.`;
  const look = (): void => { setProblem(null); getMontricsCheck().then(setReport).catch((e: Error) => setProblem(e.message)); };
  const again = (): void => void act(async () => { const r = await runMontricsCheck(); setReport(r); return `Checked just now: ${r.differences.length === 0 ? "everything agrees" : diffWord(r.differences.length)}.`; });
  const list = report && report.differences.length > 0 ? report.differences : null;
  const cols: Column<DriftReport["differences"][number]>[] = [
    { key: "what", label: "What", cell: (d) => <span className="lk-long">{d.what}</span> },
    { key: "a", label: "One place", cell: (d) => <span className="lk-long">{d.a.where}: {d.a.value}</span> },
    { key: "b", label: "Another place", cell: (d) => <span className="lk-long">{d.b.where}: {d.b.value}</span> },
    { key: "mend", label: "Mended", cell: mendText },
  ];
  return (
    <section className="lk-sect" data-testid="drift">
      {n ? <Note>{line}{" "}<Button small kind="plain" onClick={look}>Show the differences</Button></Note> : <p className="lk-f3 lk-sm">{line}</p>}
      {(canCheck ?? allowed) ? <p><Button small busy={busy} onClick={again}>Check now</Button></p> : null}
      <Said said={said} />
      {problem ? <Note tone="bad">{problem}</Note> : null}
      {list ? <DataTable label={`${diffWord(list.length)} found`} flush columns={cols} rows={list} rowId={(d) => d.what}
        summary={(d) => ({ icon: "needs", title: d.what, facts: `${d.a.where}: ${d.a.value} · ${d.b.where}: ${d.b.value} · ${mendText(d)}` })} /> : null}
    </section>
  );
}
