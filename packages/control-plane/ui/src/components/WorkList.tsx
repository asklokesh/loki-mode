// The Work page (plan 4.2): the one table of every piece of work, in the six states plus All and Recurring, with its filters, saved views, columns, bulk bar and the
// side panel a row opens in place. What is listed, how many there are in each state, the order and the pages are the server's answer (GET /v1/work with a state, a sort and a
// cursor, lib/data.ts useWorkIndex); this file only draws it. The whole view lives in the address (WORK_QUERY_KEYS): filters, sort, columns and the open row.
// A title opens the full page (#work/<id>); a click on the rest of a row or the key o opens the panel; j and k, x and Enter are the table's own (Table.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ackWork, getViews, getWorkCsv, getWorkItem, saveView, type PieceState, type ProofLabel, type SavedView, type WorkIndexQuery, type WorkItem, type WorkSort } from "../api";
import { ageText, countText, durText, Empty, ErrorNote, FactList, Money, Note, NotAllowed, Person, Proof, RepoName, StateMark, stateIcon, STATE_WORD, Tag, Time, type WorkState, proofWord, metWords } from "./Status";
import { BulkBar, ColumnsMenu, DataTable, FilterBar, ViewMenu, usePhone, type Column, type FilterDef } from "./Table";
import { Button, Checkbox, Dialog, SidePanel, Tabs, TextField, toast, type TabItem } from "./Controls";
import { copyText } from "../lib/touch";
import { PromiseList } from "./Run";
import { Jobs, useJobs } from "./Lines";
import { NOT_HERE } from "./Goals";
import { WideRows } from "./Wide";
import { Waiting } from "./Waiting";
import { goalLine, goalTitle, untitled, workHref, type GoalRow, resultSay, sigUnchecked } from "../lib/model";
import { inFolder, readGoals, useWorkIndex, type GoalsState } from "../lib/data";
import { DEFAULT_VIEWS, viewLink } from "../lib/nav";
import { pulse } from "../lib/pulse";
import { href, setQuery, useRoute, WORK_STATES, withQuery } from "../lib/router";

type Tab = (typeof WORK_STATES)[number];
const TAB_STATE: Record<Exclude<Tab, "recurring">, PieceState | "all"> = { all: "all", queued: "queued", running: "running", needs: "waiting", ready: "ready", delivered: "merged", history: "closed" };
const TAB_WORD: Record<Tab, string> = { all: "All", queued: "Queued", running: "Running", needs: "Waiting", ready: "Ready to merge", delivered: "Merged", history: "Closed", recurring: "Recurring" };
// a finished goal is closed, not merged: nothing here has read that its pull request was merged
const GOAL_STATE: Record<GoalRow["bucket"], PieceState> = { needs: "waiting", running: "running", delivered: "closed", history: "closed" };
const AGES: readonly [string, string][] = [["1", "Last day"], ["7", "Last 7 days"], ["30", "Last 30 days"]];
const SORT_OF: Record<string, WorkSort> = { state: "age", updated: "updated", started: "started", cost: "cost", attempts: "attempts" };
const COL_OF: Record<WorkSort, string> = { age: "state", updated: "updated", started: "started", cost: "cost", attempts: "attempts", risk: "state" };
const LOOK_KEYS = ["person", "repo", "proof", "age", "q", "hidden"] as const;
const OPTIONAL = [["attempts", "Attempts"], ["started", "Started"], ["took", "Took"], ["model", "Model"]] as const;
const DEFAULT_ON = ["repo", "proof", "by", "cost"];

const workState = (i: WorkItem): PieceState => i.state ?? (i.bucket === "needs" ? "waiting" : i.bucket === "running" ? "running" : i.bucket === "delivered" ? "merged" : "closed");
const shortRepo = (r: string | null | undefined): string => (r ?? "").replace(/^github\.com\//, "");
const piece = (s: PieceState): WorkState => s;
/** What was asked; when the request could not be read, a plain sentence with the repository and the time, never a run id. */
export const titleOf = (i: WorkItem): string => (untitled(i) ? `Untitled start in ${shortRepo(i.origin_repo) || "a repository"}${i.started_at ? `, ${ageText(i.started_at, Date.now(), false)}` : ""}` : i.title || i.issue_ref || "Untitled start");
const issueNo = (i: WorkItem): string => { const m = /#(\d+)$/.exec(i.issue_ref ?? ""); return m ? `#${m[1]}` : ""; };
const CLOSED_WORD: Record<string, string> = { stopped: "stopped", given_up: "gave up", pr_closed: "pull request closed", seen: "marked as seen" };

type Row = { id: string; item?: WorkItem; goal?: GoalRow };
/** The goals one tab holds: the search looks in the goal's own words and its repository. */
export const goalsOn = (programs: readonly GoalRow[], state: PieceState | "all", q = "", repo?: string | null): GoalRow[] => {
  const w = q.trim().toLowerCase();
  return programs.filter((g) => (state === "all" || GOAL_STATE[g.bucket] === state) && (!repo || g.repo === repo || g.origin === repo) && (!w || `${g.goal} ${g.origin ?? ""} ${g.repo ?? ""}`.toLowerCase().includes(w)));
};
/** A goal as a phone's row says it. */
export const goalSummary = (g: GoalRow) => ({ ...stateIcon(piece(GOAL_STATE[g.bucket])), title: goalTitle(g.goal), facts: `Long goal · ${shortRepo(g.origin ?? g.repo)} · ${goalLine(g)}`, href: href.goal(g.program_id) });
const proofOf = (i: WorkItem, over: boolean) => (i.proof && (i.proof.total > 0 || i.proof.label !== "not_checked")
  ? <Proof label={proofWord(i.proof.label)!} n={i.proof.proven} total={i.proof.total} over={over} unchecked={sigUnchecked(i.proof)} missing={i.proof.missing} row /> : <Proof label="Not checked yet" compact />);

async function saveCsv(q: WorkIndexQuery): Promise<void> {
  const url = URL.createObjectURL(new Blob([await getWorkCsv(q)], { type: "text/csv" }));
  try { const a = document.createElement("a"); a.href = url; a.download = "work.csv"; document.body.appendChild(a); a.click(); a.remove(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
const said = (e: unknown): string => (e instanceof Error && e.message ? e.message : "It did not work.");
const sameView = (a: string, b: string): boolean => {
  const split = (h: string): [string, string] => { const [p, q = ""] = h.split("?"), sp = new URLSearchParams(q); sp.delete("open"); sp.sort(); return [p!, sp.toString()]; };
  const [pa, qa] = split(a), [pb, qb] = split(b);
  return pa === pb && qa === qb;
};

/** The sentences for goals that could not be read: another machine, a failed read (with Try again), and each folder that was skipped. Nothing when all was read. */
export function GoalsNotes({ g }: { g: GoalsState | undefined }) {
  if (!g || !g.served) return null;
  if (!g.here) return <Note>{NOT_HERE}</Note>;
  return (
    <>
      {g.error ? <Note tone="bad" icon="alert">Could not read the long goals: {g.error} <Button small onClick={() => readGoals(true)}>Try again</Button></Note> : null}
      {(g.data?.skipped ?? []).map((k) => <Note key={k.repo} icon="alert">Could not read the goals in {k.repo}. {k.why}</Note>)}
    </>
  );
}

export function WorkList({ goalsState, tick, folders = {}, onStart, canStart = true, me }: {
  goalsState?: GoalsState; tick: unknown; folders?: Readonly<Record<string, string>>; onStart?: () => void; canStart?: boolean; me?: string | null;
}) {
  const route = useRoute(), query = route.query ?? {}, queryRef = useRef(query); queryRef.current = query;
  const tab: Tab = route.state ?? "all", recurring = tab === "recurring" || query["view"] === "jobs";
  const phone = usePhone();
  const put = useCallback((patch: Record<string, string | null | undefined>, keepOpen = false): void => {
    const { view, ...rest } = queryRef.current; // a saved view is a name for the address, not a part of it; view=jobs is what draws the jobs, so it stays
    setQuery({ ...rest, ...(view === "jobs" ? { view } : {}), ...(keepOpen ? {} : { open: null }), ...patch });
  }, []);
  const [qText, setQText] = useState(query["q"] ?? ""), [sel, setSel] = useState<Set<string>>(new Set()), [saving, setSaving] = useState(false), [adding, setAdding] = useState(false);
  useEffect(() => { setQText(query["q"] ?? ""); }, [query["q"]]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (qText === (queryRef.current["q"] ?? "")) return; const t = setTimeout(() => put({ q: qText.trim() || null }), 300); return () => clearTimeout(t); }, [qText, put]);
  useEffect(() => { setSel(new Set()); }, [tab, query["repo"], query["person"], query["proof"], query["age"], query["q"]]);

  const sortQ = query["sort"], sort: WorkSort = sortQ && Object.hasOwn(COL_OF, sortQ) ? (sortQ as WorkSort) : "updated", dir = query["dir"] === "asc" ? "asc" : "desc";
  const age = query["age"] ?? "", since = useMemo(() => (age && /^\d+$/.test(age) ? new Date(Date.now() - Number(age) * 86_400_000).toISOString().slice(0, 10) : undefined), [age]);
  const person = query["person"] === "me" ? me ?? undefined : query["person"];
  const ask: WorkIndexQuery = useMemo(() => ({
    state: tab === "recurring" ? "all" : TAB_STATE[tab], sort, dir, repo: query["repo"] ?? null, person: person ?? null, proof: (query["proof"] as ProofLabel | undefined) ?? null, q: query["q"], since, include_hidden: query["hidden"] === "1", limit: 100,
  }), [tab, sort, dir, query["repo"], person, query["proof"], query["q"], since, query["hidden"]]);
  const w = useWorkIndex(ask, tick), jobs = useJobs(tick);
  const facets = useRef(w.data?.facets); if (w.data?.facets) facets.current = w.data.facets;

  const open = query["open"] ?? null;
  const filtered = LOOK_KEYS.some((k) => !!query[k]);
  const states = w.data?.states;
  // the other filters are ones a goal cannot answer
  const goalsFor = (state: PieceState | "all"): GoalRow[] => (["person", "proof", "age", "hidden"].some((k) => !!query[k]) ? [] : goalsOn(goalsState?.data?.programs ?? [], state, query["q"], query["repo"]));
  const tabs: TabItem[] = WORK_STATES.map((t) => {
    const s = t === "recurring" || !states ? undefined : states[t === "all" ? "all" : (TAB_STATE[t] as PieceState)];
    const n = t === "recurring" ? jobs.a?.jobs.length : s === undefined ? undefined : s + goalsFor(TAB_STATE[t]).length; // the server's counts leave the long goals out
    return { id: t, label: TAB_WORD[t], href: href.state(t, Object.fromEntries(Object.entries(query).filter(([k]) => k !== "open" && k !== "view"))), count: n, hide: t !== "all" && t !== "recurring" && t !== tab && n === 0 };
  });

  const goals = recurring ? [] : goalsFor(TAB_STATE[tab as Exclude<Tab, "recurring">]);
  const rows: Row[] = useMemo(() => [
    ...goals.map((g): Row => ({ id: `goal:${g.program_id}:${g.repo ?? ""}`, goal: g })),
    ...w.rows.map((i): Row => ({ id: i.id, item: inFolder(i, i.latest.source_id, folders) })),
  ], [goalsState?.data, tab, query, recurring, w.rows, folders]); // eslint-disable-line react-hooks/exhaustive-deps
  const openItem = useOpenItem(open, w.rows);

  const colsOn = query["cols"] ? new Set(query["cols"].split(",")) : null, show = (k: string): boolean => (colsOn ? colsOn.has(k) : DEFAULT_ON.includes(k));
  const choose = (k: string): void => { const on = new Set(colsOn ?? DEFAULT_ON); if (on.has(k)) on.delete(k); else on.add(k); put({ cols: [...on].join(",") || "none" }, true); };
  const from = (n: 1280 | 1400): 1280 | 1400 | undefined => (colsOn ? undefined : n);
  const columns: Column<Row>[] = [
    { key: "state", label: "State", w: 154, sortable: true, cell: (r) => <StateMark state={piece(r.goal ? GOAL_STATE[r.goal.bucket] : workState(r.item!))} /> },
    { key: "title", label: "Title", cell: (r) => {
      if (r.goal) { const g = r.goal; return <span className="lk-line"><a className="lk-name lk-cut lk-long" href={href.goal(g.program_id)}>{goalTitle(g.goal)}</a><Tag>Long goal</Tag></span>; }
      const i = r.item!, t = titleOf(i), why = i.closed_because ? CLOSED_WORD[i.closed_because] : "", n = issueNo(i);
      return <span className="lk-line"><a className="lk-name lk-cut lk-long" href={workHref(i)}>{t}</a>{i.goal_id ? <Tag>Long goal</Tag> : null}{i.latest.job ? <Tag>Recurring</Tag> : null}{startedOf(i)?.self ? <Tag>Started by Loki</Tag> : null}{n ? <span className="lk-f3">{n}</span> : null}{why ? <span className="lk-f3 lk-cut">{why}</span> : null}</span>;
    } },
    ...(show("repo") ? [{ key: "repo", label: "Repository", w: 148, from: from(1280), cell: (r: Row) => <RepoName repo={r.goal ? r.goal.origin ?? r.goal.repo : r.item!.origin_repo} /> }] : []),
    ...(show("proof") ? [{ key: "proof", label: "Proof", w: rows.some((r) => sigUnchecked(r.item?.proof) || r.item?.proof?.missing !== undefined) ? 336 : 200, from: from(1280), cell: (r: Row) => (r.item ? proofOf(r.item, ["merged", "closed"].includes(workState(r.item))) : null) }] : []),
    ...(show("by") ? [{ key: "by", label: "Asked by", w: 100, from: from(1400), cell: (r: Row) => (r.item?.asked_by ? <Person name={r.item.asked_by} /> : null) }] : []),
    { key: "updated", label: "Updated", w: 104, num: true, sortable: true, cell: (r) => (r.item ? <Time at={r.item.updated_at ?? r.item.latest.started_at} /> : null) },
    ...(show("cost") ? [{ key: "cost", label: "Cost", w: 96, num: true, sortable: true, from: from(1400), cell: (r: Row) => (r.item ? <Money usd={r.item.cost_usd_total} /> : null) }] : []),
    ...(show("attempts") ? [{ key: "attempts", label: "Attempts", w: 92, num: true, sortable: true, cell: (r: Row) => r.item?.attempts ?? null }] : []),
    ...(show("started") ? [{ key: "started", label: "Started", w: 104, num: true, sortable: true, cell: (r: Row) => (r.item ? <Time at={r.item.started_at ?? r.item.latest.started_at} /> : null) }] : []),
    ...(show("took") ? [{ key: "took", label: "Took", w: 92, num: true, cell: (r: Row) => (r.item ? durText(r.item.latest.elapsed_s) : null) }] : []),
    ...(show("model") ? [{ key: "model", label: "Model", w: 120, cell: (r: Row) => r.item?.latest.model ?? null }] : []),
  ];

  const filters: FilterDef[] = [
    { key: "repo", label: "Repository", options: (facets.current?.repos ?? []).map((v) => ({ value: v.value, label: v.value })), value: query["repo"] ? [query["repo"]] : [], onChange: (v) => put({ repo: v[0] ?? null }) },
    { key: "person", label: "Person", options: [{ value: "me", label: "Me" }, ...(facets.current?.people ?? []).map((v) => ({ value: v.value, label: v.value }))], value: query["person"] ? [query["person"]] : [], onChange: (v) => put({ person: v[0] ?? null }) },
    { key: "proof", label: "Proof", options: (["verified", "tested", "not_proven", "failed", "not_checked"] as ProofLabel[]).map((v) => ({ value: v, label: proofWord(v)! })), value: query["proof"] ? [query["proof"]] : [], onChange: (v) => put({ proof: v[0] ?? null }) },
    { key: "age", label: "Age", options: AGES.map(([value, label]) => ({ value, label })), value: age ? [age] : [], onChange: (v) => put({ age: v[0] ?? null }) },
    ...((w.data?.hidden.count ?? 0) > 0 || query["hidden"] ? [{ key: "hidden", label: "Type", options: [{ value: "1", label: `Show command lines too${w.data?.hidden.count ? ` (${w.data.hidden.count})` : ""}` }], value: query["hidden"] ? ["1"] : [], onChange: (v: string[]) => put({ hidden: v[0] ?? null }) } satisfies FilterDef] : []),
  ];
  const here = withQuery(href.state(tab), Object.fromEntries(Object.entries(query).filter(([k]) => k !== "view")));
  const [saved, setSaved] = useState<SavedView[]>([]);
  const loadViews = useCallback((): void => { getViews("work").then((r) => setSaved(r.views), () => undefined); }, []);
  useEffect(loadViews, [loadViews, tick]);
  const views = [{ id: "all", label: "All work", href: "#work" }, ...DEFAULT_VIEWS.map((v) => ({ id: v.href, label: v.label, href: v.href })), ...saved.map((v) => { const l = viewLink(v); return { id: v.id, label: l.label, href: l.href }; })];
  const current = views.find((v) => sameView(v.href, here));
  const viewName = current?.label ?? (tab === "all" && !Object.keys(query).filter((k) => k !== "open").length ? "All work" : "Unsaved view");
  const copyLink = (): void => { void copyText(location.href); };
  const exporter = (): void => { saveCsv(ask).then(() => toast({ text: "Saved a CSV with every row of this list" }), (e) => toast({ text: said(e), error: true })); };
  const sortBy = (k: string): void => { const s = SORT_OF[k]; if (s) put(s === sort ? { dir: dir === "desc" ? "asc" : "desc" } : { sort: s, dir: "desc" }); };

  const chosen = rows.filter((r) => r.item && sel.has(r.id)).map((r) => r.item!), waiting = chosen.filter((i) => workState(i) === "waiting");
  const markSeen = async (): Promise<void> => {
    let n = 0, bad = "";
    for (const i of waiting) { try { await ackWork(i.id, i.latest.run_id); n++; } catch (e) { bad = said(e); } }
    setSel(new Set()); pulse(); w.retry();
    toast({ text: bad ? `Marked ${n} as seen. ${bad}` : `Marked ${n} as seen`, error: !!bad });
  };
  const bar = sel.size
    ? <BulkBar count={sel.size} onClear={() => setSel(new Set())} note={waiting.length < chosen.length ? "Only work that waits on a person can be marked as seen" : undefined}>
        <Button icon="check" disabled={waiting.length === 0} reason="Only work that waits on a person can be marked as seen" onClick={() => void markSeen()}>Mark as seen</Button>
        <Button icon="get" onClick={exporter}>Export</Button>
      </BulkBar>
    : <FilterBar compact={!!open} lead={<ViewMenu label={viewName} views={views.map((v) => ({ ...v, current: v === current }))} onSave={() => setSaving(true)} onCopy={copyLink} />} filters={filters}
        search={{ value: qText, onChange: setQText }}
        right={<><ColumnsMenu columns={[{ key: "repo", label: "Repository", on: show("repo") }, { key: "proof", label: "Proof", on: show("proof") }, { key: "by", label: "Asked by", on: show("by") }, { key: "cost", label: "Cost", on: show("cost") }, ...OPTIONAL.map(([key, label]) => ({ key, label, on: show(key) }))]} onToggle={choose} /><Button kind="plain" icon="get" onClick={exporter}>Export</Button></>} />;

  const notAllowed = !!w.error && /not allowed|forbidden|403/i.test(w.error);
  const empty = filtered
    ? <Empty icon="search" title="No work matches these filters" action={<Button onClick={() => put({ repo: null, person: null, proof: null, age: null, q: null, hidden: null })}>Clear filters</Button>}>Take a filter away to see more.</Empty>
    : <Empty icon={tab === "needs" ? "inbox" : "work"} title={EMPTY[tab as Exclude<Tab, "recurring">] ?? "No work yet"} action={canStart && onStart ? <Button onClick={onStart}>Start something</Button> : undefined}>{canStart ? "New work starts from the Start button." : "Work started by others shows up here."}</Empty>;
  const error = w.error && !w.data ? (notAllowed ? <NotAllowed>Your sign-in may not read the work of this Hub. Ask the person who runs it.</NotAllowed> : <ErrorNote what={`The list of work could not be read. ${w.error}`} action={<Button onClick={w.retry}>Try again</Button>} details={w.error} />) : undefined;
  const sentinel = useRef<HTMLDivElement>(null), more = useRef(w.more); more.current = w.more;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !w.hasMore || w.loading || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) more.current(); });
    io.observe(el);
    return () => io.disconnect();
  }, [w.hasMore, w.loading, w.rows.length]);

  const phoneRows = (r: Row) => {
    if (r.goal) return goalSummary(r.goal);
    const i = r.item!, s = workState(i);
    const word = proofWord(i.proof?.label), said = metWords(word, i.proof?.proven ?? 0, i.proof?.total ?? 0, i.proof?.missing);
    return { ...stateIcon(piece(s)), title: titleOf(i), facts: [STATE_WORD[s], sigUnchecked(i.proof) ? "Verified, signature not checked here" : "", said ? `${word}: ${said.length > 90 ? `${said.slice(0, 90).replace(/\s+\S*$/, "")}...` : said.replace(/\.$/, "")}` : "", shortRepo(i.origin_repo), i.updated_at ? ageText(i.updated_at, Date.now(), false) : ""].filter(Boolean).join(" · "), href: workHref(i) };
  };
  return (
    <>
      <Tabs label="State" current={recurring ? "recurring" : tab} tabs={tabs} />
      {recurring ? <Jobs jobs={jobs} openId={open} onOpen={(id) => put({ open: id }, true)} onClose={() => put({ open: null }, true)} canAdd={canStart} adding={adding} setAdding={setAdding} me={me} /> : (
        <>
          {bar}
          <GoalsNotes g={goalsState} />
          <WideRows />
          <Waiting repo={query["repo"]} />
          {w.error && w.data ? <Note tone="bad" icon="alert">Could not refresh: {w.error} <Button small onClick={w.retry}>Try again</Button></Note> : null}
          <div className="lk-scroll" tabIndex={0} aria-label="List of work" aria-busy={w.loading}>
            <DataTable<Row> label="Work" columns={columns} rows={rows} rowId={(r) => r.id} sort={{ key: COL_OF[sort], dir }} onSort={sortBy} hrefOf={(r) => (r.goal ? href.goal(r.goal.program_id) : workHref(r.item!))}
              onPeek={(r) => { if (r.goal) location.hash = href.goal(r.goal.program_id); else put({ open: r.id }, true); }} openId={open} panel={!!open && !phone}
              select={{ ids: sel, onChange: setSel, column: true, canSelect: (r) => !!r.item }} loading={w.loading && !w.data} error={error} empty={w.data ? empty : undefined}
              summary={phoneRows} onNeedMore={() => { if (w.hasMore && !w.loading) w.more(); }} />
            {w.hasMore ? <div ref={sentinel} aria-hidden="true" data-testid="more-sentinel" /> : null}
            {w.loading && w.data ? <p className="lk-f3 lk-sm" role="status">Loading</p> : null}
            {w.data && !w.hasMore && w.data.total > 0 ? <p className="lk-pad lk-f3 lk-sm">{countText(w.data.total)} in all</p> : null}
          </div>
          {openItem && !phone ? <WorkPanel i={openItem} onClose={() => put({ open: null }, true)} /> : null}
        </>
      )}
      {saving ? <SaveView query={{ state: tab, ...Object.fromEntries(Object.entries(query).filter(([k]) => (LOOK_KEYS as readonly string[]).includes(k) || k === "sort" || k === "dir" || k === "cols")) }} onClose={(ok) => { setSaving(false); if (ok) { loadViews(); pulse(); } }} /> : null}
    </>
  );
}

const EMPTY: Record<Exclude<Tab, "recurring">, string> = {
  all: "No work recorded yet", queued: "Nothing is queued", running: "Nothing is running right now", needs: "Nothing waits on a person", ready: "Nothing is ready to merge", delivered: "Nothing is merged yet", history: "Nothing is closed",
};

/** The open row: from the rows loaded, else read by its id, so a linked address opens whatever page it was on. */
function useOpenItem(id: string | null, rows: readonly WorkItem[]): WorkItem | null {
  const found = id ? rows.find((r) => r.id === id) ?? null : null, [read, setRead] = useState<WorkItem | null>(null);
  useEffect(() => {
    if (!id || found) { setRead(null); return; }
    let live = true;
    getWorkItem(id).then((r) => { if (live) setRead(r.work); }, () => { if (live) setRead(null); });
    return () => { live = false; };
  }, [id, found]);
  return found ?? (read && read.id === id ? read : null);
}

/** Why Loki or the Hub started this work, when the server says so. Read here until UI/api.ts has the field. */
const startedOf = (i: { latest: object }): { self: boolean; say: string } | null => (i.latest as { started?: { self: boolean; say: string } | null }).started ?? null;

/** The panel of one piece of work: what it came to, what to do now and the promises still open, the facts, and where the full page is. */
function WorkPanel({ i, onClose }: { i: WorkItem; onClose: () => void }) {
  const s = workState(i), l = i.lines, over = s === "merged" || s === "closed";
  const result = l ? resultSay(l) : i.reason ?? "";
  const todo = i.waiting?.why ?? (l && s !== "merged" && s !== "closed" ? l.next : "");
  const pr = i.pr?.url;
  return (
    <SidePanel held title={<StateMark state={piece(s)} />} full={workHref(i)} onClose={onClose}
      foot={<><Button href={workHref(i)}>Open the full page</Button>{pr ? <Button icon="ext" href={pr} target="_blank" rel="noopener noreferrer">Open the pull request</Button> : null}</>}>
      <div><h3 className="lk-say lk-long">{titleOf(i)}</h3><p className="lk-facts">{proofOf(i, over)}{i.goal_id ? <Tag>Long goal</Tag> : null}{i.latest.job ? <Tag>Recurring</Tag> : null}{startedOf(i)?.self ? <Tag>Started by Loki</Tag> : null}{i.risk === "high" ? <Tag icon="alert" tone="bad">High risk</Tag> : null}</p></div>
      {startedOf(i) ? <p className="lk-long">{startedOf(i)!.say}</p> : null}
      {result ? <section className="lk-field"><h3 className="lk-label">Result</h3><p>{result}</p></section> : null}
      {todo ? <section className="lk-field"><h3 className="lk-label">What to do now</h3><p>{todo}</p></section> : null}
      {l && l.left_items.length > 0 ? <section className="lk-field"><h3 className="lk-label">Promises</h3><PromiseList items={l.left_items.map((p) => ({ text: p.what, state: "not" as const }))} /></section> : null}
      {i.ack ? <Note tone="ok" icon="check">Marked as seen by {i.ack.by}.</Note> : null}
      <FactList items={[
        ["Repository", shortRepo(i.origin_repo)], ["Asked by", i.asked_by ?? ""], ["Updated", <Time key="u" at={i.updated_at} />], ["Started", <Time key="s" at={i.started_at ?? i.latest.started_at} />],
        ["Took", durText(i.latest.elapsed_s)], ["Cost", <Money key="c" usd={i.cost_usd_total} />], ["Attempts", i.attempts > 1 ? String(i.attempts) : ""], ["Model", i.latest.model ?? ""],
      ]} />
    </SidePanel>
  );
}

/** Saves the address of this view under a name, for the person or for the whole organisation. */
function SaveView({ query, onClose }: { query: Record<string, string>; onClose: (saved: boolean) => void }) {
  const [name, setName] = useState(""), [shared, setShared] = useState(false), [busy, setBusy] = useState(false), [bad, setBad] = useState("");
  const go = (): void => {
    if (!name.trim()) { setBad("Give the view a name."); return; }
    setBusy(true);
    saveView({ page: "work", name: name.trim(), query, shared }).then(() => { toast({ text: `Saved the view ${name.trim()}` }); onClose(true); }, (e) => { setBad(said(e)); setBusy(false); });
  };
  return (
    <Dialog title="Save this view" slim onClose={() => onClose(false)} foot={<><Button onClick={() => onClose(false)}>Cancel</Button><Button kind="main" busy={busy} onClick={go}>Save view</Button></>}>
      <TextField label="Name" kind="name" autoFocus value={name} error={bad || undefined} onChange={(e) => { setName(e.target.value); setBad(""); }} onKeyDown={(e) => { if (e.key === "Enter") go(); }} />
      <Checkbox label="Show it to everyone in the organisation" checked={shared} onChange={setShared} />
    </Dialog>
  );
}
