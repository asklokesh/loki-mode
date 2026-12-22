// What was shown by using the running app, line by line, and the page a person can make of it for people with no sign-in (#925). New file: the Proof tab
// (WorkDetail.tsx) owns the run's receipt; the app proof is a record of its own, made after the run, with its own route (server routes/proof_page.ts).
import { useEffect, useRef, useState } from "react";
import { getAppProof, shareAppProof, unshareAppProof, type AppProofAnswer, type LineState } from "../api";
import { useAct } from "../lib/data";
import { Button, Checkbox } from "./Controls";
import { Note, Tag } from "./Status";
import { ListRow, ListRows } from "./Table";

const WORD: Record<LineState, string> = { shown: "Shown", not_shown: "Not shown", not_runnable: "Could not be checked" };
const TONE: Record<LineState, "ok" | "warn" | "f3"> = { shown: "ok", not_shown: "warn", not_runnable: "f3" };

export interface AppProofCardProps { a: AppProofAnswer; busy: boolean; msg: { t: string; bad: boolean } | null; origin: string; onShare: (videos: boolean) => void; onUnshare: () => void }
/** The card, pure in its props. The page is a person's own act: nothing is public before the button, and what the button does is said above it. */
export function AppProofCard({ a, busy, msg, origin, onShare, onUnshare }: AppProofCardProps) {
  const [videos, setVideos] = useState(!!a.page?.videos && a.page.current); // the videos somebody watched are the ones on the page, not newer ones
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  const p = a.proof;
  // the page outlives the run's folder and a proof that no longer holds: it can always be read and taken down
  const down = a.page ? <Button kind="harm" disabled={busy} onClick={onUnshare}>Take it down</Button> : null;
  const open = a.page ? <Button href={`${origin}${a.page.path}`} target="_blank" rel="noopener noreferrer" icon="ext">Open the page</Button> : null;
  const result = msg ? <p ref={said} tabIndex={-1} className={msg.bad ? "lk-text" : "lk-f2 lk-text"} role="status">{msg.bad ? <Note tone="bad">{msg.t}</Note> : msg.t}</p> : null;
  if (!p) return a.page || msg ? <div className="lk-sect"><h2>A page anyone can read</h2>{a.page ? <p className="lk-text">The proof this page was made from is not on this computer any more. Whoever has its address can still read it, with no sign-in.</p> : null}{a.page ? <div className="lk-line">{open}{down}</div> : null}{result}</div> : null;
  const shown = p.lines.filter((l) => l.state === "shown").length;
  const other = !!a.page && a.page.run_id !== p.run_id;
  const old = !!a.page && !a.page.current;
  return (
    <div className="lk-sect">
      <div className="lk-line"><h2>Shown by using the app</h2><Tag>{p.label}</Tag></div>
      <p className="lk-text">{shown} of {p.lines.length} {p.lines.length === 1 ? "line" : "lines"} shown. {p.unproven ?? "Every line works in the running app."}</p>
      <ListRows label="Lines shown by using the app">
        {p.lines.map((l) => <ListRow key={l.n} icon={l.state === "shown" ? "check" : l.state === "not_shown" ? "half" : "dash"} tone={TONE[l.state]} title={l.line} facts={`${WORD[l.state]}${l.reason ? `: ${l.reason}` : ""}`} />)}
      </ListRows>
      {p.safety ? (
        <div className="lk-sect">
          <h2>The safety list</h2>
          <p className="lk-text">{p.safety.open ? `${p.safety.open} ${p.safety.open === 1 ? "finding is" : "findings are"} open, so Loki makes no live preview of it.` : p.safety.accepted.length ? "Nothing is open." : "Nothing was found."}</p>
          {p.safety.accepted.map((x) => <p key={x.what} className="lk-text">Accepted on purpose by a named person on {x.on}: {x.what}. The reason: {x.reason}</p>)}
        </div>
      ) : null}
      <div className="lk-sect">
        <h2>A page anyone can read</h2>
        {a.problem ? <><p className="lk-text">No page can be made from this proof, because it cannot be relied on: {a.problem}.</p>{a.page ? <><p className="lk-text">A page made earlier is still there. Whoever has its address can read it.</p><div className="lk-line">{open}{down}</div></> : null}</> : <>
          {a.page ? <p className="lk-text">{other ? "The page shows another run of this app." : old ? "The page shows an earlier result of this run. Whoever has its address can read it, with no sign-in." : "The page is there. Whoever has its address can read it, with no sign-in."}</p>
            : <p className="lk-text">It shows each line, what the check saw, the result here and on the live link, and the label. Secrets and paths of this computer are taken out. Whoever has its address can read it, with no sign-in.</p>}
          {a.page && a.reach === "this_computer" ? <p className="lk-text">This Hub answers on this computer only. To show the page to somebody else, save it and send them the file.</p> : null}
          {a.videos > 0 && (!a.page || old || !a.page.videos) ? (
            <Checkbox label={`Put the ${a.videos === 1 ? "video" : `${a.videos} videos`} on the page. Loki cannot check what is on screen in a video, so watch ${a.videos === 1 ? "it" : "them"} first.`} checked={videos} onChange={setVideos} />
          ) : null}
          <div className="lk-line">
            {a.page ? <Button kind="main" href={`${origin}${a.page.path}`} target="_blank" rel="noopener noreferrer" icon="ext">Open the page</Button> : null}
            {a.page ? <a className="lk-btn" href={`${origin}${a.page.path}?save=1`} download>Save it as a file</a> : null}
            {!a.page || old || (a.videos > 0 && videos && !a.page.videos) ? <Button kind={a.page ? "quiet" : "main"} busy={busy} onClick={() => onShare(videos)}>{busy ? "Making the page" : a.page ? "Put this run on the page" : "Make the page"}</Button> : null}
            {down}
          </div>
        </>}
        {result}
      </div>
    </div>
  );
}

/** Loads the run's app proof. A run that has none, a run of another machine and an older server all draw nothing: the Proof tab then holds the receipt only. */
export function AppProof({ source, run }: { source: string; run: string }) {
  const [a, setA] = useState<AppProofAnswer | null>(null);
  const { busy, said, act } = useAct();
  useEffect(() => {
    let live = true;
    setA(null);
    getAppProof(source, run).then((x) => { if (live) setA(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [source, run]);
  if (!a || (!a.proof && !a.page && !said)) return null;
  const change = (f: () => Promise<AppProofAnswer>, done: string): void => void act(async () => {
    setA(await f());
    return done;
  });
  return <AppProofCard a={a} busy={busy} msg={said} origin={(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}
    onShare={(videos) => change(() => shareAppProof(source, run, videos), "The page is made.")} onUnshare={() => change(() => unshareAppProof(source, run), "The page is taken down.")} />;
}
