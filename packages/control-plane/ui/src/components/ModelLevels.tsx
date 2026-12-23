// The level table and the Choose for me switch. New file: a part of its own that Settings places.
import { useCallback, useEffect, useState } from "react";
import { getLevels, type LevelsAnswer } from "../lib/model_levels";
import { getSwitches, setSwitch } from "../lib/switches";
import { Button, Switch } from "./Controls";
import { Empty, ErrorNote, Loading, Tag } from "./Status";
import { DataTable, type Column } from "./Table";

type LevelRow = LevelsAnswer["rows"][number];
type Switches = Awaited<ReturnType<typeof getSwitches>>;

const COLUMNS: Column<LevelRow>[] = [
  { key: "model", label: "Model", cell: (r) => <>{r.model} {r.would_choose ? <Tag tone="ok">Would choose</Tag> : null}</> },
  { key: "kind", label: "Kind of change", cell: (r) => r.kind },
  { key: "kept", label: "Held up", cell: (r) => r.kept_text },
  { key: "cost", label: "Cost per kept change", num: true, cell: (r) => (r.enough ? r.cost_per_kept : "") },
];

export function ModelLevels() {
  const [data, setData] = useState<{ levels: LevelsAnswer; switches: Switches } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setError(null);
    Promise.all([getLevels(), getSwitches()]).then(([levels, switches]) => setData({ levels, switches }), (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const choose = (on: boolean): void => {
    setBusy(true);
    setSwitch("choose_model", on).then((switches) => setData((d) => (d ? { ...d, switches } : d)), (e: Error) => setError(e.message)).finally(() => setBusy(false));
  };
  const on = data?.switches.switches.find((s) => s.name === "choose_model")?.on ?? false;
  return (
    <section className="lk-sect" aria-label="Models">
      <h2>Models</h2>
      {error ? <ErrorNote what={error} action={<Button onClick={load}>Try again</Button>} /> : null}
      {!data ? (error ? null : <Loading what="Reading what each model did" rows={3} />) : (
        <>
          <p>{data.levels.say}</p>
          <DataTable label="Models" columns={COLUMNS} rows={data.levels.rows} rowId={(r) => `${r.model}|${r.kind}`} flush
            summary={(r) => ({ icon: "user", title: r.model, facts: r.enough ? `${r.kept_text}, ${r.cost_per_kept} per kept change` : r.kept_text })}
            empty={<Empty title="No work by any model in this period" />} />
          <p className="lk-f3">{data.levels.note}</p>
          <p>Choose for me <Switch label="Choose for me" checked={on} disabled={busy || !data.switches.can.set} onChange={choose} /></p>
          <p className="lk-f3">When on, Loki names the model it would choose for each kind of change here; it does not yet change which model a run uses, and the checker's models are never chosen.</p>
        </>
      )}
    </section>
  );
}
