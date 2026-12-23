// Tell a running run something, and ask it to stop after its current step (server routes/steer.ts, loopback only). New file: no component owns
// steering; WorkDetail.tsx places it in the Step in card of a running run's overview. The box reads GET /v1/runs/:source/:run/steer for what the server allows
// (can_steer, why_not, can_stop_after_step) and its direction feed, and reads it again whenever the run's event stream brings events, so "direction
// received" turns into applied or not applied without a timer of its own. A server that does not serve the route (a non-loopback bind) shows nothing.
import { Button, TextArea } from "./Controls";
import { Note } from "./Status";
import { useEffect, useState } from "react";
import { getSteer, notServed, postSteer, steerLength, stopAfterStep, STEER_MAX, type SteerState } from "../api";
import { clock, type RunEvent } from "../lib/detail";

/** Why the box is closed, in plain words (why_not from the server). */
export const whyNotSentence = (why: string | null): string =>
  why === "run_not_running" ? "The run is not running, so it cannot take a direction."
    : why === "too_late" ? "The run is past its last plan and build session, so nothing is left to read a direction. Stop it after this step and start again with the direction in the task."
    : why === "wall_frozen" ? "The run is writing its frozen acceptance tests. A direction now would make Seal refuse the run, so start again with the direction in the task instead."
    : why === "direction_pending" ? "Direction received. The run reads it before its next plan or build session; send the next one after that."
    : why === "read_only" ? "Your role lets you read this run, not direct it."
    : "The run cannot take a direction now.";

export interface SteerViewProps {
  st: SteerState; text: string; busy: boolean; msg: { t: string; bad: boolean } | null;
  onText: (t: string) => void; onSend: () => void; onStopAfterStep: () => void;
}

/** The card, pure in its props. The Send button is there only while the server says the run can take a direction. */
export function SteerView({ st, text, busy, msg, onText, onSend, onStopAfterStep }: SteerViewProps) {
  const n = steerLength(text), over = n > STEER_MAX, pending = st.feed.filter((f) => f.kind === "direction" && f.status === "received");
  const stopAsked = st.feed.find((f) => f.kind === "stop_after_step");
  return (
    <div className="lk-sect">
      <h2 className="lk-h2">Tell the run something</h2>
      <p className="lk-text">Say it in a sentence. Loki reads it once, before the run's next plan or build session, and the feed below says whether it was applied.</p>
      {st.can_steer ? (
        <>
          <TextArea kind="text" label="Tell the run something" value={text} onChange={(e) => onText(e.target.value)} placeholder="For example: keep the public API as it is" />
          <div className="lk-line">
            <span className={over ? "lk-sm" : "lk-f3 lk-sm"}>{n} of {STEER_MAX} characters{over ? ": shorten it to send" : ""}</span>
            <Button kind="main" busy={busy} disabled={over || text.trim() === ""} reason="Write something short first" onClick={onSend}>Send</Button>
          </div>
        </>
      ) : <p className={pending.length ? "lk-text" : "lk-f3 lk-text"}>{whyNotSentence(st.why_not)}</p>}
      {st.feed.length > 0 ? (
        <ul className="lk-text" aria-live="polite">
          {st.feed.map((f, i) => <li key={`${f.at}-${i}`}><time className="lk-f3 lk-mono" dateTime={f.at}>{clock(f.at)} </time><span>{f.actor ? `${f.actor}: ` : ""}{f.line}{f.preview ? `: "${f.preview}"` : ""}</span></li>)}
        </ul>
      ) : null}
      <div className="lk-line">
        {st.can_stop_after_step ? <Button disabled={busy} onClick={onStopAfterStep}>Stop after this step</Button> : null}
      </div>
      {st.can_stop_after_step ? <p className="lk-f3 lk-sm">Stop after this step lets the current stage finish, then the run ends as CANCELLED. Nothing is killed.</p>
        : stopAsked ? <p className="lk-f3 lk-sm">{stopAsked.line}.</p> : null}
      {msg ? <Note tone={msg.bad ? "bad" : "ok"}>{msg.t}</Note> : null}
    </div>
  );
}

export function Steer({ source, run, events }: { source: string; run: string; events: RunEvent[] | null }) {
  const [st, setSt] = useState<SteerState | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const seen = events?.length ?? 0;
  useEffect(() => { setSt(null); setText(""); setMsg(null); }, [source, run]);
  useEffect(() => {
    let alive = true;
    getSteer(source, run).then((x) => { if (alive) setSt(x); }).catch((e: unknown) => { if (alive && notServed(e)) setSt(null); });
    return () => { alive = false; };
  }, [source, run, seen]);
  if (!st) return null;
  const act = async (f: () => Promise<string>): Promise<void> => {
    setBusy(true);
    try { setMsg({ t: await f(), bad: false }); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); }
    try { setSt(await getSteer(source, run)); } catch { /* keep what is shown */ }
    setBusy(false);
  };
  return <SteerView st={st} text={text} busy={busy} msg={msg} onText={setText}
    onSend={() => void act(async () => { const r = await postSteer(source, run, text); setText(""); return r.deduped ? "This direction was already sent; it is shown in the feed." : "Direction received. The run reads it before its next plan or build session."; })}
    onStopAfterStep={() => void act(async () => { const r = await stopAfterStep(source, run); return r.deduped ? "A stop after this step was already asked for." : "Stop requested: the run stops at its next stage boundary and ends as CANCELLED."; })} />;
}
