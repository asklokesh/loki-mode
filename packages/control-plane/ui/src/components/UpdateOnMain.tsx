// Update on main: one button that brings a pull request up to date with its base branch and checks it again. Drawn only when the server says it can (update.can); otherwise the
// server's sentence says why not. After a press the row shows the last state sentence and reads again until it ends. New file: it reads and polls one answer of its own, which the pull request card (GitHubCard.tsx) only places.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { getChangeUpdate, startUpdate, type ChangeUpdate } from "../lib/calls";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { useLive } from "../lib/touch";
import { usePendingOperation } from "../lib/started";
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

export interface UpdateViewProps { u: ChangeUpdate | null | undefined; error: { status: number; message: string } | null; onRetry: () => void; onPress: () => void; busy?: boolean; waiting?: boolean; unavailable?: string | null; result?: { t: string; bad: boolean } | null; said?: { t: string; bad: boolean } | null; /** when the answer that stood at the press was written: that one is old */ before?: string | null }
export function UpdateView({ u, error, onRetry, onPress, busy = false, waiting = false, unavailable = null, result = null, said = null, before }: UpdateViewProps) {
  if (error && [401, 403, 404].includes(error.status)) return <p role="status" className="lk-f3 lk-sm">{UPDATE_NOT_ALLOWED}</p>;
  if (error) return <ErrorNote title="Update status unavailable" what={error.message} action={<Button onClick={onRetry}>Refresh update status</Button>} />;
  if (u === undefined) return <Loading what="Reading whether it can be updated" rows={1} />;
  if (u === null) return <p className="lk-f3 lk-sm">{UPDATE_NONE}</p>;
  const keep = (u as Kept).keep;
  const automatic = keep?.on ? keptSay(keep) : null;
  const running = u.last?.state === "running", started = said !== null && !said.bad, last = u.last && !(started && (running || u.last.at === before)) ? u.last : null; // one state at a time: a press puts the old answer away, the new one takes the place of what the press said
  return (
    <div>
      {automatic ? <Note tone={!running && automatic.bad ? "bad" : "ok"}>{running ? u.last?.say : automatic.text}</Note>
        : u.can ? <><div className="lk-line"><Button busy={busy || running} disabled={waiting || !!unavailable} onClick={onPress}>Bring it up to date and check again</Button></div><p className="lk-f3 lk-sm">If the base branch has moved, this starts a run using your model to merge the base into the pull request branch and recheck it.</p></> : <p className="lk-text lk-long">{u.why ?? "This pull request cannot be updated from Hub. Open it on GitHub to inspect its status."}</p>}
      {!automatic && u.can && unavailable ? <Note>{unavailable}</Note> : null}
      {waiting ? <div><p role="status">The original request is waiting for an exact result. Check the pull request or refresh update status.</p><Button small onClick={onRetry}>Refresh update status</Button></div> : null}
      {!automatic && !waiting && !result && last ? <Note tone={last.state === "not_updated" ? "bad" : "ok"}>{last.say} <span className="lk-f3 lk-sm">{ago(last.at)}</span></Note> : null}
      {result ? <Note tone={result.bad ? "bad" : "ok"}>{result.t}</Note> : last && started || !said ? null : <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note>}
    </div>
  );
}

/** Reads the update part of the change, and again every few seconds while the last start is running. */
export function UpdateOnMain({ changeId }: { changeId: string }) {
  return <UpdateForChange key={changeId} changeId={changeId} />;
}

function UpdateForChange({ changeId }: { changeId: string }) {
  const [u, setU] = useState<ChangeUpdate | null | undefined>(undefined), [error, setError] = useState<UpdateViewProps["error"]>(null);
  const [result, setResult] = useState<UpdateViewProps["result"]>(null);
  const recovery = usePendingOperation("change_update", changeId, u?.start_receipts === true);
  const read = useRef(0), pending = useRef(false), fetchedFor = useRef<string | null>(null);
  const request = useRef<string | null>(null);
  request.current = recovery.request;
  const load = useCallback((): Promise<void> => {
    const turn = ++read.current, id = request.current;
    return getChangeUpdate(changeId, id ?? undefined).then((x) => {
      if (read.current === turn && id === request.current) { fetchedFor.current = id; setU(x); setError(null); }
    },
      // no change row this reader may see: there is nothing to update here
      (e: unknown) => { if (read.current === turn && !(e instanceof HttpError && e.code === "change_not_found")) setError({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
  }, [changeId]);
  useEffect(() => { void load(); }, [load, recovery.request]);
  const running = u?.last?.state === "running";
  const [before, setBefore] = useState<string | null>(null), { busy, said, act } = useAct(load);
  const waiting = !!recovery.request;
  const finish = useRef<string | null>(null);
  useEffect(() => {
    const id = recovery.request, own = u?.own_receipt;
    if (!id || id !== fetchedFor.current || id === finish.current || error || !own ||
        !(own.state === "refused" || (own.state === "accepted" && own.result))) return;
    finish.current = id;
    const message = own.state === "refused" ? "Hub recorded that the request did not start an update."
      : own.result === "updated" ? "The requested update finished. Open the pull request to see the new branch."
        : own.result === "up_to_date" ? "The requested check found the pull request up to date."
          : "The requested update ended without a confirmed update. Inspect the pull request before trying again.";
    void recovery.finish(id).then(() => setResult({ t: message, bad: own.state === "refused" || own.result === "not_updated" }),
      () => setResult({ t: "Hub reported a result, but the browser could not clear the request reference.", bad: true }));
  }, [u, error, recovery]);
  useLive(load, running ? EVERY_MS : 15_000, (!!running || waiting) && ![401, 403, 404].includes(error?.status ?? 0));
  // Not read yet, or no folder of the repository here: there is no press to offer, and the head already leads to the pull request.
  if (!error && (u === undefined || (u && !u.can && !u.last && !(u as Kept).keep?.on && /\bno copy of this repository\b/.test(u.why ?? "")))) return null;
  const unavailable = !u?.start_receipts ? "Update this Hub to use recoverable request references." : recovery.error ?? (!recovery.ready ? "Checking request recovery for this sign-in." : null);
  return <UpdateView u={u} error={error} onRetry={load} busy={busy} said={said} before={before} waiting={waiting} unavailable={unavailable} result={result} onPress={() => {
    if (pending.current || !u?.can || error || running || waiting || unavailable) return;
    pending.current = true;
    setBefore(u.last?.at ?? null);
    setResult(null);
    void act(async () => {
      const claim = await recovery.reserve();
      if (!claim.fresh) return "Check the original update request before starting again.";
      try {
        const answer = await startUpdate(changeId, claim.id);
        return answer.say;
      } catch (e) {
        if (e instanceof HttpError && e.status >= 400 && e.status < 500 &&
            (![408, 409].includes(e.status) || ["update_refused", "not_here", "agent_refused"].includes(String(e.body?.["code"])))) await recovery.finish(claim.id);
        void load();
        throw e;
      }
    }).finally(() => { pending.current = false; });
  }} />;
}
