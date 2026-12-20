// The list pane. On a Control Plane that serves GET /v1/work it shows one row per piece of work (title, label, issue, attempts, total spend and
// the one-line ask), with the search, the repository filter and the rows that are not work all asked of the server. On an older Control Plane
// (the route answers 404) it shows the per-run list built from the rows App loaded, as before. A work row links to #work/<change_id> (its latest
// attempt in full), an earlier attempt and an older server's row to #run/<source>/<run>: App's
// keyboard handler steps J and K or the arrows over `.list a.row` by aria-current, and Enter follows the focused link.
import type { RunRow, WorkItem } from "../api";
import { href, setQuery, useRoute, withQuery } from "../lib/router";
import { goalRowsShown, goalTitle, goalWaitLine, heldByGoal, type GoalRow } from "../lib/model";
import { FilterBar, filterValues, sinceOptions, type FilterSpec } from "./FilterBar";
import { useEffect, useMemo, useState } from "react";
import { inFolder, useWork } from "../lib/data";
import {
  ago, attemptsText, workHref, bucketOfTitle, chipText, groupRuns, hiddenText, LIST_FILTERS, matchesFilter, money, prKind, unpricedWhy, repoName, rowsSignature, runKey, runTitle, tone,
  workBucketSeen, workChipClass, workInRepo, workLabelText, workMatches, workMoney, workReason, workSub, workTone, WORK_FILTERS, type ListFilter, type PrView, type Tone, type WorkFilter, type WorkGroup,
} from "../lib/model";
import { Icon, type IconId } from "./Icon";

const GLYPH: Record<Tone, IconId | null> = { ok: "done", bad: "x", warn: "pause", idle: "done", run: null };
export const Dot = ({ t }: { t: Tone }) => <span className={`st ${t}`}>{GLYPH[t] ? <Icon id={GLYPH[t]!} /> : null}</span>;
export const Chip = ({ r }: { r: RunRow }) => <span className={chipText(r) === "READY FOR REVIEW" ? "chip c-rev" : `chip ${tone(r)}`}>{chipText(r)}</span>; // the same violet as WorkChip
/** A piece of work's label as the server wrote it. */
export const WorkChip = ({ label }: { label: string }) => <span className={workChipClass(label)}>{workLabelText(label) || "NO LABEL"}</span>;

/** The status dot for a work label: READY FOR REVIEW waits on a person, so it takes the neutral dot, never the warning one (the chip carries its colour). */
const dotTone = (label: string): Tone => { const t = workTone(label); return t === "rev" ? "idle" : t; };
const sourceOf = (r: RunRow): string => r.issue_ref ?? (r.task_source ?? "brief");
const PR_WORDS = { merged: "PR merged", open: "PR open", closed: "PR closed", checking: "PR checking", unknown: "PR state unknown", none: "" } as const;
const EMPTY: Record<"needs" | "running" | "delivered" | "all", string> = {
  needs: "Nothing is waiting on you.",
  running: "Nothing is running right now.",
  delivered: "Nothing delivered yet.",
  all: "No work recorded yet. New work starts from the button at the top.",
};
const SHOW = 200;

type Props = {
  title: string; sub: string; rows: RunRow[]; selected: string | null; filter: string | null; onClearFilter: () => void; empty: string; more: number; onMore: () => void;
  /** Delivered view only: the pull request state read from GitHub, shown on each row that has a PR link. */
  prs?: PrView | null;
  /** The list to ask GET /v1/work for. Absent: read from the title App passes (one of the VIEWS titles). */
  bucket?: "needs" | "running" | "delivered" | "all";
  /** Changes whenever the runs change (App's event-stream tick). Absent: a signature of the rows App passes. */
  tick?: number;
  /** The work page open now (#work/<id>): the row whose change id or item id it names is marked selected. */
  selectedWork?: string | null;
  /** Runs the person marked seen (App's useSeen): a Needs you item whose latest run is in it shows under Delivered instead. */
  seen?: ReadonlySet<string>;
  /** Source id to folder name, for work that names no repository (App's useData). */
  folders?: Readonly<Record<string, string>>;
  /** The goals this machine holds (lib/data.ts useGoals): those that wait on a person are listed first in Needs you, as rows that open the goal. */
  goals?: readonly GoalRow[];
};

/** The long goals that wait on a person, as the first rows of Needs you: those the search words and the repository pick leave in (goalRowsShown). Nothing when there are none. */
export function GoalRows({ goals, selected = null, q = "", repo = null }: { goals: readonly GoalRow[] | undefined; selected?: string | null; q?: string; repo?: string | null }) {
  const rows = goalRowsShown(goals, q, repo);
  if (rows.length === 0) return null;
  const twice = (g: GoalRow): boolean => rows.some((x) => x.program_id === g.program_id && x.repo !== g.repo);
  return <>{rows.map((g) => (
    <a key={`${g.program_id} ${g.repo ?? ""}`} className="row" href={withQuery(href.goal(g.program_id), twice(g) && g.repo ? { repo: g.repo } : {})} aria-current={selected === g.program_id ? "true" : undefined} data-goal={g.program_id}>
      <span className="ic"><Dot t="warn" /></span>
      <span className="t">{goalTitle(g.goal)}</span>
      <span className="r"><span className="chip warn">LONG GOAL</span></span>
      <span className="m" style={{ whiteSpace: "normal" }}>{g.origin ?? g.repo ? `${g.origin ?? g.repo} · ` : ""}{goalWaitLine(g)}</span>
    </a>
  ))}</>;
}

/** RELEASE C: the work list's filters, with choices from the runs on screen (a picked value stays listed): repository, runner, person, model, since. Pure. */
export function workSpecs(rows: readonly RunRow[], now = Date.now()): FilterSpec[] {
  const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))].sort();
  const runners = new Map<string, string>(); for (const r of rows) if (r.runner?.id) runners.set(r.runner.id, r.runner.name || r.runner.id);
  return [
    { key: "repo", label: "Repository", options: uniq(rows.map((r) => r.origin_repo)).map((v) => ({ value: v, label: v })) },
    { key: "runner", label: "Runner", options: [...runners].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label })) },
    { key: "actor", label: "Person", options: uniq(rows.map((r) => r.actor)).map((v) => ({ value: v, label: v })) },
    { key: "model", label: "Model", options: uniq(rows.map((r) => r.model)).map((v) => ({ value: v, label: v })) },
    { key: "since", label: "Since", options: sinceOptions(now) },
  ];
}

export function WorkList(p: Props) {
  const b = p.bucket ?? bucketOfTitle(p.title);
  const route = useRoute(), specs = useMemo(() => workSpecs(p.rows), [p.rows]), fv = filterValues(specs, route.query);
  const [q, setQ] = useState("");
  const [sent, setSent] = useState("");
  const [hidden, setHidden] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSent(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const sig = useMemo(() => p.tick ?? rowsSignature(p.rows), [p.tick, p.rows]);
  // The route matches a repository by its full origin name (owner/name). A short name (a checkout folder) is matched here instead, the way App
  // matches the runs: the name itself or any owner's repository of that name.
  // "Mark as seen" moves work between Needs you and Delivered on this side only, so those two lists ask for every bucket and pick their own rows.
  const ask = (b === "needs" || b === "delivered") && p.seen && p.seen.size > 0 ? "all" : b ?? "all";
  const w = useWork({ bucket: ask, repo: fv.repo ?? (p.filter && p.filter.includes("/") ? p.filter : null), q: sent, include_hidden: hidden, runner: fv.runner, actor: fv.actor, model: fv.model, since: fv.since }, sig, b !== null);
  if (b === null || !w.served) return <RunList {...p} />;
  const gf = { on: !fv.runner && !fv.actor && !fv.model && !fv.since, repo: fv.repo ?? null };
  return <Work {...p} gf={gf} bucket={b} q={q} setQ={setQ} hidden={hidden} setHidden={setHidden} w={w} bar={<details className="ffold"><summary>{Object.keys(fv).length ? `Filters: ${Object.keys(fv).length} set` : "Filters"}</summary><FilterBar specs={specs} values={fv} onChange={setQuery} /></details>} />;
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

function Work({ title, sub, selected, selectedWork = null, filter, onClearFilter, prs, bucket, q, setQ, hidden, setHidden, w, seen, folders = {}, bar = null, goals, gf = { on: true, repo: null } }: Props & {
  gf?: { on: boolean; repo: string | null };
  bucket: "needs" | "running" | "delivered" | "all"; q: string; setQ: (s: string) => void; hidden: boolean; setHidden: (b: boolean) => void; w: ReturnType<typeof useWork>; bar?: React.ReactNode;
}) {
  const [f, setF] = useState<WorkFilter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const [shown, setShown] = useState(SHOW);
  useEffect(() => { setF("all"); setShown(SHOW); }, [bucket, filter]);
  const short = filter && !filter.includes("/") ? filter : null;
  const none = useMemo(() => new Set<string>(), []), marked = seen ?? none;
  const all = (w.data?.work ?? []).map((i) => inFolder(i, i.latest.source_id, folders)).filter((i) => (!short || workInRepo(i, short)) && (bucket === "all" || workBucketSeen(i, marked) === bucket) && !(bucket === "needs" && heldByGoal(i.change_id, goals)));
  const extra = w.data as { truncated?: unknown; considered?: unknown } | null, truncated = extra?.truncated === true;
  const considered = typeof extra?.considered === "number" ? extra.considered : null;
  const items = all.filter((i) => workMatches(i.label, f));
  const runs = items.reduce((n, i) => n + i.attempts, 0);
  const pills = bucket !== "running";
  const searching = q.trim() !== "" || f !== "all";
  const goalsShown = bucket === "needs" && f === "all" && gf.on ? goalRowsShown(goals, q, gf.repo) : [];
  const line = w.data ? workSub(items.length, runs, sub, goalsShown.length) : w.loading ? "Loading" : sub;
  const key = (s: { source_id: string; run_id: string }): string => `${s.source_id}/${s.run_id}`;

  const row = (i: WorkItem) => {
    const lk = key(i.latest), earlier = i.runs.filter((r) => key(r) !== lk);
    const open = openId === i.id || earlier.some((r) => key(r) === selected);
    const t = workTone(i.label), pk = prs !== undefined && i.latest.pr_url ? prKind({ pr_url: i.latest.pr_url }, prs ?? null) : "none";
    const where = i.issue_ref ?? (i.origin_repo ?? i.folder ? `${i.origin_repo ?? i.folder} · brief` : "brief");
    return (
      <div key={i.id} className="wg">
        <a className="row" href={workHref(i)} aria-current={selected === lk || (!!selectedWork && (selectedWork === i.change_id || selectedWork === i.id)) ? "true" : undefined} data-run={lk}>
          <span className="ic"><Dot t={dotTone(i.label)} /></span>
          <span className="t">{i.title || i.issue_ref || i.latest.run_id}</span>
          <span className="r"><WorkChip label={i.label} /><small>{workMoney(i.cost_usd_total)}</small></span>
          <span className="m">
            {where} · {attemptsText(i.attempts)}{t === "run" && i.latest.current_stage ? ` · ${i.latest.current_stage.replace(/_/g, " ")}` : ""} · {ago(i.latest.started_at)}
            {pk !== "none" ? <> · <span className={`prmark ${pk}`}>{PR_WORDS[pk]}</span></> : null}
          </span>
          {workReason(i) ? <span className="m" style={{ gridColumn: "2/-1", whiteSpace: "normal", color: "var(--fg2)", fontSize: 13, marginTop: 4 }}>{workReason(i)}</span> : null}
        </a>
        {earlier.length > 0 ? <button className="attempts" aria-expanded={open} onClick={() => setOpenId(open ? null : i.id)}>{open ? "Hide" : "Show"} {earlier.length} earlier attempt{earlier.length === 1 ? "" : "s"}</button> : null}
        {open ? earlier.map((r) => (
          <a key={key(r)} className="row sub" href={href.run(r.source_id, r.run_id)} aria-current={selected === key(r) ? "true" : undefined} data-run={key(r)}>
            <span className="ic"><Dot t={dotTone(r.label)} /></span>
            <span className="t">Attempt from {ago(r.started_at) || "an unknown time"}</span>
            <span className="r"><WorkChip label={r.label} /><small>{typeof r.cost_usd === "number" ? `$${r.cost_usd.toFixed(2)}` : "unpriced"}</small></span>
            <span className="m">{r.run_id}</span>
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
  else if (all.length === 0 && goalsShown.length > 0) body = null; // the waiting goals above are what is waiting
  else if (all.length === 0) body = <div className="empty">{q.trim() ? "Nothing matches this search." : filter ? `Nothing here for ${filter}.` : EMPTY[bucket]}</div>;
  else if (items.length === 0) body = <div className="empty">Nothing here has this label. Pick All to see the rest.</div>;
  else body = items.slice(0, shown).map(row);

  return (
    <section className="list" aria-label="Work" aria-busy={w.loading}>
      <Header title={title} sub={line} q={q} setQ={setQ} filter={filter} onClearFilter={onClearFilter}>
        {bar}
        {pills && all.length > 0 ? (
          <div className="filters" role="group" aria-label="Filter by label">
            {WORK_FILTERS.map(([k, label]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{label}</button>)}
          </div>
        ) : null}
      </Header>
      {w.error && w.data ? <div className="err" role="alert">Could not refresh: {w.error} <button className="btn" onClick={w.retry}>Try again</button></div> : null}
      {goalsShown.length > 0 ? <GoalRows goals={goals} q={q} repo={gf.repo} /> : null}
      {body}
      {truncated ? <p className="msg" style={{ padding: "0 16px" }}>{`Only the newest ${considered ?? ""} runs were read, so older work is not in this list.`.replace("  ", " ")}</p> : null}
      {items.length > shown ? <button className="more" onClick={() => setShown((n) => n + SHOW)}>Show {items.length - shown} more</button> : null}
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

/** The per-run list: what an older Control Plane (no GET /v1/work) shows, built from the rows App loaded. Earlier attempts fold under the latest. */
function RunList({ title, sub, rows, selected, filter, onClearFilter, empty, more, onMore, prs, goals }: Props) {
  const [f, setF] = useState<ListFilter>("all");
  const [q, setQ] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const hit = rows.filter((r) => matchesFilter(r, f, q));
  const groups = groupRuns(hit);
  const goalsShown = bucketOfTitle(title) === "needs" && f === "all" ? goalRowsShown(goals, q) : [];
  const line = (r: RunRow, extra: React.ReactNode = null, sub = false) => (
    <a key={runKey(r)} className={`row${sub ? " sub" : ""}`} href={href.run(r.source_id, r.run_id)} aria-current={selected === runKey(r) ? "true" : undefined} data-run={runKey(r)}>
      <span className="ic"><Dot t={tone(r)} /></span>
      <span className="t">{sub ? `Attempt from ${ago(r.started_at ?? r.last_event_at)}` : runTitle(r)}</span>
      <span className="r"><Chip r={r} /><small title={unpricedWhy(r) ?? undefined}>{money(r)}</small></span>
      <span className="s">{sub ? r.run_id : <>{repoName(r)} · {sourceOf(r)} · {ago(r.started_at ?? r.last_event_at)}</>}{prs !== undefined && r.pr_url ? <> · <span className={`prmark ${prKind(r, prs)}`}>{PR_WORDS[prKind(r, prs)]}</span></> : null}{extra}</span>
    </a>
  );
  const group = (g: WorkGroup) => {
    const open = openKey === g.key || g.earlier.some((r) => runKey(r) === selected);
    return (
      <div key={g.key} className="wg">
        {line(g.latest)}
        {g.earlier.length > 0 ? <button className="attempts" aria-expanded={open} onClick={() => setOpenKey(open ? null : g.key)}>{open ? "Hide" : "Show"} {g.earlier.length} earlier attempt{g.earlier.length === 1 ? "" : "s"}</button> : null}
        {open ? g.earlier.map((r) => line(r, null, true)) : null}
      </div>
    );
  };
  return (
    <section className="list" aria-label="Work">
      <Header title={title} sub={sub} q={q} setQ={setQ} filter={filter} onClearFilter={onClearFilter}>
        <div className="lchips" role="group" aria-label="Filter by label">
          {LIST_FILTERS.map(([k, label]) => <button key={k} className="lchip" aria-pressed={f === k} onClick={() => setF(k)}>{label}</button>)}
        </div>
      </Header>
      {goalsShown.length > 0 ? <GoalRows goals={goals} q={q} /> : null}
      {rows.length === 0 ? (goalsShown.length > 0 ? null : <div className="empty">{empty}</div>) : groups.length === 0 ? <div className="empty">Nothing matches. Clear the search or pick All.</div> : groups.map(group)}
      {more > 0 ? <button className="more" onClick={onMore}>Show {more} more</button> : null}
    </section>
  );
}
