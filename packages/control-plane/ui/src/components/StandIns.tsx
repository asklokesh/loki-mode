// Who steps in: per role, the order of models, which one takes over when one stops, and for an endpoint that needs it the one button "Yes, code may go there" with "Take the yes
// back" as its undo. New file: no component owns what happens when a model stops answering. The server's StandInsAnswer is drawn; the buttons only when can_say_yes.
import { useCallback, useEffect, useState } from "react";
import { doAction, HttpError, type HostAsk, type WhoAmI } from "../api";
import { getStandIns, sayStandInYes, takeStandInYesBack, type StandInsAnswer } from "../lib/calls";
import { useAct } from "../lib/data";
import { useDo } from "./Admin";
import { Button } from "./Controls";
import { DataTable, type Column } from "./Table";
import { ErrorNote, Loading, Note, NotAllowed } from "./Status";

export const STAND_INS_NOT_ALLOWED = "Your sign-in may not read who steps in. Ask the person who runs this Hub.";
export const STAND_INS_EMPTY = "No order of models is set. To choose who steps in, name the models in order in the repository's loki.yaml, under model_policy, then the agent (claude or opencode), then build.";
const YES: Record<"said" | "needed" | "not needed", string> = { said: "Yes said", needed: "Needs a yes", "not needed": "No yes needed" };
const hostOf = (endpoint: string): string => { try { return new URL(endpoint).host || endpoint; } catch { return endpoint.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? endpoint; } };
const ORDER = ["Used first", "Takes over when the first stops", "Takes over after that"];

/** A run that stopped because the next model runs on a host nobody said yes to: what goes there, Yes and No, and once said, the way back. Drawn on the card of Needs you
 *  and on the page of the work, from the server's answer. */
export function NewHost({ ask, onDone }: { ask: HostAsk; onDone: () => void }) {
  const { busy, said, act } = useAct(onDone), instead = ask.actions.find((a) => a.instead)?.instead;
  return (
    <section className="lk-field" aria-label={`Code to ${ask.host}`} data-testid="new-host">
      <h3 className="lk-label">{ask.said ? "Code may go to" : "May your code go to"} <span className="lk-long">{ask.host}</span>{ask.said ? "" : "?"}</h3>
      <div className="lk-block">
      <p className="lk-text lk-long">{ask.say}</p>
      {instead ? <Note>{instead}</Note> : null}
      <div className="lk-door">{ask.actions.filter((a) => !a.instead).map((a) => <Button key={a.id} kind={a.primary ? "main" : "quiet"} disabled={busy} onClick={() => void act(() => doAction(a, {}))}>{a.label}</Button>)}</div>
      {said?.bad ? <Note tone="bad">{said.t}</Note> : null}
      </div>
    </section>
  );
}

export interface StandInsViewProps { a: StandInsAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onYes: (host: string) => void; onBack: (host: string) => void; busy?: boolean }
type Line = { key: string; i: number; model: string; host: string | null; yes: "said" | "needed" | "not needed" };
export function StandInsView({ a, error, onRetry, onYes, onBack, busy = false }: StandInsViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <NotAllowed>{STAND_INS_NOT_ALLOWED}</NotAllowed>;
  if (!a) return error ? <ErrorNote what="Who steps in could not be read." who={error.message} action={<Button onClick={onRetry}>Try again</Button>} /> : <Loading what="Reading who steps in" rows={2} />;
  if (a.error) return <ErrorNote what="Who steps in could not be read." who={a.error} action={<Button onClick={onRetry}>Try again</Button>} />;
  return (
    <section className="lk-sect" aria-label="Who steps in">
      <h2>Who steps in</h2>
      <p className="lk-f2">{a.when_stops}</p>
      {a.roles.length === 0 ? <p className="lk-f2" role="status" data-testid="empty">{STAND_INS_EMPTY}</p> : a.roles.map((r) => {
        const rows: Line[] = r.order.map((m, i) => ({ key: `${r.role}-${m.model}-${i}`, i, model: m.model, host: m.endpoint ? hostOf(m.endpoint) : null, yes: m.yes }));
        const cols: Column<Line>[] = [
          { key: "order", label: "Order", w: 280, cell: (l) => ORDER[Math.min(l.i, 2)] },
          { key: "model", label: "Model", cell: (l) => <span className="lk-long">{l.model}{l.host ? ` at ${l.host}` : ""}</span> },
          { key: "yes", label: "Yes", w: 220, cell: (l) => (
            <span className="lk-line">{YES[l.yes]}
              {a.can_say_yes && l.host && l.yes === "needed" ? <Button small disabled={busy} onClick={() => onYes(l.host!)}>Yes, code may go there</Button> : null}
              {a.can_say_yes && l.host && l.yes === "said" ? <Button small kind="plain" disabled={busy} onClick={() => onBack(l.host!)}>Take the yes back</Button> : null}
            </span>) },
        ];
        return <div key={r.role}><h3>{r.name}</h3><DataTable label={`Who steps in for ${r.name}`} columns={cols} rows={rows} rowId={(l) => l.key} flush wrap /></div>;
      })}
      {a.also?.length ? (
        <div>
          <h3>Other hosts you said yes to</h3>
          <ul className="lk-left">{a.also.map((h) => <li key={h}><span className="lk-long">{h}</span>{a.can_say_yes ? <Button small kind="plain" aria-label={`Take the yes back: ${h}`} disabled={busy} onClick={() => onBack(h)}>Take the yes back</Button> : <span />}</li>)}</ul>
        </div>
      ) : null}
      {!a.can_say_yes && a.roles.some((r) => r.order.some((m) => m.yes === "needed")) ? <NotAllowed>An endpoint here needs a yes before code may go there. Only an administrator can say it.</NotAllowed> : null}
      {a.from ? <p className="lk-f2 lk-sm">Where this is set: {a.from}</p> : null}
    </section>
  );
}

export function StandIns({ who }: { who: WhoAmI | null }) {
  const [a, setA] = useState<StandInsAnswer | null>(null), [error, setError] = useState<StandInsViewProps["error"]>(null);
  const load = useCallback((): void => { getStandIns().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, []);
  useEffect(() => { load(); }, [load, who?.token_id, who?.role]);
  const { busy, run } = useDo();
  const go = (f: (h: string) => Promise<StandInsAnswer>, h: string, ok: string): void => void run(async () => { setA(await f(h)); return ok; });
  return <StandInsView a={a} error={error} onRetry={load} busy={busy} onYes={(h) => go(sayStandInYes, h, `Code may go to ${h} when a model steps in.`)} onBack={(h) => go(takeStandInYesBack, h, `The yes for ${h} is taken back.`)} />;
}
