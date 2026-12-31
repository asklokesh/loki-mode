// What modernizing a repository would have to deal with, read from its code. New file: no component shows this reading.
// Assessment {repo}   step 1 of the Move tab; self-reading: GET /v1/assess. Read and Forget show only when the server says so.
import { amountText } from "../lib/model";
import { useCallback, useEffect, useState } from "react";
import { type AssessAnswer, forgetAssessment, getAssessment, leadOf, makeAssessment, movableParts } from "../lib/assess";
import { Button, ConfirmDialog, MenuButton } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";
import { DataTable } from "./Table";

/** The two ranges alone, so the column is never cut; the whole sentence with its basis is the total below. */
const short = (e: { usd: [number, number] | null; minutes: [number, number] | null; text: string } | null | undefined): string =>
  !e ? "Not known" : !e.usd ? e.text : `${amountText(e.usd[0])} to ${amountText(e.usd[1])}${e.minutes ? `, ${e.minutes[0]} to ${e.minutes[1]} min` : ""}`;

export function Assessment({ repo }: { repo: string }) {
  return <RepositoryAssessment key={repo} repo={repo} />;
}

function RepositoryAssessment({ repo }: { repo: string }) {
  const [a, setA] = useState<AssessAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [forget, setForget] = useState(false);
  const run = useCallback((call: (repo: string) => Promise<AssessAnswer>) => {
    setBusy(true);
    setErr(null);
    call(repo).then(setA, (e: Error) => setErr(e.message)).finally(() => setBusy(false));
  }, [repo]);
  useEffect(() => { setA(null); run(getAssessment); }, [run]);

  if (err && !a) return <ErrorNote what="The assessment could not be read." action={<Button onClick={() => run(getAssessment)}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the assessment" />;
  const s = a.assessment;
  const make = a.can.make ? <Button kind="main" busy={busy} onClick={() => run(makeAssessment)}>{s ? "Assess again" : "Assess this repository"}</Button> : null;
  if (!s) return <>{err ? <Note tone="bad">{err}</Note> : null}<Empty small title="Assessment" action={make}>{a.say}</Empty></>;
  const first = movableParts(s)[0];
  return (
    <section>
      <p className="lk-f2 lk-long">{repo} · Recorded <Time at={s.at} /> · Commit <code>{s.commit.slice(0, 7)}</code></p>
      <p>{leadOf(s)}</p>
      {s.systems?.map((x) => <p key={x} className="lk-long">{x}</p>)}
      {first ? <p>To start, open New work and ask Loki to move {first}.</p> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
      <div className="lk-acts">
        {make}
        {a.can.forget ? <MenuButton label="More" items={[{ label: "Forget this assessment", harm: true, disabled: busy, onSelect: () => setForget(true) }]} /> : null}
      </div>
      {forget && a.can.forget ? <ConfirmDialog title="Forget the saved assessment?" say={`This removes the recorded assessment for ${repo} at commit ${s.commit.slice(0, 7)}.`}
        verb="Forget assessment" busy={busy} onClose={() => setForget(false)} onConfirm={() => { setForget(false); run(forgetAssessment); }} /> : null}
      <details>
      <summary className="lk-tap">How this was counted</summary>
      <p className="lk-f2">{a.say}</p>
      <h3>Languages</h3>
      <DataTable label="Languages" rows={s.languages} rowId={(r) => r.name} columns={[
        { key: "name", label: "Language", cell: (r) => r.name },
        { key: "files", label: "Files", num: true, cell: (r) => r.files },
        { key: "lines", label: "Lines", num: true, cell: (r) => r.lines },
        { key: "movable", label: "Can be moved", cell: (r) => (r.movable ? "Yes" : "Not yet") },
      ]} />
      <h3>Parts</h3>
      <DataTable wrap label="Parts" rows={s.parts} rowId={(r) => r.name} columns={[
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
      </details>
    </section>
  );
}
