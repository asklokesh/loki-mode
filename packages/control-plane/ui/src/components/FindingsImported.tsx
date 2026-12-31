// FindingsImported {repo?}   self-reading: findings other scanners reported. New file: Holes.tsx draws dependency holes, whose rows and actions differ.
import { useCallback, useEffect, useRef, useState } from "react";
import { expectedCost, fixImported, getImported, setImportedState, type ImportedAnswer, type ImportedRow } from "../lib/findings";
import { Button, Dialog } from "./Controls";
import { sevMark } from "./Holes";
import { LookFirst } from "./Proposals";
import { Empty, ErrorNote, Loading, Note, Tag, Time } from "./Status";
import { DataTable, type Column } from "./Table";
import { actionFailure } from "../lib/data";

type Sev = Parameters<typeof sevMark>[0];

export function FindingsImported({ repo }: { repo?: string }) {
  return <CurrentFindingsImported key={repo ?? ""} repo={repo} />;
}

function CurrentFindingsImported({ repo }: { repo?: string }) {
  const [a, setA] = useState<ImportedAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ t: string; bad: boolean } | null>(null);
  const [ids, setIds] = useState<Set<string>>(new Set()), [quote, setQuote] = useState<{ ids: string[]; cost: string[] } | null>(null), [busy, setBusy] = useState(false), [open, setOpen] = useState<string | null>(null);
  const pending = useRef(false);
  const load = useCallback(() => { getImported(repo).then((x) => { setA(x); setErr(null); }).catch((e: unknown) => { setA(null); setErr((e as Error).message); }); }, [repo]);
  useEffect(() => { load(); }, [load]);
  const act = (start: () => Promise<{ say: string }>): void => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setSaid(null);
    start().then((r) => { setSaid({ t: r.say, bad: false }); setIds(new Set()); setQuote(null); load(); })
      .catch((e: unknown) => { setQuote(null); setSaid({ t: actionFailure(e), bad: true }); load(); })
      .finally(() => { pending.current = false; setBusy(false); });
  };

  if (err && !a) return <ErrorNote what="The imported findings could not be read." action={<Button onClick={load}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the imported findings" />;
  const chosen = a.rows.filter((r) => ids.has(r.key) && r.state === "open");
  const currentIds = chosen.map(r => r.key);
  const cost = a.can.fix && quote && quote.ids.length === currentIds.length && quote.ids.every((id, i) => id === currentIds[i]) ? quote.cost : null;
  const ask = (): void => {
    if (pending.current || !a.can.fix || !chosen.length) return;
    pending.current = true;
    setBusy(true);
    setSaid(null);
    const repos = [...new Set(chosen.map((r) => r.repo))];
    Promise.all(repos.map((x) => expectedCost(x, chosen.filter((r) => r.repo === x).length)))
      .then(value => setQuote({ ids: currentIds, cost: value }))
      .catch((e: unknown) => setSaid({ t: (e as Error).message, bad: true }))
      .finally(() => { pending.current = false; setBusy(false); });
  };
  const decide = (r: ImportedRow) => !a.can.drop || r.state === "closed" ? null : r.state === "open" || r.state === "fixing"
    ? <Button small className="lk-tap" disabled={busy} onClick={() => act(() => setImportedState(r.key, "dropped"))}>Drop</Button>
    : <Button small className="lk-tap" disabled={busy} onClick={() => act(() => setImportedState(r.key, "open"))}>Bring back</Button>;
  const cols: Column<ImportedRow>[] = [
    { key: "sev", label: "How dangerous", w: 130, cell: (r) => sevMark(r.severity as Sev) },
    { key: "what", label: "Finding", cell: (r) => <><strong>{r.rule}</strong><div className="lk-long">{r.text}</div><div className="lk-f3 lk-long">{repo ? "" : `${r.repo} `}{r.file}{r.line === null ? "" : `:${r.line}`} · {r.tool}</div></> },
    { key: "age", label: "First seen", w: 120, from: 1280, cell: (r) => <Time at={r.first_seen} /> },
    { key: "state", label: "Where it stands", w: 130, cell: (r) => <Tag>{r.state}</Tag> },
    { key: "act", label: "Actions", w: 130, cell: (r) => decide(r) },
  ];
  const one = a.rows.find((r) => r.key === open) ?? null;
  return (
    <section aria-label="Imported findings">
      <h2>From other scanners</h2>
      <p>{a.say}</p>
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {a.can.fix && a.rows.length ? <Button kind="main" busy={busy} disabled={!chosen.length} reason="Choose open findings first" onClick={ask}>Start a fix</Button> : null}
      <DataTable<ImportedRow> label="Imported findings" columns={cols} rows={a.rows} rowId={(r) => r.key} flush wrap onOpen={(r) => setOpen(r.key)}
        select={a.can.fix ? { ids, onChange: next => { setIds(next); setQuote(null); }, canSelect: (r) => r.state === "open", column: true } : undefined}
        summary={(r) => ({ title: r.rule, facts: `${r.state} · ${r.file}` })}
        empty={<Empty small icon="list" title="Nothing imported">Run loki control holes import with a SARIF file to list another scanner's findings here.</Empty>} />
      {one ? <Dialog title={one.rule} onClose={() => setOpen(null)} foot={decide(one)}>
        <p>{sevMark(one.severity as Sev)} <Tag>{one.state}</Tag></p>
        <p className="lk-text">{one.text}</p>
        <p className="lk-f3 lk-text">{one.repo} {one.file}{one.line === null ? "" : `:${one.line}`} · {one.tool}</p>
        {a.can.drop && one.state === "open" ? <LookFirst kind="finding" id={one.key} about={one.rule} /> : null}
      </Dialog> : null}
      {cost ? <Dialog title="Start a fix" slim onClose={() => setQuote(null)} foot={<><Button onClick={() => setQuote(null)}>Cancel</Button><Button kind="main" busy={busy} onClick={() => act(() => fixImported(currentIds))}>Start</Button></>}>
        <p>Expected cost, before anything starts:</p>
        {cost.map((c) => <p key={c}>{c}</p>)}
      </Dialog> : null}
    </section>
  );
}
