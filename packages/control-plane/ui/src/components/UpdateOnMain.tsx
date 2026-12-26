// Update on main: one button that brings a pull request up to date with its base branch and checks it again. Drawn only when the server says it can (update.can); otherwise the
// server's sentence says why not. After a press the row shows the last state sentence and reads again until it ends. New file: it reads and polls one answer of its own, which the pull request card (GitHubCard.tsx) only places.
import { useCallback, useEffect, useState } from "react";
import { HttpError } from "../api";
import { getChangeUpdate, startUpdate, type ChangeUpdate } from "../lib/calls";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { useLive } from "../lib/touch";
import { Button } from "./Controls";
import { ErrorNote, Loading, Note } from "./Status";

export const UPDATE_NOT_ALLOWED = "Your sign-in may not read or update this change.";
export const UPDATE_NONE = "This Hub does not say whether this change can be updated.";
const EVERY_MS = 3000;

/** What the keep-up pass says in place of the button, when the switch keep_up is on. */
type Kept = ChangeUpdate & { keep?: { on: boolean; last: { at: string; result: string; note: string | null } | null } };
const keptSay = (k: NonNullable<Kept["keep"]>): { bad: boolean; text: string } => {
  const l = k.last;
  if (!l) return { bad: false, text: "Loki brings this up to date by itself when its target moves." };
  if (l.result === "ok") return { bad: false, text: `Brought up to date ${ago(l.at)}` };
  return { bad: true, text: `Could not be brought up to date: ${(l.note ?? "no reason was recorded").replace(/^Not updated: /, "")}` };
};

export interface UpdateViewProps { u: ChangeUpdate | null | undefined; error: { status: number; message: string } | null; onRetry: () => void; onPress: () => void; busy?: boolean; said?: { t: string; bad: boolean } | null; /** when the answer that stood at the press was written: that one is old */ before?: string | null }
export function UpdateView({ u, error, onRetry, onPress, busy = false, said = null, before }: UpdateViewProps) {
  if (error && (error.status === 403 || error.status === 404)) return <p className="lk-f3 lk-sm">{UPDATE_NOT_ALLOWED}</p>;
  if (u === undefined) return error ? <ErrorNote title="Not read" what={error.message} action={<Button onClick={onRetry}>Try again</Button>} /> : <Loading what="Reading whether it can be updated" rows={1} />;
  if (u === null) return <p className="lk-f3 lk-sm">{UPDATE_NONE}</p>;
  const keep = (u as Kept).keep;
  if (keep?.on) { const k = keptSay(keep); return <Note tone={u.last?.state !== "running" && k.bad ? "bad" : "ok"}>{u.last?.state === "running" ? u.last.say : k.text}</Note>; }
  const running = u.last?.state === "running", started = said !== null && !said.bad, last = u.last && !(started && (running || u.last.at === before)) ? u.last : null; // one state at a time: a press puts the old answer away, the new one takes the place of what the press said
  return (
    <div>
      {u.can ? <><div className="lk-line"><Button busy={busy || running} onClick={onPress}>Bring it up to date and check again</Button></div><p className="lk-f3 lk-sm">When its target has moved, this starts a run that merges it in and checks again. It uses your model, as any run does.</p></> : <p className="lk-text">{u.why ?? "It cannot be updated from here."}</p>}
      {last ? <Note tone={last.state === "not_updated" ? "bad" : "ok"}>{last.say} <span className="lk-f3 lk-sm">{ago(last.at)}</span></Note> : null}
      {last && started || !said ? null : <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note>}
    </div>
  );
}

/** Reads the update part of the change, and again every few seconds while the last start is running. */
export function UpdateOnMain({ changeId }: { changeId: string }) {
  const [u, setU] = useState<ChangeUpdate | null | undefined>(undefined), [error, setError] = useState<UpdateViewProps["error"]>(null);
  const load = useCallback((): Promise<void> => getChangeUpdate(changeId).then((x) => { setU(x); setError(null); }, (e: unknown) => setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message })), [changeId]);
  useEffect(() => { void load(); }, [load]);
  const running = u?.last?.state === "running";
  useLive(load, EVERY_MS, running);
  const [before, setBefore] = useState<string | null>(null), { busy, said, act } = useAct(load);
  // Not read yet, or no folder of the repository here: there is no press to offer, and the head already leads to the pull request.
  if (!error && (u === undefined || (u && !u.can && !u.last && !(u as Kept).keep?.on && /\bno copy of this repository\b/.test(u.why ?? "")))) return null;
  return <UpdateView u={u} error={error} onRetry={load} busy={busy} said={said} before={before} onPress={() => { setBefore(u?.last?.at ?? null); void act(async () => (await startUpdate(changeId)).say); }} />;
}
