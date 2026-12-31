// Did the number move: the watched numbers of a repository with their one line, and the metrics source in Settings. New file: no part shows a
// number about a live change.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { getNumbers, readNumber, saveNumberSource, setEveryChange, testNumberSource, watchNumber, type NumbersAnswer } from "../lib/numbers";
import { Tile, Tiles } from "./Chart";
import { Button, Checkbox, Field, Select, TextField } from "./Controls";
import { usePhone } from "./Table";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";

function useNumbers(repo?: string) {
  const [data, setData] = useState<NumbersAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false), turn = useRef(0);
  const run = useCallback(async (f: () => Promise<NumbersAnswer>, say = false): Promise<boolean> => {
    if (pending.current) return false;
    const my = ++turn.current;
    pending.current = true; setBusy(true);
    try {
      const d = await f();
      if (my !== turn.current) return false;
      setData(d); setSaid(say ? d.say : null); setError(null); return true;
    } catch (e) {
      if (my === turn.current) {
        if (e instanceof HttpError && [401, 403, 404].includes(e.status)) { setData(null); setSaid(null); }
        setError(e instanceof Error ? e.message : String(e));
      }
      return false;
    } finally {
      if (my === turn.current) { pending.current = false; setBusy(false); }
    }
  }, []);
  useEffect(() => {
    void run(() => getNumbers(repo));
    return () => { ++turn.current; pending.current = false; };
  }, [run, repo]);
  return { data, error, said, busy, run };
}

/** The clock time Loki reads at, in this browser's own time; the day too when it is not today. */
function clock(iso: string): string {
  const d = new Date(iso), time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${time} on ${d.toLocaleDateString([], { day: "numeric", month: "short" })}`;
}

/** For a number with no live time: a person says when it went live, and it is read. */
function SayLive({ busy, read }: { busy: boolean; read: (liveAt: string) => void }) {
  const [at, setAt] = useState(""), ms = Date.parse(at);
  return (
    <>
      <TextField label="Went live at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
      <Button small busy={busy} disabled={!Number.isFinite(ms) || ms > Date.now()} onClick={() => read(new Date(ms).toISOString())}>Read</Button>
    </>
  );
}

export function Moved({ repo }: { repo?: string }) {
  if (repo && (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.startsWith("local/"))) return null;
  return <NumbersForRepo key={repo ?? ""} repo={repo} />;
}

function NumbersForRepo({ repo }: { repo?: string }) {
  const { data, error, said, busy, run } = useNumbers(repo), phone = usePhone();
  const [query, setQuery] = useState(""), [minutes, setMinutes] = useState("60"), [live, setLive] = useState(""), [every, setEvery] = useState(false), [sourceId, setSourceId] = useState("");
  if (!data) return error ? <div className="lk-pad"><Unread what="The watched numbers could not be read." details={error} retry={() => void run(() => getNumbers(repo))} /></div> : null;
  if (!data.on) return null; // turned off in Settings: this page has nothing to say about it
  const source = data.sources.find((s) => s.id === sourceId) ?? (!sourceId && data.sources.length === 1 ? data.sources[0] : null);
  const liveMs = Date.parse(live);
  const valid = !!query.trim() && Number.isSafeInteger(Number(minutes)) && Number(minutes) >= 1 &&
    (!live || Number.isFinite(liveMs) && liveMs <= Date.now());
  const rows = repo ? data.watched.filter((w) => w.repo?.toLowerCase() === repo.toLowerCase()) : data.watched;
  const mutating = data.can.watch && !error;
  const add = async (): Promise<void> => {
    if (!repo || !source || !valid || !mutating) return;
    if (await run(() => watchNumber({ source: source.id, repo, query, window_min: Number(minutes), every_change: every, ...(Number.isFinite(liveMs) ? { live_at: new Date(liveMs).toISOString() } : {}) }), true)) { setQuery(""); setEvery(false); }
  };
  return (
    <div className="lk-pad"><section className="lk-sect" data-testid="moved">
      <h2>Watched metrics</h2>
      <p className="lk-f2">Before and after readings use the recorded live time and measurement window. Use deployment evidence to establish which revision was serving.</p>
      {error ? <Unread what="Showing previous readings. Actions need a fresh read." details={error} retry={() => void run(() => getNumbers(repo))} />
        : <Button small disabled={busy} onClick={() => void run(() => getNumbers(repo))}>Refresh metrics</Button>}
      {said ? <Note>{said}</Note> : null}
      {rows.length === 0 ? <Empty small title="No metric watched here">{data.sources.length && mutating ? "Choose a source and enter a query to watch." : "Ask the Hub owner to configure a metrics source and watch."}</Empty> : null}
      {rows.map((w) => (
        <div key={w.id} className="lk-block" data-testid="watched-number" role="group" aria-label={w.line}>
          {phone && w.before !== null && w.after !== null ? <Tiles flat><Tile label="Before" value={w.before} /><Tile label="After" value={w.after} /></Tiles> : null}
          <span className="lk-long">{w.reads_at ? w.line.replace(w.reads_at, clock(w.reads_at)) : w.line}</span>
          {repo ? null : <span className="lk-f3 lk-long">{w.repo}</span>}
          <p className="lk-f3">Watch recorded <Time at={w.at} ago={false} /></p>
          <div className="lk-acts">
            {mutating && w.every_change ? <Button small busy={busy} onClick={() => void run(() => setEveryChange(w.id, false, repo), true)}>Stop watching every change</Button> : null}
            {mutating && w.state !== "watching" ? <Button small busy={busy} onClick={() => void run(() => readNumber(w.id, repo), true)}>Read again</Button> : null}
            {mutating && w.state === "watching" && !w.live ? <SayLive busy={busy} read={(at) => void run(() => readNumber(w.id, repo, at), true)} /> : null}
          </div>
        </div>
      ))}
      {repo && data.sources.length > 0 && mutating ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <TextField label="Number to watch" value={query} onChange={(e) => setQuery(e.target.value)} help="A query of your metrics source that answers one value. $window stands for the window." />
          {data.sources.length > 1 ? <Field label="Metrics source">{(f) => <Select id={f.id} label="Metrics source" value={source?.id ?? ""} placeholder="Choose a source" options={data.sources.map((s) => ({ value: s.id, label: s.name }))} onChange={setSourceId} />}</Field>
            : <p className="lk-f3 lk-long">Source: {source?.name ?? "Select a current metrics source."}</p>}
          <TextField label="Window in minutes" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          <TextField label="Went live at" type="datetime-local" value={live} onChange={(e) => setLive(e.target.value)} help="Leave empty when the change goes live through delivery." />
          <Checkbox label="Watch it for every change that goes live here" checked={every} onChange={setEvery} />
          <Button type="submit" busy={busy} disabled={!source || !valid}>Watch</Button>
        </form>
      ) : null}
    </section></div>
  );
}

export function NumberDoor() {
  const { data, error, said, busy, run } = useNumbers();
  const [name, setName] = useState(""), [address, setAddress] = useState(""), [keyRef, setKeyRef] = useState("");
  if (!data) return error ? <Unread what="The metrics source could not be read." details={error} retry={() => void run(() => getNumbers())} /> : <Loading what="Loading the metrics source" />;
  const save = async (): Promise<void> => {
    if (await run(() => saveNumberSource({ name, address, key_ref: keyRef || null }), true)) { setName(""); setAddress(""); setKeyRef(""); }
  };
  return (
    <section className="lk-blocks" data-testid="number-door">
      {!data.on ? <p className="lk-f2">{data.say}</p> : null}
      {error ? <Unread what="Showing previously read sources." details={error} retry={() => void run(() => getNumbers())} /> : null}
      {said ? <Note>{said}</Note> : null}
      {data.sources.length === 0 ? <Empty small title="No metrics source">Loki only reads from it.</Empty> : null}
      {data.sources.map((s) => (
        <div key={s.id} className="lk-block" data-testid="number-source">
          <h3>{s.name}</h3>
          <p className="lk-f2 lk-sm lk-long">{s.address}. {s.key_ref ? "Hub secret configured." : "No secret configured."}{s.last_test ? ` Previous test: ${plainTimes(s.last_test)}` : " Not tested."}</p>
          {data.on && data.can.source && !error ? <Button small busy={busy} onClick={() => void run(() => testNumberSource(s.id), true)}>Test source</Button> : null}
        </div>
      ))}
      {data.can.source && !error ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField label="Address" value={address} onChange={(e) => setAddress(e.target.value)} />
          <TextField label="Secret name" value={keyRef} onChange={(e) => setKeyRef(e.target.value)} help="The name of a secret the Hub already has, never the key itself." />
          <Button type="submit" kind="main" busy={busy} disabled={!name || !address}>Save source</Button>
        </form>
      ) : null}
    </section>
  );
}
