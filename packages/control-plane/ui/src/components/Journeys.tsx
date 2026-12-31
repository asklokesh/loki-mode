// New file: no part draws a repository's journeys (Checks.tsx draws the checks of pull requests). Drawn under Safety checks on the About tab, from GET /v1/ship/journeys.
// The sentences and buttons are the server's: a button shows only when `can` offers it. Words of a journey are data, drawn as text nodes.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { getJourneys, HttpError, journeysCheck, journeysConfirm, journeysPropose, journeysRemove, type JourneyResult, type JourneysState, type JourneyView } from "../api";
import { useAct, type Said as SaidLine } from "../lib/data";
import { href } from "../lib/router";
import { Button, ConfirmDialog } from "./Controls";
import { Icon } from "./Icon";
import { Said } from "./Shell";
import { Empty, ErrorNote, Loading, NotAllowed, Note, Time } from "./Status";

export type JourneyAct = "propose" | "confirm" | "remove" | "check";
export const NONE_CONFIRMED = "None are confirmed. Until one is, a person merges every change.";

const WHAT = "A journey is one thing a user of the app must always be able to do, with a check that tries it. Loki merges by itself only while the confirmed ones pass.";

const BY_HAND = "Loki does not propose them yet. A person writes each one in .loki/journeys.json, with its check in .loki/journeys, and then confirms it here.";

/** The three facts in plain words. ok null or no result: nobody can tell yet, and that is said, never shown as a pass. */
export function factsOfJourney(j: Pick<JourneyView, "shown_to_fail" | "head" | "live">): string[] {
  const pick = (r: JourneyResult | null, yes: string, no: string, unknown: string): string => (r?.ok === true ? yes : r?.ok === false ? no : unknown);
  return [
    pick(j.head, "It passes on the app", "It fails on the app", "Whether it passes on the app is not known"),
    pick(j.shown_to_fail, "It fails when the feature is taken away", "It still passes when the feature is taken away", "It has not been seen to fail when the feature is taken away"),
    pick(j.live, "The last deployed check passed", "The last deployed check failed", "Deployed check evidence is pending"),
  ];
}

type OnAct = (a: JourneyAct, id: string, review?: string) => void;

function Examples({ c }: { c: NonNullable<JourneyView["coverage"]> }) {
  const r = c.range;
  return (
    <section className="lk-sect lk-long" aria-label="Customer examples">
      <h3>Customer examples</h3>
      <p className="lk-sm">Loki sends <code>GET {c.path}</code> twice for each value of <code>{c.input}</code>. The order changes on the second pass.{!r && c.limit !== undefined ? <> The limit is <strong>{c.limit}</strong>.</> : null}</p>
      {r && <>
        <p className="lk-name">Every integer from {r.min} through {r.max}</p>
        <p className="lk-sm">{c.cases.length} inputs, {c.cases.length * 2} local reads. {r.kind === "threshold"
          ? <>The expected response changes above <strong>{c.limit}</strong>.</>
          : <>The number in each response is <code>{r.multiplier} * {c.input} {r.offset < 0 ? "-" : "+"} {Math.abs(r.offset)}</code>.</>}</p>
      </>}
      <p className="lk-sm">Files covered</p>
      <ul>{c.files.map((f) => <li className="lk-mono lk-long" key={f}>{f}</li>)}</ul>
      {r ? <table className="lk-table lk-wrap" aria-label="Expected responses">
        <thead><tr><th scope="col">{c.input}</th><th scope="col">HTTP</th><th scope="col" className="lk-grow">Exact response</th></tr></thead>
        <tbody>{[...c.cases].sort((a, b) => Number(a.value) - Number(b.value)).map(row => <tr key={row.value}>
          <th scope="row">{row.value}</th><td>{row.status}</td><td><code>{row.body}</code></td>
        </tr>)}</tbody>
      </table> : c.cases.map((row) => <div key={row.value} className="lk-long">
        <p className="lk-sm">For <code>{c.input}={row.value}</code>, expect <strong>HTTP {row.status}</strong> and this exact response</p>
        <pre className="lk-code">{row.body}</pre>
      </div>)}
    </section>
  );
}

const failurePriority = (j: JourneyView): number => j.live?.ok === false ? 2 : Number(j.head?.ok === false);

function JourneyRow({ j, busy, onAct, repo }: { j: JourneyView; busy: boolean; onAct: OnAct; repo: string | undefined }) {
  const reviewed = typeof j.review === "string" && /^[0-9a-f]{64}$/.test(j.review);
  const [asking, setAsking] = useState(false);
  const observed = [[j.live?.target ? `Live check (${j.live.target})` : "Live check", j.live], ["App check", j.head]] as const;
  const details = [...observed.filter(([, r]) => r?.ok !== false), ["With the feature taken away", j.shown_to_fail] as const];
  return (
    <div className="lk-sect lk-each lk-field lk-long" data-testid="journey">
      <h3 className="lk-name">{j.words}</h3>
      <p>Expected: {j.expected}</p>
      {observed.map(([label, r]) => r?.ok === false ? <p key={label} className="lk-note lk-bad">
        <strong>{label} failed.</strong> {r.say} <Time at={r.at} />{r.commit ? <> Commit <code>{r.commit}</code></> : null}
      </p> : null)}
      {j.live?.ok === false && repo ? <p><a className="lk-link" href={href.repo(repo, "live")}>Review this repository in Live</a></p> : null}
      {j.wrong.length ? <><p className="lk-f2 lk-sm">Ways it can go wrong:</p><ul className="lk-left">{j.wrong.map((w, i) => <li key={i} className="lk-sm"><Icon id="dash" /><span>{w}</span><span /></li>)}</ul></> : null}
      {j.state === "changed" ? <Note>Its words or its check changed since {j.by ?? "somebody"} confirmed it, so it is not confirmed now.</Note> : null}
      <p className="lk-f2 lk-sm">{factsOfJourney(j).filter((f) => !(j.shown_to_fail && /feature is taken away/.test(f) && /feature is taken away/.test(j.say))).join(". ")}.{j.flaky ? " Its result changes from run to run." : ""}</p>
      {j.state === "changed" && /changed since/.test(j.say) ? null : <p>{j.say}</p>}
      {reviewed && j.coverage ? <Examples c={j.coverage} /> : null}
      {!reviewed && j.can.some((v) => v !== "check") ? <Note>Refresh this page to review the current check before confirming or removing it.</Note> : null}
      {j.can.length ? <p className="lk-line">
        {reviewed && j.can.includes("confirm") ? <Button small className="lk-tap" busy={busy} onClick={() => onAct("confirm", j.id, j.review)}>{j.state === "changed" ? "Confirm again" : "Confirm"}</Button> : null}
        {j.can.includes("check") ? <Button small className="lk-tap" busy={busy} onClick={() => onAct("check", j.id)}>Check again</Button> : null}
        {reviewed && j.can.includes("remove") ? <Button small className="lk-tap" busy={busy} onClick={() => setAsking(true)}>Remove</Button> : null}
      </p> : null}
      {asking && reviewed && j.can.includes("remove") ? <ConfirmDialog title="Remove this journey?" say="Loki stops checking it, and it no longer counts for any change to this repository." verb="Remove" busy={busy} onClose={() => setAsking(false)} onConfirm={() => { setAsking(false); onAct("remove", j.id, j.review); }} /> : null}
      <details><summary className="lk-tap">Check evidence and timestamps</summary>
        <p className="lk-f3 lk-xs">Check file: <span className="lk-mono lk-long">{j.check}</span>{j.routes.length ? `. Addresses: ${j.routes.join(", ")}` : ""}</p>
        {details.map(([label, r]) => (r ? <p key={label} className="lk-f3 lk-xs">{label}: {r.say} <Time at={r.at} />{r.commit ? <> <span className="lk-mono">{r.commit.slice(0, 7)}</span></> : null}</p> : null))}
      </details>
    </div>
  );
}

/** The part, pure in its props. */
export function JourneysView({ data, err, busy, said, onRetry, onAct, repo }: { data: JourneysState | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: OnAct; repo?: string }) {
  const wrap = (body: ReactNode): ReactNode => <section className="lk-pad lk-nobot"><section className="lk-sect" data-testid="journeys" aria-label="Journeys this repository must not break"><h2>Journeys this repository must not break</h2><p className="lk-f2 lk-sm">{WHAT}</p>{body}</section></section>;
  if (err?.status === 403 || err?.status === 404) return wrap(<NotAllowed>You are not allowed to read the journeys of this repository. Ask an admin of this Hub.</NotAllowed>);
  if (err) return wrap(<ErrorNote title="The journeys could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading the journeys" rows={3} />);
  const more = data.confirmed === 0 && !/^No journey is confirmed/.test(data.say) ? data.say : ""; // that sentence is the title's own
  const propose = data.can.includes("propose") ? <Button busy={busy} onClick={() => onAct("propose", "")}>Propose them</Button> : null;
  return wrap(
    <>
      <Said said={said} />
      {!data.journeys.length ? <Empty small icon="list" title={NONE_CONFIRMED} action={propose ?? <Button onClick={onRetry}>Read again</Button>}>{more || (propose ? null : BY_HAND)}</Empty>
        : <><p>{data.confirmed === 0 ? NONE_CONFIRMED : data.say}</p>{data.confirmed === 0 && more ? <p>{more}</p> : null}{propose ? <p className="lk-line">{propose}</p> : null}</>}
      {[...data.journeys].sort((a, b) => failurePriority(b) - failurePriority(a)).map((j) => <JourneyRow key={j.id + ":" + j.review} j={j} busy={busy} onAct={onAct} repo={repo} />)}
    </>,
  );
}

const CALL: Record<JourneyAct, (repo: string, id: string, review: string) => Promise<string>> = { propose: journeysPropose, confirm: journeysConfirm, remove: journeysRemove, check: journeysCheck };

export function Journeys({ repo }: { repo: string }) {
  return <RepositoryJourneys key={repo} repo={repo} />;
}

function RepositoryJourneys({ repo }: { repo: string }) {
  const [data, setData] = useState<JourneysState | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => { setData(null); setErr(null); setAgain((n) => n + 1); }, []);
  useEffect(() => {
    let live = true;
    getJourneys(repo).then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  const { busy, said, act } = useAct();
  return <JourneysView data={data} err={err} busy={busy} said={said} onRetry={retry} repo={repo} onAct={(a, id, review = "") => {
    if (!busy && data && !err) void act(() => CALL[a](repo, id, review)).then(retry);
  }} />;
}
