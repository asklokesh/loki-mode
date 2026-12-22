// The page of a wide change: what it applies to, the plan, the way, the board by wave and the decisions. New file: Goals.tsx draws one goal in one repository.
// Plain first: one sentence and one progress line, then a table of repositories, each opening to its evidence. One main button per state, and it is drawn only when the
// server said this viewer may press it (WideView.can). Every number comes from the server's counts (lib/wide.ts prints them); the page counts nothing itself.
// Built from the shared parts only (Status, Table, Controls, Chart); no style of its own.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { HttpError } from "../api";
import { useAct, type Said as SaidOf } from "../lib/data";
import { ago } from "../lib/model";
import { labelText, usd } from "../lib/pages";
import { href, withQuery } from "../lib/router";
import {
  boardSentence, changeScope, changeWay, eventSentence, getWide, getWideEvents, getWideItems, isOver, lastTry, letGo, listWide, PLACE_ORDER, PLACE_WORD, prOf, progressParts, scopeSentence,
  stageSentence, STAGE_WORD, stateWord, stopWide, undoWide, whoName, type AfterEnd, type ItemQuery, type UndoLine, type WideEvent, type WideItem, type WideView, plural } from "../lib/wide";
import { Button, Checkbox, Fold, PageHead, Select, SidePanel, TextArea, TextField, vars } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Proof, Tag, Time, type ProofLabel } from "./Status";
import { DataTable, FilterBar, type Column } from "./Table";

// ---- reading: one read that keeps its last answer while a newer one runs or fails, so nothing vanishes under the reader ----
interface Read<T> { data: T | null; error: string | null; status: number; loading: boolean; at: number; reload: () => void }
function useRead<T>(load: () => Promise<T>, key: string, every: number | null): Read<T> {
  const [s, set] = useState<{ key: string; data: T | null; error: string | null; status: number; at: number }>({ key, data: null, error: null, status: 0, at: 0 });
  const [n, setN] = useState(0);
  const ref = useRef(load);
  ref.current = load;
  useEffect(() => {
    let live = true;
    const go = (): void => {
      ref.current().then(
        (d) => { if (live) set((o) => ({ key, data: d, error: null, status: 200, at: o.at + 1 })); },
        (e: unknown) => { if (live) set((o) => ({ key, data: o.key === key ? o.data : null, error: (e as Error).message, status: (e as HttpError).status ?? 0, at: o.at })); },
      );
    };
    go();
    const t = every ? setInterval(go, every) : null;
    return () => { live = false; if (t) clearInterval(t); };
  }, [key, n, every]);
  const mine = s.key === key;
  return { data: mine ? s.data : null, error: mine ? s.error : null, status: mine ? s.status : 0, loading: !mine || (s.data === null && s.error === null), at: s.at, reload: () => setN((x) => x + 1) };
}

const PAGE = 100;
const who = whoName;

/** The items under one filter, a page at a time. A newer read of the same filter keeps as many pages as the person has opened. */
function useItems(id: string, q: ItemQuery, tick: number): { items: WideItem[]; next: string | null; loading: boolean; error: string | null; more: () => void; busy: boolean } {
  const key = `${id} ${JSON.stringify(q)}`;
  const [s, set] = useState<{ key: string; items: WideItem[]; next: string | null; error: string | null; done: boolean }>({ key, items: [], next: null, error: null, done: false });
  const pages = useRef({ key, n: 1 });
  const [busy, setBusy] = useState(false);
  if (pages.current.key !== key) pages.current = { key, n: 1 };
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
  return <div className="lk-scroll" tabIndex={0} aria-label={label}><DataTable<R> label={label} columns={columns} rows={rows} rowId={rowId} wrap /></div>;
}
const ChoiceOptions = (first: string): { value: string; label: string }[] => [{ value: "", label: first }, { value: "again", label: "Try again" }, { value: "leave_out", label: "Leave it out" }, { value: "stand", label: "Let it stand" }];

function Progress({ v }: { v: WideView }): ReactElement {
  const p = progressParts(v.counts);
  return (
    <div className="lk-sect">
      <span className="lk-track" role="img" aria-label={boardSentence(v.counts, isOver(v.stage))}><span className="lk-fill" style={vars({ "--w": p.done })} /></span>
      <p className="lk-f2 lk-sm">{boardSentence(v.counts, isOver(v.stage))}</p>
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

const PROOF_OF: Record<string, ProofLabel> = { VERIFIED: "Verified", TESTED: "Tested", "NOT PROVEN": "Not proven", FAILED: "Failed" };
function LabelMark({ label }: { label: string }): ReactElement {
  const w = labelText(label), p = PROOF_OF[w];
  return p ? <Proof label={p} compact /> : <Tag icon={w === "RUNNING" ? "running" : undefined}>{w.toLowerCase()}</Tag>;
}
function Label({ i }: { i: WideItem }): ReactElement {
  const t = lastTry(i);
  if (!t) return <None />;
  if (t.label) return <LabelMark label={t.label} />;
  return i.state === "running" || !t.ended_at ? <Tag icon="running">running</Tag> : <Hint>no label</Hint>;
}

// ---- one repository: a row, and beside it the evidence ----
function ScopeEdit({ id, v, item, done }: { id: string; v: WideView; item: WideItem; done: () => void }): ReactElement | null {
  const [why, setWhy] = useState("");
  const { busy, said, act } = useAct(done);
  if (v.stage !== "scope_waiting" || !v.can.act || item.place === "unread") return null;
  const send = (to: "in" | "out", ok: string): void => { void act(async () => { await changeScope(id, { set: [{ repo: item.repo, to, reason: why.trim() }] }); setWhy(""); return ok; }); };
  const pilot = v.waves[0]?.repos ?? [], inPilot = pilot.includes(item.repo);
  return (
    <div className="lk-sect">
      <TextField label="Your reason, kept with the decision" value={why} onChange={(e) => setWhy(e.target.value)} placeholder="One line" autoComplete="off" />
      <div className="lk-acts">
        {item.place !== "in" ? <Button disabled={busy || !why.trim()} onClick={() => send("in", `${item.repo} needs the change.`)}>It needs the change</Button> : null}
        {item.place !== "out" ? <Button disabled={busy || !why.trim()} onClick={() => send("out", `${item.repo} is left out.`)}>Leave it out</Button> : null}
        {item.place === "in" && v.can.whole ? (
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
  if (v.stage !== "scope_waiting" || !v.can.act || (repos.length < 2 && !said)) return null;
  const send = (to: "in" | "out"): void => { void act(async () => { await changeScope(id, { set: repos.map((repo) => ({ repo, to, reason: why.trim() })) }); setWhy(""); return `${plural(repos.length, "repository", "repositories")} ${to === "in" ? "put in" : "left out"}.`; }); };
  return (
    <div className="lk-sect">
      {repos.length > 1 ? <>
        <Note tone="warn" icon="alert">{repos.length} in this list are not sure. Open one to see its lines, or decide for all {repos.length}.</Note>
        <TextField label="Your reason, kept with the decision" placeholder="Your reason, one line" value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" />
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
    { key: "repo", label: "Repository", cell: (i) => <Button kind="plain" small aria-expanded={open === i.repo} onClick={() => setOpen(open === i.repo ? null : i.repo)}>{i.repo}</Button> },
    { key: "place", label: "Place", w: 140, cell: (i) => <>{PLACE_WORD[i.place]}{i.place === "in" && i.hits_total ? <Hint> ({i.hits_total}{i.hits_more ? "+" : ""})</Hint> : null}</> },
    { key: "owner", label: "Owner", w: 160, cell: (i) => owned(i.owners) },
    ...(early(v)
      ? [{ key: "found", label: "What was found", cell: (i: WideItem) => <>{i.hits[0] ? <span className="lk-mono lk-sm">{i.hits[0].path}:{i.hits[0].line} {i.hits[0].text}</span> : <Hint>{i.reason || "Nothing."}</Hint>}{i.hits_total > 1 ? <Hint> and {i.hits_more ? "at least " : ""}{i.hits_total - 1} more</Hint> : null}</> }]
      : [
        { key: "state", label: "State", w: 150, cell: (i: WideItem) => { const t = lastTry(i); return <>{stateWord(i) || <None />}{t?.said && (i.state !== "ended" || !t.label) ? <Hint> {t.said}</Hint> : null}</>; } },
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
      {v.signs.length ? <p className="lk-f2 lk-sm">Looked for: {v.signs.map((g, k) => <span key={g.id}>{k ? ", " : ""}<span className="lk-code" title={g.why || undefined}>{g.query}</span></span>)}</p> : null}
      <FilterBar filters={filters} search={{ value: name, onChange: setName, placeholder: "Find by name" }} />
      <UnsureBar id={id} v={v} repos={shown.filter((i) => i.place === "unsure").map((i) => i.repo)} done={done} />
      {r.loading ? <Loading what="Reading the repositories" /> : r.error && r.items.length === 0 ? (
        <ErrorNote what={r.error} action={<Button onClick={done}>Try again</Button>} />
      ) : shown.length === 0 ? (
        <Empty icon="repo" title={filtered ? "No repository matches these filters." : v.stage === "scoping" ? "Loki is still reading." : "No repository was read."} action={filtered ? <Button onClick={() => { setPlace(""); setState(""); setOwner(""); setName(""); }}>Clear the filters</Button> : undefined}>
          {filtered ? "Try fewer filters." : v.stage === "scoping" ? "The list appears here when it has." : "Connect some, then ask again."}
        </Empty>
      ) : (
        <div className="lk-scroll" tabIndex={0} aria-label="Repositories of this change">
          <DataTable<WideItem> label="Repositories" columns={columns} rows={shown} rowId={(i) => i.repo} onPeek={(i) => setOpen(open === i.repo ? null : i.repo)} openId={open} panel={!!open}
            summary={(i) => ({ icon: i.state === "running" ? "running" : "repo", spin: i.state === "running", title: i.repo, facts: `${PLACE_WORD[i.place]}${i.owners.length ? ` · ${i.owners.join(", ")}` : ""}` })} />
        </div>
      )}
      {r.error && r.items.length ? <Note tone="bad">{r.error}</Note> : null}
      {r.next ? <div className="lk-acts"><Button busy={r.busy} onClick={r.more}>{r.busy ? "Reading" : "Show more repositories"}</Button></div> : null}
      {openItem ? <SidePanel title={openItem.repo} onClose={() => setOpen(null)}><Evidence id={id} v={v} item={openItem} done={done} /></SidePanel> : null}
    </Sect>
  );
}

// ---- the plan: the pilot and the waves, and the settings before anyone presses Go ----
function PlanSettings({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const p = v.plan;
  const [pilot, setPilot] = useState(String(p.pilot)), [size, setSize] = useState(p.wave_size === null ? "" : String(p.wave_size)), [at, setAt] = useState(String(p.at_once));
  const [ask, setAsk] = useState(p.ask_each_wave), [draft, setDraft] = useState(p.draft_pr);
  const { busy, said, act } = useAct(done);
  if (v.stage !== "scope_waiting" || !v.can.whole) return null;
  const num = (t: string): number | null => (/^\d+$/.test(t.trim()) ? Number(t) : null);
  const ok = num(pilot) !== null && num(at) !== null && (size.trim() === "" || num(size) !== null);
  return (
    <Disc label="Plan settings">
      <TextField label="Repositories in the pilot" inputMode="numeric" value={pilot} onChange={(e) => setPilot(e.target.value)} />
      <TextField label="Repositories per wave" help="Empty: Loki proposes the sizes." inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} />
      <TextField label="Runs at once" inputMode="numeric" value={at} onChange={(e) => setAt(e.target.value)} />
      <Checkbox label="Ask me before each wave" checked={ask} onChange={setAsk} />
      <Checkbox label="Open pull requests as drafts" checked={draft} onChange={setDraft} />
      <div className="lk-acts"><Button disabled={busy || !ok} onClick={() => void act(async () => { await changeScope(id, { plan: { pilot: num(pilot)!, wave_size: size.trim() === "" ? null : num(size), at_once: num(at)!, ask_each_wave: ask, draft_pr: draft } }); return "The plan is changed."; })}>Save the plan</Button></div>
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
      <PlanSettings id={id} v={v} done={done} />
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
          {editable ? <TextArea label="The way" rows={10} value={text} onChange={(e) => setText(e.target.value)} /> : <pre className="lk-code" tabIndex={0}>{w.text}</pre>}
          <h3>What the pilot did not show</h3>
          {w.not_shown.length ? <ul>{w.not_shown.map((n, k) => <li key={k}>{n}</li>)}</ul> : <p className="lk-f2 lk-sm">Loki found nothing the pilot left out of view.</p>}
          {editable ? (
            <div className="lk-acts">
              <Button disabled={busy || !changed || !text.trim()} onClick={() => void act(async () => { await changeWay(id, { text }); return "Your edit is saved."; })}>Save my edit</Button>
              {v.can.start ? <Button kind="main" disabled={busy || changed} onClick={() => void act(async () => { await changeWay(id, { approve: true }); return "The way is approved. The other repositories start now."; })}>Approve the way</Button> : null}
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
  const r = useItems(id, { place: "in", state: "ended" }, tick);
  const by = new Map(r.items.map((i) => [i.repo, i]));
  const set = (repo: string, o: Partial<Pick>): void => setPick((p) => ({ ...p, [repo]: { ...(p[repo] ?? { do: "", note: "" }), ...o } }));
  const all = (d: AfterEnd | ""): void => setPick(Object.fromEntries(repos.map((x) => [x, { do: d, note: pick[x]?.note ?? "" }])));
  const undecided = repos.filter((x) => !pick[x]?.do);
  const can = v.can.start && (v.can.whole || v.needs.length > 0); // somebody held to some repositories has a card only when the whole hold is theirs
  const cannot = v.can.start ? "Only the person who asked, or an admin, can decide this." : v.can.why_not;
  const columns: Column<string>[] = [
    { key: "repo", label: "Repository", cell: (repo) => repo },
    { key: "label", label: "Label", w: 220, cell: (repo) => { const i = by.get(repo), t = i ? lastTry(i) : null; return <>{i ? <Label i={i} /> : <None />} <RunLink t={t} />{t?.said ? <Hint> {t.said}</Hint> : null}</>; } },
    { key: "do", label: "What to do", w: 190, cell: (repo) => <Select value={pick[repo]?.do ?? ""} disabled={!can} options={ChoiceOptions("Choose")} onChange={(d) => set(repo, { do: d as AfterEnd | "" })} /> },
    { key: "note", label: "Your note for the next try", w: 260, cell: (repo) => (pick[repo]?.do === "again" ? <TextField label={`Note for ${repo}`} value={pick[repo]?.note ?? ""} onChange={(e) => set(repo, { note: e.target.value })} placeholder="Optional" autoComplete="off" /> : <None />) },
  ];
  return (
    <Sect title="Needs your decision">
      {repos.length ? <Grid label="Repositories that need a decision" columns={columns} rows={repos} rowId={(x) => x} /> : null}
      {can ? (
        <div className="lk-acts">
          {repos.length > 1 ? <Select label="Same for all" value="" options={ChoiceOptions("Choose")} onChange={(d) => all(d as AfterEnd | "")} /> : null}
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

/** Stop is always the last thing on the page and never the main button. */
function StopBlock({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const [why, setWhy] = useState<string | null>(null);
  if (!v.can.whole || isOver(v.stage)) return null;
  return why === null ? <div className="lk-acts"><Button kind="plain" onClick={() => setWhy("")}>Stop this change</Button></div> : (
    <div className="lk-sect">
      <TextField label="Why stop?" help="Running work is stopped. Nothing already done is taken back." value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" />
      <div className="lk-acts">
        <Button kind="harm" disabled={busy || !why.trim()} onClick={() => void act(async () => { await stopWide(id, why.trim()); setWhy(null); return "Stopped."; })}>Stop it</Button>
        <Button kind="plain" onClick={() => setWhy(null)}>Keep going</Button>
      </div>
      <Said said={said} />
    </div>
  );
}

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
    <Disc label="Take it back" onToggle={(o) => { if (o && plan === null) void act(async () => { setPlan((await undoWide(id, {})).plan); return "This is what taking it back would do. Nothing was changed."; }); }}>
      <p className="lk-f2 lk-sm">Taking a repository back reverts its merged commits on a new branch, or deletes its local branch. It never pushes, leaves the remote branch alone and leaves the pull request open.</p>
      {plan === null ? (busy ? <Loading what="Reading what each repository holds" rows={2} /> : <Said said={said} />) : plan.length === 0 ? <p className="lk-f2 lk-sm">There is nothing to take back yet.</p> : (
        <>
          <Grid label="What taking it back would do" columns={columns} rows={plan} rowId={(l) => l.repo} />
          {!applied && plan.some((l) => l.can) ? (
            <div className="lk-acts"><Button kind="harm" disabled={busy} onClick={() => void act(async () => { const r = await undoWide(id, { apply: true }); setPlan(r.plan); setApplied(true); const n = r.plan.filter((l) => l.can).length; return `Taken back in ${n} of ${plural(r.plan.length, "repository", "repositories")}. The pull requests are still open.`; })}>{`Take back ${plural(plan.filter((l) => l.can).length, "repository", "repositories")}`}</Button></div>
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
  const facts = <><span>{stageSentence(v)}</span>
    <span>Asked by {whoName(v.asked_by)} {ago(v.asked_at)}. {v.counts.spent_usd === null ? (v.counts.unpriced ? `Cost: not measured for ${plural(v.counts.unpriced, "run", "runs")}.` : "") : `Spent ${usd(v.counts.spent_usd)}.`}</span></>;
  return (
    <section className="lk-pad">
      <PageHead title={v.text} facts={facts} actions={<>{BACK}<Button href={withQuery("#montrics", { goal: v.id })}>Results in Montrics</Button></>} />
      <Progress v={v} />
      {r.error ? <Note tone="bad">{r.error} Showing what was read last.</Note> : null}
      {waits ? v.needs.filter((n) => !v.held?.why || n.why !== v.held.why).map((n) => <Note key={n.id} tone="warn" icon="ask">{n.title === v.text ? null : <b>{n.title} </b>}{n.why || (n.title === v.text ? "This waits for you." : "")}</Note>) : null}
      <Actions id={id} v={v} done={r.reload} />
      {v.stage === "held" ? <Held id={id} v={v} tick={r.at} done={r.reload} /> : null}
      {v.stage === "way_waiting" ? <Way id={id} v={v} done={r.reload} /> : null}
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
    </section>
  );
}

function WideTable({ rows }: { rows: WideView[] }): ReactElement {
  const columns: Column<WideView>[] = [
    { key: "change", label: "Change", cell: (w) => <a className="lk-name lk-cut" href={href.wide(w.id)}>{w.text.length > 90 ? `${w.text.slice(0, 90)}...` : w.text}</a> },
    { key: "state", label: "State", w: 190, cell: (w) => sentence(STAGE_WORD[w.stage]) },
    { key: "progress", label: "Progress", w: 280, cell: (w) => boardSentence(w.counts, isOver(w.stage)) },
    { key: "asked", label: "Asked", w: 200, cell: (w) => <>{whoName(w.asked_by)} <Time at={w.asked_at} /></> },
  ];
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Wide changes">
      <DataTable<WideView> label="Wide changes" columns={columns} rows={rows} rowId={(w) => w.id} hrefOf={(w) => href.wide(w.id)}
        summary={(w) => ({ icon: isOver(w.stage) ? "closed" : "work", title: w.text.length > 90 ? `${w.text.slice(0, 90)}...` : w.text, facts: `${sentence(STAGE_WORD[w.stage])} · ${boardSentence(w.counts, isOver(w.stage))}` })} />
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
