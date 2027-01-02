// Saved applications require live reads and a final checkout check. Keep those separate from the editable import and YAML preview.
import { useEffect, useRef, useState } from "react";
import { authToken, base, getWorkCaps, HttpError } from "../api";
import { canReviewBaseline, getOverview, ticketReview, workDestination, type ApplicationPolicy, type Overview, type OverviewRepository } from "../lib/connect_many";
import { moneyText } from "../lib/model";
import { href } from "../lib/router";
import { copyText } from "../lib/touch";
import { Button, Fold, TextArea } from "./Controls";
import { Loading, Note } from "./Status";
import { NEW_WORK } from "./Shell";

const freshness: Record<OverviewRepository["freshness"], string> = {
  indexed: "Matches baseline", changed: "Changed since baseline", missing: "Missing index", stale: "Review source", unknown: "Comparison unavailable",
};

function OrderedRows({ rows }: { rows: OverviewRepository[] }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, 6);
  return <>
    <ol className="lk-sm lk-long">
      {shown.map(r => {
        const work = r.work;
        const attention = work ? work.waiting + work.ready : 0;
        const name = work ? r.repository : r.startRepo;
        return <li key={r.repository}>
          {name ? <a href={href.repo(name)}>{r.repository}</a> : <strong>{r.repository}</strong>}
          {" · "}{freshness[r.freshness] ?? freshness.unknown}
          {r.indexed ? <span className="lk-mono"> {r.indexed.slice(0, 8)}</span> : null}
          {r.freshness === "changed" && r.saved ? <> (was <span className="lk-mono">{r.saved.slice(0, 8)}</span>)</> : null}
          <div className="lk-f2">
            {!work ? "Work unavailable" : !work.all ? "No matching work" : <>
              {attention ? <><a href={href.state("needs", { repo: r.repository })}>{attention} need attention</a> · </> : null}
              <a href={href.state("all", { repo: r.repository })}>{work.all} total</a>
              {work.running ? ` · ${work.running} running` : ""}{work.queued ? ` · ${work.queued} queued` : ""}
              {" · "}{work.costUsd == null ? "Cost unknown" : moneyText(work.costUsd)}
            </>}
          </div>
        </li>;
      })}
    </ol>
    {rows.length > 6 ? <Button small kind="plain" onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : `Show all ${rows.length} repositories`}</Button> : null}
  </>;
}

export interface OverviewControls {
  onStart?: (target: string) => void;
  onBaseline?: (view: Overview) => void;
  folderImport?: boolean;
}

function BaselineReview({ view, onConfirm, disabled }: { view: Overview; onConfirm: (view: Overview) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  if (!open) return <div className="lk-acts">
    <Button disabled={disabled} onClick={() => setOpen(true)}>Review comparison baseline</Button>
    <span className="lk-sm lk-f2">Keep this application and its configuration.</span>
  </div>;
  return <section className="lk-sect" aria-label="Review comparison baseline">
    <h3>{view.repositories.length === 1 ? "Review one repository" : `Review all ${view.repositories.length} repositories`}</h3>
    <p className="lk-sm">Use these indexed commits for future comparisons across the entire application. This keeps your YAML, changes no repository and starts no work.</p>
    <ol className="lk-sm lk-long">
      {view.repositories.map(row => <li key={row.repository}>
        <strong>{row.repository}</strong>
        <div>Saved · <span className="lk-mono">{row.saved ?? "No baseline"}</span></div>
        <div>Indexed · <span className="lk-mono">{row.indexed}</span></div>
      </li>)}
    </ol>
    <div className="lk-acts">
      <Button kind="main" disabled={disabled} onClick={() => onConfirm(view)}>Confirm comparison baseline</Button>
      <Button disabled={disabled} onClick={() => setOpen(false)}>Cancel</Button>
    </div>
  </section>;
}

/** Re-read on both explicit actions. Never replace a reviewed snapshot with newer commits while copying. */
function TicketReview({ policy, view }: { policy: ApplicationPolicy; view: Overview }) {
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const turn = useRef(0);
  const clear = () => { ++turn.current; setPreview(""); setBusy(false); setError(false); };
  useEffect(() => {
    clear();
    window.addEventListener("storage", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      ++turn.current;
      window.removeEventListener("storage", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, [policy, view]);
  const review = async (copy: boolean) => {
    const request = ++turn.current, token = authToken(), hub = base();
    const current = () => request === turn.current && token === authToken() && hub === base();
    setBusy(true);
    try {
      const fresh = await getOverview(policy, view.changed);
      if (!current()) return;
      const text = ticketReview(policy, fresh);
      if (!text || text !== ticketReview(policy, view) || (copy && text !== preview)) {
        setPreview(""); setError(true);
      } else if (copy) await copyText(text);
      else setPreview(text);
    } catch {
      if (current()) { setPreview(""); setError(true); }
    } finally {
      if (request === turn.current) {
        setBusy(false);
        if (!current()) { setPreview(""); setError(true); }
      }
    }
  };
  return <>
    <Fold label="Review for a ticket or PR" open={!!preview || error || busy} onToggle={preview || error || busy ? clear : () => void review(false)} />
    {error ? <Note tone="warn">Could not confirm the snapshot or access. Refresh the application and review again.</Note>
      : busy ? <Loading what="Checking the snapshot and access" rows={1} />
      : preview ? <div className="lk-sect">
        <TextArea label="Plain text preview" readOnly rows={9} value={preview} spellCheck={false}
          help="R1 is the first affected repository above. Names are omitted. Check revisions before sharing. Switching tabs clears this preview." />
        <div className="lk-acts">
          <Button small icon="copy" onClick={() => void review(true)}>Copy review</Button>
          <span className="lk-sm lk-f2">You can also select the text. Nothing is posted.</span>
        </div>
      </div> : null}
  </>;
}

export function OverviewDetails({ view, policy, onStart, checking, onBaseline, folderImport }: {
  view: Overview; policy: ApplicationPolicy; onStart?: () => void; checking: boolean;
} & Omit<OverviewControls, "onStart">) {
  const byName = new Map(view.repositories.map(r => [r.repository, r]));
  const affected = new Set(view.impact);
  const rows = view.impact.map(name => byName.get(name)!);
  const other = view.order.filter(name => !affected.has(name)).map(name => byName.get(name)!);
  const pending = rows.reduce((n, r) => n + (r.work ? r.work.waiting + r.work.ready : 0), 0);
  const ready = policy.state === "done" && workDestination(view);
  const checks = new Set(Object.values(policy.planning?.changes ?? {}).flatMap(change => change.proofRefs));
  const notes = [...new Set([...view.next, ...view.warnings.filter(n => !policy.warnings.includes(n))])];
  return <div className="lk-sect lk-long">
    <p role="status"><strong>{rows.length} of {view.order.length} in declared impact</strong>{pending ? ` · ${pending} need attention` : ""}</p>
    {ready && onStart ? <div className="lk-acts">
      <Button kind="main" icon="plus" busy={checking} onClick={onStart}>{NEW_WORK} in {view.changed}</Button>
      <span className="lk-sm lk-f2">Opens a single repository for review. Nothing starts here.</span>
    </div> : null}
    {onBaseline && canReviewBaseline(policy, view) ? <BaselineReview view={view} onConfirm={onBaseline} disabled={checking} /> : null}
    {view.state !== "done" ? <Note tone="warn">{view.state === "held" ? "This import needs attention." : "The import is still running."}</Note> : null}
    {notes.length ? <Note tone="warn">{notes[0]}{notes.length > 1 ? <details><summary>More guidance ({notes.length - 1})</summary>{notes.slice(1).map(n => <p key={n}>{n}</p>)}</details> : null}</Note> : null}
    <h3>Dependency order</h3>
    <OrderedRows rows={rows} />
    {other.length ? <details className="lk-sm"><summary>Other repositories to verify ({other.length})</summary><OrderedRows rows={other} /></details> : null}
    {view.repositories.some(r => r.freshness === "unknown" && !r.indexed) ? <p className="lk-sm">Refresh the index for repositories missing a commit before updating the baseline.</p> : null}
    {folderImport && view.repositories.some(r => !r.work) ? <p className="lk-sm lk-f2">Work counts require a verified Git host. A folder alone cannot establish the origin.</p> : null}
    <p className="lk-sm lk-f2">Commits come from the Hub index. Live branches, deployments and undeclared consumers are unverified. Counts and costs cover visible work.</p>
    <p className="lk-sm">{view.checks.length ? `${checks.size} required by change type · ${view.checks.length} declared checks. See release rules below. No checks ran here.` : "No outcome checks declared. Add them in the configuration before relying on this plan."}</p>
    <TicketReview policy={policy} view={view} />
  </div>;
}

/** A changed selection remounts this reader, unmount cancels even a pending handoff. */
export function ApplicationOverview({ policy, changed, onStart, ...controls }: {
  policy: ApplicationPolicy; changed: string;
} & OverviewControls) {
  const [view, setView] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [retry, setRetry] = useState(0);
  const turn = useRef(0);
  const busy = useRef(false);
  const fail = (e: unknown) => {
    setView(null);
    setError(e instanceof HttpError && [404, 409].includes(e.status)
      ? "The application or its scope changed. Refresh the application before continuing."
      : e instanceof Error ? e.message : "Could not read application impact.");
  };
  useEffect(() => {
    const request = ++turn.current, token = authToken(), hub = base();
    const current = () => request === turn.current && token === authToken() && hub === base();
    busy.current = false; setChecking(false); setError(""); setView(null);
    void getOverview(policy, changed).then(v => { if (current()) setView(v); }, e => { if (current()) fail(e); });
    return () => { turn.current++; };
  }, [policy, changed, retry]);
  if (error) return <Note tone="bad">{error} <Button small onClick={() => setRetry(n => n + 1)}>Retry overview</Button></Note>;
  if (!view) return <Loading what="Checking impact and indexed revisions" rows={2} />;
  const handoff = async () => {
    const destination = workDestination(view);
    if (policy.state !== "done" || !destination || !onStart || busy.current) return;
    busy.current = true;
    setChecking(true);
    const request = turn.current, token = authToken(), hub = base();
    const current = () => request === turn.current && token === authToken() && hub === base();
    try {
      const [next, caps] = await Promise.all([getOverview(policy, changed), getWorkCaps()]);
      if (!current()) return;
      const snapshots = (v: Overview) => JSON.stringify(v.repositories.map(r => [r.repository, r.saved, r.indexed, r.freshness]));
      if (caps?.start !== true || caps.act !== true || workDestination(next) !== destination || snapshots(next) !== snapshots(view)) {
        fail(new Error("The checkout, index or start permission changed. Review the overview again."));
        return;
      }
      onStart(destination);
    } catch (e) { if (current()) fail(e); }
    finally { if (current()) { busy.current = false; setChecking(false); } }
  };
  return <OverviewDetails {...controls} view={view} policy={policy} onStart={onStart ? () => void handoff() : undefined} checking={checking} />;
}
