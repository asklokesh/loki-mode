// The page of a wide change: what it applies to, the plan, the way, the board by wave and the decisions. New file: Goals.tsx draws one goal in one repository.
// Plain first: one sentence and one progress line, then a table of repositories, each opening to its evidence. One primary button per state, and it is drawn only when the
// server said this viewer may press it (WideView.can). Every number comes from the server's counts (lib/wide.ts prints them); the page counts nothing itself.
import { Fragment, useEffect, useRef, useState, type ReactElement } from "react";
import { HttpError } from "../api";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { labelClass, labelText, usd } from "../lib/pages";
import { href, withQuery } from "../lib/router";
import {
  boardSentence, changeScope, changeWay, eventSentence, getWide, getWideEvents, getWideItems, isOver, lastTry, letGo, listWide, PLACE_ORDER, PLACE_WORD, prOf, progressParts, scopeSentence,
  stageSentence, STAGE_WORD, stateWord, stopWide, undoWide, whoName, type AfterEnd, type ItemQuery, type UndoLine, type WideEvent, type WideItem, type WideView, plural } from "../lib/wide";
import { EmptyState, Loading, Said } from "./Shell";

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
function Progress({ v }: { v: WideView }): ReactElement {
  const p = progressParts(v.counts);
  return (
    <div>
      <div className="wprog" role="img" aria-label={boardSentence(v.counts, isOver(v.stage))}>
        <i className="g" style={{ width: `${p.done}%` }} /><i className="r" style={{ width: `${p.run}%` }} /><i className="b" style={{ width: `${p.need}%` }} />
      </div>
      <p className="note" style={{ marginTop: 6 }}>{boardSentence(v.counts, isOver(v.stage))}</p>
    </div>
  );
}

function Pr({ t }: { t: ReturnType<typeof lastTry> }): ReactElement {
  const p = prOf(t);
  if (!p) return <span className="hint wnone">-</span>;
  return <>{p.url ? <a href={p.url} target="_blank" rel="noreferrer noopener">{p.text}<span className="sr"> (opens in a new tab)</span></a> : p.text}{p.state ? <span className="hint"> {p.state}</span> : null}</>;
}

/** The page of a try's own run: its proof, what went wrong and its diff. */
function RunLink({ t }: { t: ReturnType<typeof lastTry> }): ReactElement | null {
  return t?.source_id && t.run_id ? <a href={href.run(t.source_id, t.run_id)}>See the run</a> : null;
}

function Label({ i }: { i: WideItem }): ReactElement {
  const t = lastTry(i);
  if (!t) return <span className="hint wnone">-</span>;
  if (t.label) return <span className={labelClass(t.label)}>{labelText(t.label)}</span>;
  return i.state === "running" || !t.ended_at ? <span className="chip run">running</span> : <span className="hint">no label</span>;
}

// ---- one repository: a row, and under it the evidence ----
function ScopeEdit({ id, v, item, done }: { id: string; v: WideView; item: WideItem; done: () => void }): ReactElement | null {
  const [why, setWhy] = useState("");
  const { busy, said, act } = useAct(done);
  if (v.stage !== "scope_waiting" || !v.can.act || item.place === "unread") return null;
  const send = (to: "in" | "out", ok: string): void => { void act(async () => { await changeScope(id, { set: [{ repo: item.repo, to, reason: why.trim() }] }); setWhy(""); return ok; }); };
  const pilot = v.waves[0]?.repos ?? [], inPilot = pilot.includes(item.repo);
  return (
    <div className="wedit">
      <label>Your reason, kept with the decision<input value={why} onChange={(e) => setWhy(e.target.value)} placeholder="One line" autoComplete="off" /></label>
      <div className="acts">
        {item.place !== "in" ? <button type="button" className="btn" disabled={busy || !why.trim()} onClick={() => send("in", `${item.repo} needs the change.`)}>It needs the change</button> : null}
        {item.place !== "out" ? <button type="button" className="btn" disabled={busy || !why.trim()} onClick={() => send("out", `${item.repo} is left out.`)}>Leave it out</button> : null}
        {item.place === "in" && v.can.whole ? (
          <button type="button" className="btn ghost" disabled={busy} onClick={() => void act(async () => { await changeScope(id, { pilot: inPilot ? pilot.filter((r) => r !== item.repo) : [...pilot, item.repo] }); return inPilot ? "Taken out of the pilot." : "Added to the pilot."; })}>
            {inPilot ? "Take out of the pilot" : "Add to the pilot"}
          </button>
        ) : null}
      </div>
      <Said said={said} />
    </div>
  );
}

function Evidence({ id, v, item, done }: { id: string; v: WideView; item: WideItem; done: () => void }): ReactElement {
  return (
    <div className="wev">
      <p>{item.reason || "No reason was written."}{item.placed_by.kind === "person" ? ` (${who(item.placed_by)})` : ""}</p>
      {item.hits.length ? (
        <>
          <p className="note">{item.hits_total > item.hits.length || item.hits_more ? `Showing ${item.hits.length} of ${item.hits_more ? "at least " : ""}${item.hits_total} places found.` : `${plural(item.hits.length, "place", "places")} found.`}</p>
          <ul className="whits">{item.hits.map((h, k) => <li key={k} className="hit"><b>{h.path}:{h.line}</b> {h.text}</li>)}</ul>
        </>
      ) : <p className="note">{item.place === "unread" ? "Nothing was read from this repository." : "No place in this repository was found."}</p>}
      {item.needs.length ? <p className="note">Depends on {item.needs.join(", ")}.{item.place === "in" ? " It waits for those that need the change too." : ""}</p> : null}
      {item.pilot_why ? <p className="note">In the pilot because: {item.pilot_why}</p> : null}
      {item.tries.length ? (
        <ul className="wtries">
          {item.tries.map((t) => (
            <li key={t.n}>
              Try {t.n}: {t.label ? <span className={labelClass(t.label)}>{labelText(t.label)}</span> : t.ended_at ? "ended with no label" : "running"}{t.started_at ? `, started ${ago(t.started_at)}` : ""}
              {typeof t.cost_usd === "number" ? `, ${usd(t.cost_usd)}` : ""}
              {t.note ? `, with the note: ${t.note}` : ""}{t.said ? `. ${t.said}` : ""}{t.stood ? ` ${who(t.stood)} let it stand.` : ""} <RunLink t={t} />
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

function Row({ id, v, item, open, toggle, done }: { id: string; v: WideView; item: WideItem; open: boolean; toggle: () => void; done: () => void }): ReactElement {
  const t = lastTry(item);
  return (
    <Fragment>
      <tr>
        <td><button type="button" className="wname" aria-expanded={open} onClick={toggle}><span aria-hidden="true">{open ? "-" : "+"}</span> {item.repo}<span className="sr"> {open ? "hide" : "show"} what was found</span></button></td>
        <td>{PLACE_WORD[item.place]}{item.place === "in" && item.hits_total ? <span className="hint"> ({item.hits_total}{item.hits_more ? "+" : ""})</span> : null}</td>
        <td>{item.owners.length ? item.owners.join(", ") : <span className="hint wnone">none named</span>}</td>
        {early(v) ? <td>{item.hits[0] ? <span className="hit">{item.hits[0].path}:{item.hits[0].line} {item.hits[0].text}</span> : <span className="hint">{item.reason || "Nothing."}</span>}{item.hits_total > 1 ? <span className="hint"> and {item.hits_more ? "at least " : ""}{item.hits_total - 1} more</span> : null}</td> : <>
        <td>{stateWord(item) || <span className="hint wnone">-</span>}{t?.said && (item.state !== "ended" || !t.label) ? <span className="hint"> {t.said}</span> : null}</td>
        <td><Label i={item} /></td>
        <td><Pr t={t} /></td></>}
      </tr>
      {open ? <tr className="wx"><td colSpan={early(v) ? 4 : 6}><Evidence id={id} v={v} item={item} done={done} /></td></tr> : null}
    </Fragment>
  );
}

/** One word for all the unsure repositories in the list below, with one reason; each can still be opened and decided by itself. */
function UnsureBar({ id, v, repos, done }: { id: string; v: WideView; repos: string[]; done: () => void }): ReactElement | null {
  const [why, setWhy] = useState("");
  const { busy, said, act } = useAct(done);
  if (v.stage !== "scope_waiting" || !v.can.act || (repos.length < 2 && !said)) return null;
  const send = (to: "in" | "out"): void => { void act(async () => { await changeScope(id, { set: repos.map((repo) => ({ repo, to, reason: why.trim() })) }); setWhy(""); return `${plural(repos.length, "repository", "repositories")} ${to === "in" ? "put in" : "left out"}.`; }); };
  return (
    <div className="wbar">
      {repos.length > 1 ? <>
        <span>{repos.length} in this list are not sure. Open one to see its lines, or decide for all {repos.length}:</span>
        <input className="wwhy" aria-label="Your reason, kept with the decision" placeholder="Your reason, one line" value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" />
        <button type="button" className="btn" disabled={busy || !why.trim()} onClick={() => send("in")}>All need the change</button>
        <button type="button" className="btn" disabled={busy || !why.trim()} onClick={() => send("out")}>Leave all out</button>
      </> : null}
      <Said said={said} />
    </div>
  );
}

function Repositories({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement {
  const [place, setPlace] = useState(""), [state, setState] = useState(""), [owner, setOwner] = useState(""), [name, setName] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const owners = useRef(new Set<string>());
  const q: ItemQuery = { ...(place ? { place } : {}), ...(state ? { state } : {}), ...(owner ? { owner } : {}) };
  const r = useItems(id, q, tick);
  for (const i of r.items) for (const o of i.owners) owners.current.add(o);
  const shown = name.trim() ? r.items.filter((i) => i.repo.toLowerCase().includes(name.trim().toLowerCase())) : r.items;
  const flip = (repo: string): void => setOpen((o) => { const n = new Set(o); if (n.has(repo)) n.delete(repo); else n.add(repo); return n; });
  const filtered = !!(place || state || owner || name.trim());
  return (
    <div className="wsec">
      <h3>Repositories</h3>
      {v.stage === "scoping" ? null : <p className="lede">{scopeSentence(v.counts)}</p>}
      {v.signs.length ? <p className="note">Looked for: {v.signs.map((g, k) => <Fragment key={g.id}>{k ? ", " : ""}<span className="cmd" title={g.why || undefined}>{g.query}</span></Fragment>)}</p> : null}
      <div className="wf" role="group" aria-label="Filter the repositories">
        <select aria-label="Where it was placed" value={place} onChange={(e) => setPlace(e.target.value)}>
          <option value="">Any place</option>{PLACE_ORDER.map((p) => <option key={p} value={p}>{PLACE_WORD[p]}</option>)}
        </select>
        <select aria-label="What it is doing" value={state} onChange={(e) => setState(e.target.value)}>
          <option value="">Any state</option><option value="none">Not started</option><option value="waiting">Waiting</option><option value="running">Running</option><option value="ended">Ended</option><option value="left_out">Left out</option>
        </select>
        <select aria-label="Owner" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Any owner</option>{[...owners.current].sort().map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <input aria-label="Find a repository by name" placeholder="Find by name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
      </div>
      <UnsureBar id={id} v={v} repos={shown.filter((i) => i.place === "unsure").map((i) => i.repo)} done={done} />
      {r.loading ? <Loading what="Reading the repositories" /> : r.error && r.items.length === 0 ? (
        <div><div className="err" role="alert">{r.error}</div><div className="btns"><button type="button" className="btn" onClick={done}>Try again</button></div></div>
      ) : shown.length === 0 ? (
        <EmptyState say={filtered ? "No repository matches these filters." : v.stage === "scoping" ? "Loki is still reading. The list appears here when it has." : "No repository was read. Connect some, then ask again."} next={filtered ? <button type="button" className="btn" onClick={() => { setPlace(""); setState(""); setOwner(""); setName(""); }}>Clear the filters</button> : null} />
      ) : (
        <div className="tw"><table className="wlist">
          <thead><tr><th>Repository</th><th>Place</th><th>Owner</th>{early(v) ? <th>What was found</th> : <><th>State</th><th>Label</th><th>Pull request</th></>}</tr></thead>
          <tbody>{shown.map((i) => <Row key={i.repo} id={id} v={v} item={i} open={open.has(i.repo)} toggle={() => flip(i.repo)} done={done} />)}</tbody>
        </table></div>
      )}
      {r.error && r.items.length ? <p className="msg bad" role="status">{r.error}</p> : null}
      {r.next ? <div className="btns"><button type="button" className="btn" disabled={r.busy} onClick={r.more}>{r.busy ? "Reading" : "Show more repositories"}</button></div> : null}
    </div>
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
    <details>
      <summary>Plan settings</summary>
      <div className="fields" style={{ marginTop: 10, maxWidth: 560 }}>
        <label>Repositories in the pilot<input inputMode="numeric" value={pilot} onChange={(e) => setPilot(e.target.value)} /></label>
        <label>Repositories per wave (empty: Loki proposes the sizes)<input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} /></label>
        <label>Runs at once<input inputMode="numeric" value={at} onChange={(e) => setAt(e.target.value)} /></label>
        <label className="tick"><input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} /> Ask me before each wave</label>
        <label className="tick"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Open pull requests as drafts</label>
      </div>
      <div className="acts"><button type="button" className="btn" disabled={busy || !ok} onClick={() => void act(async () => { await changeScope(id, { plan: { pilot: num(pilot)!, wave_size: size.trim() === "" ? null : num(size), at_once: num(at)!, ask_each_wave: ask, draft_pr: draft } }); return "The plan is changed."; })}>Save the plan</button></div>
      <Said said={said} />
    </details>
  );
}

function Plan({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement {
  const p = v.plan;
  return (
    <div className="wsec">
      <h3>Plan</h3>
      {!v.waves.some((w) => w.repos.length > 0) ? <p className="lede">{v.stage === "scoping" ? "The plan is made when the reading is done." : "No repository is in scope yet, so there is nothing to plan."}</p> : (
        <ul className="wwaves">
          {v.waves.filter((w) => w.repos.length > 0).map((w) => (
            <li key={w.n}>
              <b>{w.n === 0 ? "Pilot" : `Wave ${w.n}`}</b>, {plural(w.repos.length, "repository", "repositories")}
              {" "}<span className="hint">{w.ended_at ? `ended ${ago(w.ended_at)}` : w.started_at ? `started ${ago(w.started_at)}` : "not started"}{w.let_go_by ? `, let go by ${who(w.let_go_by)}` : ""}</span>
              <br /><span className="note" style={{ margin: 0 }}>{w.repos.join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="note">A repository goes after the ones it depends on. {p.ask_each_wave ? "Loki asks before each wave." : "Loki goes on to the next wave when every repository in one came out good. If one does not, it waits for you."} Up to {plural(p.at_once, "run", "runs")} at once. {p.draft_pr ? "Pull requests are opened as drafts." : "Pull requests are opened ready for review."}</p>
      <PlanSettings id={id} v={v} done={done} />
    </div>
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
    <div className="wsec">
      <h3>The way</h3>
      {!w ? <p className="lede">{v.stage === "scoping" || v.stage === "scope_waiting" || v.stage === "pilot" ? "Loki writes the way when the pilot has ended: a short text from what the pilot runs did and what tripped them." : "No way was written."}</p> : (
        <>
          <p className="lede">Written by {who(w.written_by)} {ago(w.written_at)}, from {plural(w.from_runs.length, "pilot run", "pilot runs")}. {w.approved_at ? `Approved by ${who(w.approved_by)} ${ago(w.approved_at)}. Every later run reads this exact text.` : "Every later run reads this exact text once it is approved."}</p>
          {editable ? <textarea className="inp" aria-label="The way" value={text} onChange={(e) => setText(e.target.value)} rows={10} /> : <pre className="wayt">{w.text}</pre>}
          <h4 className="wsub">What the pilot did not show</h4>
          {w.not_shown.length ? <ul className="wtries">{w.not_shown.map((n, k) => <li key={k}>{n}</li>)}</ul> : <p className="note">Loki found nothing the pilot left out of view.</p>}
          {editable ? (
            <div className="acts">
              <button type="button" className="btn" disabled={busy || !changed || !text.trim()} onClick={() => void act(async () => { await changeWay(id, { text }); return "Your edit is saved."; })}>Save my edit</button>
              {v.can.start ? <button type="button" className="btn pri" disabled={busy || changed} onClick={() => void act(async () => { await changeWay(id, { approve: true }); return "The way is approved. The other repositories start now."; })}>Approve the way</button> : null}
            </div>
          ) : null}
          {editable && changed ? <p className="note">Save your edit before you approve.</p> : null}
          {editable && !v.can.start ? <p className="note">{v.can.why_not ?? "Approving starts runs, and this Hub does not start runs here."}</p> : null}
          <Said said={said} />
          <details><summary>Fingerprint</summary><p className="note">The fingerprint of this text, kept with every try that was given it: <span className="cmd">{w.sha256.slice(0, 16)}</span></p></details>
        </>
      )}
    </div>
  );
}

// ---- the actions: one primary button for the state, and Stop ----
function Held({ id, v, tick, done }: { id: string; v: WideView; tick: number; done: () => void }): ReactElement {
  const repos = v.held?.repos ?? [];
  const [pick, setPick] = useState<Record<string, { do: AfterEnd | ""; note: string }>>({});
  const { busy, said, act } = useAct(done);
  const r = useItems(id, { place: "in", state: "ended" }, tick);
  const by = new Map(r.items.map((i) => [i.repo, i]));
  const set = (repo: string, o: Partial<{ do: AfterEnd | ""; note: string }>): void => setPick((p) => ({ ...p, [repo]: { ...(p[repo] ?? { do: "", note: "" }), ...o } }));
  const all = (d: AfterEnd | ""): void => setPick(Object.fromEntries(repos.map((x) => [x, { do: d, note: pick[x]?.note ?? "" }])));
  const undecided = repos.filter((x) => !pick[x]?.do);
  const can = v.can.start && (v.can.whole || v.needs.length > 0); // somebody held to some repositories has a card only when the whole hold is theirs
  const cannot = v.can.start ? "Only the person who asked, or an admin, can decide this." : v.can.why_not;
  return (
    <div className="wsec">
      <h3>Needs your decision</h3>
      {repos.length ? <div className="tw"><table>
        <thead><tr><th>Repository</th><th>Label</th><th>What to do</th><th>Your note for the next try</th></tr></thead>
        <tbody>
          {repos.map((repo) => {
            const i = by.get(repo), t = i ? lastTry(i) : null, d = pick[repo]?.do ?? "";
            return (
              <tr key={repo}>
                <td>{repo}</td>
                <td>{i ? <Label i={i} /> : <span className="hint wnone">-</span>} <RunLink t={t} />{t?.said ? <span className="hint"> {t.said}</span> : null}</td>
                <td>
                  <select aria-label={`What to do with ${repo}`} value={d} disabled={!can} onChange={(e) => set(repo, { do: e.target.value as AfterEnd | "" })}>
                    <option value="">Choose</option><option value="again">Try again</option><option value="leave_out">Leave it out</option><option value="stand">Let it stand</option>
                  </select>
                </td>
                <td>{d === "again" ? <input aria-label={`Note for ${repo}`} value={pick[repo]?.note ?? ""} onChange={(e) => set(repo, { note: e.target.value })} placeholder="Optional" autoComplete="off" /> : <span className="hint wnone">-</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div> : null}
      {can ? (
        <div className="wbar">
          {repos.length > 1 ? <label className="hint">Same for all <select aria-label="The same choice for every repository" value="" onChange={(e) => all(e.target.value as AfterEnd | "")}>
            <option value="">Choose</option><option value="again">Try again</option><option value="leave_out">Leave it out</option><option value="stand">Let it stand</option>
          </select></label> : null}
          <button type="button" className="btn pri" disabled={busy || undecided.length > 0} onClick={() => void act(async () => { await letGo(id, { items: repos.map((x) => ({ repo: x, do: pick[x]!.do as AfterEnd, ...(pick[x]!.do === "again" && pick[x]!.note.trim() ? { note: pick[x]!.note.trim() } : {}) })) }); setPick({}); return "Let it go on."; })}>Go on</button>
        </div>
      ) : <p className="note">{cannot}</p>}
      {can && undecided.length ? <p className="note">Choose what to do with {plural(undecided.length, "more repository", "more repositories")}.</p> : null}
      <Said said={said} />
    </div>
  );
}

function Actions({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const c = v.counts;
  const goes = v.stage === "scope_waiting";
  const blocked = goes ? (c.in === 0 ? "Nothing is in scope yet. Include a repository, or ask for something this finds." : c.unsure > 0 ? `Decide ${plural(c.unsure, "repository", "repositories")} Loki is not sure about: say each needs the change, or leave it out.` : null) : null;
  if (isOver(v.stage)) return null;
  if (!v.can.act) return <p className="note">You can read this change, but only the person who asked, or an admin, can decide about it.</p>;
  if (!v.can.whole) return <p className="note">You can decide about the repositories you are held to. The rest is for the person who asked, or an admin.</p>;
  if (!goes) return null;
  return (
    <div>
      {v.can.start ? (
        <div className="wbar">
          <button type="button" className="btn pri" disabled={busy || !!blocked} onClick={() => void act(async () => { await changeScope(id, { go: true }); return v.waves[0]?.repos.length ? "Started. The pilot runs first." : "Started."; })}>{v.waves[0]?.repos.length ? `Start with the pilot of ${v.waves[0].repos.length}` : v.counts.in === 0 ? "Start with the pilot" : "Start all the waves"}</button>
          {blocked ? <span className="hint">{blocked}</span> : <span className="hint">{v.waves[0]?.repos.length ? "Nothing outside the pilot starts until you approve the way." : "There is no pilot, so nobody approves a way first."}</span>}
        </div>
      ) : <p className="note">{v.can.why_not ?? "This Hub does not start runs here."}</p>}
      <Said said={said} />
    </div>
  );
}

/** Stop is always the last thing on the page and never the primary button. */
function StopBlock({ id, v, done }: { id: string; v: WideView; done: () => void }): ReactElement | null {
  const { busy, said, act } = useAct(done);
  const [why, setWhy] = useState<string | null>(null);
  if (!v.can.whole || isOver(v.stage)) return null;
  return why === null ? <div className="acts"><button type="button" className="btn ghost" onClick={() => setWhy("")}>Stop this change</button></div> : (
    <div className="wedit">
      <label>Why stop? Running work is stopped. Nothing already done is taken back.<input value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" /></label>
      <div className="acts">
        <button type="button" className="btn bad" disabled={busy || !why.trim()} onClick={() => void act(async () => { await stopWide(id, why.trim()); setWhy(null); return "Stopped."; })}>Stop it</button>
        <button type="button" className="btn ghost" onClick={() => setWhy(null)}>Keep going</button>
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
  return (
    <details onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && plan === null) void act(async () => { setPlan((await undoWide(id, {})).plan); return "This is what taking it back would do. Nothing was changed."; }); }}>
      <summary>Take it back</summary>
      <p className="note">Taking a repository back reverts its merged commits on a new branch, or deletes its local branch. It never pushes, leaves the remote branch alone and leaves the pull request open.</p>
      {plan === null ? (busy ? <Loading what="Reading what each repository holds" rows={2} /> : <Said said={said} />) : plan.length === 0 ? <p className="note">There is nothing to take back yet.</p> : (
        <>
          <div className="tw"><table>
            <thead><tr><th>Repository</th><th>{applied ? "What was done" : "What it would do"}</th><th>{applied ? "Taken back" : "Can it"}</th></tr></thead>
            <tbody>{plan.map((l) => (
              <tr key={l.repo}><td>{l.repo}</td><td>{l.what}</td><td>{l.can ? "Yes" : <>No. {l.why_not}{l.command ? <> Run <span className="cmd">{l.command}</span> there.</> : null}</>}</td></tr>
            ))}</tbody>
          </table></div>
          {!applied && plan.some((l) => l.can) ? (
            <div className="acts"><button type="button" className="btn bad" disabled={busy} onClick={() => void act(async () => { const r = await undoWide(id, { apply: true }); setPlan(r.plan); setApplied(true); const n = r.plan.filter((l) => l.can).length; return `Taken back in ${n} of ${plural(r.plan.length, "repository", "repositories")}. The pull requests are still open.`; })}>{`Take back ${plural(plan.filter((l) => l.can).length, "repository", "repositories")}`}</button></div>
          ) : null}
          <Said said={said} />
        </>
      )}
    </details>
  );
}

function Decisions({ id, tick }: { id: string; tick: number }): ReactElement {
  const [open, setOpen] = useState(false);
  const r = useRead<{ events: WideEvent[] }>(() => (open ? getWideEvents(id, 0) : Promise.resolve({ events: [] })), `${id} ${open} ${tick}`, null);
  return (
    <details onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>Every decision</summary>
      {!open ? null : r.loading ? <Loading what="Reading the decisions" rows={2} /> : r.error && !r.data ? <div className="err" role="alert">{r.error}</div> : !r.data?.events.length ? <p className="note">Nothing is recorded yet.</p> : (
        <div className="tw"><table>
          <thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
          <tbody>{[...r.data.events].reverse().map((e) => <tr key={e.seq}><td title={e.at}>{ago(e.at)}</td><td>{who(e.by)}</td><td>{eventSentence(e)}</td></tr>)}</tbody>
        </table></div>
      )}
    </details>
  );
}

// ---- the page ----
const EVERY_ACTIVE = 5000, EVERY_OVER = 20000;

function One({ id }: { id: string }): ReactElement {
  const [over, setOver] = useState(false);
  const r = useRead(() => getWide(id), id, over ? EVERY_OVER : EVERY_ACTIVE);
  const v = r.data;
  useEffect(() => { setOver(!!v && isOver(v.stage)); }, [v?.stage]);
  const back = <p className="note" style={{ marginTop: 0 }}><a href="#wide">All wide changes</a></p>;
  if (r.loading) return <section className="page wide"><div className="dwrap">{back}<Loading what="Reading this wide change" /></div></section>;
  if (!v) {
    return (
      <section className="page wide"><div className="dwrap">{back}
        {r.status === 404 ? <EmptyState say="This Hub has no wide change with this address. It may belong to another organisation, or to another machine." next={<a className="btn" href="#wide">See the wide changes</a>} />
          : <div><div className="err" role="alert">{r.error ?? "This wide change could not be read."}</div><div className="btns"><button type="button" className="btn" onClick={r.reload}>Try again</button></div></div>}
      </div></section>
    );
  }
  const waits = v.needs.length > 0;
  return (
    <section className="page wide">
      <div className="dwrap">
        {back}
        <h2>{v.text}</h2>
        <p className="lede">{stageSentence(v)}</p>
        <p className="note">Asked by {who(v.asked_by)} {ago(v.asked_at)}. {v.counts.spent_usd === null ? (v.counts.unpriced ? `Cost: not measured for ${plural(v.counts.unpriced, "run", "runs")}.` : "") : `Spent ${usd(v.counts.spent_usd)}.`} <a href={withQuery("#montrics", { goal: v.id })}>Results in Montrics</a></p>
        <Progress v={v} />
        {r.error ? <p className="msg bad" role="status">{r.error} Showing what was read last.</p> : null}
        {waits ? v.needs.filter((n) => !v.held?.why || n.why !== v.held.why).map((n) => <div key={n.id} className="callout" role="status">{n.title === v.text ? null : <b>{n.title} </b>}{n.why || (n.title === v.text ? "This waits for you." : "")}</div>) : null}
        <Actions id={id} v={v} done={r.reload} />
        {v.stage === "held" ? <Held id={id} v={v} tick={r.at} done={r.reload} /> : null}
        {v.stage === "way_waiting" ? <Way id={id} v={v} done={r.reload} /> : null}
        <Repositories id={id} v={v} tick={r.at} done={r.reload} />
        <Plan id={id} v={v} done={r.reload} />
        {v.stage !== "way_waiting" ? <Way id={id} v={v} done={r.reload} /> : null}
        <div className="wsec"><Decisions id={id} tick={r.at} /><TakeBack id={id} v={v} /><StopBlock id={id} v={v} done={r.reload} /></div>
      </div>
    </section>
  );
}

function List(): ReactElement {
  const [all, setAll] = useState(false);
  const r = useRead(() => listWide(all ? "all" : "open"), `list ${all}`, 10000);
  return (
    <section className="page wide">
      <div className="dwrap">
        <p className="lede">One change, carried out in every repository it applies to. Press Start and tick "In every repository it applies to".</p>
        <div className="wf" role="group" aria-label="Which wide changes">
          <button type="button" className="lchip" aria-pressed={!all} onClick={() => setAll(false)}>Open</button>
          <button type="button" className="lchip" aria-pressed={all} onClick={() => setAll(true)}>All</button>
        </div>
        {r.loading ? <Loading what="Reading the wide changes" /> : !r.data ? (
          <div><div className="err" role="alert">{r.status === 404 ? "This Hub does not have wide changes yet. Update it, then reload this page." : r.error}</div><div className="btns"><button type="button" className="btn" onClick={r.reload}>Try again</button></div></div>
        ) : r.data.wide.length === 0 ? (
          <EmptyState say={all ? "No wide change has been asked for yet." : "No wide change is open. Press Start and tick 'In every repository it applies to'."} />
        ) : <Table rows={r.data.wide} />}
      </div>
    </section>
  );
}

function Table({ rows }: { rows: WideView[] }): ReactElement {
  return (
    <div className="tw"><table>
      <thead><tr><th>Change</th><th>State</th><th>Progress</th><th>Asked</th></tr></thead>
      <tbody>{rows.map((w) => (
        <tr key={w.id}>
          <td><a href={`#wide/${encodeURIComponent(w.id)}`}>{w.text.length > 90 ? `${w.text.slice(0, 90)}...` : w.text}</a></td>
          <td>{STAGE_WORD[w.stage]}</td>
          <td>{boardSentence(w.counts, isOver(w.stage))}</td>
          <td>{who(w.asked_by)} {ago(w.asked_at)}</td>
        </tr>
      ))}</tbody>
    </table></div>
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
    <section className="wide wrows" aria-label="Wide changes">
      <Table rows={r.data.wide} />
    </section>
  );
}

/** "Wide changes that include this repository" on its page; the same silence. */
export function WideForRepo({ repo }: { repo: string }): ReactElement | null {
  const r = useRead(() => listWide("all", repo), `repo ${repo}`, 30000);
  if (!r.data || r.data.wide.length === 0) return null;
  return (
    <section className="wide" aria-label="Wide changes that include this repository">
      <h3 style={{ margin: "26px 4px 8px", fontSize: 16 }}>Wide changes that include this repository</h3>
      <Table rows={r.data.wide} />
    </section>
  );
}
