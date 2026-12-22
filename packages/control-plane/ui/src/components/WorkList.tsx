// The list pane: one row per piece of work (title, label, issue, attempts, total spend and the one-line ask). Which list a piece of work is on, how many there are,
// what the filters offer and which goals stand for their parts is the server's answer (GET /v1/work); this file only draws it, a page of rows at a time.
// A work row links to #work/<change_id> (its latest attempt in full), an earlier attempt to #run/<source>/<run>: App's keyboard handler steps j and k
// over `.list a.row` by aria-current, and Enter follows the focused link.
import type { RunRow, WorkItem } from "../api";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { goalLine, goalTitle, type GoalRow, type ListView } from "../lib/model";
import { choicesOf, FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { useEffect, useRef, useState } from "react";
import { inFolder, readGoals, useWork, WORK_PAGE, type GoalsState } from "../lib/data";
import { NOT_HERE } from "./Goals";
import {
  ago, attemptsText, workHref, builtBy, chipText, hiddenText, holdCause, prWords, tone, workChipClass, untitled, workLabelText, workMoney, workReason, workSub, workTitle, workTone, WORK_FILTERS, type Tone, type WorkFilter,
} from "../lib/model";
import { Icon, type IconId } from "./Icon";

const GLYPH: Record<Tone, IconId | null> = { ok: "done", bad: "x", warn: "pause", idle: "done", run: null };
export const Dot = ({ t }: { t: Tone }) => <span className={`st ${t}`}>{GLYPH[t] ? <Icon id={GLYPH[t]!} /> : null}</span>;
export const Chip = ({ r }: { r: RunRow }) => <span className={chipText(r) === "TESTED" ? "chip c-rev" : `chip ${tone(r)}`}>{chipText(r)}</span>; // the same violet as WorkChip
/** A piece of work's label as the server wrote it. */
export const WorkChip = ({ label }: { label: string }) => <span className={workChipClass(label)}>{workLabelText(label) || "NO LABEL"}</span>;

/** The status dot for a work label: TESTED waits on a person, so it takes the neutral dot, never the warning one (the chip carries its colour). */
const dotTone = (label: string): Tone => { const t = workTone(label); return t === "rev" ? "idle" : t; };
const EMPTY: Record<ListView, string> = {
  needs: "Nothing is waiting on you.",
  running: "Nothing is running right now.",
  delivered: "Nothing delivered yet.",
  history: "Nothing failed, was stopped or was closed.",
  all: "No work recorded yet. New work starts from the button at the top.",
};
const GOAL_TONE: Record<WorkItem["bucket"], Tone> = { needs: "warn", running: "run", delivered: "idle", history: "idle" };

type Props = {
  title: string; sub: string; selected: string | null; filter: string | null; onClearFilter: () => void;
  /** The list to show. */
  bucket: ListView;
  /** Changes whenever the runs or the goals change (App's event-stream tick and the goals' last read). */
  tick: unknown;
  /** The work page open now (#work/<id>): the row whose change id or item id it names is marked selected. */
  selectedWork?: string | null;
  /** The goal page open now (#goal/<id>): its row is marked selected. */
  selectedGoal?: string | null;
  /** Source id to folder name, for work that names no repository (App's useData). */
  folders?: Readonly<Record<string, string>>;
  /** How the read of the goals went: what could not be read is said above the rows, so a goal that waits on a person is never missing without a word. */
  goalsState?: GoalsState;
};

/** The sentences for goals that could not be read: another machine, a failed read (with Try again), and each folder that was skipped. Nothing when all was read. */
export function GoalsNotes({ g }: { g: GoalsState | undefined }) {
  if (!g || !g.served) return null;
  if (!g.here) return <p className="msg" role="status">{NOT_HERE}</p>;
  return <>
    {g.error ? <div className="err" role="alert">Could not read the long goals: {g.error} <button className="btn" onClick={() => readGoals(true)}>Try again</button></div> : null}
    {(g.data?.skipped ?? []).map((k) => <div key={k.repo} className="note warn" role="status">Could not read the goals in {k.repo}. {k.why}</div>)}
  </>;
}

/** The long goals the server put on this list, as its first rows. Each opens the goal's page. Nothing when there are none. */
export function GoalRows({ goals, selected = null }: { goals: readonly GoalRow[] | undefined; selected?: string | null }) {
  const rows = goals ?? [], twice = (g: GoalRow): boolean => rows.some((x) => x.program_id === g.program_id && x.repo !== g.repo);
  return <>{rows.map((g) => (
    <a key={`${g.program_id} ${g.repo ?? ""}`} className="row" href={withQuery(href.goal(g.program_id), twice(g) && g.repo ? { repo: g.repo } : {})} aria-current={selected === g.program_id ? "true" : undefined} data-goal={g.program_id}>
      <span className="ic"><Dot t={GOAL_TONE[g.bucket]} /></span>
      <span className="t">{goalTitle(g.goal)}</span>
      <span className="r"><span className={`chip ${GOAL_TONE[g.bucket]}`}>LONG GOAL</span></span>
      <span className="m" style={{ whiteSpace: "normal" }}>{g.origin ?? g.repo ? `${g.origin ?? g.repo} · ` : ""}{goalLine(g)}</span>
    </a>
  ))}</>;
}

export function WorkList(p: Props) {
  const route = useRoute(), keys = ["repo", "runner", "actor", "model", "since"] as const;
  const fv = filterValues(viewSpecs(choicesOf(undefined), keys), route.query); // which values count as filters does not depend on what the server offers
  const [q, setQ] = useState("");
  const [sent, setSent] = useState("");
  const [hidden, setHidden] = useState(false);
  const [f, setF] = useState<WorkFilter>("all");
  const [want, setWant] = useState(WORK_PAGE);
  useEffect(() => { const t = setTimeout(() => setSent(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  useEffect(() => { setF("all"); }, [p.bucket, p.filter]);
  const fk = JSON.stringify(fv);
  useEffect(() => { setWant(WORK_PAGE); }, [p.bucket, p.filter, f, fk, sent]);
  const w = useWork({ bucket: p.bucket, repo: fv.repo ?? p.filter, q: sent, include_hidden: hidden, label: f === "all" ? undefined : f, runner: fv.runner, actor: fv.actor, model: fv.model, since: fv.since }, p.tick, want);
  const facets = useRef(w.data?.facets); if (w.data?.facets) facets.current = w.data.facets; // the choices stay while another list loads
  const specs = viewSpecs(choicesOf(facets.current), keys);
  return <Work {...p} {...{ q, setQ, hidden, setHidden, f, setF, w }} onMore={() => setWant((n) => n + WORK_PAGE)} bar={<details className="ffold"><summary>{Object.keys(fv).length ? `Filters: ${Object.keys(fv).length} set` : "Filters"}</summary><FilterBar specs={specs} values={fv} onChange={setQuery} /></details>} />;
}

function Header({ title, sub, q, setQ, filter, onClearFilter, children }: { title: string; sub: string; q: string; setQ: (s: string) => void; filter: string | null; onClearFilter: () => void; children?: React.ReactNode }) {
  return (
    <div className="lh">
      <h1>{title}</h1>
      <p>{sub}</p>
      <input className="lfind" type="search" placeholder="Search work, repositories, issues" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search work" />
      {children}
      {filter ? <div className="filter">Repository: {filter}<button className="iconbtn" style={{ width: 32, height: 32 }} onClick={onClearFilter} aria-label="Clear repository filter"><Icon id="x" /></button></div> : null}
    </div>
  );
}

/** The list as drawn, pure in its props: w is the server's answer. */
export function Work({ title, sub, selected, selectedWork = null, selectedGoal = null, filter, onClearFilter, bucket, q, setQ, hidden, setHidden, f, setF, w, folders = {}, bar = null, goalsState, onMore }: Props & {
  q: string; setQ: (s: string) => void; hidden: boolean; setHidden: (b: boolean) => void; f: WorkFilter; setF: (f: WorkFilter) => void; w: ReturnType<typeof useWork>; bar?: React.ReactNode; onMore: () => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const items = (w.data?.work ?? []).map((i) => inFolder(i, i.latest.source_id, folders)), goals = w.data?.goals ?? [];
  const total = w.data?.total ?? 0, searching = q.trim() !== "" || f !== "all";
  const line = w.data ? workSub(total, w.data.runs ?? total, searching ? "Nothing found." : sub, goals.length) : w.loading ? "Loading" : sub;
  const key = (s: { source_id: string; run_id: string }): string => `${s.source_id}/${s.run_id}`;

  const row = (i: WorkItem) => {
    const lk = key(i.latest), earlier = i.runs.filter((r) => key(r) !== lk);
    const open = openId === i.id || earlier.some((r) => key(r) === selected);
    const t = workTone(i.label), pr = prWords(i.pr), why = workReason(i) ?? (bucket === "needs" ? i.waiting?.why : null) ?? (holdCause(i.label, null) || null);
    const where = i.issue_ref ?? (i.origin_repo ?? i.folder ? `${i.origin_repo ?? i.folder} · brief` : "brief");
    return (
      <div key={i.id} className="wg">
        <a className="row" href={workHref(i)} aria-current={selected === lk || (!!selectedWork && (selectedWork === i.change_id || selectedWork === i.id)) ? "true" : undefined} data-run={lk}>
          <span className="ic"><Dot t={dotTone(i.label)} /></span>
          <span className="t">{workTitle(i)}</span>
          <span className="r"><WorkChip label={i.label} /><small>{workMoney(i.cost_usd_total)}</small></span>
          <span className="m">
            {where} · {attemptsText(i.attempts)}{t === "run" && i.latest.current_stage ? ` · ${i.latest.current_stage.replace(/_/g, " ")}` : ""} · {ago(i.latest.started_at)} · {builtBy(i.latest)}
            {pr ? <> · <span className={`prmark ${i.pr?.state ?? "unknown"}`}>{pr}</span></> : null}{i.ack ? ` · marked as seen by ${i.ack.by}` : ""}{untitled(i) ? ` · ${i.latest.run_id}` : ""}
          </span>
          {why ? <span className="m" style={{ gridColumn: "2/-1", whiteSpace: "normal", color: "var(--fg2)", fontSize: 13, marginTop: 4 }}>{why}</span> : null}
        </a>
        {earlier.length > 0 ? <button className="attempts" aria-expanded={open} onClick={() => setOpenId(open ? null : i.id)}>{open ? "Hide" : "Show"} {earlier.length} earlier attempt{earlier.length === 1 ? "" : "s"}</button> : null}
        {open ? earlier.map((r) => (
          <a key={key(r)} className="row sub" href={href.run(r.source_id, r.run_id)} aria-current={selected === key(r) ? "true" : undefined} data-run={key(r)}>
            <span className="ic"><Dot t={dotTone(r.label)} /></span>
            <span className="t">Attempt from {ago(r.started_at) || "an unknown time"}</span>
            <span className="r"><WorkChip label={r.label} /><small>{typeof r.cost_usd === "number" ? `$${r.cost_usd.toFixed(2)}` : "unpriced"}</small></span>
            <span className="m">{r.run_id} · {builtBy(r)}</span>
          </a>
        )) : null}
      </div>
    );
  };

  const hid = w.data?.hidden;
  const ex = (hid?.examples ?? []).slice(0, 2);
  let body: React.ReactNode;
  if (w.error && !w.data) body = <div className="err" role="alert">{w.error} <button className="btn" onClick={w.retry}>Try again</button></div>;
  else if (!w.data) body = <div className="empty" aria-busy="true">Loading</div>;
  else if (items.length === 0 && goals.length > 0) body = null; // the waiting goals above are what is waiting
  else if (items.length === 0) body = <div className="empty">{f !== "all" ? "Nothing here has this label. Pick All to see the rest." : q.trim() ? "Nothing matches this search." : filter ? `Nothing here for ${filter}.` : EMPTY[bucket]}</div>;
  else body = items.map(row);

  return (
    <section className="list" aria-label="Work" aria-busy={w.loading}>
      <Header title={title} sub={line} q={q} setQ={setQ} filter={filter} onClearFilter={onClearFilter}>
        {bucket === "needs" && items.length + goals.length > 0 ? <a className="partof" href={href.hub("needs")}>Answer them on one page</a> : null}
        {bar}
        {bucket !== "running" && (items.length > 0 || f !== "all") ? (
          <div className="filters" role="group" aria-label="Filter by label">
            {WORK_FILTERS.map(([k, label]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{label}</button>)}
          </div>
        ) : null}
      </Header>
      {w.error && w.data ? <div className="err" role="alert">Could not refresh: {w.error} <button className="btn" onClick={w.retry}>Try again</button></div> : null}
      <GoalsNotes g={goalsState} />
      <GoalRows goals={goals} selected={selectedGoal} />
      {body}
      {w.data?.next_cursor && items.length < total ? <button className="more" disabled={w.loading} onClick={onMore}>{w.loading ? "Loading" : `Show ${Math.min(WORK_PAGE, total - items.length)} more of ${total - items.length}`}</button> : null}
      {hid && (hid.count > 0 || hidden) ? (
        <div className="row" style={{ cursor: "default", display: "block" }}>
          <span className="m" style={{ whiteSpace: "normal", display: "block" }}>
            {hiddenText(hid.count, hidden)}
            {!hidden && ex.length > 0 ? <> Commands such as {ex.map((e, n) => <span key={n}>{n > 0 ? ", " : ""}<span className="mono">{e}</span></span>)}, recorded as runs.</> : null}
            {" "}<button className="attempts" style={{ display: "inline", margin: 0 }} aria-pressed={hidden} onClick={() => setHidden(!hidden)}>{hidden ? "Hide them" : "Show"}</button>
          </span>
        </div>
      ) : null}
      {searching && w.loading && w.data ? <p className="msg" aria-live="polite">Searching</p> : null}
    </section>
  );
}
