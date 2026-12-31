// "See it" on a piece of work: what changed (pictures and answers), the change opened running, and what should change. New file: no screen part showed input from a preview.
// Built from the shared parts only (Status, Controls). Buttons follow the server's `can`. Routes, requests, bodies and remarks are text from outside and are drawn as text.
import { byName } from "../lib/wide";
import { useCallback, useEffect, useRef, useState } from "react";
import { dropChange, getPreview, getSeen, makeChange, openRunning, pictureOf, remark, seeWords, stateWord, stopRunning, type PreviewAnswer, type Reply, type Seen } from "../lib/preview";
import { Button, CopyButton, Fold, TextArea, vars } from "./Controls";
import { Loading, Note, Time, Unread } from "./Status";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const STATE: Record<string, string> = { said: "Waiting for a yes", started: "Started", dropped: "Dropped" };
// Side by side where both fit, under each other where they do not (a phone). No picture is wider than its column.
const PAIR = vars({ alignItems: "flex-start" });
const SIDE = vars({ flex: "1 1 min(280px, 100%)", minWidth: 0 });

function Shot({ source, run, route, side, name }: { source: string; run: string; route: string; side: "Before" | "After"; name: string | null | undefined }) {
  const [url, setUrl] = useState<string | null>(null), [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let gone = false, made: string | null = null;
    setUrl(null);
    setErr(null);
    if (name) {
      pictureOf(source, run, name).then((u) => {
        if (gone) {
          URL.revokeObjectURL(u);
          return;
        }
        made = u;
        setUrl(u);
      }, (e) => { if (!gone) setErr(why(e)); });
    }
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [source, run, name]);
  return (
    <div style={SIDE}>
      <p className="lk-f2 lk-sm">{side}</p>
      {!name ? <p className="lk-f3 lk-sm">No picture.</p>
        : err ? <p className="lk-f3 lk-sm lk-long">This picture could not be read. {err}</p>
        : url ? <img src={url} alt={`${side}: ${route}`} style={{ width: "100%", height: "auto" }} />
        : <Loading what="Reading the picture" rows={1} />}
    </div>
  );
}

const replyText = (r: Reply): string => `${r.status ?? "no status"}\n${typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? null, null, 2)}`;
function Answer({ side, reply }: { side: "Before" | "After"; reply: Reply | null | undefined }) {
  return (
    <div style={SIDE}>
      <p className="lk-f2 lk-sm">{side}</p>
      {reply ? <pre className="lk-code lk-pad lk-mono" tabIndex={0}>{replyText(reply)}</pre> : <p className="lk-f3 lk-sm">No answer.</p>}
    </div>
  );
}

function Remark({ workId, route, done }: { workId: string; route: string; done: (say: string) => void }) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const keep = () => {
    setBusy(true);
    setErr(null);
    void remark(workId, route, text.trim()).then(() => {
      setText("");
      done("Kept. It becomes work only after a yes.");
    }, (e) => setErr(why(e))).finally(() => setBusy(false));
  };
  return (
    <div className="lk-block">
      <TextArea label="What should change here?" value={text} error={err ?? undefined} onChange={(e) => setText(e.target.value)} />
      <Button small busy={busy} disabled={!text.trim()} onClick={keep}>Keep this remark</Button>
    </div>
  );
}

function Changes({ workId, source, run, seen, canRemark, done }: { workId: string; source: string; run: string; seen: Seen; canRemark: boolean; done: (say: string) => void }) {
  const [more, setMore] = useState(false);
  const answers = seen.answers ?? [];
  const same = answers.filter((a) => !a.changed);
  const one = (a: (typeof answers)[number], i: number) => (
    <div key={`${a.request}-${i}`} className="lk-block" role="group" aria-label={a.request}>
      <p className="lk-name lk-long">{a.request}</p>
      <div className="lk-facts" style={PAIR}>
        <Answer side="Before" reply={a.before} />
        <Answer side="After" reply={a.after} />
      </div>
      {canRemark ? <Remark workId={workId} route={a.request} done={done} /> : null}
    </div>
  );
  return (
    <>
      {(seen.pictures ?? []).map((p) => (
        <div key={p.route} className="lk-block" role="group" aria-label={p.route}>
          <p className="lk-name lk-long">{p.route}</p>
          <div className="lk-facts" style={PAIR}>
            <Shot source={source} run={run} route={p.route} side="Before" name={p.before} />
            <Shot source={source} run={run} route={p.route} side="After" name={p.after} />
          </div>
          {canRemark ? <Remark workId={workId} route={p.route} done={done} /> : null}
        </div>
      ))}
      {answers.filter((a) => a.changed).map(one)}
      {same.length > 0 ? <Fold label="Answers that did not change" count={same.length} open={more} onToggle={() => setMore(!more)} /> : null}
      {more ? same.map(one) : null}
      {(seen.lines ?? []).map((l) => (
        <div key={l.n} className="lk-block">
          <p className="lk-name lk-long">{l.line}</p>
          <p className="lk-sm">{stateWord(l.state).replace(/^./, (c) => c.toUpperCase())}</p>
          {l.reason ? <p className="lk-sm lk-long">{l.reason}</p> : null}
          {(l.steps ?? []).length > 0 ? <ol className="lk-sm lk-long">{(l.steps ?? []).map((s, i) => <li key={i}>{s}</li>)}</ol> : null}
          {l.before || l.after ? (
            <div className="lk-facts" style={PAIR}>
              <Shot source={source} run={run} route={`line ${l.n}`} side="Before" name={l.before} />
              <Shot source={source} run={run} route={`line ${l.n}`} side="After" name={l.after} />
            </div>
          ) : null}
          {l.base ? <p className="lk-f3 lk-sm">{l.base}</p> : null}
        </div>
      ))}
      {seen.cost ? <p className="lk-f3 lk-sm">{seen.cost}</p> : null}
      {(seen.left ?? []).map((line) => <p key={line} className="lk-f3 lk-sm lk-long">{line}</p>)}
    </>
  );
}

/** onLines is told the run whose checked lines stand here, so the page draws them once. */
export function PreviewPoint({ workId, onLines }: { workId: string; onLines?: (run: string | null) => void }) {
  const [read, setRead] = useState<{ work: string; data: PreviewAnswer | null; error: string | null } | null>(null);
  const [said, setSaid] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState<Seen | null>(null), [seenErr, setSeenErr] = useState<string | null>(null);
  const request = useRef(0);
  const selected = read?.work === workId ? read : null;
  const data = selected?.data ?? null, err = selected?.error ?? null;
  const load = useCallback(() => {
    const id = ++request.current;
    void getPreview(workId).then(
      data => { if (id === request.current) setRead({ work: workId, data, error: null }); },
      e => { if (id === request.current) setRead({ work: workId, data: null, error: why(e) }); },
    );
  }, [workId]);
  useEffect(() => { load(); return () => { request.current++; }; }, [load]);
  const source = data?.of?.source, run = data?.of?.run;
  const loadSeen = useCallback(() => {
    setSeen(null);
    setSeenErr(null);
    if (source && run) getSeen(source, run).then(setSeen, (e) => setSeenErr(why(e)));
  }, [source, run]);
  useEffect(loadSeen, [loadSeen]);
  // Refresh both startup and heartbeat state while the Hub still owns the preview.
  useEffect(() => {
    if (!data?.starting && !data?.running) return;
    const t = setTimeout(load, data.starting ? 3000 : 5000);
    return () => clearTimeout(t);
  }, [data, load]);
  const act = (p: Promise<{ say?: string }>) => {
    setBusy(true);
    setSaid(null);
    void p.then((a) => setSaid(a.say ?? null), (e) => setSaid(why(e))).finally(() => {
      setBusy(false);
      load();
    });
  };
  const kept = (say: string) => {
    setSaid(say);
    load();
  };
  // With no picture, no answer and no preview to open, the part is not drawn, and the page hides its heading with it.
  const words = data ? seeWords(data, seen) : null, shown = (seen?.pictures?.length ?? 0) + (seen?.answers?.length ?? 0) + (seen?.lines?.length ?? 0) > 0;
  const lined = source && run && !words?.only && !seenErr && seen?.lines?.length ? `${source}/${run}` : null;
  useEffect(() => { onLines?.(lined); }, [lined]); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <Unread what="The preview could not be read." details={err} retry={load} />;
  if (!data || !words || words.only || !(shown || said || data.running || data.starting || words.open || words.lines.length || data.points.length)) return null;
  const running = data.running;
  const reported = running?.availability === "reported";
  return (
    <section className="lk-sect">
      {seenErr ? <Unread what="What there is to see could not be read." details={seenErr} retry={loadSeen} /> : shown && seen?.say ? <p>{seen.say}</p> : null}
      {source && run && seen && shown ? <Changes workId={workId} source={source} run={run} seen={seen} canRemark={!!data.can.remark} done={kept} /> : null}
      {words.note ? <p className="lk-f3 lk-sm">{words.note}</p> : null}
      {said ? <Note tone="ok">{said}</Note> : null}
      {running ? (
        <div className="lk-block">
          <p className="lk-long">Preview {running.commit ? <code title={running.commit}>{running.commit.slice(0, 12)}</code> : "revision unknown"}, started by {byName(running.by)}, <Time at={running.at} /></p>
          {reported && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(running.address) ? <>
            <p><a href={running.address} target="_blank" rel="noreferrer">{running.address}</a>{" "}<CopyButton text={running.address} label="Copy the address" small /></p>
            <p>The launcher reported this local preview. Open it on the Hub's computer. Promotion requires its own deployment checks.</p>
          </> : <p>{running.availability === "superseded"
            ? "This preview is for an earlier revision. Stop it and open a preview of the current revision."
            : "The preview address is unconfirmed. Wait for the launcher or stop this preview and open it again."}</p>}
          <p className="lk-long">It has no key of yours. Loki does not cut its network.{running.data ? ` ${running.data}` : ""}</p>
          {words.stop ? <Button small busy={busy} onClick={() => act(stopRunning(running.id))}>Stop it</Button> : null}
        </div>
      ) : null}
      {words.lines.filter((line) => line !== data.open_say).map((line) => <p key={line} className="lk-long">{line}</p>)}
      {words.starting ? <Button small busy={busy} onClick={() => act(stopRunning(words.starting!))}>Stop it</Button> : null}
      {words.open ? <div className="lk-block"><Button small busy={busy} onClick={() => act(openRunning(workId))}>Open it running</Button></div> : null}
      {data.points.map((p) => (
        <div key={p.id} className="lk-block">
          <p>{STATE[p.state] ?? p.state}. Said by {byName(p.by)}, <Time at={p.at} />{p.repo ? `, for ${p.repo}` : ""}</p>
          <pre className="lk-code lk-pad lk-mono">{p.shown}</pre>
          {p.expected ? <p className="lk-f3 lk-sm">{p.expected.text}</p> : null}
          {p.state === "said" && data.can.decide
            ? <div className="lk-facts"><Button small busy={busy} onClick={() => act(makeChange(p.id, p.seen))}>Make this change</Button><Button small disabled={busy} onClick={() => act(dropChange(p.id))}>Drop</Button></div>
            : null}
        </div>
      ))}
    </section>
  );
}
