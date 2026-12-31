// The level table behind the Choose for me switch, which Settings draws. New file: a part of its own that Settings places.
import { useCallback, useEffect, useState } from "react";
import { day } from "../lib/model";
import { getChoiceOf, getLevels, getModelRates, rateChange, type LevelsAnswer, type ModelRatesAnswer } from "../lib/model_levels";
import { Button } from "./Controls";
import { Empty, FactList, Loading, Tag, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

type LevelRow = LevelsAnswer["rows"][number];

const ALL = "all changes";
const kindName = (kind: string): string => kind.replace("user-interface", "user interface");

/** One row per model for all changes; an open model is followed by its kinds. */
const columns = (open: ReadonlySet<string>, toggle: (r: LevelRow) => void): Column<LevelRow>[] => [
  { key: "model", label: "Model", cell: (r) => (r.kind === ALL ? <><button type="button" aria-expanded={open.has(r.model)} onClick={() => toggle(r)}>{r.model}</button> {r.would_choose ? <Tag>Would choose</Tag> : null}</> : null) },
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

/** The name the levels rows give a model that was not recorded (loki-ts measures/compute.ts). */
const UNRECORDED = "Model not recorded";

/** What opened model rows gain: accepted and held per window. A model not recorded that has no row to open is shown as soon as any model is in the table or the rates.
 *  rates null: still reading; "none": the Hub refused or has no such read. Pure. */
export function ModelRatesView({ rates, open, listed }: { rates: ModelRatesAnswer | "none" | null; open: ReadonlySet<string>; listed: readonly string[] }) {
  if (rates === null) return null;
  if (rates === "none") return open.size ? <p className="lk-f3">Accepted and held per window: not available on this Hub.</p> : null;
  const shown = rates.models.filter((m) => (m.model === null ? open.has(UNRECORDED) || !listed.includes(UNRECORDED) : open.has(m.model)));
  if (!shown.length) return null;
  return (
    <>
      <p className="lk-f3">{rates.say}{rates.only_your_repositories ? " Only the repositories you can open." : ""}</p>
      {shown.map((m) => (
        <div key={m.model ?? ""} className="lk-block">
          <h3>{m.model ?? "model not recorded"}</h3>
          <FactList items={m.windows.map((w): [string, string] => [`${rates.window_days} days from ${day(w.from)}`, `accepted: ${w.accepted.text}; held: ${w.held.text}`])} />
          {(["accepted", "held"] as const).map((k) => { const say = rateChange(k, m.windows); return say ? <p key={k}>{say}</p> : null; })}
        </div>
      ))}
    </>
  );
}

export function ModelLevels() {
  const [data, setData] = useState<LevelsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (r: LevelRow): void => setOpen((o) => { const next = new Set(o); if (!next.delete(r.model)) next.add(r.model); return next; });
  const [rates, setRates] = useState<ModelRatesAnswer | "none" | null>(null);
  const load = useCallback(() => {
    setError(null);
    getModelRates().then((r) => setRates(Array.isArray(r?.models) ? r : "none"), () => setRates("none"));
    getLevels().then(setData, (e: Error) => { setData(null); setError(e.message); });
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
            summary={(r) => ({ title: r.kind === ALL ? r.model : `${r.model}, ${kindName(r.kind)}`, facts: r.enough ? `${r.kept_text}, ${r.cost_per_kept} per kept change` : r.kept_text })}
            empty={<Empty small title="No work by any model in this period" />} />
          <ModelRatesView rates={rates} open={open} listed={rows.map((r) => r.model)} />
          {rows.length ? <p className="lk-f3">{data.note}</p> : null}
          <p className="lk-f3">These levels describe past work. Availability and approved model endpoints are checked when work starts. A model named by the person or project takes precedence.</p>
        </>
      )}
    </section>
  );
}
