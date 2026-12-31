// The page of one piece of work or one run, on the detail template (DetailPage below): head with the state, the proof and the one main button; one box that says
// what is left; the cards The change and See it; three tabs (What is left, What was asked, History); Details and Undo at the foot. Every old section address still
// opens (lib/detail.ts pieceTab). Everything drawn comes from the run detail, its events and stream, its checks, its result lines and the piece of work; a route an
// older server does not serve leaves its part out.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ackWork, closeIssue, continueRun, deleteRun, type IssueClose, deliveryUndo, doAction, get, getDecisions, getDelivery, type DeliveryChangeView, type DeliveryView, type DeliverUndo, getPreviews, getResult, getRunChecks, getRunDetail, getWorkItem, HttpError, missingSentence, publishRun, remarkRun, saveExport, stopRun, unackWork, type CheckItem, type NeedAction, type Odd, type Preview, type ResultLines, type WorkCaps, type RunChecks, type RunDecisions, type RunDetail, type RunRow, type WorkItem } from "../api";
import { authToken, base as hubBase, getRunPublication, reconcileRunPublication, type RunPublication, type WorkGoalAssignmentLink } from "../api";
import { ago, goalIdOf, canDo, continuesLine, continuesOf, fixableItems, fixNote, stageIndex, workHref, duration, money, spentPhrase, unpricedWhy, groupHolding, groupHolds, holdingCount, isLiveWord, builtBy, modelsLine, isRunning, labelOf, labelWord, measuredAny, nextAction, NOT_BY_LINE, PR_NOT_OPENED, promisedText, publishable, repoName, runTitle, safeHttpsHref, tone, verdictOf, type HoldGroup, type NextAction, type RunSection, resultSay, sigUnchecked, isGoneNext, notOpenedDo } from "../lib/model";
import { href, parse, useRoute, withQuery } from "../lib/router";
import { withWorkReturn } from "../lib/nav";
import { copyText, useLive } from "../lib/touch";
import { applyUndo, cardRepo, deliveryHold, deliveryLine, planUndo } from "../lib/ship";
import { BEAT, clock, downloadReceipt, extrasOf, feedLine, foldStages, getRunEvents, liveSpend, mergeEvents, prNumber, roundsOf, runningStage, shortSha, skippedSay, stageCosts, storyOf, STEP_WORDS, usd, verifyReceipt, verifySentence, watchRunEvents, engineNote, pieceTab, type RunEvent } from "../lib/detail";
import { Decisions, DisputeHistory, HoldList, ItemSections, type FixAction } from "./CheckItems";
import { actionFailure, keep, kept, useAct, useStartWatch, type StartWatch } from "../lib/data";
import { pulse } from "../lib/pulse";
import { useStarted } from "../lib/started";
import { Steer } from "./Steer";
import { Safety } from "./Safety";
import { PartOfGoal, useFrame } from "./Shell";
import { AppHome, DeliveryCard, GitHubCard, PreviewCard, type PublishAction } from "./GitHubCard";
import { PausedPlaces } from "./PausedPlaces";
import { RunCost } from "./RunCost";
import { RepoDoor } from "./AppDoor";
import { cardOf, HoldLine, QuestionCard, ReasonLine } from "./QuestionCard";
import { Button, ConfirmDialog, Fold, CopyButton, MenuButton, PageHead, TextArea, Tabs, Tip, vars, FoldLine, type MenuItem, type TabItem } from "./Controls";
import { AsOf, Empty, ErrorNote, FactList, Loading, Money, NotAllowed, Note, Quiet, Bar, Time, durText, LineBar, markLabel, metWords, type LineState, type ProofLabel as ProofWord, STATE_WORD, type WorkState, proofWord } from "./Status";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { ListRow, ListRows, DataTable, type Column } from "./Table";
import { NewHost } from "./StandIns";
import { ChangeView, LogView, RunMarks, StageLine, TraceTimeline, type LogGroup, type Step, type StepState } from "./Run";
import { Icon, type IconId } from "./Icon";
import { Record, recordIds } from "./Record";
import { AppProof } from "./AppProof";
import { ReceiptCard } from "./ReceiptCard";
import { Rounds } from "./Rounds";
import { ChatThread } from "./ChatDoor";
import { Explained, noRemarkWhy } from "./Explained";
import { PreviewPoint } from "./PreviewPoint";
import { SavePlaybook } from "./Playbooks";
import { BuiltBy } from "./ModelLevels";
import { TaskReading } from "./TaskReading";
import { ToolCalls } from "./ToolDoor";
import { Tries } from "./Tries";
import { RequestTimeline } from "./Proposals";
import { CustomerEffect } from "./CustomerEffect";
import { GoalAgreement, runAgreement } from "./Agreement";

/** RELEASE B2: the sentence for a promise list before its lines are checked (Loki's own run proves them in the Check step and the label is computed from them) and the words for what can check each line. */
const PROMISE_NOT_PROVED = "Loki's own run checks each line in the Check step, and the label is computed from them; a line marked not checkable holds the run.";
/** RELEASE C: who started a run and which runner ran it, from the run row (run.started); null when an older Loki recorded neither. Pure. */
export function ranOn(r: Pick<RunRow, "runner" | "actor" | "started_by">): { name: string; detail: string; by: string; href: string | null } | null {
  if (!r.runner && !r.started_by && !r.actor) return null;
  const sb = r.started_by ?? "", by = sb.startsWith("hub:") ? `the Hub (${sb.slice(4)})` : sb.startsWith("queue:") ? `the work queue (item ${sb.slice(6)})` : sb.startsWith("job:") ? `the recurring job ${sb.slice(4)}` : sb === "cli" ? "the CLI" : "not recorded";
  const x = r.runner, detail = x ? [x.where, x.pool ? `pool ${x.pool}` : null, x.version ? `Loki ${x.version}` : null].filter(Boolean).join(", ") : "no runner identity recorded";
  return { name: x?.name || (x ? `runner ${x.id.slice(-6)}` : "not reported"), detail, by: `${by}${r.actor ? `, ${r.actor}` : ""}`, href: x ? withQuery("#runners", { q: x.id }) : null };
}
const PROMISE_CHECK_WORD: Record<string, string> = { test: "a test can check it", command: "a command can show it", read: "reading the code shows it", none: "not checkable", unclassified: "what checks it was not stated" };
const LINE_WORD = { met: "PROVEN", unmet: "UNMET", waiting: "PENDING" } as const;
const lineWord = (s: keyof typeof LINE_WORD, running: boolean): string => (s === "waiting" && !running ? "NOT CHECKED" : LINE_WORD[s]);
const GROUP_PAGE = 25;
const num = (n: number | null | undefined): string => (typeof n === "number" ? n.toLocaleString("en-US") : "not recorded");

/** How long a run started from this page may take to send its first events before the page says it is not there. */
const JUST_STARTED_MS = 5 * 60_000;
type Result = Awaited<ReturnType<typeof getResult>>;

function deploymentHistoryOf(result: Result | null, run: Pick<RunRow, "source_id" | "run_id" | "origin_repo">) {
  const history = result?.deployment_history, origin = run.origin_repo?.toLowerCase();
  if (!origin || !history || history.source_id !== run.source_id || history.run_id !== run.run_id ||
      !Array.isArray(history.deployments) || history.deployments.length > 8 ||
      new Set(history.deployments.map(d => d?.id)).size !== history.deployments.length) return [];
  return history.deployments.filter(d => d && /^github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(d.repo) &&
    (origin === d.repo || origin === d.repo.slice("github.com/".length)) && /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(d.id) &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(d.target) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(d.commit) &&
    ["preview", "staging", "production"].includes(d.environment));
}
/** GET /v1/work/:id as the work page holds it; checking: the Hub is reading pull requests from GitHub, so the page reads it again. */
interface WorkView { routeId?: string; work: WorkItem; caps: WorkCaps | null; checking: boolean; goalAssignment?: WorkGoalAssignmentLink; /** a newer attempt was found when the person marked the older one as seen */ newer?: boolean; /** the work changed on the server: read it again */ onSeen?: (newer: boolean) => void; /** why the last read of the work failed, and the way to ask again */ err?: string | null; retry?: () => void }
function matchesWorkRoute(work: WorkItem, id: string): boolean {
  return work.id === id || work.change_id === id || work.latest.run_id === id || work.shown?.run_id === id ||
    work.runs.some(attempt => attempt.run_id === id || attempt.change_id === id);
}
/** workView: the work page (#work/<change_id>) passes the piece of work it read (GET /v1/work/:id) and its caps; source and run are its latest
 *  attempt, tab links stay on the work page, and onStartedRun reads the work again once a new attempt began. Without it this is the pinned run page. */
interface WorkDetailProps {
  row: RunRow | null; source: string; run: string; section: RunSection; tick: number; onGone: () => void;
  assignmentBack?: { goal: string; repo: string; item: string; change?: string };
  onBack?: () => void; backLabel?: string; backHref?: string; workView?: WorkView | null; onStartedRun?: () => void;
}

export function WorkDetail(props: WorkDetailProps) {
  return <RunDetailRead key={JSON.stringify([props.source, props.run])} {...props} />;
}

function RunDetailRead({ row, source, run, section, tick, onGone, assignmentBack, workView = null, onStartedRun }: WorkDetailProps) {
  const [read, setRead] = useState<{ of: string; detail: RunDetail } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [eventsCut, setEventsCut] = useState(false);
  const [checks, setChecks] = useState<RunChecks | null>(null);
  const [previews, setPreviews] = useState<readonly Preview[]>([]);
  const [association, setAssociation] = useState<{ of: string; work: WorkItem; caps: WorkCaps | null; goalAssignment?: WorkGoalAssignmentLink } | null>(null);
  const [associationDenied, setAssociationDenied] = useState<string>();
  const [refused, setRefused] = useState(false); // the Hub says this run is not there or not yours: the kept copy of it is not drawn
  const sawRunning = useRef(false);
  const [dec, setDec] = useState<{ of: string; value: RunDecisions } | null>(null);
  const [again, setAgain] = useState(0); // an action was taken: read the run and its result again
  const started = useStarted();
  const token = authToken(), hub = hubBase();
  const [answer, setAnswer] = useState<{ of: string; token: string | null; hub: string; value: Result | null; error: string | null } | null>(null);
  const detailKey = JSON.stringify([tick, again, workView?.checking]);
  const d = read?.detail;
  const mineD = d && d.source_id === source && d.run_id === run ? d : null;
  if (mineD && !mineD.verdict) sawRunning.current = true;
  const ended = sawRunning.current && !!mineD?.verdict;
  const version = JSON.stringify([mineD?.change_id, mineD?.verdict, mineD?.ended_at,
    mineD?.pr_url, mineD?.delivery?.branch, mineD?.delivery?.pr_url, mineD?.diff_stat?.head, detailKey]);
  const result = answer?.of === version && answer.token === token && answer.hub === hub ? answer : null;
  useEffect(() => {
    let live = true;
    const current = () => live && authToken() === token && hubBase() === hub;
    const scope = { of: version, token, hub };
    getResult(source, run, true).then((x) => { if (current()) setAnswer({ ...scope, value: x, error: null }); }).catch((e: Error) => {
      if (!current()) return;
      setAnswer({ ...scope, value: null, error: e instanceof HttpError && e.status === 404 ? null : e.message });
    });
    return () => { live = false; };
  }, [source, run, tick, version, workView?.checking, ended, token, hub]); // and again when a run seen running ends; a finished one is read once
  useEffect(() => {
    let live = true;
    getPreviews(source, run).then((x) => { if (live) setPreviews(x.previews); }).catch(() => { if (live) setPreviews([]); }); // an older server, or one on another machine
    return () => { live = false; };
  }, [source, run, tick]);
  useEffect(() => {
    let live = true;
    getRunDetail(source, run, true).then((x) => { if (live) {
      if (x.source_id !== source || x.run_id !== run) { setErr("The Hub returned a different run."); setRefused(true); return; }
      setRead({ of: detailKey, detail: x }); setErr(null); setRefused(false);
    } }).catch((e: Error) => { if (live) { setErr(e.message); setRefused(isRefusal(e)); } });
    return () => { live = false; };
  }, [source, run, detailKey]); // and once the Hub has read the pull request from GitHub

  const copy = useKeptCopy<RunDetail>(`run.${source}/${run}`, !refused ? mineD : null);
  const old = !refused && copy?.v.source_id === source && copy.v.run_id === run ? copy : null;
  const current = !refused && !err && !workView?.err ? mineD : null;
  const summary = refused ? null : mineD ?? old?.v ?? (row?.source_id === source && row.run_id === run ? row : null);
  const running = current ? isRunning(current) : false;
  const verdict = current?.verdict ?? null, known = current !== null;

  // Events: every page once, then, while the run is running, the live stream from the last seq read. A finished run reads its events once.
  useEffect(() => {
    if (!known) return;
    const ctl = new AbortController();
    let stop: (() => void) | null = null;
    getRunEvents(source, run, ctl.signal).then((x) => {
      if (ctl.signal.aborted) return;
      setEvents(x.events); setEventsCut(!x.complete);
      if (running) stop = watchRunEvents(source, run, x.last, (add) => setEvents((have) => mergeEvents(have ?? [], add)));
    }).catch(() => { if (!ctl.signal.aborted) setEvents(null); });
    return () => { ctl.abort(); stop?.(); };
  }, [source, run, running, known]);

  // What holds the label, with each named file's edit. Only a finished run has any; an older server's 404 leaves the grouped list in place.
  useEffect(() => {
    if (!known || running) { setChecks(null); return; }
    let live = true;
    getRunChecks(source, run).then((x) => { if (live) setChecks(x); }).catch(() => { if (live) setChecks(null); });
    return () => { live = false; };
  }, [source, run, running, verdict, known]);

  // Whether the decisions route takes decisions on this run and whether every item is decided fair (GET only): the next action reads it.
  useEffect(() => {
    if (!known || running) { setDec(null); return; }
    let live = true;
    getDecisions(source, run).then((x) => { if (live) setDec({ of: version, value: x }); }).catch(() => { if (live) setDec(null); });
    return () => { live = false; };
  }, [source, run, running, known, version]);

  // A pinned run requests its piece by exact source and run, including after a retry.
  const attemptId = `run:${source}/${run}`;
  const workKey = JSON.stringify([attemptId, version]);
  const associationHere = association?.of === workKey ? association : null;
  useEffect(() => {
    if (workView || !known) return;
    let live = true;
    getWorkItem(attemptId, true).then((w) => {
      if (!live) return;
      const matches = [w.work.latest, w.work.shown, ...w.work.runs].some(a => a?.source_id === source && a.run_id === run);
      setAssociationDenied(matches ? undefined : workKey);
      setAssociation(matches ? { of: workKey, work: w.work, caps: w.checking ? null : w.caps ?? null,
        goalAssignment: w.checking ? undefined : w.goal_assignment_link } : null);
    }).catch(error => { if (live) { setAssociation(null); setAssociationDenied(isRefusal(error) ? workKey : undefined); } });
    return () => { live = false; };
  }, [source, run, known, attemptId, workKey, !!workView, tick]);

  // "Follow it" can be faster than the run's first events: a run started here moments ago is on its way, not missing.
  const fresh = err !== null && err === missingSentence("run_not_found") && started?.run?.source_id === source && started.run.run_id === run && Date.now() - started.at < JUST_STARTED_MS;
  const refresh = (): void => { setAgain((n) => n + 1); workView?.retry?.(); };
  const failure = err ?? workView?.err;
  if (!current) return <div className="lk-pad" data-testid="detail-wait">
    {summary ? <PageHead title={summary.title_full ?? runTitle(summary)} facts={<span>{repoName(summary)}</span>} /> : null}
    {summary && old ? <AsOf at={old.at} /> : null}
    {failure && !fresh ? <ErrorNote what={failure} who="The Hub admin can look at the run." action={<Button onClick={refresh}>Try again</Button>} />
      : fresh ? <Loading what="Loki has just started this. Its first steps show here in a moment." /> : <Waiting />}
  </div>;
  const base = workView ? (s: RunSection): string => href.work(workView.routeId ?? workView.work.change_id ?? workView.work.id, s) : undefined;
  const linkedGoal = assignmentBack && mineD && read?.of === detailKey && !failure && associationDenied !== workKey &&
    mineD.origin_repo === assignmentBack.repo && mineD.change_id === assignmentBack.change &&
    mineD.started_by === `queue:${assignmentBack.item}` ? parse(assignmentBack.goal) : null;
  const assigned = workView ? workView.checking ? undefined : workView.goalAssignment : associationHere?.goalAssignment;
  const directGoal = assigned && mineD && read?.of === detailKey && !failure &&
    assigned.source_id === source && assigned.run_id === run && assigned.repo === mineD.origin_repo &&
    assigned.change_id === mineD.change_id && mineD.started_by === `queue:${assigned.item_id}` &&
    /^[0-9a-f]{16}$/.test(assigned.program_id) && /^[0-9a-f]{64}$/.test(assigned.assignment_sha256) && assigned.checkout
    ? withWorkReturn(withQuery(href.goal(assigned.program_id), {
      repo: assigned.checkout, assignment: assigned.assignment_sha256, focus: "assigned-work",
    }), parse(location.hash).query?.back) : undefined;
  const originalGoalBack = linkedGoal?.goal && linkedGoal.query?.repo && linkedGoal.query.assignment
    ? withQuery(href.goal(linkedGoal.goal), { ...linkedGoal.query, focus: "assigned-work" }) : undefined;
  const goalBack = originalGoalBack ?? directGoal;
  const confirmedBack = !!linkedGoal?.goal && !!directGoal && !!assigned && assigned.program_id === linkedGoal.goal &&
    assigned.checkout === linkedGoal.query?.repo && assigned.assignment_sha256 === linkedGoal.query?.assignment;
  return <RunPage goalBack={goalBack} historicalGoalBack={!!originalGoalBack && !confirmedBack} assignmentView={!!assignmentBack} tick={tick} r={current} d={current} err={result?.error ?? null} section={section} onGone={onGone} events={events} eventsCut={eventsCut} previews={previews} checks={checks}
    work={workView ? workView.work : associationHere?.work ?? null} checking={workView?.checking ?? false} decisions={dec?.of === version && read?.of === detailKey ? dec.value : null} result={result?.value ?? null} resultKnown={result !== null}
    onChanged={refresh} caps={read?.of === detailKey && result && !result.error ? (workView ? workView.caps : associationHere?.caps ?? null) : null}
    base={base} workPage={!!workView} onStarted={onStartedRun} newer={workView?.newer} onSeen={workView?.onSeen} />;

}

const isRefusal = (e: unknown): boolean => e instanceof HttpError && (e.status === 401 || e.status === 403 || e.status === 404);

/** The copy this browser kept of one thing (this sign-in's only, lib/data.ts), and the keeping of the live one. The newest few are kept, so opening many pieces
 *  never fills the storage the lists use. */
function useKeptCopy<T>(key: string, live: T | null): { v: T; at: number } | null {
  useEffect(() => { if (live === null) return; keep(key, live); trimKept(); }, [key, live]); // eslint-disable-line react-hooks/exhaustive-deps
  return kept<T>(key);
}
const PIECE_KEPT = /^loki\.kept\.(run|result|piece)\./, PIECES_KEPT = 30;
function trimKept(): void {
  try {
    const all = Object.keys(localStorage).filter((k) => PIECE_KEPT.test(k));
    if (all.length <= PIECES_KEPT) return;
    const at = (k: string): number => Number(/"at":(\d+),"who":"\w+"\}$/.exec(localStorage.getItem(k) ?? "")?.[1] ?? 0);
    for (const k of all.map((k) => [at(k), k] as const).sort((a, b) => b[0] - a[0]).slice(PIECES_KEPT)) localStorage.removeItem(k[1]);
  } catch { /* storage blocked */ }
}

/** The work page (#work/<change_id>): reads the piece of work (GET /v1/work/:id) on every tick and draws its latest attempt in full with WorkDetail,
 *  so a new attempt replaces the old one in place and the attempts list stays current. */
interface WorkPageProps {
  id: string; section: RunSection; tick: number; rows: readonly RunRow[]; onGone: () => void;
  onBack?: () => void; backLabel?: string; backHref?: string; beside?: boolean;
}

export function WorkPage(props: WorkPageProps) {
  return <WorkPageRead key={props.id} {...props} />;
}

function WorkPageRead({ id, section, tick, rows, onGone }: WorkPageProps) {
  const [w, setW] = useState<{ id: string; of: string; view: WorkView } | null>(null), [newer, setNewer] = useState(false), asked = useRef(0);
  const [err, setErr] = useState<string | null>(null);
  const [again, setAgain] = useState(0), [refused, setRefused] = useState(false);
  const followTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const workReadKey = JSON.stringify([id, tick, again]);
  useEffect(() => () => followTimers.current.forEach(clearTimeout), []);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    getWorkItem(id, true).then((x) => {
      if (!live) return;
      const resolvedIssue = id.startsWith("issue:") && !id.startsWith("issue:scope-") &&
        x.work.id.startsWith("issue:scope-") && "resolved_issue_alias" in x && x.resolved_issue_alias === id;
      if (!matchesWorkRoute(x.work, id) && !resolvedIssue) {
        setW(null); setRefused(true); setErr("The Hub returned a different piece of work.");
        return;
      }
      setW({ id, of: workReadKey, view: { work: x.work, caps: x.caps ?? null, checking: !!x.checking, goalAssignment: x.goal_assignment_link } }); setErr(null); setRefused(false);
      if (x.checking && asked.current++ < 10) timer = setTimeout(() => setAgain((n) => n + 1), 3000);
    }).catch((e: Error) => { if (live) { setErr(e.message); if (isRefusal(e)) { setRefused(true); setW(null); } } });
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [id, workReadKey]);
  // A start that began a run: read the work again now and twice more while the new run reaches this Hub (the event stream's tick also does).
  const onStartedRun = (): void => {
    setAgain(n => n + 1);
    followTimers.current.forEach(clearTimeout);
    followTimers.current = [2000, 5000].map(ms => setTimeout(() => setAgain(n => n + 1), ms));
  };
  // Any earlier attempt can link to this item. Bind the response to the ID
  // requested, even when the latest attempt now has a different change ID.
  const mine = w?.id === id ? (w.of === workReadKey ? w.view : { ...w.view, caps: null, goalAssignment: undefined }) : null;
  const cacheable = useMemo(() => w?.id === id ? { ...w.view, goalAssignment: undefined } : null, [w, id]);
  const copy = useKeptCopy<WorkView>(`piece.${id}`, cacheable), old = !mine && !refused ? copy : null, view = mine ?? old?.v ?? null;
  const retry = <Button onClick={() => setAgain((n) => n + 1)}>Try again</Button>;
  if (!mine || err) {
    const found = rows.find((r) => r.change_id === id);
    const title = refused ? null : view?.work.title ?? (found ? found.title_full ?? runTitle(found) : null);
    return <div className="lk-pad" data-testid="detail-wait">
      {title ? <PageHead title={title} /> : null}
      {old ? <AsOf at={old.at} /> : null}
      {err ? <ErrorNote what={err} who="The Hub admin can look at the work." action={retry} /> : <Waiting />}
    </div>;
  }
  const l = mine.work.shown ?? mine.work.latest, row = rows.find((r) => r.source_id === l.source_id && r.run_id === l.run_id) ?? null;
  return <>
    <WorkDetail key={`${l.source_id}/${l.run_id}`} row={row} source={l.source_id} run={l.run_id} section={section} tick={tick} onGone={onGone}
      workView={{ ...mine, routeId: id, err, retry: () => setAgain((k) => k + 1), newer, onSeen: (n) => { setNewer(n); setAgain((k) => k + 1); } }} onStartedRun={onStartedRun} />
  </>;
}

/** The two cards of a piece that is not read yet, under its title when the list already had it. */
function Waiting({ title }: { title?: string }) {
  return (
    <>
      {title ? <PageHead title={title} /> : null}
      <Loading what="This piece of work" />
    </>
  );
}

/** The time a running piece has taken: what the server said, plus the seconds since it said it (at). Drawn only while the work runs, so its timer ends with the work. */
function Elapsed({ seconds, at }: { seconds: number; at: number }) {
  const [now, setNow] = useState(at);
  useLive(() => setNow(Date.now()), 1000);
  return <>{duration(seconds + Math.max(0, now - at) / 1000)}</>;
}

/** The page of one thing: head (title, state, proof, the one main button, a menu), notes, what is left, the result cards, the tabs and the foot, in that order.
 *  state is the State mark's word; proof, facts and actions are drawn in the head as given. */
export function DetailPage({ title, seal, state, proof, facts, actions, stages, notes, left, result, tabs, current, tabsLabel = "Sections", foot, children }: {
  title: string; stages?: ReactNode; seal?: React.ReactNode; state?: WorkState; proof?: React.ReactNode; facts?: React.ReactNode; actions?: React.ReactNode; notes?: React.ReactNode; left?: React.ReactNode; result?: React.ReactNode;
  tabs: TabItem[]; current: string; tabsLabel?: string; foot?: React.ReactNode; children?: React.ReactNode;
}) {
  return (
    <div className="lk-scroll" data-testid="detail-page">
      <div className="lk-pad" data-testid="detail-main">
        <PageHead title={title} seal={seal} facts={<>{proof}{state ? <span data-testid="state-mark" data-state={state}>{STATE_WORD[state]}</span> : null}{facts}</>} actions={actions} />
        {notes}
        {stages}
        {left ? <div className="lk-left1" data-testid="detail-left">{left}</div> : null}
        {result ? <div className="lk-result">{result}</div> : null}
        <Tabs label={tabsLabel} tabs={tabs} current={current} inPage />
        {children}
        {foot}
      </div>
    </div>
  );
}
/** One section of a detail page: a small heading over its text, split from the one before by a line. */
export function Section({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return <section className="lk-sect" id={id}><h2>{title}</h2>{children}</section>;
}

/** A named file in a holding line ("weakened test: backend/x.test.ts"), when the plain sentence does not already name it. */
function fileOfRaw(raw: string, plain: string): string | null {
  const m = /^[^:]{1,60}:\s*([^\s:]+(?:\/[^\s]*)?)$/.exec(raw.trim());
  const f = m?.[1] ?? null;
  return f && /[/.]/.test(f) && !plain.includes(f) ? f : null;
}

/** What came of an action: a short note in place, bad when it failed. */
const Say = ({ said }: { said: { t: string; bad: boolean } | null }) => (said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null);

/** The proof mark of the head: the server's reading of the work, else the run's own label and its promise count. */
function proofOf(r: RunRow, work: WorkItem | null, running: boolean, proven: number, total: number): { label: ProofWord; n: number; total: number; unchecked?: boolean; missing?: string | null } {
  if (work?.proof) return { label: proofWord(work.proof.label) ?? "Not checked yet", n: work.proof.proven, total: work.proof.total, unchecked: sigUnchecked(work.proof), missing: work.proof.missing };
  const w = String(labelOf(r) ?? "").toUpperCase().replace(/_/g, " ");
  if (running || !w) return { label: "Not checked yet", n: 0, total: 0 };
  if (w === "VERIFIED") return { label: "Verified", n: proven, total };
  if (w === "VERIFIED (SIGNATURE NOT CHECKED)") return { label: "Verified", n: proven, total, unchecked: true };
  if (w === "TESTED") return { label: "Tested", n: proven, total };
  if (w === "NOT PROVEN") return { label: "Not proven", n: proven, total };
  if (/^(FAILED|TAMPERED|SPEC CONFLICT|BLOCKED)/.test(w)) return { label: "Failed", n: proven, total };
  return { label: "Not checked yet", n: 0, total: 0 };
}
/** The one state word of the page: the server's when the work came with one, else read from the run. */
function stateOf(r: RunRow, work: WorkItem | null, doing: string | null, running: boolean, paused: boolean, who: string | undefined, ps: string | undefined): WorkState {
  if (work?.state) return work.state;
  if (doing === "HELD" || doing === "WAITING" || paused) return "waiting";
  if (running) return "running";
  if (ps === "merged") return "merged";
  if (ps === "closed") return "closed";
  if (who === "you" || (ps === "open" && !/^(VERIFIED|TESTED)$/.test(String(labelOf(r) ?? "").toUpperCase()))) return "waiting"; // an open pull request is never "Closed"
  if (ps === "open" && /^(VERIFIED|TESTED)$/.test(String(labelOf(r) ?? "").toUpperCase())) return "ready";
  return "closed";
}

type PState = LineState | "unread"; // unread: the run ended and got to none of its lines
interface PRow { key: string; text: string; state: PState; evidence: string; reason: string | null; checks: number | null; how: string | null }
const P_WORD: Record<PState, string> = { proven: "Proven", not: "Not proven", failed: "Failed", unchecked: "Not checked yet", unread: "Not checked" };
const P_RANK: Record<PState, number> = { failed: 0, not: 1, unchecked: 2, unread: 2, proven: 3 };

/** The promises as rows, the ones not proven first. A row opens in place and reads from what the run recorded: its reason, how many checks hold it and what kind of check it is. */
function PromiseRows({ rows, note }: { rows: PRow[]; note: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const sorted = [...rows].sort((a, b) => P_RANK[a.state] - P_RANK[b.state]);
  return (
    <div data-testid="promises">
      {note ? <p className="lk-f2 lk-sm lk-text">{note}</p> : null}
      <ListRows label="Promises">
        {sorted.map((p) => {
          const on = open === p.key;
          return (
            <Fragment key={p.key}>
              <ListRow onClick={() => setOpen(on ? null : p.key)} mark={<LineBar state={p.state === "unread" ? "unchecked" : p.state} />} title={p.text} facts={`${P_WORD[p.state]}${p.evidence ? ` · ${p.evidence}` : ""}`} right={<Icon id={on ? "down" : "right"} />} />
              {on ? (
                <div className="lk-sect lk-text" data-testid="promise-open">
                  <p>{p.reason ? <ReasonLine reason={p.reason} /> : p.state === "proven" ? "Loki ran a check for this line and it held." : p.state === "unchecked" ? "This line has not been checked yet." : p.state === "unread" ? "The run ended without a check of this line." : "No reason was recorded for this line."}</p>
                  {p.checks !== null ? <p className="lk-f2 lk-sm">{p.checks === 0 ? "No test or command shows this line." : `${p.checks} check${p.checks === 1 ? "" : "s"} hold${p.checks === 1 ? "s" : ""} this line.`}</p> : null}
                  {p.how ? <p className="lk-f2 lk-sm">What can check it: {p.how}.</p> : null}
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </ListRows>
    </div>
  );
}

/** A heading with a fold under it: for what a person reads only when they want the detail. */
function Folded({ label, count, open: start = false, children }: { label: string; count?: number; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(start);
  useEffect(() => { if (start) setOpen(true); }, [start]);
  return <div className="lk-sect"><Fold label={label} open={open} count={count} onToggle={() => setOpen((o) => !o)} />{open ? children : null}</div>;
}

/** A pre block of raw text, with the words for a screen reader before it. */
const Raw = ({ children }: { children: string }) => <pre className="lk-code lk-pad lk-mono" tabIndex={0}>{children}</pre>;

/** The page for one run, pure in its props so it can be drawn in a test. Every fetched input is optional: without it the page draws from d alone. */
/** caps: what this Hub can do (canDo draws a control that cannot succeed as disabled, with the reason). base: tab addresses (the work page keeps
 *  them on #work/<id>). workPage: this is the latest attempt of the work page, so the newer-attempt banner is never drawn and the earlier attempts
 *  and total cost are. onStarted: a start from this page began a run (the work page reads the work again and shows the new attempt in place). */
export function RunPage({ r, d, err, section, onGone, events = null, eventsCut = false, previews = [], checks = null, work = null, checking = false, decisions: snapshot = null, result = null, resultKnown = true, onChanged = () => undefined, caps = null, base, workPage = false, onStarted, newer: arrived = false, onSeen, goalBack, historicalGoalBack = false, assignmentView = false, tick = 0 }: {
  r: RunDetail | RunRow; d: RunDetail | null; err: string | null; section: RunSection; onGone: () => void;
  events?: RunEvent[] | null; eventsCut?: boolean; previews?: readonly Preview[]; checks?: RunChecks | null; work?: WorkItem | null; checking?: boolean; decisions?: RunDecisions | null; result?: Result | null; resultKnown?: boolean; onChanged?: () => void;
  goalBack?: string; historicalGoalBack?: boolean; assignmentView?: boolean; caps?: WorkCaps | null; base?: (s: RunSection) => string; workPage?: boolean; onStarted?: () => void; newer?: boolean; onSeen?: WorkView["onSeen"]; tick?: number;
}) {
  const running = isRunning(r);
  const decisions = snapshot?.source_id === r.source_id && snapshot.run_id === r.run_id ? snapshot : null;
  // The first answer is held per run, so the tab does not jump under the reader when the run ends.
  const first = useRef({ run: r.run_id, running });
  if (first.current.run !== r.run_id) first.current = { run: r.run_id, running };
  const opened = first.current.running;
  const { tab, fold } = pieceTab(section, opened);
  const [det, setDet] = useState(fold === "details"), [undo, setUndo] = useState<"here" | "away" | null>(null);
  const undoBlock = useRef<HTMLDivElement>(null), question = useRef<HTMLDivElement>(null);
  useEffect(() => { if (fold === "details") setDet(true); }, [fold]);
  const [decAbsent, setDecAbsent] = useState(false);
  const sw = useStartWatch();
  const [pub, setPub] = useState<{ busy: boolean; msg: { t: string; bad: boolean } | null }>({ busy: false, msg: null });
  const publishing = useRef(false), publicationUnknown = useRef(false);
  const receipt = d?.receipt?.sha256 ?? null;
  const [pubRead, setPubRead] = useState<{ of: string; value: RunPublication | null } | null>(null), [pubRefresh, setPubRefresh] = useState(0);
  const pubKey = JSON.stringify([r.source_id, r.run_id, receipt, tick, pubRefresh]);
  const pubCurrent = pubRead?.of === pubKey ? pubRead : null;
  const publication = pubCurrent?.value ?? null;
  const publishedUrl = publication?.state === "published" ? safeHttpsHref(publication.pr_url ?? "") : null;
  const publishHeld = !publishedUrl && (publicationUnknown.current || publication?.state === "unconfirmed");
  const publicationUnread = !!receipt && !r.pr_url && !publication;
  const readPublication = (): void => setPubRefresh(n => n + 1);
  const reconcilePublication = (): void => {
    if (!receipt || publication?.can_reconcile !== true || !publishHeld || publishing.current) return;
    publishing.current = true;
    publicationUnknown.current = true;
    setPub({ busy: true, msg: null });
    void reconcileRunPublication(r.source_id, r.run_id, receipt).then(
      () => setPub({ busy: false, msg: null }),
      () => setPub({ busy: false, msg: { t: "The Hub could not confirm the exact pull request. Publication is still held.", bad: true } }),
    ).finally(() => { publishing.current = false; readPublication(); });
  };
  useEffect(() => {
    if (!receipt || running) return;
    let live = true;
    getRunPublication(r.source_id, r.run_id).then(x => {
      if (!live) return;
      const exact = x.source_id === r.source_id && x.run_id === r.run_id && x.receipt_sha256 === receipt &&
        (x.state === "ready" || x.state === "unconfirmed" || (x.state === "published" && !!safeHttpsHref(x.pr_url ?? "")));
      setPubRead({ of: pubKey, value: exact ? x : null });
    }, () => { if (live) setPubRead({ of: pubKey, value: null }); });
    return () => { live = false; };
  }, [pubKey, running, receipt, r.source_id, r.run_id]);
  const [stopOpen, setStopOpen] = useState(false);
  const [linedRun, setLinedRun] = useState<string | null>(null), [checksEnded, setChecksEnded] = useState(0);
  const [closing, setClosing] = useState<IssueClose | null>(null);
  const [ask, setAsk] = useState<"delete" | null>(null), [asked, setAsked] = useState<{ busy: boolean; msg: { t: string; bad: boolean } | null }>({ busy: false, msg: null });
  useEffect(() => { setDecAbsent(false); sw.clear(); setPub({ busy: false, msg: null }); setStopOpen(false); setAsk(null); setClosing(null); setAsked({ busy: false, msg: null }); setUndo(null); }, [r.source_id, r.run_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const readAt = useMemo(() => Date.now(), [r.run_id, r.elapsed_s]);
  const elapsed = running && typeof r.elapsed_s === "number" ? <Elapsed key={r.run_id} seconds={r.elapsed_s} at={readAt} /> : null;
  const stages = d?.stages ?? [];
  const now = runningStage(r.current_stage, stages);
  const folded = foldStages(stages, running, r.current_stage, r.pr_url);
  const acc = d?.acceptance ?? [];
  const promise = !acc.length && d?.promise && "lines" in d.promise ? d.promise : null, promiseNone = !acc.length && d?.promise && "none" in d.promise ? d.promise.none : null; // RELEASE B: shown only when the run has no acceptance list
  const proven = acc.filter((a) => a.status === "met").length;
  const open = useMemo(() => {
    const raw = (d?.not_proven ?? []).filter((n) => !acc.some((a) => a.line === n));
    return raw.map((n) => d?.not_proven_plain?.find((p) => p.raw === n) ?? { kind: "other", plain: n, holds: "unknown" as const, raw: n });
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps
  const bad = !running && tone(r) !== "ok" && labelOf(r) !== "TESTED"; // TESTED: only the lines that hold the label are items
  // What holds the label: the checks route when it answered (the server's holding items, the same ones the decisions route and the work list read),
  // else the items the run detail names (holds), else the holding lines of the run itself. On a run that did not pass and did not end NOT PROVEN, the lines
  // Loki could not class are added, so a failed run shows what failed. "PR not opened" is never an item: it is the delivery card's.
  const partial = String(verdictOf(r) ?? "").toUpperCase() === "NOT_PROVEN";
  const asItem = (h: { kind: string; plain: string; raw: string }): CheckItem => ({ kind: h.kind, plain: h.plain, file: fileOfRaw(h.raw, h.plain), raw: h.raw, holds: true, diff: null });
  const delivery = (h: { raw: string }): boolean => PR_NOT_OPENED.test(h.raw);
  const items: CheckItem[] = checks
    ? [...checks.items, ...(bad && !partial ? open.filter((h) => h.holds === "unknown" && !delivery(h)).map(asItem) : [])]
    : d?.holds ? d.holds.map((h) => asItem(open.find((o) => o.raw === h.raw) ?? { kind: h.kind, plain: h.raw, raw: h.raw }))
    : open.filter((h) => (h.holds === "yes" || (h.holds === "unknown" && bad)) && !delivery(h)).map(asItem);
  // One number for what needs a person, on every part of the page: the holding items (lib/model.ts holdingCount), grouped by kind for display, as
  // the work list row counts them.
  const cut = typeof checks?.items_cut === "number" && checks.items_cut > 0 ? checks.items_cut : 0;
  const hg = groupHolding(items), holding = holdingCount(hg) + cut;
  const itemRaws = new Set(items.map((i) => i.raw ?? i.plain));
  // What holds nothing: every line that is not an item and not the delivery line, grouped as before.
  const rest = groupHolds(open.filter((h) => !itemRaws.has(h.raw) && !delivery(h) && (h.holds === "no" || (h.holds === "unknown" && (!bad || partial)))));
  const why: { k: string; t: string }[] = [...(d?.stop_reason ? [{ k: "Stopped", t: d.stop_reason }] : []), ...(r.integrity_reasons ?? []).map((t) => ({ k: "Record", t }))];
  const files = r.diff_stat?.files ?? [];
  const rounds = useMemo(() => roundsOf(events ?? []), [events]);
  const shownRun = work?.shown ?? work?.latest;
  const exact = (attempt: { source_id: string; run_id: string } | null | undefined) => attempt?.source_id === r.source_id && attempt.run_id === r.run_id;
  const shownHere = exact(shownRun), latestHere = exact(work?.latest);
  const canActHere = !assignmentView && latestHere && caps !== null && !checking;
  const lines = result?.lines ?? (shownHere ? work?.lines : null) ?? null;
  const odd = result?.odd ?? (shownHere ? work?.odd : null) ?? null;
  const edited = odd?.kind === "edited", paused = odd?.kind === "paused" && running;
  const app = work?.app ?? null; // a new app of this Hub: it has a folder and no code host
  const distrusted = work?.trust === "not_trusted"; // a person marked it not trusted: no merge advice
  const actions = (canActHere ? result?.actions ?? [] : []).filter((a) => a.id !== "open" && actionForRun(a, r.source_id, r.run_id) &&
    (!edited || a.id === "not_trusted") && (!distrusted || !["open_pr", "accept", "not_trusted"].includes(a.id)) &&
    (!publishHeld || a.id !== "open_pr")).map((a) => a.id !== "ask_again" ? a // "open" leads to this page
    : a.body?.["kind"] === "switch" ? { ...a, label: "Open the automatic repair setting", path: withQuery(href.settings("hub"), { part: "repair" }) }
    : a.body?.["kind"] === "repair" ? { ...a, label: "Open Live for this repository", path: href.repo(repoName(r).replace(/^github\.com\//, ""), "live") } : a)
    .filter((a, _, all) => a.id !== "put_back" || !all.some((x) => x.id === "ask_again")); // a withdrawn permission: putting it back cannot help
  const returnToken = useRoute().query?.back;
  const to = (s: RunSection): string => withWorkReturn(base ? base(s) : href.run(r.source_id, r.run_id, s), returnToken);
  const label = String(labelOf(r) ?? "").toUpperCase().replace(/_/g, " ");
  const fixItems = fixableItems(items).length; // only the items a new attempt can help (the advice may say another run cannot)
  // A later publish writes published-pr.json, not the signed log, so the run's own pr_url stays empty; the detail's delivery carries that link.
  // The server's one answer for the whole piece of work (server result_lines.ts storyOf): how it was delivered, and whether anything is left to do.
  const told = lines?.delivery, nothing = lines?.nothing === true && !edited;
  const prNow = publishedUrl ?? r.pr_url ?? (!publishHeld && (!receipt || publication?.state === "ready") ?
    d?.delivery?.pr_url ?? (shownHere ? told?.url : null) : null) ?? null;
  const prRead = (prNow === r.pr_url ? r.pr_state : null) ??
    (prNow && told?.url === prNow && (told.state === "merged" || told.state === "closed")
      ? { state: told.state, merged_at: told.at, checked_at: "" } : null);
  // Read the same pull request the page links to, including one opened after the run ended.
  const shipping = useDelivery(cardRepo(repoName(r)), prNow, r.run_id, r.diff_stat?.head ?? null, tick);
  const takenBack = takenBackOf(shipping), deliveryPending = shipping.pending || !!shipping.err, current = shipping.change;
  const trusted = !edited && !distrusted && !r.tampered && !/^(TAMPERED|UNVERIFIED|SPEC CONFLICT)/.test(label);
  const showDelivery = !!prNow && trusted && prRead?.state !== "closed";
  const deliveryHoldWhy = showDelivery ? shipping.hold : null;
  const deliveryFailure = showDelivery ? shipping.failure : null;
  const delivering = deliveryFailure ?? deliveryHoldWhy ?? (showDelivery && current ? deliveryLine(current) : null);
  const shipped = showDelivery && shipping.repo && (!deliveryHoldWhy || current) ? <DeliverySteps delivery={{ ...shipping, canAct: canActHere && shipping.canAct }} /> : null;
  const unavailable = "Current action permissions for this attempt are unavailable.";
  const pubCan = canActHere ? canDo("publish", caps, { running }) : { ok: false, why: unavailable };
  const publishHold = publication?.can_reconcile === true
    ? "Publication is unconfirmed. Check the original pull request against this sealed attempt. Publication remains held if GitHub cannot confirm it."
    : "Publication is unconfirmed. Open the original attempt on the Hub machine as its owner. Checking GitHub requires the original local publication record.";
  const pubWhyNot = running ? "The run is still running." : prNow ? null : publishHeld ? publishHold : !pubCan.ok ? pubCan.why :
    !receipt ? "This run ended without a sealed receipt, so there is nothing to publish." :
    publication?.state !== "ready" ? (pubCurrent ? "Publication status is unavailable on this Hub." : "Reading publication status for this attempt.")
    : lines?.no_open ? lines.no_open.say
    : !publishable(label, r.diff_stat ? files.length : 1) ? (r.diff_stat && files.length === 0 ? "The run changed no files, so there is nothing to publish." : `Loki opens a pull request only for work labelled VERIFIED, TESTED or NOT PROVEN; this run reads ${label || "no label"}.`) : null;
  const publish: PublishAction = {
    can: !running && !prNow && pubWhyNot === null, whyNot: pubWhyNot, busy: pub.busy, msg: pub.msg,
    onPublish: () => void (async () => {
      if (publishing.current || publicationUnknown.current || !publish.can || !receipt) return;
      publishing.current = true;
      setPub({ busy: true, msg: null });
      try {
        await publishRun(r.source_id, r.run_id, receipt);
        publicationUnknown.current = true;
        setPub({ busy: false, msg: null });
        readPublication();
        onChanged();
      } catch (e) {
        publicationUnknown.current = !(e instanceof HttpError) || e.status === 408 || e.status >= 500 ||
          e.code === "busy" || e.code === "publish_outcome_unknown";
        setPub({ busy: false, msg: publicationUnknown.current ? null : { t: (e as Error).message, bad: true } });
        readPublication();
        onChanged();
      } finally { publishing.current = false; }
    })(),
  };
  // Fix, Continue draft and Start again all post the retry route: one start, watched on this screen (starting, then the new attempt, or the refusal).
  const active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const retry = (): void => {
    if (!canActHere) return;
    void sw.run(() => continueRun(r.source_id, r.run_id)).then(v => {
      if (!active.current || v.phase !== "running" || !v.run) return;
      if (workPage) onStarted?.();
      else location.hash = href.run(v.run.source_id, v.run.run_id);
    });
  };
  const fc = canActHere ? canDo("fix", caps, { running, issue: !!r.issue_ref }) : { ok: false, why: unavailable };
  const rerun = fc.ok && lines?.can_rerun !== false; // another run helps only when the engine says it does
  // A fix that cannot start is not drawn: the run's own next step, under the title, says what to do instead. An edited record starts nothing.
  const said = (lines?.next ?? "").replace(/[.\s]+$/, "");
  const openDo = notOpenedDo(d?.delivery?.not_opened, { canPublish: publish.can, gone: caps?.repo_local === false });
  const fix: FixAction | null = edited || fixItems === 0 || !rerun ? null : {
    busy: sw.busy, onFix: retry,
    note: fixNote({ can: true, whyNot: null, prUrl: prNow, prDraft: r.pr_draft ?? null, prState: prRead?.state ?? null, issue: !!r.issue_ref, n: fixItems }),
  };
  // The run's next step is the command that opens its pull request: then that button is the main one, as Next says, and the things to check stand beside it.
  const prFirst = publish.can && !distrusted && !!lines?.command && lines.command === d?.delivery?.publish_command && !actions.some((a) => a.primary);
  const canReady = canActHere && !!decisions && decisions.decidable && decisions.all_fair && decisions.ready === null;
  const next: NextAction = running ? null : nextAction({ canPublish: publish.can, canFix: rerun && !edited, findings: fixItems, holding, canReady });
  // A continued attempt checks the earlier lines again at the end: while none is checked yet, say so instead of an empty "0 of Y". A line once checked is a measured fact.
  const cont = continuesOf(events, d);
  const contLine = cont && proven === 0 && (running || acc.every((a) => a.status === "waiting")) ? continuesLine(cont) : null;
  // what a run that has not ended is doing: the server's own word, the one its row in Work has
  const word = (work?.runs ?? []).find((a) => a.source_id === r.source_id && a.run_id === r.run_id)?.label, doing = isLiveWord(word) && (running || word === "ANSWERED") ? word : running ? (paused ? "PAUSED" : "RUNNING") : null;
  const waits = doing === "WAITING" && work?.queue?.item === ""; // it waits for its provider: the process is alive, so it can still be stopped
  const halted = doing === "HELD" || (doing === "WAITING" && !waits); // its item is back in the queue: no process works on it, so there is nothing to follow, steer or stop
  const prSafe = safeHttpsHref(prNow), prNum = prNumber(prNow);
  const newer = work && !latestHere ? work : null;
  // This run is a later one of work that is told by the attempt that was merged: the head and the result are the work's, the tabs are this run's own.
  const aside = !newer && !!work?.shown && !exact(work.shown);
  const readState = stateOf(r, work, doing, running, paused, lines?.who, prRead?.state);
  const state = (current || deliveryHoldWhy) && readState === "ready" ? "waiting" : readState;
  const byLine = running || measuredAny(acc); // a finished run that measured no line has no count
  const pf = proofOf(r, work, running, proven, acc.length ? (byLine ? acc.length : 0) : promise?.lines.length ?? 0);
  const title = r.title_full ?? runTitle(r);
  // Why every line met is still no pass stands beside the label; then the result does not count the lines a second time in other words.
  const metSay = running ? "" : metWords(pf.label, pf.n, pf.total, pf.missing);

  // The one main button of the head, by state. An action of the server that needs a reason or a yes is drawn in What is left, and then the head button is quiet.
  // Nothing left to do: no main button at all.
  const headMain = nothing ? null : actions.find((a) => a.primary && !a.instead && a.id !== "stop" && a.ask.length === 0 && !a.confirm) ?? null;
  // The next step as it stands under the title; what repeats it further down is left out.
  const nextLine = !lines || distrusted || takenBack || delivering ? "" : bareText(lines.next), repeats = (t: string | null | undefined): boolean => !!t && !!nextLine && nextLine.includes(bareText(t));
  const hereActions = actions.filter((a) => a !== headMain && !repeats(a.instead));
  const spend = liveSpend(events);
  const serverMain = !nothing && actions.some((a) => a.primary && !a.instead && a.id !== "stop");
  const stoppable = running && !paused && !halted;
  const q = cardOf(d?.question, d?.blocked_question);
  const asks = !!q && !edited && !running;
  const merged = prRead?.state === "merged" || state === "merged", over = merged || nothing || prRead?.state === "closed";
  const delC = canActHere ? canDo("delete", caps) : { ok: false }, stopC = canActHere ? canDo("stop", caps) : { ok: false };
  const readClose = /^loki issues close /.test(lines?.command ?? ""), closeCan = canActHere && caps?.act === true && !edited && !running && !!r.issue_ref && (merged || nothing || readClose);
  const undoHere = canActHere && caps?.act && !edited && !!lines && !running && !nothing && (!asks || !!prNow || files.length > 0);
  const show = (at: { current: HTMLElement | null }): void => { requestAnimationFrame(() => { at.current?.focus({ preventScroll: true }); at.current?.scrollIntoView({ block: "nearest" }); }); };
  const openUndo = (): void => { setUndo(caps?.repo_local === false ? "away" : "here"); show(undoBlock); };
  // One main button: an action of the server, else the answer to the question, else what this run can do next (the fix, or marking it ready), else its pull request.
  const blocked = serverMain || edited || distrusted || nothing;
  const fixMain = next === "fix" && !!fix && !blocked && !asks;
  const readyMain = next === "ready" && !blocked && !asks;
  const lead = blocked || fixMain || readyMain ? "quiet" : "main";
  // A page that opened on What was asked reaches What is left by its own address, not the bare one.
  const toLeft = to(opened ? "open" : "overview");
  const stopPart = (button: boolean): ReactNode => <StopRun key={`${r.source_id}/${r.run_id}`} source={r.source_id} run={r.run_id} button={button} open={stopOpen} onOpen={setStopOpen} onChanged={onChanged} />;
  const seeOnly = over || !!deliveryHoldWhy || !!deliveryFailure || (!!delivering && current?.state !== "waiting_for_merge") || !!shipping.err || deliveryPending || !canActHere;
  const issueHost = work && "issue_host" in work ? work.issue_host : undefined;
  const originSlug = r.origin_repo?.toLowerCase() ?? null;
  const liveRepo = r.issue_ref || work?.issue_ref
    ? typeof issueHost === "string" && /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/.test(issueHost) &&
      originSlug && /^[\w.-]+\/[\w.-]+$/.test(originSlug) && originSlug === work?.origin_repo?.toLowerCase()
      ? `${issueHost}/${originSlug}` : null
    : r.origin_repo;
  const liveHref = liveRepo && app ? withQuery(href.hub("deploys"), { repo: liveRepo, app: app.name }) : null;
  const headButton = headMain ? <ActionBtn key={actionKey(headMain)} a={headMain} primary onChanged={onChanged} openHref={toLeft} sw={sw} onRetry={retry} />
    : stoppable && stopC.ok ? stopPart(true)
    : asks ? <Button kind={lead} href={toLeft} onClick={() => show(question)}>{!canActHere || q.can_answer === false ? "View question" : "Answer"}</Button>
    : merged && liveHref ? <Button kind={lead} href={liveHref}>Open the app</Button>
    : prSafe ? <Button kind={seeOnly ? "quiet" : lead} href={prSafe} target="_blank" rel="noopener noreferrer" icon="ext">{seeOnly ? "See the pull request" : "Review the pull request"}</Button>
    : closeCan && readClose ? <Button kind={lead} busy={asked.busy} onClick={() => doClose()}>Close the issue</Button>
    : null;
  useFrame({ title, repo: repoName(r), ownMain: (!!headButton && !nothing) || serverMain || fixMain || readyMain || (publish.can && prFirst) });
  const menu: MenuItem[] = [
    { label: "Copy link", icon: "copy", onSelect: () => void copyText(location.href) },
    ...(prSafe && (headMain ? headMain.path !== prSafe : (stoppable && stopC.ok) || asks || (merged && liveHref)) ? [{ label: "See the pull request", icon: "ext" as IconId, onSelect: () => { window.open(prSafe, "_blank", "noopener,noreferrer"); } }] : []),
    ...(app?.folder ? [{ label: "Copy the app folder", icon: "copy" as IconId, onSelect: () => void copyText(app.folder) }] : []),
    ...(stoppable && canActHere ? [{ label: "Tell Loki something", icon: "right" as IconId, onSelect: () => { location.hash = to("activity"); } }] : []),
    ...(closeCan ? [{ label: "Close the issue", icon: "check" as IconId, onSelect: () => doClose() }] : []),
    ...(undoHere ? [{ label: "Undo this change", icon: "back" as IconId, onSelect: openUndo }] : []),
    ...((headMain && stoppable && stopC.ok) || (!edited && delC.ok) ? ["line" as const] : []),
    ...(headMain && stoppable && stopC.ok ? [{ label: "Stop", icon: "stop" as IconId, harm: true, onSelect: () => setStopOpen(true) }] : []),
    ...(!edited && delC.ok ? [{ label: "Delete run", icon: "x" as IconId, harm: true, onSelect: () => setAsk("delete") }] : []),
  ];
  // the first press reads what Loki would write on the issue and shows it; the yes closes it with that same pull request
  const doClose = (pr?: number): void => {
    if (!closeCan || asked.busy) return;
    setAsked({ busy: true, msg: null });
    void closeIssue(r.source_id, r.run_id, pr).then((x) => {
      if (!x.closed) { setClosing(x); setAsked({ busy: false, msg: null }); return; }
      setClosing(null);
      setAsked({ busy: false, msg: { t: x.already ? `${x.issue} is closed already.` : `Closed ${x.issue} as done in #${x.pr.number}.${x.labels_set === false ? " Its labels could not be set." : ""}`, bad: false } });
    }, (e: unknown) => { setClosing(null); setAsked({ busy: false, msg: { t: actionFailure(e), bad: true } }); });
  };
  const doAsk = (): void => {
    if (!canActHere) return;
    const what = ask;
    setAsked({ busy: true, msg: null });
    void (async () => {
      try {
        if (what === "delete") { await deleteRun(r.source_id, r.run_id); if (active.current) onGone(); }
        setAsk(null);
      } catch (e) { setAsked({ busy: false, msg: { t: (e as Error).message, bad: true } }); setAsk(null); }
    })();
  };
  const head = (
    <>
      {goalBack ? <Button kind="plain" icon={assignmentView ? "back" : undefined} href={goalBack}>
        {historicalGoalBack ? "Reopen original goal link" : assignmentView ? "Back to assigned work" : "View assigned work"}
      </Button> : null}
      {headButton}
      {headMain && stoppable && stopC.ok ? stopPart(false) : null}
      <MenuButton ariaLabel="More" icon="more" items={menu} align="end" />
    </>
  );
  const branch = d?.delivery?.branch ?? null;
  const facts = (
    <>
      {r.issue_ref ? <span>{r.issue_ref}</span> : null}
      {r.issue_ref && (issueHost === null || typeof issueHost === "string") ? <span>{issueHost ?? "Code host unconfirmed"}</span> : null}
      {work?.asked_by || r.actor ? <span>Asked by {work?.asked_by ?? r.actor}</span> : null}
      {branch ? <span className="lk-line" data-work-branch=""><span className="lk-mono lk-long" title="Branch">{branch}</span><CopyButton text={branch} label="Copy the branch" small iconOnly /></span> : null}
      {running ? <>{elapsed ? <span>{elapsed} so far</span> : null}<Priced why={unpricedWhy(r)}>{spend?.now.replace(/ so far\.$/, " spent").replace(/\.$/, "") ?? spentPhrase(r)}</Priced></> : <span>{r.ended_at ? `finished ${ago(r.ended_at)}` : ago(r.started_at ?? r.last_event_at)}</span>}
      {goalIdOf(r.change_id ?? d?.change_id) ? <PartOfGoal changeId={r.change_id ?? d?.change_id}
        link={!assignmentView && !(d?.started_by ?? r.started_by)?.startsWith("queue:")} /> : null}
    </>
  );

  // Details: the same thirteen facts on every detail page.
  const ro = ranOn(r);
  const details: [string, ReactNode][] = [
    ["Repository", repoName(r) ? <a className="lk-link" href={href.repo(repoName(r))}>{repoName(r)}</a> : null],
    ["Issue", r.issue_ref],
    ["Pull request", prSafe ? <a className="lk-link" href={prSafe} target="_blank" rel="noopener noreferrer">{prNum ? `#${prNum}` : "Open"}{prRead?.state ? ` ${prRead.state}` : r.pr_draft ? " draft" : ""}</a> : null],
    ["App", app && liveHref ? <a className="lk-link" href={liveHref}>{app.name}</a> : app?.name ?? null],
    ["Started", r.started_at ? <Time at={r.started_at} /> : null],
    ["Updated", work?.updated_at ? <Time at={work.updated_at} /> : r.last_event_at ? <Time at={r.last_event_at} /> : null],
    ["Took", running ? elapsed : duration(r.wall_s ?? r.elapsed_s) || null],
    ["Cost", <Priced why={unpricedWhy(r)}><Money usd={work && workPage && typeof work.cost_usd_total === "number" ? work.cost_usd_total : r.cost_usd} /></Priced>],
    ["Attempts", work ? String(work.attempts) : null],
    ["Model", r.model],
    ["Runner", ro ? (ro.href ? <a className="lk-link" href={ro.href}>{ro.name}</a> : ro.name) : null],
  ];

  const tabs: TabItem[] = [
    { id: "left", label: "What is left", href: toLeft, count: nothing ? undefined : holding || undefined },
    { id: "asked", label: "What was asked", href: to("promised"), count: acc.length || promise?.lines.length || undefined },
    { id: "history", label: "History", href: to("activity") },
  ];

  // ---- notes above the result ----
  const startedSay = work && !newer && work.latest.run_id === r.run_id ? work.latest.started?.say : null; // why Loki or the Hub started the latest attempt
  const recovery = showDelivery ? shipping.back : null;
  const repair = recovery?.repair;
  const deployments = resultKnown && !err && !running && trusted ? deploymentHistoryOf(result, r) : [];
  const notes = (
    <>
      {startedSay ? <p className="lk-long">{startedSay}</p> : null}
      {takenBack ? <TakenBackNote back={takenBack} /> : null}
      {recovery && !takenBack ? <Note tone="bad">{recovery.say}</Note> : null}
      {recovery && (repair || !recovery.answered) ? <div className="lk-line">
        {repair ? <span className="lk-long">{repair.say}</span> : null}
        {repair?.work ? <Button kind="plain" small href={href.work(repair.work)}>Open the repair</Button> : null}
        {!recovery.answered ? <Button kind="plain" small href={withQuery(href.home(), { open: `delivery:taken:${shipping.repo}:${recovery.change}` })}>Review recovery</Button> : null}
      </div> : null}
      {deployments.length ? <ul aria-label="Signed deployments for this attempt">
        {deployments.map(d => <li key={d.id} className="lk-long"><a className="lk-link" href={withQuery("#live/history", {
          repo: d.repo, open: `app:${d.repo}|${d.id}`, at: d.environment, target: d.target, head: d.commit,
        })}>Review deployment evidence for {d.target} in {d.environment}</a>{" "}<code>{d.commit.slice(0, 12)}</code></li>)}
      </ul> : resultKnown && !err && (recovery || deliveryFailure) ?
        <p className="lk-f2">The Hub could not link this attempt to an exact signed deployment.</p> : null}
      {newer ? <Note>A newer attempt exists. This page shows an earlier attempt, pinned. <a className="lk-link" href={href.run(newer.latest.source_id, newer.latest.run_id)}>Open the latest attempt</a></Note> : null}
      {aside && work ? <Note>This run came after the work was merged. The tabs below show what this run recorded. <a className="lk-link" href={workHref(work)}>Open the work</a></Note> : null}
      {edited ? <Note tone="bad">Do not merge. {odd?.say}</Note> : odd && odd.kind !== "paused" ? <Note>{odd.say}</Note> : null}
      {distrusted ? <Note tone="bad">A person marked this attempt as not trusted, so it is not offered for merging.</Note> : null}
      {asked.msg ? <Say said={asked.msg} /> : null}
    </>
  );

  // ---- what is left, and the result ----
  const steps: Step[] = folded.map((g) => ({ name: g.name, state: (g.status === "running" ? "now" : g.status === "failed" ? "broke" : g.status === "waiting" ? "idle" : g.status) as StepState, seconds: g.seconds }));
  const logGroups = useMemo(() => logOf(events, folded), [events, folded]);
  const [selectedStep, selectStep] = useState<number | null>(null);
  const step = selectedStep === null ? null : logGroups[selectedStep];
  const request = useRef<HTMLDivElement>(null), evidence = useRef<HTMLDivElement>(null), changes = useRef<HTMLDivElement>(null), factsBlock = useRef<HTMLDivElement>(null);
  const carded = !running && (!!d || !!err);
  const deliveryCard = !!d && !edited && !distrusted && !app && !merged && !publishHeld && !publicationUnread;
  // These are real destinations within the three existing addressable tabs.
  const target = section === "promised" ? request : section === "proof" ? evidence : section === "change" ? changes : section === "cost" ? factsBlock : null;
  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      target.current?.focus({ preventScroll: true });
      target.current?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [target, !!d]);
  const progress = (
    <div data-work-stages="">
      {stages.length || (running && !halted && !paused) ? (
        <StageLine steps={steps} onSelect={(i) => selectStep((at) => at === i ? null : i)} attempt={work && work.attempts > 1 ? { n: work.runs.findIndex((a) => a.run_id === r.run_id) < 0 ? work.attempts : work.attempts - work.runs.findIndex((a) => a.run_id === r.run_id), of: work.attempts, items: work.runs.filter((a) => a.run_id !== r.run_id).slice(0, 8).map((a) => ({ label: `${ago(a.started_at)}, ${workLabelWord(a.label)}`, href: href.run(a.source_id, a.run_id) })) } : undefined} />
      ) : null}
      {step ? (
        <div className="lk-sect" aria-live="polite">
          <div className="lk-line"><h2 className="lk-grow">{step.step}</h2><Button small kind="plain" onClick={() => selectStep(null)}>Close</Button></div>
          {step.lines.length ? step.lines.slice(-3).map((line, i) => <p className="lk-long" key={i}>{line.time} {line.text}</p>)
            : <p className="lk-f2">{events ? "No activity recorded for this step." : "Reading activity."}</p>}
        </div>
      ) : null}
    </div>
  );
  const resultBody = running
    ? <>
        <p>{waits ? work?.queue?.why : halted ? (!newer && work?.queue?.why) || (doing === "HELD" ? "It is held for you. No process works on it now." : "It waits in the queue. No process works on it now.") : paused ? "Loki paused this run." : <>{now.sentence}{elapsed ? <> {elapsed} so far.</> : null}</>}</p>
      </>
    : lines ? <>
        {metSay || !(lines.done.trim() || lines.left.trim()) ? null : <p>{resultSay(!/^\d+ things?$/.test(lines.left.trim()) ? lines : holding > 0 && !nothing ? { ...lines, left: `${holding} thing${holding === 1 ? "" : "s"} to check` } : !holding && !measuredAny(acc) ? { ...lines, left: "" } : lines)}</p>}
        {(lines.numbers ?? []).map((n, i) => <p key={`number-${i}`}>{n.said}</p>)}
        {(lines.numbers_worse ?? []).map((s, i) => <p key={`worse-${i}`}>{s}</p>)}
      </>
    : resultKnown ? <p>This Hub did not send the result for this run. What it recorded is under History.</p> : <Loading what="Reading the result" rows={2} />;
  // Paths come from the change, so they are shown as text only.
  const since = !running && !takenBack && (state === "waiting" || state === "ready") ? d?.review_since ?? null : null; // a reviewer's sentences: shown as text only
  const note = !running && lines?.left && lines.left_raw ? engineNote(lines.left_raw, lines.left) : null;
  const left = (
    <>
      {resultBody}
      {publishHeld ? <Quiet action={publication?.can_reconcile === true
        ? <Button small busy={pub.busy} onClick={reconcilePublication}>Check GitHub for the original pull request</Button>
        : <Button small onClick={readPublication}>Try again</Button>}>{publishHold}</Quiet> : null}
      {publishHeld ? <Say said={pub.msg} /> : null}
      {!publishHeld && publicationUnread && !running && !edited && !distrusted && !app ?
        <Quiet action={pubCurrent ? <Button small onClick={readPublication}>Try again</Button> : undefined}>
          {pubCurrent ? "Publication status is unavailable on this Hub." : "Reading publication status for this attempt."}
        </Quiet> : null}
      {err ? <Quiet action={<Button small onClick={onChanged}>Try again</Button>}>{err}</Quiet> : null}
      {running && !halted && !paused ? <p className="lk-f2">{waits ? "Nothing to do." : "Nothing to do. Loki is working on it."}</p> : null}
      {running && !halted && !paused && spend?.quote ? <Note tone="warn">{spend.now} {spend.quote}</Note> : null}
      {paused ? <><p>{odd?.say}</p>{canActHere ? <PausedPlaces source={r.source_id} run={r.run_id} places={odd?.places} /> : null}</> : null}
      {deliveryHoldWhy ? <Note tone="warn">{deliveryHoldWhy} <Button small onClick={shipping.retry}>Try again</Button></Note> : null}
      {deliveryFailure && deliveryFailure !== deliveryHoldWhy ? <Note tone="bad">{deliveryFailure}{current ? <> <a className="lk-link" href={withQuery(href.home(), { open: `delivery:failing:${shipping.repo}:${current.change}` })}>Review the failing journey</a></> : null}</Note> : null}
      {!running && !q && !takenBack && !recovery && !publishHeld && !publicationUnread && !deliveryHoldWhy && !deliveryFailure && (lines || delivering) && !distrusted && !(deliveryPending && trusted && !partial && !r.pr_draft) ? <p>{delivering ?? lines?.next}</p> : null}
      {!running && !lines && !q && !prNow && !delivering && resultKnown && !err ? <p className="lk-f2">The Hub recorded no next step for this attempt.</p> : null}
      {since ? (
        <Folded label="Since the last review">
          {since.read ? <p>{since.read}</p> : null}
          {([["Closed", since.closed], ["Still open", since.open], ["New", since.new]] as const).map(([word, rows]) => rows?.length ? (
            <Fragment key={word}>
              <p className="lk-f2 lk-sm">{word}</p>
              <ul>{rows.map((t, i) => <li key={i} className="lk-long">{t}</li>)}</ul>
            </Fragment>
          ) : null)}
          {since.untouched?.length ? (
            <>
              <p className="lk-f2 lk-sm">Still open, and nobody touched its lines since the last review</p>
              <ul>{since.untouched.map((t, i) => <li key={i} className="lk-long">{t}</li>)}</ul>
            </>
          ) : null}
          {since.settled ? <p className="lk-f2 lk-sm">{since.settled === 1 ? "1 thread on the pull request was closed." : `${since.settled} threads on the pull request were closed.`}</p> : null}
          {since.unsettled?.n ? <p className="lk-f2 lk-sm">{since.unsettled.n === 1 ? "1 thread could not be closed" : `${since.unsettled.n} threads could not be closed`}: {since.unsettled.why}. Loki tries again when it next works on this pull request.</p> : null}
        </Folded>
      ) : null}
      {note ? <Folded label="What the engine wrote"><Raw>{note}</Raw></Folded> : null}
    </>
  );
  const workId = latestHere ? work?.change_id ?? work?.id ?? null : null;
  const resultCards = running ? null : (
    <>
      {carded ? (
        <section className="lk-rcard" data-testid="card-change">
          <h2 className="lk-rcard-h">The change</h2>
          {deliveryCard || shipped ? <div className="lk-sect" role="region" aria-label="Delivery">
            {deliveryCard && d ? <DeliveryCard prUrl={prNow} prDraft={r.pr_draft ?? d.delivery?.published?.draft ?? null} prState={prRead} checking={checking} delivery={d.delivery} say={told} head={r.diff_stat?.head ?? null} publish={publish} gone={caps?.repo_local === false} todo={(!told || told.state === "none") && (!r.diff_stat || files.length > 0) && !isGoneNext(said) ? openDo : ""} primary={prFirst && !asks} changeId={r.change_id ?? d.change_id ?? null} /> : null}
            {!edited && !distrusted && !app && !merged ? <GitHubCard merge={d?.merge} prUrl={null} prDraft={r.pr_draft} prState={null} checking={false} /> : null}
            {shipped}
          </div> : null}
          {workId ? <><Tries workId={workId} />{/* a run with no files, pull request or merge made no change to affect anyone; read again when it ends, not on every tick */}
            {files.length || prNow || merged ? <CustomerEffect tick={r.ended_at ?? ""} run={{ source_id: r.source_id, run_id: r.run_id }} /> : null}
            <RequestTimeline key={workId} id={workId} /></> : null}
          {r.diff_stat || fold === "change" ? <div ref={changes} tabIndex={-1} role="group" aria-label="Changes"><Folded label="See what changed" open={fold === "change"}>
            {r.diff_stat ? <ChangeView workId={workId} expectedHead={r.diff_stat.head} mayReview={canActHere} pr={prSafe ? { href: `${prSafe.replace(/\/+$/, "")}/files`, label: "See the pull request", short: "Pull request" } : undefined} />
              : <p className="lk-f2">The files this run changed are not measured on this Hub.</p>}
          </Folded></div> : null}
        </section>
      ) : null}
      <section className="lk-rcard" data-testid="card-see">
        <h2 className="lk-rcard-h">See it</h2>
        <PreviewCard previews={previews.filter((p) => p.state !== "removed")} />
        {canActHere && work ? <PreviewPoint key={checksEnded} workId={work.id} onLines={setLinedRun} /> : null}
        {!assignmentView ? <AppProof canAct={canActHere} source={r.source_id} run={r.run_id} listed={!!work && linedRun === `${r.source_id}/${r.run_id}`} onEnded={() => setChecksEnded((n) => n + 1)} /> : null}
        {canActHere && app ? <AppHome app={app} source={r.source_id} run={r.run_id} recordHref={to("proof")} /> : null}
        {r.ended_at && r.origin_repo && trusted && !deliveryPending && !shipping.failure ? <RepoDoor repo={r.origin_repo} quiet notThis openOnly={!canActHere || !!takenBack || (!!prNow && !merged) || current?.state === "waiting_for_yes"} noBack={prRead?.state !== "merged"} /> : null}
      </section>
    </>
  );

  // ---- the tabs ----
  const promiseRows: PRow[] = acc.length
    ? acc.map((a, i) => ({ key: `a${i}`, text: a.line, state: !byLine ? "unread" : a.status === "met" ? "proven" : a.status === "unmet" ? (/FAIL/.test(label) ? "failed" : "not") : running || !label ? "unchecked" : "not", evidence: byLine && typeof a.checks === "number" ? (a.checks === 0 && a.status !== "met" ? (running ? "" : "no test found") : `${a.checks} check${a.checks === 1 ? "" : "s"}`) : "", reason: a.reason, checks: byLine && typeof a.checks === "number" ? a.checks : null, how: null }))
    : (promise?.lines ?? []).map((l, i) => ({ key: `p${i}`, text: l.line, state: "unchecked" as PState, evidence: PROMISE_CHECK_WORD[l.check] ?? PROMISE_CHECK_WORD.unclassified!, reason: null, checks: null, how: PROMISE_CHECK_WORD[l.check] ?? PROMISE_CHECK_WORD.unclassified! }));
  const promiseNote = acc.length ? `${acc.length} line${acc.length === 1 ? "" : "s"}${d?.acceptance_source === "spec" ? ", from the specification" : d?.acceptance_source === "issue" ? ", taken from the issue's own acceptance list" : d?.acceptance_source === "plan" ? ", from the plan Loki wrote" : ""}. ${contLine ?? (!byLine ? `${NOT_BY_LINE}.` : lines || running ? "" : `${promisedText(proven, acc.length)}.`)}`
    : promise ? `${promise.lines.length} line${promise.lines.length === 1 ? "" : "s"}, ${promise.source === "plan" ? "from the plan Loki wrote" : "written by a model reading the task and the repository"}. ${PROMISE_NOT_PROVED}` : null;
  // An edited record starts nothing, a new start would not go on with this pull request, or this viewer cannot start one.
  const noRemark = noRemarkWhy({ refused: edited && odd ? odd.say : decisions?.no_send_back ?? (fc.ok ? null : fc.why), prState: prRead?.state, rerun });
  const agreed = runAgreement(events ?? []);
  const askedTab = (
    <div ref={request} tabIndex={-1} role="group" aria-label="What was asked">
      {promiseRows.length > 0 ? <PromiseRows rows={promiseRows} note={promiseNote} />
        : <Empty title={running ? "Nothing is checked yet" : "No promise list was recorded"}>{promiseNone ? `No promise list was written: ${promiseNone}.` : running ? "Checking happens in the Check step, near the end." : "This run recorded no lines to prove."}</Empty>}
      {d?.split_note ? <p className="lk-f2 lk-sm">{d.split_note}</p> : null}
      {agreed ? <GoalAgreement agreement={agreed} status="recorded" now={Date.now()} /> : null}
      <TaskReading source={r.source_id} run={r.run_id} reading={d?.reading} running={running} />
      <Explained of={JSON.stringify([r.source_id, r.run_id])} events={events ?? []} instead={noRemark} send={(note) => sw.run(() => remarkRun(r.source_id, r.run_id, note))} />
    </div>
  );
  const hostAsked = result?.stand_in?.actions.some((a) => a.id === "no_host") ?? false; // the question below says why it waits, and its No is the press that marks it seen
  const showDecisions = canActHere && !(nothing && items.length > 0) && !running && labelOf(r) === "TESTED" && !decAbsent;
  const leftTab = (
    <>
      {canActHere && workPage && work && onSeen && (arrived || !hostAsked) ? <Seen work={work} told={!!delivering || repeats(work.waiting?.why)} newer={arrived} onChange={onSeen} /> : null}
      {asks && q ? <div ref={question} tabIndex={-1} role="group" aria-label="The question of this run"><QuestionCard card={canActHere ? q : { ...q, can_answer: false }} source={r.source_id} run={r.run_id} /></div> : <>{canActHere && result?.stand_in ? <div className="lk-sect"><NewHost ask={result.stand_in} onDone={onChanged} /></div> : null}<Buttons actions={hereActions} onChanged={onChanged} openHref={to("overview")} sw={sw} onRetry={retry} mainOk={!headMain && !nothing && !hostAsked} /></>}
      {sw.view ? <Note tone={sw.view.phase === "refused" || sw.view.phase === "exited" ? "bad" : "ok"}>{sw.view.text}</Note> : null}
      {carded ? null : shipped}
      {!showDecisions && !running && decisions ? <DisputeHistory dec={decisions} /> : null}
      {nothing && items.length > 0 ? (
        <Folded label="What was not proven when it ended" count={holding}><HoldList items={items} full={false} /></Folded>
      ) : showDecisions ? (
        <Section title={holding ? `${holding} thing${holding === 1 ? "" : "s"} to check` : "To look at"}>
          <p>Read each edit and say whether it is fair. When every item is fair you can mark the pull request ready; the signed receipt does not change.</p>
          <Decisions key={decisions?.receipt_sha256} source={r.source_id} run={r.run_id} checks={checks?.items ?? []} initial={decisions} onAbsent={() => setDecAbsent(true)} fix={fix} primaryFix={fixMain} primaryReady={readyMain} start={sw.view} />
        </Section>
      ) : items.length > 0 ? (
        <Section title={onlyAdds(items) ? "Every edit only adds. Nothing was taken out." : holding ? `${holding} thing${holding === 1 ? "" : "s"} to check` : "To look at"}>
          <ItemSections items={items} full fix={fix} primaryFix={fixMain} start={sw.view} />
          {cut ? <p className="lk-f2 lk-sm">{cut} more {cut === 1 ? "item holds" : "items hold"} the label and {cut === 1 ? "is" : "are"} not listed here.</p> : null}
        </Section>
      ) : null}
      {d?.checks_said?.length ? (
        <Folded label={`What the independent checks printed: ${d.checks_said.length} did not pass`} open={items.length === 0 && !nothing}>
          <p className="lk-f2 lk-sm">Loki keeps this from the sessions that write the code, so a session cannot write code that only passes the check.</p>
          {d.checks_said.map((c, i) => <Fragment key={i}><p>{c.about || "Another check"}</p><Raw>{[...(c.ran ? [`It ran: ${c.ran}`] : []), c.printed || "It printed nothing.", ...(c.file ? [`All of it: ${c.file}`] : [])].join("\n")}</Raw></Fragment>)}
        </Folded>
      ) : null}
      {rest.length > 0 ? <Folded label="Other notes" count={rest.reduce((s, g) => s + g.items.length, 0)}>{rest.map((g) => <Group key={g.key} g={g} open={false} />)}</Folded> : null}
    </>
  );

  const activityTab = (
    <>
      {skippedSay(folded) ? <p className="lk-f2 lk-sm">{skippedSay(folded)}</p> : null}
      {canActHere && (stoppable || !running) ? <Steer source={r.source_id} run={r.run_id} events={events} /> : null}
      <Section title="Log">{events ? <LogView groups={logGroups} running={running} name="Log of this run" /> : <Loading what="Reading the log" rows={3} />}{eventsCut ? <p className="lk-f2 lk-sm">This run has more events than the page reads, so the oldest lines are not shown.</p> : null}</Section>
      {stages.length > 0 || running ? <Section title="Where the time went"><TraceTimeline source={r.source_id} run={r.run_id} tick={r.last_seq} allowStop={canActHere} /></Section> : null}
      {canActHere && work ? <ChatThread workId={work.id} /> : null}
      <BuiltBy runId={r.run_id} />
      <ToolCalls runId={r.run_id} />
    </>
  );
  const recordTab = (
    <>
      <div ref={evidence} tabIndex={-1} role="group" aria-label="Evidence"><ReceiptSection r={r} d={d} /></div>
      {running ? null : <Section title="Was Loki right?"><RunMarks source={r.source_id} run={r.run_id} tick={r.last_seq} /></Section>}
      {!canActHere || running || halted ? null : <SavePlaybook sourceId={r.source_id} runId={r.run_id} />}
      {workPage && work ? <Section title="Decisions, approvals and deploys"><Record ids={recordIds(work)} tick={r.last_seq} /></Section> : null}
      <Section title="Ids"><RecordIds r={r} d={d} work={work} lines={lines} app={app} why={why} /></Section>
      {rounds.length > 0 ? <Folded label="Rounds" count={rounds.length} open={fold === "rounds"}><Rounds rounds={rounds} built={d ?? r} running={running} cut={eventsCut} story={storyOf(events ?? [])} /></Folded> : null}
      {workPage && work && work.runs.length > 0 ? <Folded label="Attempts" count={work.attempts} open={fold === "attempts"}><Attempts work={work} current={r} /></Folded> : null}
      <Folded label="What it reached and who acted"><Safety source={r.source_id} run={r.run_id} tick={r.last_seq} /></Folded>
    </>
  );

  const took = duration(running ? r.elapsed_s : r.wall_s ?? r.elapsed_s);
  const spent = work && workPage && typeof work.cost_usd_total === "number" ? usd(work.cost_usd_total) : money(r);
  const foot = (
    <>
      <div ref={factsBlock} tabIndex={-1} role="group" aria-label="Run details"><FoldLine label="Details" state={running ? undefined : `${took ? `Took ${took}, c` : "C"}ost ${spent}`} open={det} onToggle={() => setDet((o) => !o)}>
        {det ? (
          <>
            <FactList items={details} />
            {r.diff_stat ? <p className="lk-f2">{files.length} file{files.length === 1 ? "" : "s"}, {r.diff_stat.added.toLocaleString("en-US")} lines added, {r.diff_stat.removed.toLocaleString("en-US")} removed, measured against <span className="lk-mono">{shortSha(r.diff_stat.base)}</span>.</p> : null}
            <Cost r={r} d={d} folded={folded} events={events} cut={eventsCut} running={running} />
          </>
        ) : null}
      </FoldLine></div>
      {/* it stays while the page reads its rights again, so the plan is read once; Apply waits for them */}
      {undo && !running ? (
        <div ref={undoBlock} className="lk-sect" tabIndex={-1} role="group" aria-label="Undo this change">
          <h2>Undo this change</h2>
          {undo === "here" ? <UndoThis source={r.source_id} run={r.run_id} hold={undoHere ? undefined : unavailable} onClose={() => setUndo(null)} />
            : <><p className="lk-f2">This Hub cannot undo this change from here. A merged pull request can be taken back on GitHub, with Revert on its page.</p>
              <div className="lk-line"><Button onClick={() => setUndo(null)}>Close</Button></div></>}
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <DetailPage title={title} state={takenBack ? undefined : state} seal={<Mark size="page" state={takenBack ? "closed" : state} label={markLabel(pf.label)} proven={pf.n} total={pf.total} failed={/FAIL/.test(label) ? acc.filter((a) => a.status === "unmet").length : undefined} say={takenBack ? "Taken back" : undefined} />}
        proof={<>{takenBack ? <b>Taken back</b> : null}{running ? null : <LabelWord label={pf.label} proven={pf.n} total={pf.total} />}{!running && !aside && !byLine && acc.length > 0 && pf.total === 0 ? <span>{NOT_BY_LINE}</span> : null}{running ? null : metSay ? <span>{metSay}</span> : pf.unchecked && pf.label === "Verified" && !/signature/i.test(lines?.done ?? "") ? <span title="This Hub holds no key to check the signature. Run loki verify where the key is.">signature not checked here</span> : null}</>} facts={facts} actions={head} stages={progress} notes={notes} left={left} result={resultCards} foot={foot}
        tabs={tabs} current={tab} tabsLabel="Sections of this work">
        {tab === "left" ? leftTab : tab === "asked" ? askedTab : <>{activityTab}{recordTab}</>}
        {sw.view && tab !== "left" ? <Note tone={sw.view.phase === "refused" || sw.view.phase === "exited" ? "bad" : "ok"}>{sw.view.text}</Note> : null}
      </DetailPage>
      {ask ? <ConfirmDialog title="Delete this run?" say="This takes the run and its record off this Hub for good. It cannot be undone." verb="Delete for good" busy={asked.busy} onConfirm={doAsk} onClose={() => setAsk(null)} /> : null}
      {closing ? <ConfirmDialog title={`Close ${closing.issue}?`} verb="Close the issue" busy={asked.busy} onConfirm={() => doClose(closing.pr.number)} onClose={() => setClosing(null)}
        say={`Loki writes this on the issue, ${closing.labels.length ? `gives it the labels of #${closing.pr.number} (${closing.labels.join(", ")})` : `links #${closing.pr.number}`} and closes it.${closing.open.length ? ` ${closing.open.map((n) => `#${n}`).join(", ")} ${closing.open.length === 1 ? "also names this issue and stays" : "also name this issue and stay"} open.` : ""}`}>
        <pre className="lk-code lk-long">{closing.body.split("\n").slice(1).join("\n")}</pre>
      </ConfirmDialog> : null}
    </>
  );
}

/** Stop one run, for the page and for a row of the Work list: one button, asked once, then a line. button false draws only the dialog and the line, for a head
 *  that shows another main button; open and onOpen let a menu item open the same dialog. */
export function StopRun({ source, run, small, button = true, open, onOpen, onChanged }: { source: string; run: string; small?: boolean; button?: boolean; open?: boolean; onOpen?: (o: boolean) => void; onChanged?: () => void }) {
  const [own, setOwn] = useState(false), [busy, setBusy] = useState(false), [after, setAfter] = useState<{ t: string; bad: boolean } | null>(null);
  const shown = open ?? own, show = onOpen ?? setOwn;
  const go = (): void => {
    setBusy(true);
    void stopRun(source, run)
      .then(() => setAfter({ t: "Stopping.", bad: false }), (e: unknown) => setAfter({ t: actionFailure(e), bad: true }))
      .then(() => { setBusy(false); show(false); onChanged?.(); });
  };
  const stopped = !!after && !after.bad;
  // The dialog stands inside a table row or beside a row link, so a click in here goes no further.
  return (
    <span className="lk-line" onClick={(e) => e.stopPropagation()}>
      {button && !stopped ? <Button kind={small ? "plain" : "harm"} icon="stop" small={small} busy={busy} onClick={(e) => { e?.preventDefault(); e?.stopPropagation(); show(true); }}>Stop</Button> : null}
      {after ? <span className="lk-sm" role="status">{after.t}</span> : null}
      {shown && !stopped ? <ConfirmDialog title="Stop this run?" say="Loki stops working on it. What it wrote so far is not deleted, and the log is kept. Nothing is merged." verb="Stop the run" busy={busy} onConfirm={go} onClose={() => show(false)} /> : null}
    </span>
  );
}

/** What the confirm says each undo does. */
export const UNDO_SAYS: Record<DeliverUndo, string> = {
  disarm: "Loki takes back its request to merge, so this change is not merged by itself.",
  revert: "Loki opens a pull request that takes this change out again.",
  take_back_preview: "Loki puts preview back to what ran before this change.",
  take_back_staging: "Loki puts staging back to what ran before this change.",
  take_back_production: "Loki puts production back to what ran before this change.",
};

/** Steps that read the same (words, who, how it went) and follow each other are one line: the first, with the others under it. */
export function sameSteps<S extends { say: string; by: string | null; ok: boolean; undone: boolean; act?: string | null; state?: string; undo?: string | null }>(steps: readonly S[]): S[][] {
  return steps.reduce<S[][]>((all, s) => {
    const last = all.at(-1)?.[0];
    if (last && last.say === s.say && last.by === s.by && last.ok === s.ok && last.undone === s.undone && last.act === s.act && last.state === s.state && last.undo === s.undo) all.at(-1)!.push(s);
    else all.push([s]);
    return all;
  }, []);
}

/** A step a person should look at is said heavier: one that took something back, though the act itself went through, or one that did not work. */
export const stepLook = (s: { ok: boolean; act: string | null }): boolean => s.act === "take_back" || s.act === "revert" || s.act === "take_kind_back" || s.act === "pause" || !s.ok;
/** What the page of a change delivery took back says first. */
export interface TakenBack { at: string; by: string | null; journey: boolean; revert: string | null }
export function TakenBackNote({ back }: { back: TakenBack }) {
  const revert = safeHttpsHref(back.revert ?? undefined);
  return <Note tone="bad">Taken back <Time at={back.at} />{back.by ? ` by ${back.by}` : back.journey ? ": a journey failed on the live app" : ""}.{revert ? <> <a className="lk-link" href={revert} target="_blank" rel="noopener noreferrer">The pull request that reverts it</a></> : null}</Note>;
}

/** What Loki did with one pull request, one line a step, pure in its props. Undo shows only where the server says can_undo. */
export function DeliveryStepsView({ change, repo, hold, batches = [], canAct = false, busy = false, said = null, onRetry, onUndo }: { change: DeliveryChangeView; repo?: string; hold?: string | null; batches?: DeliveryView["batches"]; canAct?: boolean; busy?: boolean; said?: { t: string; bad: boolean } | null; onRetry: () => void; onUndo: (step: number) => void }) {
  const [asked, setAsked] = useState<number | null>(null);
  const cur = change.steps.find((s) => s.n === asked && s.can_undo && s.undo) ?? null;
  const build = (sha?: string | null) => sha ? <span className="lk-mono" title={sha}>{shortSha(sha)}</span> : "Not recorded";
  const merged = !!change.merged_at || !!change.merge_commit;
  return (
    <Section title="Delivery">
      {hold ? <Quiet action={<Button small onClick={onRetry}>Try again</Button>}>{hold}</Quiet> : null}
      {repo ? <FactList items={[
        ["PR revision", build(change.head)],
        ["Merge requested", change.armed_head && change.armed_head !== change.head ? build(change.armed_head) : null],
        ["Merged", merged ? <>{build(change.merge_commit)} {change.merged_at ? <Time at={change.merged_at} /> : null}</> : null],
      ]} /> : <p>{deliveryLine(change)}</p>}
      {!hold && batches.map((b) => <p key={b.target}>{b.rehearsal ? "Rehearsal only. " : ""}Staging for {b.target} contains this change in build {build(b.commit)}. {b.yes_by ? `${b.yes_by} said yes; the next delivery pass ${b.rehearsal ? "runs the production rehearsal" : "puts it live"}. ` : ""}{(canAct || b.you) && repo ?
        <a className="lk-link" href={withQuery(href.home(), { open: `delivery:${repo}:${b.target}:${b.commit}` })}>{b.rehearsal ? "Review this rehearsal" : "Review this build for production"}</a> : b.yes_by ? null : b.approvers.length ? `The yes to production comes from ${b.approvers.join(" or ")}.` : "Nobody is named to say yes to production yet. Add a person under production.approvers in .loki/policies.json. Where the target lists its own approvers, add one of those names."}</p>)}
      {change.steps.length ? <ul className="lk-left" data-testid="delivery-steps">{sameSteps(change.steps).map((g) => {
        const s = g[0]!, undo = [...g].reverse().find((x) => x.can_undo && x.undo);
        return (
          <li key={s.n}>
            <span><span className="lk-f3 lk-sm"><Time at={s.at} /> </span>{stepLook(s) ? <b>{s.say}</b> : s.say} <span className="lk-f3 lk-sm">{s.by ?? "Loki"}{s.undone ? ", undone" : ""}</span>
              {g.length > 1 ? <details><summary className="lk-tap lk-f3 lk-sm">{g.length - 1} more {g.length === 2 ? "time" : "times"}</summary>{g.slice(1).map((x) => <span key={x.n} className="lk-f3 lk-sm"><Time at={x.at} /> </span>)}</details> : null}</span>
            {undo ? <Button small busy={busy} aria-label={`Undo: ${s.say}`} onClick={() => setAsked(undo.n)}>Undo</Button> : <span />}
          </li>
        );
      })}</ul> : <Empty small title="No steps recorded" action={<Button small onClick={onRetry}>Read again</Button>} />}
      <Say said={said && !said.bad && said.t.trim() === change.steps.at(-1)?.say.trim() ? null : said} />
      {repo ? <p className="lk-line lk-sm">
        <a className="lk-link" href={withQuery(href.hub("deploys"), { repo })}>Builds and checks by environment</a>
        <a className="lk-link" href={href.repo(repo, "live")}>Delivery settings and cost</a>
      </p> : null}
      {cur ? <ConfirmDialog title="Undo this step?" say={UNDO_SAYS[cur.undo!]} verb="Undo" busy={busy} onClose={() => setAsked(null)} onConfirm={() => { setAsked(null); onUndo(cur.n); }} /> : null}
    </Section>
  );
}

interface Delivery { hold: string | null; pending: boolean; repo: string; change: DeliveryChangeView | null; back: DeliveryView["taken_back"][number] | null; failure: string | null; batches: DeliveryView["batches"]; canAct: boolean; err: { status: number; message: string } | null; busy: boolean; said: { t: string; bad: boolean } | null; retry: () => void; undo: (step: number) => void }

/** Reads the delivery of the repository and keeps the one change that is this pull request. */
function useDelivery(repo: string, prUrl: string | null, runId: string, head: string | null, tick: number): Delivery {
  const [got, setGot] = useState<{ of: string } & Pick<Delivery, "hold" | "change" | "back" | "failure" | "batches" | "canAct"> | null>(null);
  const [err, setErr] = useState<{ of: string; status: number; message: string } | null>(null);
  const [again, setAgain] = useState(0);
  const retry = (): void => setAgain((n) => n + 1);
  const asks = /^[\w.-]+\/[\w.-]+$/.test(repo) && !!prUrl, of = JSON.stringify([repo, prUrl, runId, head]), shown = useRef(of), turn = useRef(0), drawn = useRef(0);
  shown.current = of;
  useEffect(() => {
    const my = ++turn.current; // a slow answer is still drawn when a newer tick asked again, or it would never show
    if (!asks) return;
    getDelivery(repo).then((v) => {
      if (shown.current !== of || my <= drawn.current) return;
      drawn.current = my;
      const matches = v.changes.filter((c) => c.pr_url === prUrl), picked = matches[0];
      const conflict = matches.length > 1 || !!picked && ((!!picked.run_id && picked.run_id !== runId) ||
        (!!head && !!picked.head && picked.head !== head));
      const change = conflict ? null : picked ?? null;
      const hold = conflict ? "Delivery could not be matched to this exact attempt and revision. Try again before taking action." :
        deliveryHold(v)?.say ?? null;
      setGot({ of, change, hold, back: v.taken_back?.find((t) => t.change === change?.change) ?? null,
        failure: v.failing?.find((t) => t.change === change?.change)?.say ?? null,
        canAct: !hold && change?.run_id === runId && !!head && change.head === head && (v.can?.includes("off") ?? false),
        batches: !hold && change?.state === "waiting_for_yes" ? v.batches.filter((b) => b.changes.includes(change.change)) : [] }); setErr(null);
    }, (e: unknown) => {
      if (shown.current !== of || my <= drawn.current) return;
      drawn.current = my; // discard earlier successes as well as the previous permission to act
      setGot(null);
      setErr({ of, status: e instanceof HttpError ? e.status : 0, message: (e as Error).message });
    });
  }, [repo, prUrl, runId, head, tick, again]);
  const { busy, said, act } = useAct(retry);
  const actionScope = useRef("");
  const mine = got?.of === of ? got : null, failed = err?.of === of ? err : null, change = mine?.change ?? null;
  return { hold: mine?.hold ?? null, pending: asks && !mine && !failed, repo: asks ? repo : "", change, back: mine?.back ?? null, failure: mine?.failure ?? null,
    batches: mine?.batches ?? [], canAct: mine?.canAct ?? false, err: failed, busy, said: actionScope.current === of ? said : null, retry,
    undo: (n) => {
      if (!busy && mine?.canAct && change?.steps.some((s) => s.n === n && s.can_undo && !s.undone)) {
        actionScope.current = of;
        void act(() => deliveryUndo(repo, change.change, n));
      }
    } };
}

function takenBackOf(d: Delivery): TakenBack | null {
  const c = d.change;
  if (c?.state !== "taken_back") return null;
  const by = c.steps.at(-1)?.by ?? null;
  return { at: d.back?.at ?? c.steps.at(-1)?.at ?? "", by, journey: !by && c.steps.some((s) => s.act === "take_back" || s.act === "revert" || s.act === "pause" || /journey fails/i.test(s.say)), revert: d.back?.revert_url ?? null };
}

/** A missing record cannot confirm whether a pull request will merge or where its build runs. */
function DeliverySteps({ delivery }: { delivery: Delivery }) {
  const { repo, err, change: c, pending, busy, said, retry, undo, batches, canAct } = delivery;
  if (!repo) return null;
  if (err?.status === 404 || (err && /\bno copy of this repository\b/.test(err.message))) return <Quiet>Delivery status is unavailable on this Hub.</Quiet>;
  if (err?.status === 403) return <Section title="Delivery"><NotAllowed>You are not allowed to read what Loki did with this pull request. Ask an admin of this Hub.</NotAllowed></Section>;
  if (err && !c) return <Section title="Delivery"><Quiet action={<Button small onClick={retry}>Try again</Button>}>Delivery could not be read: {err.message}</Quiet></Section>;
  if (pending) return <Section title="Delivery"><Quiet>Reading delivery status for this pull request.</Quiet></Section>;
  return c ? <DeliveryStepsView key={c.change} change={c} repo={repo} batches={batches} canAct={canAct} busy={busy} said={said} onRetry={retry} onUndo={undo} /> : <Quiet>No automatic delivery is recorded for this pull request.</Quiet>;
}

const bareText = (t: string): string => t.toLowerCase().replace(/[.\s]+/g, " ").trim();
const workLabelWord = (l: string): string => labelWord(l).toLowerCase();

const onlyAdds = (items: readonly CheckItem[]): boolean => items.length > 0 && items.every((i) => i.diff && !i.diff.truncated && i.diff.removed === 0 && i.diff.added > 0);

/** The log of a run: the events in plain words under the five steps, as the log view draws them. Heartbeats and cost events are left out. */
function logOf(events: readonly RunEvent[] | null, folded: ReturnType<typeof foldStages>): LogGroup[] {
  const groups: LogGroup[] = folded.map((g, i) => ({ id: `step${i}`, step: g.name, state: (g.status === "running" ? "now" : g.status === "failed" ? "broke" : g.status === "waiting" ? "idle" : g.status) as StepState, seconds: g.seconds, lines: [] }));
  let at = 0;
  for (const e of events ?? []) {
    if (e.type === "cost" || e.type === BEAT) continue;
    const text = feedLine(e);
    if (!text) continue;
    at = stageIndex(e.stage, at);
    groups[at]!.lines.push({ text, time: clock(e.ts), ...(e.type === "stage.failed" || e.type === "session.stalled" ? { tone: "bad" as const } : e.type === "receipt.sealed" || e.type === "pr.opened" ? { tone: "ok" as const } : {}) });
  }
  return groups;
}

/** One kind of open item: a plain title with its count, one sentence on what the kind means, and its lines. Long groups filter and page. */
export function Group({ g, open }: { g: HoldGroup; open: boolean }) {
  const [q, setQ] = useState(""), [all, setAll] = useState(false), [shown, setShown] = useState(open);
  const hit = q.trim() ? g.items.filter((x) => x.text.toLowerCase().includes(q.trim().toLowerCase())) : g.items;
  const rows = all ? hit : hit.slice(0, GROUP_PAGE);
  return (
    <div className="lk-sect" data-hold={g.holds}>
      <Fold label={g.title} count={g.items.length} open={shown} onToggle={() => setShown((o) => !o)} />
      <p className="lk-f2 lk-sm">{g.note}</p>
      {shown ? (
        <>
          {g.items.length > GROUP_PAGE ? <input className="lk-in" type="search" enterKeyHint="search" placeholder={`Filter these ${g.items.length}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={`Filter ${g.title}`} /> : null}
          <div>
            {rows.map((x, i) => <HoldLine key={i} h={{ ...x.h, plain: x.text }} bare />)}
            {hit.length === 0 ? <p className="lk-f2">Nothing matches.</p> : null}
          </div>
          {hit.length > rows.length ? <Button small onClick={() => setAll(true)}>{`Show all ${hit.length}`}</Button> : null}
        </>
      ) : null}
    </div>
  );
}

/** One action the server offered. A LINK opens a page; a POST asks for what the server said it needs (a reason), confirms when it says so, and says what came of it.
 *  Start again is the retry route, watched on this screen. instead: the server's sentence for a viewer who cannot do it here, drawn in place of the button. */
const actionKey = (a: NeedAction): string => JSON.stringify([a.id, a.label, a.method, a.path, a.body, a.ask, a.confirm, a.instead]);
function actionForRun(action: NeedAction, source: string, run: string): boolean {
  const match = /^\/v1\/runs\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/.exec(action.path);
  if (!action.path.startsWith("/v1/runs/")) return true;
  try { return !!match && decodeURIComponent(match[1]!) === source && decodeURIComponent(match[2]!) === run; }
  catch { return false; }
}

function ActionBtn({ a, primary, onChanged, openHref, sw, onRetry }: { a: NeedAction; primary: boolean; onChanged: () => void; openHref: string; sw: StartWatch; onRetry: () => void }) {
  const [asking, setAsking] = useState(false), [vals, setVals] = useState<Record<string, string>>({});
  const { busy, said, act } = useAct(onChanged);
  // the button gives way to its form and back, so the focus goes with it and never falls to the page
  const form = useRef<HTMLDivElement>(null), trigger = useRef<HTMLSpanElement>(null), was = useRef(false);
  useEffect(() => {
    if (asking) form.current?.focus();
    else if (was.current) trigger.current?.querySelector("button")?.focus();
    was.current = asking;
  }, [asking]);
  if (a.instead) return <p className="lk-f2">{a.instead}</p>;
  const kind = primary && a.id !== "stop" ? "main" : a.id === "stop" ? "harm" : "quiet";
  if (a.id === "ask_again" && a.body?.["kind"] === "work") return <Button kind={kind} onClick={() => dispatchEvent(new Event("loki-new-work"))}>{a.label}</Button>;
  if (a.method === "LINK") {
    const ext = /^https?:/i.test(a.path), h = ext ? safeHttpsHref(a.path) : a.path.startsWith("#") ? a.path : openHref;
    return h ? <Button kind={kind} href={h} {...(ext ? { target: "_blank", rel: "noopener noreferrer" } : {})}>{a.label}</Button> : null;
  }
  if (a.id === "start_again") return <Button kind={kind} busy={sw.busy} onClick={onRetry}>{a.label}</Button>;
  const ready = a.ask.every((f) => !f.required || (vals[f.name] ?? "").trim() !== "");
  const go = (): void => void act(() => doAction(a, vals)).then(() => setAsking(false));
  if (!asking && (a.ask.length > 0 || a.confirm)) return <><span ref={trigger}><Button kind={kind} onClick={() => setAsking(true)}>{a.label}</Button></span><Say said={said} /></>;
  if (!asking) return <><Button kind={kind} busy={busy} onClick={go}>{a.label}</Button><Say said={said} /></>;
  return (
    <div ref={form} tabIndex={-1} role="group" aria-label={a.label} className="lk-sect">
      {a.confirm ? <p>{a.confirm}</p> : null}
      {a.ask.map((f) => <TextArea key={f.name} label={f.label} value={vals[f.name] ?? ""} maxLength={500} onChange={(e) => setVals((v) => ({ ...v, [f.name]: e.target.value }))} />)}
      <div className="lk-line"><Button kind={kind} busy={busy} disabled={!ready} reason="Fill in what is asked first" onClick={go}>{a.label}</Button><Button disabled={busy} onClick={() => setAsking(false)}>Cancel</Button></div>
      <Say said={said} />
    </div>
  );
}

/** The server's actions as buttons: the primary one first and drawn as the main button (when mainOk: the head may already hold one), the rest beside it. */
function Buttons({ actions, onChanged, openHref, sw, onRetry, mainOk = true }: { actions: NeedAction[]; onChanged: () => void; openHref: string; sw: StartWatch; onRetry: () => void; mainOk?: boolean }) {
  if (actions.length === 0) return null;
  const instead = [...new Set(actions.map((a) => a.instead).filter((x): x is string => !!x))]; // said once for all it stands for
  if (instead.length > 0 && actions.every((a) => a.instead)) return <>{instead.map((x) => <p key={x} className="lk-f2">{x}</p>)}</>;
  const main = actions.find((a) => a.primary) ?? actions[0]!;
  const ordered = [main, ...actions.filter((a) => a !== main)];
  return <div className="lk-line">{ordered.map((a) => <ActionBtn key={actionKey(a)} a={a} primary={mainOk && a === main && a.id !== "stop"} onChanged={onChanged} openHref={openHref} sw={sw} onRetry={onRetry} />)}</div>;
}

/** Undo this change: opened from the More menu, it reads what undoing would do at once (that changes nothing), and Apply only when the server says it can be applied here, else the command the server returned. */
function UndoThis({ source, run, hold, onClose }: { source: string; run: string; /** why it cannot be applied now */ hold?: string; onClose: () => void }) {
  type Plan = { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string };
  const [plan, setPlan] = useState<Plan | null>(null), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null), [busy, setBusy] = useState(false);
  const go = async (f: () => Promise<void>): Promise<void> => { setBusy(true); setMsg(null); try { await f(); } catch (e) { setMsg({ t: actionFailure(e), bad: true }); } finally { setBusy(false); } };
  const read = (): void => void go(async () => { setPlan((await planUndo(source, run)).plan as Plan); });
  useEffect(read, []); // eslint-disable-line react-hooks/exhaustive-deps -- the page mounts one for each run
  return (
    <div className="lk-sect">
      {!plan ? (busy ? <Loading what="Reading what undoing would do" rows={2} /> : null) : (
        <>
          <p>{plan.files === null ? "Undoing would take this change out." : `Undoing would touch ${plan.files} file${plan.files === 1 ? "" : "s"}.`}</p>
          {plan.lines.length > 0 ? <Raw>{plan.lines.join("\n")}</Raw> : null}
          {plan.can_apply
            ? <div className="lk-line"><Button kind="harm" busy={busy} disabled={!!hold} reason={hold} onClick={() => void go(async () => { const done = await applyUndo(source, run); setMsg({ t: done.say || "The change was undone.", bad: false }); setPlan(null); })}>Apply the undo</Button></div>
            : <p className="lk-f2">{plan.why_not ? `${plan.why_not} ` : ""}To do it yourself, run <code className="lk-mono">{plan.command}</code></p>}
        </>
      )}
      <Say said={msg} />
      <div className="lk-line">{!plan && msg?.bad ? <Button onClick={read}>Try again</Button> : null}<Button disabled={busy} onClick={onClose}>Close</Button></div>
    </div>
  );
}

/** The signed receipt and Loki's own proof, with the two buttons that check and keep it. */
/** The public key that sealed a run's receipt, saved as a file, and the server's sentence on whose it is. A refusal shows the server's own text. */
export async function signerKey(source: string, run: string): Promise<{ t: string; bad: boolean }> {
  const path = `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/receipt/key`;
  try {
    // read once: each read of the route is its own audit row, so the reply that is shown is the one that is saved
    let key!: { state: string; say: string };
    await saveExport(`signer-key-${run}.jwk`, async () => {
      key = await get<{ state: string; say: string }>(path, { fresh: true });
      return new Blob([JSON.stringify(key)], { type: "application/jwk+json" });
    });
    return { t: key.say, bad: key.state !== "trusted" };
  } catch (e) {
    const said = e instanceof HttpError ? e.body?.["error"] : null;
    return { t: typeof said === "string" ? said : (e as Error).message, bad: true };
  }
}

function ReceiptSection({ r, d }: { r: RunRow; d: RunDetail | null }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  useEffect(() => { setMsg(null); }, [r.source_id, r.run_id]);
  const p = d?.proof ?? null, rc = d?.receipt ?? null, fix = extrasOf(d).fix_rounds;
  const signedV = rc?.verdict ?? null, shownLabel = String(labelOf(r) ?? "");
  const run = async (f: () => Promise<{ t: string; bad: boolean } | null>): Promise<void> => {
    setBusy(true);
    try { const m = await f(); if (m) setMsg(m); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); }
  };
  return (
    <>
      <Section title="Loki's own proof">
        {p ? <FactList items={[["Passed", `${p.proved} passed, ${p.failed} failed`], ["Time", `${durText(p.seconds)}, round ${p.round}`], ["Fix rounds", typeof fix === "number" ? (fix === 0 ? "none needed" : `${fix} to make the checks pass`) : "not recorded"]]} />
          : <p className="lk-f2">No proof result was recorded for this run.</p>}
      </Section>
      {rc ? <Section title="Receipt card"><ReceiptCard source={r.source_id} run={r.run_id} merged={r.pr_state?.state === "merged"} signerSay={rc.signer_say} /></Section> : null}
      <Section title="For agents and auditors">
        {rc ? (
          <>
            <p>{signedV ? <>The receipt says <b>{signedV.replace(/_/g, " ")}</b>, and that is what is {rc.signed ? "signed" : "recorded"}. </> : null}
              {signedV && shownLabel && shownLabel.toUpperCase() !== signedV.toUpperCase() ? <>{shownLabel} is how the Hub reads it for you. </> : null}
              The label is a reading of the receipt; every gate reads the signed verdict, never the label.</p>
            <p>{rc.verified_by ? `Checks run: ${rc.verified_by.ran.join(", ") || "none"}. ${rc.verified_by.proved_by === null ? "No proof is claimed for this result." : rc.verified_by.proved_by === "none" ? "Nothing proved the change." : `Verified by: ${rc.verified_by.proved_by}.`}` : "What was run to check it is not recorded on this Hub."}</p>
            <div className="lk-line">
              <Button disabled={busy} onClick={() => void run(async () => verifySentence(await verifyReceipt(r.source_id, r.run_id), r.pr_state?.state === "merged"))}>Verify the signature</Button>
              <Button disabled={busy} onClick={() => void run(async () => { await downloadReceipt(r.source_id, r.run_id); return null; })}>Download the receipt</Button>
              <Button disabled={busy} onClick={() => void run(() => signerKey(r.source_id, r.run_id))}>Download the signer's key</Button>
            </div>
            <Say said={msg} />
          </>
        ) : <p className="lk-f2">{isRunning(r) ? "The receipt is written when the run finishes." : "This run ended without a receipt."}</p>}
      </Section>
    </>
  );
}

/** A figure with the reason it is not priced, when there is one: the hint opens on a tap. */
const Priced = ({ why, children }: { why: string | null | undefined; children: ReactNode }) => (why ? <Tip text={why}><span>{children}</span></Tip> : <span>{children}</span>);

/** Every id of the run with a Copy button, the raw reasons, and what built it. */
function RecordIds({ r, d, work, lines, app, why }: { r: RunRow; d: RunDetail | null; work: WorkItem | null; lines: ResultLines | null; app: { name: string; folder: string } | null; why: { k: string; t: string }[] }) {
  const ro = ranOn(r), sha = d?.receipt?.sha256 ?? null, models = modelsLine(null);
  const id = (t: string | null | undefined, what: string): ReactNode => (t ? <span className="lk-line"><span className="lk-mono lk-long">{t}</span><CopyButton text={t} label={`Copy the ${what}`} small iconOnly /></span> : null);
  void models;
  return (
    <>
      <FactList items={[
        ["Built by", builtBy(r)],
        ["Started by", ro ? `${ro.by}${ro.detail ? `; ${ro.detail}` : ""}` : null],
        ["Run", id(r.run_id, "run id")],
        ["Work", id(work ? (work.change_id ?? work.id) : null, "work id")],
        ["Folder", id(app?.folder ?? null, "folder")],
        ["Command", id(lines?.command ?? null, "command")],
        ["Merges into", d?.merge?.state === true && d.merge.target ? d.merge.target : null],
        ["Receipt sha256", id(sha, "receipt hash") ?? "not recorded"],
      ]} />
      {why.map((w, i) => <Note key={i}>{w.k}: {w.t}</Note>)}
    </>
  );
}

/** Where the time and the money went, by step, on the one scale of the trace bars; then the tokens and the time as facts. */
function Cost({ r, d, folded, events, cut, running }: { r: RunRow; d: RunDetail | null; folded: ReturnType<typeof foldStages>; events: RunEvent[] | null; cut: boolean; running: boolean }) {
  const c = events ? stageCosts(events, typeof r.cost_usd === "number" ? r.cost_usd : null) : null;
  const maxS = Math.max(1, ...folded.map((g) => g.seconds ?? 0));
  return (
    <>
      <div className="lk-trace" aria-label="Time and money by step">
        {folded.map((g, i) => (
          <div className="lk-sp" key={g.name}>
            <span>{g.name}</span>
            <span className="lk-lane"><i style={vars({ "--l": 0, "--w": g.seconds ? Math.max(1, Math.round((g.seconds / maxS) * 100)) : 0 })} /></span>
            <span className="lk-sm">{g.status === "skipped" ? "skipped" : g.status === "running" ? "working" : g.seconds !== null ? duration(g.seconds) : g.status === "waiting" ? "" : "not timed"}{c ? ` ${c.byStage[i] !== null ? usd(c.byStage[i]) : "none"}` : ""}</span>
          </div>
        ))}
      </div>
      <p className="lk-f2 lk-sm">
        {c && c.proof !== null ? `The proof session cost ${usd(c.proof)}; it runs inside Build. ` : ""}
        {c && c.other !== null && !cut ? `${usd(c.other)} of the total is not carried by any step's cost record. ` : ""}
        {`${running ? "Spent so far" : "Total"} ${money(r) === "not measured" ? "is not measured" : money(r)}${r.model ? ` on ${r.model}` : ""}${modelsLine(events) ? `. ${modelsLine(events)}` : ""}.`}{unpricedWhy(r) ? ` ${unpricedWhy(r)}` : ""}
        {!c ? " Cost per step is read from the run's events, which have not loaded." : cut ? " This run has more events than the page reads, so the step costs may be incomplete." : ""}
      </p>
      {(() => { const sp = [...(events ?? [])].reverse().find((e) => e.type === "stage.completed" && e.stage === "implement")?.data?.["cost_split"] as { phases?: { phase: string; sessions: number; usd: number | null }[] } | undefined; // IMPLEMENT-COST: Build split by why each session ran
        return sp?.phases?.length ? <p className="lk-f2 lk-sm">Build by phase: {sp.phases.map((p) => `${p.phase.replace(/_/g, " ")} ${p.usd !== null ? usd(p.usd) : "not measured"} (${p.sessions})`).join("; ")}.</p> : null; })()}
      <h2 className="lk-h2">What the money bought</h2>
      <RunCost source={r.source_id} run={r.run_id} />
      <FactList items={[
        ["Model", r.model], ["Provider", r.provider], ["Sessions", String(r.total_sessions)],
        ...(r.token_sessions === 0 ? [["Tokens", "not recorded"] as [string, ReactNode]] : [["Tokens in, uncached", num(r.input_tokens)] as [string, ReactNode], ["Tokens out", num(r.output_tokens)] as [string, ReactNode], ...(typeof extrasOf(d).cache_read_tokens === "number" ? [["Read from cache", `${num(extrasOf(d).cache_read_tokens)} tokens`] as [string, ReactNode]] : [])]),
        ["Started", ago(r.started_at ?? r.last_event_at)], ["Finished", r.ended_at ? ago(r.ended_at) : null],
      ]} />
    </>
  );
}

type AttemptRow = WorkItem["runs"][number];
function Attempts({ work, current }: { work: WorkItem; current: RunRow }) {
  const cols: Column<AttemptRow>[] = [
    { key: "started", label: "Started", cell: (a) => (a.run_id === current.run_id && a.source_id === current.source_id ? <b>{ago(a.started_at)}, this one</b> : <a className="lk-link" href={href.run(a.source_id, a.run_id)}>{ago(a.started_at)}</a>) },
    { key: "result", label: "Result", cell: (a) => workLabelWord(a.label) },
    { key: "by", label: "Built by", from: 1280, cell: (a) => builtBy(a) },
    { key: "cost", label: "Cost", num: true, cell: (a) => usd(a.cost_usd) },
    { key: "time", label: "Time", num: true, from: 1280, cell: (a) => duration(a.elapsed_s) },
  ];
  return (
    <>
      <p className="lk-f2 lk-sm">{work.attempts} run{work.attempts === 1 ? "" : "s"}, {typeof work.cost_usd_total === "number" ? `${usd(work.cost_usd_total)} in all` : "the total is not measured"}.{work.runs.length < work.attempts ? ` The newest ${work.runs.length} are shown.` : ""}</p>
      <DataTable label="Attempts of this work" columns={cols} rows={work.runs} rowId={(a) => `${a.source_id}/${a.run_id}`} flush />
    </>
  );
}

/** Why this work is in Needs you, and the button that takes it out for everyone: it marks the attempt on screen, so one that arrived in the meantime is never hidden unseen
 *  (the server answers newer_attempt, and the page opens that one). Once marked, who and when, with a way back. Nothing when the work waits on nobody. */
export function Seen({ work, told = false, newer = false, onChange }: { work: WorkItem; /** the page says why it waits above the tabs: only the press stands here */ told?: boolean; /** the last press found a newer attempt, the one now on screen */ newer?: boolean; onChange: (newer: boolean) => void }) {
  const [busy, setBusy] = useState(false), [bad, setBad] = useState<string | null>(null);
  const act = async (f: () => Promise<unknown>): Promise<void> => {
    setBusy(true); setBad(null);
    try { await f(); pulse(); onChange(false); } catch (e) { if (e instanceof HttpError && e.code === "newer_attempt") onChange(true); else setBad(actionFailure(e)); } finally { setBusy(false); }
  };
  const later = work.queue?.ending === "not_now" && work.queue.item !== "" ? work.queue.why : null;
  const mark = work.ack;
  if (!newer && !work.ack && !later && work.bucket !== "needs") return null;
  return (
    <div className="lk-sect" data-testid="seen">
      {newer ? <Note>A newer attempt arrived while you were reading, so nothing was marked. It is the one shown now.</Note> : null}
      {mark ? <p>Marked as seen by {mark.by} {ago(mark.at)}. A new attempt brings it back to Needs you. <Button kind="plain" small disabled={busy} onClick={() => void act(() => unackWork(work.id, { source_id: work.latest.source_id, run_id: work.latest.run_id, ...mark }))}>Put it back</Button></p>
        : work.bucket !== "needs" ? (later ? <p>{later}</p> : null) : <div className="lk-line">{told ? null : <p>{work.waiting?.why && /^Loki\b|Loki'?s turn/i.test(work.waiting.why) ? null : <b>Needs you. </b>}{work.waiting?.why}</p>}<Button busy={busy} onClick={() => void act(() => ackWork(work.id, work.latest.run_id, work.latest.source_id))}>Mark as seen</Button><Tip text="Takes it out of Needs you for everyone, until a new attempt arrives">What this does</Tip></div>}
      {bad ? <Note tone="bad">{bad}</Note> : null}
    </div>
  );
}
