// Changes (lane E2): one page with two tabs, the leader overview (#overview: GET /v1/changes totals and GET /v1/stats) and the list of Changes
// (#changes: GET /v1/changes), and one Change's page (GET /v1/changes/:id). New file: no view owned Changes; the run page (WorkDetail) owns one run and Spend owns money by week. Read only.
// Each view is a pure component (drawn in tests from props) plus a small loader. Every server string is rendered as text; a pull request is a link
// only through safePrHref.
import { useEffect, useMemo, useState } from "react";
import { getChange, getStats, HttpError, listChanges, type ViewFilter, type ChangeDetail, type ChangeRow, type ChangesResponse, type StatsReport } from "../api";
import {
  accessText, ago, CHANGE_SECTIONS, goalIdOf, goalOfChange, goalTitle, type GoalRow, CHANGE_STATUSES, changeChip, changeCost, changeMatches, changeStatusText, changeTitle, changeTone, factFields,
  money, PERIODS, safePrHref, signedLine, sinceOf, splitFacts, tone, UNSIGNED_KIND, type ChangeSection, type KindFact,
} from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, viewSpecs } from "./FilterBar";
import { useFilterChoices, useGoals } from "../lib/data";
import { Chip, Dot } from "./WorkList";
import { Icon } from "./Icon";
import { EmptyState, Loading, PartOfGoal } from "./Shell";

const PAGE = 50, GROUP_PAGE = 25;
const OWNER_ONLY = "the owner of this Control Plane (its LOKI_CONTROL_TOKEN) only";
type Err = { status: number; code?: string; message?: string };
const errOf = (e: unknown): Err => (e instanceof HttpError ? { status: e.status, code: e.code, message: e.message } : { status: 0, message: (e as Error)?.message });
const ChangeChip = ({ c }: { c: Pick<ChangeRow, "verdict" | "tampered" | "status"> }) => <span className={`chip ${changeTone(c)}`}>{changeChip(c)}</span>;
/** A pull request: a link when its URL is an https pull request, else its text. The link names its host, so a look-alike host is seen before it is followed. */
const PrRef = ({ url, label }: { url: string | null; label: string }) => { const h = safePrHref(url); return h ? <a href={h} target="_blank" rel="noopener noreferrer">{label} on {new URL(h).host}</a> : url ? <span className="clip">{label}: {url.length > 200 ? `${url.slice(0, 200)}...` : url}</span> : null; };

/** The two tabs of the Changes page. Class views: the digit keys open the sections of an open change, never these (App.tsx). */
const Tabs = ({ at }: { at: "overview" | "changes" }) => (
  <nav className="tabs views" aria-label="Changes views">
    <a href={href.view("overview")} aria-current={at === "overview" ? "page" : undefined}>Overview</a>
    <a href={href.view("changes")} aria-current={at === "changes" ? "page" : undefined}>Every change</a>
  </nav>
);
const START = <a className="btn pri" href={href.view("needs")}>Open the work lists</a>;
/** The Changes page of a Hub that has no run: one sentence and one next step, no tabs and no tiles. */
export const ChangesEmpty = () => <section className="page"><div className="dwrap"><EmptyState say="No change yet. One appears here when Loki starts work, with its runs, its decisions and what it cost." next={START} /></div></section>;

// ---------------------------------------------------------------- the list

export interface ListState { status: string; repo: string; q: string; cursors: (string | null)[] }
/** The list pane, pure: filters, a page of Changes and the paging buttons. Rows are links to #change/<id>; j and k step through them. */
export function ChangeList({ page, err, loading, st, set, repos, selected, bar = null, goals }: {
  page: ChangesResponse | null; err: Err | null; loading: boolean; st: ListState; set: (s: ListState) => void; repos: string[]; selected: string | null; bar?: React.ReactNode;
  /** The goals this machine holds, to name a change that is the work of one by its first sentence. */
  goals?: readonly GoalRow[];
}) {
  const at = st.cursors.length - 1, first = Number(st.cursors[at] ?? 0) || 0;
  const rows = (page?.changes ?? []).filter((c) => changeMatches(c, st.q));
  const total = page?.total ?? 0;
  return (
    <section className="list" aria-label="Changes">
      <div className="lh">
        <Tabs at="changes" />
        <p>{loading ? "Loading" : err ? "Not available to this sign-in" : `${total} change${total === 1 ? "" : "s"}: each is one request and every run, decision and deploy made for it`}</p>
        <input className="lfind" type="search" placeholder="Search this page" value={st.q} onChange={(e) => set({ ...st, q: e.target.value })} aria-label="Search the changes on this page" />
        <div className="lchips" role="group" aria-label="Filter by status">
          {CHANGE_STATUSES.map(([k, label]) => <button key={k || "all"} className="lchip" aria-pressed={st.status === k} onClick={() => set({ ...st, status: k, cursors: [null] })}>{label}</button>)}
        </div>
        {repos.length > 0 ? (
          <div className="filter"><label>Repository <select value={st.repo} onChange={(e) => set({ ...st, repo: e.target.value, cursors: [null] })} aria-label="Filter by repository">
            <option value="">All</option>{repos.map((r) => <option key={r} value={r}>{r}</option>)}
          </select></label></div>
        ) : null}
        {bar}
      </div>
      {err ? <div className="err" role="status">{accessText("the list of changes", OWNER_ONLY, err)}</div> : null}
      {!err && !page && loading ? <div style={{ padding: "0 8px" }}><Loading what="Reading the changes" rows={6} /></div> : null}
      {!err && page && page.changes.length === 0 ? <div className="empty">{st.status || st.repo ? "No change matches these filters." : "No change recorded yet. A change appears when a run starts."}</div> : null}
      {!err && page && page.changes.length > 0 && rows.length === 0 ? <div className="empty">Nothing on this page matches. Clear the search, or page on: the search covers this page only.</div> : null}
      {rows.map((c) => (
        <a key={c.change_id} className="row" href={href.change(c.change_id)} aria-current={selected === c.change_id ? "true" : undefined} data-change={c.change_id}>
          <span className="ic"><Dot t={changeTone(c)} /></span>
          <span className="t">{goalOfChange(c.change_id, goals) ? goalTitle(goalOfChange(c.change_id, goals)!.goal) : changeTitle(c)}</span>
          <span className="r"><ChangeChip c={c} /><small>{changeCost(c)}</small></span>
          <span className="s">{goalIdOf(c.change_id) ? "Part of a long goal · " : ""}{c.repo ?? "unknown repository"} · {changeStatusText(c.status)} · {c.run_count} run{c.run_count === 1 ? "" : "s"} · {ago(c.last_seen)}</span>
        </a>
      ))}
      {page && total > 0 ? (
        <div className="acts" style={{ padding: "10px 18px", justifyContent: "space-between", alignItems: "center" }}>
          <small className="hint">{first + 1} to {first + page.changes.length} of {total}</small>
          <span style={{ display: "flex", gap: 8 }}>
            <button className="btn" disabled={at === 0} onClick={() => set({ ...st, cursors: st.cursors.slice(0, -1) })}>Previous</button>
            <button className="btn" disabled={!page.next_cursor} onClick={() => set({ ...st, cursors: [...st.cursors, page.next_cursor] })}>Next</button>
          </span>
        </div>
      ) : null}
    </section>
  );
}

/** Loads one page of Changes for the filters; again when a run finishes (finished changes), never on every stream tick. */
export function useChangePage(st: ListState, finished: number, f: ViewFilter = {}): { page: ChangesResponse | null; err: Err | null; loading: boolean } {
  const [page, setPage] = useState<ChangesResponse | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  const [loading, setLoading] = useState(true);
  const cursor = st.cursors[st.cursors.length - 1] ?? null;
  useEffect(() => {
    let live = true; setLoading(true); setPage(null); // the old filter's rows never sit under the new filter's chip
    listChanges({ status: st.status, repo: st.repo, limit: PAGE, cursor, ...f }).then((p) => { if (live) { setPage(p); setErr(null); } }).catch((e) => { if (live) { setErr(errOf(e)); setPage(null); } }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [st.status, st.repo, cursor, finished, JSON.stringify(f)]); // eslint-disable-line react-hooks/exhaustive-deps
  return { page, err, loading };
}

/** The Changes body: the list pane and the open Change (or a hint), mounted only on #changes, so no other page fetches a Change. */
export function ChangesArea({ st, set, repos, change, finished }: { st: ListState; set: (s: ListState) => void; repos: string[]; change: { id: string; section: ChangeSection } | null; finished: number }) {
  const route = useRoute(), choices = useFilterChoices(), specs = viewSpecs(choices, ["runner", "actor", "model", "since"]), fv = filterValues(specs, route.query); // HUB FILTERS R2
  const p = useChangePage(st, finished, fv), goals = useGoals(finished).data?.programs;
  return (
    <div className="body" id="body">
      <ChangeList page={p.page} err={p.err} loading={p.loading} st={st} set={set} repos={repos} selected={change?.id ?? null} goals={goals} bar={<FilterBar specs={specs} values={fv} onChange={(v) => { set({ ...st, cursors: [null] }); setQuery(v); }} />} />
      {change
        ? <ChangeDetailPane id={change.id} section={change.section} tick={finished} goals={goals} back={<a className="back" href={href.view("changes")}><Icon id="back" />Changes</a>} />
        : <section className="detail" aria-live="polite"><div className="empty" style={{ paddingTop: 120 }}>Pick a change to see its runs, its signed record and what it cost.</div></section>}
    </div>
  );
}

// ---------------------------------------------------------------- one Change

/** The page for one Change, pure in its props. The big picture first; runs, and decisions and deploys, each under their own address. */
export function ChangePage({ c, err, section, back, goals }: { c: ChangeDetail | null; err: Err | null; section: ChangeSection; back: React.ReactNode; goals?: readonly GoalRow[] }) {
  if (!c) return <section className="detail" aria-live="polite"><div className="dwrap">{back}{err ? <div className="err" role="status">{accessText("this change", OWNER_ONLY, err)}</div> : <Loading what="Reading this change" rows={5} />}</div></section>;
  const { signed, unsigned } = splitFacts(c);
  const unsignedN = c.unsigned_decision_count + c.unsigned_approval_count + c.unsigned_deploy_count + c.unsigned_link_count;
  const runs = c.runs ?? [];
  const has: Record<ChangeSection, boolean> = { overview: true, runs: runs.length > 0, record: signed.length + unsigned.length > 0 };
  const shown: ChangeSection = has[section] ? section : "overview";
  const to = (s: ChangeSection): string => href.change(c.change_id, s);
  const signedN = c.decision_count + c.approval_count;
  return (
    <section className="detail" aria-live="polite">
      <div className="dhead">
        <div className="dwrap">
          {back}
          <div className="dh">
            <ChangeChip c={c} />
            <h2>{goalOfChange(c.change_id, goals) ? goalTitle(goalOfChange(c.change_id, goals)!.goal) : changeTitle(c)}</h2>
            <div className="meta">
              <span>{c.repo ?? "unknown repository"}</span><span className="mono">{c.change_id}</span><span>{ago(c.last_seen)}</span>
              <PrRef url={c.pr_url} label={c.pr_state ? `pull request (${c.pr_state.state})` : "pull request"} />
              <PartOfGoal changeId={c.change_id} whole />
            </div>
          </div>
          <nav className="tabs" aria-label="Sections of this change">
            {CHANGE_SECTIONS.filter(([k]) => has[k]).map(([k, label], i) => (
              <a key={k} href={to(k)} aria-current={shown === k ? "page" : undefined} title={`Press ${i + 1}`}>
                {label}{k === "runs" ? <i>{c.run_count}</i> : k === "record" ? <i>{signed.length}</i> : null}
              </a>
            ))}
          </nav>
        </div>
      </div>
      <div className="dwrap dbody">
        {err ? <div className="err">{err.message}</div> : null}
        {c.tampered ? <div className="blk first"><h4>Why this label</h4><div className="find"><span className="k DEFECT">TAMPERED</span><span>A run log of this change was changed after it was sealed. Its label and its record cannot be trusted.</span></div></div> : null}

        {shown === "overview" ? (
          <div className={c.tampered ? "blk" : ""}>
            <div className="tiles">
              <div className="tile"><small>Status</small><b style={{ fontSize: 18 }}>{changeStatusText(c.status)}</b><span>{c.deploy ? `Deploy ${c.deploy.status}${c.deploy.environment ? ` in ${c.deploy.environment}` : ""}` : "No signed deploy"}</span></div>
              <a className="tile" href={to("runs")}><small>Runs</small><b>{c.run_count}</b><span>{c.run_count === 1 ? "one attempt" : "attempts at this request"}</span></a>
              <div className="tile"><small>Cost</small><b>{changeCost(c)}</b><span>{c.cost_usd === null ? (c.total_sessions > 0 ? `${c.measured_sessions} of ${c.total_sessions} sessions priced` : "nothing priced") : (c.total_sessions > 0 ? `${c.total_sessions} session${c.total_sessions === 1 ? "" : "s"}` : "every run priced")}</span></div>
              <a className="tile" href={to("record")}><small>Decisions and approvals</small><b>{signedN}</b><span>{c.decision_count} decision{c.decision_count === 1 ? "" : "s"}, {c.approval_count} approval{c.approval_count === 1 ? "" : "s"}{signedN > 0 ? ", all signed" : " in a signed log"}</span></a>
            </div>
            {unsignedN > 0 ? <p className="note">{unsignedN} more entr{unsignedN === 1 ? "y is" : "ies are"} not part of the signed record and {unsignedN === 1 ? "counts" : "count"} for nothing. <a className="lnk" href={to("record")}>See {unsignedN === 1 ? "it" : "them"}</a>.</p> : null}
            {c.pr_url && !safePrHref(c.pr_url) ? <p className="note">The pull request is recorded as text, not as a link Loki can open.</p> : null}
          </div>
        ) : null}

        {shown === "runs" ? (
          <div className="blk first">
            <h4>Runs <span>{c.runs_truncated ? `the newest ${runs.length} of ${c.run_count}` : `${runs.length}`}</span></h4>
            <div className="lines">
              {runs.map((r) => (
                <div className="ln" key={`${r.source_id}/${r.run_id}`}>
                  <span><Dot t={tone(r)} /></span>
                  <a className="lnk" href={href.run(r.source_id, r.run_id)}>{r.title || r.issue_ref || r.run_id}</a>
                  <span className="ev"><Chip r={r} /> {money(r)}</span>
                  <span className="why">{ago(r.started_at ?? r.last_event_at)} · <span className="mono">{r.run_id}</span></span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {shown === "record" ? (
          <>
            <div className="blk first">
              <h4>Signed record <span>{signed.length} entr{signed.length === 1 ? "y" : "ies"} from signed, untampered run logs</span></h4>
              <FactLines items={signed} signedGroup />
              {signed.length === 0 ? <p className="note">No decision, approval, deploy or link of this change is in a signed run log.</p> : null}
            </div>
            {unsigned.length > 0 ? (
              <details className="grp unsigned">
                <summary><span className="gt">Not part of the signed record</span><span className="gc">{unsigned.length}</span>
                  <span className="gn">These entries are not in a signed, untampered run log. They are listed so nothing is hidden; none counts as a decision, an approval or a deploy.</span></summary>
                <FactLines items={unsigned} signedGroup={false} />
              </details>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

/** Event lines, a page at a time. The signed group words each event; the unsigned group names it as a claim and shows its fields as text, in grey. */
function FactLines({ items, signedGroup }: { items: KindFact[]; signedGroup: boolean }) {
  const [n, setN] = useState(GROUP_PAGE);
  if (items.length === 0) return null;
  return (
    <div className="lines" data-group={signedGroup ? "signed" : "unsigned"}>
      {items.slice(0, n).map((x, i) => (
        <div className="ln" key={i}>
          <span className={`st ${signedGroup ? "ok" : "idle"}`}>{signedGroup ? <Icon id="done" /> : null}</span>
          <span>{signedGroup ? signedLine(x) : UNSIGNED_KIND[x.kind]}</span>
          <span className="ev">{ago(x.f.ts)}</span>
          {!signedGroup ? <span className="why mono">{factFields(x.f.data).map(([k, v]) => `${k}: ${v}`).join("  ")}</span> : null}
        </div>
      ))}
      {items.length > n ? <button className="more" onClick={() => setN((k) => k + GROUP_PAGE)}>Show {Math.min(GROUP_PAGE, items.length - n)} more of {items.length - n}</button> : null}
    </div>
  );
}

export function ChangeDetailPane({ id, section, tick, back, goals }: { id: string; section: ChangeSection; tick: number; back: React.ReactNode; goals?: readonly GoalRow[] }) {
  const [c, setC] = useState<ChangeDetail | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  useEffect(() => { setC(null); setErr(null); }, [id]);
  useEffect(() => {
    let live = true;
    getChange(id).then((x) => { if (live) { setC(x); setErr(null); } }).catch((e) => { if (live) setErr(errOf(e)); });
    return () => { live = false; };
  }, [id, tick]);
  return <ChangePage c={c} err={err} section={section} back={back} goals={goals} />;
}

// ---------------------------------------------------------------- the overview

export interface OverviewData {
  active: ChangesResponse | null; deployed: number | null; prOpen: number | null; stats: StatsReport | null;
  changesErr: Err | null; statsErr: Err | null;
}
/** The Spend tile's caption: every run of the period is accounted for, so a sum never reads as the whole when runs are missing from it. */
export function spendCaption(s: { runs_total: number; cost: { measured_runs: number; partial_runs: number } }): string {
  const priced = s.cost.measured_runs, partial = s.cost.partial_runs, none = Math.max(0, s.runs_total - priced - partial);
  const left = [partial ? `${partial} not fully priced` : "", none ? `${none} with no price` : ""].filter(Boolean).join(", ");
  return `${priced} of ${s.runs_total} run${s.runs_total === 1 ? "" : "s"} priced${left ? `; left out: ${left}` : ""}`;
}
/** The Not verified tile's caption. Runs that needed no change are named, so the two tiles and this line add up to the finished runs. */
export function notVerifiedCaption(s: { breakdown: { failed: number; already_satisfied: number; other: number }; verified_unchecked: number }): string {
  const b = s.breakdown, other = b.other + s.verified_unchecked;
  return `${b.failed} failed, partial or tampered, ${other} other${b.already_satisfied ? `; ${b.already_satisfied} more needed no change` : ""}`;
}
/** The leader overview, pure: tiles from numbers the server returned for the period, each a link to where the detail is. A number no route gives
 *  (cost per change, the share of changes verified) is not shown, and a period with nothing in it is one sentence, never a row of zeros. */
export function OverviewView({ days, setDays, d }: { days: number; setDays: (n: number) => void; d: OverviewData }) {
  const s = d.stats, b = s?.breakdown;
  const quiet = !d.changesErr && !d.statsErr && d.active?.total === 0 && s?.runs_total === 0, longer = PERIODS.filter(([n]) => n > days)[0];
  const notVerified = b ? b.failed + b.other + (s?.verified_unchecked ?? 0) : 0;
  return (
    <section className="page">
      <div className="dwrap">
        <Tabs at="overview" />
        <p className="lede">What changed and what was proven in the last {days} days.</p>
        <div className="lchips" role="group" aria-label="Period" style={{ marginTop: 12 }}>
          {PERIODS.map(([n, label]) => <button key={n} className="lchip" aria-pressed={days === n} onClick={() => setDays(n)}>{label}</button>)}
        </div>
        {quiet ? <EmptyState say={`Nothing ran and nothing changed in the last ${days} days.`} next={longer ? <button className="btn pri" onClick={() => setDays(longer[0])}>Look at the last {longer[0]} days</button> : <a className="btn pri" href={href.view("changes")}>See every change</a>} /> : <>
        <div className="card">
          <h2>Changes</h2><p className="sub">With any activity in the period.</p>
          {d.changesErr ? <div className="err" role="status">{accessText("changes", OWNER_ONLY, d.changesErr)}</div> : !d.active ? <Loading what="Reading the changes" rows={2} /> : (
            <div className="tiles">
              <a className="tile" href={href.view("changes")}><small>Changes</small><b>{d.active.total}</b><span>with activity in the period</span></a>
              <a className="tile ok" href={href.view("changes")}><small>Deployed</small><b>{d.deployed}</b><span>a signed deploy succeeded</span></a>
              <a className="tile" href={href.view("changes")}><small>Pull request opened</small><b>{d.prOpen}</b><span>no signed deploy yet</span></a>
            </div>
          )}
        </div>
        <div className="card">
          <h2>Runs</h2><p className="sub">Started in the period.</p>
          {d.statsErr ? <div className="err" role="status">{accessText("run counts", OWNER_ONLY, d.statsErr)}</div> : !s ? <Loading what="Reading the runs" rows={2} /> : (
            <div className="tiles">
              <a className="tile ok" href={href.view("all")}><small>Verified</small><b>{s.breakdown.verified}</b><span>{`of ${s.runs_finished} finished run${s.runs_finished === 1 ? "" : "s"}`}</span></a>
              <a className={`tile${notVerified ? " warn" : ""}`} href={href.view("all")}><small>Not verified</small><b>{notVerified}</b><span>{notVerifiedCaption(s)}</span></a>
              <a className={`tile${s.blocked_waiting ? " warn" : ""}`} href={href.view("all")}><small>Ended on a spec conflict</small><b>{s.blocked_waiting}</b><span>finished runs that stopped on a question; Needs you lists everything open now</span></a>
              <a className="tile" href={href.view("spend")}><small>Spend</small><b>{s.cost.measured_usd !== null ? `$${s.cost.measured_usd.toFixed(2)}` : "not measured"}</b>
                <span>{spendCaption(s)}</span></a>
            </div>
          )}
        </div>
        {d.active && d.active.changes.length > 0 ? (
          <div className="card"><h2>Latest changes</h2>
            <div className="lines">
              {d.active.changes.map((c) => (
                <div className="ln" key={c.change_id}><span><Dot t={changeTone(c)} /></span><a className="lnk" href={href.change(c.change_id)}>{changeTitle(c)}</a><span className="ev"><ChangeChip c={c} /> {changeCost(c)}</span>
                  <span className="why">{c.repo ?? "unknown repository"} · {changeStatusText(c.status)} · {ago(c.last_seen)}</span></div>
              ))}
            </div>
          </div>
        ) : null}
        <p className="note">Changes count by last activity, not by when they shipped. Run counts and spend cover runs started in the period; spend sums fully priced runs only. Cost per change and the share of changes verified are not shown: no route returns them yet.</p>
        </>}
      </div>
    </section>
  );
}

/** Four reads per period: the active changes (with the five latest), the deployed and pull-request-open totals, and the run stats. */
export function Overview({ finished }: { finished: number }) {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<OverviewData>({ active: null, deployed: null, prOpen: null, stats: null, changesErr: null, statsErr: null });
  const since = useMemo(() => sinceOf(days), [days, finished]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true; setD({ active: null, deployed: null, prOpen: null, stats: null, changesErr: null, statsErr: null }); // the old period's numbers never sit under the new period's heading
    const put = (p: Partial<OverviewData>): void => { if (live) setD((o) => ({ ...o, ...p })); };
    Promise.all([listChanges({ since, limit: 5 }), listChanges({ since, status: "deployed", limit: 1 }), listChanges({ since, status: "pr_opened", limit: 1 })])
      .then(([a, dep, pr]) => put({ active: a, deployed: dep.total, prOpen: pr.total, changesErr: null }))
      .catch((e) => put({ active: null, deployed: null, prOpen: null, changesErr: errOf(e) }));
    getStats(since).then((s) => put({ stats: s, statsErr: null })).catch((e) => put({ stats: null, statsErr: errOf(e) }));
    return () => { live = false; };
  }, [since]);
  return <OverviewView days={days} setDays={setDays} d={d} />;
}
