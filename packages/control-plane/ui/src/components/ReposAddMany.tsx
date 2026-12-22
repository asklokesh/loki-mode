// Add many (Repositories page): list what a folder of checkouts or an owner's address holds, see one table, press one button. New file: Repos.tsx lists and adds
// one repository; the list and the add of many have their own states (listing, listed, adding, stopped, done, failed). The words are in lib/connect_many.ts.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { WorkCaps } from "../api";
import { addMany, diskText, DOES, CHIP_WORD, getMany, getManyOpen, headline, listMany, orderRows, countsOf, type ManyNew, type ManyRecord, type ManyView } from "../lib/connect_many";
import { labelClass } from "../lib/pages";
import { pulse } from "../lib/pulse";
import { Loading } from "./Shell";

type Phase = "idle" | "listing" | "listed" | "adding" | "stopped" | "done";
const SHOWN = 50;
const POLL_MS = 1500;

function Table({ rec, busy, onAnyway }: { rec: ManyRecord; busy: boolean; onAnyway: (name: string) => void }) {
  const [all, setAll] = useState(false);
  const rows = orderRows(rec.rows), shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <div>
      <div className="card flush"><div className="tw"><table>
        <caption className="sr">The repositories listed, and what Loki will do with each</caption>
        <thead><tr><th>Repository</th><th>What Loki will do</th><th>Why</th></tr></thead>
        <tbody>{shown.map((r) => (
          <tr key={r.name}>
            <td>{r.name}{r.address ? <div className="sub">{r.address}</div> : null}</td>
            <td><span className={labelClass(CHIP_WORD[r.state])}>{DOES[r.state]}</span></td>
            <td>
              {r.why ? r.why.charAt(0).toUpperCase() + r.why.slice(1) : ""}
              {r.state === "skipped" ? <> <button type="button" className="btn ghost" disabled={busy} onClick={() => onAnyway(r.name)} aria-label={`Add ${r.name} anyway`}>Add anyway</button></> : null}
            </td>
          </tr>
        ))}</tbody>
      </table></div></div>
      {rows.length > SHOWN ? <div className="btns"><button type="button" className="btn ghost" onClick={() => setAll((v) => !v)}>{all ? `Show the first ${SHOWN}` : `Show all ${rows.length}`}</button></div> : null}
    </div>
  );
}

/** Drawn on the Repositories page under Add a repository. caps: what this Hub said it can do here; onAdded: the repository list is read again. */
export function ReposAddMany({ caps, onAdded }: { caps: WorkCaps | null; onAdded: () => void }) {
  const [place, setPlace] = useState("");
  const [anyway, setAnyway] = useState<string[]>([]);
  const [rec, setRec] = useState<ManyView | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [news, setNews] = useState<ManyNew[]>([]);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const taken = useCallback((v: ManyView, running: boolean): void => {
    setRec(v);
    setPhase(running ? "adding" : v.done_at ? "done" : countsOf(v.rows).added + countsOf(v.rows).failed + countsOf(v.rows).waiting > 0 ? "stopped" : "listed");
  }, []);

  // a list left half done (the Hub restarted, or the page was closed) and the repositories that appeared at a place since it was added
  useEffect(() => {
    if (!caps?.act) return;
    void getManyOpen().then(async (o) => {
      if (!live.current) return;
      setNews(o.new);
      const first = o.open[0];
      if (!first) return;
      const v = await getMany(first.id);
      if (live.current) { taken(v, v.running === true); setPlace(v.place); }
    }).catch(() => { /* the form below still works; a failed read here is said when the person lists */ });
  }, [caps?.act, taken]);

  // while the Hub adds, read the list again until it ends
  useEffect(() => {
    if (phase !== "adding" || !rec) return;
    const id = rec.id;
    const t = setTimeout(() => {
      getMany(id).then((v) => {
        if (!live.current) return;
        taken(v, v.running === true);
        if (!v.running) {
          if (!v.done_at) { setPhase("stopped"); setError(v.error ?? null); }
          onAdded();
          pulse();
        }
      }).catch((e: Error) => { if (live.current) { setError(`Loki could not read how far the add has got: ${e.message} Reload this page to look again.`); setPhase("stopped"); } });
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [phase, rec, taken, onAdded]);

  const list = async (where: string, also: string[]): Promise<void> => {
    setError(null);
    setPhase("listing");
    try {
      const r = await listMany(where, also);
      if (!live.current) return;
      setAnyway(also);
      taken(r, false);
    } catch (e) {
      if (!live.current) return;
      setPhase(rec ? "listed" : "idle");
      setError((e as Error).message);
    }
  };
  const go = async (): Promise<void> => {
    if (!rec) return;
    setError(null);
    try {
      await addMany(rec.id);
      if (live.current) setPhase("adding");
    } catch (e) {
      if (live.current) setError((e as Error).message);
    }
  };

  if (!caps?.act) return <p className="note">To add many repositories at once, open this Hub on the machine that runs it, or run <span className="cmd">loki knowledge add</span> with a folder that holds your checkouts there.</p>;
  const where = place.trim();
  const fresh = rec !== null && where === rec.place && phase !== "idle" && phase !== "listing";
  const todo = rec ? countsOf(rec.rows) : null;
  const left = todo ? todo.to_add + todo.waiting + todo.failed : 0;
  const busy = phase === "listing" || phase === "adding";
  const disk = rec ? diskText(rec) : null;
  const tight = rec !== null && rec.need_kb !== null && rec.need_kb > rec.free_kb;
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (busy || where === "") return;
    if (fresh && phase !== "done" && left > 0) void go();
    else void list(where, fresh ? anyway : []);
  };
  const primary = phase === "listing" ? "Listing" : phase === "adding" ? "Adding" : fresh && phase !== "done" && left > 0 ? (tight ? `Go on and add ${left}` : phase === "stopped" ? `Continue adding ${left}` : `Add ${left}`) : "List them";
  return (
    <form className="blk" onSubmit={submit}>
      <h2>Add many</h2>
      <div className="fields" style={{ maxWidth: 560, marginTop: 10 }}>
        <label>A folder that holds your checkouts, or the address of your organisation on your code host
          <input value={place} onChange={(e) => setPlace(e.target.value)} placeholder="https://github.com/acme" autoCapitalize="none" autoComplete="off" spellCheck={false} disabled={phase === "adding"} />
        </label>
      </div>
      {news.filter((n) => n.new_rows.length > 0).map((n) => (
        <p key={n.place} className="note info">{n.new_rows.length === 1 ? "1 new repository" : `${n.new_rows.length} new repositories`} at {n.place}. <button type="button" className="btn" disabled={busy} onClick={() => { setPlace(n.place); void list(n.place, []); }}>Add them</button></p>
      ))}
      {phase === "listing" ? <Loading what="Listing what is there" rows={2} /> : null}
      {error ? <div className="err" role="alert">{error}{rec && phase !== "listing" ? " Press the button to try again." : ""}</div> : null}
      {rec && phase !== "listing" ? (
        <div>
          <p className="msg" role="status">{headline(rec, phase === "adding" || phase === "done")}</p>
          {rec.rows.length === 0 ? <p className="note">Nothing was listed there. Check the address, and that the sign-in this machine holds may read it.</p> : <Table rec={rec} busy={busy} onAnyway={(name) => void list(rec.place, [...new Set([...anyway, name])])} />}
          {disk && phase !== "done" ? <p className={`note${tight ? " warn" : ""}`}>{disk}</p> : null}
          {rec.said ? <p className="note">{rec.said}</p> : <p className="note">Listed: what this sign-in may read.</p>}
          {phase === "stopped" ? <p className="note warn">The add stopped before it finished. Press Continue to go on from the same list; nothing is added twice.</p> : null}
          {phase === "done" && todo && todo.failed + todo.waiting === 0 ? <p className="msg" role="status">Loki reads them now. Start a change in every repository it applies to from Work.</p> : null}
          {phase === "done" && todo && todo.failed + todo.waiting > 0 ? <p className="note warn">{todo.failed + todo.waiting} did not go in. Sign in again or free some space if a row says so, then press List them again; what is added stays.</p> : null}
        </div>
      ) : null}
      {phase === "idle" && !rec && !error ? <p className="note">Loki lists what is there first and adds nothing until you press Add. For now a change in every repository runs in a folder of checkouts; repositories added by address can be searched, not changed.</p> : null}
      <div className="btns"><button type="submit" className="btn pri" disabled={busy || where === ""}>{primary}</button></div>
    </form>
  );
}
