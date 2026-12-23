// Waiting {repo?}   queued work held behind a piece that touches the same files. New file: no list shows what waits on what.
import { useCallback, useEffect, useState } from "react";
import { getWaiting, type WaitingAnswer, type WaitingRow } from "../lib/footprint";
import { Button } from "./Controls";
import { Empty, ErrorNote, Loading } from "./Status";
import { DataTable, type Column } from "./Table";

export function Waiting({ repo }: { repo?: string }) {
  const [a, setA] = useState<WaitingAnswer | null>(null), [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { getWaiting(repo).then((x) => { setA(x); setErr(null); }).catch((e: unknown) => setErr((e as Error).message)); }, [repo]);
  useEffect(() => { load(); }, [load]);

  if (err && !a) return <ErrorNote what="The waiting work could not be read." action={<Button onClick={load}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the waiting work" />;
  const cols: Column<WaitingRow>[] = [
    { key: "title", label: "Work", cell: (r) => <><strong>{r.title}</strong>{repo ? null : <div className="lk-f3">{r.repo}</div>}</> },
    { key: "why", label: "Why it waits", cell: (r) => `waiting behind ${r.behind}, same files: ${r.shared.join(", ")}` },
  ];
  return (
    <section aria-label="Waiting on the same files">
      <h2>Waiting on the same files</h2>
      <p>{a.say}</p>
      {a.on ? (
        <DataTable<WaitingRow> label="Waiting on the same files" columns={cols} rows={a.rows.filter((r) => r.behind)} rowId={(r) => r.item} flush wrap
          summary={(r) => ({ icon: "inbox", title: r.title, facts: `same files: ${r.shared.join(", ")}` })}
          empty={<Empty icon="list" title="Nothing is waiting">Work that plans to touch the same files as running work is listed here.</Empty>} />
      ) : null}
    </section>
  );
}
