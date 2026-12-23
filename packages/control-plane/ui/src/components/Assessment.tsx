// What modernizing a repository would have to deal with, read from its code. New file: no component shows this reading.
// Assessment {repo}   self-reading: GET /v1/assess. Make and Forget show only when the server says so.
import { useCallback, useEffect, useState } from "react";
import { type AssessAnswer, forgetAssessment, getAssessment, makeAssessment } from "../lib/assess";
import { Button } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";
import { DataTable, usePhone } from "./Table";

/** The two ranges alone, so the column is never cut; the whole sentence with its basis is the total below. */
const short = (e: { usd: [number, number] | null; minutes: [number, number] | null; text: string } | null | undefined): string =>
  !e ? "Not known" : !e.usd ? e.text : `$${e.usd[0].toFixed(2)} to $${e.usd[1].toFixed(2)}${e.minutes ? `, ${e.minutes[0]} to ${e.minutes[1]} min` : ""}`;

export function Assessment({ repo }: { repo: string }) {
  const [a, setA] = useState<AssessAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), phone = usePhone();
  const run = useCallback((call: (repo: string) => Promise<AssessAnswer>) => {
    setBusy(true);
    setErr(null);
    call(repo).then(setA, (e: Error) => setErr(e.message)).finally(() => setBusy(false));
  }, [repo]);
  useEffect(() => { setA(null); run(getAssessment); }, [run]);

  if (err && !a) return <ErrorNote what="The assessment could not be read." action={<Button onClick={() => run(getAssessment)}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the assessment" />;
  const s = a.assessment;
  const make = a.can.make ? <Button kind="main" busy={busy} onClick={() => run(makeAssessment)}>{s ? "Make again" : "Assess"}</Button> : null;
  if (!s) return <>{err ? <Note tone="bad">{err}</Note> : null}<Empty small title="Assessment" action={make}>{a.say}</Empty></>;
  return (
    <section>
      <h2>Assessment</h2>
      <p className="lk-f2">{a.say} <Time at={s.at} /></p>
      {err ? <Note tone="bad">{err}</Note> : null}
      <div className="lk-acts">
        {make}
        {a.can.forget ? <Button busy={busy} onClick={() => run(forgetAssessment)}>Forget</Button> : null}
      </div>
      <h3>Languages</h3>
      <DataTable figures={phone} label="Languages" rows={s.languages} rowId={(r) => r.name} columns={[
        { key: "name", label: "Language", cell: (r) => r.name },
        { key: "files", label: "Files", num: true, cell: (r) => r.files },
        { key: "lines", label: "Lines", num: true, cell: (r) => r.lines },
        { key: "movable", label: "Can be moved", cell: (r) => (r.movable ? "Yes" : "Not yet") },
      ]} />
      <h3>Parts</h3>
      <DataTable figures={phone} wrap label="Parts" rows={s.parts} rowId={(r) => r.name} columns={[
        { key: "name", label: "Part", cell: (r) => r.name },
        { key: "language", label: "Language", cell: (r) => r.language },
        { key: "files", label: "Files", num: true, cell: (r) => r.files },
        { key: "lines", label: "Lines", num: true, cell: (r) => r.lines },
        { key: "expected", label: "Expected", cell: (r) => short(r.expected) },
      ]} />
      {s.total ? <p>In total: {s.total.text}</p> : null}
      <h3>What stands in the way</h3>
      {s.in_the_way.length === 0 ? <p>Nothing was found.</p> : <ul className="lk-long">{s.in_the_way.map((x) => <li key={x}>{x}</li>)}</ul>}
      <h3>Rough order</h3>
      <p className="lk-f2">This order is rough: it only counts how many other parts each part uses.</p>
      <ol className="lk-long">{s.order.map((o) => <li key={o.part}>{o.part}: {o.why}</li>)}</ol>
      <h3>Not read</h3>
      {s.not_read.length === 0 ? <p>Nothing was left unread.</p> : <ul className="lk-long">{s.not_read.map((x) => <li key={x}>{x}</li>)}</ul>}
    </section>
  );
}
