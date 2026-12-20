// The repository page's "Open issues" card: the repository's open GitHub issues (GET /v1/repos/issues) with a check box each, and a bar that starts
// one run per picked issue (POST /v1/repos/start-issues). New file beside Repo.tsx: the card has its own loading, selection and result state, and
// Repo.tsx stays the page that lays the cards out. IssuesView is pure in its props so a test draws it from fixed data; IssuesCard loads and posts.
import { useCallback, useEffect, useRef, useState } from "react";
import { getRepoIssues, getWorkCaps, startIssues, type IssueAnswer, type IssuesResponse, type WorkCaps } from "../api";
import { ago, canDo, startQueueLine } from "../lib/model";
import { usd } from "../lib/pages";
import { answerText, capWords, costLine, ISSUES_AT_ONCE, issueBlock, keepSelected, outcomeText, PARALLEL_DEFAULT, PARALLEL_MAX, selectable, selectFirst, startBar, startBody, type StartForm } from "../lib/issues";

export interface IssuesState { data: IssuesResponse | null; err: string | null; loading: boolean }
export interface StartOutcome { ok: boolean; text: string; issues: IssueAnswer[] }
export interface IssuesViewProps {
  repo: string; st: IssuesState; form: StartForm; busy: boolean; outcome: StartOutcome | null; now?: number;
  /** what this Hub can do (GET /v1/work caps): Start is off with canDo's reason when it cannot start or queue; null (an older server) leaves it on */
  caps?: WorkCaps | null;
  onToggle: (n: number) => void; onAll: () => void; onClear: () => void; onForm: (p: Partial<StartForm>) => void; onStart: () => void; onRefresh: () => void;
}

/** The reason the list itself turns Start off: it did not load, this machine cannot start runs of the repository, or this Hub can neither start
 *  nor queue a run (lib/model.ts canDo). Null when it can start. */
export function listBlock(st: IssuesState, caps: WorkCaps | null = null): string | null {
  const can = canDo("start", caps);
  if (!can.ok) return can.why;
  if (st.err || !st.data) return st.err ? "The issue list did not load, so Loki cannot tell which issues are free. Refresh first." : "The issue list is still loading.";
  if (st.data.can_start === false) return st.data.cannot_start_why || "This machine cannot start runs of this repository yet.";
  return null;
}

export function IssuesView(p: IssuesViewProps) {
  const { st, form, now } = p, d = st.data;
  const blocked = listBlock(st, p.caps ?? null), queueLine = startQueueLine(p.caps);
  const bar = startBar(form, d ? d.prs_checked : true, blocked);
  const chosen = new Set(form.selected), free = d ? selectable(d.issues).length : 0;
  const checkouts = d?.checkouts ?? [];
  return (
    <div className="card" aria-labelledby="iss-h">
      <div className="ihead">
        <h2 id="iss-h">Open issues</h2>
        <button className="btn ghost" onClick={p.onRefresh} disabled={st.loading}>{st.loading ? "Loading" : "Refresh"}</button>
      </div>
      <p className="note">Pick the issues Loki should work on. Each one becomes its own run.</p>

      {st.err ? <p className="msg bad" role="status">{st.err}</p>
        : !d ? <div className="empty">Loading the open issues from GitHub</div>
        : d.issues.length === 0 ? <p className="plain clip">{p.repo} has no open issues on GitHub.</p>
        : (
          <>
            {blocked ? <p className="note warn">{blocked}</p> : null}
            {!d.prs_checked ? <p className="note warn">Loki could not read the open pull requests of {d.repo}, so it cannot tell which issues are already in review. Starting is off until a refresh can read them.</p> : null}
            {d.truncated ? <p className="note">Showing the {d.issues.length} newest open issues. {d.repo} has more on GitHub; to start an older one, run loki start {d.repo}#N.</p> : null}
            <div className="btns">
              <button className="btn" onClick={p.onAll} disabled={free === 0 || d.can_start === false}>{free > ISSUES_AT_ONCE ? `Select the first ${ISSUES_AT_ONCE}` : "Select all"}</button>
              <button className="btn" onClick={p.onClear} disabled={form.selected.length === 0}>Clear</button>
              <span className="hint isel" aria-live="polite">{form.selected.length} of {free} that can start selected{free < d.issues.length ? `, ${d.issues.length - free} cannot start now` : ""}</span>
            </div>
            <div className="tw"><table>
              <thead><tr><th><span className="sr">Pick</span></th><th>Issue</th><th>Labels</th><th>Changed</th><th>Can start</th></tr></thead>
              <tbody>{d.issues.map((i) => {
                const why = issueBlock(i), id = `iss-${i.number}`;
                return (
                  <tr key={i.number} className={why ? "off" : chosen.has(i.number) ? "on" : undefined}>
                    <td><input type="checkbox" id={id} checked={chosen.has(i.number)} disabled={why !== null || d.can_start === false} onChange={() => p.onToggle(i.number)} aria-describedby={why ? `${id}-why` : undefined} /></td>
                    <td><label htmlFor={id} className="ititle">#{i.number} {i.title}</label><div className="sub"><a className="lnk" href={i.url} target="_blank" rel="noreferrer">Open on GitHub</a>{i.last_run ? " · Loki has run on it before" : ""}</div></td>
                    <td>{i.labels.length ? i.labels.map((l) => <span key={l} className="lbl">{l}</span>) : <span className="hint">none</span>}</td>
                    <td>{i.updated_at ? <time dateTime={i.updated_at}>{ago(i.updated_at, now)}</time> : <span className="hint">unknown</span>}</td>
                    <td>{why ? <span id={`${id}-why`} className="hint">{why}</span> : "Yes"}</td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          </>
        )}

      {form.selected.length > 0 && d && !st.err ? (
        <div className="ibar" role="group" aria-label="Start the selected issues">
          <fieldset className="iwhere">
            <legend>Where to run</legend>
            <label><input type="radio" name="iss-where" checked={form.where === "managed"} onChange={() => p.onForm({ where: "managed" })} /> In Loki's own copy of the repository on this machine</label>
            <label><input type="radio" name="iss-where" checked={form.where === "checkout"} disabled={checkouts.length === 0} onChange={() => p.onForm({ where: "checkout", checkout: form.checkout ?? checkouts[0]?.id ?? null })} /> From a folder on this machine (each run works in its own copy of it; changes you have not committed are not included, and the folder is not changed)</label>
            {checkouts.length === 0 ? <span className="hint">No folder on this machine has run Loki on this repository yet.</span>
              : form.where === "checkout" ? (
                <select aria-label="Folder to start from" value={form.checkout ?? ""} onChange={(e) => p.onForm({ checkout: e.target.value || null })}>
                  {checkouts.map((c) => <option key={c.id} value={c.id}>{c.name}{c.last_seen ? `, Loki last ran there ${ago(c.last_seen, now)}` : ""}</option>)}
                </select>
              ) : null}
          </fieldset>
          <div className="fields">
            <label>Cost cap per run (USD, optional). Leave empty and each run continues until it is done.<input inputMode="decimal" placeholder="No cap" value={form.cap} onChange={(e) => p.onForm({ cap: e.target.value })} aria-invalid={form.cap.trim() !== "" && bar.cap === null} /></label>
            {bar.count > 1 ? (
              <label>How many at once<select value={bar.parallel} onChange={(e) => p.onForm({ parallel: Number(e.target.value) })}>
                {Array.from({ length: Math.min(bar.count, PARALLEL_MAX) }, (_, k) => k + 1).map((n) => <option key={n} value={n}>{n}</option>)}
              </select></label>
            ) : null}
          </div>
          <p className="itotal">{costLine(bar, usd)}</p>
          <div className="btns">
            <button className="btn pri" onClick={p.onStart} disabled={!bar.canStart || p.busy} aria-describedby={bar.why ? "iss-why" : undefined}>{p.busy ? "Starting" : `Start ${bar.count} ${bar.count === 1 ? "run" : "runs"}`}</button>
            {bar.why ? <span id="iss-why" className="hint isel">{bar.why}</span> : queueLine ? <span className="hint isel">{queueLine}</span> : null}
          </div>
        </div>
      ) : null}

      {p.outcome ? (
        <div className="iout" role="status">
          <p className={p.outcome.ok ? "msg" : "msg bad"}>{p.outcome.text}</p>
          {p.outcome.issues.length ? <ul className="ires">{p.outcome.issues.map((a) => <li key={a.number} className={`r-${a.status}`}><b>#{a.number}</b> {answerText(a)}</li>)}</ul> : null}
        </div>
      ) : null}
    </div>
  );
}

const EMPTY: StartForm = { selected: [], cap: "", parallel: PARALLEL_DEFAULT, where: "managed", checkout: null };

/** Loads the open issues (on mount, after a start, and on Refresh; each load asks GitHub twice, so never on a timer). Repo.tsx keys the card by the
 *  repository, so another repository gets a new card; a start's answer that comes back after that is dropped (the alive check), never shown on it. */
export function IssuesCard({ repo }: { repo: string }) {
  const [st, setSt] = useState<IssuesState>({ data: null, err: null, loading: true });
  const [form, setForm] = useState<StartForm>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<StartOutcome | null>(null);
  const [caps, setCaps] = useState<WorkCaps | null>(null);
  const seq = useRef(0), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback((): void => {
    const my = ++seq.current;
    setSt((o) => ({ ...o, loading: true }));
    getRepoIssues(repo).then((d) => { if (my !== seq.current || !alive.current) return; setSt({ data: d, err: null, loading: false }); setForm((f) => ({ ...f, selected: keepSelected(f.selected, d.issues) })); })
      .catch((e: unknown) => { if (my === seq.current && alive.current) setSt({ data: null, err: (e as Error).message || "Could not load the open issues.", loading: false }); });
  }, [repo]);
  useEffect(() => { if (repo) load(); }, [repo, load]);
  useEffect(() => { getWorkCaps().then((c) => { if (alive.current) setCaps(c); }).catch(() => { if (alive.current) setCaps(null); }); }, [repo]);
  const start = (): void => {
    const body = startBody(repo, form, st.data ? st.data.prs_checked : true, listBlock(st, caps));
    if (!body || busy) return;
    setBusy(true); setOutcome(null);
    startIssues(body)
      .then((r) => { if (!alive.current) return; setOutcome({ ok: r.ok, text: outcomeText(r.ok, r.issues, r.ok ? undefined : r.error, capWords(body.per_run_usd, body.numbers.length, usd)), issues: r.issues }); if (r.ok) setForm((f) => ({ ...f, selected: [] })); })
      .catch((e: unknown) => { if (alive.current) setOutcome({ ok: false, text: (e as Error).message || "The start failed.", issues: [] }); }) // a lost answer says runs may have started (api.ts)
      .finally(() => { if (!alive.current) return; setBusy(false); load(); });
  };
  return (
    <IssuesView repo={repo} st={st} form={form} busy={busy} outcome={outcome} caps={caps}
      onToggle={(n) => setForm((f) => ({ ...f, selected: f.selected.includes(n) ? f.selected.filter((x) => x !== n) : [...f.selected, n] }))}
      onAll={() => setForm((f) => ({ ...f, selected: st.data ? selectFirst(st.data.issues) : [] }))}
      onClear={() => setForm((f) => ({ ...f, selected: [] }))}
      onForm={(q) => setForm((f) => ({ ...f, ...q }))} onStart={start} onRefresh={load} />
  );
}
