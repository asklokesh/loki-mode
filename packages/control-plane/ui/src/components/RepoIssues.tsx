// The repository page's Issues tab: the repository's open GitHub issues (GET /v1/repos/issues) with a check box each, and a bar that starts
// one run per picked issue (POST /v1/repos/start-issues). New file beside Repo.tsx: the card has its own loading, selection and result state, and
// Repo.tsx stays the page that lays the cards out. IssuesView is pure in its props so a test draws it from fixed data; IssuesCard loads and posts.
import { useCallback, useEffect, useRef, useState } from "react";
import { authToken, base, getIssueStartReceipt, getQueuedIssueRun, getRepoIssues, getStartRequest, getWorkCaps, HttpError, newRequestId, probeWhoami, startIssues, type IssueAnswer, type IssueRunReference, type IssueStartReceipt, type IssuesResponse, type WhoAmI, type WorkCaps } from "../api";
import { ago, canDo, startQueueLine } from "../lib/model";
import { useLive } from "../lib/touch";
import { Field, Button, Radio, Select, TextField, Tip } from "./Controls";
import { BacklogGroups } from "./BacklogGroups";
import { href } from "../lib/router";
import { Empty, ErrorNote, Note, Tag, Time } from "./Status";
import { BulkBar, DataTable, FilterBar, usePhone, type Column } from "./Table";
import { usd } from "../lib/pages";
import { answerText, capWords, costLine, ISSUES_AT_ONCE, issueBlock, keepSelected, outcomeText, PARALLEL_DEFAULT, PARALLEL_MAX, selectable, startBar, startBody, type StartForm } from "../lib/issues";

export interface IssuesState { data: IssuesResponse | null; err: string | null; loading: boolean }
export interface StartOutcome { ok: boolean; text: string; issues: IssueAnswer[]; references?: IssueRunReference[]; poll?: string; cap?: string; retained?: boolean; referencesHeld?: boolean }

const runKey = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const requestKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type PendingIssues = { id: string; selection: string };
type IssueInbox = { key: string; repo: string; current(): boolean };
const recentKey = (inbox: IssueInbox): string => inbox.key + ".accepted.github.com";
const canonicalRepo = (value: string): string | null => {
  const slug = value.trim().toLowerCase().replace(/^github\.com\//, "").replace(/\.git$/, "");
  return /^[a-z0-9][a-z0-9._-]*\/[a-z0-9._-]+$/.test(slug) && !slug.endsWith("/.") && !slug.endsWith("/..") ? slug : null;
};
async function fingerprint(value: unknown): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}
const issueSelection = (numbers: readonly number[]): Promise<string> => fingerprint([...numbers].sort((a, b) => a - b));
async function issueInbox(repo: string): Promise<IssueInbox> {
  const token = authToken(), hub = base(), current = () => token === authToken() && hub === base();
  const { status, body } = await probeWhoami(), who = body as WhoAmI | null;
  const seat = (status === 404 && !token?.startsWith("lkt_")) || (status === 200 && who?.kind === "owner") ? ["owner"]
    : status === 200 && who?.kind === "user" && who.org && who.user ? [who.org, who.user] : null;
  if (!seat || !current() || !globalThis.crypto?.subtle) throw new Error("Confirm your Hub sign-in in a secure browser context.");
  const key = "loki.issue-batch." + await fingerprint([hub, seat, repo]);
  if (!current()) throw new Error("The Hub sign-in changed.");
  return { key, repo, current };
}
function startReference(value: unknown): PendingIssues {
  const saved = value as Partial<PendingIssues> | null;
  if (!saved || typeof saved.id !== "string" || !requestKey.test(saved.id) || typeof saved.selection !== "string" || !/^[a-f0-9]{64}$/.test(saved.selection))
    throw new Error("The saved issue start reference could not be read.");
  return { id: saved.id, selection: saved.selection };
}

/** Each transaction serializes reads, reservations and exact-ID clears across browser tabs. */
function issueInboxRecord(inbox: IssueInbox, edit?: (saved: PendingIssues | null) => PendingIssues | null,
    mode?: "read-accepted" | "retain-on-clear"): Promise<PendingIssues | null> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB || !inbox.current()) { reject(new Error("The issue start inbox is unavailable for this sign-in.")); return; }
    const open = indexedDB.open("loki-start-requests", 1);
    let blocked = false;
    const unavailable = () => reject(new Error("The browser could not read or save the issue start reference. Check site storage."));
    open.onblocked = () => { blocked = true; unavailable(); };
    open.onerror = unavailable;
    open.onupgradeneeded = () => open.result.createObjectStore("pending");
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); return; }
      let tx: IDBTransaction;
      try { tx = db.transaction("pending", "readwrite", { durability: "strict" }); }
      catch { db.close(); unavailable(); return; }
      const table = tx.objectStore("pending"), read = table.get(mode === "read-accepted" ? recentKey(inbox) : inbox.key);
      let next: PendingIssues | null = null, changed = false, legacy: string | null = null;
      tx.onabort = () => { db.close(); unavailable(); };
      tx.oncomplete = () => {
        db.close();
        try { if (legacy && sessionStorage.getItem(inbox.key) === legacy) sessionStorage.removeItem(inbox.key); } catch { /* The shared record still holds the request. */ }
        if (changed && typeof BroadcastChannel === "function") {
          try { const channel = new BroadcastChannel(inbox.key); channel.postMessage("refresh"); channel.close(); } catch { /* Focus also refreshes the inbox. */ }
        }
        resolve(next);
      };
      read.onsuccess = () => {
        try {
          if (!inbox.current()) throw new Error("The Hub sign-in changed.");
          const raw: unknown = read.result;
          if (mode === "read-accepted") {
            next = raw === undefined ? null : startReference(raw);
            return;
          }
          const previous = raw as { closed?: unknown } | undefined;
          const closed = typeof previous?.closed === "string" && requestKey.test(previous.closed) ? previous.closed : null;
          const shared = raw === undefined || closed ? null : startReference(raw);
          legacy = sessionStorage.getItem(inbox.key);
          const old = legacy === null ? null : startReference(JSON.parse(legacy));
          if (old && raw !== undefined && old.id !== (shared?.id ?? closed))
            throw new Error("Another retained issue start conflicts with this tab’s older request. Review repository work before starting another batch.");
          const saved = shared ?? (raw === undefined ? old : null);
          next = edit ? edit(saved) : saved;
          changed = next !== saved || (raw === undefined && !!next);
          if (changed) {
            if (!next && saved && mode === "retain-on-clear") table.put(saved, recentKey(inbox));
            table.put(next ?? { closed: saved!.id }, inbox.key);
          }
        } catch (error) { reject(error); tx.abort(); }
      };
    };
  });
}
export function scopedIssueReferences(issues: readonly IssueAnswer[], references: readonly IssueRunReference[]): IssueRunReference[] {
  if (!Array.isArray(references)) return [];
  const exact = issues.flatMap((issue): IssueRunReference[] => {
    if (issue.status !== "started" && issue.status !== "queued") return [];
    const matches = references.filter(r => r?.number === issue.number);
    if (matches.length > 1) return [{ number: issue.number, state: "ambiguous" }];
    const match = matches[0];
    if (!match) return [];
    if (match.state === "exact" && typeof match.run_id === "string" && typeof match.source_id === "string" &&
        runKey.test(match.run_id) && runKey.test(match.source_id) &&
        !match.run_id.includes("..") && !match.source_id.includes("..")) return [match];
    return ["pending", "missing", "ambiguous"].includes(match.state) ? [match] : [];
  });
  const key = (r: Extract<IssueRunReference, { state: "exact" }>) => JSON.stringify([r.source_id, r.run_id]);
  const duplicates = new Set<string>(), seen = new Set<string>();
  for (const r of exact) if (r.state === "exact") {
    const id = key(r);
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return exact.map(r => r.state === "exact" && duplicates.has(key(r)) ? { number: r.number, state: "ambiguous" } : r);
}

export function issueAnswersMatch(numbers: readonly number[], issues: readonly IssueAnswer[]): boolean {
  if (!Array.isArray(issues) || issues.length !== numbers.length) return false;
  const remaining = new Set(numbers);
  return issues.every(i => !!i && ["started", "queued", "skipped", "refused"].includes(i.status) && remaining.delete(i.number));
}

export async function originalIssueBatch(receipt: IssueStartReceipt, selection: string): Promise<StartOutcome> {
  if (receipt.state !== "accepted" && receipt.state !== "refused")
    throw new Error("The Hub has no conclusive result for the original issue start.");
  const { issues, poll } = receipt.issue_batch ?? {};
  const numbers = Array.isArray(issues) ? issues.map(i => i?.number) : [];
  if (!issues || !numbers.length || numbers.some(n => !Number.isSafeInteger(n) || n <= 0) || !issueAnswersMatch(numbers, issues) ||
      await issueSelection(numbers) !== selection ||
      (receipt.state === "accepted") !== issues.some(i => i.status === "started" || i.status === "queued"))
    throw new Error("The retained receipt did not match the original issue selection.");
  if (receipt.mode === "queued" ? issues.some(i => i.status === "started" || (i.status === "queued" && (!i.item_id || !/^q-[a-f0-9-]{36}$/.test(i.item_id)))) :
      receipt.mode !== "local" || issues.some(i => i.status === "queued"))
    throw new Error("The retained receipt did not identify the original issue items.");
  const localWatch = receipt.mode === "local" && typeof poll === "string" &&
    /^\/v1\/start-requests\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(poll) && !poll.includes("..");
  const hasRetainedRuns = Object.hasOwn(receipt, "issue_runs");
  const reported = receipt.issue_runs;
  const started = issues.filter(i => i.status === "started");
  const exact = hasRetainedRuns && receipt.mode === "local" && receipt.state === "accepted" && Array.isArray(reported) &&
    reported.length <= started.length && reported.every(ref => ref?.state === "exact" &&
      Object.keys(ref).sort().join(",") === "number,run_id,source_id,state")
    ? scopedIssueReferences(started, reported) : undefined;
  const clean = exact && exact.length === reported?.length && exact.every(ref => ref.state === "exact");
  return { ok: receipt.state === "accepted", issues, ...(localWatch && !hasRetainedRuns ? { poll } : {}),
    references: clean ? exact : [], ...(hasRetainedRuns && !clean ? { referencesHeld: true } : {}),
    ...(receipt.state === "accepted" ? { retained: true } : {}),
    text: receipt.state === "accepted" ? "The Hub confirmed acceptance of the original issue batch." : "The Hub recorded that none of the selected issues started." };
}

export async function reopenAcceptedIssueBatch(repo: string, saved: PendingIssues): Promise<StartOutcome> {
  const batch = await originalIssueBatch(await getIssueStartReceipt(saved.id, repo), saved.selection);
  if (!batch.ok) throw new Error("The accepted issue batch could not be confirmed.");
  return batch;
}

function exactIssueSummary(outcome: StartOutcome): string {
  const accepted = outcome.issues.filter((issue) => issue.status === "started");
  if (!accepted.length) return outcome.text;
  const exact = accepted.filter((issue) => outcome.references?.some((ref) => ref.number === issue.number && ref.state === "exact")).length;
  const cap = outcome.cap ? ` Requested budget: ${outcome.cap}.` : "";
  return `${accepted.length} ${accepted.length === 1 ? "issue accepted" : "issues accepted"} by the Hub. ${exact} of ${accepted.length} linked to a recorded run.${cap}`;
}
/** The start form with the tries asked for each issue (absent or 1: one try). */
export type IssuesForm = StartForm & { tries?: number };
export interface IssuesViewProps {
  onReadReferences?: () => void; readingReferences?: boolean; referenceError?: string | null;
  recovery?: { pending: boolean; locked: boolean; checking: boolean; error: string | null; onRead: () => void };
  repo: string; st: IssuesState; form: IssuesForm; busy: boolean; outcome: StartOutcome | null; now?: number;
  /** what this Hub can do (GET /v1/work caps): Start is off with canDo's reason when it cannot start or queue; null (an older server) leaves it on */
  caps?: WorkCaps | null;
  onToggle: (n: number) => void; onClear: () => void; onForm: (p: Partial<IssuesForm>) => void; onStart: () => void; onRefresh: () => void;
}

/** The reason the list itself turns Start off: it did not load, this machine cannot start runs of the repository, or this Hub can neither start
 *  nor queue a run (lib/model.ts canDo). Null when it can start. */
export function listBlock(st: IssuesState, caps: WorkCaps | null = null): string | null {
  const can = canDo("start", caps);
  if (!can.ok) return can.why;
  if (st.loading) return "Refresh is in progress. Wait for the current issue list before starting.";
  if (st.err || !st.data) return st.err ? "The issue list did not load, so Loki cannot tell which issues are free. Refresh first." : "The issue list is still loading.";
  if (st.data.can_start === false) return st.data.cannot_start_why || "This machine cannot start runs of this repository yet.";
  return null;
}

/** The table's new set of ticked rows, capped at one start's most: rows already picked stay, new ones fill the room left. */
export const pickIssues = (chosen: readonly number[], ids: ReadonlySet<string>): number[] =>
  [...chosen.filter((n) => ids.has(String(n))), ...[...ids].map(Number).filter((n) => !chosen.includes(n))].slice(0, ISSUES_AT_ONCE);
export function IssuesView(p: IssuesViewProps) {
  const { st, form, now } = p, d = st.data;
  const blocked = p.recovery?.pending ? "Check the original issue start before starting another batch here."
    : p.recovery?.locked ? "The original issue request inbox is unavailable. Check your Hub sign-in and browser storage."
      : listBlock(st, p.caps ?? null);
  const queueLine = startQueueLine(p.caps);
  const references = p.outcome ? scopedIssueReferences(p.outcome.issues, p.outcome.references ?? []) : [];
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
        right={<Button icon="running" busy={st.loading} onClick={p.onRefresh} aria-label={`Refresh issues for ${p.repo}`}>Refresh</Button>} />
      {blocked && !st.err && d ? <Note tone="warn">{blocked}</Note> : null}
      {p.recovery?.pending ? <div className="lk-sect">
        <p>The previous issue batch may already have started. Checking the original request only reads its retained status.</p>
        <Button small busy={p.recovery.checking} onClick={p.recovery.onRead}>Check original issue start</Button>
        <p><a className="lk-link" href={href.repo(p.repo)}>See this repository’s work</a></p>
      </div> : null}
      {p.recovery?.error ? <Note tone="warn">{p.recovery.error}</Note> : null}
      {d && !d.prs_checked ? <Note tone="warn">Loki could not read the open pull requests of {d.repo}, so it cannot tell which issues are already in review. Starting is off until a refresh can read them.</Note> : null}
      {d?.truncated ? <p className="lk-f3 lk-xs">Showing the {d.issues.length} newest open issues. {d.repo} has more on GitHub.</p> : null}
      {form.selected.length > 0 && d && !st.err ? (
        <BulkBar count={form.selected.length} onClear={p.onClear} note={bar.why ?? queueLine ?? undefined}>
          <Button kind="main" disabled={!bar.canStart || p.readingReferences} busy={p.busy} onClick={p.onStart}>{p.busy ? "Starting" : `Start ${bar.count} ${bar.count === 1 ? "issue" : "issues"}`}</Button>
        </BulkBar>
      ) : null}
      <div className="lk-scroll" tabIndex={0} role="region" aria-label="Open issues of the repository">
        <BacklogGroups repo={p.repo} />
        <DataTable label="Open issues" columns={phone ? cols.filter((c) => c.key === "issue") : cols} rows={d?.issues ?? []} rowId={(i) => String(i.number)} flush wrap={phone}
          loading={!d && !st.err}
          error={st.err ? <ErrorNote title="The issues did not load" what={st.err} action={<Button onClick={p.onRefresh}>Try again</Button>} /> : undefined}
          empty={<Empty small icon="list" title="No open issues">{p.repo} has no open issues on GitHub. <a className="lk-link" href={href.repo(p.repo)}>Open repository work</a></Empty>}
          select={{ ids: chosen, column: true, canSelect: (i) => !st.loading && !p.busy && issueBlock(i) === null && d?.can_start !== false,
            onChange: (ids) => { const next = new Set(pickIssues(form.selected, ids)); for (const n of new Set([...form.selected, ...next])) if (form.selected.includes(n) !== next.has(n)) p.onToggle(n); } }} />
      </div>
      {form.selected.length > 0 && d && !st.err ? (
        <div className="lk-pad"><section className="lk-sect" aria-label="Start the selected issues">
          <h2>How to start them</h2>
          <p className="lk-text">{form.where === "checkout" ? `From ${where.find((w) => w.value === form.checkout)?.label ?? "a folder on this machine"}` : "In Loki's own copy of the repository"}, {bar.count > 1 ? `${bar.parallel} at once, ` : ""}{(form.tries ?? 1) > 1 ? `up to ${form.tries} tries` : "one try"} for each issue. {costLine(bar, usd)}</p>
          <details><summary className="lk-tap">Change how they start</summary>
          <Radio name="iss-where" label="In Loki's own copy of the repository on this machine" checked={form.where === "managed"} onChange={() => p.onForm({ where: "managed" })} />
          {checkouts.length === 0 ? <p className="lk-f3 lk-xs">No folder on this machine has run Loki on this repository yet.</p> : (
            <>
              <Radio name="iss-where" label="From a folder on this machine" checked={form.where === "checkout"} onChange={() => p.onForm({ where: "checkout", checkout: form.checkout ?? checkouts[0]?.id ?? null })} />
              {form.where === "checkout" ? <><Field label="Folder to start from">{(f) => <Select id={f.id} label="Folder to start from" value={form.checkout} options={where} onChange={(v) => p.onForm({ checkout: v || null })} />}</Field><p className="lk-f3 lk-xs">Each run works in its own copy of it. Changes you have not committed are not included, and the folder is not changed.</p></> : null}
            </>
          )}
          <TextField label="Cost cap per run in USD (optional)" help="Leave empty and each run continues until it is done." inputMode="decimal" placeholder="No cap" value={form.cap} onChange={(e) => p.onForm({ cap: e.target.value })} error={bar.capInvalid ? "Write a number, such as 5 or 2.50." : undefined} />
          {bar.count > 1 ? <Field label="How many at once">{(f) => <Select id={f.id} label="How many at once" value={String(bar.parallel)} options={Array.from({ length: Math.min(bar.count, PARALLEL_MAX) }, (_, k) => ({ value: String(k + 1), label: String(k + 1) }))} onChange={(v) => p.onForm({ parallel: Number(v) })} />}</Field> : null}
          <Field label="Tries" help="More than one: if the first try of an issue does not pass every check, Loki makes the others and keeps the one the checks favour.">{(f) => <Select id={f.id} label="Tries" value={String(form.tries ?? 1)} options={["1", "2", "3", "4", "5", "6"].map((n) => ({ value: n, label: n }))} onChange={(v) => p.onForm({ tries: Number(v) })} />}</Field>
          </details>
          {(form.tries ?? 1) > 1 ? <p className="lk-text lk-f2">Up to {form.tries} tries for each issue, so up to {form.tries} times the cost of each. {bar.cap === null ? "No cost limit is set." : "The cost you set holds for all tries of one issue together."}</p> : null}
        </section></div>
      ) : null}
      {p.outcome ? (
        <section className="lk-sect" aria-label="Result of the start">
          <Note tone={p.outcome.ok ? "ok" : "bad"}>{exactIssueSummary({ ...p.outcome,
            references })}</Note>
          {p.outcome.issues.some((a) => a.status === "started" || a.status === "queued") ? <p><a className="lk-link" href={href.repo(p.repo)}>See this repository’s work</a></p> : null}
          {p.outcome.issues.map((a) => {
            const ref = references.find(r => r.number === a.number);
            const state = a.status === "started"
              ? ref?.state === "exact" ? "Started." : "Accepted by the Hub."
              : answerText(a);
            return <p key={a.number} className="lk-text"><b>#{a.number}</b> {state} {ref?.state === "exact"
              ? <a className="lk-link" href={href.run(ref.source_id, ref.run_id)} aria-label={`Open the run for issue ${a.number}`}>Open run</a>
              : ref?.state === "ambiguous" ? "Multiple runs match this start. Open repository work to review them."
              : ref?.state === "missing" ? "This request has ended. No matching run is recorded yet."
              : ref?.state === "pending" ? "Waiting for a recorded run."
              : a.status === "queued" && a.item_id ? <>Queue item <code>{a.item_id}</code>. A run reference has not been reported here.</>
              : a.status === "started" ? "No exact run reference was returned." : null}</p>;
          })}
          {p.outcome.referencesHeld ? <Note tone="warn">The retained run references could not be confirmed. Refresh or review this repository’s work.</Note> : null}
          {(p.outcome.retained || p.outcome.poll || p.outcome.issues.some((a) => a.status === "queued" && a.item_id)) && p.onReadReferences ? <Button small busy={p.readingReferences} onClick={p.onReadReferences}>Refresh run references</Button> : null}
        </section>
      ) : null}
      {p.referenceError ? <ErrorNote what={p.referenceError} /> : null}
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
  const starting = useRef(false);
  const [inbox, setInbox] = useState<IssueInbox | null>(null), [pending, setPending] = useState<PendingIssues | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false), checkingRef = useRef(false);
  const [recentRead, setRecentRead] = useState(0);
  const [outcome, setOutcome] = useState<(StartOutcome & { scope: IssueInbox; requestId: string; selection: string }) | null>(null);
  const [readingReferences, setReadingReferences] = useState(false), [referenceError, setReferenceError] = useState<string | null>(null);
  const readingRef = useRef(false);
  const [caps, setCaps] = useState<WorkCaps | null>(null);
  const seq = useRef(0), scopeGeneration = useRef(0), actionGeneration = useRef(0), alive = useRef(true);
  const seenRecent = useRef<{ key: string; id: string | null } | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback((): void => {
    const my = ++seq.current;
    setSt((o) => ({ ...o, loading: true }));
    getRepoIssues(repo, true).then((d) => { if (my !== seq.current || !alive.current) return; setSt({ data: d, err: null, loading: false }); setForm((f) => ({ ...f, selected: keepSelected(f.selected, d.issues) })); })
      .catch((e: unknown) => {
        if (my !== seq.current || !alive.current) return;
        if (e instanceof HttpError && [401, 403, 404].includes(e.status)) {
          scopeGeneration.current++;
          setOutcome(null); setReferenceError(null); setForm(EMPTY);
        }
        setSt({ data: null, err: (e as Error).message || "Could not load the open issues.", loading: false });
      });
  }, [repo]);
  useEffect(() => { if (repo) load(); }, [repo, load]);
  useEffect(() => { getWorkCaps().then((c) => { if (alive.current) setCaps(c); }).catch(() => { if (alive.current) setCaps(null); }); }, [repo]);
  const requestedRepo = canonicalRepo(repo), resolvedRepo = st.data ? canonicalRepo(st.data.key) : null;
  const repoScope = requestedRepo ?? resolvedRepo;
  const mismatchedRepo = !!(requestedRepo && resolvedRepo && requestedRepo !== resolvedRepo);
  const activeInbox = !mismatchedRepo && inbox?.repo === repoScope && inbox.current() ? inbox : null;
  // The server's two-part repository route names GitHub.com even when its issue list is unavailable.
  const hostedRepo = activeInbox &&
    (st.data ? typeof st.data.key === "string" && st.data.key.toLowerCase() === `github.com/${activeInbox.repo}` : requestedRepo === activeInbox.repo)
    ? activeInbox : null;
  useEffect(() => {
    if (!repoScope || mismatchedRepo) return;
    let live = true;
    void issueInbox(repoScope).then(async next => {
      const saved = await issueInboxRecord(next);
      if (!live || !next.current()) return;
      setPending(saved); setRecoveryError(null); setInbox(next); setStorageReady(true);
    }).catch(e => { if (live) setRecoveryError((e as Error).message); });
    return () => { live = false; };
  }, [repoScope, mismatchedRepo]);
  const reread = useRef<() => void>(() => {});
  useEffect(() => {
    if (!activeInbox) return;
    let live = true, turn = 0, channel: BroadcastChannel | null = null;
    const refresh = () => {
      if (!activeInbox.current() || document.visibilityState !== "visible") return;
      const thisRead = ++turn;
      void issueInboxRecord(activeInbox).then(saved => {
        if (live && thisRead === turn && activeInbox.current()) { setPending(saved); setStorageReady(true); }
      }, (e: Error) => {
        if (live && thisRead === turn && activeInbox.current()) { setStorageReady(false); setRecoveryError(e.message); }
      });
      void issueInboxRecord(activeInbox, undefined, "read-accepted").then(saved => {
        if (live && thisRead === turn && activeInbox.current() &&
            seenRecent.current?.key === activeInbox.key && seenRecent.current.id !== (saved?.id ?? null)) {
          seenRecent.current = { key: activeInbox.key, id: saved?.id ?? null };
          setOutcome(old => old?.scope === activeInbox && old.ok && old.requestId !== saved?.id ? null : old);
          setRecentRead(n => n + 1);
        }
      }, () => {
        if (live && thisRead === turn && activeInbox.current())
          setOutcome(old => old?.scope === activeInbox && old.ok ? null : old);
      });
    };
    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(activeInbox.key);
        channel.onmessage = e => { if (e.data === "refresh") { refresh(); setRecentRead(n => n + 1); } };
      }
      catch { /* Focus and visibility still refresh the shared record. */ }
    }
    const reveal = () => {
      refresh();
      if (document.visibilityState === "visible") setRecentRead(n => n + 1);
    };
    window.addEventListener("focus", reveal);
    document.addEventListener("visibilitychange", reveal);
    reread.current = refresh;
    refresh();
    return () => {
      live = false; channel?.close(); reread.current = () => {};
      window.removeEventListener("focus", reveal);
      document.removeEventListener("visibilitychange", reveal);
    };
  }, [activeInbox]);
  useLive(() => reread.current(), 15_000, !!activeInbox, activeInbox?.key);
  useEffect(() => {
    if (!hostedRepo) return;
    let live = true;
    const generation = scopeGeneration.current;
    const action = actionGeneration.current;
    const current = () => live && hostedRepo.current() && generation === scopeGeneration.current && action === actionGeneration.current;
    setOutcome(old => old?.scope === hostedRepo && old.ok ? null : old);
    void (async () => {
      const saved = await issueInboxRecord(hostedRepo, undefined, "read-accepted");
      if (!current()) return;
      seenRecent.current = { key: hostedRepo.key, id: saved?.id ?? null };
      if (!saved) return;
      const batch = await reopenAcceptedIssueBatch(hostedRepo.repo, saved);
      const latest = await issueInboxRecord(hostedRepo, undefined, "read-accepted");
      if (!current() || latest?.id !== saved.id || latest.selection !== saved.selection || starting.current || checkingRef.current) return;
      setOutcome({ ...batch, scope: hostedRepo, requestId: saved.id, selection: saved.selection });
      setReferenceError(null);
    })().catch(() => {
      if (current() && !starting.current && !checkingRef.current) {
        setReferenceError("The last accepted issue batch could not be reopened. Check your access or review this repository’s work.");
      }
    });
    return () => { live = false; };
  }, [hostedRepo, recentRead]);
  const clear = async (scope: IssueInbox, id: string, accepted = false): Promise<boolean> => {
    let matched = false;
    const saved = await issueInboxRecord(scope, old => {
      matched = old?.id === id;
      return matched ? null : old;
    }, accepted ? "retain-on-clear" : undefined);
    if (matched && accepted) seenRecent.current = { key: scope.key, id };
    if (scope.current() && alive.current) setPending(saved);
    return matched && saved === null;
  };
  const readPending = (): void => {
    const scope = hostedRepo;
    if (!scope || !pending || checkingRef.current || starting.current) return;
    actionGeneration.current++;
    checkingRef.current = true; setChecking(true); setRecoveryError(null);
    const generation = scopeGeneration.current;
    const current = () => scope.current() && alive.current && generation === scopeGeneration.current;
    void (async () => {
      if ((await issueInboxRecord(scope))?.id !== pending.id || !current()) return;
      const batch = await originalIssueBatch(await getIssueStartReceipt(pending.id, scope.repo), pending.selection);
      if ((await issueInboxRecord(scope))?.id !== pending.id || !current()) return;
      if (!current() || !await clear(scope, pending.id, batch.ok) || !current()) return;
      setOutcome({ ...batch, scope, requestId: pending.id, selection: pending.selection });
      setForm(f => ({ ...f, selected: [] }));
      load();
    })().catch((e: unknown) => {
      if (current()) setRecoveryError(e instanceof HttpError ? "The original receipt is unavailable to this sign-in. Review repository work before taking further action; this request stays held." : `${(e as Error).message} This request stays held.`);
    }).finally(() => { checkingRef.current = false; if (alive.current) setChecking(false); });
  };
  const readReferences = (): void => {
    if (!outcome || outcome.scope !== hostedRepo || readingRef.current || starting.current) return;
    const scope = outcome.scope;
    const generation = scopeGeneration.current;
    const current = () => alive.current && scope.current() && scopeGeneration.current === generation;
    const sameRequest = async () => {
      if (!outcome.retained) return true;
      const saved = await issueInboxRecord(scope, undefined, "read-accepted");
      return saved?.id === outcome.requestId && saved.selection === outcome.selection;
    };
    const checking = { ...outcome, references: [] };
    readingRef.current = true;
    setOutcome(checking); setReadingReferences(true); setReferenceError(null);
    void (async () => {
      if (!await sameRequest()) throw new Error("The retained issue request changed.");
      if (!current()) return;
      const batch = outcome.retained ? await reopenAcceptedIssueBatch(scope.repo, { id: outcome.requestId, selection: outcome.selection }) : outcome;
      if (!current()) return;
      if (batch.issues.length !== outcome.issues.length || batch.issues.some(issue => !outcome.issues.some(original =>
        original.number === issue.number && original.status === issue.status && original.item_id === issue.item_id)))
        throw new Error("The retained receipt returned different issue items.");
      const poll = batch.poll;
      const local = batch.issues.filter(issue => issue.status === "started");
      const reads: Promise<IssueRunReference[]>[] = poll && local.length ? [getStartRequest(poll, true).then((r) => {
        if (poll !== "/v1/start-requests/" + r.id || r.kind !== "run.start_issues") throw new Error("The Hub returned a different issue start request.");
        return scopedIssueReferences(local, r.issue_runs ?? []);
      })] : [];
      for (const issue of batch.issues) {
        if (issue.status !== "queued" || !issue.item_id) continue;
        reads.push(getQueuedIssueRun(issue.item_id).then((r) => r?.number === issue.number ? [r] : []));
      }
      const results = await Promise.allSettled(reads);
      if (!await sameRequest()) throw new Error("The retained issue request changed.");
      if (!current()) return;
      const refs = [...(outcome.retained ? batch.references ?? [] : []),
        ...results.flatMap(result => result.status === "fulfilled" ? result.value : [])];
      setOutcome(o => o === checking ? { ...o, referencesHeld: batch.referencesHeld, references: scopedIssueReferences(batch.issues, refs) } : o);
      if (results.some((result) => result.status === "rejected")) setReferenceError("Some run references could not be refreshed. Check access or try again.");
    })().catch(() => {
      if (!current()) return;
      setOutcome(o => o === checking ? null : o);
      setReferenceError("The original issue receipt could not be confirmed. Review this repository’s work.");
    }).finally(() => { readingRef.current = false; if (alive.current) setReadingReferences(false); });
  };
  const start = async (): Promise<void> => {
    const scope = hostedRepo;
    const body = startBody(repo, form, st.data ? st.data.prs_checked : true, listBlock(st, caps));
    if (!scope || !storageReady || pending || mismatchedRepo || !body || starting.current || readingRef.current || checkingRef.current) return;
    actionGeneration.current++;
    const generation = scopeGeneration.current;
    starting.current = true;
    setBusy(true); setOutcome(null); setReferenceError(null);
    setRecoveryError(null);
    const current = () => scope.current() && alive.current && generation === scopeGeneration.current;
    let submitted: PendingIssues | null = null;
    try {
      const request = { id: newRequestId(), selection: await issueSelection(body.numbers) };
      if (!current()) return;
      if (!requestKey.test(request.id)) throw new Error("The browser could not create a request reference.");
      const saved = await issueInboxRecord(scope, old => old ?? request);
      if (!current()) return;
      setPending(saved);
      if (saved?.id !== request.id) return;
      submitted = request;
      const r = await startIssues({ ...body, repo: scope.repo, request_id: request.id, ...((form.tries ?? 1) > 1 ? { tries: form.tries } : {}) });
      if (!current()) return;
      if (!r || typeof r.ok !== "boolean" || (r.client_request_id !== undefined && r.client_request_id !== request.id) || !issueAnswersMatch(body.numbers, r.issues) ||
          r.ok !== r.issues.some(i => i.status === "started" || i.status === "queued")) throw new Error("The Hub did not confirm the selected issues.");
      if (!await clear(scope, request.id, r.ok && r.client_request_id === request.id) || !current()) return;
      const cap = capWords(body.per_run_usd, body.numbers.length, usd);
      setOutcome({ scope, requestId: request.id, selection: request.selection, ok: r.ok, text: outcomeText(r.ok, r.issues, r.ok ? undefined : r.error, cap), issues: r.issues,
        ...(r.ok ? { references: scopedIssueReferences(r.issues.filter(issue => issue.status === "started"), r.issue_runs ?? []), poll: r.poll, cap,
          retained: r.client_request_id === request.id } : {}) });
      if (r.ok) setForm((f) => ({ ...f, selected: [] }));
    } catch (e: unknown) {
      if (!current()) return;
      const refused = e instanceof HttpError && ([400, 401, 403, 413].includes(e.status) || e.code === "start_request_unavailable" || e.code === "stopped");
      if (submitted && !refused) {
        try { const saved = await issueInboxRecord(scope); if (current()) setPending(saved); }
        catch { if (current()) setStorageReady(false); }
        if (!current()) return;
        setRecoveryError("The Hub did not confirm this issue start. Check the original request before starting another.");
      } else {
        if (submitted) {
          try { await clear(scope, submitted.id); }
          catch { setRecoveryError("The browser could not confirm whether the issue fence was cleared. Check the original request."); return; }
        }
        setRecoveryError(e instanceof Error ? e.message : "The start could not be sent.");
      }
    } finally {
      starting.current = false;
      if (alive.current) { setBusy(false); if (current()) load(); }
    }
  };
  return (
    <IssuesView repo={repo} st={st} form={form} busy={busy} outcome={outcome?.scope === hostedRepo ? outcome : null} caps={caps}
      recovery={{ pending: !!hostedRepo && !!pending, locked: !hostedRepo || !storageReady, checking, error: recoveryError, onRead: readPending }}
      onReadReferences={readReferences} readingReferences={readingReferences} referenceError={referenceError}
      onToggle={(n) => setForm((f) => ({ ...f, selected: f.selected.includes(n) ? f.selected.filter((x) => x !== n) : [...f.selected, n] }))}
      onClear={() => setForm((f) => ({ ...f, selected: [] }))}
      onForm={(q) => setForm((f) => ({ ...f, ...q }))} onStart={() => void start()}
      onRefresh={() => { load(); setRecentRead(n => n + 1); }} />
  );
}
