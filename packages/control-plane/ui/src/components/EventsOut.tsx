// The events-out row of the Doors block: the one address, Test and Remove, and the newest events. New file: no screen part shows events sent out.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { actOnSent, addStation, getEvents, getStations, liftAsk, removeEvents, removeStation, setEvents, testEvents, testStation, type EventsAnswer, type SentRow, type StationsAnswer } from "../lib/events";
import { Button, TextField, CopyButton, ConfirmDialog, Tip } from "./Controls";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const columns: Column<SentRow>[] = [
  { key: "type", label: "Event", cell: (r) => r.type.replace(/^dev\.loki\./, "") },
  { key: "subject", label: "About", cell: (r) => <span className="lk-long lk-cut">{r.subject}</span> },
  { key: "state", label: "State", cell: (r) => { const word = r.state === "sent" ? "Sent" : r.state === "failed" ? "Failed" : "Sending"; const said = r.state === "failed" ? `${word}, ${r.tries ?? 1} ${(r.tries ?? 1) === 1 ? "try" : "tries"}${r.stopped ? ", stopped" : ""}` : word; return r.note ? <Tip text={r.note}>{said}</Tip> : said; } },
  { key: "at", label: "When", cell: (r) => <Time at={r.at} /> },
];

export function OwnSteps() {
  const [data, setData] = useState<StationsAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [name, setName] = useState(""), [address, setAddress] = useState(""), [secret, setSecret] = useState(""), [busy, setBusy] = useState(false);
  const [reviewLift, setReviewLift] = useState<string | null>(null);
  const load = useCallback(() => { setErr(null); getStations().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<StationsAnswer>) => {
    setBusy(true);
    void p.then((a) => { setData(a); setSaid({ ok: true, text: a.say }); }, (e) => setSaid({ ok: false, text: why(e) })).finally(() => setBusy(false));
  };
  if (err) return <Unread what="Your own steps could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading your own steps" />;
  const open = data.asks.filter((a) => a.state === "asked" || a.state === "hold");
  const lifting = data.can.lift && data.on ? open.find(a => a.id === reviewLift) : undefined;
  return (
    <section className="lk-blocks" aria-label="Your own steps">
      <p>{data.say}</p>
      {data.stations.map((s) => (
        <p key={s.id}>
          <strong>{s.name}</strong> <span className="lk-long lk-cut">{s.address}</span> <span className="lk-f3">{s.state === "on" ? "On" : "Off"}{s.last_answer ? <>, last answer {s.last_answer.state} <Time at={s.last_answer.at} /></> : ", no answer yet"}{s.last_test ? `. Last test ${plainTimes(s.last_test)}` : ""}</span>
          {data.can.set && data.on ? <Button busy={busy} onClick={() => change(testStation(s.id))}>Test</Button> : null}
          {data.can.set ? <Button kind="harm" busy={busy} onClick={() => change(removeStation(s.id))}>Remove</Button> : null}
        </p>
      ))}
      {open.map((a) => (
        <p key={a.id}>
          {a.station} {a.state === "hold" ? "holds" : "was asked about"} <span className="lk-long lk-cut">{a.change_id}</span> <span className="lk-f3">asked <Time at={a.asked_at} />{a.note ? `. ${a.note}` : ""}</span>
          {data.can.lift && data.on ? <Button busy={busy} onClick={() => setReviewLift(a.id)}>Review passing this step</Button> : null}
        </p>
      ))}
      {lifting ? <ConfirmDialog key={lifting.id} title={`Pass the step at ${lifting.station}?`}
        say={`This allows change ${lifting.change_id} to continue past this step without the station’s approval.`}
        verb="Pass this step" busy={busy} onClose={() => setReviewLift(null)}
        onConfirm={() => { setReviewLift(null); change(liftAsk(lifting.id)); }} /> : null}
      {data.can.set && data.on ? (
        <div className="lk-blocks">
          <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField kind="url" label="Address" help="https, or http to this computer" value={address} onChange={(e) => setAddress(e.target.value)} />
          <TextField kind="code" label="Secret name" help="The name of the value that signs each ask and answer" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <Button kind="main" busy={busy} disabled={!name.trim() || !address.trim() || !secret.trim()} onClick={() => change(addStation(name.trim(), address.trim(), secret.trim()))}>Add</Button>
        </div>
      ) : null}
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
    </section>
  );
}

export function EventsOut() {
  const [data, setData] = useState<EventsAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [address, setAddress] = useState(""), [secret, setSecret] = useState(""), [busy, setBusy] = useState(false);
  const load = useCallback(() => { setErr(null); getEvents().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<EventsAnswer>) => {
    setBusy(true);
    void p.then((a) => { setData(a); setSaid({ ok: true, text: a.say }); }, (e) => setSaid({ ok: false, text: why(e) })).finally(() => setBusy(false));
  };
  const resend: Column<SentRow> = {
    key: "again", label: "Again",
    cell: (r) => r.state !== "failed" ? null : (
      <>
        <Button busy={busy} onClick={() => change(actOnSent(r.id, "again"))}>Send again</Button>
        {!r.stopped && r.next_try_at ? <Button kind="harm" busy={busy} onClick={() => change(actOnSent(r.id, "stop"))}>Stop sending</Button> : null}
      </>
    ),
  };
  if (err) return <Unread what="The events address could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the events address" />;
  return (
    <section className="lk-blocks" aria-label="Events out">
      <p>{data.say}</p>
      {data.out ? (
        <p>
          <span className="lk-long lk-cut">{data.out.address}</span> <CopyButton text={data.out.address} small what="the events address" />
          {!data.on ? <span> Sending is off.</span> : null}
          {data.out.last_test ? <span className="lk-f3"> Last test {plainTimes(data.out.last_test)}</span> : null}
          {data.can.set && data.on ? <Button busy={busy} onClick={() => change(testEvents())}>Test</Button> : null}
          {data.can.set ? <Button kind="harm" busy={busy} onClick={() => change(removeEvents())}>Remove</Button> : null}
        </p>
      ) : data.can.set ? (
        <div className="lk-blocks">
          <TextField kind="url" label="Address" help="https, or http to this computer" value={address} onChange={(e) => setAddress(e.target.value)} />
          <TextField kind="code" label="Secret name (optional)" help="The name of the value that signs each event" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <Button kind="main" busy={busy} disabled={!address.trim()} onClick={() => change(setEvents(address.trim(), secret.trim()))}>Save</Button>
        </div>
      ) : null}
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
      {data.sent.length === 0
        ? <Empty small title="No events sent yet">{!data.out ? "An administrator can set an events address here." : data.on ? "Events for this address appear here after delivery is attempted." : "Turn on event sending before expecting new deliveries."}</Empty>
        : <DataTable label="Events sent" columns={data.can.set && data.on ? [...columns, resend] : columns} rows={data.sent} rowId={(r) => r.id} wrap />}
    </section>
  );
}
