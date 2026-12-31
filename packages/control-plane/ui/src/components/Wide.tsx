// The page of a wide change: what it applies to, the plan, the way, the board by wave and the decisions. New file: Goals.tsx draws one goal in one repository.
// Plain first: one sentence and one progress line, then a table of repositories, each opening to its evidence. One main button per state, and it is drawn only when the
// server said this viewer may press it (WideView.can). Every number comes from the server's counts (lib/wide.ts prints them); the page counts nothing itself.
// Built from the shared parts only (Status, Table, Controls, Chart); no style of its own.
import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { HttpError } from "../api";
import { useAct, type Said as SaidOf } from "../lib/data";
import { ago } from "../lib/model";
import { labelText, usd } from "../lib/pages";
import { href, withQuery } from "../lib/router";
import { useLive } from "../lib/touch";
import {
  beforeGo, boardSentence, changeScope, changeWay, daysOpen, eventSentence, getWide, getWideDiff, getWideEvents, getWideItems, isOver, lastTry, leftSentence, LEFT_WORD, letGo, listWide, lookAgain, markReady, PLACE_ORDER, PLACE_WORD, prOf, progressParts, scopeSentence,
  stageSentence, whyGroups, STAGE_WORD, stateWord, stopWide, undoWide, whoName, type AfterEnd, type ItemQuery, type UndoLine, type WideEvent, type WideItem, type WideView, type OwnerRow, plural } from "../lib/wide";
import { Button, Checkbox, Fold, PageHead, Select, SidePanel, TextArea, TextField, Tip, vars } from "./Controls";
import { Empty, ErrorNote, FactList, Loading, Note, Time, proofWord } from "./Status";
import { DataTable, FilterBar, usePhone, type Column } from "./Table";
import { Estate } from "./Estate";
import { LabelWord, StateWord } from "./LabelWord";

// ---- reading: one read that keeps its last answer while a newer one runs or fails, so nothing vanishes under the reader ----
interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number; reload: () => void }
function useRead<T>(load: () => Promise<T>, key: string, every: number | null): Read<T> {
  const [s, set] = useState<{ key: string; data: T | null; error: string | null; status: number; at: number }>({ key, data: null, error: null, status: 0, at: 0 });
  const [n, setN] = useState(0);
  const ref = useRef(load);
  ref.current = load;
  const keyRef = useRef(key);
  keyRef.current = key;
  // an answer for an address that was left is dropped; a failed read rejects, so useLive does not count it
  const go = useCallback((): Promise<void> => {
    const k = keyRef.current;
    return ref.current().then(
      (d) => { if (keyRef.current === k) set((o) => ({ key: k, data: d, error: null, status: 200, at: o.at + 1 })); },
      (e: unknown) => { if (keyRef.current === k) set((o) => ({ key: k, data: o.key === k ? o.data : null, error: (e as Error).message, status: (e as HttpError).status ?? 0, at: o.at })); throw e; },
    );
  }, []);
  useEffect(() => { go().catch(() => undefined); }, [go, key, n]);
  useLive(go, every ?? 0, every !== null);
  const mine = s.key === key;
  return { data: mine ? s.data : null, error: mine ? s.error : null, status: mine ? s.status : 0, loading: !mine || (s.data === null && s.error === null), at: s.at, reload: () => setN((x) => x + 1) };
}

const PAGE = 100;

/** The items under one filter, a page at a time. A newer read of the same filter keeps as many pages as the person has opened. */
function useItems(id: string, q: ItemQuery, tick: number, want = 1): { items: WideItem[]; next: string | null; loading: boolean; error: string | null; more: () => void; busy: boolean } {
  const key = `${id} ${JSON.stringify(q)}`;
  const [s, set] = useState<{ key: string; items: WideItem[]; next: string | null; error: string | null; done: boolean }>({ key, items: [], next: null, error: null, done: false });
  const pages = useRef({ key, n: want });
  const [busy, setBusy] = useState(false);
  if (pages.current.key !== key) pages.current = { key, n: want };
  const read = async (want: number): Promise<{ items: WideItem[]; next: string | null }> => {
    const all: WideItem[] = [];
    let cursor: string | undefined, next: string | null = null;
    for (let i = 0; i < want; i++) {
      const r = await getWideItems(id, { ...q, limit: PAGE, ...(cursor ? { cursor } : {}) });
      all.push(...r.items); next = r.next; cursor = r.next ?? undefined;
      if (!next) break;
    }
    return { items: all, next };
  };
  useEffect(() => {
    let live = true;
    read(pages.current.n).then(
      (r) => { if (live) set({ key, items: r.items, next: r.next, error: null, done: true }); },
      (e: unknown) => { if (live) set((o) => ({ key, items: o.key === key ? o.items : [], next: o.key === key ? o.next : null, error: (e as Error).message, done: true })); },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  const mine = s.key === key;
  const more = (): void => {
    pages.current.n += 1;
    setBusy(true);
    read(pages.current.n).then((r) => set({ key, items: r.items, next: r.next, error: null, done: true }), (e: unknown) => set((o) => ({ ...o, error: (e as Error).message }))).finally(() => setBusy(false));
  };
  return { items: mine ? s.items : [], next: mine ? s.next : null, loading: !mine || !s.done, error: mine ? s.error : null, more, busy };
}


// ---- small parts ----
const Said = ({ said }: { said: SaidOf }): ReactElement | null => (said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null);
const Hint = ({ children }: { children: ReactNode }): ReactElement => <span className="lk-f3">{children}</span>;
const None = ({ text = "-" }: { text?: string }): ReactElement => <span className="lk-f3">{text}</span>;
const owned = (o: readonly string[]): ReactNode => (o.length ? o.join(", ") : <None text="none named" />);
const sentence = (t: string): string => (t ? t.charAt(0).toUpperCase() + t.slice(1) : t);

/** A titled part of the page. */
function Sect({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return <section className="lk-sect"><h2>{title}</h2>{children}</section>;
}
/** A part that opens and shuts; onToggle hears the new state. */
function Disc({ label, open: first = false, onToggle, children }: { label: string; open?: boolean; onToggle?: (open: boolean) => void; children: ReactNode }): ReactElement {
  const [open, setOpen] = useState(first);
  return <div className="lk-sect"><Fold label={label} open={open} onToggle={() => { setOpen(!open); onToggle?.(!open); }} />{open ? children : null}</div>;
}
/** One table of the page, read-only. */
function Grid<R>({ label, columns, rows, rowId }: { label: string; columns: Column<R>[]; rows: R[]; rowId: (r: R) => string }): ReactElement {
  const phone = usePhone(); // on a phone a table of figures keeps its columns and scrolls in its own box
  return <div className="lk-scroll" tabIndex={0} aria-label={label}><DataTable<R> label={label} columns={columns} rows={rows} rowId={rowId} wrap figures={phone} /></div>;
}
/** ownerNo: the hold after an owner said no. Nothing has run in those, so nothing can stand. */
const ChoiceOptions = (first: string, ownerNo = false): { value: string; label: string }[] => [{ value: "", label: first }, { value: "again", label: ownerNo ? "Send it anyway" : "Try again" }, { value: "leave_out", label: "Leave it out" }, ...(ownerNo ? [] : [{ value: "stand", label: "Let it stand" }])];

function Progress({ v }: { v: WideView }): ReactElement {
  const p = progressParts(v.counts);
  return (
    <div className="lk-sect">
      <span className="lk-track" role="img" aria-label={boardSentence(v.counts, isOver(v.stage))}><span className="lk-fill" style={vars({ "--w": p.done })} /></span>
      {early(v) ? null : <p className="lk-f2 lk-sm">{v.headline || boardSentence(v.counts, isOver(v.stage))}</p>}
    </div>
  );
}

function Pr({ t }: { t: ReturnType<typeof lastTry> }): ReactElement {
  const p = prOf(t);
  if (!p) return <None />;
  return <>{p.url ? <a href={p.url} target="_blank" rel="noreferrer noopener">{p.text}<span className="lk-sr"> (opens in a new tab)</span></a> : p.text}{p.state ? <Hint> {p.state}</Hint> : null}</>;
}

/** The page of a try's own run: its proof, what went wrong and its diff. */
function RunLink({ t }: { t: ReturnType<typeof lastTry> }): ReactElement | null {
  return t?.source_id && t.run_id ? <a href={href.run(t.source_id, t.run_id)}>See the run</a> : null;
}

function LabelMark({ label }: { label: string }): ReactElement {
  const w = labelText(label), p = proofWord(w);
  return p ? <LabelWord label={p} /> : <StateWord word={sentence(w.toLowerCase())} weight="quiet" />;
}
function Label({ i }: { i: WideItem }): ReactElement {
  const t = lastTry(i);
  if (!t) return <None />;
  if (t.label) return <LabelMark label={t.label} />;
  return i.state === "running" || !t.ended_at ? <StateWord word="Running" weight="quiet" /> : <Hint>no label</Hint>;
}

// ---- one repository: a row, and beside it the evidence ----
/** A repository can be placed while the scope waits, and, when it was not in the pilot, while the way waits: the pilot may have shown one that was left out. */
const mayPlace = (v: WideView, i: WideItem): boolean => v.can.act && (v.stage === "scope_waiting" || (v.stage === "way_waiting" && i.wave !== 0));

function ScopeEdit({ id, v, item, done }: { id: string; v: WideView; item: WideItem; done: () => void }): ReactElement | null {
  const [why, setWhy] = useState("");
  const { busy, said, act } = useAct(done);
  if (!mayPlace(v, item) || item.place === "unread") return null;
  const send = (to: "in" | "out", ok: string): void => { void act(async () => { await changeScope(id, { set: [{ repo: item.repo, to, reason: why.trim() }] }); setWhy(""); return ok; }); };
  const pilot = v.waves[0]?.repos ?? [], inPilot = pilot.includes(item.repo);
  return (
    <div className="lk-sect">
      <TextField kind="text" label="Your reason, kept with the decision" value={why} onChange={(e) => setWhy(e.target.value)} placeholder="One line" autoComplete="off" />
      <div className="lk-acts">
        {item.place !== "in" ? <Button disabled={busy || !why.trim()} onClick={() => send("in", `${item.repo} needs the change.`)}>It needs the change</Button> : null}
        {item.place !== "out" ? <Button disabled={busy || !why.trim()} onClick={() => send("out", `${item.repo} is left out.`)}>Leave it out</Button> : null}
        {item.place === "in" && v.can.whole && v.stage === "scope_waiting" ? (
          <Button kind="plain" disabled={busy} onClick={() => void act(async () => { await changeScope(id, { pilot: inPilot ? pilot.filter((r) => r !== item.repo) : [...pilot, item.repo] }); return inPilot ? "Taken out of the pilot." : "Added to the pilot."; })}>
            {inPilot ? "Take out of the pilot" : "Add to the pilot"}
          </Button>
        ) : null}
      </div>
      <Said said={said} />
    </div>
  );
}

function Evidence({ id, v, item, done }: { id: string; v: WideView; item: WideItem; done: () => void }): ReactElement {
  return (
    <div className="lk-sect">
      <p>{item.reason || "No reason was written."}{item.placed_by.kind === "person" ? ` (${whoName(item.placed_by)})` : ""}</p>
      {item.hits.length ? (
        <>
          <p className="lk-f2 lk-sm">{item.hits_total > item.hits.length || item.hits_more ? `Showing ${item.hits.length} of ${item.hits_more ? "at least " : ""}${item.hits_total} places found.` : `${plural(item.hits.length, "place", "places")} found.`}</p>
          <ul>{item.hits.map((h, k) => <li key={k} className="lk-mono lk-sm"><b>{h.path}:{h.line}</b> {h.text}</li>)}</ul>
        </>
      ) : <p className="lk-f2 lk-sm">{item.place === "unread" ? "Nothing was read from this repository." : "No place in this repository was found."}</p>}
      {item.needs.length ? <p className="lk-f2 lk-sm">Depends on {item.needs.join(", ")}.{item.place === "in" ? " It waits for those that need the change too." : ""}</p> : null}
      {item.pilot_why ? <p className="lk-f2 lk-sm">In the pilot because: {item.pilot_why}</p> : null}
      {item.tries.length ? (
        <ul>
          {item.tries.map((t) => (
            <li key={t.n}>
              Try {t.n}: {t.label ? <LabelMark label={t.label} /> : t.ended_at ? "ended with no label" : "running"}{t.started_at ? `, started ${ago(t.started_at)}` : ""}
              {typeof t.cost_usd === "number" ? `, ${usd(t.cost_usd)}` : ""}
              {t.note ? `, with the note: ${t.note}` : ""}{t.said ? `. ${t.said}` : ""}{t.stood ? ` ${whoName(t.stood)} let it stand.` : ""} <RunLink t={t} />
            </li>
          ))}
        </ul>
      ) : null}
      <ScopeEdit id={id} v={v} item={item} done={done} />
    </div>
  );
}

/** Before the first run there is no state, label or pull request to show, so the row shows the first line found instead. */
const early = (v: WideView): boolean => v.stage === "scoping" || v.stage === "scope_waiting";

/** One word for all the unsure repositories in the list below, with one reason; each can still be opened and decided by itself. */
function UnsureBar({ id, v, repos, done }: { id: string; v: WideView; repos: string[]; done: () => void }): ReactElement | null {
  const [why, setWhy] = useState("");
  const { busy, said, act } = useAct(done);
  if ((v.stage !== "scope_waiting" && v.stage !== "way_waiting") || !v.can.act || (repos.length < 2 && !said)) return null;
  const send = (to: "in" | "out"): void => { void act(async () => { await changeScope(id, { set: repos.map((repo) => ({ repo, to, reason: why.trim() })) }); setWhy(""); return `${plural(repos.length, "repository", "repositories")} ${to === "in" ? "put in" : "left out"}.`; }); };
  return (
    <div className="lk-sect">
      {repos.length > 1 ? <>
        <Note tone="warn" icon="alert">{repos.length} in this list are not sure. Open one to see its lines, or decide for all {repos.length}.</Note>
        <TextField kind="text" label="Your reason, kept with the decision" placeholder="Your reason, one line" value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" />
        <div className="lk-acts">
          <Button disabled={busy || !why.trim()} onClick={() => send("in")}>All need the change</Button>
          <Button disabled={busy || !why.trim()} onClick={() => send("out")}>Leave all out</Button>
        </div>
      </> : null}
      <Said said={said} />
    </div>
  );
}

const STATE_OPTIONS = [{ value: "", label: "Any state" }, { value: "none", label: "Not started" }, { value: "waiting", label: "Waiting" }, { value: "running", label: "Running" }, { value: "ended", label: "Ended" }, { value: "left_out", label: "Left out" }];

function Repositories({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement {
  const [place, setPlace] = useState(""), [state, setState] = useState(""), [owner, setOwner] = useState(""), [name, setName] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const owners = useRef(new Set<string>());
  const q: ItemQuery = { ...(place ? { place } : {}), ...(state ? { state } : {}), ...(owner ? { owner } : {}) };
  const r = useItems(id, q, tick);
  for (const i of r.items) for (const o of i.owners) owners.current.add(o);
  const shown = name.trim() ? r.items.filter((i) => i.repo.toLowerCase().includes(name.trim().toLowerCase())) : r.items;
  const filtered = !!(place || state || owner || name.trim());
  const openItem = open ? r.items.find((i) => i.repo === open) ?? null : null;
  const columns: Column<WideItem>[] = [
    { key: "repo", label: "Repository", cell: (i) => <Button kind="plain" small className="lk-tap lk-long" aria-expanded={open === i.repo} onClick={() => setOpen(open === i.repo ? null : i.repo)}>{i.repo}</Button> },
    { key: "place", label: "Place", w: 190, cell: (i) => <>{PLACE_WORD[i.place]}{i.place === "in" && i.hits_total ? <Hint> ({i.hits_total}{i.hits_more ? "+" : ""})</Hint> : null}</> },
    { key: "owner", label: "Owner", w: 160, cell: (i) => owned(i.owners) },
    ...(early(v)
      ? [{ key: "found", label: "What was found", cell: (i: WideItem) => <>{i.hits[0] ? <span className="lk-mono lk-sm">{i.hits[0].path}:{i.hits[0].line} {i.hits[0].text}</span> : <Hint>{i.reason || "Nothing."}</Hint>}{i.hits_total > 1 ? <Hint> and {i.hits_more ? "at least " : ""}{i.hits_total - 1} more</Hint> : null}</> }]
      : [
        { key: "state", label: "State", w: 150, cell: (i: WideItem) => { const t = lastTry(i); return <>{stateWord(i) || <None />}{t?.said && (i.state !== "ended" || !t.label) ? <Hint> {t.said}</Hint> : null}{i.state === "waiting" && i.blocked ? <Hint> {i.blocked}</Hint> : null}</>; } },
        { key: "label", label: "Label", w: 150, cell: (i: WideItem) => <Label i={i} /> },
        { key: "pr", label: "Pull request", w: 170, cell: (i: WideItem) => <Pr t={lastTry(i)} /> },
      ]),
  ];
  const filters = [
    { key: "place", label: "Place", options: [{ value: "", label: "Any place" }, ...PLACE_ORDER.map((p) => ({ value: p, label: PLACE_WORD[p] }))].filter((o) => o.value), value: place ? [place] : [], onChange: (x: string[]) => setPlace(x[0] ?? "") },
    { key: "state", label: "State", options: STATE_OPTIONS.filter((o) => o.value), value: state ? [state] : [], onChange: (x: string[]) => setState(x[0] ?? "") },
    { key: "owner", label: "Owner", options: [...owners.current].sort().map((o) => ({ value: o, label: o })), value: owner ? [owner] : [], onChange: (x: string[]) => setOwner(x[0] ?? "") },
  ];
  return (
    <Sect title="Repositories">
      {v.stage === "scoping" ? null : <p className="lk-say">{scopeSentence(v.counts)}</p>}
      {v.signs.length ? <p className="lk-f2 lk-sm">Found by these words: {v.signs.map((g, k) => <span key={g.id}>{k ? ", " : ""}{g.why ? <Tip text={g.why}><span className="lk-code lk-long">{g.query}</span></Tip> : <span className="lk-code lk-long">{g.query}</span>}</span>)}. A repository that does the same thing in other words may not be here, so check the ones left out.</p> : null}
      <FilterBar filters={filters} search={{ value: name, onChange: setName, placeholder: "Find by name" }} />
      <UnsureBar key={v.stage} id={id} v={v} repos={shown.filter((i) => i.place === "unsure").map((i) => i.repo)} done={done} />
      {r.loading ? <Loading what="Reading the repositories" /> : r.error && r.items.length === 0 ? (
        <ErrorNote what={r.error} action={<Button onClick={done}>Try again</Button>} />
      ) : shown.length === 0 ? (
        <Empty icon="repo" title={filtered ? "No repository matches these filters." : v.stage === "scoping" ? "Loki is still reading." : "No repository was read."} action={filtered ? <Button onClick={() => { setPlace(""); setState(""); setOwner(""); setName(""); }}>Clear the filters</Button> : undefined}>
          {filtered ? "Try fewer filters." : v.stage === "scoping" ? "The list appears here when it has." : "Connect some, then ask again."}
        </Empty>
      ) : (
        <div className="lk-scroll" tabIndex={0} role="region" aria-label="Repositories of this change">
          <DataTable<WideItem> label="Repositories" columns={columns} rows={shown} rowId={(i) => i.repo} onPeek={(i) => setOpen(open === i.repo ? null : i.repo)} openId={open} panel={!!open}
            summary={(i) => ({ title: i.repo, facts: `${PLACE_WORD[i.place]}${i.owners.length ? ` · ${i.owners.join(", ")}` : ""}` })} />
        </div>
      )}
      {r.error && r.items.length ? <Note tone="bad">{r.error}</Note> : null}
      {r.next ? <div className="lk-acts"><Button busy={r.busy} onClick={r.more}>{r.busy ? "Reading" : "Show more repositories"}</Button></div> : null}
      {openItem ? <SidePanel title={openItem.repo} onClose={() => setOpen(null)}><Evidence key={openItem.repo} id={id} v={v} item={openItem} done={done} /></SidePanel> : null}
    </Sect>
  );
}

// ---- the plan: the pilot and the waves, and the settings before anyone presses Go ----
/** Every setting while the scope waits; after the start only the two limits, which take effect at once. */
function PlanSettings({ id, v, done, open }: { id: string; v: WideView; done: () => void; open?: boolean }): ReactElement | null {
  const p = v.plan;
  // only what this person changed is sent: a box they left alone shows the record as it is now and writes nothing over it
  const [typed, setTyped] = useState<{ pilot?: string; size?: string; at?: string; stop?: string; perOwner?: string; ask?: boolean; draft?: boolean }>({});
  const type = (o: typeof typed): void => setTyped((t) => ({ ...t, ...o }));
  const pilot = typed.pilot ?? String(p.pilot), size = typed.size ?? (p.wave_size === null ? "" : String(p.wave_size)), at = typed.at ?? String(p.at_once);
  const ask = typed.ask ?? p.ask_each_wave, draft = typed.draft ?? p.draft_pr;
  const stop = typed.stop ?? (p.stop_at_usd ? String(p.stop_at_usd) : ""), perOwner = typed.perOwner ?? (p.per_owner_open ? String(p.per_owner_open) : "");
  const { busy, said, act } = useAct(done);
  if (v.stage === "scoping" || isOver(v.stage) || !v.can.whole || !v.can.act) return null;
  const first = v.stage === "scope_waiting";
  const num = (t: string): number | null => (/^\d+$/.test(t.trim()) ? Number(t) : null);
  const amount = (t: string): number | null => (/^\d+(\.\d{1,2})?$/.test(t.trim()) ? Number(t) : null);
  const ok = num(pilot) !== null && num(at) !== null && (size.trim() === "" || num(size) !== null) && (stop.trim() === "" || (amount(stop) ?? 0) > 0) && (perOwner.trim() === "" || (num(perOwner) ?? 0) > 0);
  const limits = { ...(typed.stop === undefined ? {} : { stop_at_usd: stop.trim() === "" ? null : amount(stop) }), ...(typed.perOwner === undefined ? {} : { per_owner_open: perOwner.trim() === "" ? null : num(perOwner) }) };
  const rest = { ...(typed.pilot === undefined ? {} : { pilot: num(pilot)! }), ...(typed.size === undefined ? {} : { wave_size: size.trim() === "" ? null : num(size) }), ...(typed.at === undefined ? {} : { at_once: num(at)! }), ...(typed.ask === undefined ? {} : { ask_each_wave: ask }), ...(typed.draft === undefined ? {} : { draft_pr: draft }) };
  return (
    <Disc label={first ? "Plan settings" : "Limits"} open={open}>
      {first ? <><TextField label="Repositories in the pilot" inputMode="numeric" value={pilot} onChange={(e) => type({ pilot: e.target.value })} />
      <TextField label="Repositories per wave" help="Empty: Loki proposes the sizes." inputMode="numeric" value={size} onChange={(e) => type({ size: e.target.value })} />
      <TextField label="Runs at once" inputMode="numeric" value={at} onChange={(e) => type({ at: e.target.value })} /></> : null}
      <TextField label="Stop starting runs at this amount in USD" help="Empty: no stop." inputMode="decimal" value={stop} onChange={(e) => type({ stop: e.target.value })} />
      <TextField label="At most this many open pull requests per owner" help="Empty: no limit." inputMode="numeric" value={perOwner} onChange={(e) => type({ perOwner: e.target.value })} />
      {first ? <><Checkbox label="Ask me before each wave" checked={ask} onChange={(on) => type({ ask: on })} />
      <Checkbox label="Open pull requests as drafts" checked={draft} onChange={(on) => type({ draft: on })} /></> : null}
      <div className="lk-acts"><Button disabled={busy || !ok || (!first && Object.keys(limits).length === 0)} onClick={() => void act(async () => { await changeScope(id, { plan: first ? { ...rest, ...limits } : limits }); setTyped({}); return first ? "The plan is changed." : "The limits are changed."; })}>{first ? "Save the plan" : "Save the limits"}</Button></div>
      <Said said={said} />
    </Disc>
  );
}

function Plan({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement {
  const p = v.plan;
  return (
    <Sect title="Plan">
      {!v.waves.some((w) => w.repos.length > 0) ? <p className="lk-say">{v.stage === "scoping" ? "The plan is made when the reading is done." : "No repository is in scope yet, so there is nothing to plan."}</p> : (
        <ul>
          {v.waves.filter((w) => w.repos.length > 0).map((w) => (
            <li key={w.n}>
              <b>{w.n === 0 ? "Pilot" : `Wave ${w.n}`}</b>, {plural(w.repos.length, "repository", "repositories")}
              {" "}<Hint>{w.ended_at ? `ended ${ago(w.ended_at)}` : w.started_at ? `started ${ago(w.started_at)}` : "not started"}{w.let_go_by ? `, let go by ${whoName(w.let_go_by)}` : ""}</Hint>
              <br /><span className="lk-f2 lk-sm">{w.repos.join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="lk-f2 lk-sm">A repository goes after the ones it depends on. {p.ask_each_wave ? "Loki asks before each wave." : "Loki goes on to the next wave when every repository in one came out good. If one does not, it waits for you."} Up to {plural(p.at_once, "run", "runs")} at once. {p.draft_pr ? "Pull requests are opened as drafts." : "Pull requests are opened ready for review."}</p>
      {v.held?.kind === "amount" ? null : <PlanSettings id={id} v={v} done={done} />}
    </Sect>
  );
}

// ---- the way: what the pilot taught, read by every later run ----
function Way({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement {
  const w = v.way;
  const [text, setText] = useState(w?.text ?? "");
  const seen = useRef(w?.sha256 ?? "");
  useEffect(() => { if ((w?.sha256 ?? "") !== seen.current) { seen.current = w?.sha256 ?? ""; setText(w?.text ?? ""); } }, [w?.sha256, w?.text]);
  const { busy, said, act } = useAct(done);
  const editable = v.stage === "way_waiting" && v.can.whole && !!w && !w.approved_at;
  const changed = !!w && text !== w.text;
  return (
    <Sect title="The way">
      {!w ? <p className="lk-say">{v.stage === "scoping" || v.stage === "scope_waiting" || v.stage === "pilot" ? "Loki writes the way when the pilot has ended: a short text from what the pilot runs did and what tripped them." : "No way was written."}</p> : (
        <>
          <p className="lk-say">Written by {whoName(w.written_by)} {ago(w.written_at)}, from {plural(w.from_runs.length, "pilot run", "pilot runs")}. {w.approved_at ? `Approved by ${whoName(w.approved_by)} ${ago(w.approved_at)}. Every later run reads this exact text.` : "Every later run reads this exact text once it is approved."}</p>
          {editable ? <TextArea kind="text" label="The way" rows={10} value={text} onChange={(e) => setText(e.target.value)} /> : <pre className="lk-code" tabIndex={0}>{w.text}</pre>}
          <h3>What the pilot did not show</h3>
          {w.not_shown.length ? <ul>{w.not_shown.map((n, k) => <li key={k}>{n}</li>)}</ul> : <p className="lk-f2 lk-sm">Loki found nothing the pilot left out of view.</p>}
          {editable ? (
            <div className="lk-acts">
              <Button disabled={busy || !changed || !text.trim()} onClick={() => void act(async () => { await changeWay(id, { text }); return "Your edit is saved."; })}>Save my edit</Button>
              {v.can.start ? <Button kind="main" disabled={busy || changed} onClick={() => void act(async () => { const seenText = { approve: true as const, sha256: w.sha256 }; await changeWay(id, seenText); return "The way is approved. The other repositories start now."; })}>Approve the way</Button> : null}
            </div>
          ) : null}
          {editable && changed ? <p className="lk-f2 lk-sm">Save your edit before you approve.</p> : null}
          {editable && !v.can.start ? <p className="lk-f2 lk-sm">{v.can.why_not ?? "Approving starts runs, and this Hub does not start runs here."}</p> : null}
          <Said said={said} />
          <Disc label="Fingerprint"><p className="lk-f2 lk-sm">The fingerprint of this text, kept with every try that was given it: <span className="lk-code">{w.sha256.slice(0, 16)}</span></p></Disc>
        </>
      )}
    </Sect>
  );
}

// ---- the actions: one main button for the state, and Stop ----
interface Pick { do: AfterEnd | ""; note: string }
function Held({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement {
  const repos = v.held?.repos ?? [];
  const [pick, setPick] = useState<Record<string, Pick>>({});
  const { busy, said, act } = useAct(done);
  const r = useItems(id, { place: "in", state: "ended" }, tick, Infinity);
  // after an owner's no, the ones to decide about have not started
  const ownerNo = v.held?.kind === "owner_no";
  const none = useItems(id, { place: "in", state: "none" }, tick, ownerNo ? Infinity : 1), waiting = useItems(id, { place: "in", state: "waiting" }, tick, ownerNo ? Infinity : 1);
  const by = new Map([...r.items, ...(ownerNo ? [...none.items, ...waiting.items] : [])].map((i) => [i.repo, i]));
  // a reader held to some repositories is not told which owner; the owners of the held ones stand in
  const theirs = new Set(v.held?.owner !== undefined ? [v.held.owner] : repos.flatMap((x) => by.get(x)?.owners ?? []));
  const closed = ownerNo ? r.items.filter((i) => lastTry(i)?.pr_state === "closed" && i.owners.some((o) => theirs.has(o))) : [];
  const set = (repo: string, o: Partial<Pick>): void => setPick((p) => ({ ...p, [repo]: { ...(p[repo] ?? { do: "", note: "" }), ...o } }));
  const all = (d: AfterEnd | ""): void => setPick(Object.fromEntries(repos.map((x) => [x, { do: d, note: pick[x]?.note ?? "" }])));
  const undecided = repos.filter((x) => !pick[x]?.do);
  const groups = ownerNo ? [] : whyGroups(repos.map((x) => by.get(x)).filter((i): i is WideItem => !!i)); // nothing ended in these
  const some = (list: string[], d: AfterEnd | ""): void => setPick((p) => ({ ...p, ...Object.fromEntries(list.map((x) => [x, { do: d, note: p[x]?.note ?? "" }])) }));
  const can = v.can.start && (v.can.whole || v.needs.length > 0); // somebody held to some repositories has a card only when the whole hold is theirs
  const cannot = v.can.start ? "Only the person who asked, or an admin, can decide this." : v.can.why_not;
  const columns: Column<string>[] = [
    { key: "repo", label: "Repository", cell: (repo) => <span className="lk-long">{repo}</span> },
    { key: "label", label: ownerNo ? "Where it is" : "How it ended", w: 260, cell: (repo) => { const i = by.get(repo), t = i ? lastTry(i) : null; return <>{!i ? <None /> : ownerNo ? stateWord(i) : <Label i={i} />} <RunLink t={t} />{t?.why || t?.said ? <Hint> {t.why || t.said}</Hint> : null}</>; } },
    { key: "do", label: "What to do", w: 190, cell: (repo) => <Select label={`What to do with ${repo}`} value={pick[repo]?.do ?? ""} disabled={!can} options={ChoiceOptions("Choose", ownerNo)} onChange={(d) => set(repo, { do: d as AfterEnd | "" })} /> },
    { key: "note", label: "Your note for the next try", w: 260, cell: (repo) => (pick[repo]?.do === "again" ? <TextField kind="text" label={`Note for ${repo}`} value={pick[repo]?.note ?? ""} onChange={(e) => set(repo, { note: e.target.value })} placeholder="Optional" autoComplete="off" /> : <None />) },
  ];
  return (
    <Sect title="Needs your decision">
      {can && groups.length ? groups.map((g) => (
        <div key={g.why} className="lk-sect">
          <Note tone="warn" icon="alert">{g.repos.length} of {repos.length} did not make it for the same reason: {g.why.length > 160 ? `${g.why.slice(0, 160)}...` : g.why}</Note>
          <Select label={`The same choice for the ${g.repos.length} that share this reason`} value="" options={ChoiceOptions(`Choose for all ${g.repos.length}`)} onChange={(d) => some(g.repos, d as AfterEnd | "")} />
        </div>
      )) : null}
      {closed.map((i) => <p key={i.repo} className="lk-f2 lk-sm">The owner of {i.repo} said: {lastTry(i)?.owner_said ? <q>{lastTry(i)!.owner_said}</q> : "no words of theirs are on record."}</p>)}
      {repos.length ? <Grid label="Repositories that need a decision" columns={columns} rows={repos} rowId={(x) => x} /> : null}
      {can ? (
        <div className="lk-acts">
          {repos.length > 1 ? <Select label="Same for all" value="" options={ChoiceOptions("Same for all", ownerNo)} onChange={(d) => all(d as AfterEnd | "")} /> : null}
          <Button kind="main" disabled={busy || undecided.length > 0} onClick={() => void act(async () => { await letGo(id, { items: repos.map((x) => ({ repo: x, do: pick[x]!.do as AfterEnd, ...(pick[x]!.do === "again" && pick[x]!.note.trim() ? { note: pick[x]!.note.trim() } : {}) })) }); setPick({}); return "Let it go on."; })}>Go on</Button>
        </div>
      ) : <p className="lk-f2 lk-sm">{cannot}</p>}
      {can && undecided.length ? <p className="lk-f2 lk-sm">Choose what to do with {plural(undecided.length, "more repository", "more repositories")}.</p> : null}
      <Said said={said} />
    </Sect>
  );
}

function Actions({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const c = v.counts;
  const goes = v.stage === "scope_waiting";
  const blocked = goes ? (c.in === 0 ? "Nothing is in scope yet. Include a repository, or ask for something this finds." : c.unsure > 0 ? `Decide ${plural(c.unsure, "repository", "repositories")} Loki is not sure about: say each needs the change, or leave it out.` : null) : null;
  if (isOver(v.stage)) return null;
  if (!v.can.act) return <Note tone="warn" icon="lock">You can read this change, but only the person who asked, or an admin, can decide about it.</Note>;
  if (!v.can.whole) return <Note tone="warn" icon="lock">You can decide about the repositories you are held to. The rest is for the person who asked, or an admin.</Note>;
  if (!goes) return null;
  return (
    <div className="lk-sect">
      {v.counts.in > 0 ? <BeforeGo v={v} /> : null}
      {v.can.start ? (
        <div className="lk-acts">
          <Button kind="main" disabled={busy || !!blocked} onClick={() => void act(async () => { await changeScope(id, { go: true }); return v.waves[0]?.repos.length ? "Started. The pilot runs first." : "Started."; })}>{v.waves[0]?.repos.length ? `Start with the pilot of ${v.waves[0].repos.length}` : v.counts.in === 0 ? "Start with the pilot" : "Start all the waves"}</Button>
          <Hint>{blocked ?? (v.waves[0]?.repos.length ? "Nothing outside the pilot starts until you approve the way." : "There is no pilot, so nobody approves a way first.")}</Hint>
        </div>
      ) : <p className="lk-f2 lk-sm">{v.can.why_not ?? "This Hub does not start runs here."}</p>}
      <Said said={said} />
    </div>
  );
}

// ---- before Go: the numbers a person decides on ----
function BeforeGo({ v }: { v: WideView }): ReactElement {
  return (
    <Sect title="Before you start">
      <FactList items={beforeGo(v)} />
      <p className="lk-f2 lk-sm">The cost is what the runs recorded as the model's cost. A stop amount and a limit of open pull requests per owner are in Plan settings; both are empty until you set them.</p>
    </Sect>
  );
}

/** Up to five repositories Loki left out that look most like the ones it took in, each with a way to say it needs the change. */
function LeftOutCheck({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement | null {
  const r = useItems(id, { place: "out", sampled: 1 }, tick);
  const [why, setWhy] = useState<Record<string, string>>({});
  const { busy, said, act } = useAct(done);
  const sample = r.items.filter((i) => i.sampled);
  if (v.stage !== "scope_waiting" || sample.length === 0) return null;
  const can = v.can.act;
  const columns: Column<WideItem>[] = [
    { key: "repo", label: "Repository", cell: (i) => i.repo },
    { key: "owner", label: "Owner", w: 160, cell: (i) => owned(i.owners) },
    { key: "why", label: "Why it is out", cell: (i) => i.reason || "No word was found." },
    ...(can ? [{ key: "needs", label: "If it needs the change", w: 320, cell: (i: WideItem) => (
      <div className="lk-acts">
        <TextField kind="text" label={`Why ${i.repo} needs the change`} value={why[i.repo] ?? ""} onChange={(e) => setWhy((w) => ({ ...w, [i.repo]: e.target.value }))} placeholder="Your reason, one line" autoComplete="off" />
        <Button aria-label={`This one needs it: ${i.repo}`} disabled={busy || !(why[i.repo] ?? "").trim()} onClick={() => void act(async () => { await changeScope(id, { set: [{ repo: i.repo, to: "in", reason: (why[i.repo] ?? "").trim() }] }); return `${i.repo} needs the change.`; })}>This one needs it</Button>
      </div>) }] : []),
  ];
  return (
    <Disc label={`Check these ${sample.length} I left out`}>
      <p className="lk-f2 lk-sm">These do not contain the words Loki looked for, but they are the closest to the ones that do. If one of them needs the change, say why and it goes in.</p>
      <Grid label="Repositories left out" columns={columns} rows={sample} rowId={(i) => i.repo} />
      <Said said={said} />
    </Disc>
  );
}

/** One real change of the pilot, as the run made it, so the person sees what "the way" is made from. */
function PilotDiff({ id, v, tick }: { id: string; v: WideView; tick: number }): ReactElement | null {
  const r = useItems(id, { place: "in", wave: 0 }, tick);
  const ended = r.items.filter((i) => lastTry(i)?.run_id && lastTry(i)?.ended_at);
  const [at, setAt] = useState(0);
  const pick = ended[Math.min(at, Math.max(0, ended.length - 1))];
  const d = useRead(() => (pick ? getWideDiff(id, pick.repo) : Promise.resolve(null)), `diff ${id} ${pick?.repo ?? ""}`, null);
  if (ended.length === 0 || (v.stage !== "way_waiting" && v.stage !== "pilot")) return null;
  return (
    <Sect title="What the pilot changed">
      <p className="lk-f2 lk-sm">{pick.repo}, one of {ended.length}.{ended.length > 1 ? <> <Button small kind="plain" className="lk-tap" onClick={() => setAt((at + 1) % ended.length)}>Show another</Button></> : null}</p>
      {d.loading ? <Loading what="Reading the change" rows={2} /> : d.error ? <Note tone="bad">{d.error}</Note> : d.data ? (
        <>
          <pre className="lk-code" tabIndex={0} role="region" aria-label={`The change made in ${pick.repo}`}>{d.data.diff || "This run left no change to show."}</pre>
          {d.data.cut ? <p className="lk-f2 lk-sm">The change is long, so this shows its start. <RunLink t={lastTry(pick)} /> has all of it.</p> : null}
        </>
      ) : null}
    </Sect>
  );
}

/** A library others depend on is verified and waits for its owners to merge it. */
function MergeCard({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement {
  const { busy, said, act } = useAct(done);
  const [version, setVersion] = useState("");
  const waits = v.held?.waits ?? [];
  const can = v.can.start && v.can.whole;
  const columns: Column<(typeof waits)[number]>[] = [
    { key: "repo", label: "Repository", cell: (w) => w.repo },
    { key: "pr", label: "Pull request", w: 200, cell: (w) => { const p = prOf({ pr_url: w.pr_url, pr_state: "open" }); return p?.url ? <a href={p.url} target="_blank" rel="noreferrer noopener">{p.text}<span className="lk-sr"> (opens in a new tab)</span></a> : <None />; } },
    { key: "owners", label: "Owners", w: 200, cell: (w) => owned(w.owners) },
  ];
  return (
    <Sect title="Waiting for a merge">
      <p className="lk-say">{v.held?.why}</p>
      {waits.length ? <Grid label="Waiting for a merge" columns={columns} rows={waits} rowId={(w) => w.repo} /> : null}
      {can ? (
        <>
          <p className="lk-f2 lk-sm">They start by themselves within a minute or two of the merge. If you do not want to wait, they can go now.</p>
          <Disc label="Version to use">
            <TextField kind="code" label="A version that is not merged yet" help="If they should use one, write it here. Loki gives it to each run as plain text, not as an order." value={version} onChange={(e) => setVersion(e.target.value)} placeholder="For example: 2.4.0-rc1" autoComplete="off" />
          </Disc>
          <div className="lk-acts"><Button kind="main" disabled={busy} onClick={() => void act(async () => { await letGo(id, { others: true, ...(version.trim() ? { use_version: version.trim() } : {}) }); return "The others can go now."; })}>The others can go now</Button></div>
        </>
      ) : <p className="lk-f2 lk-sm">Only the person who asked, or an admin, can let the others go.</p>}
      <Said said={said} />
    </Sect>
  );
}

/** A hold that is no decision about a repository: a machine trouble or an amount. One sentence and one button. */
function PlainHold({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement {
  const { busy, said, act } = useAct(done);
  const can = v.can.start && v.can.whole;
  return (
    <Sect title={v.held?.kind === "amount" ? "Stopped at your amount" : "Waiting for this machine"}>
      <p className="lk-say">{v.held?.why}</p>
      {can && v.held?.kind === "amount" ? <><p className="lk-f2 lk-sm">Raise the amount or empty it, and the change goes on by itself. Nothing already done is lost.</p><PlanSettings id={id} v={v} done={done} open /></>
        : can ? <div className="lk-acts"><Button kind="main" disabled={busy} onClick={() => void act(async () => { await letGo(id, {}); return "Going on."; })}>Go on</Button><Hint>Fix what the sentence says, then go on from the same repository.</Hint></div> : <p className="lk-f2 lk-sm">Only the person who asked, or an admin, can go on.</p>}
      <Said said={said} />
    </Sect>
  );
}

/** Pull requests: who has them open and for how long, the ones an owner closed, and one act that marks the verified drafts ready. */
function Board({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement | null {
  const r = useItems(id, { place: "in", state: "ended" }, tick, Infinity); // every page: the button marks them all
  const { busy, said, act } = useAct(done);
  const started = v.stage === "rolling" || v.stage === "held" || v.stage === "done";
  if (!started) return null;
  type Pair = { i: WideItem; t: NonNullable<ReturnType<typeof lastTry>> };
  const rows: Pair[] = r.items.flatMap((i) => { const t = lastTry(i); return t?.pr_url ? [{ i, t }] : []; });
  const drafts = rows.filter((x) => x.t.pr_draft && x.t.pr_state === "open" && x.t.label === "VERIFIED");
  const said_no = rows.filter((x) => x.t.pr_state === "closed");
  const open = rows.filter((x) => x.t.pr_state === "open");
  if (rows.length === 0 && !v.by_owner?.length) return null;
  const figure = (key: "merged" | "said_no" | "not_started", label: string): Column<OwnerRow> => ({ key, label, w: 120, num: true, cell: (o) => o[key] ?? <None text="unknown" /> });
  const owner: Column<OwnerRow>[] = [{ key: "owner", label: "Owner", cell: (o) => o.owner }, { key: "repos", label: "Repositories", w: 140, num: true, cell: (o) => o.repos }, figure("merged", "Merged"), { key: "open", label: "Open now", w: 140, num: true, cell: (o) => o.open }, figure("said_no", "Said no"), figure("not_started", "Not started")];
  const openCols: Column<Pair>[] = [
    { key: "repo", label: "Repository", cell: (x) => <span className="lk-long">{x.i.repo}</span> }, { key: "owner", label: "Owner", w: 160, cell: (x) => owned(x.i.owners) },
    { key: "pr", label: "Pull request", w: 200, cell: (x) => <><Pr t={x.t} />{x.t.pr_draft ? <Hint> draft</Hint> : null}</> },
    { key: "for", label: "Open for", w: 120, cell: (x) => { const d = daysOpen(x.t); return d === null ? <None /> : plural(d, "day", "days"); } },
  ];
  const noCols: Column<Pair>[] = [
    { key: "repo", label: "Repository", cell: (x) => <span className="lk-long">{x.i.repo}</span> }, { key: "owner", label: "Owner", w: 160, cell: (x) => owned(x.i.owners) },
    { key: "said", label: "Their last words", cell: (x) => (x.t.owner_said ? <q>{x.t.owner_said}</q> : <Hint>No comment was left.</Hint>) },
  ];
  return (
    <Sect title="Pull requests">
      {drafts.length && v.can.whole ? <div className="lk-acts"><Button kind="main" disabled={busy} onClick={() => void act(async () => { const m = await markReady(id); return `${plural(m.marked.length, "pull request", "pull requests")} marked ready for review.${m.not.length ? ` ${m.not.length} could not be: ${m.not.map((n) => `${n.repo} (${n.why})`).join("; ")}.` : ""}`; })}>Mark the {drafts.length} verified ready for review</Button><Hint>Drafts stay drafts until you do. Owners are told in the pull request itself.</Hint></div> : null}
      <Said said={said} />
      {v.by_owner?.length ? <Grid label="Pull requests by owner" columns={owner} rows={v.by_owner} rowId={(o) => o.owner} /> : null}
      {open.length ? <Disc label={`${plural(open.length, "pull request", "pull requests")} open`}><Grid label="Open pull requests" columns={openCols} rows={open} rowId={(x) => x.i.repo} /></Disc> : null}
      {said_no.length ? (
        <Disc label={`The owner said no (${said_no.length})`} open>
          <p className="lk-f2 lk-sm">Loki does not open these again by itself, and choosing "again" for all leaves them out of it.</p>
          <Grid label="Pull requests an owner closed" columns={noCols} rows={said_no} rowId={(x) => x.i.repo} />
        </Disc>
      ) : null}
    </Sect>
  );
}

/** What is left of the old way, and the words that made the search. */
function LeftBlock({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const l = v.left;
  const late = v.stage === "rolling" || v.stage === "held" || v.stage === "done";
  if (!late) return null;
  const columns: Column<NonNullable<typeof l>["repos"][number]>[] = [{ key: "repo", label: "Repository", cell: (x) => x.repo }, { key: "places", label: "Places", w: 120, num: true, cell: (x) => x.places }, { key: "why", label: "Why it is still there", cell: (x) => LEFT_WORD[x.what] }];
  return (
    <Sect title="What is left">
      <p className="lk-say">{leftSentence(l)}{l ? <Hint> Searched {ago(l.at)}.</Hint> : null}</p>
      {l && l.repos.length ? <Grid label="What is left" columns={columns} rows={l.repos} rowId={(x) => x.repo} /> : null}
      <div className="lk-acts"><Button kind={l ? "quiet" : "main"} disabled={busy} onClick={() => void act(async () => { const n = await lookAgain(id); return leftSentence(n.left); })}>Look again</Button></div>
      <Said said={said} />
      {v.rounds?.length ? <Disc label={`How the search was made (${plural(v.rounds.length, "more round", "more rounds")})`}>
        <ul>{v.rounds.map((r) => <li key={r.n}>Round {r.n}, {r.from === "found" ? "from the lines it found" : r.from === "pilot" ? "from what the pilot removed" : "from your word"}: {r.signs_added.length ? r.signs_added.join(", ") : "no new word"}{r.moved.length ? `. It moved ${r.moved.join(", ")}.` : "."}</li>)}</ul>
      </Disc> : null}
    </Sect>
  );
}

/** Stop is always the last thing on the page and never the main button. A stopped change says here who stopped it and why, and can go on. */
export function StopBlock({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const [why, setWhy] = useState<string | null>(null);
  if (v.stage === "stopped") {
    return (
      <Sect title="Stopped">
        <p className="lk-say">{v.stopped ? `Stopped by ${whoName(v.stopped.by)} ${ago(v.stopped.at)}: ${v.stopped.reason}` : "Who stopped it is not known."}</p>
        {v.can.whole && v.can.start ? <div className="lk-acts"><Button kind="main" disabled={busy} onClick={() => void act(async () => { await letGo(id, {}); return "Going on."; })}>Go on</Button></div>
          : <p className="lk-f2 lk-sm">{v.can.whole ? v.can.why_not : "Only the person who asked, or an admin, can let it go on."}</p>}
        <Said said={said} />
      </Sect>
    );
  }
  if (!v.can.whole || isOver(v.stage)) return null;
  return why === null ? <div className="lk-acts"><Button kind="plain" onClick={() => setWhy("")}>Stop this change</Button></div> : (
    <div className="lk-sect">
      <TextField kind="text" label="Why stop?" help="Running work is stopped. Nothing already done is taken back." value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" />
      <div className="lk-acts">
        <Button kind="harm" disabled={busy || !why.trim()} onClick={() => void act(async () => { await stopWide(id, why.trim()); setWhy(null); return "Stopped."; })}>Stop it</Button>
        <Button kind="plain" onClick={() => setWhy(null)}>Keep going</Button>
      </div>
      <Said said={said} />
    </div>
  );
}

/** A repository may hold several lines (one for each answered run, and its change): named once. */
const repoNames = (lines: readonly UndoLine[]): string[] => [...new Set(lines.map((l) => l.repo))];

// ---- taking it back: what undoing each repository would do, and doing it through the run's own undo ----
function TakeBack({ id, v }: { id: string; v: WideView }): ReactElement | null {
  const [plan, setPlan] = useState<UndoLine[] | null>(null);
  const [applied, setApplied] = useState(false);
  const { busy, said, act } = useAct();
  const started = v.counts.good + v.counts.not_good + v.counts.running > 0;
  if (!started || !v.can.act) return null;
  const columns: Column<UndoLine>[] = [
    { key: "repo", label: "Repository", cell: (l) => l.repo },
    { key: "what", label: applied ? "What was done" : "What it would do", cell: (l) => l.what },
    { key: "can", label: applied ? "Taken back" : "Can it", cell: (l) => (l.can ? "Yes" : <>No. {l.why_not}{l.command ? <> Run <span className="lk-code">{l.command}</span> there.</> : null}</>) },
  ];
  return (
    <Disc label="Take back" onToggle={(o) => { if (o && plan === null) void act(async () => { setPlan((await undoWide(id, {})).plan); return "This is what taking it back would do. Nothing was changed."; }); }}>
      <p className="lk-f2 lk-sm">Taking a repository back reverts its merged commits on a new branch, or deletes its local branch. It never pushes, leaves the remote branch alone and leaves the pull request open.</p>
      {plan === null ? (busy ? <Loading what="Reading what each repository holds" rows={2} /> : <Said said={said} />) : plan.length === 0 ? <p className="lk-f2 lk-sm">There is nothing to take back yet.</p> : (
        <>
          <Grid label="What taking it back would do" columns={columns} rows={plan} rowId={(l) => `${l.repo} ${l.run_id}`} />
          {!applied && plan.some((l) => l.can) ? (
            <div className="lk-acts"><Button kind="harm" disabled={busy} onClick={() => void act(async () => {
              // only what the list showed as takeable: a repository that finished since it was read was not shown, so it stays
              const shown = repoNames(plan.filter((l) => l.can)), r = await undoWide(id, { apply: true, repos: shown });
              const all = [...r.plan, ...plan.filter((l) => !shown.includes(l.repo))];
              setPlan(all); setApplied(true);
              // a repository with one failed line (it still has a command to run) is not taken back, whatever its other lines say
              const failed = repoNames(r.plan.filter((l) => !l.can && l.command !== null));
              const back = repoNames(r.plan.filter((l) => l.can)).filter((x) => !failed.includes(x));
              return `Taken back in ${back.length} of ${plural(repoNames(all).length, "repository", "repositories")}. The pull requests are still open.`;
            })}>{`Take back ${plural(repoNames(plan.filter((l) => l.can)).length, "repository", "repositories")}`}</Button></div>
          ) : null}
          <Said said={said} />
        </>
      )}
    </Disc>
  );
}

function Decisions({ id, tick }: { id: string; tick: number }): ReactElement {
  const [open, setOpen] = useState(false);
  const r = useRead<{ events: WideEvent[] }>(() => (open ? getWideEvents(id, 0) : Promise.resolve({ events: [] })), `${id} ${open} ${tick}`, null);
  const columns: Column<WideEvent>[] = [{ key: "when", label: "When", w: 140, cell: (e) => <Time at={e.at} /> }, { key: "who", label: "Who", w: 180, cell: (e) => whoName(e.by) }, { key: "what", label: "What", cell: (e) => eventSentence(e) }];
  return (
    <Disc label="Every decision" onToggle={setOpen}>
      {!open ? null : r.loading ? <Loading what="Reading the decisions" rows={2} /> : r.error && !r.data ? <Note tone="bad">{r.error}</Note> : !r.data?.events.length ? <p className="lk-f2 lk-sm">Nothing is recorded yet.</p> : (
        <Grid label="Every decision" columns={columns} rows={[...r.data.events].reverse()} rowId={(e) => String(e.seq)} />
      )}
    </Disc>
  );
}

// ---- the page ----
const EVERY_ACTIVE = 5000, EVERY_OVER = 20000;
const BACK = <Button kind="plain" icon="back" href="#wide">All wide changes</Button>;

function One({ id }: { id: string }): ReactElement {
  const [over, setOver] = useState(false);
  const r = useRead(() => getWide(id), id, over ? EVERY_OVER : EVERY_ACTIVE);
  const v = r.data;
  useEffect(() => { setOver(!!v && isOver(v.stage)); }, [v?.stage]);
  if (r.loading) return <section className="lk-pad">{BACK}<Loading what="Reading this wide change" /></section>;
  if (!v) {
    return (
      <section className="lk-pad">{BACK}
        {r.status === 404 ? <Empty icon="work" title="This Hub has no wide change with this address." action={<Button href="#wide">See the wide changes</Button>}>It may belong to another organisation, or to another machine.</Empty>
          : <ErrorNote what={r.error ?? "This wide change could not be read."} action={<Button onClick={r.reload}>Try again</Button>} />}
      </section>
    );
  }
  const waits = v.needs.length > 0;
  const facts = <>{v.stage === "held" && (v.held?.kind === "waits_merge" || v.held?.kind === "machine" || v.held?.kind === "amount") ? null : <span>{stageSentence(v)}</span>}
    <span>Asked by {whoName(v.asked_by)} {ago(v.asked_at)}. {early(v) ? "" : v.counts.spent_usd === null ? (v.counts.unpriced ? `Cost: not measured for ${plural(v.counts.unpriced, "run", "runs")}.` : "") : `Spent ${usd(v.counts.spent_usd)}.`}</span></>;
  return (
    <section className="lk-pad">
      <PageHead title={v.text} facts={facts} actions={<>{BACK}<Button href={withQuery("#montrics", { goal: v.id })}>Results in Montrics</Button></>} />
      <Progress v={v} />
      {r.error ? <Note tone="bad">{r.error} Showing what was read last.</Note> : null}
      {waits && v.held?.kind !== "waits_merge" ? v.needs.filter((n) => !v.held?.why || n.why !== v.held.why).map((n) => <Note key={n.id} tone="warn" icon="ask">{n.title === v.text ? null : <b>{n.title} </b>}{n.why || (n.title === v.text ? "This waits for you." : "")}</Note>) : null}
      <Actions id={id} v={v} done={r.reload} />
      {v.stage === "held" ? (v.held?.kind === "waits_merge" ? <MergeCard id={id} v={v} done={r.reload} /> : v.held?.kind === "machine" || v.held?.kind === "amount" ? <PlainHold id={id} v={v} done={r.reload} /> : <Held key={v.held?.kind ?? ""} id={id} v={v} tick={r.at} done={r.reload} />) : null}
      {v.blockers?.length ? <Sect title={r.error ? "Last recorded wave dependencies" : "Wave dependencies"}>
        <ul>{v.blockers.map(b => <li key={b.repo}><strong>{b.repo}</strong> waits for {b.needs.join(", ")}.</li>)}</ul>
      </Sect> : null}
      {v.stage === "way_waiting" || v.stage === "pilot" ? <PilotDiff id={id} v={v} tick={r.at} /> : null}
      {v.stage === "way_waiting" ? <Way id={id} v={v} done={r.reload} /> : null}
      {v.stage === "way_waiting" && v.counts.unsure > 0 ? <Note tone="warn" icon="alert">The pilot showed {plural(v.counts.unsure, "repository", "repositories")} Loki had left out, and {v.counts.unsure === 1 ? "it is" : "they are"} not sure now. Look at {v.counts.unsure === 1 ? "it" : "them"} in the list below. The way cannot be approved while any is not sure.</Note> : null}
      <Board id={id} v={v} tick={r.at} done={r.reload} />
      <LeftBlock id={id} v={v} done={r.reload} />
      <LeftOutCheck id={id} v={v} tick={r.at} done={r.reload} />
      <Repositories id={id} v={v} tick={r.at} done={r.reload} />
      <Plan id={id} v={v} done={r.reload} />
      {v.stage !== "way_waiting" ? <Way id={id} v={v} done={r.reload} /> : null}
      <div className="lk-sect"><Decisions id={id} tick={r.at} /><TakeBack id={id} v={v} /><StopBlock id={id} v={v} done={r.reload} /></div>
    </section>
  );
}

function List(): ReactElement {
  const [all, setAll] = useState(false);
  const r = useRead(() => listWide(all ? "all" : "open"), `list ${all}`, 10000);
  return (
    <section className="lk-pad">
      <PageHead title="Wide change" facts={<span>One change, carried out in every repository it applies to. Press Start and tick "In every repository it applies to".</span>} />
      <FilterBar filters={[{ key: "which", label: "Show", options: [{ value: "open", label: "Open" }, { value: "all", label: "All" }], value: [all ? "all" : "open"], onChange: (x) => setAll(x[0] === "all") }]} />
      {r.loading ? <Loading what="Reading the wide changes" /> : !r.data ? (
        <ErrorNote what={r.status === 404 ? "This Hub does not have wide changes yet. Update it, then reload this page." : r.error ?? "The wide changes could not be read."} action={<Button onClick={r.reload}>Try again</Button>} />
      ) : r.data.wide.length === 0 ? (
        <Empty icon="work" title={all ? "No wide change has been asked for yet." : "No wide change is open."}>Press Start and tick "In every repository it applies to".</Empty>
      ) : <WideTable rows={r.data.wide} />}
      <Estate />
    </section>
  );
}

function WideTable({ rows }: { rows: WideView[] }): ReactElement {
  const columns: Column<WideView>[] = [
    { key: "change", label: "Change", cell: (w) => <a className="lk-name lk-cut lk-tap" href={href.wide(w.id)}>{w.text.length > 90 ? `${w.text.slice(0, 90)}...` : w.text}</a> },
    { key: "state", label: "State", w: 190, cell: (w) => sentence(STAGE_WORD[w.stage]) },
    { key: "progress", label: "Progress", w: 280, cell: (w) => boardSentence(w.counts, isOver(w.stage)) },
    { key: "asked", label: "Asked", w: 200, cell: (w) => <>{whoName(w.asked_by)} <Time at={w.asked_at} /></> },
  ];
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Wide changes">
      <DataTable<WideView> label="Wide changes" columns={columns} rows={rows} rowId={(w) => w.id} hrefOf={(w) => href.wide(w.id)}
        summary={(w) => ({ title: w.text.length > 90 ? `${w.text.slice(0, 90)}...` : w.text, facts: `${sentence(STAGE_WORD[w.stage])} · ${boardSentence(w.counts, isOver(w.stage))}` })} />
    </div>
  );
}

/** #wide/<id>; id null: #wide, every wide change. */
export function Wide({ id }: { id: string | null }): ReactElement {
  return id ? <One id={id} /> : <List />;
}

/** The open wide changes as rows above the list on Work; draws nothing when there is none, or on a Hub without the route. */
export function WideRows(): ReactElement | null {
  const r = useRead(() => listWide("open"), "rows", 15000);
  if (!r.data || r.data.wide.length === 0) return null;
  return (
    <section className="lk-sect" aria-label="Wide changes">
      <WideTable rows={r.data.wide} />
    </section>
  );
}

/** "Wide changes that include this repository" on its page; the same silence. */
export function WideForRepo({ repo }: { repo: string }): ReactElement | null {
  const r = useRead(() => listWide("all", repo), `repo ${repo}`, 30000);
  if (!r.data || r.data.wide.length === 0) return null;
  return (
    <section className="lk-sect" aria-label="Wide changes that include this repository">
      <h2>Wide changes that include this repository</h2>
      <WideTable rows={r.data.wide} />
    </section>
  );
}
