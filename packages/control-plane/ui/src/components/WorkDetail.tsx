// The work detail: one run of a piece of work. The top of Overview answers four questions (what is done, what is left, who does it, what next) from the
// engine's lines, with one main button taken from the actions the server sent; everything else sits under one Details fold. Four tabs: Overview, To check
// (with what was promised), Change, Proof (with the signed record). Every old section address still opens (lib/model.ts tabOf). A running run shows its
// timeline and what it is doing now; a paused one says so with its reason and Go on and Stop. Everything drawn comes from the run detail, its events and
// stream, its checks, its result lines and the piece of work; a route an older server does not serve leaves its part out.
import { useEffect, useMemo, useRef, useState } from "react";
import { ackWork, continueRun, deleteRun, doAction, getDecisions, getPreviews, getResult, getRunChecks, getRunDetail, getWorkItem, HttpError, missingSentence, publishRun, stopRun, unackWork, type AppRef, type CheckItem, type NeedAction, type Odd, type Preview, type ResultLines, type WorkCaps, type RunChecks, type RunDecisions, type RunDetail, type RunRow, type WorkItem } from "../api";
import { ago, attemptsText, goalIdOf, canContinue, canDo, continuesLine, continuesOf, fixableItems, fixNote, tabOf, workHref, workMoney, duration, groupHolding, groupHolds, holdingCount, holdingLine, isLiveWord, builtBy, modelsLine, hostOf, isRunning, labelOf, labelWord, money, nextAction, spentPhrase, unpricedWhy, PR_NOT_OPENED, promisedText, publishable, repoName, runTitle, safeHttpsHref, tone, verdictOf, workChipClass, workLabelText, type HoldGroup, type NextAction, type RunSection } from "../lib/model";
import { href, withQuery } from "../lib/router";
import { labelClass, labelText } from "../lib/pages";
import { applyUndo, planUndo } from "../lib/ship";
import { FourLines } from "./FourLines";
import { clock, downloadReceipt, extrasOf, feedOf, foldStages, getRunEvents, liveSpend, mergeEvents, prNumber, roundsOf, runningStage, shortSha, skippedSay, stageCosts, storyOf, usd, verifyReceipt, verifySentence, watchRunEvents, type RunEvent } from "../lib/detail";
import { Icon } from "./Icon";
import { Record, recordIds } from "./Record";
import { AppProof } from "./AppProof";
import { Rounds } from "./Rounds";
import { TraceTimeline } from "./Run";
import { RunTabs, type RunTab } from "./RunTabs";
import { Decisions, ItemSections, type FixAction } from "./CheckItems";
import { useAct, useStartWatch, type StartWatch } from "../lib/data";
import { pulse } from "../lib/pulse";
import { useStarted } from "../lib/started";
import { Steer } from "./Steer";
import { Safety } from "./Safety";
import { Loading, PartOfGoal, Said, useFrame } from "./Shell";
import { DeliveryCard, GitHubCard, PreviewCard, type PublishAction } from "./GitHubCard";
import { PausedPlaces } from "./PausedPlaces";
import { RunCost } from "./RunCost";
import { RepoDoor } from "./AppDoor";
import { CopyCommand } from "./CheckItems";
import { cardOf, HoldLine, QuestionCard, ReasonLine } from "./QuestionCard";
import { PageHead, Tabs, type TabItem } from "./Controls";
import { FactList, type WorkState } from "./Status";

/** RELEASE B2: the sentence for a promise list before its lines are checked (Loki's own run proves them in Verify and the label is computed from them) and the words for what can check each line. */
const PROMISE_NOT_PROVED = "Loki's own run proves each line in Verify, and the label is computed from them; a line marked not checkable holds the run.";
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
const GROUP_PAGE = 25, FILE_ROWS = 200;
const num = (n: number | null | undefined): string => (typeof n === "number" ? n.toLocaleString("en-US") : "not recorded");

/** How long a run started from this page may take to send its first events before the page says it is not there. */
const JUST_STARTED_MS = 5 * 60_000;
type Result = { lines: ResultLines | null; odd: Odd | null; actions: NeedAction[] };
/** GET /v1/work/:id as the work page holds it; checking: the Hub is reading pull requests from GitHub, so the page reads it again. */
interface WorkView { work: WorkItem; caps: WorkCaps | null; checking: boolean; /** a newer attempt was found when the person marked the older one as seen */ newer?: boolean; /** the work changed on the server: read it again */ onSeen?: (newer: boolean) => void }
/** workView: the work page (#work/<change_id>) passes the piece of work it read (GET /v1/work/:id) and its caps; source and run are its latest
 *  attempt, tab links stay on the work page, and onStartedRun reads the work again once a new attempt began. Without it this is the pinned run page. */
export function WorkDetail({ row, source, run, section, tick, onGone, onBack, backLabel, backHref, workView = null, onStartedRun }: {
  row: RunRow | null; source: string; run: string; section: RunSection; tick: number; onGone: () => void; onBack: () => void; backLabel: string; backHref: string;
  workView?: WorkView | null; onStartedRun?: () => void;
}) {
  const [d, setD] = useState<RunDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [eventsCut, setEventsCut] = useState(false);
  const [checks, setChecks] = useState<RunChecks | null>(null);
  const [previews, setPreviews] = useState<readonly Preview[]>([]);
  const [work, setWork] = useState<WorkItem | null>(null);
  const [dec, setDec] = useState<RunDecisions | null>(null);
  const [caps, setCaps] = useState<WorkCaps | null>(null);
  const [again, setAgain] = useState(0); // an action was taken: read the run and its result again
  const started = useStarted();
  const [result, setResult] = useState<Result | null | undefined>(undefined); // undefined: not read yet; null: this Hub does not serve the route
  useEffect(() => { setD(null); setErr(null); setEvents(null); setChecks(null); setWork(null); setDec(null); setPreviews([]); setResult(undefined); }, [source, run]);
  useEffect(() => {
    let live = true;
    getResult(source, run).then((x) => { if (live) setResult(x); }).catch(() => { if (live) setResult(null); });
    return () => { live = false; };
  }, [source, run, tick, again, workView?.checking, d?.verdict ?? null]); // and again when the run ends
  useEffect(() => {
    let live = true;
    getPreviews(source, run).then((x) => { if (live) setPreviews(x.previews); }).catch(() => { if (live) setPreviews([]); }); // an older server, or one on another machine
    return () => { live = false; };
  }, [source, run, tick]);
  useEffect(() => {
    let live = true;
    getRunDetail(source, run).then((x) => { if (live) { setD(x); setErr(null); } }).catch((e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [source, run, tick, again, workView?.checking]); // and once the Hub has read the pull request from GitHub

  const r: RunDetail | RunRow | null = d ?? row;
  const running = r ? isRunning(r) : false;
  const verdict = r?.verdict ?? null, known = d !== null;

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
    getDecisions(source, run).then((x) => { if (live) setDec(x); }).catch(() => { if (live) setDec(null); });
    return () => { live = false; };
  }, [source, run, running, verdict, known, tick]);

  // The piece of work this run belongs to (the Attempts tab, the newer-attempt banner, the caps): the work page passes it; the pinned run page reads
  // it by the run's change id (GET /v1/work/:id).
  const changeId = d?.change_id ?? null;
  useEffect(() => {
    if (workView) { setWork(workView.work); setCaps(workView.caps); return; }
    if (!known) return;
    let live = true;
    getWorkItem(changeId ?? run).then((w) => { if (live) { setWork(w.work); setCaps(w.caps ?? null); } }).catch(() => { if (live) setWork(null); });
    return () => { live = false; };
  }, [source, run, known, changeId, workView, tick]);

  const back = <a className="back" href={backHref} onClick={(e) => { e.preventDefault(); onBack(); }}><Icon id="back" />{backLabel}</a>;
  // "Follow it" can be faster than the run's first events: a run started here moments ago is on its way, not missing.
  const fresh = err !== null && err === missingSentence("run_not_found") && started?.run?.source_id === source && started.run.run_id === run && Date.now() - started.at < JUST_STARTED_MS;
  if (!r) return <section className="detail"><div className="dwrap">{back}{err && !fresh ? <div className="err">{err}</div> : <Loading what={fresh ? "Loki has just started this. Its first steps show here in a moment." : "this work"} />}</div></section>;
  const base = workView ? (s: RunSection): string => href.work(workView.work.change_id ?? workView.work.id, s) : undefined;
  return <RunPage r={r} d={d} err={err} section={section} back={back} onGone={onGone} events={events} eventsCut={eventsCut} previews={previews} checks={checks} work={work} checking={workView?.checking ?? false} decisions={dec}
    result={result ?? null} resultKnown={result !== undefined} onChanged={() => setAgain((n) => n + 1)} caps={caps} base={base} workPage={!!workView} onStarted={onStartedRun} newer={workView?.newer} onSeen={workView?.onSeen} />;
}

/** The work page (#work/<change_id>): reads the piece of work (GET /v1/work/:id) on every tick and draws its latest attempt in full with WorkDetail,
 *  so a new attempt replaces the old one in place and the attempts list stays current. */
export function WorkPage({ id, section, tick, rows, onGone, onBack, backLabel, backHref }: {
  id: string; section: RunSection; tick: number; rows: readonly RunRow[]; onGone: () => void; onBack: () => void; backLabel: string; backHref: string;
}) {
  const [w, setW] = useState<WorkView | null>(null), [newer, setNewer] = useState(false), asked = useRef(0);
  const [err, setErr] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => { setW(null); setErr(null); setNewer(false); asked.current = 0; }, [id]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    getWorkItem(id).then((x) => {
      if (!live) return;
      setW({ work: x.work, caps: x.caps ?? null, checking: !!x.checking }); setErr(null);
      if (x.checking && asked.current++ < 10) timer = setTimeout(() => setAgain((n) => n + 1), 3000);
    }).catch((e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [id, tick, again]);
  // A start that began a run: read the work again now and twice more while the new run reaches this Hub (the event stream's tick also does).
  const onStartedRun = (): void => { setAgain((n) => n + 1); for (const ms of [2000, 5000]) setTimeout(() => setAgain((n) => n + 1), ms); };
  if (!w) {
    const back = <a className="back" href={backHref} onClick={(e) => { e.preventDefault(); onBack(); }}><Icon id="back" />{backLabel}</a>;
    return <section className="detail"><div className="dwrap">{back}{err ? <div className="err">{err}</div> : <Loading what="this work" />}</div></section>;
  }
  const l = w.work.latest, row = rows.find((r) => r.source_id === l.source_id && r.run_id === l.run_id) ?? null;
  return <WorkDetail row={row} source={l.source_id} run={l.run_id} section={section} tick={tick} onGone={onGone} onBack={onBack} backLabel={backLabel} backHref={backHref}
    workView={{ ...w, newer, onSeen: (n) => { setNewer(n); setAgain((k) => k + 1); } }} onStartedRun={onStartedRun} />;
}

/** The page of one thing (3.3, 4.3): head (title, state, proof, the one main button, a menu), notes above, then the result and what to do now as sections, the evidence
 *  tabs, and a fixed right rail of facts that goes under the main column below 1024 px. One piece of work, one run and one goal draw the same template; the goal page passes
 *  its own sections and tabs. state is the State mark's word; proof, facts and actions are drawn in the head as given. */
export function DetailPage({ title, state, proof, facts, actions, notes, sections, rail, tabs, current, tabsLabel = "Sections", children }: {
  title: string; state?: WorkState; proof?: React.ReactNode; facts?: React.ReactNode; actions?: React.ReactNode; notes?: React.ReactNode; sections?: React.ReactNode;
  rail: [string, React.ReactNode][]; tabs: TabItem[]; current: string; tabsLabel?: string; children?: React.ReactNode;
}) {
  return (
    <div className="lk-scroll" data-testid="detail-page">
      <div className="lk-split">
        <PageHead title={title} state={state} facts={<>{proof}{facts}</>} actions={actions} />
        <div className="lk-grow" data-testid="detail-main">
          {notes}{sections}
          <Tabs label={tabsLabel} tabs={tabs} current={current} inPage />
          {children}
        </div>
        <aside className="lk-rail" aria-label="About this work" data-testid="detail-rail"><FactList items={rail} rail /></aside>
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

/** The page for one run, pure in its props so it can be drawn in a test. Every fetched input is optional: without it the page draws from d alone. */
/** caps: what this Hub can do (canDo draws a control that cannot succeed as disabled, with the reason). base: tab addresses (the work page keeps
 *  them on #work/<id>). workPage: this is the latest attempt of the work page, so the newer-attempt banner is never drawn and the earlier attempts
 *  and total cost are. onStarted: a start from this page began a run (the work page reads the work again and shows the new attempt in place). */
export function RunPage({ r, d, err, section, back, onGone, events = null, eventsCut = false, previews = [], checks = null, work = null, checking = false, decisions = null, result = null, resultKnown = true, onChanged = () => undefined, caps = null, base, workPage = false, onStarted, newer: arrived = false, onSeen }: {
  r: RunDetail | RunRow; d: RunDetail | null; err: string | null; section: RunSection; back: React.ReactNode; onGone: () => void;
  events?: RunEvent[] | null; eventsCut?: boolean; previews?: readonly Preview[]; checks?: RunChecks | null; work?: WorkItem | null; checking?: boolean; decisions?: RunDecisions | null; result?: Result | null; resultKnown?: boolean; onChanged?: () => void;
  caps?: WorkCaps | null; base?: (s: RunSection) => string; workPage?: boolean; onStarted?: () => void; newer?: boolean; onSeen?: WorkView["onSeen"];
}) {
  useFrame({ title: runTitle(r), repo: repoName(r) });
  const [decAbsent, setDecAbsent] = useState(false);
  const [askedOpen, setAskedOpen] = useState(false); // CLEAN-TITLE: "What was asked" past its first lines
  const sw = useStartWatch();
  const [pub, setPub] = useState<{ busy: boolean; msg: { t: string; bad: boolean } | null; url: string | null }>({ busy: false, msg: null, url: null });
  useEffect(() => { setDecAbsent(false); sw.clear(); setPub({ busy: false, msg: null, url: null }); }, [r.source_id, r.run_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const running = isRunning(r);
  const stages = d?.stages ?? [];
  const now = runningStage(r.current_stage, stages);
  const folded = foldStages(stages, running, r.current_stage, r.pr_url);
  const acc = d?.acceptance ?? [];
  const promise = !acc.length && d?.promise && "lines" in d.promise ? d.promise : null, promiseNone = !acc.length && d?.promise && "none" in d.promise ? d.promise.none : null; // RELEASE B: shown only when the run has no acceptance list
  const proven = acc.filter((a) => a.status === "met").length, unmet = acc.filter((a) => a.status === "unmet").length;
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
  const why: { k: string; t: string }[] = [...(d?.stop_reason ? [{ k: "STOP", t: d.stop_reason }] : []), ...(r.integrity_reasons ?? []).map((t) => ({ k: "INTEGRITY", t }))];
  const files = r.diff_stat?.files ?? [];
  const rounds = useMemo(() => roundsOf(events ?? []), [events]);
  // The engine's four lines, what is odd about the run (an edited record, a pause) and the actions the server offers this viewer. An edited record
  // offers Not trusted only. The four tabs are always drawn; a tab with nothing to show says so in one sentence.
  const lines = result?.lines ?? work?.lines ?? null;
  const odd = result?.odd ?? work?.odd ?? null;
  const edited = odd?.kind === "edited", paused = odd?.kind === "paused" && running;
  const app = work?.app ?? null; // a new app of this Hub: it has a folder and no code host
  const distrusted = work?.trust === "not_trusted"; // a person marked it not trusted: no merge advice
  const actions = (result?.actions ?? []).filter((a) => a.id !== "open" && (!edited || a.id === "not_trusted") && (!distrusted || !["open_pr", "accept", "not_trusted"].includes(a.id))); // "open" leads to this page
  const at = tabOf(section), shown: RunSection = at.tab;
  const to = (s: RunSection): string => (base ? base(s) : href.run(r.source_id, r.run_id, s));
  // The actions this page offers on a finished run, each with whether the server would take it (a disabled button says why).
  const label = String(labelOf(r) ?? "").toUpperCase().replace(/_/g, " ");
  const fixItems = fixableItems(items).length; // only the items a new attempt can help (the advice may say another run cannot)
  // A later publish writes published-pr.json, not the signed log, so the run's own pr_url stays empty; the detail's delivery carries that link.
  const prNow = r.pr_url ?? pub.url ?? d?.delivery?.pr_url ?? null;
  const pubCan = canDo("publish", caps, { running });
  const pubWhyNot = running ? "The run is still running." : prNow ? null : !pubCan.ok ? pubCan.why : !d?.receipt ? "This run ended without a sealed receipt, so there is nothing to publish."
    : !publishable(label, r.diff_stat ? files.length : 1) ? (r.diff_stat && files.length === 0 ? "The run changed no files, so there is nothing to publish." : `Loki opens a pull request only for work labelled VERIFIED, TESTED or NOT PROVEN; this run reads ${label || "no label"}.`) : null;
  const publish: PublishAction = {
    can: !running && !prNow && pubWhyNot === null, whyNot: pubWhyNot, busy: pub.busy, msg: pub.msg,
    onPublish: () => void (async () => {
      setPub((p) => ({ ...p, busy: true, msg: null }));
      try { const x = await publishRun(r.source_id, r.run_id); setPub({ busy: false, url: x.pr_url, msg: { t: `The pull request is open: ${x.pr_url}`, bad: false } }); }
      catch (e) { setPub((p) => ({ ...p, busy: false, msg: { t: (e as Error).message, bad: true } })); }
    })(),
  };
  // Fix, Continue draft and Start again all post the retry route: one start, watched on this screen (starting, then the new attempt, or the refusal).
  const retry = (): void => void sw.run(() => continueRun(r.source_id, r.run_id)).then((v) => {
    if (v.phase !== "running" || !v.run) return;
    if (workPage) onStarted?.();
    else location.hash = work?.change_id ? workHref(work) : href.run(v.run.source_id, v.run.run_id);
  });
  const fc = canDo("fix", caps, { running, issue: !!r.issue_ref });
  const rerun = fc.ok && lines?.can_rerun !== false; // another run helps only when the engine says it does
  // Off, the button says what comes first, in the run's own next step: "Loki can fix 3" with no button and no reason is a dead end. An edited record starts nothing.
  const fixWhyNot = rerun ? null : fc.ok ? `Not now. ${(lines?.next ?? "").replace(/[.\s]+$/, "")}.` : fc.why;
  const fix: FixAction | null = edited || fixItems === 0 ? null : {
    can: rerun, whyNot: fixWhyNot, busy: sw.busy, onFix: retry,
    note: fixNote({ can: rerun, whyNot: fixWhyNot, prUrl: prNow, prDraft: r.pr_draft ?? null, prState: r.pr_state?.state ?? null, issue: !!r.issue_ref, n: fixItems }),
  };
  // The run's next step is the command that opens its pull request: then that button is the main one, as Next says, and the things to check stand beside it.
  const prFirst = publish.can && !distrusted && !!lines?.command && lines.command === d?.delivery?.publish_command && !actions.some((a) => a.primary);
  const canReady = !!decisions && decisions.decidable && decisions.all_fair && decisions.ready === null;
  const next: NextAction = running ? null : nextAction({ canPublish: publish.can, canFix: rerun && !edited, findings: fixItems, holding, canReady });
  const decideOff = decisions && !decisions.decidable ? `Decisions are taken only on a run labelled TESTED. This one reads ${labelWord(decisions.display_label ?? label) || "no label"}, so the decision buttons are off.` : null;
  // A continued attempt checks the earlier lines again at the end: while none is checked yet, say so instead of an empty "0 of Y". The run detail
  // carries continued_from too, so a long run whose intake event is no longer among the events on screen still shows it. A line once checked is
  // a measured fact and is shown as measured.
  const cont = continuesOf(events, d);
  const contLine = cont && proven === 0 && (running || acc.every((a) => a.status === "waiting")) ? continuesLine(cont) : null;
  const tabs: RunTab[] = [
    { key: "overview", label: "Overview", href: to("overview") },
    { key: "open", label: "To check", count: holding || null, hot: holding > 0, href: to("open") },
    { key: "change", label: "Change", count: files.length || null, href: to("change") },
    { key: "proof", label: "Proof", href: to("proof") },
  ];
  // what a run that has not ended is doing: the server's own word, the one its row in Work has
  const word = (work?.runs ?? []).find((a) => a.source_id === r.source_id && a.run_id === r.run_id)?.label, doing = isLiveWord(word) && (running || word === "ANSWERED") ? word : running ? (paused ? "PAUSED" : "RUNNING") : null;
  const halted = doing === "HELD" || doing === "WAITING"; // its item is back in the queue: no process works on it, so there is nothing to follow, steer or stop
  const eyebrow = [doing ? `${doing.charAt(0)}${doing.slice(1).toLowerCase()}` : null, r.issue_ref ?? app?.name ?? repoName(r), r.task_source, r.model].filter(Boolean).join(" · ");
  const prSafe = safeHttpsHref(r.pr_url), prNum = prNumber(r.pr_url);
  const newer = !workPage && work && !(work.latest.source_id === r.source_id && work.latest.run_id === r.run_id) ? work : null;
  const tl = stages.length > 0 || running ? <div className="card" id="trace"><h2>Path and timeline</h2><TraceTimeline source={r.source_id} run={r.run_id} tick={r.last_seq} />{skippedSay(folded) ? <p className="sub">{skippedSay(folded)}</p> : null}</div> : null;

  const chip = doing ? <span className={labelClass(doing)}>{doing === "RUNNING" ? now.name : doing}</span>
    : <span className={labelClass(lines ? lines.label : labelOf(r))}>{labelText(lines ? lines.label : labelOf(r))}</span>;

  return (
    <section className="detail">
      <div className="dhead">
        <div className="dwrap">
          {back}
          <div className="eyebrow">{eyebrow}</div>
          <h2 className="h-title">{r.title_full ?? runTitle(r)}</h2>
          <div className="meta">
            {chip}
            {edited ? <span className="chip bad">Do not merge</span> : null}
            {running ? <>{typeof r.elapsed_s === "number" ? <span>{duration(r.elapsed_s)} so far</span> : null}<span title={unpricedWhy(r) ?? undefined}>{liveSpend(events)?.now.replace(/ so far\.$/, " spent").replace(/\.$/, "") ?? spentPhrase(r)}</span>{r.last_event_at ? <span>last heard from {ago(r.last_event_at)}</span> : null}</>
              : <span>{r.ended_at ? `finished ${ago(r.ended_at)}` : ago(r.started_at ?? r.last_event_at)}</span>}
            {r.pr_url && (running || !d) ? (prSafe ? <a href={prSafe} target="_blank" rel="noopener noreferrer">{r.pr_draft ? "draft pull request" : "pull request"}{prNum ? ` #${prNum}` : ""} on {hostOf(prSafe)}</a> : <span className="clip">{r.pr_draft ? "draft pull request" : "pull request"}: {r.pr_url.slice(0, 200)}</span>) : null}
          </div>
          {app ? (
            <div className="card">
              <div className="eyebrow">Your app</div>
              <p className="plain"><b>{app.name}</b>{app.folder ? ", in this folder on the machine that runs this Hub." : ", on the machine that runs this Hub."}</p>
              {app.folder ? <CopyCommand cmd={app.folder} label="Copy the folder" /> : null}
              {running ? null : <div className="btns"><a className="btn" href={to("proof")}>See its proof</a></div>}
            </div>
          ) : null}
          {workPage && work && onSeen ? <Seen work={work} newer={arrived} onChange={onSeen} /> : null}
          {goalIdOf(r.change_id ?? d?.change_id) ? <p className="plain"><PartOfGoal changeId={r.change_id ?? d?.change_id} /></p> : null}
          {d?.asked ? (() => { const a = d.asked, ls = a.split("\n"), long = ls.length > 4 || a.length > 360, head = long && !askedOpen ? `${ls.slice(0, 4).join("\n").slice(0, 360).replace(/\s+\S*$/, "")}...` : a; // CLEAN-TITLE: the whole request, under its short title
            return <div className="card"><div className="eyebrow">Things asked for</div><p className="plain" style={{ whiteSpace: "pre-wrap" }}>{head}</p>{long ? <button className="more" onClick={() => setAskedOpen((o) => !o)}>{askedOpen ? "Show less" : "Show more"}</button> : null}</div>; })() : null}
          <RunTabs tabs={tabs} active={shown} />
        </div>
      </div>
      <div className="dwrap dbody">
        {err ? <div className="err">{err}</div> : null}
        {newer ? <div className="card lead" role="status"><p className="plain"><b>A newer attempt exists.</b> This page shows an earlier attempt, pinned. <a href={workHref(newer)}>Open the work and its latest attempt</a></p></div> : null}

        {shown === "overview" && running ? (
          <>
            {tl}
            {halted ? (
              <div className="card lead" role="status">
                <h3>{doing === "HELD" ? "It is held for you" : "It waits in the queue"}</h3>
                <p className="plain">{work?.queue?.why ?? work?.waiting?.why ?? "No process works on it now."}</p>
                <Buttons actions={actions} onChanged={onChanged} openHref={to("open")} sw={sw} onRetry={retry} />
              </div>
            ) : paused ? (
              <div className="card lead" role="status">
                <h3>Loki paused this run</h3>
                <details open><summary>Why it paused</summary><p className="plain">{odd?.say}</p></details>
                <PausedPlaces source={r.source_id} run={r.run_id} places={odd?.places} />
                <Buttons actions={actions} onChanged={onChanged} openHref={to("open")} sw={sw} onRetry={retry} />
              </div>
            ) : (
              <div className="grid2">
                <div className="card lead">
                  <h3>What it is doing now</h3>
                  <p className="plain">{now.sentence}</p>
                  {events ? <Feed events={events} /> : null}
                </div>
                <div>
                  <div className="card"><h3>What was promised</h3>
                    {d?.split_note ? <p className="sub">{d.split_note}</p> : null}
                    <p className="plain">{contLine ?? (acc.length ? <><b>{acc.length} line{acc.length === 1 ? "" : "s"} to prove.</b> {proven ? `${proven} proven so far.` : "None is checked yet, which is normal: checking happens in Verify."}</> : promise ? <><b>{promise.lines.length} line{promise.lines.length === 1 ? "" : "s"} promised before the build.</b> {PROMISE_NOT_PROVED}</> : promiseNone ? `No promise list was written: ${promiseNone}.` : "The promise list is set before the build starts. It is not recorded yet.")}</p></div>
                  <div className="card"><h3>Spend so far</h3>
                    {(() => { const live = liveSpend(events); return live ? <p className="plain"><b>{live.now}</b>{live.quote ? ` ${live.quote}` : ""}{earlierRange(work, r.run_id)}</p>
                      : <p className="plain"><b>{money(r) !== "unpriced" ? `${money(r)}.` : "Not measured."}</b>{unpricedWhy(r) ? ` ${unpricedWhy(r)}` : ""}{earlierRange(work, r.run_id)}</p>; })()}<RunCost source={r.source_id} run={r.run_id} /></div>
                </div>
              </div>
            )}
            {!paused && !halted ? <RunningActions r={r} onGone={onGone} caps={caps} onChanged={onChanged} steer={<Steer source={r.source_id} run={r.run_id} events={events} />} /> : null}
          </>
        ) : null}

        {shown === "overview" && !running ? (
          <>
            {odd && odd.kind !== "paused" ? <div className={`card ${odd.kind === "edited" ? "lead bad" : ""}`} role={odd.kind === "edited" ? "alert" : "status"}>{odd.kind === "edited" ? <h3>Do not merge</h3> : null}<p className="plain">{odd.say}</p></div> : null}
            {distrusted ? <div className="card lead bad" role="alert"><h3>Marked as not trusted</h3><p className="plain">A person marked this attempt as not trusted, so it is not offered for merging.</p></div> : null}
            <MainCard distrusted={distrusted} r={r} d={d} lines={lines} resultKnown={resultKnown} actions={actions} onChanged={onChanged} openHref={to("open")} sw={sw} onRetry={retry} edited={edited} holding={holding} prFirst={prFirst} />
            {d && !edited && !distrusted && !app ? <DeliveryCard prUrl={prNow} prDraft={r.pr_draft ?? d.delivery?.published?.draft ?? null} prState={r.pr_state ?? null} checking={checking} delivery={d.delivery} head={r.diff_stat?.head ?? null} publish={publish} primary={prFirst} changeId={r.change_id ?? d.change_id ?? null} /> : null}
            <PreviewCard previews={previews} />
            {r.ended_at && r.origin_repo && !edited && !distrusted ? <RepoDoor repo={r.origin_repo} quiet notThis /> : null}
            {!edited && !distrusted && !app ? <GitHubCard merge={d?.merge} prUrl={null} prDraft={r.pr_draft} prState={null} checking={false} /> : null}
            {tl}
            <DetailsFold app={app} r={r} d={d} work={work} lines={lines} edited={edited} rounds={rounds} events={events} eventsCut={eventsCut} folded={folded} why={why} rest={rest} openHref={to("open")} caps={caps} onGone={onGone} open={at.details} workPage={workPage} />
          </>
        ) : null}

        {shown === "open" ? (
          <>
            {!running && labelOf(r) === "TESTED" && !decAbsent ? (
              <div className="card lead">
                <div className="verdict">{holding} thing{holding === 1 ? "" : "s"} to check.</div>
                <p className="plain">Read each edit and say whether it is fair. When every item is fair you can mark the pull request ready; the signed receipt does not change.</p>
                <Decisions source={r.source_id} run={r.run_id} checks={checks?.items ?? []} initial={decisions} onAbsent={() => setDecAbsent(true)} fix={fix} primaryFix={next === "fix"} start={sw.view} />
              </div>
            ) : items.length > 0 ? (
              <div className="card lead">
                <div className="verdict">{onlyAdds(items) ? "Every edit only adds. Nothing was taken out." : `${holding} thing${holding === 1 ? "" : "s"} to check.`}</div>
                <p className="plain">{holdingLine(hg)}</p>
                <ItemSections items={items} full fix={fix} decideOff={decideOff} primaryFix={next === "fix"} start={sw.view} />
                {cut ? <p className="msg">{cut} more {cut === 1 ? "item holds" : "items hold"} the label and {cut === 1 ? "is" : "are"} not listed here.</p> : null}
              </div>
            ) : <div className="card"><p className="plain">{running ? "Nothing is checked yet. Checking happens in Verify." : "Nothing is waiting to be checked."}</p></div>}
            {lines?.left_raw ? <details className="blk"><summary><h4 style={{ display: "inline" }}>Details</h4></summary><div className="raw">{lines.left_raw}</div></details> : null}
            {d?.checks_said?.length ? (
              <details className="blk">
                <summary><h4 style={{ display: "inline" }}>What the independent checks printed <span>{d.checks_said.length} did not pass</span></h4></summary>
                <p className="sub">Loki keeps this from the sessions that write the code, so a session cannot write code that only passes the check.</p>
                {d.checks_said.map((c, i) => (
                  <div key={i}>
                    <p className="plain">{c.about || "Another check"}</p>
                    <div className="raw">{[...(c.ran ? [`It ran: ${c.ran}`] : []), c.printed || "It printed nothing.", ...(c.file ? [`All of it: ${c.file}`] : [])].join("\n")}</div>
                  </div>
                ))}
              </details>
            ) : null}
            {rest.length > 0 ? (
              <details className="blk">
                <summary><h4 style={{ display: "inline" }}>Notes <span>{rest.reduce((s, g) => s + g.items.length, 0)} for your information, holding nothing</span></h4></summary>
                {rest.map((g) => <Group key={g.key} g={g} open={false} />)}
              </details>
            ) : null}
            {d?.split_note ? <div className="card"><p className="sub">{d.split_note}</p></div> : null}
            {promise ? (
              <div className="card">
                <h3>What Loki promises, from before the build</h3>
                <p className="sub">{promise.lines.length} line{promise.lines.length === 1 ? "" : "s"}, {promise.source === "plan" ? "from the plan Loki wrote" : "written by a model reading the task and the repository"}. {PROMISE_NOT_PROVED}</p>
                <ul className="checks">
                  {promise.lines.map((l, i) => (<li key={i}><span className="st idle" /><span>{l.line} <span className="dim">{PROMISE_CHECK_WORD[l.check] ?? PROMISE_CHECK_WORD.unclassified}</span></span></li>))}
                </ul>
              </div>
            ) : acc.length > 0 ? (
              <div className="card">
                <h3>What was promised, and whether it was kept</h3>
                <p className="sub">{acc.length} line{acc.length === 1 ? "" : "s"}{d?.acceptance_source === "issue" ? ", taken from the issue's own acceptance list" : d?.acceptance_source === "plan" ? ", from the plan Loki wrote" : ""}. {acc.some((a) => typeof a.checks === "number") ? `${acc.reduce((s, a) => s + (a.checks || 0), 0)} checks in all. ` : ""}{contLine ?? `${promisedText(proven, acc.length)}.`}</p>
                <ul className="checks">
                  {acc.map((a, i) => (
                    <li key={i}>
                      {a.status === "met" ? <Icon id="done" /> : <span className={`st ${a.status === "unmet" ? "warn" : "idle"}`} />}
                      <span>{a.line} <span className="dim">{[typeof a.checks === "number" ? `${a.checks} check${a.checks === 1 ? "" : "s"}` : "", a.status === "met" ? "" : lineWord(a.status, running).toLowerCase()].filter(Boolean).join(", ")}</span>
                        {a.reason ? <> <ReasonLine reason={a.reason} /></> : null}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : <div className="card"><p className="plain">No promise list was recorded for this run.</p></div>}
          </>
        ) : null}

        {shown === "change" && r.diff_stat ? (
          <div className="card">
            <h3>The change</h3>
            <p className="plain">{files.length} file{files.length === 1 ? "" : "s"}, {r.diff_stat.added.toLocaleString("en-US")} lines added, {r.diff_stat.removed.toLocaleString("en-US")} removed, measured against <span className="mono">{shortSha(r.diff_stat.base)}</span>.</p>
            <div className="tw">
              <table>
                <thead><tr><th>File</th><th className="num">Added</th><th className="num">Removed</th><th style={{ width: "22%" }} /></tr></thead>
                <tbody>
                  {files.slice(0, FILE_ROWS).map((f) => {
                    const tot = (f.added ?? 0) + (f.removed ?? 0), max = Math.max(1, ...files.map((x) => (x.added ?? 0) + (x.removed ?? 0)));
                    return <tr key={f.path}><td className="mono" title={f.path}>{f.path}</td><td className="num ok">+{f.added ?? "?"}</td><td className="num bad">{f.removed ? `-${f.removed}` : f.removed === 0 ? "" : "?"}</td><td><span className="bar"><i style={{ width: `${Math.max(2, Math.round((tot / max) * 100))}%` }} /></span></td></tr>;
                  })}
                  {files.length > FILE_ROWS ? <tr><td className="dim">{files.length - FILE_ROWS} more files</td><td /><td /><td /></tr> : null}
                </tbody>
              </table>
            </div>
            {prSafe ? <div className="btns"><a className="btn" href={`${prSafe.replace(/\/+$/, "")}/files`} target="_blank" rel="noopener noreferrer"><Icon id="ext" />Open the diff on {hostOf(prSafe)}</a></div> : null}
          </div>
        ) : null}
        {shown === "change" && !r.diff_stat ? <div className="card"><p className="plain">{running ? "The change is not measured until the run finishes." : "No change was recorded for this run."}</p></div> : null}

        {shown === "proof" ? (
          <>
            <AppProof source={r.source_id} run={r.run_id} />
            <Proof r={r} d={d} />
            {workPage && work ? <div className="card"><h3>Decisions, approvals and deploys</h3><Record ids={recordIds(work)} tick={r.last_seq} /></div> : null}
          </>
        ) : null}

        {sw.view && shown !== "overview" && shown !== "open" ? <p className={`msg${sw.view.phase === "refused" || sw.view.phase === "exited" ? " bad" : ""}`} role="status">{sw.view.text}</p> : null}
      </div>
    </section>
  );
}

const onlyAdds = (items: readonly CheckItem[]): boolean => items.length > 0 && items.every((i) => i.diff && !i.diff.truncated && i.diff.removed === 0 && i.diff.added > 0);

function earlierRange(work: WorkItem | null, runId: string): string {
  const c = (work?.runs ?? []).filter((a) => a.run_id !== runId && !isLiveWord(a.label) && typeof a.cost_usd === "number").map((a) => a.cost_usd as number);
  if (c.length === 0) return "";
  const lo = Math.min(...c), hi = Math.max(...c);
  return c.length === 1 ? ` The earlier attempt of this work cost ${usd(lo)}.` : ` Earlier attempts of this work ended between ${usd(lo)} and ${usd(hi)}.`;
}

function Feed({ events }: { events: RunEvent[] }) {
  const lines = feedOf(events);
  if (lines.length === 0) return <p className="note">No event has arrived yet.</p>;
  return <ul className="feed" aria-live="polite">{lines.map((l, i) => <li key={`${l.ts}-${i}`}><time dateTime={l.ts}>{clock(l.ts)}</time><span className={l.quiet ? "dim" : undefined}>{l.text}</span></li>)}</ul>;
}

/** The notes that hold nothing: counts by kind, the lines themselves on the To check tab. */
function Disclosed({ rest, openHref }: { rest: HoldGroup[]; openHref: string }) {
  const rows = rest.map((g) => ({ t: g.title, n: g.items.length }));
  const total = rows.reduce((s, x) => s + x.n, 0);
  if (total === 0) return null;
  const top = [...rows].sort((a, b) => b.n - a.n)[0];
  return (
    <div className="card">
      <h3>Also disclosed, holding nothing</h3>
      <p className="plain">{total} note{total === 1 ? " does" : "s do"} not affect the label.{top && rows.length > 1 ? ` The largest group: ${top.t.replace(/[.\s]+$/, "").toLowerCase()} (${top.n}).` : ""}</p>
      <details><summary>Details</summary><div className="raw">{rows.map((x) => `${x.t.replace(/[.\s]+$/, "")}: ${x.n}`).join("\n")}</div></details>
      <div className="btns"><a className="btn" href={openHref}>Read them</a></div>
    </div>
  );
}

/** One kind of open item: a plain title with its count, one sentence on what the kind means, and its lines. Long groups filter and page. */
export function Group({ g, open }: { g: HoldGroup; open: boolean }) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const hit = q.trim() ? g.items.filter((x) => x.text.toLowerCase().includes(q.trim().toLowerCase())) : g.items;
  const rows = all ? hit : hit.slice(0, GROUP_PAGE);
  return (
    <details className={`grp ${g.holds === "yes" ? "hold" : ""}`} open={open}>
      <summary><span className="gt">{g.title}</span><span className="gc">{g.items.length}</span><span className="gn">{g.note}</span></summary>
      {g.items.length > GROUP_PAGE ? <input className="gfind" type="search" placeholder={`Filter these ${g.items.length}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={`Filter ${g.title}`} /> : null}
      <div className="lines">
        {rows.map((x, i) => <HoldLine key={i} h={{ ...x.h, plain: x.text }} bare />)}
        {hit.length === 0 ? <div className="ln"><span /><span className="why">Nothing matches.</span><span /></div> : null}
      </div>
      {hit.length > rows.length ? <button className="more" onClick={() => setAll(true)}>Show all {hit.length}</button> : null}
    </details>
  );
}

/** One action the server offered. A LINK opens a page; a POST asks for what the server said it needs (a reason), confirms when it says so, and says what came of it.
 *  Start again is the retry route, watched on this screen. instead: the server's sentence for a viewer who cannot do it here, drawn in place of the button. */
function ActionBtn({ a, primary, onChanged, openHref, sw, onRetry }: { a: NeedAction; primary: boolean; onChanged: () => void; openHref: string; sw: StartWatch; onRetry: () => void }) {
  const [asking, setAsking] = useState(false), [vals, setVals] = useState<Record<string, string>>({});
  const { busy, said, act } = useAct(onChanged);
  if (a.instead) return <p className="msg">{a.instead}</p>;
  const cls = `btn${primary ? " pri" : ""}`;
  if (a.method === "LINK") {
    const ext = /^https?:/i.test(a.path), h = ext ? safeHttpsHref(a.path) : a.path.startsWith("#") ? a.path : openHref;
    return h ? <a className={cls} href={h} {...(ext ? { target: "_blank", rel: "noopener noreferrer" } : {})}>{a.label}</a> : null;
  }
  if (a.id === "start_again") return <button type="button" className={cls} disabled={sw.busy} onClick={onRetry}>{a.label}</button>;
  const ready = a.ask.every((f) => !f.required || (vals[f.name] ?? "").trim() !== "");
  const go = (): void => void act(() => doAction(a, vals)).then(() => setAsking(false));
  if (!asking && (a.ask.length > 0 || a.confirm)) return <><button type="button" className={cls} onClick={() => setAsking(true)}>{a.label}</button><Said said={said} /></>;
  if (!asking) return <><button type="button" className={cls} disabled={busy} onClick={go}>{a.label}</button><Said said={said} /></>;
  return (
    <div className="blk">
      {a.confirm ? <p className="plain">{a.confirm}</p> : null}
      {a.ask.map((f) => (
        <label key={f.name} className="sub">{f.label}<textarea className="inl" value={vals[f.name] ?? ""} maxLength={500} onChange={(e) => setVals((v) => ({ ...v, [f.name]: e.target.value }))} /></label>
      ))}
      <div className="btns"><button type="button" className={cls} disabled={busy || !ready} onClick={go}>{a.label}</button><button type="button" className="btn" disabled={busy} onClick={() => setAsking(false)}>Cancel</button></div>
      <Said said={said} />
    </div>
  );
}

/** The server's actions as buttons: the primary one first and drawn as the main button, the rest beside it. */
function Buttons({ actions, onChanged, openHref, sw, onRetry }: { actions: NeedAction[]; onChanged: () => void; openHref: string; sw: StartWatch; onRetry: () => void }) {
  if (actions.length === 0) return null;
  const instead = [...new Set(actions.map((a) => a.instead).filter((x): x is string => !!x))]; // said once for all it stands for
  if (instead.length > 0 && actions.every((a) => a.instead)) return <>{instead.map((x) => <p key={x} className="msg">{x}</p>)}</>;
  const main = actions.find((a) => a.primary) ?? actions[0]!;
  const ordered = [main, ...actions.filter((a) => a !== main)];
  return <div className="btns">{ordered.map((a) => <ActionBtn key={a.id} a={a} primary={a === main && a.id !== "stop"} onChanged={onChanged} openHref={openHref} sw={sw} onRetry={onRetry} />)}</div>;
}

/** The top of a finished run's Overview: the label and the four lines, then the one main button the server offered. Without lines the page says so and
 *  names the Details; with a question it is the Answer card. */
function MainCard({ r, d, lines, resultKnown, actions, onChanged, openHref, sw, onRetry, edited, holding, distrusted, prFirst }: {
  r: RunRow; d: RunDetail | null; lines: ResultLines | null; resultKnown: boolean; actions: NeedAction[]; onChanged: () => void; openHref: string; sw: StartWatch; onRetry: () => void; edited: boolean; /** how many things there are to check */ holding: number; distrusted: boolean; /** the main button is Open the pull request, in its own card below */ prFirst: boolean;
}) {
  const card = cardOf(d?.question, d?.blocked_question);
  return (
    <div className="card lead">
      {lines ? <FourLines lines={lines} chip={false} noNext={distrusted} /> : resultKnown ? <p className="plain">This Hub did not send the result for this run. What it recorded is under Details.</p> : <Loading what="the result" rows={2} />}
      {card && !edited ? <QuestionCard card={card} source={r.source_id} run={r.run_id} /> : <Buttons actions={actions} onChanged={onChanged} openHref={openHref} sw={sw} onRetry={onRetry} />}
      {!card && !edited && holding > 0 && !actions.some((a) => a.primary && !a.instead) ? <div className="btns"><a className={prFirst ? "btn" : "btn pri"} href={openHref}>See the {holding === 1 ? "thing" : `${holding} things`} to check</a></div> : null}
      {sw.view ? <p className={`msg${sw.view.phase === "refused" || sw.view.phase === "exited" ? " bad" : ""}`} role="status">{sw.view.text}</p> : null}
    </div>
  );
}

/** A running run that is not paused: Step in (Steer) and Stop, as before. */
function RunningActions({ r, onGone, caps, steer, onChanged }: { r: RunRow; onGone: () => void; caps: WorkCaps | null; steer: React.ReactNode; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const { busy, said, act } = useAct(onChanged);
  const stopC = canDo("stop", caps);
  useEffect(() => { setConfirm(false); }, [r.source_id, r.run_id]);
  void onGone;
  return (
    <div className="card">
      <h3>Step in</h3><p className="plain">You do not have to. Stopping ends the run; usage so far is kept and any work stays on its branch.</p>{steer}
      <div className="btns">
        {confirm
          ? <><button className="btn bad" disabled={busy || !stopC.ok} title={stopC.why ?? undefined} onClick={() => void act(async () => { await stopRun(r.source_id, r.run_id); return "Stop requested."; }).then(() => setConfirm(false))}>Stop this run now</button><button className="btn" onClick={() => setConfirm(false)}>Keep running</button></>
          : <button className="btn" disabled={!stopC.ok} title={stopC.why ?? undefined} onClick={() => setConfirm(true)}><Icon id="pause" />Stop</button>}
      </div>
      <Said said={said} />
    </div>
  );
}

/** Undo this change: the plan first, Apply only when the server says it can be applied here, else the command the server returned. */
function UndoThis({ source, run }: { source: string; run: string }) {
  type Plan = { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string };
  const [plan, setPlan] = useState<Plan | null>(null), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => { setPlan(null); setMsg(null); }, [source, run]);
  const go = async (f: () => Promise<void>): Promise<void> => { setBusy(true); setMsg(null); try { await f(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); } };
  return (
    <div className="blk">
      <h4>Undo this change</h4>
      {!plan ? <div className="btns"><button type="button" className="btn" disabled={busy} onClick={() => void go(async () => { setPlan((await planUndo(source, run)).plan as Plan); })}>Show what undoing would do</button></div> : (
        <>
          <p className="plain">{plan.files === null ? "Undoing would take this change out." : `Undoing would touch ${plan.files} file${plan.files === 1 ? "" : "s"}.`}</p>
          {plan.lines.length > 0 ? <div className="raw">{plan.lines.join("\n")}</div> : null}
          {plan.can_apply
            ? <div className="btns"><button type="button" className="btn bad" disabled={busy} onClick={() => void go(async () => { const done = await applyUndo(source, run); setMsg({ t: done.say || "The change was undone.", bad: false }); setPlan(null); })}>Apply the undo</button></div>
            : <p className="msg">{plan.why_not ? `${plan.why_not} ` : ""}To do it yourself, run <code className="cmd">{plan.command}</code></p>}
        </>
      )}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
  );
}

/** Everything that is not one of the four answers: what built the run and where, its ids and signature, the raw reason, the notes that hold nothing, rounds, cost and time,
 *  attempts, what the run reached, undo and delete. One fold, closed unless an old address (rounds, cost, history) asked for it. */
function DetailsFold({ app, r, d, work, lines, edited, rounds, events, eventsCut, folded, why, rest, openHref, caps, onGone, open, workPage }: {
  app: AppRef | null; r: RunRow; d: RunDetail | null; work: WorkItem | null; lines: ResultLines | null; edited: boolean; rounds: ReturnType<typeof roundsOf>; events: RunEvent[] | null; eventsCut: boolean;
  folded: ReturnType<typeof foldStages>; why: { k: string; t: string }[]; rest: HoldGroup[]; openHref: string; caps: WorkCaps | null; onGone: () => void; open: boolean; workPage: boolean;
}) {
  const [confirm, setConfirm] = useState(false), [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => { setConfirm(false); setMsg(null); }, [r.source_id, r.run_id]);
  const ro = ranOn(r), delC = canDo("delete", caps), sha = d?.receipt?.sha256 ?? null;
  return (
    <details className="card details" open={open || undefined}>
      <summary><h3 style={{ display: "inline" }}>Details</h3></summary>
      <dl className="kv" style={{ marginTop: 12 }}>
        <dt>Built by</dt><dd>{builtBy(r)}</dd>
        {modelsLine(events) ? <><dt>Models</dt><dd>{modelsLine(events)}.</dd></> : null}
        {ro ? <><dt>Runner</dt><dd>{ro.href ? <a href={ro.href}>{ro.name}</a> : ro.name}, {ro.detail}; started by {ro.by}</dd></> : null}
        <dt>Run</dt><dd className="mono">{r.run_id}</dd>
        {app?.folder ? <><dt>Folder</dt><dd className="mono clip">{app.folder}</dd></> : null}
        {lines?.command ? <><dt>Command</dt><dd className="mono clip">{lines.command}</dd></> : null}
        {work ? <><dt>Work</dt><dd className="mono">{work.change_id ?? work.id}</dd></> : null}
        {d?.merge?.state === true && d.merge.target ? <><dt>Merges into</dt><dd>{d.merge.target}</dd></> : null}
        <dt>Receipt sha256</dt><dd className="mono clip">{sha ?? "not recorded"}</dd>
      </dl>
      {why.length > 0 ? <div className="blk"><h4>The raw line</h4>{why.map((w, i) => <div className="find" key={i}><span className="k LIMIT">{w.k}</span><span>{w.t}</span></div>)}</div> : null}
      <Disclosed rest={rest} openHref={openHref} />
      {rounds.length > 0 ? <details className="blk" open={open || undefined}><summary><h4 style={{ display: "inline" }}>Rounds</h4></summary><Rounds rounds={rounds} built={d ?? r} running={false} cut={eventsCut} story={storyOf(events ?? [])} /></details> : null}
      <details className="blk" open={open || undefined}><summary><h4 style={{ display: "inline" }}>Cost and time</h4></summary><Cost r={r} d={d} folded={folded} events={events} cut={eventsCut} running={false} /></details>
      {workPage && work && work.runs.length > 0 ? <details className="blk" open={open || undefined}><summary><h4 style={{ display: "inline" }}>Attempts</h4></summary><Attempts work={work} current={r} /></details> : null}
      <Safety source={r.source_id} run={r.run_id} tick={r.last_seq} />
      {edited || !lines ? null : caps?.act && caps.repo_local !== false ? <UndoThis source={r.source_id} run={r.run_id} />
        : <div className="blk"><h4>Undo this change</h4><p className="msg">Undoing is done on the machine that has this repository. There, run <code className="cmd">loki undo {r.run_id} --plan</code></p></div>}
      {!edited ? (
        <div className="btns">
          {confirm
            ? <><button className="btn bad" disabled={busy} onClick={() => void (async () => { setBusy(true); try { await deleteRun(r.source_id, r.run_id); onGone(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); setConfirm(false); } finally { setBusy(false); } })()}>Delete for good</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></>
            : <button className="btn ghost" disabled={!delC.ok} title={delC.why ?? undefined} onClick={() => setConfirm(true)}>Delete run</button>}
        </div>
      ) : null}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </details>
  );
}

function Proof({ r, d }: { r: RunRow; d: RunDetail | null }) {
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
      {p ? (
        <div className="grid2">
          <div className="card fact"><div className="k">Loki's own proof</div><div className={`v ${p.failed ? "bad" : "ok"}`}>{p.proved} passed</div><div className="s">{p.failed} failed, {duration(p.seconds)}, round {p.round}</div></div>
          <div className="card fact"><div className="k">Fix rounds</div><div className="v">{typeof fix === "number" ? fix : "?"}</div><div className="s">{fix === 0 ? "no fix round was needed" : typeof fix === "number" ? `round${fix === 1 ? "" : "s"} to make the checks pass` : "not recorded"}</div></div>
        </div>
      ) : <div className="card"><h3>Loki's own proof</h3><p className="plain">No proof result was recorded for this run.</p></div>}
      <div className="card">
        <h3>Signed receipt</h3>
        {rc ? (
          <>
            <p className="plain">{signedV ? <>The receipt says <b>{signedV.replace(/_/g, " ")}</b>, and that is what is {rc.signed ? "signed" : "recorded"}. </> : null}
              {signedV && shownLabel && shownLabel.toUpperCase() !== signedV.toUpperCase() ? <>{shownLabel} is how the Hub reads it for you. </> : null}
              The label is a reading of the receipt; every gate reads the signed verdict, never the label.</p>
            <div className="raw">{`sha256 ${rc.sha256 ?? "not recorded"}\nsigned: ${rc.signed ? "yes" : "no"}\nverdict as signed: ${signedV ?? "not recorded"}`}</div>
            <div className="btns">
              <button className="btn" disabled={busy} onClick={() => void run(async () => verifySentence(await verifyReceipt(r.source_id, r.run_id)))}>Verify the signature</button>
              <button className="btn" disabled={busy} onClick={() => void run(async () => { await downloadReceipt(r.source_id, r.run_id); return null; })}>Download the receipt</button>
            </div>
            {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
          </>
        ) : <p className="plain">{isRunning(r) ? "The receipt is written when the run finishes." : "This run ended without a receipt."}</p>}
      </div>
    </>
  );
}

function Cost({ r, d, folded, events, cut, running }: { r: RunRow; d: RunDetail | null; folded: ReturnType<typeof foldStages>; events: RunEvent[] | null; cut: boolean; running: boolean }) {
  const c = events ? stageCosts(events, typeof r.cost_usd === "number" ? r.cost_usd : null) : null;
  const maxS = Math.max(1, ...folded.map((g) => g.seconds ?? 0));
  return (
    <>
      <div className="card">
        <h3>Where the time and money went</h3>
        {folded.map((g, i) => (
          <div className="tl" key={g.name}>
            <b>{g.name}</b>
            <span className="bar"><i style={{ width: `${g.seconds ? Math.max(1, Math.round((g.seconds / maxS) * 100)) : 0}%` }} /></span>
            <span className="num">{g.status === "skipped" ? "skipped" : g.status === "running" ? "working" : g.seconds !== null ? duration(g.seconds) : g.status === "waiting" ? "" : "not timed"}</span>
            <span className={`num${c && c.byStage[i] === null ? " dim" : ""}`}>{c ? (c.byStage[i] !== null ? usd(c.byStage[i]) : "none") : ""}</span>
          </div>
        ))}
        <p className="sub" style={{ marginTop: 10 }}>
          {c && c.proof !== null ? `The proof session cost ${usd(c.proof)}; it runs inside Build. ` : ""}
          {c && c.other !== null && !cut ? `${usd(c.other)} of the total is not carried by any stage's cost record. ` : ""}
          {`${running ? "Spent so far" : "Total"} ${money(r) === "unpriced" ? "has no dollar price" : money(r)}${r.model ? ` on ${r.model}` : ""}${modelsLine(events) ? `. ${modelsLine(events)}` : ""}.`}{unpricedWhy(r) ? ` ${unpricedWhy(r)}` : ""}
          {!c ? " Cost per stage is read from the run's events, which have not loaded." : cut ? " This run has more events than the page reads, so the stage costs may be incomplete." : ""}
        </p>
        {(() => { const sp = [...(events ?? [])].reverse().find((e) => e.type === "stage.completed" && e.stage === "implement")?.data?.["cost_split"] as { phases?: { phase: string; sessions: number; usd: number | null }[] } | undefined; // IMPLEMENT-COST: Build split by why each session ran
          return sp?.phases?.length ? <p className="sub">Build by phase: {sp.phases.map((p) => `${p.phase.replace(/_/g, " ")} ${p.usd !== null ? usd(p.usd) : "not measured"} (${p.sessions})`).join("; ")}.</p> : null; })()}
      </div>
      <div className="card"><h3>What the money bought</h3><RunCost source={r.source_id} run={r.run_id} /></div>
      <div className="grid2">
        <div className="card"><h3>{running ? "Spent so far" : "Spent"}</h3><div className="big">{money(r) === "unpriced" ? "No dollar price" : money(r)}</div>
          {unpricedWhy(r) ? <p className="note">{unpricedWhy(r)}</p> : null}
          <dl className="kv" style={{ marginTop: 12 }}>
            {r.model ? <><dt>Model</dt><dd>{r.model}</dd></> : null}
            {r.provider ? <><dt>Provider</dt><dd>{r.provider}</dd></> : null}
            <dt>Sessions</dt><dd>{r.total_sessions}</dd>
            {r.token_sessions === 0 ? <><dt>Tokens</dt><dd>not recorded</dd></> : <><dt>Tokens in, uncached</dt><dd>{num(r.input_tokens)}</dd>
            <dt>Tokens out</dt><dd>{num(r.output_tokens)}</dd></>}
            {r.token_sessions !== 0 && typeof extrasOf(d).cache_read_tokens === "number" ? <><dt>Read from cache</dt><dd>{num(extrasOf(d).cache_read_tokens)} tokens</dd></> : null}
          </dl>
        </div>
        <div className="card"><h3>Time</h3><div className="big">{(running ? duration(r.elapsed_s) : duration(r.wall_s ?? r.elapsed_s)) || "not recorded"}</div>
          <dl className="kv" style={{ marginTop: 12 }}>
            <dt>Started</dt><dd>{ago(r.started_at ?? r.last_event_at)}</dd>
            {r.ended_at ? <><dt>Finished</dt><dd>{ago(r.ended_at)}</dd></> : null}
            <dt>Run</dt><dd className="mono">{r.run_id}</dd>
            {(() => { const ro = ranOn(r); return ro ? <><dt>Ran on</dt><dd>{ro.href ? <a href={ro.href}>{ro.name}</a> : ro.name}, {ro.detail}; started by {ro.by}</dd></> : null; })()}
          </dl>
        </div>
      </div>
    </>
  );
}

function Attempts({ work, current }: { work: WorkItem; current: RunRow }) {
  const maxUsd = Math.max(0.01, ...work.runs.map((a) => a.cost_usd ?? 0));
  return (
    <div className="card">
      <h3>This work, attempt by attempt</h3>
      <p className="sub">{work.attempts} run{work.attempts === 1 ? "" : "s"}, {typeof work.cost_usd_total === "number" ? `${usd(work.cost_usd_total)} in all` : "not every run was priced"}.{work.runs.length < work.attempts ? ` The newest ${work.runs.length} are shown.` : ""}</p>
      <div className="tw">
        <table>
          <thead><tr><th>Started</th><th>Result</th><th>Built by</th><th className="num">Cost</th><th className="num">Time</th><th style={{ width: "24%" }}><span className="sr">Share of the dearest attempt</span></th></tr></thead>
          <tbody>
            {work.runs.map((a) => {
              const me = a.run_id === current.run_id && a.source_id === current.source_id;
              return (
                <tr key={`${a.source_id}/${a.run_id}`}>
                  <td>{me ? <b>{ago(a.started_at)}, this one</b> : <a href={href.run(a.source_id, a.run_id)}>{ago(a.started_at)}</a>}</td>
                  <td><span className={workChipClass(a.label)}>{workLabelText(a.label)}</span></td>
                  <td>{builtBy(a)}</td>
                  <td className="num">{usd(a.cost_usd)}</td>
                  <td className="num">{duration(a.elapsed_s)}</td>
                  <td><span className="bar"><i style={{ width: `${Math.round(((a.cost_usd ?? 0) / maxUsd) * 100)}%` }} /></span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Why this work is in Needs you, and the button that takes it out for everyone: it marks the attempt on screen, so one that arrived in the meantime is never hidden unseen
 *  (the server answers newer_attempt, and the page opens that one). Once marked, who and when, with a way back. Nothing when the work waits on nobody. */
export function Seen({ work, newer = false, onChange }: { work: WorkItem; /** the last press found a newer attempt, the one now on screen */ newer?: boolean; onChange: (newer: boolean) => void }) {
  const [busy, setBusy] = useState(false), [bad, setBad] = useState<string | null>(null);
  const act = async (f: () => Promise<unknown>): Promise<void> => {
    setBusy(true); setBad(null);
    try { await f(); pulse(); onChange(false); } catch (e) { if (e instanceof HttpError && e.code === "newer_attempt") onChange(true); else setBad((e as Error).message); } finally { setBusy(false); }
  };
  const later = work.queue?.ending === "not_now" ? work.queue.why : null;
  if (!newer && !work.ack && !later && work.bucket !== "needs") return null;
  return (
    <div className="seen">
      {newer ? <p role="status">A newer attempt arrived while you were reading, so nothing was marked. It is the one shown now.</p> : null}
      {work.ack ? <p>Marked as seen by {work.ack.by} {ago(work.ack.at)}. A new attempt brings it back to Needs you. <button className="linkish" disabled={busy} onClick={() => void act(() => unackWork(work.id))}>Put it back</button></p>
        : work.bucket !== "needs" ? (later ? <p>{later}</p> : null) : <><p>{work.waiting?.why && /^Loki\b|Loki'?s turn/i.test(work.waiting.why) ? null : <b>Needs you. </b>}{work.waiting?.why}</p><button className="btn" disabled={busy} title="Takes it out of Needs you for everyone, until a new attempt arrives" onClick={() => void act(() => ackWork(work.id, work.latest.run_id))}>Mark as seen</button></>}
      {bad ? <p className="msg bad" role="alert">{bad}</p> : null}
    </div>
  );
}
