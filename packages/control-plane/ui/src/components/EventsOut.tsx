// The events-out row of the Doors block: the one address, Test and Remove, and the newest events. New file: no screen part shows events sent out.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { useCallback, useEffect, useState } from "react";
import { getEvents, removeEvents, setEvents, testEvents, type EventsAnswer, type SentRow } from "../lib/events";
import { Button, TextField, CopyButton, Tip } from "./Controls";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const columns: Column<SentRow>[] = [
  { key: "type", label: "Event", cell: (r) => r.type.replace(/^dev\.loki\./, "") },
  { key: "subject", label: "About", cell: (r) => <span className="lk-long lk-cut">{r.subject}</span> },
  { key: "state", label: "State", cell: (r) => { const word = r.state === "sent" ? "Sent" : r.state === "failed" ? "Failed" : "Sending"; return r.note ? <Tip text={r.note}>{word}</Tip> : word; } },
  { key: "at", label: "When", cell: (r) => <Time at={r.at} /> },
];

export function EventsOut() {
  const [data, setData] = useState<EventsAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [address, setAddress] = useState(""), [secret, setSecret] = useState(""), [busy, setBusy] = useState(false);
  const load = useCallback(() => { setErr(null); getEvents().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<EventsAnswer>) => {
    setBusy(true);
    void p.then((a) => { setData(a); setSaid({ ok: true, text: a.say }); }, (e) => setSaid({ ok: false, text: why(e) })).finally(() => setBusy(false));
  };
  if (err) return <Unread what="The events address could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the events address" />;
  return (
    <section className="lk-blocks" aria-label="Events out">
      <p>{data.say}</p>
      {data.out ? (
        <p>
          <span className="lk-long lk-cut">{data.out.address}</span> <CopyButton text={data.out.address} small what="the events address" />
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
        ? <Empty title="No events sent yet">What happens in the Hub is listed here once it is sent.</Empty>
        : <DataTable label="Events sent" columns={columns} rows={data.sent} rowId={(r) => r.id} wrap />}
    </section>
  );
}
