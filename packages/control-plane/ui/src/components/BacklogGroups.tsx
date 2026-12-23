// The open issues of a repository, sorted into groups, above the issue list. New file: no component shows the sorted backlog.
import { useEffect, useState } from "react";
import { getBacklog, sortBacklog, type BacklogAnswer, type BacklogRow } from "../lib/backlog";
import { Button } from "./Controls";
import { ErrorNote, Loading } from "./Status";
import { DataTable, type Column } from "./Table";

/** A refused clipboard says nothing; the text stays on the page to select. */
const copy = (t: string): void => { try { void navigator.clipboard?.writeText(t); } catch { /* the text stays on the page */ } };
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const columnsFor = (grp: string): Column<BacklogRow>[] => [
  { key: "issue", label: "Issue", w: 80, cell: (r) => `#${r.issue}` },
  { key: "title", label: "Title", cell: (r) => r.title },
  { key: "why", label: grp === "ask" ? "Question" : "Why", cell: (r) => r.question ? <span>{r.question} <Button small kind="plain" icon="copy" onClick={() => copy(r.question!)}>Copy</Button></span> : r.reason },
  ...(grp === "ready" ? [{ key: "expected", label: "Expected", cell: (r: BacklogRow) => r.expected?.text ?? "No estimate" }] : []),
];

export function BacklogGroups({ repo }: { repo: string }) {
  const [a, setA] = useState<BacklogAnswer | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setA(null);
    setError(null);
    getBacklog(repo).then((r) => { if (live) setA(r); }).catch((e: unknown) => { if (live) setError(said(e)); });
    return () => { live = false; };
  }, [repo]);
  const sort = (): void => {
    setBusy(true);
    setError(null);
    sortBacklog(repo).then(setA).catch((e: unknown) => setError(said(e))).finally(() => setBusy(false));
  };
  if (error && !a) return <ErrorNote what={error} />;
  if (!a) return <Loading what="Reading the sorted backlog" />;
  return (
    <section data-testid="backlog-groups">
      <h2>Backlog sort</h2>
      <p className="lk-f2">{a.say}</p>
      {a.can.sort ? <Button busy={busy} onClick={sort}>{a.sorted_at ? "Sort again" : "Sort"}</Button> : null}
      {error ? <ErrorNote what={error} /> : null}
      {a.groups.map((g) => (
        <div key={g.grp}>
          <h3>{g.name} <span className="lk-f3">{g.rows.length}</span></h3>
          <DataTable label={g.name} columns={columnsFor(g.grp)} rows={g.rows} rowId={(r) => r.issue} flush wrap />
        </div>))}
    </section>
  );
}
