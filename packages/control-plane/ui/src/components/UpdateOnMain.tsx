// Update on main: one button that brings a pull request up to date with its base branch and checks it again. Drawn only when the server says it can (update.can); otherwise the
// server's sentence says why not. After a press the row shows the last state sentence and reads again until it ends. New file: it reads and polls one answer of its own, which the pull request card (GitHubCard.tsx) only places.
import { useCallback, useEffect, useState } from "react";
import { HttpError } from "../api";
import { getChangeUpdate, startUpdate, type ChangeUpdate } from "../lib/calls";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { Loading, Said } from "./Shell";

export const UPDATE_NOT_ALLOWED = "Your sign-in may not read or update this change.";
export const UPDATE_NONE = "This Hub does not say whether this change can be updated.";
const EVERY_MS = 3000;

export interface UpdateViewProps { u: ChangeUpdate | null | undefined; error: { status: number; message: string } | null; onRetry: () => void; onPress: () => void; busy?: boolean; said?: { t: string; bad: boolean } | null; /** when the answer that stood at the press was written: that one is old */ before?: string | null }
export function UpdateView({ u, error, onRetry, onPress, busy = false, said = null, before }: UpdateViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <p className="note">{UPDATE_NOT_ALLOWED}</p>;
  if (u === undefined) return error ? <div className="err" role="alert">{error.message} <button type="button" className="btn" onClick={onRetry}>Try again</button></div> : <Loading what="Reading whether it can be updated" rows={1} />;
  if (u === null) return <p className="note">{UPDATE_NONE}</p>;
  const running = u.last?.state === "running", started = said !== null && !said.bad, last = u.last && !(started && (running || u.last.at === before)) ? u.last : null; // one state at a time: a press puts the old answer away, the new one takes the place of what the press said
  return (
    <div>
      {u.can ? <div className="btns"><button type="button" className="btn" disabled={busy || running} onClick={onPress}>Bring it up to date and check again</button><p className="note">When its target has moved, this starts a run that merges it in and checks again. It uses your model, as any run does.</p></div> : <p className="plain">{u.why ?? "It cannot be updated from here."}</p>}
      {last ? <p className={last.state === "not_updated" ? "msg bad" : "plain"} role="status">{last.say} <span className="note">{ago(last.at)}</span></p> : null}
      {last && started ? null : <Said said={said} />}
    </div>
  );
}

/** Reads the update part of the change, and again every few seconds while the last start is running. */
export function UpdateOnMain({ changeId }: { changeId: string }) {
  const [u, setU] = useState<ChangeUpdate | null | undefined>(undefined), [error, setError] = useState<UpdateViewProps["error"]>(null);
  const load = useCallback((): void => { getChangeUpdate(changeId).then((x) => { setU(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })); }, [changeId]);
  useEffect(() => { load(); }, [load]);
  const running = u?.last?.state === "running";
  useEffect(() => { if (!running) return; const t = setInterval(() => { if (!document.hidden) load(); }, EVERY_MS); return () => clearInterval(t); }, [running, load]);
  const [before, setBefore] = useState<string | null>(null), { busy, said, act } = useAct(load);
  return <UpdateView u={u} error={error} onRetry={load} busy={busy} said={said} before={before} onPress={() => { setBefore(u?.last?.at ?? null); void act(async () => (await startUpdate(changeId)).say); }} />;
}
