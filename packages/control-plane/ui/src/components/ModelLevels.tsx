// The level table behind the Choose for me switch, which Settings draws. New file: a part of its own that Settings places.
import { useCallback, useEffect, useState } from "react";
import { getChoiceOf, getLevels, type LevelsAnswer } from "../lib/model_levels";
import { Button } from "./Controls";
import { Empty, Loading, Tag, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

type LevelRow = LevelsAnswer["rows"][number];

const ALL = "all changes";
const kindName = (kind: string): string => kind.replace("user-interface", "user interface");

/** One row per model for all changes; an open model is followed by its kinds. */
const columns = (open: ReadonlySet<string>, toggle: (r: LevelRow) => void): Column<LevelRow>[] => [
  { key: "model", label: "Model", cell: (r) => (r.kind === ALL ? <><button type="button" aria-expanded={open.has(r.model)} onClick={() => toggle(r)}>{r.model}</button> {r.would_choose ? <Tag tone="ok">Would choose</Tag> : null}</> : null) },
  { key: "kind", label: "Kind of change", cell: (r) => kindName(r.kind) },
  { key: "kept", label: "Held up", cell: (r) => r.kept_text },
  { key: "cost", label: "Cost per kept change", num: true, cell: (r) => (r.enough ? r.cost_per_kept : "") },
];

/** The model that built one run and why; nothing when none was picked or choosing is off. */
export function BuiltBy(p: { runId: string }) {
  const [say, setSay] = useState("");
  useEffect(() => {
    let live = true;
    setSay("");
    getChoiceOf(p.runId).then((a) => { if (live) setSay(a.say); }, () => { /* off, or an older Hub: the line is left out */ });
    return () => { live = false; };
  }, [p.runId]);
  return say ? <p className="lk-f3">{say.replace(/^b/, "B")}</p> : null;
}

export function ModelLevels() {
  const [data, setData] = useState<LevelsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (r: LevelRow): void => setOpen((o) => { const next = new Set(o); if (!next.delete(r.model)) next.add(r.model); return next; });
  const load = useCallback(() => {
    setError(null);
    getLevels().then(setData, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const rows = (data?.rows ?? []).filter((r) => r.kind === ALL).flatMap((r) => [r, ...(open.has(r.model) ? (data?.rows ?? []).filter((k) => k.model === r.model && k.kind !== ALL) : [])]);
  return (
    <section className="lk-sect" aria-label="Models">
      {error ? <Unread what="The model levels could not be read." details={error} retry={load} /> : null}
      {!data ? (error ? null : <Loading what="Reading what each model did" rows={3} />) : (
        <>
          {rows.length ? <p>{data.say}</p> : null}
          <DataTable label="Models" columns={columns(open, toggle)} rows={rows} onPeek={toggle} rowId={(r) => `${r.model}|${r.kind}`} flush
            summary={(r) => ({ icon: "user", title: r.kind === ALL ? r.model : `${r.model}, ${kindName(r.kind)}`, facts: r.enough ? `${r.kept_text}, ${r.cost_per_kept} per kept change` : r.kept_text })}
            empty={<Empty small title="No work by any model in this period" />} />
          {rows.length ? <p className="lk-f3">{data.note}</p> : null}
          <p className="lk-f3">When on, Loki picks the builder's model as work starts here or on a machine joined to this Hub. A model that a person or the project names always wins, and the checker's models are never chosen.</p>
        </>
      )}
    </section>
  );
}
