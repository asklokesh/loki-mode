// The settlement of one payment incident, order by order, in plain words. The Hub decides what this reader is given;
// the case view carries no amounts, so it can be passed on to whoever answers the customer.
import { useEffect, useState } from "react";
import { authToken, base, get, HttpError } from "../api";
import { Button } from "./Controls";
import { ErrorNote, Loading, Time } from "./Status";

export interface SettlementReply {
  incident: string; view: "amounts" | "case"; may_read_amounts: boolean; recovered_at: string | null;
  read: boolean; why: string | null; observed_at: string | null;
  orders: { ref: string; say: string; checking: string; second: string }[];
}

export function SettlementCard({ a }: { a: SettlementReply }) {
  if (!a.read) return <p role="status">Settlement is not available. {a.why}</p>;
  return <>
    <p className="lk-f2">{a.view === "amounts" ? "Expected and reported amounts." : "Case view, with no amounts."} Reports observed <Time at={a.observed_at} />. This view sends no payment.</p>
    <ul>{a.orders.map(o => <li key={o.ref}>
      <p>Order <code className="lk-long">{o.ref.slice(0, 12)}</code>. {o.say}</p>
      <p>{o.second}</p>
      <p className="lk-f2">Still being checked: {o.checking}</p>
    </li>)}</ul>
  </>;
}

export function Settlement({ repo, incident }: { repo: string; incident: string }) {
  const token = authToken(), hub = base();
  const [open, setOpen] = useState(false), [caseOnly, setCaseOnly] = useState(false), [turn, setTurn] = useState(0);
  const query = new URLSearchParams({ repo, settlement: incident, ...(caseOnly ? { case: "1" } : {}) }).toString();
  const key = `${token}\n${hub}\n${query}\n${turn}`;
  const [read, setRead] = useState<{ key: string; value: SettlementReply | string }>();
  useEffect(() => {
    if (!open) return;
    let live = true;
    const put = (value: SettlementReply | string) => { if (live) setRead({ key, value }); };
    get<SettlementReply>(`/v1/ship/incidents?${query}`, { fresh: true }).then(
      x => put(x?.incident === incident && Array.isArray(x.orders) ? x : "Settlement is not available on this Hub."),
      e => put(e instanceof HttpError && [401, 403].includes(e.status) ? "This sign-in cannot read the settlement of this incident." : "The settlement could not be read."));
    return () => { live = false; };
  }, [open, key, query, incident]);
  if (!open) return <p><Button small onClick={() => setOpen(true)}>Show settlement by order</Button></p>;
  const value = read?.key === key ? read.value : undefined;
  return <section aria-label="Settlement by order">
    <p><Button small busy={value === undefined} disabled={value === undefined} onClick={() => setTurn(n => n + 1)}>Refresh settlement</Button>
      {typeof value === "object" && value.may_read_amounts ? <> <Button small onClick={() => setCaseOnly(v => !v)}>{caseOnly ? "Show amounts" : "Show case view"}</Button></> : null}
      {" "}<Button small onClick={() => setOpen(false)}>Close settlement</Button></p>
    {value === undefined ? <Loading what="Reading settlement" rows={2} /> : typeof value === "string" ? <ErrorNote what={value} /> : <SettlementCard a={value} />}
  </section>;
}
