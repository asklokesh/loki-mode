// Tell a running run something, and ask it to stop after its current step (server routes/steer.ts, loopback only). New file: no component owns
// steering; WorkDetail.tsx places it in the Step in card of a running run's overview. The box reads GET /v1/runs/:source/:run/steer for what the server allows
// (can_steer, can_keep, why_not, can_stop_after_step) and its direction feed, and reads it again whenever the run's event stream brings events, so "direction
// received" turns into applied or not applied without a timer of its own. A server that does not serve the route (a non-loopback bind) shows nothing.
import { Button, TextArea } from "./Controls";
import { Note } from "./Status";
import { useEffect, useRef, useState } from "react";
import { getSteer, notServed, postSteer, sendJson, steerLength, stopAfterStep, STEER_MAX, type SteerState } from "../api";
import { clock, type RunEvent } from "../lib/detail";
import { actionFailure } from "../lib/data";
import { useDraft } from "../lib/started";

const LATE = "The run is past the point where it reads a direction. Write it anyway: Loki keeps it and offers it as the next change when this run ends.";
const KEPT = "Kept. It is offered here when this run ends.";
const REMARK = new Set(["kept", "started", "dropped"]);
const pressRemark = (source: string, run: string, id: string, what: "start" | "drop"): Promise<{ say?: string }> => sendJson("POST", `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/steer/${encodeURIComponent(id)}/${what}`, {});

/** Why the box is closed, in plain words (why_not from the server). */
export const whyNotSentence = (why: string | null): string =>
  why === "run_not_running" ? "The run is not running, so it cannot take a direction."
    : why === "too_late" || why === "wall_frozen" ? LATE
    : why === "direction_pending" ? "Direction received. The run reads it before its next plan or build session; send the next one after that."
    : why === "read_only" ? "Your role lets you read this run, not direct it."
    : "The run cannot take a direction now.";

export interface SteerViewProps {
  st: SteerState; text: string; busy: boolean; msg: { t: string; bad: boolean } | null;
  onText: (t: string) => void; onSend: () => void; onStopAfterStep: () => void;
  onStart?: (id: string) => void; onDrop?: (id: string) => void;
}

/** The card, pure in its props. The Send button is there only while the server says the run can take a direction. */
export function SteerView({ st, text, busy, msg, onText, onSend, onStopAfterStep, onStart, onDrop }: SteerViewProps) {
  // an ended run draws what was kept for it and what was sent in time and never read, and nothing when there is neither
  if (st.why_not === "run_not_running") {
    const kept = st.feed.filter((f) => REMARK.has(f.status));
    const missed = st.feed.filter((f) => f.kind === "direction" && f.status === "not_applied");
    const unread = missed.length ? <ul className="lk-text">{missed.map((f) => <li key={f.id}>{f.preview ? `"${f.preview}" ` : ""}({f.line})</li>)}</ul> : null;
    if (!kept.length) return unread && <div className="lk-sect"><h2 className="lk-h2">Not in this run</h2>{unread}</div>;
    return (
      <div className="lk-sect">
        <h2 className="lk-h2">Kept for the next change</h2>
        <p className="lk-text">You asked for this while it was built. It was not in this run.</p>
        <ul className="lk-text" aria-live="polite">
          {kept.map((f) => (
            <li key={f.id}>
              <span>"{f.preview}" ({f.line})</span>
              {f.status === "kept" && !f.can_start && f.why ? <p className="lk-f2">{f.why}</p> : null}
              {f.status === "kept" ? (
                <div className="lk-line">
                  {f.can_start && f.id ? <Button disabled={busy} onClick={() => onStart?.(f.id!)}>Make this change</Button> : null}
                  {f.id ? <Button disabled={busy} onClick={() => onDrop?.(f.id!)}>Drop</Button> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        {unread}
        {msg ? <Note tone={msg.bad ? "bad" : "ok"}>{msg.t}</Note> : null}
      </div>
    );
  }
  const n = steerLength(text), over = n > STEER_MAX, pending = st.feed.filter((f) => f.kind === "direction" && f.status === "received");
  const stopAsked = st.feed.find((f) => f.kind === "stop_after_step");
  return (
    <div className="lk-sect">
      <h2 className="lk-h2">Tell Loki something</h2>
      <p className="lk-text">Say it in a sentence. Loki reads it once, before the run's next plan or build session, and the feed below says whether it was applied.</p>
      {st.can_steer || st.can_keep ? (
        <>
          {st.can_keep ? <p className="lk-text">{LATE}</p> : null}
          <TextArea kind="text" label="Tell Loki something" value={text} onChange={(e) => onText(e.target.value)} placeholder="For example: keep the public API as it is" />
          <div className="lk-line">
            <span className={over ? "lk-sm" : "lk-f3 lk-sm"}>{n} of {STEER_MAX} characters{over ? ": shorten it to send" : ""}</span>
            <Button kind="main" busy={busy} disabled={over || text.trim() === ""} reason="Write something short first" onClick={onSend}>{st.can_keep ? "Keep it for after this run" : "Send"}</Button>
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

type SteerProps = { source: string; run: string; events: RunEvent[] | null };
export function Steer(props: SteerProps) {
  return <CurrentSteer key={JSON.stringify([props.source, props.run])} {...props} />;
}

function CurrentSteer({ source, run, events }: SteerProps) {
  const [st, setSt] = useState<SteerState | null>(null);
  const [text, setText] = useDraft(`steer.${JSON.stringify([source, run])}`);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [readError, setReadError] = useState<string | null>(null), [retry, setRetry] = useState(0);
  const pending = useRef(false), revision = useRef(0);
  const seen = events?.length ?? 0;
  useEffect(() => {
    let alive = true;
    const read = revision.current;
    getSteer(source, run).then((x) => {
      if (alive && revision.current === read && !pending.current) { setSt(x); setReadError(null); }
    }).catch((e: unknown) => {
      if (alive && revision.current === read && !pending.current) {
        setSt(null);
        setReadError(notServed(e) ? null : (e as Error).message);
      }
    });
    return () => { alive = false; };
  }, [source, run, seen, retry]);
  if (!st) return readError ? <p className="lk-line" role="alert">{readError} <Button small onClick={() => setRetry(n => n + 1)}>Try again</Button></p> : null;
  const act = async (f: () => Promise<string>): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    revision.current++;
    setBusy(true);
    try { setMsg({ t: await f(), bad: false }); } catch (e) { setMsg({ t: actionFailure(e), bad: true }); }
    try { setSt(await getSteer(source, run)); setReadError(null); }
    catch (e) { setSt(null); setReadError((e as Error).message); }
    pending.current = false;
    setBusy(false);
  };
  return <SteerView st={st} text={text} busy={busy} msg={msg} onText={setText}
    onSend={() => void act(async () => { const r = await postSteer(source, run, text); setText(""); if (r.status === "kept") return KEPT; return r.deduped ? "This direction was already sent; it is shown in the feed." : "Direction received. The run reads it before its next plan or build session."; })}
    onStart={(id) => void act(async () => (await pressRemark(source, run, id, "start")).say ?? "This remark was already started.")}
    onDrop={(id) => void act(async () => { await pressRemark(source, run, id, "drop"); return "Dropped."; })}
    onStopAfterStep={() => void act(async () => { const r = await stopAfterStep(source, run); return r.deduped ? "A stop after this step was already asked for." : "Stop requested: the run stops at its next stage boundary and ends as CANCELLED."; })} />;
}
