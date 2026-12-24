// Did the number move: the watched numbers of a repository with their one line, and the metrics source in Settings. New file: no part shows a
// number about a live change.
import { useCallback, useEffect, useState } from "react";
import { getNumbers, readNumber, saveNumberSource, setEveryChange, testNumberSource, watchNumber, type NumbersAnswer } from "../lib/numbers";
import { Tile, Tiles } from "./Chart";
import { Button, Checkbox, TextField } from "./Controls";
import { usePhone } from "./Table";
import { Empty, Loading, Note, plainTimes, Time, Unread } from "./Status";

function useNumbers(repo?: string) {
  const [data, setData] = useState<NumbersAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (f: () => Promise<NumbersAnswer>, say = false): Promise<boolean> => {
    setBusy(true);
    try { const d = await f(); setData(d); setSaid(say ? d.say : null); setError(null); return true; } catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; } finally { setBusy(false); }
  }, []);
  useEffect(() => { void run(() => getNumbers(repo)); }, [run, repo]);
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
      <Button small busy={busy} disabled={!Number.isFinite(ms)} onClick={() => read(new Date(ms).toISOString())}>Read</Button>
    </>
  );
}

export function Moved({ repo }: { repo?: string }) {
  const { data, error, said, busy, run } = useNumbers(repo), phone = usePhone();
  const [query, setQuery] = useState(""), [minutes, setMinutes] = useState("60"), [live, setLive] = useState(""), [every, setEvery] = useState(false);
  if (!data) return error ? <div className="lk-pad"><Unread what="The watched numbers could not be read." details={error} retry={() => void run(() => getNumbers(repo))} /></div> : <Loading what="Loading numbers" />;
  const source = data.sources[0];
  const liveMs = Date.parse(live);
  const add = async (): Promise<void> => {
    if (!repo || !source) return;
    if (await run(() => watchNumber({ source: source.id, repo, query, window_min: Number(minutes), every_change: every, ...(Number.isFinite(liveMs) ? { live_at: new Date(liveMs).toISOString() } : {}) }), true)) { setQuery(""); setEvery(false); }
  };
  return (
    <div className="lk-pad"><section className="lk-sect" data-testid="moved">
      <h2>Did it move</h2>
      {!data.on ? <p className="lk-f2">{data.say}</p> : null}
      {error ? <Note tone="bad">{error}</Note> : null}
      {said ? <Note>{said}</Note> : null}
      {data.on && data.watched.length === 0 ? <Empty small title="No number is watched">{source ? "Name one number for a shipped change." : "Add a metrics source in Settings first."}</Empty> : null}
      {data.watched.map((w) => (
        <div key={w.id} className="lk-line" data-testid="watched-number">
          {phone && w.before !== null && w.after !== null ? <Tiles flat><Tile label="Before" value={w.before} /><Tile label="After" value={w.after} /></Tiles> : null}
          <span>{w.reads_at ? w.line.replace(w.reads_at, clock(w.reads_at)) : w.line}</span>
          {repo ? null : <span className="lk-f3 lk-long">{w.repo}</span>}
          <span className="lk-f3"><Time at={w.at} /></span>
          {data.can.watch && w.every_change ? <Button small busy={busy} onClick={() => void run(() => setEveryChange(w.id, false, repo), true)}>Stop watching every change</Button> : null}
          {data.on && data.can.watch && w.state !== "watching" ? <Button small busy={busy} onClick={() => void run(() => readNumber(w.id, repo), true)}>Read again</Button> : null}
          {data.on && data.can.watch && w.state === "watching" && !w.live ? <SayLive busy={busy} read={(at) => void run(() => readNumber(w.id, repo, at), true)} /> : null}
        </div>
      ))}
      {data.on && repo && source && data.can.watch ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <TextField label="Number to watch" value={query} onChange={(e) => setQuery(e.target.value)} help="A query of your metrics source that answers one value. $window stands for the window." />
          <TextField label="Window in minutes" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          <TextField label="Went live at" type="datetime-local" value={live} onChange={(e) => setLive(e.target.value)} help="Leave empty when the change goes live through delivery." />
          <Checkbox label="Watch it for every change that goes live here" checked={every} onChange={setEvery} />
          <Button type="submit" busy={busy} disabled={!query || !(Number(minutes) >= 1)}>Watch</Button>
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
      {error ? <Note tone="bad">{error}</Note> : null}
      {said ? <Note>{said}</Note> : null}
      {data.sources.length === 0 ? <Empty small title="No metrics source">Loki only reads from it.</Empty> : null}
      {data.sources.map((s) => (
        <div key={s.id} className="lk-block" data-testid="number-source">
          <h3>{s.name}</h3>
          <p className="lk-f2 lk-sm">{s.address}. {s.key_ref ? `Key on the Hub at ${s.key_ref}.` : "No key."}{s.last_test ? ` ${plainTimes(s.last_test)}` : " Not tested."}</p>
          {data.on && data.can.source ? <Button small busy={busy} onClick={() => void run(() => testNumberSource(s.id), true)}>Test</Button> : null}
        </div>
      ))}
      {data.can.source ? (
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
