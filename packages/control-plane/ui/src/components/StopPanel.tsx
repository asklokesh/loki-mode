// The stop panel on the Runners page: one sentence while a stop is in force, what it reached and what stays alive behind an expander, a "Stop everything"
// button that asks for a reason and a second click, and a "Lift" button per stop. Calls POST /v1/stop and POST /v1/stop/:id/lift (routes/stop.ts).
import { useEffect, useState } from "react";
import { getStops, liftStopById, postStop, type StopView } from "../api";
import { ago } from "../lib/model";

const where = (s: StopView): string => (s.kind === "all" ? "everything" : `${s.kind} ${s.target}`);
export const stopSentence = (s: StopView): string => `Stopped by ${s.by} ${ago(s.at)}${s.reason ? `: ${s.reason.trim().replace(/[.\s]+$/, "")}` : ""}`;

export function StopPanelView({ stops, err, busy, asking, reason, onAsk, onReason, onGo, onCancel, onLift }: {
  stops: StopView[] | null; err: string | null; busy: boolean; asking: boolean; reason: string;
  onAsk: () => void; onReason: (v: string) => void; onGo: () => void; onCancel: () => void; onLift: (id: string) => void;
}) {
  const open = (stops ?? []).filter((s) => !s.lifted_at);
  return (
    <div className="card stoppanel">
      <h2>Stop</h2>
      {err ? <div className="err" role="status">{err}</div> : null}
      {open.length === 0 ? <p className="plain">Nothing is stopped. Stopping ends every box and every Hub login of the runners it covers, and nothing starts again until a person lifts it.</p> : null}
      {open.map((s) => (
        <div key={s.id} className="stoprow">
          <p className="plain"><span title={s.at}>{stopSentence(s)}</span> ({where(s)}).</p>
          <details>
            <summary>What it reached</summary>
            <p className="plain">Reached {s.reached.gates} gates, {s.reached.boxes} boxes and {s.reached.items} queue items.</p>
            {s.reached.not_reached.length ? <><p className="plain">Not reached:</p><ul className="plainlist">{s.reached.not_reached.map((x) => <li key={x}>{x}</li>)}</ul></> : <p className="plain">Everything it tried was reached.</p>}
            <p className="plain">Still alive:</p>
            <ul className="plainlist">{s.reached.still_alive.map((x) => <li key={x}>{x}</li>)}</ul>
          </details>
          <div className="btns"><button type="button" className="btn" disabled={busy} onClick={() => onLift(s.id)}>Lift</button></div>
        </div>
      ))}
      {asking ? (
        <div className="steer">
          <label className="plain" htmlFor="stop-why">Why are you stopping everything?</label>
          <input id="stop-why" type="text" value={reason} maxLength={500} onChange={(e) => onReason(e.target.value)} />
          <div className="btns">
            <button type="button" className="btn pri" disabled={busy || reason.trim() === ""} onClick={onGo}>{busy ? "Stopping" : "Yes, stop everything now"}</button>
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
          </div>
        </div>
      ) : <div className="btns"><button type="button" className="btn" disabled={busy} onClick={onAsk}>Stop everything</button></div>}
    </div>
  );
}

export function StopPanel({ tick = 0 }: { tick?: number }) {
  const [stops, setStops] = useState<StopView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    getStops().then((r) => { if (alive) setStops(r.stops); }, () => { if (alive) setStops(null); }); // an older Hub has no /v1/stop: no panel
    return () => { alive = false; };
  }, [tick, again]);
  // a stop that was refused stopped nothing: what was refused and the reason that was typed stay until the next try
  const done = (p: Promise<unknown>): void => { setBusy(true); setErr(null); p.then(() => { setAsking(false); setReason(""); }, (e: unknown) => setErr((e as Error).message)).finally(() => { setBusy(false); setAgain((n) => n + 1); }); };
  if (stops === null && !err) return null;
  return <StopPanelView stops={stops} err={err} busy={busy} asking={asking} reason={reason} onAsk={() => setAsking(true)} onReason={setReason} onCancel={() => { setAsking(false); setReason(""); setErr(null); }} onGo={() => done(postStop("all", reason.trim()))} onLift={(id) => done(liftStopById(id))} />;
}
