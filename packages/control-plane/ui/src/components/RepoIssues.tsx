// The repository page's "Open issues" card: the repository's open GitHub issues (GET /v1/repos/issues) with a check box each, and a bar that starts
// one run per picked issue (POST /v1/repos/start-issues). New file beside Repo.tsx: the card has its own loading, selection and result state, and
// Repo.tsx stays the page that lays the cards out. IssuesView is pure in its props so a test draws it from fixed data; IssuesCard loads and posts.
import { useCallback, useEffect, useRef, useState } from "react";
import { getRepoIssues, startIssues, type IssueAnswer, type IssuesResponse, type KeptWorktree, type WorkItem } from "../api";
import { ago } from "../lib/model";
import { usd } from "../lib/pages";
import { answerText, checkoutChoices, issueBlock, keepSelected, keptText, PARALLEL_DEFAULT, PARALLEL_MAX, selectable, startBar, startBody, type StartForm } from "../lib/issues";

export interface IssuesState { data: IssuesResponse | null; err: string | null; loading: boolean }
export interface StartOutcome { ok: boolean; text: string; issues: IssueAnswer[] }
export interface IssuesViewProps {
  repo: string; st: IssuesState; form: StartForm; checkouts: { id: string; last: string | null }[]; busy: boolean; outcome: StartOutcome | null;
  kept?: KeptWorktree[] | null; now?: number;
  onToggle: (n: number) => void; onAll: () => void; onClear: () => void; onForm: (p: Partial<StartForm>) => void; onStart: () => void; onRefresh: () => void;
}

export function IssuesView(p: IssuesViewProps) {
  const { st, form, now } = p, d = st.data;
  const bar = startBar(form, d ? d.prs_checked : true);
  const chosen = new Set(form.selected), free = d ? selectable(d.issues).length : 0;
  return (
    <div className="card" aria-labelledby="iss-h">
      <div className="ihead">
        <h3 id="iss-h">Open issues</h3>
        <button className="btn ghost" onClick={p.onRefresh} disabled={st.loading}>{st.loading ? "Loading" : "Refresh"}</button>
      </div>
      <p className="note">Pick the issues Loki should work on. Each one becomes its own run with its own cost cap.</p>

      {st.err ? <p className="msg bad" role="status">{st.err}</p>
        : !d ? <div className="empty">Loading the open issues from GitHub</div>
        : d.issues.length === 0 ? <p className="plain">{p.repo} has no open issues on GitHub.</p>
        : (
          <>
            {!d.prs_checked ? <p className="note warn">Loki could not read the open pull requests of {d.repo}, so it cannot tell which issues are already in review. Starting is off until a refresh can read them.</p> : null}
            <div className="btns">
              <button className="btn" onClick={p.onAll} disabled={free === 0}>Select all</button>
              <button className="btn" onClick={p.onClear} disabled={form.selected.length === 0}>Clear</button>
              <span className="hint isel" aria-live="polite">{form.selected.length} of {free} that can start selected{free < d.issues.length ? `, ${d.issues.length - free} cannot start now` : ""}</span>
            </div>
            <div className="tw"><table>
              <thead><tr><th><span className="sr">Pick</span></th><th>Issue</th><th>Labels</th><th>Changed</th><th>Can start</th></tr></thead>
              <tbody>{d.issues.map((i) => {
                const why = issueBlock(i), id = `iss-${i.number}`;
                return (
                  <tr key={i.number} className={why ? "off" : chosen.has(i.number) ? "on" : undefined}>
                    <td><input type="checkbox" id={id} checked={chosen.has(i.number)} disabled={why !== null} onChange={() => p.onToggle(i.number)} aria-describedby={why ? `${id}-why` : undefined} /></td>
                    <td><label htmlFor={id} className="ititle">#{i.number} {i.title}</label><div className="sub"><a className="lnk" href={i.url} target="_blank" rel="noreferrer">Open on GitHub</a>{i.last_run ? ` · last run ${i.last_run}` : ""}</div></td>
                    <td>{i.labels.length ? i.labels.map((l) => <span key={l} className="lbl">{l}</span>) : <span className="hint">none</span>}</td>
                    <td>{i.updated_at ? <time dateTime={i.updated_at}>{ago(i.updated_at, now)}</time> : <span className="hint">unknown</span>}</td>
                    <td>{why ? <span id={`${id}-why`} className="hint">{why}</span> : "Yes"}</td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          </>
        )}

      {form.selected.length > 0 ? (
        <div className="ibar" role="group" aria-label="Start the selected issues">
          <fieldset className="iwhere">
            <legend>Where to run</legend>
            <label><input type="radio" name="iss-where" checked={form.where === "managed"} onChange={() => p.onForm({ where: "managed" })} /> In Loki's own copy of the repository (needs no folder on this machine)</label>
            <label><input type="radio" name="iss-where" checked={form.where === "checkout"} disabled={p.checkouts.length === 0} onChange={() => p.onForm({ where: "checkout", checkout: form.checkout ?? p.checkouts[0]?.id ?? null })} /> In a folder on this machine that has run Loki on it</label>
            {p.checkouts.length === 0 ? <span className="hint">No folder on this machine has run Loki on this repository yet.</span>
              : form.where === "checkout" ? (
                <select aria-label="Folder to run in" value={form.checkout ?? ""} onChange={(e) => p.onForm({ checkout: e.target.value || null })}>
                  {p.checkouts.map((c) => <option key={c.id} value={c.id}>Folder {c.id.slice(0, 8)}{c.last ? `, last run ${ago(c.last, now)}` : ""}</option>)}
                </select>
              ) : null}
          </fieldset>
          <div className="fields">
            <label>Cost cap per run (USD, required)<input inputMode="decimal" placeholder="5.00" value={form.cap} onChange={(e) => p.onForm({ cap: e.target.value })} aria-invalid={form.cap.trim() !== "" && bar.cap === null} /></label>
            <label>How many at once<select value={form.parallel} onChange={(e) => p.onForm({ parallel: Number(e.target.value) })}>
              {Array.from({ length: PARALLEL_MAX }, (_, k) => k + 1).map((n) => <option key={n} value={n}>{n}</option>)}
            </select></label>
          </div>
          <p className="itotal">{bar.total !== null && bar.cap !== null ? <>{bar.count} {bar.count === 1 ? "run" : "runs"} at most {usd(bar.cap)} each: <b>{usd(bar.total)}</b> at most in total</> : <>{bar.count} {bar.count === 1 ? "run" : "runs"} selected; set a cap to see the total</>}</p>
          <div className="btns">
            <button className="btn pri" onClick={p.onStart} disabled={!bar.canStart || p.busy} aria-describedby={bar.why ? "iss-why" : undefined}>{p.busy ? "Starting" : `Start ${bar.count} ${bar.count === 1 ? "run" : "runs"}`}</button>
            {bar.why ? <span id="iss-why" className="hint isel">{bar.why}</span> : null}
          </div>
        </div>
      ) : null}

      {p.outcome ? (
        <div className="iout" role="status">
          <p className={p.outcome.ok ? "msg" : "msg bad"}>{p.outcome.text}</p>
          {p.outcome.issues.length ? <ul className="ires">{p.outcome.issues.map((a) => <li key={a.number} className={`r-${a.status}`}><b>#{a.number}</b> {answerText(a)}</li>)}</ul> : null}
        </div>
      ) : null}

      {p.kept && p.kept.length ? (
        <div className="ikept">
          <h3>Folders kept after a run</h3>
          <p className="note">Loki keeps a run's folder when it could not confirm the work reached GitHub. Look at it before you remove it.</p>
          <ul className="ires">{p.kept.map((k) => <li key={k.run_id}><span className="mono">{k.path}</span> <span className="hint">run {k.run_id}: {keptText(k)}</span></li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

/** The sentence above the per-issue results. */
export function outcomeText(ok: boolean, issues: IssueAnswer[], error?: string): string {
  const n = issues.filter((a) => a.status === "started").length;
  return ok ? `Started ${n} ${n === 1 ? "run" : "runs"}. They show under All work as they begin.` : `Nothing was started${error && error !== "nothing was started" ? `: ${error}` : "."}`;
}

const EMPTY: StartForm = { selected: [], cap: "", parallel: PARALLEL_DEFAULT, where: "managed", checkout: null };

/** Loads the open issues (when the repository changes, after a start, and on Refresh; each load asks GitHub twice, so never on a timer). */
export function IssuesCard({ repo, work, kept }: { repo: string; work: WorkItem[] | null; kept?: KeptWorktree[] | null }) {
  const [st, setSt] = useState<IssuesState>({ data: null, err: null, loading: true });
  const [form, setForm] = useState<StartForm>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<StartOutcome | null>(null);
  const seq = useRef(0);
  const load = useCallback((): void => {
    const my = ++seq.current;
    setSt((o) => ({ ...o, loading: true }));
    getRepoIssues(repo).then((d) => { if (my !== seq.current) return; setSt({ data: d, err: null, loading: false }); setForm((f) => ({ ...f, selected: keepSelected(f.selected, d.issues) })); })
      .catch((e: unknown) => { if (my === seq.current) setSt({ data: null, err: (e as Error).message || "Could not load the open issues.", loading: false }); });
  }, [repo]);
  useEffect(() => { setForm(EMPTY); setOutcome(null); setSt({ data: null, err: null, loading: true }); if (repo) load(); }, [repo, load]);
  const checkouts = checkoutChoices(work);
  const start = (): void => {
    const body = startBody(repo, form, st.data ? st.data.prs_checked : true);
    if (!body || busy) return;
    setBusy(true); setOutcome(null);
    startIssues(body)
      .then((r) => { setOutcome({ ok: r.ok, text: outcomeText(r.ok, r.issues, r.ok ? undefined : r.error), issues: r.issues }); if (r.ok) setForm((f) => ({ ...f, selected: [] })); })
      .catch((e: unknown) => setOutcome({ ok: false, text: (e as Error).message || "The start failed.", issues: [] }))
      .finally(() => { setBusy(false); load(); });
  };
  return (
    <IssuesView repo={repo} st={st} form={form} checkouts={checkouts} busy={busy} outcome={outcome} kept={kept}
      onToggle={(n) => setForm((f) => ({ ...f, selected: f.selected.includes(n) ? f.selected.filter((x) => x !== n) : [...f.selected, n] }))}
      onAll={() => setForm((f) => ({ ...f, selected: st.data ? selectable(st.data.issues) : [] }))}
      onClear={() => setForm((f) => ({ ...f, selected: [] }))}
      onForm={(q) => setForm((f) => ({ ...f, ...q }))} onStart={start} onRefresh={load} />
  );
}
