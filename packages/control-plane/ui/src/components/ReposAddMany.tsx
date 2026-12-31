// Add many (Repositories page): list what a folder of checkouts or an owner's address holds, see one table, press one button. New file: Repos.tsx lists and adds
// one repository; the list and the add of many have their own states (listing, listed, adding, stopped, done, failed). The words are in lib/connect_many.ts.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { authToken, base, HttpError, type WorkCaps } from "../api";
import { addMany, diskText, DOES, getMany, getManyOpen, headline, importChannelName, listMany, orderRows, countsOf, type ManyNew, type ManyOpen, type ManyRecord, type ManyView } from "../lib/connect_many";
import { pulse } from "../lib/pulse";
import { useLive } from "../lib/touch";
import { href } from "../lib/router";
import { Button, TextField } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { Loading, Note } from "./Status";
import { DataTable, type Column } from "./Table";

type Phase = "idle" | "listing" | "listed" | "starting" | "adding" | "reconciling" | "unread" | "stopped" | "done";
const SHOWN = 50;
const WEIGHT: Partial<Record<ManyRecord["rows"][number]["state"], Weight>> = { failed: "look", waiting: "look", skipped: "quiet" };
const POLL_MS = 1500;
const importUnavailable = (e: unknown): boolean => e instanceof HttpError && [401, 403, 404].includes(e.status);
const IMPORT_ID = /^km-[a-f0-9]{12}$/;
const selectionLifetime = 30 * 60_000;

/** Every "Add anyway" choice to send with a new listing: what was pressed here, and what the shown list already holds from before (a reopened list). A row already connected is left out, so a later disconnect holds. */
function chosenAnyway(rec: ManyRecord, pressed: readonly string[], name?: string): string[] {
  const kept = rec.rows.filter((r) => (r.state === "to_add" || r.state === "waiting" || r.state === "failed") &&
    (r.archived || r.fork || r.empty || (r as { again?: boolean }).again) && !r.why?.startsWith("connected, but not read")).map((r) => r.name);
  return [...new Set([...pressed, ...kept, ...(name ? [name] : [])])];
}

function Table({ rec, busy, done, onAnyway }: { rec: ManyRecord; busy: boolean; done: boolean; onAnyway: (name: string) => void }) {
  const [all, setAll] = useState(false);
  const rows = orderRows(rec.rows), shown = all ? rows : rows.slice(0, SHOWN);
  const action = (r: ManyRecord["rows"][number]) => {
    if (r.state === "skipped") return <Button small disabled={busy} onClick={() => onAnyway(r.name)} aria-label={`Add ${r.name} anyway`}>Add anyway</Button>;
    if (done && (r.state === "added" || r.state === "already")) return <Button small href={href.repo(r.name)} aria-label={`Open ${r.name}`}>Open repository</Button>;
    return null;
  };
  const columns: Column<ManyRecord["rows"][number]>[] = [
    { key: "repo", label: "Repository", cell: (r) => <>{r.name}{r.address ? <div className="lk-f3 lk-sm lk-long">{r.address}</div> : null}</> },
    { key: "does", label: "What Loki will do", w: 200, cell: (r) => <StateWord word={DOES[r.state]} weight={WEIGHT[r.state]} /> },
    { key: "why", label: "Why", cell: (r) => <>{r.why ? r.why.charAt(0).toUpperCase() + r.why.slice(1) : ""} {action(r)}</> },
  ];
  return (
    <div className="lk-sect">
      <div className="lk-scroll" tabIndex={0} role="region" aria-label="The repositories listed, and what Loki will do with each">
        <DataTable<ManyRecord["rows"][number]> label="The repositories listed, and what Loki will do with each" columns={columns} rows={shown} rowId={(r) => r.name} wrap
          summary={(r) => ({ title: r.name, facts: [DOES[r.state], r.why, r.address].filter(Boolean).join(" · "), right: action(r) })} />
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
  const [pending, setPending] = useState<ManyOpen[]>([]);
  const [selected, setSelected] = useState("");
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const addingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef(false);
  const [channel, setChannel] = useState<BroadcastChannel | null>(null);
  const selectionScope = useRef<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [news, setNews] = useState<ManyNew[]>([]);
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [historyRead, setHistoryRead] = useState({ count: 0, pendingOnly: false });
  const refreshHistory = useCallback((pendingOnly = false) => setHistoryRead(r => ({ count: r.count + 1, pendingOnly })), []);
  const live = useRef(true);
  const access = useRef({ allowed: false, generation: 0 });
  if (access.current.allowed !== (caps?.act === true)) access.current = { allowed: caps?.act === true, generation: access.current.generation + 1 };
  const fence = useCallback(() => {
    const generation = access.current.generation, actor = authToken(), hub = base();
    return () => live.current && access.current.allowed && generation === access.current.generation && actor === authToken() && hub === base();
  }, []);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    selectionScope.current = null;
    setChannel(null);
    if (!caps?.act) return;
    let live = true, opened: BroadcastChannel | null = null;
    const permitted = fence();
    void importChannelName().then(name => {
      if (!live || !name || !permitted()) return;
      selectionScope.current = name;
      try {
        const saved = JSON.parse(sessionStorage.getItem(name) ?? "null") as { id: string; expires: number } | null;
        if (saved && IMPORT_ID.test(saved.id) && saved.expires > Date.now() && saved.expires <= Date.now() + selectionLifetime)
          setSelected(previous => previous || saved.id);
      } catch { /* The pending list is available without browser storage. */ }
      if (typeof BroadcastChannel === "function") { opened = new BroadcastChannel(name); setChannel(opened); }
    }).catch(() => undefined);
    return () => { live = false; opened?.close(); };
  }, [caps?.act, fence]);
  const keepSelection = (id: string): void => {
    const scope = selectionScope.current;
    if (!scope) return;
    try {
      if (!id) sessionStorage.removeItem(scope);
      else if (IMPORT_ID.test(id)) sessionStorage.setItem(scope, JSON.stringify({ id, expires: Date.now() + selectionLifetime }));
    } catch { /* The exact ID stays in this tab. */ }
  };
  const notify = useCallback(() => {
    refreshHistory(true);
    try { channel?.postMessage("refresh"); } catch { /* Other tabs can still reread on focus or their timer. */ }
  }, [channel, refreshHistory]);

  const taken = useCallback((v: ManyView, running: boolean): void => {
    setRec(v);
    setPhase(running ? "adding" : v.done_at ? "done" : countsOf(v.rows).added + countsOf(v.rows).failed + countsOf(v.rows).waiting > 0 ? "stopped" : "listed");
  }, []);

  // a list left half done (the Hub restarted, or the page was closed) and the repositories that appeared at a place since it was added
  useEffect(() => {
    if (!caps?.act) {
      setRec(null); setPending([]); setNews([]); setSelected(""); setPlace(""); setPhase("idle");
      return;
    }
    let current = true;
    const permitted = fence();
    void getManyOpen(historyRead.pendingOnly).then((o) => {
      if (!current || !permitted()) return;
      if (!historyRead.pendingOnly) setNews(o.new);
      setPending(o.open);
      setRestoreError(null);
    }).catch((e: unknown) => {
      if (current && permitted()) {
        setPending([]);
        if (importUnavailable(e)) {
          access.current.generation++;
          setNews([]); setRec(null); setPhase("idle"); setPlace(""); setSelected("");
          setRestoring(false);
        }
        setRestoreError((e as Error).message);
      }
    }).finally(() => { if (current && permitted()) setRestoring(false); });
    return () => { current = false; };
  }, [caps?.act, historyRead, fence]);

  const openImport = async (id: string): Promise<void> => {
    if (!IMPORT_ID.test(id) || selected !== id || openingRef.current || addingRef.current || refreshRef.current) return;
    const permitted = fence();
    openingRef.current = true;
    setOpening(true); setOpenError(null); setRec(null); setError(null); setPhase("idle");
    try {
      const v = await getMany(id);
      if (!permitted()) return;
      if (v.id !== id) throw new Error("The Hub returned a different import. Refresh the pending list.");
      keepSelection(id);
      setPlace(v.place); setAnyway([]); taken(v, v.running === true); setError(v.error ?? null);
      if (v.done_at) { setPending((items) => items.filter((item) => item.id !== id)); onAdded(); }
    } catch (e) {
      if (permitted()) setOpenError((e as Error).message);
    } finally {
      openingRef.current = false;
      if (live.current) setOpening(false);
    }
  };

  const reread = useRef<() => void>(() => {});
  // Another tab may have completed a persisted import. These events only read;
  // they cannot start an import or switch its selected ID.
  useEffect(() => {
    if (!caps?.act || opening || phase === "listing" || phase === "starting" || phase === "adding" || phase === "reconciling") return;
    let current = true;
    const refresh = (): void => {
      if (document.visibilityState !== "visible" || refreshRef.current || openingRef.current || addingRef.current) return;
      refreshHistory(true);
      if (!rec || phase === "done") return;
      const id = rec.id;
      const permitted = fence();
      refreshRef.current = true;
      setRefreshing(true);
      void getMany(id).then(v => {
        if (!current || !permitted()) return;
        if (v.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
        taken(v, v.running === true);
        setError(v.error ?? null);
        if (v.done_at) {
          setPending(items => items.filter(item => item.id !== id));
          onAdded();
        }
      }).catch((e: unknown) => {
        if (!current || !permitted()) return;
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); }
        else setPhase("unread");
        setError(e instanceof Error ? e.message : "Could not refresh this import.");
      }).finally(() => {
        refreshRef.current = false;
        if (live.current) setRefreshing(false);
      });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const changed = (event: MessageEvent): void => { if (event.data === "refresh") refresh(); };
    channel?.addEventListener("message", changed);
    reread.current = refresh;
    return () => {
      current = false;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      channel?.removeEventListener("message", changed);
      reread.current = () => {};
    };
  }, [caps?.act, rec, phase, opening, taken, onAdded, channel, refreshHistory, fence]);
  useLive(() => reread.current(), 20_000, !!caps?.act && !opening && !["listing", "starting", "adding", "reconciling"].includes(phase), rec?.id);

  // while the Hub adds, read the list again until it ends
  useEffect(() => {
    if ((phase !== "adding" && phase !== "reconciling") || !rec) return;
    const id = rec.id;
    let current = true;
    const permitted = fence();
    const t = setTimeout(() => {
      getMany(id).then((v) => {
        if (!current || !permitted()) return;
        if (v.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
        taken(v, v.running === true);
        if (!v.running) {
          if (!v.done_at && phase === "reconciling") {
            setError(v.error ?? "The import is waiting. Review the recorded rows before continuing.");
          }
          else if (!v.done_at) { setPhase("stopped"); setError(v.error ?? null); }
          else {
            setPending((items) => items.filter((item) => item.id !== id));
            setError(v.error ?? null);
            notify();
          }
          onAdded();
          pulse();
        }
      }).catch((e: Error) => {
        if (!current || !permitted()) return;
        setError(`Loki could not check the add progress: ${e.message}`);
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); }
        else setPhase("unread");
      });
    }, POLL_MS);
    return () => { current = false; clearTimeout(t); };
  }, [phase, rec, taken, onAdded, notify, fence]);

  const list = async (where: string, also: string[]): Promise<void> => {
    const permitted = fence();
    if (!permitted()) return;
    setSelected("");
    keepSelection("");
    setError(null);
    setPhase("listing");
    try {
      const r = await listMany(where, also);
      if (!permitted()) return;
      setPlace((current) => current.trim() === where ? r.place : current);
      setAnyway(also);
      taken(r, false);
      notify();
    } catch (e) {
      if (!permitted()) return;
      setRec(null);
      setAnyway([]);
      setPhase("idle");
      setError((e as Error).message);
    }
  };
  const go = async (): Promise<void> => {
    if (!rec?.review_token || addingRef.current || refreshRef.current || openingRef.current) return;
    const permitted = fence();
    if (!permitted()) return;
    addingRef.current = true;
    const id = rec.id;
    keepSelection(id);
    setSelected(id);
    setError(null);
    setPhase("starting");
    let submitted = false;
    try {
      const current = await getMany(id);
      if (!permitted()) return;
      if (current.id !== id) throw new Error("The Hub returned a different import. Open the selected import again.");
      if (current.done_at || current.running) {
        taken(current, current.running === true);
        if (current.done_at) {
          setPending(items => items.filter(item => item.id !== id));
          onAdded();
        }
        return;
      }
      if (current.place !== rec.place || current.org !== rec.org ||
          current.review_token !== rec.review_token || JSON.stringify(current.rows) !== JSON.stringify(rec.rows) ||
          current.need_kb !== rec.need_kb || current.free_kb < rec.free_kb) {
        taken(current, false);
        setError("This import changed since review. Check the updated list before continuing.");
        return;
      }
      submitted = true;
      const ack = await addMany(id, rec.review_token);
      if (ack.id !== id || (ack.state !== "running" && ack.state !== "done")) throw new Error("The Hub has not confirmed this import.");
      if (permitted()) { setPhase("adding"); notify(); }
    } catch (e) {
      if (permitted()) {
        if (importUnavailable(e)) { setRec(null); setPhase("idle"); setError((e as Error).message); }
        else if (submitted) {
          setError("The add response was not confirmed. Reading this exact import before offering another action.");
          setPhase("reconciling");
          notify();
        } else {
          setPhase("unread");
          setError((e as Error).message);
        }
      }
    } finally {
      addingRef.current = false;
    }
  };

  if (!caps?.act) return <Note tone="warn" icon="lock">To add many repositories at once, open this Hub on the machine that runs it, or run <span className="lk-code">loki knowledge add</span> with a folder that holds your checkouts there.</Note>;
  if (restoring) return <Loading what="Looking for an existing import" rows={2} />;
  const where = place.trim();
  const fresh = rec !== null && where === rec.place && phase !== "idle" && phase !== "listing";
  const todo = rec ? countsOf(rec.rows) : null;
  const left = todo ? todo.to_add + todo.waiting + todo.failed : 0;
  const busy = opening || refreshing || phase === "listing" || phase === "starting" || phase === "adding" || phase === "reconciling";
  const unread = phase === "unread";
  const needsReview = fresh && phase !== "done" && left > 0 && !rec?.review_token;
  const selectionUnopened = selected !== "" && selected !== rec?.id;
  const disk = rec ? diskText(rec) : null;
  const tight = rec !== null && rec.need_kb !== null && rec.need_kb > rec.free_kb;
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (busy || refreshRef.current || addingRef.current ||
        (!unread && (openError || restoreError || selectionUnopened || needsReview || where === ""))) return;
    if (unread) {
      setError(null);
      setPhase("reconciling");
    } else if (fresh && phase !== "done" && left > 0) void go();
    else void list(where, fresh ? chosenAnyway(rec, anyway) : []);
  };
  const primary = unread || phase === "reconciling" ? "Check add progress" : phase === "listing" ? "Listing" : phase === "starting" ? "Requesting add" : phase === "adding" ? "Adding" : fresh && phase !== "done" && left > 0 ? (phase === "stopped" ? `Continue adding ${left}` : tight ? `Go on and add ${left}` : `Add ${left}`) : "Review repositories";
  return (
    <form className="lk-sect" onSubmit={submit}>
      {restoreError ? <Note tone="warn">Import history could not be read. {restoreError} <Button small onClick={() => refreshHistory()}>Check import history again</Button></Note> : null}
      {pending.length || selected || openError ? <fieldset className="lk-sect" disabled={busy || unread}>
        <legend>Pending imports</legend>
        {pending.length || selected ? <>
          <label htmlFor="pending-repository-import">Select an import to review</label>
          <select id="pending-repository-import" value={selected} onChange={(e) => {
            const id = e.target.value;
            setSelected(id);
            keepSelection(id);
            setOpenError(null);
            if (id !== rec?.id && (id || selected)) { setRec(null); setPlace(""); setError(null); setPhase("idle"); }
          }}>
            <option value="">Choose an import</option>
            {selected && !pending.some(item => item.id === selected) ? <option value={selected}>Previously selected import ({selected})</option> : null}
            {pending.map((item) => <option key={item.id} value={item.id}>{item.place} ({item.listed} listed, {item.running ? "adding" : "waiting"}, {item.id})</option>)}
          </select>
          <Button small type="button" busy={opening} disabled={!selected} onClick={() => void openImport(selected)}>{openError ? "Retry opening import" : "Open selected import"}</Button>
        </> : null}
        <Button small type="button" onClick={() => { setOpenError(null); refreshHistory(true); }}>Refresh pending imports</Button>
        {openError ? <Note tone="bad">{openError}</Note> : null}
      </fieldset> : null}

      <TextField label="Checkout folder or organisation address" help="Use a folder on the Hub computer or an organisation address on your code host." value={place} onChange={(e) => setPlace(e.target.value)} placeholder="https://github.com/acme" kind="code" autoComplete="off" disabled={busy || unread} />
      {news.filter((n) => n.new_rows.length > 0).map((n) => (
        <Note key={n.place} tone="ok" icon="plus">{n.new_rows.length === 1 ? "1 new repository" : `${n.new_rows.length} new repositories`} at {n.place}. <Button small disabled={busy || unread} onClick={() => { setPlace(n.place); void list(n.place, []); }}>Review new repositories</Button></Note>
      ))}
      {phase === "listing" ? <Loading what="Listing what is there" rows={2} /> : null}
      {error ? <Note tone={phase === "reconciling" || unread ? "warn" : "bad"}>{error}</Note> : null}
      {needsReview ? <Note tone="warn">This Hub has not confirmed a review token for these rows. Read the import again before adding.</Note> : null}
      {rec && phase !== "listing" ? (
        <div className="lk-sect">
          <p className="lk-say" role="status">{headline(rec, phase === "adding" || unread || phase === "done")}</p>
          {rec.rows.length === 0 ? <p className="lk-f2 lk-sm">Nothing was listed there. Check the address, and that the sign-in this machine holds may read it.</p> : <Table rec={rec} busy={busy || unread || !fresh} done={phase === "done"} onAnyway={(name) => void list(rec.place, chosenAnyway(rec, anyway, name))} />}
          {!fresh ? <p className="lk-f2 lk-sm">These results are for {rec.place}. List the new location before adding repositories.</p> : null}
          {disk && phase !== "done" ? <Note tone={tight ? "warn" : "ok"}>{disk}</Note> : null}
          <p className="lk-f2 lk-sm">{rec.said ? rec.said : "Listed: what this sign-in may read."}</p>
          {phase === "stopped" ? <Note tone="warn" icon="alert">The add stopped before it finished. {fresh && left > 0 ? "Choose Continue adding to resume from this list." : "List the repositories again to see what still needs to be added."}</Note> : null}
          {phase === "done" && todo && todo.added + todo.already > 0 && caps.start !== false ? <Note tone="ok" icon="check">Open an added or already connected repository, then choose New work.</Note> : null}
          {phase === "done" && todo && todo.failed + todo.waiting > 0 ? <Note tone="warn" icon="alert">{todo.failed + todo.waiting} did not go in. Sign in again or free some space if a row says so, then review repositories again; what is added stays.</Note> : null}
        </div>
      ) : null}
      {phase === "idle" && !rec && !error ? <p className="lk-f2 lk-sm">Loki lists what is there first and adds nothing until you press Add. Repositories added by address are copied onto this machine and kept up to date.</p> : null}
      <div className="lk-acts"><Button kind="main" type="submit" disabled={busy || (!unread && (!!openError || !!restoreError || selectionUnopened || needsReview || where === ""))}>{primary}</Button></div>
    </form>
  );
}
