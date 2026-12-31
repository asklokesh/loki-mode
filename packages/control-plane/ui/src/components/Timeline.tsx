// The timeline of one request, from its first signal to what reached users, with the expected benefit and its reading after release.
// New file: no screen reads GET /v1/proposals?timeline, and the proposal cards hold only the current state.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { get, sendJson } from "../api";
import { useAct } from "../lib/data";
import { href } from "../lib/router";
import { Button, Field, Select, TextField } from "./Controls";
import { Said } from "./Shell";
import { Loading, Note, Unread } from "./Status";

interface Line {
  request: string;
  proposals: { id: string; title: string; state: string; expected: { benefit: string; measure: string; unit: string | null; better: "lower" | "higher" } | null; reading: { say: string } | null; suggested_measure: { name: string; unit: string | null } | null }[];
  rows: { at: string | null; kind: string; say: string; source?: string; run?: string }[];
  notes: string[];
}

const at = (iso: string | null): string => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "Time not known");

function ExpectForm({ p, done }: { p: Line["proposals"][number]; done: () => void }) {
  const [benefit, setBenefit] = useState(p.expected?.benefit ?? "");
  const [measure, setMeasure] = useState(p.expected?.measure ?? p.suggested_measure?.name ?? "");
  const [unit, setUnit] = useState((p.expected ? p.expected.unit : p.suggested_measure?.unit) ?? "");
  const [better, setBetter] = useState<"lower" | "higher">(p.expected?.better ?? "lower");
  const { busy, said, act } = useAct(done);
  const save = (e: FormEvent): void => {
    e.preventDefault();
    void act(async () => (await sendJson<{ say: string }>("POST", `/v1/proposals/${encodeURIComponent(p.id)}/decide`, { act: "expect", benefit, measure, unit, better })).say);
  };
  return <form className="lk-field" onSubmit={save}>
    <TextField label="Expected benefit" value={benefit} maxLength={400} onChange={(e) => setBenefit(e.target.value)} />
    <TextField label="Measure" value={measure} maxLength={80} onChange={(e) => setMeasure(e.target.value)} />
    <TextField label="Unit, if it has one" value={unit} maxLength={40} onChange={(e) => setUnit(e.target.value)} />
    <Field label="Better is">{(f) => <Select id={f.id} label="Better is" value={better} options={[{ value: "lower", label: "Lower" }, { value: "higher", label: "Higher" }]} onChange={(v) => setBetter(v === "higher" ? "higher" : "lower")} />}</Field>
    <Button type="submit" busy={busy} disabled={!benefit.trim() || !measure.trim()}>Record what is expected</Button>
    <Said said={said} />
  </form>;
}

/** request: a proposal, a queued piece of work or a change. canState: the reader may state the expected benefit of its proposals. */
export function Timeline({ request, canState = false }: { request: string; canState?: boolean }) {
  const [line, setLine] = useState<Line | null>(null), [problem, setProblem] = useState<string | null>(null);
  const load = useCallback((): void => {
    get<Line>(`/v1/proposals?timeline=${encodeURIComponent(request)}`).then((d) => { setLine(d); setProblem(null); })
      .catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)));
  }, [request]);
  useEffect(() => { setLine(null); load(); }, [load]);
  if (problem) return <Unread what="The timeline could not be read." details={problem} retry={load} />;
  if (!line) return <Loading what="Reading the timeline" />;
  return <div className="lk-block" style={{ overflowWrap: "anywhere" }}>
    {line.notes.map((n) => <Note key={n}>{n}</Note>)}
    {line.proposals.map((p) => <div key={p.id} className="lk-field">
      <strong>{p.title}</strong>
      <div>{p.expected ? `Expected: ${p.expected.benefit} Measure: ${p.expected.measure}, ${p.expected.better} is better.` : "Expected benefit and measure: not stated."}</div>
      {p.reading ? <div>{p.reading.say}</div> : null}
      {canState ? <ExpectForm p={p} done={load} /> : null}
    </div>)}
    <ol>
      {line.rows.map((r, i) => <li key={`${r.at}-${r.kind}-${i}`}>
        <span>{at(r.at)}</span> <span>{r.say}</span>{r.source && r.run ? <> <a className="lk-link" href={href.run(r.source, r.run)}>See the run</a></> : null}
      </li>)}
    </ol>
  </div>;
}
