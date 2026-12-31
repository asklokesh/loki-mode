// The check of a run in the running app (start, stop), what it showed line by line, and the page a person can make of it for people with no sign-in (#925).
// The app proof is a record of its own, made after the run, with its own route (server routes/proof_page.ts).
import { useEffect, useRef, useState } from "react";
import { base, getAppProof, HttpError, probeWhoami, shareAppProof, unshareAppProof, type AppProofAnswer, type LineState, type WhoAmI } from "../api";
import { useAct } from "../lib/data";
import { getProofRun, startProofRun, stopProofRun, type ProofRunView } from "../lib/preview";
import { Button, Checkbox } from "./Controls";
import { LabelWord, StateWord, type Weight } from "./LabelWord";
import { Loading, Note } from "./Status";
import { ListRow, ListRows } from "./Table";

const WORD: Record<LineState, string> = { shown: "Shown", not_shown: "Not shown", not_runnable: "Could not be checked" };
const WEIGHT: Record<LineState, Weight> = { shown: undefined, not_shown: "look", not_runnable: "quiet" };

export interface AppProofCardProps { a: AppProofAnswer; busy: boolean; msg: { t: string; bad: boolean } | null; origin: string; onShare: (videos: boolean) => void; onUnshare: () => void; canShare?: boolean; check?: ProofRunView | null; checkBusy?: boolean; checkMsg?: { t: string; bad: boolean } | null; onCheck?: () => void; onStop?: () => void; /** See it already draws this run's lines above */ listed?: boolean }
/** The card, pure in its props. The page is a person's own act: nothing is public before the button, and what the button does is said above it. */
export function AppProofCard({ a, busy, msg, origin, onShare, onUnshare, canShare = true, check, checkBusy, checkMsg, onCheck, onStop, listed }: AppProofCardProps) {
  const [videos, setVideos] = useState(!!a.page?.videos && a.page.current); // the videos somebody watched are the ones on the page, not newer ones
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (msg) said.current?.focus(); }, [msg]);
  const p = a.proof;
  // the page outlives the run's folder and a proof that no longer holds: it can always be read and taken down
  const down = a.page && canShare ? <Button kind="harm" disabled={busy} onClick={onUnshare}>Take it down</Button> : null;
  // the address of a page whose run is marked not trusted answers 404, so nothing offers it
  const withheld = !!a.page?.withheld;
  const hidden = "The page made earlier is not shown, because its run is marked as not trusted.";
  const open = a.page && !withheld ? <Button href={`${origin}${a.page.path}`} target="_blank" rel="noopener noreferrer" icon="ext">Open the page</Button> : null;
  const result = msg ? <p ref={said} tabIndex={-1} className={msg.bad ? "lk-text" : "lk-f2 lk-text"} role="status">{msg.bad ? <Note tone="bad">{msg.t}</Note> : msg.t}</p> : null;
  const start = !!check?.can?.includes("start");
  // a check nobody can start here, and that never ran, is nothing to act on: no line for it
  const checking = check && (check.state !== "none" || (check.can ?? []).length > 0) ? (
    <div className="lk-sect">
      <p className="lk-text" role="status">{check.say}</p>
      {start && (check.state === "stopped" || check.state === "failed") ? <p className="lk-text">Loki opens the running app and tries each line of the acceptance list. It uses model calls.</p> : null}
      {start && check.cost ? <p className="lk-f2 lk-text">{check.cost}</p> : null}
      {start ? <div className="lk-line"><Button busy={checkBusy} onClick={onCheck}>{check.state === "done" || p ? "Check it again" : "Check it in the running app"}</Button></div> : null}
      {check.can?.includes("stop") ? <div className="lk-line"><Button kind="harm" busy={checkBusy} onClick={onStop}>Stop the check</Button></div> : null}
      {checkMsg?.bad ? <Note tone="bad">{checkMsg.t}</Note> : null}
    </div>
  ) : null;
  if (!p) {
    const page = a.page || msg ? <div className="lk-sect"><h2>A page anyone can read</h2>{a.page ? <p className="lk-text">{withheld ? hidden : "The proof this page was made from is not on this computer any more. Whoever has its address can still read it, with no sign-in."}</p> : null}{a.page ? <div className="lk-line">{open}{down}</div> : null}{result}</div> : null;
    return checking || page ? <>{checking}{page}</> : null;
  }
  const shown = p.lines.filter((l) => l.state === "shown").length;
  const other = !!a.page && a.page.run_id !== p.run_id;
  const old = !!a.page && !a.page.current;
  return (
    <>
    {checking}
    <div className="lk-sect">
      <div className="lk-line"><h2>Shown by using the app</h2><LabelWord label={p.label} /></div>
      <p className="lk-text">{p.lines.length ? `${shown} of ${p.lines.length} ${p.lines.length === 1 ? "line" : "lines"} shown.` : "No acceptance line result was recorded."}{p.unproven ? ` ${p.unproven}` : ""}</p>
      {listed ? null : <ListRows label="Lines shown by using the app">
        {p.lines.map((l) => <ListRow key={l.n} title={l.line} facts={l.reason ?? undefined} right={<StateWord word={WORD[l.state]} weight={WEIGHT[l.state]} />} />)}
      </ListRows>}
      {p.safety ? (
        <div className="lk-sect">
          <h2>The safety list</h2>
          <p className="lk-text">{p.safety.open ? `${p.safety.open} ${p.safety.open === 1 ? "finding is" : "findings are"} open, so Loki makes no live preview of it.` : p.safety.accepted.length ? "Nothing is open." : "Nothing was found."}</p>
          {p.safety.accepted.map((x) => <p key={x.what} className="lk-text">Accepted on purpose by a named person on {x.on}: {x.what}. The reason: {x.reason}</p>)}
        </div>
      ) : null}
      <div className="lk-sect">
        <h2>A page anyone can read</h2>
        {a.problem ? <><p className="lk-text">No page can be made from this proof, because it cannot be relied on: {a.problem}.</p>{a.page ? <><p className="lk-text">{withheld ? hidden : "A page made earlier is still there. Whoever has its address can read it."}</p><div className="lk-line">{open}{down}</div></> : null}</> : <>
          {a.page ? <p className="lk-text">{withheld ? hidden : other ? "The page shows another run of this app." : old ? "The page shows an earlier result of this run. Whoever has its address can read it, with no sign-in." : "The page is there. Whoever has its address can read it, with no sign-in."}</p>
            : <p className="lk-text">It shows each line, what the check saw, the result here and on the live link, and the label. Secrets and paths of this computer are taken out. Whoever has its address can read it, with no sign-in.</p>}
          {a.page && !withheld && a.reach === "this_computer" ? <p className="lk-text">This Hub answers on this computer only. To show the page to somebody else, save it and send them the file.</p> : null}
          {canShare && a.videos > 0 && (!a.page || old || !a.page.videos) ? (
            <Checkbox label={`Put the ${a.videos === 1 ? "video" : `${a.videos} videos`} on the page. Loki cannot check what is on screen in a video, so watch ${a.videos === 1 ? "it" : "them"} first.`} checked={videos} onChange={setVideos} />
          ) : null}
          <div className="lk-line">
            {open}
            {a.page && !withheld ? <a className="lk-btn" href={`${origin}${a.page.path}?save=1`} download>Save it as a file</a> : null}
            {canShare && (!a.page || old || (a.videos > 0 && videos && !a.page.videos)) ? <Button busy={busy} onClick={() => onShare(videos)}>{busy ? "Making the page" : a.page ? "Put this run on the page" : "Make the page"}</Button> : null}
            {down}
          </div>
        </>}
        {result}
      </div>
    </div>
    </>
  );
}

const NONE: AppProofAnswer = { proof: null, problem: null, videos: 0, page: null, reach: "network" };

/** Loads the run's app proof and the check of it. With neither an answer about a check nor a proof or page to show, nothing is drawn. */
type AppProofProps = { source: string; run: string; listed?: boolean; onEnded?: () => void; /** false: the record is read, and nothing can be started, stopped or shared */ canAct?: boolean };
export function AppProof(props: AppProofProps) {
  return <CurrentAppProof key={JSON.stringify([props.source, props.run])} {...props} />;
}

function CurrentAppProof({ source, run, listed, onEnded, canAct = true }: AppProofProps) {
  const [a, setA] = useState<AppProofAnswer | null>(null);
  const [check, setCheck] = useState<ProofRunView | null>(null);
  const [read, setRead] = useState<"reading" | "read" | "failed">("reading"), [again, setAgain] = useState(0);
  const [canShare, setCanShare] = useState(false);
  const { busy, said, act } = useAct();
  const checking = useAct();
  const running = check?.state === "running" || check?.state === "waiting";
  const ran = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    probeWhoami().then(({ status, body }) => { if (live) setCanShare(status === 200 && (body as WhoAmI | null)?.kind === "owner"); })
      .catch(() => { if (live) setCanShare(false); });
    return () => { live = false; };
  }, [again]);
  useEffect(() => {
    const key = `${source}/${run}`;
    if (running) ran.current = key;
    else if (check && ran.current === key) {
      ran.current = null;
      onEnded?.();
    }
  }, [source, run, check, running]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true;
    setA(null);
    setCheck(null);
    setRead("reading");
    getProofRun(source, run).then((x) => {
      if (!live) return;
      setCheck(x);
      setRead("read");
    }).catch((e: unknown) => {
      // an older Hub has no such route, and another computer is not let in: neither is a failure to show
      if (live) setRead(e instanceof HttpError && [401, 403, 404].includes(e.status) ? "read" : "failed");
    });
    return () => { live = false; };
  }, [source, run, again]);
  // read again when a check ends: it wrote a new record
  useEffect(() => {
    let live = true;
    getAppProof(source, run).then((x) => { if (live) setA(x); }).catch(() => { if (live) setA(null); });
    return () => { live = false; };
  }, [source, run, running, again]);
  // while it runs, the Hub is asked again; `check` changes with every answer, so each answer sets the next question
  useEffect(() => {
    if (!running) return;
    let live = true;
    const t = setTimeout(() => { getProofRun(source, run).then((x) => { if (live) { setCheck(x); setRead("read"); } }).catch((e: unknown) => {
      if (!live) return;
      if (e instanceof HttpError && [401, 403, 404].includes(e.status)) { setCheck(null); setA(null); setRead("read"); }
      else { setRead("failed"); setCheck((c) => c && { ...c }); }
    }); }, 3000);
    return () => { live = false; clearTimeout(t); };
  }, [source, run, check, running]);
  const trouble = read === "failed" ? <Note tone="bad">Whether this run can be checked in the running app could not be read. <Button small onClick={() => setAgain((n) => n + 1)}>Try again</Button></Note> : null;
  if (!check && (!a || (!a.proof && !a.page && !said))) return read === "reading" ? <Loading what="Reading whether the running app can be checked" rows={1} /> : trouble;
  const change = (f: () => Promise<AppProofAnswer>, done: string): void => void act(async () => {
    setA(await f());
    return done;
  });
  const press = (f: () => Promise<ProofRunView>): void => void checking.act(async () => {
    setCheck(await f());
    return "";
  });
  return <>{trouble}<AppProofCard a={a ?? NONE} busy={busy} msg={said} origin={base()} canShare={canAct && canShare && read !== "failed"}
    check={check && (!canAct || read === "failed") ? { ...check, can: [] } : check} checkBusy={checking.busy} checkMsg={checking.said} listed={listed}
    onCheck={() => press(() => startProofRun(source, run))} onStop={() => press(() => stopProofRun(source, run))}
    onShare={(videos) => change(() => shareAppProof(source, run, videos), "The page is made.")} onUnshare={() => change(() => unshareAppProof(source, run), "The page is taken down.")} /></>;
}
