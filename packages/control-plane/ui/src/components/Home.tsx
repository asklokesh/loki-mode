// Overview uses the same needs queue and work indexes as the detail pages. Counts never come from a page of rows.
// HomeView is pure in its props; Home asks for each list itself and shows the rows this browser saw last, marked with their age, until the answer is in.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { authToken, base, closeGoalWithoutReplay, get, getHandedGoals, getMe, getOpenGoalItems, previewGoalClose, type GoalCloseReview, type OwnGoalItem, getQuestionState, HttpError, type Need, type PieceState, type QuestionState, type Viewer, type WorkIndexResponse, type WorkItem } from "../api";
import { getBacklog } from "../lib/backlog";
import { actionFailure, inFolder, outcomeUnknown, useGoals, useKept, useNeeds, useWorkIndex } from "../lib/data";
import { hubGet, missingFrom, type DoctorCheck, type FirstWork, type Missing } from "../lib/pages";
import { href, questionOf, setQuery, useRoute, withQuery } from "../lib/router";
import { Bars, Tile, Tiles } from "./Chart";
import { Icon } from "./Icon";
import { amountText, goalTitle, outcomeReading, STAGES, stageIndex, type GoalRow } from "../lib/model";
import { Button, CopyButton, Dialog, MenuButton, Tabs, TextField, type MenuItem } from "./Controls";
import { NeedsView, type NeedsViewProps } from "./NeedsYou";
import { Proposals } from "./Proposals";
import { CustomerEffect } from "./CustomerEffect";
import { firstSentence } from "./QuestionCard";
import { NEW_WORK } from "./Shell";
import { StartBox } from "./StartBox";
import { byName } from "../lib/wide";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { ageText, AsOf, Bar, Count, proofSay, STATE_WORD, Note, Quiet, StillReading, Time } from "./Status";
import { ListRow, ListRows } from "./Table";

/** The examples. One about a repository is offered only when there is one, and chooses it: with none chosen, words start a new app. */
const TRY: readonly { text: string; inRepo: boolean }[] = [
  { text: "Build a small to-do app", inRepo: false },
  { text: "Fix an open issue in one of my repositories", inRepo: true },
  { text: "Explain this repository to me", inRepo: true },
];

function StoreSample({ repos }: { repos: string[] }) {
  const [selected, select] = useState("");
  const repo = repos.includes(selected) ? selected : repos[0];
  return (
    <details className="lk-block">
      <summary>Try the sample</summary>
      <h2>Offline delivery tour</h2>
      <p>Simulated results only. No checks count toward your project.</p>
      <p>Seven items are in stock. The shelf and catalog should both subtract reservations.</p>
      <details>
        <summary>Inspect the staging hold</summary>
        <p>Staging waited for a healthy preview. With four reserved, the shelf showed seven available instead of three. HTTP 200 did not prove the count was right.</p>
        <p>After the fix, both views passed the reservation checks. In staging, five reserved left two available. Production still needed review.</p>
      </details>
      <p>Run the signed tour in disposable repositories with <code>loki tour --delivery</code>.</p>
      {repos.length > 1 ? <label>Return to repository
        <select className="lk-in" value={repo} onChange={e => select(e.target.value)}>
          {repos.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label> : null}
      {repo ? <a href={href.repo(repo)}>Open {repo}</a> : <a href={href.hub("repos")}>Choose a repository</a>}
    </details>
  );
}

export interface HomeList { readAt?: number | null; rows: WorkItem[] | null; asOf: number | null; error: string | null; onRetry: () => void }

function resultHref(work: WorkItem): string | null {
  const attempt = work.shown ?? (work.attempts === 1 ? work.latest : null);
  return attempt ? href.run(attempt.source_id, attempt.run_id) : null;
}

/** The list filter of this page's address: every read and every link to another list carries it. */
type Picked = { repo?: string; person?: string };

/** Who asked, what it cost and, while it runs, when the run was last heard. A cost the server could not add up is said as unknown, never as 0. */
function rowFacts(w: WorkItem, done: boolean): string[] {
  return [
    w.asked_by ? `asked by ${byName(w.asked_by)}` : "",
    w.cost_usd_total === null ? "cost unknown" : typeof w.cost_usd_total === "number" ? amountText(w.cost_usd_total) : "",
    done ? proofSay(w.proof) : w.updated_at && Date.parse(w.updated_at) > 0 ? `last heard ${ageText(w.updated_at)}` : "last heard unknown",
  ];
}

function Short({ title, list, done = false, queued = false, selected, picked = {} }: { title: string; list: HomeList; done?: boolean; /** work the server holds as queued, a run that waits to be taken again: nothing is drawn when there is none */ queued?: boolean; selected?: boolean; picked?: Picked }) {
  const filtered = !!(picked.repo || picked.person);
  const { asOf, error, onRetry } = list, readAt = asOf ?? list.readAt ?? null;
  // an empty list this browser kept is no claim that nothing is there now: it reads as still loading
  const rows = list.rows && !list.rows.length && asOf !== null && !error ? null : list.rows;
  if (queued && !rows?.length && !error) return null;
  if (rows && rows.length === 0 && !error) return selected ? <Quiet action={<Button kind="plain" small href={href.state("all", picked)}>Browse work</Button>}>{filtered ? (done ? "Nothing matching this filter has merged." : "Nothing matching this filter is running.") : done ? "Nothing has merged yet." : "Nothing is running."}</Quiet> : null;
  return (
    <section className="lk-list" aria-label={title}>
      <div className="lk-list-head"><h2>{title}</h2><AsOf at={asOf} />{done ? <a href={href.state("delivered", picked)}>All merged</a> : queued ? <a href={href.state("queued", picked)}>All queued</a> : null}</div>
      {error ? <Quiet action={<Button small kind="plain" onClick={onRetry}>Try again</Button>}>Could not refresh: {error}{rows?.length && readAt !== null ? <> Showing the list read <Time at={readAt} />.</> : null}</Quiet> : null}
      {!rows && !error ? <><Bar w="l" /><Bar w="l" /><Bar w="l" /><StillReading what="the work list" on /></> : null}
      {rows?.length ? (
        <ListRows label={title}>
          {rows.map((w) => {
            // a merged row is dated by its merge: updated_at is the run's last event, which is not when it was merged
            const at = done ? w.pr?.merged_at : w.started_at ?? w.latest.started_at;
            const step = stageIndex(w.latest.current_stage, -1), stage = STAGES[step], after = step >= 0 ? STAGES[step + 1] : undefined;
            return <ListRow key={w.id} href={(done && resultHref(w)) || href.work(w.id)} mark={<Mark state={w.state ?? (done ? "merged" : "running")} label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} />} title={firstSentence(w.title || w.issue_ref || "Untitled work", 160)}
              facts={[(w.origin_repo ?? w.folder ?? "").replace(/^github\.com\//, ""), ...(queued ? [w.asked_by ? `asked by ${byName(w.asked_by)}` : "", "waiting to run again"] : rowFacts(w, done))].filter(Boolean).join(" \u00b7 ")}
              right={<>{done ? <LabelWord label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} /> : stage ? (after ? `${stage}, then ${after}` : stage) : null}{done && !at ? <span className="lk-f3">merge time unknown</span> : <Time at={at} ago={false} />}</>} />;
          })}
        </ListRows>
      ) : null}
    </section>
  );
}

/** The first available decision follows the server's priority order. With nothing to decide, follow or read, the next thing to do is new work. */
function Focus({ needs, running, done, query, said, quiet, onNew }: Pick<HomeViewProps, "needs" | "running" | "done"> & { /** another part of the page holds the one main button */ quiet: boolean; /** absent: this viewer may not start work */ onNew?: () => void; query: Record<string, string>; /** the list below already says a failed read */ said: boolean }) {
  const a = needs.a;
  if (needs.error && !a && !said) return <Quiet action={<Button small kind="plain" onClick={needs.onRetry}>Try again</Button>}>{needs.denied ? "This sign-in may not read the decisions, so what needs you is unknown." : "Decisions could not be read, so what needs you is unknown."}</Quiet>;
  if (needs.error || needs.stale || query.kind || query.open || query.run) return null;
  if (!a) return <section data-focus="" aria-label="Reading priorities" aria-busy="true"><Bar w="s" /><Bar w="l" /><Bar w="m" /><StillReading what="what needs you" on /></section>;
  const card = (a.queue ?? a.items)[0], others = a.can?.answer === false ? a.others : 0, waiting = others ? 0 : a.count ?? a.total, kind = quiet ? "quiet" : "main";
  const current = !running.error && running.asOf === null ? running.rows?.[0] : null;
  const merged = !done.error && done.asOf === null ? done.rows?.[0] : null;
  const next = current ?? merged;
  const review = !current && merged ? resultHref(merged) : null;
  const showNeeds = (n?: Need) => setQuery({ ...query, flow: "needs", open: n ? `${n.id} ${n.goal?.repo ?? ""}`.trim() : null, run: null });
  return (
    <section data-focus="" data-needs-summary="" aria-label="Next action">
      <div className="lk-notes lk-long">
        <h2>{card ? firstSentence(card.about || card.title || card.why, 115) : waiting ? "Review the decision queue" : next ? firstSentence(next.title || next.issue_ref || "Untitled work", 120) : others ? `${others} waiting on other people` : "No decisions waiting"}</h2>
        {card ? <p className="lk-text lk-f2">{card.why}</p> : next && !waiting ? <p className="lk-f2">{current ? "In progress" : "Recently merged"}</p> : null}
      </div>
      <footer className="lk-line">
        {card || waiting ? <Button kind={kind} onClick={() => showNeeds(card)}>{card?.kind === "question" ? "Review question" : card ? "Review details" : "Open decisions"} <Icon id="right" /></Button>
          : !next && onNew ? <Button kind={kind} icon="plus" onClick={onNew}>{NEW_WORK}</Button>
          : <Button kind={kind} href={review ?? (next ? href.work(next.id) : href.state("all", { repo: query.repo, person: query.person }))}>{current ? "Follow work" : review ? "Review result" : merged ? "Open work" : "Browse work"} <Icon id="right" /></Button>}
        {card ? <span className="lk-sm lk-f3"><Time at={card.at} /></span> : null}
      </footer>
    </section>
  );
}

function Pipeline({ index, running, picked }: Pick<HomeViewProps, "index" | "running"> & { picked: Picked }) {
  const counts = index?.states;
  const paths = { queued: "queued", running: "running", waiting: "needs", ready: "ready", merged: "delivered", closed: "history" } as const;
  if (!counts || !counts.all || running.error) return null;
  const items = (Object.keys(paths) as PieceState[]).map((s) => ({
    key: s, label: STATE_WORD[s], n: counts[s], text: counts[s].toLocaleString(), rows: href.state(paths[s], picked),
  }));
  const repos = index?.facets?.repos;
  return (
    <aside className="lk-rail lk-blocks" aria-label="Work across the Hub">
      <section className="lk-block">
        <h2>Pipeline</h2>
        <p className="lk-f3 lk-sm">{picked.repo || picked.person ? "Filtered work" : "All work"}, all time, by its state now.</p>
        <Bars items={items} aria="Work by state" onOpen={(path) => { location.hash = path; }} />
        {running.readAt != null ? <p className="lk-f3 lk-sm">Counted <Time at={new Date(running.readAt).toISOString()} /></p> : null}
      </section>
      {repos?.length ? <section className="lk-block">
        <h2>Repositories</h2>
        <ListRows label="Work by repository">{repos.slice(0, 5).map(({ value, n }) => <ListRow key={value} href={href.state("all", { repo: value })} icon="repo" title={value.replace(/^github\.com\//, "")} right={<><Count n={n} /> <Icon id="right" /></>} />)}</ListRows>
      </section> : null}
    </aside>
  );
}

/** What finished goals last measured: misses that have not recovered first. A last reading, never a claim about now. */
function Measured({ goals }: { goals: NonNullable<HomeViewProps["goals"]> }) {
  const open = (g: GoalRow): number => { const l = g.outcome_finish!.last!; return (l.direction === "increase" ? l.value < l.target : l.value > l.target) ? 1 : 0; };
  const rows = goals.rows.filter((g) => g.outcome_finish?.last).sort((a, b) => open(b) - open(a) || b.outcome_finish!.last!.observed_at.localeCompare(a.outcome_finish!.last!.observed_at));
  if (goals.elsewhere) return <p className="lk-f3 lk-sm">Goals and their measured outcomes are shown on the Hub's own machine.</p>;
  if (!rows.length) return goals.error ? <Quiet>Measured outcomes could not be read.</Quiet> : null;
  return (
    <section className="lk-block" aria-label="Measured outcomes">
      <h2>Measured outcomes</h2>
      {rows.slice(0, 3).map((g) => <p key={`${g.repo} ${g.program_id}`} className="lk-long"><a className="lk-link lk-tap" href={withQuery(href.goal(g.program_id), { repo: g.repo })}>{goalTitle(g.goal)}</a> <span className="lk-f2 lk-sm">{outcomeReading(g.outcome_finish)}</span></p>)}
      {goals.error ? <p className="lk-f3 lk-sm" role="status">Could not refresh these; they are from the last read.</p> : null}
      {rows.length > 3 ? <a className="lk-link lk-tap" href={href.view("all")}>{rows.length - 3} more in All work</a> : null}
    </section>
  );
}

const CLOSE_SAY: Record<string, string> = {
  no_right: "You no longer have the right to start runs in every repository this request holds, so you cannot close it. Ask the Hub owner to close it.",
  lease_live: "A worker still holds this request. Stop the work first, or wait for its lease to end, then try again.",
  not_closable: "This request can no longer be closed this way. Refresh to see where it stands.",
  review_changed: "This request changed after you read it. Read the warning again, then confirm.",
};
const closeSay = (e: unknown): string => (e instanceof HttpError && e.code && CLOSE_SAY[e.code]) || actionFailure(e);

/** The exact review on screen is what is sent; without one it is asked for when opened. A lost reply keeps the dialog: the Hub answers the same request with the same closed record. */
export function CloseWithoutReplay({ item, review, onClosed }: { item: string; review?: GoalCloseReview; onClosed: (say: string) => void }) {
  const [shown, setShown] = useState<GoalCloseReview | null>(null), [why, setWhy] = useState(""), [closed, setClosed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const read = async (): Promise<void> => {
    const r = (await previewGoalClose(item)).close_without_replay;
    if (!r || r.item_id !== item) throw new Error("The Hub did not return a review for this request.");
    setShown(r);
  };
  const open = async (): Promise<void> => {
    setWhy(""); setProblem(null);
    if (review) return setShown(review);
    setBusy(true);
    // a preview changes nothing, so a lost reply is only a failed read
    try { await read(); } catch (e) { setProblem(outcomeUnknown(e) ? "The Hub did not answer. Try again." : closeSay(e)); } finally { setBusy(false); }
  };
  const confirm = async (): Promise<void> => {
    setBusy(true); setProblem(null);
    try {
      const r = await closeGoalWithoutReplay(shown!, why.trim());
      const say = `Closed without replay by ${r.closed.by} on ${new Date(r.closed.at).toLocaleString()}. What the worker did is unknown.`;
      setClosed(say); setShown(null); onClosed(say);
    } catch (e) {
      setProblem(closeSay(e));
      if (e instanceof HttpError && e.code === "review_changed") await read().catch(() => setShown(null));
    } finally { setBusy(false); }
  };
  if (closed) return <p role="status">{closed}</p>;
  return <>
    <Button busy={busy && !shown} disabled={busy} onClick={() => void open()}>Close without replay</Button>
    {problem && !shown ? <p role="status">{problem}</p> : null}
    {shown ? <Dialog slim title="Close this request without running it again" onClose={() => { if (!busy) setShown(null); }}
      foot={<><Button disabled={busy} onClick={() => setShown(null)}>Cancel</Button><Button kind="main" busy={busy} disabled={busy || !why.trim()} onClick={() => void confirm()}>Close, effects unknown</Button></>}>
      <p>{shown.warning}</p>
      <p className="lk-long">{shown.released_repositories_complete === true ? "Repositories that become free: " : "Repositories known so far, not the whole list: "}{shown.released_repositories.join(", ")}</p>
      <TextField label="Why are you closing it?" value={why} maxLength={500} onChange={(e) => setWhy(e.target.value)} />
      {problem ? <Note tone="bad">{problem}</Note> : null}
    </Dialog> : null}
  </>;
}

/** A person who is not the owner has no recovery inbox: their own dispatched requests that stand still are listed here, with the one way out. */
function StuckRequests({ user, tick }: { user: string; tick: string }) {
  const [rows, setRows] = useState<OwnGoalItem[]>([]), [failed, setFailed] = useState(false), [more, setMore] = useState(false), [turn, setTurn] = useState(0), [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getOpenGoalItems().then((r) => {
      if (!live) return;
      setRows(r.items.filter((i) => i.request?.by === user && (i.state === "leased" ? !!i.lease_expires_at && Date.parse(i.lease_expires_at) <= Date.now() : i.held_cause === "unknown_act")));
      setMore(!!r.next_cursor); setFailed(false);
    }, (e: unknown) => { if (live) { const denied = e instanceof HttpError && (e.status === 403 || e.status === 404); if (denied) setRows([]); setFailed(!denied); } });
    return () => { live = false; };
  }, [user, tick, turn]);
  if (!rows.length && !said && !failed) return null;
  return (
    <section className="lk-block" aria-label="Your stuck requests">
      <h2>Your stuck requests</h2>
      {said ? <p role="status">{said}</p> : null}
      {failed ? <Quiet action={<Button small kind="plain" onClick={() => setTurn((n) => n + 1)}>Try again</Button>}>Your stuck requests could not be read.</Quiet> : null}
      {rows.map((i) => <div key={i.id} className="lk-line"><span className="lk-grow lk-long">{(i.repo ?? i.id).replace(/^github\.com\//, "")}, no progress since <Time at={i.updated_at} /></span><CloseWithoutReplay item={i.id} onClosed={(say) => { setSaid(say); setTurn((n) => n + 1); }} /></div>)}
      {more ? <p className="lk-f3 lk-sm">Only the newest open requests were checked.</p> : null}
    </section>
  );
}

type Handed = Awaited<ReturnType<typeof getHandedGoals>>["items"][number];
type Passed = { from: string; to: string; at: string };
/** One goal handed to this person: its words, so the new start is linked to the same goal, and who had it before. */
export function HandedGoalRow({ goal, passed }: { goal: Handed; passed: Passed[] | "unread" | null }) {
  const words = (goal.request as { brief?: unknown } | null)?.brief, brief = typeof words === "string" ? words : "", h = goal.handover;
  // the history also holds handovers of other requests with the same words, so "before" is decided by time, not by place
  const before = Array.isArray(passed) && h ? passed.filter((b) => b.at < h.at) : [];
  return (
    <div className="lk-long">
      <p>{(goal.repo ?? goal.id).replace(/^github\.com\//, "")}{h ? <>, from {h.from}, handed over by {h.by} <Time at={h.at} />{h.reason ? `: ${h.reason}` : ""}</> : null}</p>
      {before.map((b) => <p key={b.at} className="lk-f2 lk-sm">Before that: from {b.from} to {b.to} <Time at={b.at} /></p>)}
      {passed === "unread" ? <p className="lk-f2 lk-sm">Earlier handovers could not be read.</p> : null}
      {brief ? <><pre className="lk-code">{brief}</pre><CopyButton small text={brief} label="Copy the goal" /></> : null}
    </div>
  );
}
/** Goals an admin handed to this person that they have not started. The earlier approval ended, so they start and approve it themselves. */
function HandedGoals({ tick }: { tick: string }) {
  const [rows, setRows] = useState<Handed[]>([]), [failed, setFailed] = useState(false), [turn, setTurn] = useState(0);
  const [passed, setPassed] = useState<Record<string, Passed[] | "unread">>({});
  useEffect(() => {
    let live = true;
    getHandedGoals().then((r) => {
      if (!live) return;
      const mine = r.handed_to === "me" ? r.items : [];
      setRows(mine); setFailed(false);
      for (const i of mine) get<{ handovers?: Passed[] }>(`/v1/queue/items/${encodeURIComponent(i.id)}`, { fresh: true }).then(
        (x) => { if (live) setPassed((p) => ({ ...p, [i.id]: x.handovers ?? [] })); }, () => { if (live) setPassed((p) => ({ ...p, [i.id]: "unread" })); });
    }, (e: unknown) => { if (live) { const denied = e instanceof HttpError && (e.status === 403 || e.status === 404); if (denied) setRows([]); setFailed(!denied); } });
    return () => { live = false; };
  }, [tick, turn]);
  if (!rows.length && !failed) return null;
  return (
    <section className="lk-block" aria-label="Handed to you">
      <h2>Handed to you</h2>
      {failed ? <Quiet action={<Button small kind="plain" onClick={() => setTurn((n) => n + 1)}>Try again</Button>}>Goals handed to you could not be read.</Quiet> : null}
      {rows.map((i) => <HandedGoalRow key={i.id} goal={i} passed={passed[i.id] ?? null} />)}
      {rows.length ? <p className="lk-f2 lk-sm">The earlier approval ended. Start the goal from the Hub with the same words, so its history stays linked, and approve it again.</p> : null}
    </section>
  );
}

export interface HomeViewProps {
  /** the statements of who a delivered change affects */ customers?: ReactNode;
  stuck?: ReactNode;
  goals?: { rows: GoalRow[]; error: string | null; /** this person or machine is not given the goals */ elsewhere?: boolean };
  index?: WorkIndexResponse | null;
  needs: NeedsViewProps; /** work the server holds as queued */ queued?: HomeList; running: HomeList; done: HomeList; /** every piece of work the server counts; null: not answered yet */ total: number | null;
  canStart: boolean; repos: string[]; repo?: string | null; onStarted: () => void; onMore: () => void;
  missing?: Missing | null; checkFailed?: boolean; onCheck?: () => void; /** the first piece of work the backlog proposes */ first?: FirstWork | null;
  /** GET /v1/me: false only when this person has not asked for work yet; null: it cannot be told */ started?: boolean | null;
}

const firstRepoName = /^(?:(?:[a-z0-9][a-z0-9.-]*(?::[1-9][0-9]{0,4})?)\/)?[a-z0-9][a-z0-9_.-]*\/[a-z0-9_][a-z0-9_.-]*$/i;
const firstRepoSlug = (name: string) => name.split("/").slice(-2).join("/");
function matchesFirst(work: FirstWork, slug: string | undefined): boolean {
  if (!slug || typeof work.start?.repo !== "string" || work.start.repo.toLowerCase() !== slug.toLowerCase() ||
      typeof work.title !== "string" || typeof work.why !== "string" || typeof work.ref !== "string") return false;
  if (work.kind === "hole") return true;
  const [repo, issue, extra] = work.ref.split("#");
  return work.kind === "issue" && extra === undefined && repo?.toLowerCase() === slug.toLowerCase() &&
    /^[1-9]\d{0,15}$/.test(issue ?? "");
}

export function HomeView({ stuck, customers, goals, index, needs, queued, running, done, total, canStart, repos, repo = null, onStarted, onMore, missing = null, checkFailed = false, onCheck, first, started = null }: HomeViewProps) {
  const [fill, setFill] = useState<{ text: string; repo?: string } | null>(null);
  const token = authToken(), hub = base();
  const [choice, setChoice] = useState<{ repo: string; token: string | null; hub: string }>();
  const [proposalRead, setProposalRead] = useState<{ repo: string; token: string | null; hub: string; address: string;
    turn: number; work: FirstWork | "unavailable" | null }>();
  const [proposalTurn, setProposalTurn] = useState(0);
  const composerHeading = useRef<HTMLHeadingElement>(null);
  const overviewHeading = useRef<HTMLHeadingElement>(null);
  const focusComposer = useRef(false);
  const a = needs.a;
  const query = useRoute().query ?? {}, metrics = query.layout === "metrics";
  const picked: Picked = { repo: query.repo, person: query.person }, filtered = !!(picked.repo || picked.person);
  // a filtered total of 0 says nothing about the Hub
  const noWork = !filtered && total === 0 && !running.error && running.asOf === null;
  const empty = noWork && !!a && !needs.stale && !needs.error && !done.error && done.asOf === null && !!done.rows &&
    !(a.count ?? a.total) && !(a.queue ?? a.items).length && !a.odd?.length && !a.changes?.length;
  const fresh = canStart && empty;
  const again = onCheck ? <Button small kind="plain" onClick={onCheck}>Try again</Button> : null;
  const address = globalThis.location?.hash ?? "";
  // a filtered address opens on what needs the person; the other tabs keep the filter
  const first_tab = filtered ? "needs" : "recent";
  const flow = query.open || query.run || query.kind ? "needs" : query.flow ?? first_tab;
  const tab = (id: string, label: string, count?: number) => ({
    id, label, count, href: withQuery(href.home(), { layout: query.layout, ...picked, flow: id === first_tab ? null : id }),
  });
  const counts = running.error ? null : index?.states;
  const owed = a && !needs.error && !needs.stale ? (a.can?.answer === false ? 0 : a.count ?? a.total) : undefined;
  const tabs = [tab("recent", "Recent"), tab("running", "In progress", counts?.running), tab("needs", "Needs you", owed), tab("merged", "Merged", counts?.merged)];
  const recent = flow === "recent" || !tabs.some((t) => t.id === flow);
  const firstCheck = query["first-check"];
  // a person who has asked for nothing yet, on a Hub that has work: the same first task, with the start box left closed
  const newcomer = canStart && started === false && !fresh && !missing && !checkFailed;
  const showFirstWork = ((fresh && !missing) || newcomer) && recent;
  // the first task names its repository's checks itself; the guide stands alone for a viewer who cannot start work, or when its address asks for it
  const showFirstCheck = recent && (firstCheck === "1" || (noWork && firstCheck !== "0" && !showFirstWork));
  const composer = query.compose === "1" || (fresh && !missing);
  const composing = canStart && composer;
  // one main button a screen: what stops Loki, then the start box of an empty Hub, then a waiting decision, then the guide
  const guideLeads = showFirstCheck && !composing && !missing && !owed;
  const offeredRepos = [...new Set(repos.filter(name => firstRepoName.test(name)))];
  const chosen = choice?.token === token && choice.hub === hub ? choice.repo : undefined;
  const selected = repo ?? (chosen ?? (offeredRepos.length === 1 ? offeredRepos[0] : undefined));
  const firstRepo = selected && offeredRepos.includes(selected) ? selected : undefined;
  const slug = firstRepo ? firstRepoSlug(firstRepo) : undefined;
  // The backlog projection is keyed by slug. A host-qualified Checks link
  // can still be opened when an offer cannot be safely attached to that slug.
  const offerRepo = firstRepo && slug && (firstRepo === slug || firstRepo === `github.com/${slug}`) &&
    offeredRepos.filter(name => firstRepoSlug(name).toLowerCase() === slug.toLowerCase()).length === 1 ? firstRepo : undefined;
  const readOffer = showFirstWork && !checkFailed && first === undefined ? offerRepo : undefined;
  useEffect(() => {
    if (!readOffer || !slug) return;
    let live = true;
    const scope = { repo: readOffer, token, hub, address, turn: proposalTurn };
    const put = (work: FirstWork | "unavailable" | null) => {
      if (live && token === authToken() && hub === base() && address === location.hash) setProposalRead({ ...scope, work });
    };
    getBacklog(readOffer).then(answer => {
      const work = answer.first?.first ?? null;
      put(typeof answer.repo !== "string" || answer.repo.toLowerCase() !== slug.toLowerCase() ||
        (work && !matchesFirst(work, slug)) ? "unavailable" : work);
    }).catch(() => put("unavailable"));
    return () => { live = false; };
  }, [readOffer, slug, token, hub, address, proposalTurn]);
  const previous = proposalRead && proposalRead.repo === readOffer && proposalRead.token === token &&
    proposalRead.hub === hub && proposalRead.address === address ? proposalRead : undefined;
  const proposal = previous?.turn === proposalTurn ? previous.work : undefined;
  const suggestion = first === undefined ? proposal : first;
  const useFirst = offerRepo && !missing && !checkFailed && suggestion && suggestion !== "unavailable" &&
    matchesFirst(suggestion, slug) ? suggestion : undefined;
  // the newcomer's task leads only when no decision waits, nothing stops Loki (newcomer) and it has a button to press
  const taskLeads = newcomer && recent && !composing && !guideLeads && !owed && (!!firstRepo || offeredRepos.length < 2 || !!repo);
  const lead = taskLeads ? "main" as const : undefined;
  useEffect(() => {
    if (composer && focusComposer.current) { focusComposer.current = false; composerHeading.current?.focus(); }
  }, [composer]);
  const stopped = a && !needs.stale && !needs.error ? a.groups?.stopped : undefined;
  const layout = (label: string, to: string | null): MenuItem => ({ label, checked: metrics === (to !== null), onSelect: () => setQuery({ ...query, layout: to }) });
  const more: MenuItem[] = [
    ...(counts?.all ? [{ group: "Show" }, layout("Focus", null), layout("Metrics", "metrics")] : []),
    ...(stopped ? [{ group: "Lists" }, { label: "Only stopped work", hint: String(stopped), onSelect: () => setQuery({ ...query, flow: "needs", kind: "stopped", open: null, run: null }) }] : []),
  ];
  const checkAgain = onCheck ? <Button small kind="main" onClick={onCheck}>Check again</Button> : null;
  const pickRepo = !repo && offeredRepos.length > 1 ? <label className="lk-field">Repository for the first check{showFirstCheck ? "" : " or task"}
    <select className="lk-in" value={firstRepo ?? ""} onChange={e => {
      setChoice({ repo: e.target.value, token, hub });
      setProposalTurn(n => n + 1);
    }}>
      <option value="">Choose a repository</option>
      {offeredRepos.map(name => <option key={name} value={name}>{name}</option>)}
    </select>
  </label> : null;
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Home">
      <div className="lk-home" data-overview="">
        <header className="lk-head">
          <h1 ref={overviewHeading} tabIndex={-1}>Home</h1>
          <div className="lk-acts">
            {composing && !fresh ? <Button icon="x" onClick={() => setQuery({ ...query, compose: null })}>Close</Button> : null}
            {more.length ? <MenuButton align="end" ariaLabel="More on Home" items={more} /> : null}
          </div>
        </header>
        {missing ? (
          <>
            <Quiet action={missing.do ? null : <Button small kind="main" href={href.settings("hub")}>Fix it</Button>}>Loki cannot run yet: {missing.say}</Quiet>
            {missing.do ? (
              <div className="lk-sect">
                {missing.command ? <><p className="lk-f2">Run this on that computer.</p><pre className="lk-code">{missing.do}</pre><div className="lk-line"><CopyButton small text={missing.do} what="the command" />{checkAgain}</div></> : <><p className="lk-f2">{missing.do}</p><div className="lk-line">{checkAgain}</div></>}
              </div>
            ) : null}
          </>
        ) : checkFailed ? <Quiet action={again}>Could not check that Loki can run.</Quiet> : null}
        {canStart ? <div hidden={!composer}>
          <div className="lk-blocks">
            <h2 className="lk-ask" ref={composerHeading} tabIndex={-1}>What should Loki build or fix?</h2>
            <StartBox chips defaultRepo={repo} origins={repos} onStarted={onStarted} onMore={onMore} fill={fill} />
          </div>
        </div> : null}
        {fresh && !missing ? (
          <div className="lk-try">
            <p>Try one:</p>
            {TRY.filter((t) => !t.inRepo || !!firstRepo).map((t) => <button key={t.text} type="button" onClick={() => { setFill({ text: t.text, repo: t.inRepo ? firstRepo : "" }); composerHeading.current?.focus(); }}>{t.text}</button>)}
          </div>
        ) : null}
        {showFirstCheck ? <section data-focus="" aria-labelledby="home-first-check">
          <div className="lk-notes lk-long">
            <h2 id="home-first-check">Find your first verification result</h2>
            <p>Open a repository’s Safety checks to review evidence for the exact pull request revision or see what is needed to run a check. Opening Safety checks is read-only.</p>
            {pickRepo}
          </div>
          <footer className="lk-line">
            {firstRepo ? <Button kind={guideLeads ? "main" : "quiet"} href={href.repo(firstRepo, "checks")}>Open safety checks</Button> :
              offeredRepos.length > 1 && !repo ? null : <Button kind={guideLeads ? "main" : "quiet"} href={href.hub("repos")}>Browse repositories</Button>}
            {firstRepo ? <span className="lk-long">{firstRepo}</span> : null}
            {firstCheck === "1" ? <Button kind="plain" onClick={() => {
              overviewHeading.current?.focus();
              setQuery({ ...query, "first-check": "0" });
            }}>Dismiss first-check guide</Button> : null}
          </footer>
        </section> : null}
        {showFirstWork ? (
          <section data-focus="" aria-labelledby="home-first-work">
            <div className="lk-notes lk-long">
              <h2 id="home-first-work">{useFirst ? useFirst.title : "Find your first task"}</h2>
              {useFirst ? <p className="lk-text lk-f2">{firstRepo}. {useFirst.why}</p> : null}
              {showFirstCheck ? null : pickRepo}
              {readOffer && proposal === undefined ? <p role="status">Reading the repository’s suggested task.</p> :
                readOffer && proposal === "unavailable" ? <p role="status">A task suggestion could not be confirmed. You can still review the repository.</p> : null}
            </div>
            <footer className="lk-line">
              {useFirst?.kind === "issue" && firstRepo ? (
                <Button kind={lead} onClick={() => {
                  setFill({ text: useFirst.ref, repo: firstRepo });
                  if (composer) composerHeading.current?.focus();
                  else { focusComposer.current = true; setQuery({ ...query, compose: "1" }); }
                }}>Prepare {useFirst.ref}</Button>
              ) : useFirst?.kind === "hole" && firstRepo ? (
                <Button kind={lead} href={href.repo(firstRepo, "holes")}>Review proposed fixes</Button>
              ) : firstRepo ? (
                <Button kind={lead} href={href.repo(firstRepo, "issues")}>Review issues in {firstRepo}</Button>
              ) : pickRepo ? null : (
                <Button kind={lead} href={href.hub("repos")}>Browse repositories</Button>
              )}
              {firstRepo && !showFirstCheck ? <Button kind="plain" href={href.repo(firstRepo, "checks")}>Open safety checks</Button> : null}
              {readOffer && previous?.work === "unavailable" ?
                <Button small busy={proposal === undefined} onClick={() => setProposalTurn(n => n + 1)}>Try again</Button> : null}
            </footer>
          </section>
        ) : null}
        {fresh && !query.repo && !query.person ? <StoreSample repos={repos} /> : null}
        {metrics && counts?.all ? <p className="lk-f3 lk-sm">All work and Merged are counted over all time. In progress and Needs you are as of now.</p> : null}
        {metrics && counts?.all ? <Tiles>
          <Tile label="All work" value={counts.all} href={href.state("all", picked)} />
          <Tile label="In progress" value={counts.running} href={href.state("running", picked)} />
          <Tile label={query.person || query.repo ? "Needs you, filtered" : "Needs you"} value={owed} state={owed != null ? "value" : needs.error ? "error" : "loading"} href={withQuery(href.home(), { ...query, flow: "needs" })} />
          <Tile label="Merged" value={counts.merged} href={href.state("delivered", picked)} />
        </Tiles> : null}
        {fresh && !needs.told ? <Proposals /> : (
          <div className="lk-split">
            <div className="lk-blocks">
              {!metrics || !counts?.all ? <Focus needs={needs} running={running} done={done} query={query} said={recent || flow === "needs"} quiet={composing || !!missing || guideLeads || taskLeads} onNew={canStart ? onMore : undefined} /> : null}
              {stuck}
              {goals ? <Measured goals={goals} /> : null}
              {customers}
              <section className="lk-block" aria-label="Workstream">
                <div>
                  <h2>Workstream</h2>
                  <Tabs current={recent ? "recent" : flow} tabs={tabs} label="Workstream filters" inPage />
                  {filtered ? <p className="lk-f3 lk-sm">Showing {[picked.person ? `work asked by ${byName(picked.person)}` : "work", picked.repo ? `in ${picked.repo.replace(/^github\.com\//, "")}` : ""].filter(Boolean).join(" ")}. <a className="lk-link lk-tap" href={withQuery(href.home(), { layout: query.layout })}>Show all</a></p> : null}
                </div>
                {recent || flow === "needs" ? <NeedsView {...needs} /> : null}
                {recent || flow === "running" ? <Short title="Running" list={running} selected={!recent} picked={picked} /> : null}
                {queued && (recent || flow === "running") ? <Short title="Queued" list={queued} queued picked={picked} /> : null}
                {recent || flow === "merged" ? <Short title="Just finished" list={done} done selected={!recent} picked={picked} /> : null}
              </section>
            </div>
            <Pipeline index={index} running={running} picked={picked} />
          </div>
        )}
      </div>
    </div>
  );
}

export function Home({ tick, repos, folders, canStart, me, user = null, onStarted, onMore }: { /** this person's id when they may start and stop work and are not the owner */ user?: string | null; tick: string; repos: string[]; folders: Readonly<Record<string, string>>; canStart: boolean; me: string | null; onStarted: () => void; onMore: () => void }) {
  const route = useRoute(), repo = route.query?.["repo"] ?? null, person = route.query?.["person"] ?? null, filtered = !!(repo || person);
  const n = useNeeds(tick, { repo, person });
  const goals = useGoals();
  const run = useWorkIndex({ state: "running", limit: 5, repo, person }, tick), fin = useWorkIndex({ state: "merged", limit: 5, repo, person }, tick), next = useWorkIndex({ state: "queued", limit: 5, repo, person }, tick);
  // a filtered list is never kept as the whole
  const keptNeeds = useKept("home.needs", filtered ? null : n.a);
  const keptRun = useKept("home.running", !filtered && run.data ? run.rows : null), keptFin = useKept("home.done", !filtered && fin.data ? fin.rows : null);
  const runList = filtered ? { shown: run.data ? run.rows : null, asOf: null } : keptRun, finList = filtered ? { shown: fin.data ? fin.rows : null, asOf: null } : keptFin;
  const needs = filtered ? { shown: n.a, asOf: null } : keptNeeds;
  const q = questionOf(route), key = q ? `${q.source}/${q.run}` : "", [told, setTold] = useState<QuestionState | null>(null), [name, setName] = useState<string | null>(null);
  // an older Hub sends no `started`, and a failed read leaves it null: today's page
  const [started, setStarted] = useState<boolean | null>(null);
  useEffect(() => { let live = true; getMe().then((v: Viewer) => { if (!live) return; setStarted(v.started ?? null); if (v.kind !== "service") setName(v.name); }, () => undefined); return () => { live = false; }; }, []);
  useEffect(() => {
    setTold(null);
    if (!q) return;
    let live = true;
    getQuestionState(q.source, q.run).then((x) => { if (live) setTold(x); }).catch(() => undefined);
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const [missing, setMissing] = useState<Missing | null>(null), [checkFailed, setCheckFailed] = useState(false), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!canStart) return;
    let live = true;
    hubGet<{ checks: DoctorCheck[]; missing?: Missing | null }>("/v1/doctor").then((r) => { if (live) { setMissing(missingFrom(r)); setCheckFailed(false); } })
      // a viewer the Hub does not let read the check is told nothing about it
      .catch((e: unknown) => { if (live) setCheckFailed(!(e instanceof HttpError && e.status === 403)); });
    return () => { live = false; };
  }, [canStart, again]);
  const total = run.data?.states.all ?? null;
  const named = (rows: WorkItem[] | null): WorkItem[] | null => rows && rows.map((w) => inFolder(w, w.latest.source_id, folders));
  return <HomeView index={run.data}
    stuck={user ? <><HandedGoals key={`handed ${user}`} tick={tick} /><StuckRequests key={user} user={user} tick={tick} /></> : null}
    customers={<CustomerEffect tick={tick} />}
    queued={{ rows: next.data && !next.denied ? named(next.rows) : null, asOf: null, readAt: next.readAt, error: next.error, onRetry: next.retry }}
    goals={{ rows: goals.data?.programs ?? [], error: goals.error, elsewhere: !goals.here }}
    needs={{ readAt: needs.asOf ?? n.readAt, a: needs.shown, denied: n.denied, error: n.error, loading: n.loading, onRetry: n.retry, onDone: n.retry, onMore: n.more, told, me: me ?? name, stale: needs.asOf !== null, top: <AsOf at={needs.asOf} /> }}
    running={{ rows: run.denied ? null : named(runList.shown), asOf: run.denied ? null : runList.asOf, readAt: run.readAt, error: run.error, onRetry: run.retry }}
    done={{ rows: fin.denied ? null : named(finList.shown), asOf: fin.denied ? null : finList.asOf, readAt: fin.readAt, error: fin.error, onRetry: fin.retry }}
    total={total} canStart={canStart} repos={repos} repo={repo} started={started} onStarted={() => { setStarted(true); onStarted(); }} onMore={onMore}
    missing={missing} checkFailed={checkFailed} onCheck={() => setAgain((k) => k + 1)} />;
}
