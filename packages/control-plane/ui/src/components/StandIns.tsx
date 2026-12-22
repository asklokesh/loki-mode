// Who steps in: per role, the order of models, which one takes over when one stops, and for an endpoint that needs it the one button "Yes, code may go there" with "Take the yes
// back" as its undo. New file: no component owns what happens when a model stops answering. The server's StandInsAnswer is drawn; the buttons only when can_say_yes.
import { useCallback, useEffect, useState } from "react";
import { HttpError, type WhoAmI } from "../api";
import { getStandIns, sayStandInYes, takeStandInYesBack, type StandInsAnswer } from "../lib/calls";
import { useAct } from "../lib/data";
import { EmptyState, Loading, Said } from "./Shell";

export const STAND_INS_NOT_ALLOWED = "Your sign-in may not read who steps in. Ask the person who runs this Hub.";
export const STAND_INS_EMPTY = "No order of models is set. To choose who steps in, name the models in order in the repository's loki.yaml, under model_policy, then the agent (claude or opencode), then build.";
const YES: Record<"said" | "needed" | "not needed", string> = { said: "Yes said", needed: "Needs a yes", "not needed": "No yes needed" };
const hostOf = (endpoint: string): string => { try { return new URL(endpoint).host || endpoint; } catch { return endpoint.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? endpoint; } };

export interface StandInsViewProps { a: StandInsAnswer | null; error: { status: number; message: string } | null; onRetry: () => void; onYes: (host: string) => void; onBack: (host: string) => void; busy?: boolean; said?: { t: string; bad: boolean } | null }
export function StandInsView({ a, error, onRetry, onYes, onBack, busy = false, said = null }: StandInsViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <EmptyState say={STAND_INS_NOT_ALLOWED} />;
  if (!a) return error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading who steps in" rows={2} />;
  if (a.error) return <div className="err" role="alert">{a.error} <button type="button" className="btn" onClick={onRetry}>Try again</button></div>;
  return (
    <section className="blk" aria-label="Who steps in">
      <h3>Who steps in</h3>
      <p className="plain">{a.when_stops}</p>
      {a.roles.length === 0 ? <EmptyState say={STAND_INS_EMPTY} /> : a.roles.map((r) => (
        <div key={r.role} className="blk">
          <h4>{r.name}</h4>
          <ol className="plainlist">{r.order.map((m, i) => {
            const host = m.endpoint ? hostOf(m.endpoint) : null;
            return (
              <li key={`${m.model} ${i}`}>
                {m.model}{i === 0 ? ", used first" : i === 1 ? ", takes over when the first stops" : ", takes over after that"}{host ? `, at ${host}` : ""}. {YES[m.yes]}.
                {a.can_say_yes && host && m.yes === "needed" ? <> <button type="button" className="btn" disabled={busy} onClick={() => onYes(host)}>Yes, code may go there</button></> : null}
                {a.can_say_yes && host && m.yes === "said" ? <> <button type="button" className="btn" disabled={busy} onClick={() => onBack(host)}>Take the yes back</button></> : null}
              </li>
            );
          })}</ol>
        </div>
      ))}
      {!a.can_say_yes && a.roles.some((r) => r.order.some((m) => m.yes === "needed")) ? <p className="note">An endpoint here needs a yes before code may go there. Only an administrator can say it.</p> : null}
      <Said said={said} />
      {a.from ? <p className="note">Where this is set: {a.from}</p> : null}
    </section>
  );
}

export function StandIns({ who }: { who: WhoAmI | null }) {
  const [a, setA] = useState<StandInsAnswer | null>(null), [error, setError] = useState<StandInsViewProps["error"]>(null);
  const load = useCallback((): void => { getStandIns().then((x) => { setA(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, []);
  useEffect(() => { load(); }, [load, who?.token_id, who?.role]);
  const { busy, said, act } = useAct();
  const run = (f: (h: string) => Promise<StandInsAnswer>, h: string, ok: string): void => void act(async () => { setA(await f(h)); return ok; });
  return <StandInsView a={a} error={error} onRetry={load} busy={busy} said={said} onYes={(h) => run(sayStandInYes, h, `Code may go to ${h} when a model steps in.`)} onBack={(h) => run(takeStandInYesBack, h, `The yes for ${h} is taken back.`)} />;
}
