// The repository page's Issues tab: the repository's open GitHub issues (GET /v1/repos/issues) with a check box each, and a bar that starts
// one run per picked issue (POST /v1/repos/start-issues). New file beside Repo.tsx: the card has its own loading, selection and result state, and
// Repo.tsx stays the page that lays the cards out. IssuesView is pure in its props so a test draws it from fixed data; IssuesCard loads and posts.
import { useCallback, useEffect, useRef, useState } from "react";
import { getRepoIssues, getWorkCaps, startIssues, type IssueAnswer, type IssuesResponse, type WorkCaps } from "../api";
import { ago, canDo, startQueueLine } from "../lib/model";
import { Field, Button, Radio, Select, TextField, Tip } from "./Controls";
import { BacklogGroups } from "./BacklogGroups";
import { Empty, ErrorNote, Note, Tag, Time } from "./Status";
import { BulkBar, DataTable, FilterBar, usePhone, type Column } from "./Table";
import { usd } from "../lib/pages";
import { answerText, capWords, costLine, ISSUES_AT_ONCE, issueBlock, keepSelected, outcomeText, PARALLEL_DEFAULT, PARALLEL_MAX, selectable, selectFirst, startBar, startBody, type StartForm } from "../lib/issues";

export interface IssuesState { data: IssuesResponse | null; err: string | null; loading: boolean }
export interface StartOutcome { ok: boolean; text: string; issues: IssueAnswer[] }
/** The start form with the tries asked for each issue (absent or 1: one try). */
export type IssuesForm = StartForm & { tries?: number };
export interface IssuesViewProps {
  repo: string; st: IssuesState; form: IssuesForm; busy: boolean; outcome: StartOutcome | null; now?: number;
  /** what this Hub can do (GET /v1/work caps): Start is off with canDo's reason when it cannot start or queue; null (an older server) leaves it on */
  caps?: WorkCaps | null;
  onToggle: (n: number) => void; onAll: () => void; onClear: () => void; onForm: (p: Partial<IssuesForm>) => void; onStart: () => void; onRefresh: () => void;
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
  const chosen = new Set(form.selected.map(String)), free = d ? selectable(d.issues).length : 0;
  const checkouts = d?.checkouts ?? [];
  const phone = usePhone(); // no two-line rows on a phone: they have no checkbox, and ticking issues is how they are started
  const cols: Column<IssuesResponse["issues"][number]>[] = [
    { key: "issue", label: "Issue", cell: (i) => <><a className={phone ? "lk-name lk-long" : "lk-name lk-cut"} href={i.url} target="_blank" rel="noreferrer">#{i.number} {i.title}</a>{phone && issueBlock(i) ? <span className="lk-f3 lk-xs lk-line">{issueBlock(i)}</span> : null}{i.last_run ? <span className="lk-f3 lk-xs lk-line">Loki has run on it before</span> : null}</> },
    { key: "labels", label: "Labels", w: 200, from: 1280, cell: (i) => (i.labels.length ? <span className="lk-line">{i.labels.slice(0, 3).map((l) => <Tag key={l}>{l}</Tag>)}</span> : <Tip text="No labels"><span className="lk-f3">-</span></Tip>) },
    { key: "changed", label: "Changed", w: 112, cell: (i) => (i.updated_at ? <Time at={i.updated_at} now={now} /> : <Tip text="Unknown"><span className="lk-f3">-</span></Tip>) },
    { key: "can", label: "Can start", w: 240, from: 1400, cell: (i) => issueBlock(i) ?? "Yes" },
  ];
  const where: { value: string; label: string }[] = checkouts.map((c) => ({ value: c.id, label: `${c.name}${c.last_seen ? `, Loki last ran there ${ago(c.last_seen, now)}` : ""}` }));
  return (
    <section aria-label="Open issues" data-testid="issues">
      <FilterBar filters={[]} lead={<span className="lk-f2 lk-sm" aria-live="polite">{d ? `${form.selected.length} of ${free} that can start selected${free < d.issues.length ? `, ${d.issues.length - free} cannot start now` : ""}` : "Open issues"}</span>}
        right={<Button icon="running" busy={st.loading} onClick={p.onRefresh}>Refresh</Button>} />
      {blocked && !st.err && d ? <Note tone="warn">{blocked}</Note> : null}
      {d && !d.prs_checked ? <Note tone="warn">Loki could not read the open pull requests of {d.repo}, so it cannot tell which issues are already in review. Starting is off until a refresh can read them.</Note> : null}
      {d?.truncated ? <p className="lk-f3 lk-xs">Showing the {d.issues.length} newest open issues. {d.repo} has more on GitHub.</p> : null}
      {form.selected.length > 0 && d && !st.err ? (
        <BulkBar count={form.selected.length} onClear={p.onClear} note={bar.why ?? queueLine ?? undefined}>
          <Button kind="main" disabled={!bar.canStart} busy={p.busy} onClick={p.onStart}>{p.busy ? "Starting" : `Start ${bar.count} ${bar.count === 1 ? "issue" : "issues"}`}</Button>
        </BulkBar>
      ) : null}
      <div className="lk-scroll" tabIndex={0} aria-label="Open issues of the repository">
        <BacklogGroups repo={p.repo} />
        <DataTable label="Open issues" columns={phone ? cols.filter((c) => c.key === "issue") : cols} rows={d?.issues ?? []} rowId={(i) => String(i.number)} flush wrap={phone}
          loading={!d && !st.err}
          error={st.err ? <ErrorNote title="The issues did not load" what={st.err} action={<Button onClick={p.onRefresh}>Try again</Button>} /> : undefined}
          empty={<Empty small icon="list" title="No open issues">{p.repo} has no open issues on GitHub.</Empty>}
          select={{ ids: chosen, column: true, canSelect: (i) => issueBlock(i) === null && d?.can_start !== false,
            onChange: (ids) => { if (ids.size > ISSUES_AT_ONCE && ids.size > chosen.size) { p.onAll(); return; } for (const n of new Set([...chosen, ...ids])) if (chosen.has(n) !== ids.has(n)) p.onToggle(Number(n)); } }} />
      </div>
      {form.selected.length > 0 && d && !st.err ? (
        <div className="lk-pad"><section className="lk-sect" aria-label="Start the selected issues">
          <h2>How to start them</h2>
          <Radio name="iss-where" label="In Loki's own copy of the repository on this machine" checked={form.where === "managed"} onChange={() => p.onForm({ where: "managed" })} />
          {checkouts.length === 0 ? <p className="lk-f3 lk-xs">No folder on this machine has run Loki on this repository yet.</p> : (
            <>
              <Radio name="iss-where" label="From a folder on this machine" checked={form.where === "checkout"} onChange={() => p.onForm({ where: "checkout", checkout: form.checkout ?? checkouts[0]?.id ?? null })} />
              {form.where === "checkout" ? <><Field label="Folder to start from">{(f) => <Select id={f.id} label="Folder to start from" value={form.checkout} options={where} onChange={(v) => p.onForm({ checkout: v || null })} />}</Field><p className="lk-f3 lk-xs">Each run works in its own copy of it. Changes you have not committed are not included, and the folder is not changed.</p></> : null}
            </>
          )}
          <TextField label="Cost cap per run in USD (optional)" help="Leave empty and each run continues until it is done." inputMode="decimal" placeholder="No cap" value={form.cap} onChange={(e) => p.onForm({ cap: e.target.value })} error={form.cap.trim() !== "" && bar.cap === null ? "Write a number, such as 5 or 2.50." : undefined} />
          {bar.count > 1 ? <Field label="How many at once">{(f) => <Select id={f.id} label="How many at once" value={String(bar.parallel)} options={Array.from({ length: Math.min(bar.count, PARALLEL_MAX) }, (_, k) => ({ value: String(k + 1), label: String(k + 1) }))} onChange={(v) => p.onForm({ parallel: Number(v) })} />}</Field> : null}
          <Field label="Tries" help="More than one: if the first try of an issue does not pass every check, Loki makes the others and keeps the one the checks favour.">{(f) => <Select id={f.id} label="Tries" value={String(form.tries ?? 1)} options={["1", "2", "3", "4", "5", "6"].map((n) => ({ value: n, label: n }))} onChange={(v) => p.onForm({ tries: Number(v) })} />}</Field>
          {(form.tries ?? 1) > 1 ? <p className="lk-text lk-f2">Up to {form.tries} tries for each issue, so up to {form.tries} times the cost of each. {bar.cap === null ? "No cost limit is set." : "The cost you set holds for all tries of one issue together."}</p> : null}
          <p className="lk-text lk-f2">{costLine(bar, usd)}</p>
        </section></div>
      ) : null}
      {p.outcome ? (
        <section className="lk-sect" aria-label="Result of the start">
          <Note tone={p.outcome.ok ? "ok" : "bad"}>{p.outcome.text}</Note>
          {p.outcome.issues.map((a) => <p key={a.number} className="lk-text"><b>#{a.number}</b> {answerText(a)}</p>)}
        </section>
      ) : null}
    </section>
  );
}

const EMPTY: IssuesForm = { selected: [], cap: "", parallel: PARALLEL_DEFAULT, where: "managed", checkout: null };

/** Loads the open issues (on mount, after a start, and on Refresh; each load asks GitHub twice, so never on a timer). Repo.tsx keys the card by the
 *  repository, so another repository gets a new card; a start's answer that comes back after that is dropped (the alive check), never shown on it. */
export function IssuesCard({ repo }: { repo: string }) {
  const [st, setSt] = useState<IssuesState>({ data: null, err: null, loading: true });
  const [form, setForm] = useState<IssuesForm>(EMPTY);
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
    startIssues({ ...body, ...((form.tries ?? 1) > 1 ? { tries: form.tries } : {}) })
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
