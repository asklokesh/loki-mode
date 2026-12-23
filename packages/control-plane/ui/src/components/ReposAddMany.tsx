// Add many (Repositories page): list what a folder of checkouts or an owner's address holds, see one table, press one button. New file: Repos.tsx lists and adds
// one repository; the list and the add of many have their own states (listing, listed, adding, stopped, done, failed). The words are in lib/connect_many.ts.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { WorkCaps } from "../api";
import { addMany, diskText, DOES, getMany, getManyOpen, headline, listMany, orderRows, countsOf, type ManyNew, type ManyRecord, type ManyView } from "../lib/connect_many";
import { pulse } from "../lib/pulse";
import { Button, TextField } from "./Controls";
import type { IconId, Tone } from "./Icon";
import { Loading, Note, Tag } from "./Status";
import { DataTable, type Column } from "./Table";

type Phase = "idle" | "listing" | "listed" | "adding" | "stopped" | "done";
const SHOWN = 50;
const MARK: Partial<Record<ManyRecord["rows"][number]["state"], [IconId, Tone]>> = { added: ["check", "ok"], failed: ["x", "bad"], waiting: ["half", "warn"], to_add: ["plus", "f2"] };
const POLL_MS = 1500;

function Table({ rec, busy, onAnyway }: { rec: ManyRecord; busy: boolean; onAnyway: (name: string) => void }) {
  const [all, setAll] = useState(false);
  const rows = orderRows(rec.rows), shown = all ? rows : rows.slice(0, SHOWN);
  const columns: Column<ManyRecord["rows"][number]>[] = [
    { key: "repo", label: "Repository", cell: (r) => <>{r.name}{r.address ? <div className="lk-f3 lk-sm lk-long">{r.address}</div> : null}</> },
    { key: "does", label: "What Loki will do", w: 200, cell: (r) => <Tag icon={MARK[r.state]?.[0]} tone={MARK[r.state]?.[1]}>{DOES[r.state]}</Tag> },
    { key: "why", label: "Why", cell: (r) => <>{r.why ? r.why.charAt(0).toUpperCase() + r.why.slice(1) : ""}{r.state === "skipped" ? <> <Button small disabled={busy} onClick={() => onAnyway(r.name)} aria-label={`Add ${r.name} anyway`}>Add anyway</Button></> : null}</> },
  ];
  return (
    <div className="lk-sect">
      <div className="lk-scroll" tabIndex={0} aria-label="The repositories listed, and what Loki will do with each">
        <DataTable<ManyRecord["rows"][number]> label="The repositories listed, and what Loki will do with each" columns={columns} rows={shown} rowId={(r) => r.name} wrap
          summary={(r) => ({ icon: MARK[r.state]?.[0] ?? "dash", tone: MARK[r.state]?.[1], title: r.name, facts: [DOES[r.state], r.why, r.address].filter(Boolean).join(" · "), right: r.state === "skipped" ? <Button small className="lk-tap" disabled={busy} onClick={() => onAnyway(r.name)} aria-label={`Add ${r.name} anyway`}>Add anyway</Button> : undefined })} />
      </div>
      {rows.length > SHOWN ? <div className="lk-acts"><Button kind="plain" onClick={() => setAll((v) => !v)}>{all ? `Show the first ${SHOWN}` : `Show all ${rows.length}`}</Button></div> : null}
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

  if (!caps?.act) return <Note tone="warn" icon="lock">To add many repositories at once, open this Hub on the machine that runs it, or run <span className="lk-code">loki knowledge add</span> with a folder that holds your checkouts there.</Note>;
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
    <form className="lk-sect" onSubmit={submit}>
      <TextField label="A folder that holds your checkouts, or the address of your organisation on your code host" value={place} onChange={(e) => setPlace(e.target.value)} placeholder="https://github.com/acme" kind="code" autoComplete="off" disabled={phase === "adding"} />
      {news.filter((n) => n.new_rows.length > 0).map((n) => (
        <Note key={n.place} tone="ok" icon="plus">{n.new_rows.length === 1 ? "1 new repository" : `${n.new_rows.length} new repositories`} at {n.place}. <Button small disabled={busy} onClick={() => { setPlace(n.place); void list(n.place, []); }}>Add them</Button></Note>
      ))}
      {phase === "listing" ? <Loading what="Listing what is there" rows={2} /> : null}
      {error ? <Note tone="bad">{error}{rec && phase !== "listing" ? " Press the button to try again." : ""}</Note> : null}
      {rec && phase !== "listing" ? (
        <div className="lk-sect">
          <p className="lk-say" role="status">{headline(rec, phase === "adding" || phase === "done")}</p>
          {rec.rows.length === 0 ? <p className="lk-f2 lk-sm">Nothing was listed there. Check the address, and that the sign-in this machine holds may read it.</p> : <Table rec={rec} busy={busy} onAnyway={(name) => void list(rec.place, [...new Set([...anyway, name])])} />}
          {disk && phase !== "done" ? <Note tone={tight ? "warn" : "ok"}>{disk}</Note> : null}
          <p className="lk-f2 lk-sm">{rec.said ? rec.said : "Listed: what this sign-in may read."}</p>
          {phase === "stopped" ? <Note tone="warn" icon="alert">The add stopped before it finished. Press Continue to go on from the same list; nothing is added twice.</Note> : null}
          {phase === "done" && todo && todo.failed + todo.waiting === 0 ? <Note tone="ok" icon="check">Loki reads them now. Start a change in every repository it applies to from Work.</Note> : null}
          {phase === "done" && todo && todo.failed + todo.waiting > 0 ? <Note tone="warn" icon="alert">{todo.failed + todo.waiting} did not go in. Sign in again or free some space if a row says so, then press List them again; what is added stays.</Note> : null}
        </div>
      ) : null}
      {phase === "idle" && !rec && !error ? <p className="lk-f2 lk-sm">Loki lists what is there first and adds nothing until you press Add. Repositories added by address are copied onto this machine and kept up to date.</p> : null}
      <div className="lk-acts"><Button kind="main" type="submit" disabled={busy || where === ""}>{primary}</Button></div>
    </form>
  );
}
