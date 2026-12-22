// What was shown by using the running app, line by line, and the page a person can make of it for people with no sign-in (#925). New file: the Proof tab
// (WorkDetail.tsx) owns the run's receipt; the app proof is a record of its own, made after the run, with its own route (server routes/proof_page.ts).
import { useEffect, useRef, useState } from "react";
import { getAppProof, shareAppProof, unshareAppProof, type AppProofAnswer, type LineState } from "../api";
import { labelClass } from "../lib/pages";
import { Icon } from "./Icon";

const WORD: Record<LineState, string> = { shown: "Shown", not_shown: "Not shown", not_runnable: "Could not be checked" };
const TONE: Record<LineState, string> = { shown: "ok", not_shown: "warn", not_runnable: "idle" };

export interface AppProofCardProps { a: AppProofAnswer; busy: boolean; msg: { t: string; bad: boolean } | null; origin: string; onShare: (videos: boolean) => void; onUnshare: () => void }
/** The card, pure in its props. The page is a person's own act: nothing is public before the button, and what the button does is said above it. */
export function AppProofCard({ a, busy, msg, origin, onShare, onUnshare }: AppProofCardProps) {
  const [videos, setVideos] = useState(a.page?.videos ?? false);
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  const p = a.proof;
  if (!p) return null;
  const shown = p.lines.filter((l) => l.state === "shown").length;
  const other = !!a.page && a.page.run_id !== p.run_id;
  return (
    <div className="card">
      <div className="ihead"><h3>Shown by using the app</h3><span className={labelClass(p.label)}>{p.label}</span></div>
      <p className="plain">{shown} of {p.lines.length} {p.lines.length === 1 ? "line" : "lines"} shown. {p.unproven ?? "Every line works in the running app."}</p>
      <ul className="lines" style={{ listStyle: "none", padding: 0, marginBottom: 0 }}>
        {p.lines.map((l) => (
          <li key={l.n} className="ln">
            <span className={`st ${TONE[l.state]}`}><Icon id={l.state === "shown" ? "done" : "why"} /></span>
            <span className="clip">{l.line}</span>
            <span className="ev" style={{ fontFamily: "var(--sans)" }}>{WORD[l.state]}</span>
            <span className="why clip">{l.reason}</span>
          </li>
        ))}
      </ul>
      <div className="blk">
        <h3>A page anyone can read</h3>
        {a.problem ? <p className="plain">No page can be made from this proof, because it cannot be relied on: {a.problem}.</p> : <>
          {a.page ? <p className="plain">{other ? "The page shows another run of this app." : "The page is there. Whoever has its address can read it, with no sign-in."}</p>
            : <p className="plain">It shows each line, what the check saw, the result here and on the live link, and the label. Secrets and paths of this computer are taken out. Whoever has its address can read it, with no sign-in.</p>}
          {a.page && a.reach === "this_computer" ? <p className="plain">This Hub answers on this computer only. To show the page to somebody else, save it and send them the file.</p> : null}
          {a.videos > 0 && (!a.page || other || !a.page.videos) ? (
            <label className="plain" style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" }}>
              <input type="checkbox" checked={videos} onChange={(e) => setVideos(e.target.checked)} style={{ width: 16, height: 16, marginTop: 3 }} />
              <span>Put the {a.videos === 1 ? "video" : `${a.videos} videos`} on the page. Loki cannot check what is on screen in a video, so watch {a.videos === 1 ? "it" : "them"} first.</span>
            </label>
          ) : null}
          <div className="btns">
            {a.page ? <a className="btn pri" href={`${origin}${a.page.path}`} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open the page</a> : null}
            {a.page ? <a className="btn" href={`${origin}${a.page.path}?save=1`} download>Save it as a file</a> : null}
            {!a.page || other || (a.videos > 0 && videos && !a.page.videos) ? <button type="button" className={`btn${a.page ? "" : " pri"}`} disabled={busy} onClick={() => onShare(videos)}>{busy ? "Making the page" : a.page ? "Put this run on the page" : "Make the page"}</button> : null}
            {a.page ? <button type="button" className="btn ghost" disabled={busy} onClick={onUnshare}>Take it down</button> : null}
          </div>
        </>}
        {msg ? <p ref={said} tabIndex={-1} className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
      </div>
    </div>
  );
}

/** Loads the run's app proof. A run that has none, a run of another machine and an older server all draw nothing: the Proof tab then holds the receipt only. */
export function AppProof({ source, run }: { source: string; run: string }) {
  const [a, setA] = useState<AppProofAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    setA(null);
    setMsg(null);
    getAppProof(source, run).then((x) => { if (live) setA(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [source, run]);
  if (!a?.proof) return null;
  const act = async (f: () => Promise<AppProofAnswer>, done: string): Promise<void> => {
    setBusy(true);
    try {
      setA(await f());
      setMsg({ t: done, bad: false });
    } catch (e) {
      setMsg({ t: (e as Error).message, bad: true });
    } finally {
      setBusy(false);
    }
  };
  return <AppProofCard a={a} busy={busy} msg={msg} origin={(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}
    onShare={(videos) => void act(() => shareAppProof(source, run, videos), "The page is made.")} onUnshare={() => void act(() => unshareAppProof(source, run), "The page is taken down.")} />;
}
