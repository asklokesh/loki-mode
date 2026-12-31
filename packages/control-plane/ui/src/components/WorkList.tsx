// The Work page: rows of one line under four filters (All, Needs you, Running, Done), the piece of work beside them on a wide screen, and Table view with columns, cost
// and export. What is listed, how many there are in each state, the order and the pages are the server's answer (GET /v1/work with a state, a sort and a cursor,
// lib/data.ts useWorkIndex); this file only draws it. The whole view lives in the address (WORK_QUERY_KEYS): filters, sort, columns and the table switch.
// GET /v1/work takes one state, so Needs you is two reads (waiting, then ready), joined in that order.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ackWork, downloadWorkCsv, getViews, HttpError, ownsHub, saveView, type PieceState, type ProofLabel, type SavedView, type WorkIndexQuery, type WorkIndexResponse, type WorkItem, type WorkSort } from "../api";
import { authToken, base, getRequestedGoals, type RequestedGoal } from "../api";
import { ageText, AsOf, Bar, countText, durText, Empty, Loading, Money, Note, NotAllowed, Person, proofSay, proofWord, Quiet, RepoName, STATE_WORD, StillReading, Tag, Time } from "./Status";
import { LabelWord, StateWord } from "./LabelWord";
import { Mark } from "./Mark";
import { RequestDelivery, RequestOutcome, RequestedLearning, RequestedLearningLink, requestedOutcomeHistory, requestedRehearsalDelivery, requestedRehearsalEvidence } from "./Learning";
import { matchReceiverWorkspace, ReceiverRepositories } from "./PlanStep";
export { requestedOutcomeHistory, requestedRehearsalEvidence } from "./Learning";
import { StopRun } from "./WorkDetail";
import { BulkBar, DataTable, FilterBar, ListRow, ListRows, type Column, type FilterDef } from "./Table";
import { Button, Checkbox, CopyButton, Dialog, IconButton, MenuButton, Tabs, TextField, toast, type MenuItem, type TabItem } from "./Controls";
import { copyText } from "../lib/touch";
import { Jobs, useJobs } from "./Lines";
import { NOT_HERE } from "./Goals";
import { WideRows } from "./Wide";
import { Waiting } from "./Waiting";
import { goalLine, goalTitle, prWords, safePrHref, untitled, workHref, sigUnchecked, type GoalRow } from "../lib/model";
import { inFolder, readGoals, useKept, useNeeds, useWorkIndex, actionFailure, type GoalsState } from "../lib/data";
import { viewLink, withWorkReturn } from "../lib/nav";
import { pulse } from "../lib/pulse";
import { requestedGoalHref } from "../lib/started";
import { href, parse, setQuery, useRoute, withQuery, WORK_TABS, type WorkTab } from "../lib/router";

type Tab = WorkTab;
const TAB_WORD: Record<Tab, string> = { all: "All", needs: "Needs you", running: "Running", done: "Done" };
// the name href.state and a saved view know each tab and each choice of the State filter by
const TAB_NAME: Record<Tab, "all" | "needs" | "running" | "delivered"> = { all: "all", needs: "needs", running: "running", done: "delivered" };
const FILTER_STATE: Record<string, { name: "queued" | "ready" | "history"; state: PieceState }> = { queued: { name: "queued", state: "queued" }, ready: { name: "ready", state: "ready" }, history: { name: "history", state: "closed" } };
const TAB_STATES: Record<Tab, (PieceState | "all")[]> = { all: ["all"], needs: ["waiting", "ready"], running: ["running"], done: ["merged"] };
/** The states one tab reads, in the order their rows are drawn. A State filter replaces them; a value the server would refuse is ignored. */
export const statesOf = (tab: Tab, filter?: string): (PieceState | "all")[] => (filter && Object.hasOwn(FILTER_STATE, filter) ? [FILTER_STATE[filter]!.state] : TAB_STATES[tab]);
/** The number on a tab: the server's work counts and the goals of its states. Needs you is the count GET /v1/needs gives, the one the Needs you page lists. */
export const tabCount = (tab: Tab, counts: WorkIndexResponse["states"] | undefined, goals: (s: PieceState | "all") => readonly unknown[], needs: { count?: number; total: number } | null): number | undefined =>
  (tab === "needs" ? needs?.count ?? needs?.total : counts ? TAB_STATES[tab].reduce((sum, s) => sum + (counts[s] ?? 0) + goals(s).length, 0) : undefined);
/** Two reads as one list: each id once, the first one wins (a piece can move between the two reads). */
export const joinRows = (a: WorkItem[], b: WorkItem[]): WorkItem[] => {
  const seen = new Set<string>();
  return [...a, ...b].filter((i) => !seen.has(i.id) && !!seen.add(i.id));
};
// a finished goal is closed, not merged: nothing here has read that its pull request was merged
const GOAL_STATE: Record<GoalRow["bucket"], PieceState> = { needs: "waiting", running: "running", delivered: "closed", history: "closed" };
const AGES: readonly [string, string][] = [["1", "Last day"], ["7", "Last 7 days"], ["30", "Last 30 days"]];
const SORT_OF: Record<string, WorkSort> = { state: "age", updated: "updated", started: "started", cost: "cost", attempts: "attempts" };
const COL_OF: Record<WorkSort, string> = { age: "state", updated: "updated", started: "started", cost: "cost", attempts: "attempts", risk: "state" };
const LOOK_KEYS = ["person", "repo", "proof", "age", "q", "hidden"] as const;
const SAVED_KEYS: readonly string[] = [...LOOK_KEYS, "sort", "dir", "cols", "table"];
const SORTS: readonly [string, WorkSort, "asc" | "desc"][] = [["Recently updated", "updated", "desc"], ["Oldest update", "updated", "asc"], ["Newest start", "started", "desc"]];
const OPTIONAL = [["repo", "Repository"], ["proof", "Proof"], ["pr", "Pull request"], ["by", "Asked by"], ["cost", "Cost"], ["attempts", "Attempts"], ["started", "Started"], ["took", "Took"], ["model", "Model"]] as const;
const DEFAULT_ON = ["repo", "proof", "pr", "by", "cost"];

const workState = (i: WorkItem): PieceState => i.state ?? (i.bucket === "needs" ? "waiting" : i.bucket === "running" ? "running" : i.bucket === "delivered" ? "merged" : "closed");
const shortRepo = (r: string | null | undefined): string => (r ?? "").replace(/^github\.com\//, "");
/** What was asked; when the request could not be read, a plain sentence with the repository and the time, never a run id. */
export const titleOf = (i: WorkItem): string => (untitled(i) ? `Untitled start in ${shortRepo(i.origin_repo ?? i.folder) || "a repository"}${i.started_at ? `, ${ageText(i.started_at, Date.now(), false)}` : ""}` : i.title || i.issue_ref || "Untitled start");
const issueNo = (i: WorkItem): string => { const m = /#(\d+)$/.exec(i.issue_ref ?? ""); return m ? `#${m[1]}` : ""; };
const CLOSED_WORD: Record<string, string> = { stopped: "stopped", given_up: "gave up", pr_closed: "pull request closed", seen: "marked as seen" };

type Row = { id: string; item?: WorkItem; goal?: GoalRow };
/** The goals one tab holds: the search looks in the goal's own words and its repository. */
export const goalsOn = (programs: readonly GoalRow[], state: PieceState | "all", q = "", repo?: string | null): GoalRow[] => {
  const w = q.trim().toLowerCase();
  return programs.filter((g) => (state === "all" || GOAL_STATE[g.bucket] === state) && (!repo || g.repo === repo || g.origin === repo) && (!w || `${g.goal} ${g.origin ?? ""} ${g.repo ?? ""}`.toLowerCase().includes(w)));
};
/** A goal as a phone's row says it. */
const goalAddress = (g: Pick<GoalRow, "program_id" | "repo">): string => withQuery(href.goal(g.program_id), { repo: g.repo });
export const goalSummary = (g: GoalRow) => ({ state: GOAL_STATE[g.bucket], mark: <Mark state={g.bucket === "delivered" ? "ready" : GOAL_STATE[g.bucket]} say={goalLine(g)} />, title: goalTitle(g.goal), facts: `Long goal · ${shortRepo(g.origin ?? g.repo)} · ${goalLine(g)}`, href: goalAddress(g) });
/** The pull request's state as last read, its link, and when GitHub was asked. */
export function PrCell({ pr, of }: { pr: NonNullable<WorkItem["pr"]>; /** the row the link belongs to, so two rows' links are told apart */ of?: string }) {
  const url = safePrHref(pr.url), words = prWords(pr);
  return <span className="lk-line">{url ? <a className="lk-link" href={url} target="_blank" rel="noopener noreferrer" aria-label={of ? `${words}: ${of}` : undefined}>{words}</a> : words}<span className="lk-f3 lk-sm">{pr.checked_at ? <>checked <Time at={pr.checked_at} /></> : "check time unknown"}</span></span>;
}
const sealOf = (i: WorkItem) => <Mark state={workState(i)} label={i.proof?.label} proven={i.proof?.proven} total={i.proof?.total} />;
const labelOf = (i: WorkItem) => <LabelWord label={i.proof?.label} proven={i.proof?.proven} total={i.proof?.total} />;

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
      {g.error ? <Note tone="bad">Could not read the long goals: {g.error} <Button small onClick={() => readGoals(true)}>Try again</Button></Note> : null}
      {(g.data?.skipped ?? []).map((k) => <Note key={k.repo}>Could not read the goals in {k.repo}. {k.why}</Note>)}
    </>
  );
}

/** The second read of a tab that holds two states. It draws nothing: it is mounted only for such a tab, so no other tab pays a second GET. */
const keptRow = (i: unknown): i is WorkItem => !!i && typeof (i as WorkItem).id === "string" && !!(i as WorkItem).latest && typeof (i as WorkItem).latest === "object";

const requesterStatus: Record<RequestedGoal["phase"], [string, string]> = {
  queued: ["Queued", "The assigned worker and machine owner must accept the request before planning."],
  claimed: ["Worker claim recorded", "Wait for the machine owner to accept."],
  accepted: ["Owner accepted", "Planning can begin on the original assignment."],
  planning: ["Planning", "The machine owner reviews the plan and your outcome agreement."],
  approved: ["Plan approved", "The worker still needs to confirm continuation."],
  resuming: ["Continuation accepted", "The owner accepted continuation. The worker has yet to confirm execution."],
  executing: ["Worker execution recorded", "The original assignment has no confirmed result yet."],
  committed: ["Worker result recorded", "Ask the Hub owner for verification, delivery and the independent outcome evidence."],
  settled: ["Owner recorded existing output", "Ask the Hub owner to review the settled output and any separate outcome evidence."],
  reconcile: ["Current result unconfirmed", "Give the original request reference to the Hub owner for review before requesting another run."],
  cancelled: ["Request cancelled", "Ask the Hub owner about retained work before submitting a replacement."],
};

function pairedRequestHistoryMatches(row: RequestedGoal): boolean {
  const delivery = requestedRehearsalDelivery(row);
  if (row.rehearsal_delivery !== undefined && !delivery) return false;
  if (row.outcome_history === undefined) return row.rehearsal_evidence === undefined;
  if (!row.observer_configured) return false;
  const now = Date.now(), history = requestedOutcomeHistory(row, now);
  return !!history && !!delivery?.stages.some(stage => stage.environment === history.environment &&
    Date.parse(stage.recorded_at) <= Date.parse(history.observed_at)) &&
    (row.rehearsal_evidence === undefined || !!requestedRehearsalEvidence(row, now));
}

function RequestedGoals({ item, request, valid, learning }: { item?: string; request?: string; valid: boolean; learning?: string }) {
  const [again, setAgain] = useState(0);
  const token = authToken(), hub = base();
  const address = globalThis.location?.hash ?? "";
  const [pages, setPages] = useState<{ token: string | null; hub: string; anchors: string[] }>();
  const anchors = pages?.token === token && pages?.hub === hub ? pages.anchors : [];
  const cursor = item ? undefined : anchors.at(-1);
  const page = (next: string[], focusTitle = true) => {
    setPages({ token, hub, anchors: next });
    setAgain(n => n + 1);
    if (focusTitle) title.current?.focus();
  };
  const [read, setRead] = useState<{ token: string | null; hub: string; address: string; turn: number; cursor?: string;
    data: Awaited<ReturnType<typeof getRequestedGoals>> | "refresh" | null } | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const requestContent = useRef<HTMLDivElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (!valid) return;
    const scope = { token, hub, address, turn: again, cursor };
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => active && token === authToken() && hub === base() && address === location.hash;
    const clear = () => {
      active = false;
      if (timer) clearTimeout(timer);
      if (requestContent.current?.contains(document.activeElement)) title.current?.focus();
      setRead({ ...scope, data: "refresh" });
    };
    const onVisible = () => { if (document.visibilityState === "visible") clear(); };
    window.addEventListener("loki-hub-changed", clear);
    document.addEventListener("visibilitychange", onVisible);
    getRequestedGoals(item && request ? { item, request } : cursor ? { cursor } : undefined).then(async value => {
      if (!current()) return;
      const rows = value?.requests;
      const matches = Array.isArray(rows) && rows.length <= 25 && new Set(rows.map(row => row?.item_id)).size === rows.length &&
        new Set(rows.map(row => row?.request_ref)).size === rows.length && rows.every(row => row && Object.hasOwn(requesterStatus, row.phase) &&
          /^q-[0-9a-f-]{36}$/.test(row.item_id) && /^req-[0-9a-f-]{36}$/.test(row.request_ref) &&
          /^[0-9a-f]{64}$/.test(row.agreement_sha256) &&
          typeof row.title === "string" && typeof row.project === "string" && typeof row.repo === "string" &&
          Number.isFinite(Date.parse(row.created_at)) && Number.isFinite(Date.parse(row.updated_at)) &&
          row.agreement && typeof row.agreement.metric === "string" && ["increase", "decrease"].includes(row.agreement.direction) &&
          [row.agreement.baseline, row.agreement.target, row.agreement.window_seconds].every(Number.isFinite) &&
          typeof row.observer_configured === "boolean" &&
          (row.dependency === undefined || (!learning && row.receiver === undefined && row.observer_configured &&
            !!row.dependency && Object.keys(row.dependency).sort().join() === "read_only,state" &&
            row.dependency.read_only === true && ["required", "confirmed", "unconfirmed"].includes(row.dependency.state))) &&
          (row.receiver === undefined || (!!item && (!learning || (!!row.receiver && row.observer_configured &&
              row.outcome_history !== undefined && row.rehearsal_evidence !== undefined)) &&
            (row.receiver === null ? row.phase === "reconcile" && row.rehearsal_delivery === undefined &&
              row.outcome_history === undefined && row.rehearsal_evidence === undefined :
              !!row.receiver && Object.keys(row.receiver).sort().join() === "members,receiver_sha256" &&
              row.repo_key === row.receiver.members?.[0]?.host + "/" + row.repo &&
              pairedRequestHistoryMatches(row))))) &&
        typeof value.limited === "boolean" &&
        (value.next_cursor === undefined || value.next_cursor === null ||
          (!item && value.limited && typeof value.next_cursor === "string" && /^[a-zA-Z0-9_-]{40,384}$/.test(value.next_cursor) &&
           value.next_cursor !== cursor)) &&
        (!item || (rows.length === 1 && rows[0]?.item_id === item && rows[0].request_ref === request)) &&
        (!learning || (value.limited === false && value.next_cursor == null));
      const paired = matches && rows[0]?.receiver;
      if (paired) await matchReceiverWorkspace(paired, rows[0]!.repo);
      if (!current()) return;
      setRead({ ...scope, data: matches ? value : null });
      timer = setTimeout(clear, 30_000);
    }).catch(() => { if (current()) setRead({ ...scope, data: null }); });
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener("loki-hub-changed", clear);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [again, item, request, valid, token, hub, address, cursor, learning]);
  const state = read?.turn === again && read.token === token && read.hub === hub && read.address === address &&
    read.cursor === cursor ? read.data : undefined;
  const data = state && typeof state === "object" ? state : null;
  const when = (value: string) => <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
  return <section className="lk-scroll lk-pad" aria-labelledby="my-goal-requests">
    <h1 id="my-goal-requests" ref={title} tabIndex={-1}>{learning !== undefined ? "Request Learning" : item ? "Original goal request" : "My goal requests"}</h1>
    <div className="lk-line">
      <Button href={item ? requestedGoalHref() : href.view("all")} kind="plain">{item ? "All my goal requests" : "Back to Work"}</Button>
      {learning && valid && item && request ? <Button href={requestedGoalHref({ item, request })} kind="plain">Back to original request</Button> : null}
      {valid ? <Button busy={state === undefined} onClick={() => page(state === null ? [] : anchors, false)}>Refresh requests</Button> : null}
    </div>
    {!valid || state === null ? <Note tone="warn">The Hub could not confirm this request with your current access.{cursor ? " Refresh requests to reopen the latest page." : ""}</Note> :
      state === "refresh" ? <p role="status">Refresh to read current request evidence.</p> :
      !data ? <p role="status">Reading the original request evidence.</p> :
      !data.requests.length ? <p>{data.next_cursor || cursor ? "No requests were confirmed on this page." :
        "No goal requests are currently confirmed for you."}</p> : null}
    <div ref={requestContent}>{data?.requests.map(row => {
      if (learning) return <RequestedLearning key={row.item_id} row={row} evidence={learning} />;
      const [phase, next] = requesterStatus[row.phase], agreement = row.agreement;
      return <section className="lk-sect" key={row.item_id}>
        <h2 className="lk-long">{item ? row.title : <a href={requestedGoalHref({ item: row.item_id, request: row.request_ref })}>{row.title}</a>}</h2>
        <p><code className="lk-long">{row.repo}</code> in {row.project}</p>
        <p><strong>{phase}.</strong> {row.receiver && (row.phase === "committed" || row.phase === "settled")
          ? "The Hub recorded the local work. Review the rehearsal receipts and outcome evidence separately." : next}</p>
        <p>Accepted {when(row.created_at)}. Status recorded {when(row.updated_at)}.</p>
        <p><strong>Outcome agreement.</strong> {agreement.direction === "increase" ? "Increase" : "Decrease"}{" "}
          <code className="lk-long">{agreement.metric}</code> from {agreement.baseline} to {agreement.target}. Observation window {agreement.window_seconds} seconds.</p>
        {row.dependency ? <section className="lk-read" aria-label="Independent read-only check">
          <h3>Independent read-only check</h3>
          <p>{row.dependency.state === "confirmed" ? "The current independent report was confirmed. This check is separate from the overall outcome."
            : row.dependency.state === "required" ? "Awaiting a report from a separate read-only service."
            : "The current independent report could not be confirmed. Ask the Hub owner to review the original request."}</p>
        </section> : null}
        {row.receiver ? <section aria-label="Original repository scope" className="lk-read">
          <h3>Repositories in the original request</h3>
          <p>Only the first repository can receive changes. The integration check reads the second at its pinned commit.</p>
          <ReceiverRepositories members={row.receiver.members} />
          <details><summary className="lk-tap">Receiver reference</summary><code className="lk-long">{row.receiver.receiver_sha256}</code></details>
          {item && row.rehearsal_delivery ? <RequestDelivery row={row} /> : null}
          {row.observer_configured ? <RequestOutcome row={row} detail /> :
            !row.rehearsal_delivery ? <p>This request has no independent outcome observer.</p> : null}
        </section> : row.receiver === null
          ? <Note tone="warn">The Hub could not confirm both original checkouts and their evidence. Ask the owner to review this request.</Note>
          : <>{item ? <RequestDelivery row={row} /> : null}<RequestOutcome row={row} detail={!!item} /></>}
        {item && !row.dependency ? <RequestedLearningLink row={row} /> : null}
        <div className="lk-line lk-long"><code>{row.request_ref}</code><CopyButton small text={row.request_ref} what="request reference" /></div>
        <div className="lk-line lk-long"><code>{row.item_id}</code><CopyButton small text={row.item_id} what="queue item" /></div>
        <details><summary className="lk-tap">Agreement reference</summary><div className="lk-line lk-long">
          <code>{row.agreement_sha256}</code><CopyButton small text={row.agreement_sha256} what="outcome agreement digest" />
        </div></details>
      </section>;
    })}</div>
    {data && !item && (cursor || data.next_cursor) ? <nav aria-label="Goal request pages" className="lk-line">
      {cursor ? <Button onClick={() => page(anchors.slice(0, -1))}>Newer requests</Button> : null}
      {data.next_cursor && !anchors.includes(data.next_cursor) ?
        <Button onClick={() => page([...anchors, data.next_cursor!])}>Older requests</Button> : null}
    </nav> : null}
    {data?.limited && data.next_cursor === undefined ? <p>This Hub shows the latest page. Open a saved request link to see an older request.</p> : null}
  </section>;
}

export function WorkList({ goalsState, tick, folders = {}, onStart, canStart = true, me, beside, returnAddress, returnToken, assignmentInbox }: {
  goalsState?: GoalsState; tick: unknown; folders?: Readonly<Record<string, string>>; onStart?: () => void; canStart?: boolean; me?: string | null; beside?: ReactNode; returnAddress?: string | null; returnToken?: string | null;
  assignmentInbox?: string;
}) {
  const route = useRoute();
  // Keep the list's question while an item owns the address, within this viewer's shell.
  const lastList = useRef<{ tab: Tab; query: Record<string, string> }>({ tab: "all", query: {} });
  const sawList = useRef(false);
  if (!beside) {
    sawList.current = true;
    lastList.current = { tab: route.state ?? "all", query: route.query ?? {} };
  } else if (!sawList.current && returnAddress) {
    const restored = parse(returnAddress);
    lastList.current = { tab: restored.state ?? "all", query: restored.query ?? {} };
  }
  const detailHref = (item: WorkItem): string => withWorkReturn(workHref(item), returnToken);
  const goalHref = (goal: GoalRow): string => withWorkReturn(goalAddress(goal), returnToken);
  const { tab, query } = lastList.current, queryRef = useRef(query); queryRef.current = query;
  const requested = !beside && query["requests"] === "1";
  const recurring = !beside && query["view"] === "jobs", table = !beside && query["table"] === "1", stateQ = Object.hasOwn(FILTER_STATE, query["state"] ?? "") ? query["state"]! : "";
  const [tools, setTools] = useState(false), [expanded, setExpanded] = useState(false);
  const stream = useRef<HTMLDivElement>(null);
  const besideRef = useRef(!!beside); besideRef.current = !!beside;
  const put = useCallback((patch: Record<string, string | null | undefined>, keepOpen = false): void => {
    const { view, ...rest } = queryRef.current; // a saved view is a name for the address, not a part of it; view=jobs is what draws the jobs, so it stays
    const next = { ...rest, ...(view === "jobs" ? { view } : {}), ...(keepOpen ? {} : { open: null }), ...patch };
    // kept at once: Clear filters calls this once for each filter, and each call must see the one before
    queryRef.current = Object.fromEntries(Object.entries(next).filter((e): e is [string, string] => !!e[1]));
    // beside a piece the address is the piece's, and a State filter may be part of the list's path: both go to the list's own address
    if (besideRef.current || "state" in patch) location.hash = href.state(TAB_NAME[tab], queryRef.current);
    else setQuery(next);
  }, [tab]);
  const currentSearch = query["q"] ?? "";
  const listAddress = typeof location === "undefined" ? "" : location.hash;
  const [draft, setDraft] = useState({ base: listAddress, value: currentSearch });
  const qText = draft.base === listAddress ? draft.value : currentSearch;
  const setQText = (value: string): void => setDraft({ base: listAddress, value });
  const [selection, setSelection] = useState<{ of: string; ids: Set<string> } | null>(null), [saving, setSaving] = useState(false), [picking, setPicking] = useState(false), [adding, setAdding] = useState(false);
  useEffect(() => {
    if (qText === currentSearch) return;
    const timer = setTimeout(() => {
      if (location.hash === listAddress && (queryRef.current["q"] ?? "") === currentSearch) put({ q: qText.trim() || null });
    }, 300);
    return () => clearTimeout(timer);
  }, [qText, currentSearch, listAddress, put]);
  // an old link to an opened row goes to the piece itself
  useEffect(() => { if (!beside && !recurring && query["open"]) location.replace(withWorkReturn(href.work(query["open"]), returnToken)); }, [beside, recurring, query["open"]]); // eslint-disable-line react-hooks/exhaustive-deps

  const sortQ = query["sort"], sort: WorkSort = sortQ && Object.hasOwn(COL_OF, sortQ) ? (sortQ as WorkSort) : "updated", dir = query["dir"] === "asc" ? "asc" : "desc";
  const age = query["age"] ?? "", since = useMemo(() => (age && /^\d+$/.test(age) ? new Date(Date.now() - Number(age) * 86_400_000).toISOString().slice(0, 10) : undefined), [age]);
  const person = query["person"] === "me" ? me ?? undefined : query["person"];
  const needs = useNeeds(tick, { repo: query["repo"], person }).a;
  const states = statesOf(tab, stateQ), two = states.length > 1;
  const ask: WorkIndexQuery = useMemo(() => ({
    sort, dir, repo: query["repo"] ?? null, person: person ?? null, proof: (query["proof"] as ProofLabel | undefined) ?? null, q: query["q"], since, include_hidden: query["hidden"] === "1", limit: 50,
  }), [sort, dir, query["repo"], person, query["proof"], query["q"], since, query["hidden"]]);
  const w = useWorkIndex({ ...ask, state: states[0]! }, tick, !recurring && !requested), jobs = useJobs(tick);
  const second = useWorkIndex({ ...ask, state: states[1] ?? states[0]! }, tick, two && !recurring && !requested);
  const question = JSON.stringify([ask, states]);
  const sel = selection?.of === question ? selection.ids : new Set<string>();
  const setSel = (ids: Set<string>): void => setSelection({ of: question, ids });
  const complete = !!w.data && (!two || !!second.data);
  const failed = w.error ?? second.error;
  const readable = !w.denied && !second.denied;
  const read = useMemo(() => joinRows(w.rows, second.rows), [w.rows, second.rows]);
  const live = useMemo(() => (complete && !recurring && !failed ? { rows: read.slice(0, 50), states: w.data!.states } : null), [complete, recurring, failed, read, w.data]);
  const { shown, asOf } = useKept<{ rows: WorkItem[]; states: WorkIndexResponse["states"] }>(`work.index.${question}`, live);
  const kept = !complete && readable && Array.isArray(shown?.rows) ? shown.rows.filter(keptRow) : null;
  const list = readable ? kept ?? read : [];
  const counts = readable ? w.data?.states ?? shown?.states : undefined;
  const loading = w.loading || second.loading;
  const hasMore = complete && !failed && (w.hasMore || second.hasMore);
  const nextPage = w.hasMore ? w.more : second.more;
  const retry = (): void => { w.retry(); if (two) second.retry(); };
  const total = complete ? w.data!.total + (two ? second.data!.total : 0) : 0;
  const checking = w.data?.checking === true || (two && second.data?.checking === true);
  const liveActions = complete && !failed && !loading && !checking;
  const facets = readable ? w.data?.facets : undefined;

  const filtered = !!stateQ || LOOK_KEYS.some((k) => !!query[k]);
  // the other filters are ones a goal cannot answer
  const goalsFor = (state: PieceState | "all"): GoalRow[] => (["person", "proof", "age", "hidden"].some((k) => !!query[k]) ? [] : goalsOn(goalsState?.data?.programs ?? [], state, query["q"], query["repo"]));
  const without = (...keys: string[]): Record<string, string> => Object.fromEntries(Object.entries(query).filter(([k]) => !keys.includes(k)));
  // the server's counts leave the long goals out
  const tabs: TabItem[] = WORK_TABS.map((t) => ({ id: t, label: TAB_WORD[t], href: href.state(TAB_NAME[t], without("open", "view", "state")), count: tabCount(t, counts, goalsFor, needs) }));

  const goals = recurring || !readable ? [] : goalsFor(states[0]!);
  const rows: Row[] = [
    ...goals.map((g): Row => ({ id: `goal:${g.program_id}:${g.repo ?? ""}`, goal: g })),
    ...list.map((i): Row => ({ id: i.id, item: inFolder(i, i.latest.source_id, folders) })),
  ];
  const attemptKey = (r: Row): string => JSON.stringify([r.id, r.item?.latest.source_id, r.item?.latest.run_id]);

  const colsOn = query["cols"] ? new Set(query["cols"].split(",")) : null, show = (k: string): boolean => (colsOn ? colsOn.has(k) : DEFAULT_ON.includes(k));
  const choose = (k: string): void => { const on = new Set(colsOn ?? DEFAULT_ON); if (on.has(k)) on.delete(k); else on.add(k); put({ cols: [...on].join(",") || "none" }, true); };
  const from = (n: 1280 | 1400): 1280 | 1400 | undefined => (colsOn ? undefined : n);
  // Stop is the owner's on this machine (the stop route's scope), so no other viewer is shown one.
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    let live = true;
    ownsHub().then((yes) => { if (live) setOwner(yes); }, () => undefined);
    return () => { live = false; };
  }, []);
  const stopOf = (r: Row): ReactNode => (liveActions && owner && r.item && workState(r.item) === "running"
    ? <StopRun key={attemptKey(r)} small source={r.item.latest.source_id} run={r.item.latest.run_id} onChanged={() => { pulse(); retry(); }} /> : null);
  const columns: Column<Row>[] = [
    { key: "state", label: "State", w: 154, sortable: true, cell: (r) => <span className="lk-line" data-testid="state-mark">{r.goal ? goalSummary(r.goal).mark : sealOf(r.item!)}{STATE_WORD[r.goal ? GOAL_STATE[r.goal.bucket] : workState(r.item!)]}</span> },
    { key: "title", label: "Title", cell: (r) => {
      if (r.goal) { const g = r.goal; return <span className="lk-line"><a className="lk-name lk-cut lk-long" href={goalHref(g)}>{goalTitle(g.goal)}</a><Tag>Long goal</Tag></span>; }
      const i = r.item!, t = titleOf(i), why = i.closed_because ? CLOSED_WORD[i.closed_because] : "", n = issueNo(i);
      return <span className="lk-line"><a className="lk-name lk-cut lk-long" href={detailHref(i)}>{t}</a>{i.goal_id ? <Tag>Long goal</Tag> : null}{i.latest.job ? <Tag>Recurring</Tag> : null}{i.latest.started?.self ? <Tag>Started by Loki</Tag> : null}{n ? <span className="lk-f3">{n}</span> : null}{why ? <span className="lk-f3 lk-cut">{why}</span> : null}{sigUnchecked(i.proof) ? <span className="lk-f3">signature not checked</span> : null}</span>;
    } },
    ...(show("repo") ? [{ key: "repo", label: "Repository", w: 148, from: from(1280), cell: (r: Row) => <RepoName repo={r.goal ? r.goal.origin ?? r.goal.repo : r.item!.origin_repo ?? r.item!.folder ?? null} /> }] : []),
    ...(show("proof") ? [{ key: "proof", label: "Proof", w: 160, from: from(1280), cell: (r: Row) => (r.item ? <span title={proofSay(r.item.proof) || undefined}>{labelOf(r.item)}</span> : null) }] : []),
    ...(show("pr") ? [{ key: "pr", label: "Pull request", w: 180, from: from(1400), cell: (r: Row) => (r.item?.pr ? <PrCell pr={r.item.pr} of={titleOf(r.item)} /> : null) }] : []),
    ...(show("by") ? [{ key: "by", label: "Asked by", w: 100, from: from(1400), cell: (r: Row) => (r.item?.asked_by ? <Person name={r.item.asked_by} /> : null) }] : []),
    { key: "updated", label: "Updated", w: 104, num: true, sortable: true, cell: (r) => (r.item ? <Time at={r.item.updated_at ?? r.item.latest.started_at} /> : null) },
    ...(show("cost") ? [{ key: "cost", label: "Cost", w: 96, num: true, sortable: true, from: from(1400), cell: (r: Row) => (r.item ? <Money usd={r.item.cost_usd_total} /> : null) }] : []),
    ...(show("attempts") ? [{ key: "attempts", label: "Attempts", w: 92, num: true, sortable: true, cell: (r: Row) => r.item?.attempts ?? null }] : []),
    ...(show("started") ? [{ key: "started", label: "Started", w: 104, num: true, sortable: true, cell: (r: Row) => (r.item ? <Time at={r.item.started_at ?? r.item.latest.started_at} /> : null) }] : []),
    ...(show("took") ? [{ key: "took", label: "Took", w: 92, num: true, cell: (r: Row) => (r.item ? durText(r.item.latest.elapsed_s) : null) }] : []),
    ...(show("model") ? [{ key: "model", label: "Model", w: 120, cell: (r: Row) => r.item?.latest.model ?? null }] : []),
    ...(owner ? [{ key: "stop", label: "Stop", w: 110, cell: stopOf }] : []),
  ];

  const stateFilter: FilterDef = {
    key: "state", label: "State", value: stateQ ? [stateQ] : [],
    options: Object.entries(FILTER_STATE).map(([value, f]) => ({ value, label: STATE_WORD[f.state] })),
    onChange: (v) => { const f = FILTER_STATE[v[0] ?? ""]; if (f) location.hash = href.state(f.name, without("state", "open", "view")); else if (stateQ) put({ state: null }); },
  };
  const filters: FilterDef[] = [
    stateFilter,
    { key: "repo", label: "Repository", options: (facets?.repos ?? []).map((v) => ({ value: v.value, label: v.value })), value: query["repo"] ? [query["repo"]] : [], onChange: (v) => put({ repo: v[0] ?? null }) },
    { key: "person", label: "Person", options: [{ value: "me", label: "Me" }, ...(facets?.people ?? []).map((v) => ({ value: v.value, label: v.value }))], value: query["person"] ? [query["person"]] : [], onChange: (v) => put({ person: v[0] ?? null }) },
    { key: "proof", label: "Proof", options: (["verified", "tested", "not_proven", "failed", "not_checked"] as ProofLabel[]).map((v) => ({ value: v, label: proofWord(v)! })), value: query["proof"] ? [query["proof"]] : [], onChange: (v) => put({ proof: v[0] ?? null }) },
    { key: "age", label: "Age", options: AGES.map(([value, label]) => ({ value, label })), value: age ? [age] : [], onChange: (v) => put({ age: v[0] ?? null }) },
    ...((w.data?.hidden.count ?? 0) > 0 || query["hidden"] ? [{ key: "hidden", label: "Type", options: [{ value: "1", label: `Show command lines too${w.data?.hidden.count ? ` (${w.data.hidden.count})` : ""}` }], value: query["hidden"] ? ["1"] : [], onChange: (v: string[]) => put({ hidden: v[0] ?? null }) } satisfies FilterDef] : []),
  ];
  const here = href.state(stateQ ? FILTER_STATE[stateQ]!.name : TAB_NAME[tab], without("view", "state"));
  const [saved, setSaved] = useState<SavedView[]>([]);
  const loadViews = useCallback((): void => { getViews("work").then((r) => setSaved(r.views), () => undefined); }, []);
  useEffect(loadViews, [loadViews, tick]);
  const views = saved.map((v) => { const l = viewLink(v); return { id: v.id, label: l.label, href: l.href }; });
  const current = views.find((v) => sameView(v.href, here));
  const copyLink = (): void => { void copyText(beside ? new URL(here, location.href).href : location.href); };
  const exporter = (): void => { downloadWorkCsv(ask, states).then(() => toast({ text: "Saved a CSV with every row of this list" }), (e) => toast({ text: said(e), error: true })); };
  const sortBy = (k: string): void => { const s = SORT_OF[k]; if (s) put(s === sort ? { dir: dir === "desc" ? "asc" : "desc" } : { sort: s, dir: "desc" }); };

  // everything that is not a filter and not the work itself: one menu, in the head of the list beside a piece and in the bar of the page
  const moreItems: MenuItem[] = [
    { group: "Sort" }, ...SORTS.map(([label, s, d]): MenuItem => ({ label, checked: sort === s && dir === d, onSelect: () => put({ sort: s, dir: d }, true) })),
    ...(beside ? [] : [{ group: "Show as" }, { label: "List", checked: !table, onSelect: () => put({ table: null }, true) }, { label: "Table", checked: table, onSelect: () => put({ table: "1" }, true) }] satisfies MenuItem[]),
    ...(table ? [{ label: "Choose columns", icon: "cols", onSelect: () => setPicking(true) }] satisfies MenuItem[] : []),
    { group: "Views" }, ...views.map((v): MenuItem => ({ label: v.label, href: v.href, checked: v === current })),
    { label: "Recurring work", href: href.state("recurring") },
    { label: "Save view", icon: "save", onSelect: () => setSaving(true) }, { label: "Copy link", icon: "copy", onSelect: copyLink },
    "line", { label: "Export", icon: "get", onSelect: exporter },
  ];
  const moreMenu = <MenuButton align="end" small={!!beside} ariaLabel="More for this list" items={moreItems} search={views.length > 8} />;

  const chosen = (liveActions ? rows : []).filter((r) => r.item && sel.has(attemptKey(r))).map((r) => r.item!), waiting = chosen.filter((i) => workState(i) === "waiting");
  const [marking, setMarking] = useState(false), markingNow = useRef(false), mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const markSeen = async (): Promise<void> => {
    if (markingNow.current || !mounted.current) return;
    markingNow.current = true; setMarking(true);
    let n = 0, bad = "";
    for (const i of waiting) {
      if (!mounted.current) break;
      try { await ackWork(i.id, i.latest.run_id, i.latest.source_id); n++; }
      catch (e) { bad = actionFailure(e); if (e instanceof HttpError && (e.status === 401 || e.status === 403)) break; }
    }
    markingNow.current = false;
    if (!mounted.current) return;
    setMarking(false);
    setSel(new Set()); pulse(); retry();
    toast({ text: bad ? `Marked ${n} as seen. ${bad}` : `Marked ${n} as seen`, error: !!bad });
  };
  const bar = table && chosen.length > 0
    ? <BulkBar count={chosen.length} onClear={() => setSel(new Set())} note={waiting.length < chosen.length ? "Only work that waits on a person can be marked as seen" : undefined}>
        <Button icon="check" busy={marking} disabled={waiting.length === 0} reason="Only work that waits on a person can be marked as seen" onClick={() => void markSeen()}>Mark as seen</Button>
      </BulkBar>
    : <FilterBar compact filters={filters} search={{ value: qText, onChange: setQText }} more={beside ? undefined : moreMenu} />;

  /** One row as a line: the list draws it at every width, and Table view draws it on a phone. */
  const rowOf = (r: Row, prBeside = false) => {
    if (r.goal && beside) return { ...goalSummary(r.goal), href: goalHref(r.goal), right: null as ReactNode };
    if (r.goal) return { ...goalSummary(r.goal), href: goalHref(r.goal), facts: shortRepo(r.goal.origin ?? r.goal.repo), right: <Tag>Long goal</Tag> as ReactNode };
    const i = r.item!, s = workState(i), unread = s === "running" || s === "queued", more = proofSay(i.proof);
    if (beside) return {
      mark: sealOf(i), title: titleOf(i), href: detailHref(i),
      facts: [shortRepo(i.origin_repo ?? i.folder), STATE_WORD[s], !unread && more, i.latest.job && "Recurring"].filter(Boolean).join(" · "),
      right: <Time at={i.updated_at ?? i.latest.started_at} ago={false} /> as ReactNode,
    };
    return { mark: sealOf(i), title: titleOf(i), facts: [shortRepo(i.origin_repo ?? i.folder), unread ? "" : more, prBeside ? "" : prWords(i.pr)].filter(Boolean).join(" \u00b7 "), href: detailHref(i), right: <>{i.latest.job ? <Tag>Recurring</Tag> : null}{!i.proof ? <Bar w="s" /> : unread ? <StateWord word={STATE_WORD[s]} weight="quiet" /> : labelOf(i)}<Time at={i.updated_at ?? i.latest.started_at} ago={false} /></> as ReactNode };
  };
  const openedGoalRepo = route.query?.["repo"];
  const roster = goalsState?.data;
  const legacyGoalUnique = !!route.goal && !openedGoalRepo && !!roster && (!("fresh" in roster) || roster.fresh !== false) && !goalsState?.error &&
    roster.programs.filter((g) => g.program_id === route.goal).length === 1;
  const identityMatches = (r: Row): boolean => r.goal ? route.goal === r.goal.program_id &&
    (openedGoalRepo ? openedGoalRepo === r.goal.repo : legacyGoalUnique) : !!r.item && (
    (!!route.work && (route.work.id === r.item.id || route.work.id === r.item.change_id)) ||
    (!!route.run && route.run.source === r.item.latest.source_id && route.run.run === r.item.latest.run_id)
  );
  // Keep the same list, sort, and cursor while stepping. Never guess an adjacent
  // item for a deep link that is outside the current page of results.
  const matched = beside ? rows.filter(identityMatches) : [];
  const selected = matched.length === 1 ? matched[0] : undefined, index = selected ? rows.indexOf(selected) : -1;
  const previous = rows[index - 1], next = index >= 0 ? rows[index + 1] : undefined;
  // Next at the end of the rows read so far reads the next page and goes on to its first piece
  const [stepFrom, setStepFrom] = useState<string | null>(null), stepping = !!selected && stepFrom === selected.id;
  const nextHref = next ? rowOf(next).href : null;
  useEffect(() => {
    if (stepFrom === null) return;
    if (!stepping) { setStepFrom(null); return; }
    if (nextHref) { setStepFrom(null); location.hash = nextHref; }
    else if (failed || (!loading && !hasMore)) setStepFrom(null);
    else if (!loading) more.current?.();
  }, [stepFrom, stepping, nextHref, loading, hasMore, failed]);
  const itemKey = route.work ? `work:${route.work.id}` : route.run ? `run:${route.run.source}/${route.run.run}` : JSON.stringify(["goal", route.goal, openedGoalRepo]);
  useEffect(() => {
    if (!expanded && selected) stream.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [expanded, selected?.id]);
  const narrowed = `${TAB_WORD[tab]}${filtered ? ", filtered" : ""}`;
  const stateTabs = <Tabs label="State" current={recurring ? "all" : tab} tabs={tabs} />;

  const notAllowed = !readable;
  const reading = !complete && list.length === 0; // an empty list this browser kept is no claim that nothing is there now
  const readAt = kept ? asOf : w.readAt;
  const empty = filtered
    ? <Empty title="Nothing matches." action={<Button onClick={() => put({ repo: null, person: null, proof: null, age: null, q: null, hidden: null, state: null })}>Clear filters</Button>} />
    : <Empty title={EMPTY[tab]} action={tab === "all" && canStart && onStart ? <Button onClick={onStart}>New work</Button> : undefined} />;
  const error = !failed ? null : notAllowed && list.length === 0
    ? <div className="lk-pad"><NotAllowed>Your sign-in may not read the work of this Hub. Ask the person who runs it.</NotAllowed></div>
    : <div className="lk-pad"><Quiet action={<Button small onClick={retry}>Try again</Button>}>{list.length ? <>Could not refresh the work list.{readAt !== null ? <> Showing the list read <Time at={readAt} />.</> : null}</> : "The work list could not be read."}</Quiet></div>;
  const sentinel = useRef<HTMLDivElement>(null), more = useRef(nextPage); more.current = nextPage;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || loading || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) more.current?.(); });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, list.length]);

  if (requested) {
    const item = query["item"], request = query["request"], learning = query["learn-evidence"];
    const selectors = new URLSearchParams(listAddress.split("?")[1] ?? "");
    const valid = selectors.getAll("item").length <= 1 && selectors.getAll("request").length <= 1 &&
      ((item === undefined && request === undefined) ||
        (/^q-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item ?? "") &&
         /^req-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(request ?? "")));
    const validLearning = !selectors.has("learn-evidence") || (selectors.getAll("learn-evidence").length === 1 &&
      selectors.getAll("requests").length === 1 && !!item && !!request && /^(?!0+$)[a-f0-9]{64}$/.test(learning ?? ""));
    return <RequestedGoals key={JSON.stringify([item, request, valid, learning])} item={item} request={request}
      valid={valid && validLearning} learning={learning} />;
  }
  const listing = (
    <>
      {beside ? (
        <div className="lk-line lk-pad" data-workstream-head="">
          <h2>Workstream</h2>
          <span className="lk-grow">{complete && total + goals.length > 0 ? <Tag>{countText(total + goals.length)}</Tag> : null}</span>
          <Button kind="plain" small icon="filter" aria-label={`Filter work: ${narrowed}`} aria-expanded={tools} onClick={() => setTools(!tools)}>{narrowed}</Button>
          {moreMenu}
        </div>
      ) : <>{stateTabs}{assignmentInbox || w.data?.caps?.assigned_goals === true ? <div className="lk-pad lk-line">
        {assignmentInbox ? <Button href={assignmentInbox} small>Goal assignments</Button> : null}
        {w.data?.caps?.assigned_goals === true ? <Button href={requestedGoalHref()} small>My goal requests</Button> : null}
      </div> : null}</>}
      {recurring ? <Jobs jobs={jobs} openId={query["open"] ?? null} onOpen={(id) => put({ open: id }, true)} onClose={() => put({ open: null }, true)} canAdd={canStart} adding={adding} setAdding={setAdding} me={me} /> : (
        <>
          {!beside ? bar : tools ? <div data-workstream-tools="">{stateTabs}{bar}</div> : null}
          <GoalsNotes g={goalsState} />
          {w.data?.goal_overlaps ? <Overlaps o={w.data.goal_overlaps} /> : null}
          {!beside ? <WideRows /> : null}
          {!beside && tab === "all" ? <Waiting repo={query["repo"]} /> : null}
          <StillReading what="the work list" on={loading && !complete} />
          {error}
          {checking && !failed ? <Quiet action={<Button small onClick={retry}>Refresh work</Button>}>The Hub is checking pull request status. Work actions are paused until the list refreshes.</Quiet> : null}
          <div ref={stream} className="lk-scroll" tabIndex={0} role="region" aria-label="List of work" aria-busy={loading}>
            {kept ? <div className="lk-rows"><AsOf at={asOf} /></div> : null}
            {reading && !failed ? <Loading what="the work list" rows={3} />
              : rows.length === 0 ? (failed ? null : empty)
                : table ? <DataTable<Row> label="Work" columns={columns} rows={rows} rowId={attemptKey} sort={{ key: COL_OF[sort], dir }} onSort={sortBy} hrefOf={(r) => (r.goal ? goalHref(r.goal) : detailHref(r.item!))}
                    select={liveActions ? { ids: sel, onChange: setSel, column: true, canSelect: (r) => !!r.item } : undefined} summary={(r) => rowOf(r)} onNeedMore={() => { if (hasMore && !loading) nextPage?.(); }} />
                  : <ListRows label="Work">{rows.map((r) => {
                    const pr = beside ? null : r.item?.pr, s = rowOf(r, !!pr), stop = stopOf(r), line = <ListRow key={r.id} href={s.href} mark={s.mark} title={s.title} facts={s.facts} right={s.right} current={selected === r} />;
                    // a row is one link, so its Stop stands beside it and its pull request under it, never inside
                    const row = stop ? <div key={r.id} className="lk-line"><div className="lk-grow">{line}</div>{stop}</div> : line;
                    return pr ? <div key={r.id} className="lk-prrow">{row}<div className="lk-pad lk-sm"><PrCell pr={pr} of={s.title} /></div></div> : row;
                  })}</ListRows>}
            {hasMore ? <div ref={sentinel} aria-hidden="true" data-testid="more-sentinel" /> : null}
            {!beside && !hasMore && total > 0 ? <p className="lk-pad lk-f3 lk-sm">{countText(total)} in all{tab === "needs" && !filtered && (needs?.count ?? 0) > total ? <> here. <a className="lk-link" href={href.home()}>Home lists everything that needs you</a></> : null}</p> : null}
          </div>
        </>
      )}
      {picking && table ? <Dialog title="Choose columns" slim onClose={() => setPicking(false)} foot={<Button kind="main" onClick={() => setPicking(false)}>Done</Button>}>
        {OPTIONAL.map(([key, label]) => <Checkbox key={key} label={label} checked={show(key)} onChange={() => choose(key)} />)}
      </Dialog> : null}
      {saving ? <SaveView query={{ state: stateQ ? FILTER_STATE[stateQ]!.name : TAB_NAME[tab], ...Object.fromEntries(Object.entries(query).filter(([k]) => SAVED_KEYS.includes(k))) }} onClose={(ok) => { setSaving(false); if (ok) { loadViews(); pulse(); } }} /> : null}
    </>
  );
  if (!beside) return listing;
  const repo = selected?.goal?.origin ?? selected?.goal?.repo ?? selected?.item?.origin_repo ?? selected?.item?.folder;
  return (
    <div className="lk-beside" data-expanded={expanded}>
      <div className="lk-beside-list" data-workstream="">{listing}</div>
      <div className="lk-beside-detail" data-work-focus="">
        <nav className="lk-line" aria-label="Workstream navigation" data-work-nav="">
          <IconButton label={expanded ? "Show workstream" : "Hide workstream"} icon="panel" aria-expanded={!expanded} onClick={() => setExpanded(!expanded)} />
          <Button kind="plain" small icon="back" href={here}>Back to list</Button>
          <span className="lk-grow lk-cut lk-f2">{shortRepo(repo)}</span>
          {previous ? <IconButton label="Previous work" icon="up" href={rowOf(previous).href} /> : null}
          {next ? <IconButton label="Next work" icon="dn" href={rowOf(next).href} />
            : index >= 0 && (hasMore || stepping) ? <IconButton label="Next work" icon="dn" busy={stepping} onClick={() => setStepFrom(selected!.id)} /> : null}
        </nav>
        <Fragment key={itemKey}>{beside}</Fragment>
      </div>
    </div>
  );
}

/** Which open goals change the same repository. A goal that could not be compared is said, never counted as no overlap. */
export function Overlaps({ o }: { o: NonNullable<WorkIndexResponse["goal_overlaps"]> }) {
  return (
    <div className="lk-note" role="status" data-testid="goal-overlaps"><span className="lk-long">
      {o.shared.map((s) => <p key={s.repo}>More than one open goal changes {s.repo}: {s.goals.map((g, i) => <Fragment key={g.program_id}>{i ? ", " : ""}<a className="lk-link lk-tap" href={href.goal(g.program_id)}>{goalTitle(g.goal)}</a></Fragment>)}.</p>)}
      {o.unread > 0 ? <p>{o.unread} {o.unread === 1 ? "open goal" : "open goals"} could not be compared, so there may be more overlap.</p> : null}
    </span></div>
  );
}

const EMPTY: Record<Tab, string> = { all: "No work yet. Start something.", needs: "Nothing needs you.", running: "Nothing is running.", done: "Nothing is merged yet." };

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
