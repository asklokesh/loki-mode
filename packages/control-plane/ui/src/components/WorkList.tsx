// The list pane: a heading, a search box and label filters, and one row per piece of work with its earlier attempts folded under it. Rows are links to #run/<source>/<run>.
import type { RunRow } from "../api";
import { href } from "../lib/router";
import { useState } from "react";
import { ago, chipText, groupRuns, LIST_FILTERS, matchesFilter, money, prKind, repoName, runKey, runTitle, tone, type ListFilter, type PrView, type Tone, type WorkGroup } from "../lib/model";
import { Icon, type IconId } from "./Icon";

const GLYPH: Record<Tone, IconId | null> = { ok: "done", bad: "x", warn: "pause", idle: "done", run: null };
export const Dot = ({ t }: { t: Tone }) => <span className={`st ${t}`}>{GLYPH[t] ? <Icon id={GLYPH[t]!} /> : null}</span>;
export const Chip = ({ r }: { r: RunRow }) => <span className={`chip ${tone(r)}`}>{chipText(r)}</span>;

const sourceOf = (r: RunRow): string => r.issue_ref ?? (r.task_source ?? "brief");
const PR_WORDS = { merged: "PR merged", open: "PR open", closed: "PR closed", checking: "PR checking", unknown: "PR state unknown", none: "" } as const;

export function WorkList({ title, sub, rows, selected, filter, onClearFilter, empty, more, onMore, prs }: {
  title: string; sub: string; rows: RunRow[]; selected: string | null; filter: string | null; onClearFilter: () => void; empty: string; more: number; onMore: () => void;
  /** Delivered view only: the pull request state read from GitHub, shown on each row that has a PR link. */
  prs?: PrView | null;
}) {
  const [f, setF] = useState<ListFilter>("all");
  const [q, setQ] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const hit = rows.filter((r) => matchesFilter(r, f, q));
  const groups = groupRuns(hit);
  const line = (r: RunRow, extra: React.ReactNode = null, sub = false) => (
    <a key={runKey(r)} className={`row${sub ? " sub" : ""}`} href={href.run(r.source_id, r.run_id)} aria-selected={selected === runKey(r)} data-run={runKey(r)}>
      <span className="ic"><Dot t={tone(r)} /></span>
      <span className="t">{sub ? `Attempt from ${ago(r.started_at ?? r.last_event_at)}` : runTitle(r)}</span>
      <span className="r"><Chip r={r} /><small>{money(r)}</small></span>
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
      <div className="lh">
        <h1>{title}</h1>
        <p>{sub}</p>
        <input className="lfind" type="search" placeholder="Search work" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search work" />
        <div className="lchips" role="group" aria-label="Filter by label">
          {LIST_FILTERS.map(([k, label]) => <button key={k} className="lchip" aria-pressed={f === k} onClick={() => setF(k)}>{label}</button>)}
        </div>
        {filter ? <div className="filter">Repository: {filter}<button className="iconbtn" style={{ width: 22, height: 22 }} onClick={onClearFilter} aria-label="Clear repository filter"><Icon id="x" /></button></div> : null}
      </div>
      {rows.length === 0 ? <div className="empty">{empty}</div> : groups.length === 0 ? <div className="empty">Nothing matches. Clear the search or pick All.</div> : groups.map(group)}
      {more > 0 ? <button className="more" onClick={onMore}>Show {more} more</button> : null}
    </section>
  );
}
