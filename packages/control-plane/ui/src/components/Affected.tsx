// Who a production deploy affected, with the source, time and period of each number. New file: no component shows it.
import { useEffect, useState } from "react";
import { get } from "../api";
import { ErrorNote, Loading, Note, Time } from "./Status";

type Row = {
  source: string; from: "configured" | "signals"; what: string; value: number | null; unit: string | null; read_at: string | null;
  period: { from: string | null; to: string | null; window_s: number | null };
  limit: { direction: "max" | "min"; limit: number; outside: boolean } | null; stand_in: boolean; note: string | null;
};
type Deploy = { deploy: string; target: string; commit: string; live_from: string; live_until: string | null; rehearsal: boolean; state: "read" | "unknown"; say: string; rows: Row[] };
type Answer = { repo: string; deploys: Deploy[]; say: string };

function RowLine({ r }: { r: Row }) {
  const unit = r.unit ? ` ${r.unit}` : "";
  return (
    <li className="lk-sm">
      <strong>{r.value === null ? "Unknown" : `${r.value}${unit}`}</strong>: {r.what}, from {r.source}{r.stand_in ? " (test copy)" : ""}.
      {r.read_at ? <> {r.from === "signals" ? "Last received" : "Read"} <Time at={r.read_at} />.</> : null}
      {r.period.from && r.period.to ? <> Signals from <Time at={r.period.from} /> to <Time at={r.period.to} />.</> : null}
      {r.period.window_s ? ` Declared period: ${r.period.window_s} seconds.` : ""}
      {r.limit ? ` ${r.limit.outside ? "Outside" : "Within"} the declared ${r.limit.direction === "max" ? "maximum" : "minimum"} of ${r.limit.limit}${unit}.` : ""}
      {r.note ? <span className="lk-f2"> {r.note}</span> : null}
    </li>
  );
}

export function Affected({ repo, deploy }: { repo: string; deploy?: string }) {
  const path = `/v1/ship/affected?repo=${encodeURIComponent(repo)}${deploy ? `&deploy=${encodeURIComponent(deploy)}` : ""}`;
  const [got, setGot] = useState<{ path: string; answer?: Answer; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    get<Answer>(path).then(
      (answer) => { if (live) setGot({ path, answer }); },
      (e: unknown) => { if (live) setGot({ path, error: e instanceof Error ? e.message : String(e) }); },
    );
    return () => { live = false; };
  }, [path]);
  if (!got || got.path !== path) return <Loading what="Reading who was affected" rows={2} />;
  if (!got.answer) return <ErrorNote what={got.error ?? "It could not be read."} />;
  const a = got.answer;
  if (!a.deploys.length) return <p className="lk-f2 lk-sm">{a.say}</p>;
  return (
    <>
      {a.deploys.map((d) => (
        <section key={d.deploy} aria-label={`Who was affected on ${d.target}`}>
          <h3>{d.target}, build {d.commit.slice(0, 12)}</h3>
          <p className="lk-f2 lk-sm">Live from <Time at={d.live_from} />{d.live_until ? <> until <Time at={d.live_until} /></> : null}.</p>
          {d.state === "unknown" ? <Note tone="warn">{d.say}</Note> : <p className="lk-sm">{d.say}</p>}
          {d.rows.length ? <ul>{d.rows.map((r, i) => <RowLine key={i} r={r} />)}</ul> : null}
        </section>
      ))}
    </>
  );
}
