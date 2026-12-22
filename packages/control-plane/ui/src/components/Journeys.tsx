// New file: no part draws a repository's journeys (Checks.tsx draws the checks of pull requests). Drawn on the Checks tab of one repository, from GET /v1/ship/journeys.
// The sentences and buttons are the server's: a button shows only when `can` offers it. Words of a journey are data, drawn as text nodes.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { getJourneys, HttpError, journeysCheck, journeysConfirm, journeysPropose, journeysRemove, type JourneyResult, type JourneysState, type JourneyView } from "../api";
import { useAct, type Said as SaidLine } from "../lib/data";
import { Button, ConfirmDialog } from "./Controls";
import { Said } from "./Shell";
import { Empty, ErrorNote, Loading, NotAllowed, Note, Time } from "./Status";

export type JourneyAct = "propose" | "confirm" | "remove" | "check";
export const NONE_CONFIRMED = "None are confirmed. Until one is, a person merges every change.";

/** The three facts in plain words. ok null or no result: nobody can tell yet, and that is said, never shown as a pass. */
export function factsOfJourney(j: Pick<JourneyView, "shown_to_fail" | "head" | "live">): string[] {
  const pick = (r: JourneyResult | null, yes: string, no: string, unknown: string): string => (r?.ok === true ? yes : r?.ok === false ? no : unknown);
  return [
    pick(j.head, "It passes on the app", "It fails on the app", "Whether it passes on the app is not known"),
    pick(j.shown_to_fail, "It fails when the feature is taken away", "It still passes when the feature is taken away", "It has not been seen to fail when the feature is taken away"),
    pick(j.live, "It passes on what is live", "It fails on what is live", "Whether it passes on what is live is not known"),
  ];
}

function JourneyRow({ j, busy, onAct }: { j: JourneyView; busy: boolean; onAct: (a: JourneyAct, id: string) => void }) {
  const [asking, setAsking] = useState(false);
  const results: [string, JourneyResult | null][] = [["On the app", j.head], ["With the feature taken away", j.shown_to_fail], [j.live ? `On what is live (${j.live.target})` : "On what is live", j.live]];
  return (
    <div className="lk-sect lk-each" data-testid="journey">
      <p className="lk-name">{j.words}</p>
      <p>Expected: {j.expected}</p>
      {j.wrong.length ? <><p className="lk-f2 lk-sm">Ways it can go wrong:</p><ul>{j.wrong.map((w, i) => <li key={i} className="lk-sm">{w}</li>)}</ul></> : null}
      {j.state === "changed" ? <Note>Its words or its check changed since {j.by ?? "somebody"} confirmed it, so it is not confirmed now.</Note> : null}
      <p className="lk-f2 lk-sm">{factsOfJourney(j).join(". ")}.{j.flaky ? " Its result changes from run to run." : ""}</p>
      <p>{j.say}</p>
      {j.can.length ? <p className="lk-line">
        {j.can.includes("confirm") ? <Button small busy={busy} onClick={() => onAct("confirm", j.id)}>{j.state === "changed" ? "Confirm again" : "Confirm"}</Button> : null}
        {j.can.includes("check") ? <Button small busy={busy} onClick={() => onAct("check", j.id)}>Check again</Button> : null}
        {j.can.includes("remove") ? <Button small busy={busy} onClick={() => setAsking(true)}>Remove</Button> : null}
      </p> : null}
      {asking ? <ConfirmDialog title="Remove this journey?" say="Loki stops checking it, and it no longer counts for any change to this repository." verb="Remove" busy={busy} onClose={() => setAsking(false)} onConfirm={() => { setAsking(false); onAct("remove", j.id); }} /> : null}
      <details><summary>Details</summary>
        <p className="lk-f3 lk-xs">Check file: <span className="lk-mono">{j.check}</span>{j.routes.length ? `. Addresses: ${j.routes.join(", ")}` : ""}</p>
        {results.map(([label, r]) => (r ? <p key={label} className="lk-f3 lk-xs">{label}: {r.say} <Time at={r.at} />{r.commit ? <> <span className="lk-mono">{r.commit.slice(0, 7)}</span></> : null}</p> : null))}
      </details>
    </div>
  );
}

/** The part, pure in its props. */
export function JourneysView({ data, err, busy, said, onRetry, onAct }: { data: JourneysState | null; err: { status: number; message: string } | null; busy: boolean; said: SaidLine; onRetry: () => void; onAct: (a: JourneyAct, id: string) => void }) {
  const wrap = (body: ReactNode): ReactNode => <section className="lk-pad" data-testid="journeys" aria-label="Journeys this repository must not break"><h2>Journeys this repository must not break</h2>{body}</section>;
  if (err?.status === 403) return wrap(<NotAllowed>You are not allowed to read the journeys of this repository. Ask an admin of this Hub.</NotAllowed>);
  if (err && !data) return wrap(<ErrorNote title="The journeys could not be read" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} />);
  if (!data) return wrap(<Loading what="Reading the journeys" rows={3} />);
  const propose = data.can.includes("propose") ? <Button busy={busy} onClick={() => onAct("propose", "")}>Propose them</Button> : null;
  return wrap(
    <>
      <Said said={said} />
      {err ? <ErrorNote title="Could not refresh" what={err.message} action={<Button onClick={onRetry}>Try again</Button>} /> : null}
      {data.confirmed === 0 ? <Empty title={NONE_CONFIRMED} action={propose ?? <Button onClick={onRetry}>Read again</Button>}>{data.say}</Empty> : <><p>{data.say}</p>{propose ? <p className="lk-line">{propose}</p> : null}</>}
      {data.journeys.map((j) => <JourneyRow key={j.id} j={j} busy={busy} onAct={onAct} />)}
    </>,
  );
}

const CALL: Record<JourneyAct, (repo: string, id: string) => Promise<string>> = { propose: journeysPropose, confirm: journeysConfirm, remove: journeysRemove, check: journeysCheck };

export function Journeys({ repo }: { repo: string }) {
  const [data, setData] = useState<JourneysState | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    getJourneys(repo).then((a) => { if (live) { setData(a); setErr(null); } }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, again]);
  const { busy, said, act } = useAct(retry);
  return <JourneysView data={data} err={err} busy={busy} said={said} onRetry={retry} onAct={(a, id) => { if (!busy) void act(() => CALL[a](repo, id)); }} />;
}
