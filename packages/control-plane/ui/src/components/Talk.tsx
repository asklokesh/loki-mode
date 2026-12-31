// The thread a signed-in person has with Loki. New file: no component owned a conversation with Loki inside the Hub.
// It gives a dialog its two parts, so the field and the send button stay in the foot, above the keyboard of a phone.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { getTalk, getThreads, sayLine, sayYes, type TalkAnswer } from "../lib/talk";
import { href } from "../lib/router";
import { useDraft } from "../lib/started";
import { useLive } from "../lib/touch";
import { Button, TextField } from "./Controls";
import { Loading, Note, Time } from "./Status";

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** How often a thread with a question still open is read again, and how often one with work still open. */
const ASKING_MS = 3000, WORKING_MS = 15_000;

export function useTalk(active: boolean, onFollow: () => void, onWork: (text: string) => void): { body: ReactNode; foot: ReactNode } {
  const [a, setA] = useState<TalkAnswer | null>(null);
  const [read, setRead] = useState(false);
  // one line per signed-in person: it is kept whichever thread is open, as the field itself is
  const [text, setText] = useDraft("talk");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const pending = useRef(false), revision = useRef(0);
  // the last read of the thread got no answer from the Hub
  const [quiet, setQuiet] = useState(false);
  const run = (job: () => Promise<TalkAnswer>, done?: () => void): void => {
    if (pending.current) return;
    pending.current = true;
    revision.current++;
    setBusy(true);
    setErr(null);
    job().then((x) => { setA(x); setQuiet(false); done?.(); }, (e: unknown) => setErr(words(e)))
      .finally(() => { pending.current = false; setBusy(false); });
  };
  // the newest thread of this person, once the tab is opened
  useEffect(() => {
    if (!active || a) return;
    let live = true;
    getThreads().then((t) => (t.threads[0] ? getTalk(t.threads[0].id) : null)).then((x) => { if (live && x) setA((now) => now ?? x); }, (e: unknown) => { if (live) setErr(words(e)); }).finally(() => { if (live) setRead(true); });
    return () => { live = false; };
  }, [active, a, retry]);
  const thread = a?.thread ?? null, asking = a?.lines.at(-1)?.by === "person";
  useLive(() => {
    if (pending.current || !thread) return;
    const seen = revision.current;
    return getTalk(thread).then((x) => {
      if (revision.current !== seen) return;
      setQuiet(false);
      setA((now) => (now?.thread === thread && x.thread === thread ? x : now));
    }, (e: unknown) => { if (revision.current === seen) setQuiet(true); throw e; });
  },
    asking ? ASKING_MS : WORKING_MS, active && !!thread && (asking || !!a?.work), thread ?? "");
  const plan = asking || quiet ? undefined : a?.lines.filter((l) => l.waits).at(-1);
  const maySay = a?.can.say !== false;
  // the newest line is the one in view
  const end = useRef<HTMLDivElement>(null), count = a?.lines.length ?? 0;
  useEffect(() => { if (active) end.current?.scrollIntoView({ block: "nearest" }); }, [active, count, asking]);
  const body = (
    <div className="lk-blocks">
      {a && a.lines.length ? (
        <>
          <ul className="lk-blocks" aria-live="polite" aria-relevant="additions">
            {a.lines.map((l) => (
              <li key={l.id} className="lk-block">
                <p><strong>{l.by === "loki" ? "Loki" : "You"}</strong> <span className="lk-f3"><Time at={l.at} /></span></p>
                <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{l.text}</p>
                {l === plan && l.item_id === null && a.can.start && thread ? <Button kind="main" disabled={busy} onClick={() => run(() => sayYes(thread, l.waits!.shown))}>Yes, start this</Button> : null}
                {!quiet && a.pick && a.can.start && thread && l.by === "loki" && l.text === "Which repository?" && a.lines.indexOf(l) >= a.lines.length - 2 ? (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {a.pick.repos.map((r) => <Button key={r} small disabled={busy} onClick={() => run(() => sayLine(thread, `start ${r}${/^#\d+(?=\s|$)/.test(a.pick!.goal) ? "" : " "}${a.pick!.goal}`))}>{r}</Button>)}
                  </div>
                ) : null}
                {l.by === "person" && !/^start\b/i.test(l.text) ? <Button small onClick={() => onWork(l.text)}>Make this work</Button> : null}
              </li>
            ))}
          </ul>
          {asking ? <p className="lk-f2" role="status">{quiet ? "This Hub did not answer just now. The thread is read again by itself." : "Loki is reading."}</p> : null}
          {a.work ? <p><a href={href.work(a.work)} onClick={onFollow}>Open the work</a></p> : null}
          <div className="lk-block"><Button disabled={busy} onClick={() => {
            if (pending.current) return;
            revision.current++;
            setQuiet(false);
            setErr(null);
            setA({ thread: null, title: "", lines: [], work: null, say: "", can: a.can });
          }}>New thread</Button></div>
        </>
      ) : !read && !a ? <Loading what="Reading your talk with Loki" /> : <p className="lk-f2">Ask a question, or say start and then what to do.</p>}
      {err ? <Note tone="bad">{err}</Note> : null}
      {err && !a ? <Button small onClick={() => { setErr(null); setRead(false); setRetry(n => n + 1); }}>Read thread again</Button> : null}
      <div ref={end} />
    </div>
  );
  const foot = (
    maySay ? <form style={{ display: "flex", gap: 8, alignItems: "end", width: "100%" }} onSubmit={(e) => { e.preventDefault(); const said = text.trim(); if (said) run(() => sayLine(thread, said), () => setText("")); }}>
      <div style={{ flex: 1, minWidth: 0 }}><TextField label="Your line" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" /></div>
      <Button kind="main" type="submit" disabled={busy || !text.trim()}>Send</Button>
    </form> : <p className="lk-text">This sign-in can read the thread.</p>
  );
  return { body, foot };
}
