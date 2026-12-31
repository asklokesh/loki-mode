// What a stop of a goal would leave, read when a person is asked to confirm the stop. It only reads; stopping never waits for it.
import { useEffect, useState } from "react";
import { getIfStopped, type IfStopped } from "../client/goals";
import { safeHttpsHref } from "../lib/model";
import { usd } from "../lib/pages";
import { Loading, Note } from "./Status";

export const STOP_UNREAD = "What a stop would leave could not be read here.";
// the route sends null when it does not know, so a zero here is a zero (usd() alone words a bare zero as not measured)
const money = (n: number | null): string => (typeof n !== "number" ? "not known" : n === 0 ? "$0.00" : usd(n));

/** `a` undefined: still reading. null: it could not be read. */
export function StopEffectsView({ a }: { a: IfStopped | null | undefined }) {
  if (a === undefined) return <Loading what="Reading what a stop would leave" />;
  if (a === null) return <Note>{STOP_UNREAD}</Note>;
  if (a.effects === null) return <div className="lk-sect" data-testid="stop-effects"><p>{a.say}</p><p className="lk-f2">Parts, pull requests, queued work, consumers and money: unknown.</p></div>;
  if (a.finished) return <div className="lk-sect" data-testid="stop-effects"><p>{a.say}</p></div>;
  const titles = new Map([...a.effects, ...a.dependants.parts].map((p) => [p.part, p.title]));
  const users = a.dependants.repositories;
  return (
    <div className="lk-sect" data-testid="stop-effects">
      <p>{a.say}</p>
      {a.stopped ? <p>This goal is already stopped.</p> : null}
      <ul>{a.what_stop_does.map((s) => <li key={s}>{s}</li>)}</ul>
      <h3>Work a stop would leave</h3>
      {a.effects.length ? <ul>{a.effects.map((p) => <li key={p.part}><b>{p.title}</b> in {p.repo ?? "an unknown repository"}: {p.say}. Branch: <span className="lk-mono">{p.branch ?? "unknown"}</span></li>)}</ul> : <p className="lk-f2">No part has work under way.</p>}
      <h3>Parts that will not start</h3>
      {a.dependants.parts.length ? <ul>{a.dependants.parts.map((p) => <li key={p.part}><b>{p.title}</b>{p.waits_on.length ? `, waits on ${p.waits_on.map((w) => titles.get(w) ?? w).join(", ")}` : ", waits on no other part"}</li>)}</ul> : <p className="lk-f2">No planned part is left to start.</p>}
      <h3>Pull requests</h3>
      {a.pull_requests.length ? <ul>{a.pull_requests.map((p) => {
        const to = safeHttpsHref(p.url), name = p.repo ?? "an unknown repository";
        return <li key={p.url}>{to ? <a href={to} target="_blank" rel="noreferrer">{name}: {to}</a> : `${name}: ${p.url}`}{p.draft === true ? " (draft)" : p.draft === null ? " (draft or not is unknown)" : ""}</li>;
      })}</ul> : <p className="lk-f2">No pull request is recorded.</p>}
      <h3>Queued and leased work</h3>
      {a.queued === null ? <p className="lk-f2">Queued and leased work: unknown.</p>
        : a.queued.length ? <ul>{a.queued.map((q) => <li key={q.item}><span className="lk-mono">{q.item}</span> in {q.repo ?? "an unknown repository"}: {q.state}</li>)}</ul> : <p className="lk-f2">Nothing is queued or leased.</p>}
      <h3>Who uses what this goal touched</h3>
      {users.length ? users.map((u) => <div key={u.of}><p><b>{u.of}</b>: {u.say}</p>{u.list.length ? <ul>{u.list.map((c) => <li key={c.repo}>{c.repo}{c.possible ? " (possible)" : ""}: {c.via}</li>)}</ul> : null}</div>)
        : <p className="lk-f2">No repository with work under way is listed, so no consumers are shown.</p>}
      <h3>Money</h3>
      <p>Spent: {money(a.money.spent_usd)}. Still reserved: {money(a.money.held_on_hub_usd)}.</p>
      <p className="lk-f2">{a.money.say}</p>
    </div>
  );
}

/** Reads once when it is drawn, and again for another goal. `onSay` gets the answer's sentence; it is not called when the read fails. */
export function StopEffects({ programId, repo, onSay }: { programId: string; repo?: string; onSay?: (say: string) => void }) {
  const key = `${programId} ${repo ?? ""}`;
  const [read, setRead] = useState<{ key: string; a: IfStopped | null } | null>(null);
  useEffect(() => {
    let on = true;
    getIfStopped(programId, repo).then(
      (a) => { if (on) { setRead({ key, a }); onSay?.(a.say); } },
      () => { if (on) setRead({ key, a: null }); });
    return () => { on = false; };
  }, [programId, repo]);
  return <StopEffectsView a={read?.key === key ? read.a : undefined} />;
}
