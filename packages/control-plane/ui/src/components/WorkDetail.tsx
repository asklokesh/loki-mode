// The work detail: one run of a piece of work, the result first (Overview: what happened, the one next step, what holds it, the pull request), then one
// tab at a time: To check, Promised, Change, Proof, Rounds, Cost and time, Attempts. Every tab has an address (#work/<id>/<section>). A running run shows its timeline with
// the current stage lit, what it is doing now from the live event stream, promised and spend so far, and Stop. Everything drawn comes from the run
// detail, its events and stream, its checks and the piece of work; a route an older server does not serve leaves its part out.
import { useEffect, useMemo, useRef, useState } from "react";
import { ackWork, continueRun, deleteRun, getDecisions, getPreviews, getRunChecks, getRunDetail, getWorkItem, HttpError, publishRun, stopRun, unackWork, type CheckItem, type Preview, type WorkCaps, type RunChecks, type RunDecisions, type RunDetail, type RunRow, type WorkItem } from "../api";
import { ago, attemptsText, goalIdOf, canContinue, canDo, continuesLine, continuesOf, fixableItems, fixNote, statusSentence, workHref, workMoney, duration, groupHolding, groupHolds, holdingCount, holdingLine, builtBy, holdCause, hostOf, isRunning, labelOf, labelWord, money, nextAction, spentPhrase, unpricedWhy, PR_NOT_OPENED, promisedText, publishable, repoName, runTitle, safeHttpsHref, tone, verdictOf, workChipClass, workLabelText, type HoldGroup, type NextAction, type RunSection } from "../lib/model";
import { href, withQuery } from "../lib/router";
import { GLOSSARY } from "../lib/pages";
import { clock, downloadReceipt, extrasOf, feedOf, foldStages, getRunEvents, liveSpend, mergeEvents, prNumber, roundsOf, runningStage, shortSha, stageCosts, timelineOf, usd, verifyReceipt, verifySentence, watchRunEvents, type RunEvent } from "../lib/detail";
import { Chip } from "./WorkList";
import { PartOfGoal } from "./Shell";
import { Icon } from "./Icon";
import { Record, recordIds } from "./Record";
import { AppProof } from "./AppProof";
import { Rounds } from "./Rounds";
import { Timeline } from "./Timeline";
import { RunTabs, type RunTab } from "./RunTabs";
import { Decisions, ItemSections, type FixAction } from "./CheckItems";
import { useStartWatch, type StartWatch } from "../lib/data";
import { Steer } from "./Steer";
import { DeliveryCard, GitHubCard, PreviewCard, type PublishAction } from "./GitHubCard";
import { cardOf, HoldLine, QuestionCard, ReasonLine } from "./QuestionCard";

/** RELEASE B2: the sentence for a promise list before its lines are checked (Loki's own run proves them in Verify and the label is computed from them) and the words for what can check each line. */
const PROMISE_NOT_PROVED = "Loki's own run proves each line in Verify, and the label is computed from them; a line marked not checkable holds the run.";
/** RELEASE C: who started a run and which runner ran it, from the run row (run.started); null when an older Loki recorded neither. Pure. */
export function ranOn(r: Pick<RunRow, "runner" | "actor" | "started_by">): { name: string; detail: string; by: string; href: string | null } | null {
  if (!r.runner && !r.started_by && !r.actor) return null;
  const sb = r.started_by ?? "", by = sb.startsWith("hub:") ? `the Hub (${sb.slice(4)})` : sb.startsWith("queue:") ? `the work queue (item ${sb.slice(6)})` : sb === "cli" ? "the CLI" : "not recorded";
  const x = r.runner, detail = x ? [x.where, x.pool ? `pool ${x.pool}` : null, x.version ? `Loki ${x.version}` : null].filter(Boolean).join(", ") : "no runner identity recorded";
  return { name: x?.name || (x ? `runner ${x.id.slice(-6)}` : "not reported"), detail, by: `${by}${r.actor ? `, ${r.actor}` : ""}`, href: x ? withQuery("#runners", { q: x.id }) : null };
}
const PROMISE_CHECK_WORD: Record<string, string> = { test: "a test can check it", command: "a command can show it", read: "reading the code shows it", none: "not checkable", unclassified: "what checks it was not stated" };
const LINE_WORD = { met: "PROVEN", unmet: "UNMET", waiting: "PENDING" } as const;
const lineWord = (s: keyof typeof LINE_WORD, running: boolean): string => (s === "waiting" && !running ? "NOT CHECKED" : LINE_WORD[s]);
const GROUP_PAGE = 25, FILE_ROWS = 200;
const num = (n: number | null | undefined): string => (typeof n === "number" ? n.toLocaleString("en-US") : "not recorded");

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
  useEffect(() => { setD(null); setErr(null); setEvents(null); setChecks(null); setWork(null); setDec(null); setPreviews([]); }, [source, run]);
  useEffect(() => {
    let live = true;
    getPreviews(source, run).then((x) => { if (live) setPreviews(x.previews); }).catch(() => { if (live) setPreviews([]); }); // an older server, or one on another machine
    return () => { live = false; };
  }, [source, run, tick]);
  useEffect(() => {
    let live = true;
    getRunDetail(source, run).then((x) => { if (live) { setD(x); setErr(null); } }).catch((e: Error) => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [source, run, tick, workView?.checking]); // and once the Hub has read the pull request from GitHub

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
  if (!r) return <section className="detail"><div className="dwrap">{back}{err ? <div className="err">{err}</div> : <div className="empty">Loading</div>}</div></section>;
  const base = workView ? (s: RunSection): string => href.work(workView.work.change_id ?? workView.work.id, s) : undefined;
  return <RunPage r={r} d={d} err={err} section={section} back={back} onGone={onGone} events={events} eventsCut={eventsCut} previews={previews} checks={checks} work={work} checking={workView?.checking ?? false} decisions={dec}
    caps={caps} base={base} workPage={!!workView} onStarted={onStartedRun} newer={workView?.newer} onSeen={workView?.onSeen} />;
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
    return <section className="detail"><div className="dwrap">{back}{err ? <div className="err">{err}</div> : <div className="empty">Loading</div>}</div></section>;
  }
  const l = w.work.latest, row = rows.find((r) => r.source_id === l.source_id && r.run_id === l.run_id) ?? null;
  return <WorkDetail row={row} source={l.source_id} run={l.run_id} section={section} tick={tick} onGone={onGone} onBack={onBack} backLabel={backLabel} backHref={backHref}
    workView={{ ...w, newer, onSeen: (n) => { setNewer(n); setAgain((k) => k + 1); } }} onStartedRun={onStartedRun} />;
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
export function RunPage({ r, d, err, section, back, onGone, events = null, eventsCut = false, previews = [], checks = null, work = null, checking = false, decisions = null, caps = null, base, workPage = false, onStarted, newer: arrived = false, onSeen }: {
  r: RunDetail | RunRow; d: RunDetail | null; err: string | null; section: RunSection; back: React.ReactNode; onGone: () => void;
  events?: RunEvent[] | null; eventsCut?: boolean; previews?: readonly Preview[]; checks?: RunChecks | null; work?: WorkItem | null; checking?: boolean; decisions?: RunDecisions | null;
  caps?: WorkCaps | null; base?: (s: RunSection) => string; workPage?: boolean; onStarted?: () => void; newer?: boolean; onSeen?: WorkView["onSeen"];
}) {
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
  const has: Record<RunSection, boolean> = { overview: true, promised: acc.length > 0 || !!promise || !!d?.split_note, open: open.length > 0 || items.length > 0, change: files.length > 0, cost: true, rounds: rounds.length > 0, proof: !!(d?.proof || d?.receipt), history: !!work && work.runs.length > 0, record: workPage && !!work };
  const shown: RunSection = has[section] ? section : "overview";
  const to = (s: RunSection): string => (base ? base(s) : href.run(r.source_id, r.run_id, s));
  const reason = reasonLine(r, d, acc.length, proven, holding, holdingLine(hg));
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
  const fix: FixAction = {
    can: fc.ok, whyNot: fc.why, busy: sw.busy, onFix: retry,
    note: fixNote({ can: fc.ok, whyNot: fc.why, prUrl: prNow, prDraft: r.pr_draft ?? null, prState: r.pr_state?.state ?? null, issue: !!r.issue_ref, n: fixItems }),
  };
  const canReady = !!decisions && decisions.decidable && decisions.all_fair && decisions.ready === null;
  const next: NextAction = running ? null : nextAction({ canPublish: publish.can, canFix: fix.can, findings: fixItems, holding, canReady });
  const decideOff = decisions && !decisions.decidable ? `Decisions are taken only on a run labelled TESTED. This one reads ${labelWord(decisions.display_label ?? label) || "no label"}, so the decision buttons are off.` : null;
  // A continued attempt checks the earlier lines again at the end: while none is checked yet, say so instead of an empty "0 of Y". The run detail
  // carries continued_from too, so a long run whose intake event is no longer among the events on screen still shows it. A line once checked is
  // a measured fact and is shown as measured.
  const cont = continuesOf(events, d);
  const contLine = cont && proven === 0 && (running || acc.every((a) => a.status === "waiting")) ? continuesLine(cont) : null;
  // The one calm status sentence on the header, from the item groups (never a count that mixes notes in). "Ready to merge" needs an open pull
  // request whose branch is not known to conflict.
  const prOpen = !!prNow && r.pr_state?.state !== "merged" && r.pr_state?.state !== "closed";
  const pinned = !workPage && !!work && !(work.latest.source_id === r.source_id && work.latest.run_id === r.run_id);
  const status = statusSentence({ items, running, loaded: d !== null, label, cut, allFair: !!decisions?.all_fair, mergeable: prOpen && d?.merge?.state !== false, pinned });
  const tabs: RunTab[] = [
    { key: "overview", label: "Overview", href: to("overview") },
    ...(has.open ? [{ key: "open", label: "To check", count: holding, hot: holding > 0, href: to("open") }] : []),
    ...(has.promised ? [{ key: "promised", label: "Promised", count: promise ? `${promise.lines.length}` : contLine ? null : `${proven}/${acc.length}`, hot: unmet > 0, href: to("promised") }] : []),
    ...(has.change ? [{ key: "change", label: "Change", count: files.length, href: to("change") }] : []),
    ...(has.proof ? [{ key: "proof", label: "Proof", href: to("proof") }] : []),
    ...(has.rounds ? [{ key: "rounds", label: "Rounds", count: rounds.length, href: to("rounds") }] : []),
    { key: "cost", label: "Cost and time", href: to("cost") },
    ...(has.history && work ? [{ key: "history", label: "Attempts", count: work.attempts, href: to("history") }] : []),
    ...(has.record ? [{ key: "record", label: "Signed record", href: to("record") }] : []),
  ];
  const eyebrow = [running ? "Running" : null, r.issue_ref ?? repoName(r), r.task_source, r.model].filter(Boolean).join(" · ");
  const prSafe = safeHttpsHref(r.pr_url), prNum = prNumber(r.pr_url);
  const newer = !workPage && work && !(work.latest.source_id === r.source_id && work.latest.run_id === r.run_id) ? work : null;
  const tl = stages.length > 0 || running ? <Timeline stages={timelineOf(folded, running, r.pr_url)} current={running ? now.name : null} /> : null;

  return (
    <section className="detail">
      <div className="dhead">
        <div className="dwrap">
          {back}
          <div className="eyebrow">{eyebrow}</div>
          <h2 className="h-title">{r.title_full ?? runTitle(r)}</h2>
          <div className="meta">
            {running ? <span className="chip run">{now.name}</span> : <Chip r={r} />}
            {running ? <>{typeof r.elapsed_s === "number" ? <span>{duration(r.elapsed_s)} so far</span> : null}<span title={unpricedWhy(r) ?? undefined}>{liveSpend(events)?.now.replace(/ so far\.$/, " spent").replace(/\.$/, "") ?? spentPhrase(r)}</span>{r.last_event_at ? <span>last heard from {ago(r.last_event_at)}</span> : null}</>
              : <span>{r.ended_at ? `finished ${ago(r.ended_at)}` : ago(r.started_at ?? r.last_event_at)}</span>}
            {r.pr_url && (running || !d) ? (prSafe ? <a href={prSafe} target="_blank" rel="noopener noreferrer">{r.pr_draft ? "draft pull request" : "pull request"}{prNum ? ` #${prNum}` : ""} on {hostOf(prSafe)}</a> : <span className="clip">{r.pr_draft ? "draft pull request" : "pull request"}: {r.pr_url.slice(0, 200)}</span>) : null}
            {d?.merge?.state === true && d.merge.target ? <span>merges into {d.merge.target}</span> : null}
            {d ? <span title="What built this run, from its statement">{builtBy(d)}</span> : null}
            {workPage && work ? <a href={to("history")}>{attemptsText(work.attempts)}, {workMoney(work.cost_usd_total)}</a> : null}
          </div>
          {status ? <p className="plain" role="status">{status}.</p> : null}
          {workPage && work && onSeen ? <Seen work={work} newer={arrived} onChange={onSeen} /> : null}
          {goalIdOf(r.change_id ?? d?.change_id) ? <p className="plain"><PartOfGoal changeId={r.change_id ?? d?.change_id} /></p> : null}
          {d?.asked ? (() => { const a = d.asked, lines = a.split("\n"), long = lines.length > 4 || a.length > 360, head = long && !askedOpen ? `${lines.slice(0, 4).join("\n").slice(0, 360).replace(/\s+\S*$/, "")}...` : a; // CLEAN-TITLE: the whole request, under its short title
            return <div className="card"><div className="eyebrow">What was asked</div><p className="plain" style={{ whiteSpace: "pre-wrap" }}>{head}</p>{long ? <button className="more" onClick={() => setAskedOpen((o) => !o)}>{askedOpen ? "Show less" : "Show more"}</button> : null}</div>; })() : null}
          <RunTabs tabs={tabs} active={shown} run={{ source: r.source_id, run: r.run_id, tick: r.last_seq }} />
        </div>
      </div>
      <div className="dwrap dbody">
        {err ? <div className="err">{err}</div> : null}
        {newer ? <div className="card lead" role="status"><p className="plain"><b>A newer attempt exists.</b> This page shows an earlier attempt, pinned. <a href={workHref(newer)}>Open the work and its latest attempt</a></p></div> : null}

        {shown === "overview" && running ? (
          <>
            {tl}
            <div className="grid2">
              <div className="card lead">
                <h3>What it is doing now</h3>
                <p className="plain">{now.sentence}</p>
                {events ? <Feed events={events} /> : null}
              </div>
              <div>
                <div className="card"><h3>Promised</h3>
                  {d?.split_note ? <p className="sub">{d.split_note}</p> : null}
                  <p className="plain">{contLine ?? (acc.length ? <><b>{acc.length} line{acc.length === 1 ? "" : "s"} to prove.</b> {proven ? `${proven} proven so far.` : "None is checked yet, which is normal: checking happens in Verify."}</> : promise ? <><b>{promise.lines.length} line{promise.lines.length === 1 ? "" : "s"} promised before the build.</b> {PROMISE_NOT_PROVED}</> : promiseNone ? `No promise list was written: ${promiseNone}.` : "The promise list is set before the build starts. It is not recorded yet.")}</p></div>
                <div className="card"><h3>Spend so far</h3>
                  {(() => { const live = liveSpend(events); return live ? <p className="plain"><b>{live.now}</b>{live.quote ? ` ${live.quote}` : ""}{earlierRange(work, r.run_id)}</p>
                    : <p className="plain"><b>{money(r) !== "unpriced" ? `${money(r)}.` : "No dollar price."}</b>{unpricedWhy(r) ? ` ${unpricedWhy(r)}` : ""}{earlierRange(work, r.run_id)}</p>; })()}</div>
              </div>
            </div>
            <Actions r={r} d={d} running reason={null} items={[]} why={[]} onGone={onGone} steer={<Steer source={r.source_id} run={r.run_id} events={events} />} caps={caps} sw={sw} onRetry={retry} />
          </>
        ) : null}

        {shown === "overview" && !running ? (
          <>
            <Actions r={r} d={d} running={false} reason={reason} items={items} holding={holding} why={why} onGone={onGone} openHref={to("open")} next={next} fix={fixItems > 0 ? fix : null} caps={caps} sw={sw} onRetry={retry} briefPr={prOpen && !(r.issue_ref ?? "").trim() ? safeHttpsHref(prNow) : null} />
            {d ? <DeliveryCard prUrl={prNow} prDraft={r.pr_draft ?? d.delivery?.published?.draft ?? null} prState={r.pr_state ?? null} checking={checking} delivery={d.delivery} head={r.diff_stat?.head ?? null} publish={publish} primary={next === "publish"} /> : null}
            <PreviewCard previews={previews} />
            <GitHubCard merge={d?.merge} prUrl={null} prDraft={r.pr_draft} prState={null} checking={false} />
            {tl}
            <Disclosed rest={rest} openHref={to("open")} />
          </>
        ) : null}

        {shown === "open" ? (
          <>
            {!running && labelOf(r) === "TESTED" && !decAbsent ? (
              <div className="card lead">
                <div className="verdict">{holding} thing{holding === 1 ? "" : "s"} to check.</div>
                <p className="plain">{holding === 1 ? "This is the only reason" : "These are the only reasons"} the label is not verified. Read each edit and say whether it is fair. When every item is fair you can mark the pull request ready; the signed receipt does not change.</p>
                <Decisions source={r.source_id} run={r.run_id} checks={checks?.items ?? []} initial={decisions} onAbsent={() => setDecAbsent(true)} fix={fixItems > 0 ? fix : null} primaryFix={next === "fix"} start={sw.view} />
              </div>
            ) : items.length > 0 ? (
              <div className="card lead">
                <div className="verdict">{onlyAdds(items) ? "Every edit only adds. Nothing was taken out." : `${holding} thing${holding === 1 ? "" : "s"} to check.`}</div>
                <p className="plain">{holdingLine(hg)} {holding === 1 ? "This is the only reason" : "These are the only reasons"} the label is not verified.</p>
                <ItemSections items={items} full fix={fixItems > 0 ? fix : null} decideOff={decideOff} primaryFix={next === "fix"} start={sw.view} />
                {cut ? <p className="msg">{cut} more {cut === 1 ? "item holds" : "items hold"} the label and {cut === 1 ? "is" : "are"} not listed here.</p> : null}
              </div>
            ) : null}
            {rest.length > 0 ? (
              <details className="blk">
                <summary><h4 style={{ display: "inline" }}>Notes <span>{rest.reduce((s, g) => s + g.items.length, 0)} for your information, holding nothing</span></h4></summary>
                {rest.map((g) => <Group key={g.key} g={g} open={false} />)}
              </details>
            ) : null}
          </>
        ) : null}

        {shown === "promised" && d?.split_note ? <div className="card"><p className="sub">{d.split_note}</p></div> : null}
        {shown === "promised" && promise ? (
          <div className="card">
            <h3>What it promised before the build</h3>
            <p className="sub">{promise.lines.length} line{promise.lines.length === 1 ? "" : "s"}, {promise.source === "plan" ? "from the plan Loki wrote" : "written by a model reading the task and the repository"}. {PROMISE_NOT_PROVED}</p>
            <ul className="checks">
              {promise.lines.map((l, i) => (<li key={i}><span className="st idle" /><span>{l.line} <span className="dim">{PROMISE_CHECK_WORD[l.check] ?? PROMISE_CHECK_WORD.unclassified}</span></span></li>))}
            </ul>
          </div>
        ) : null}
        {shown === "promised" && !promise ? (
          <div className="card">
            <h3>What it promised, and whether it kept it</h3>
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

        {shown === "proof" ? <><AppProof source={r.source_id} run={r.run_id} /><Proof r={r} d={d} /></> : null}

        {shown === "rounds" ? <Rounds rounds={rounds} built={d ?? r} running={running} cut={eventsCut} /> : null}

        {shown === "cost" ? <Cost r={r} d={d} folded={folded} events={events} cut={eventsCut} running={running} /> : null}

        {shown === "history" && work ? <Attempts work={work} current={r} /> : null}
        {shown === "record" && work ? <div className="card"><h3>Decisions, approvals and deploys</h3><Record ids={recordIds(work)} tick={r.last_seq} /></div> : null}
        {sw.view && shown !== "overview" && shown !== "open" ? <p className={`msg${sw.view.phase === "refused" || sw.view.phase === "exited" ? " bad" : ""}`} role="status">{sw.view.text}</p> : null}
      </div>
    </section>
  );
}

const onlyAdds = (items: readonly CheckItem[]): boolean => items.length > 0 && items.every((i) => i.diff && !i.diff.truncated && i.diff.removed === 0 && i.diff.added > 0);

function earlierRange(work: WorkItem | null, runId: string): string {
  const c = (work?.runs ?? []).filter((a) => a.run_id !== runId && a.label !== "RUNNING" && typeof a.cost_usd === "number").map((a) => a.cost_usd as number);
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

/** The lead verdict sentence for a finished run, from its label, its promised lines (unmet, and waiting: not checked) and what holds it. Only
 *  TESTED says the work is done; a label with nothing else to say reads its glossary sentence, never the bare label. */
export function leadSentence(r: RunRow, holding: number, unmet: number, waiting = 0): string {
  const v = String(verdictOf(r) ?? "").toUpperCase(), shown = String(labelOf(r) ?? "").toUpperCase().replace(/_/g, " ").trim();
  if (v === "TAMPERED") return "The receipt no longer matches what Loki signed.";
  if (v === "VERIFIED" || v === "ALREADY_SATISFIED") return v === "VERIFIED" ? "Verified. Nothing needs your eyes." : "Already done. Nothing was built.";
  if (v.startsWith("FAILED")) return "This attempt did not deliver a change Loki can stand behind.";
  if (v.startsWith("SPEC_CONFLICT") || v.startsWith("BLOCKED")) return "Loki stopped because the task contradicts itself.";
  const eyes = holding > 0 ? ` ${holding === 1 ? "One thing needs" : `${holding} things need`} your eyes.` : "";
  if (unmet > 0) return `${unmet} promise${unmet === 1 ? " was" : "s were"} not met.${eyes}`;
  if (waiting > 0) return `${waiting} promise${waiting === 1 ? " was" : "s were"} not checked, so this is not verified.${eyes}`;
  if (holding > 0) return shown === "TESTED" ? `The work is done.${eyes}` : `Not verified yet.${eyes}`;
  const g = GLOSSARY.find(([k]) => k === labelWord(shown));
  return g ? g[1].split(". ")[0]!.replace(/\.?$/, ".") : "Finished, not verified.";
}

function Actions({ r, d, running, reason, items, holding = items.length, why, onGone, openHref, steer = null, next = null, fix = null, caps = null, sw, onRetry, briefPr = null }: {
  r: RunRow; d: RunDetail | null; running: boolean; reason: string | null; items: CheckItem[]; holding?: number; why: { k: string; t: string }[]; onGone: () => void; openHref?: string; steer?: React.ReactNode;
  next?: NextAction; fix?: FixAction | null; caps?: WorkCaps | null; sw: StartWatch; onRetry: () => void;
  /** The open pull request of a brief (no issue to continue from): Start again would begin from nothing and open a second one. */
  briefPr?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [confirm, setConfirm] = useState<"delete" | "stop" | null>(null);
  useEffect(() => { setMsg(null); setConfirm(null); }, [r.source_id, r.run_id]);
  const act = async (f: () => Promise<unknown>, ok: string): Promise<void> => {
    setBusy(true);
    try { await f(); setMsg({ t: ok, bad: false }); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); } finally { setBusy(false); setConfirm(null); }
  };
  const card = cardOf(d?.question, d?.blocked_question), q = card !== null;
  const unmet = (d?.acceptance ?? []).filter((a) => a.status === "unmet").length, waiting = (d?.acceptance ?? []).filter((a) => a.status === "waiting").length;
  const v = String(verdictOf(r) ?? "").toUpperCase();
  const stopC = canDo("stop", caps), delC = canDo("delete", caps), againC = canDo(canContinue(r) ? "continue" : "again", caps, { running, issue: !!r.issue_ref });
  const again = !running && !canContinue(r) && !!((r.issue_ref ?? "").trim() || d?.asked || r.title) && v !== "VERIFIED" && v !== "ALREADY_SATISFIED" && !q && !briefPr; // an issue or a brief: the retry starts the recorded task again
  return (
    <div className={running ? "card" : "card lead"}>
      {card ? <QuestionCard card={card} source={r.source_id} run={r.run_id} />
        : running ? <><h3>Step in</h3><p className="plain">You do not have to. Stopping ends the run; usage so far is kept and any work stays on its branch.</p>{steer}</>
        : <><div className="verdict">{leadSentence(r, holding, unmet, waiting)}</div>{reason ? <p className="plain">{reason}</p> : null}</>}
      {why.length > 0 ? <div className="blk"><h4>Why this label</h4>{why.map((w, i) => <div className="find" key={i}><span className="k LIMIT">{w.k}</span><span>{w.t}</span></div>)}</div> : null}
      {items.length > 0 ? <ItemSections items={items} full={false} fix={fix} primaryFix={next === "fix"} start={null} /> : null}
      <div className="btns">
        {running ? (confirm === "stop"
          ? <><button className="btn bad" disabled={busy || !stopC.ok} title={stopC.why ?? undefined} onClick={() => void act(() => stopRun(r.source_id, r.run_id), "Stop requested.")}>Stop this run now</button><button className="btn" onClick={() => setConfirm(null)}>Keep running</button></>
          : <button className="btn" disabled={!stopC.ok} title={stopC.why ?? undefined} onClick={() => setConfirm("stop")}><Icon id="pause" />Stop</button>) : null}
        {!running && next === "ready" && openHref ? <a className="btn pri" href={openHref}>Mark the pull request ready</a> : null}
        {!running && items.length > 0 && openHref ? <a className={`btn${next === "check" ? " pri" : ""}`} href={openHref}>Check {holding === 1 ? "the one thing" : `the ${holding} things`}</a> : null}
        {canContinue(r) && !fix ? <button className={`btn${next === null ? " pri" : ""}`} disabled={busy || sw.busy || !againC.ok} title={againC.why ?? "Runs loki start on the issue again: it builds on this draft's branch, takes its open holds as the task and updates the same pull request"} onClick={onRetry}>Continue draft</button> : null}
        {briefPr && !running ? <a className="btn" href={briefPr} target="_blank" rel="noopener noreferrer">Open on GitHub</a> : null}
        {again && !fix ? <button className={`btn${next === null ? " pri" : ""}`} disabled={busy || sw.busy || !againC.ok} title={againC.why ?? (r.issue_ref ? `Runs loki start ${r.issue_ref} again in this repository` : "Starts the recorded task again in this repository")} onClick={onRetry}>Start again</button> : null}
        {!running ? (confirm === "delete"
          ? <><button className="btn bad" disabled={busy} onClick={() => void (async () => { setBusy(true); try { await deleteRun(r.source_id, r.run_id); onGone(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); setConfirm(null); } finally { setBusy(false); } })()}>Delete for good</button><button className="btn" onClick={() => setConfirm(null)}>Cancel</button></>
          : <button className="btn ghost" disabled={!delC.ok} title={delC.why ?? undefined} onClick={() => setConfirm("delete")}>Delete run</button>) : null}
      </div>
      {!r.pr_url && !running && tone(r) !== "ok" && r.issue_ref ? <p className="msg">To start this task again from a terminal, run <code className="cmd">loki start {r.issue_ref}</code> in the repository.</p> : null}
      {briefPr && !running ? <p className="msg">Start again would begin from nothing and open a second pull request, so work on this one on GitHub.</p> : null}
      {!againC.ok && (canContinue(r) || again) && !fix && !running ? <p className="msg">{againC.why}</p> : null}
      {sw.view ? <p className={`msg${sw.view.phase === "refused" || sw.view.phase === "exited" ? " bad" : ""}`} role="status">{sw.view.text}</p> : null}
      {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
    </div>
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
          {`${running ? "Spent so far" : "Total"} ${money(r) === "unpriced" ? "has no dollar price" : money(r)}${r.model ? ` on ${r.model}` : ""}.`}{unpricedWhy(r) ? ` ${unpricedWhy(r)}` : ""}
          {!c ? " Cost per stage is read from the run's events, which have not loaded." : cut ? " This run has more events than the page reads, so the stage costs may be incomplete." : ""}
        </p>
        {(() => { const sp = [...(events ?? [])].reverse().find((e) => e.type === "stage.completed" && e.stage === "implement")?.data?.["cost_split"] as { phases?: { phase: string; sessions: number; usd: number | null }[] } | undefined; // IMPLEMENT-COST: Build split by why each session ran
          return sp?.phases?.length ? <p className="sub">Build by phase: {sp.phases.map((p) => `${p.phase.replace(/_/g, " ")} ${p.usd !== null ? usd(p.usd) : "not measured"} (${p.sessions})`).join("; ")}.</p> : null; })()}
      </div>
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
    try { await f(); onChange(false); } catch (e) { if (e instanceof HttpError && e.code === "newer_attempt") onChange(true); else setBad((e as Error).message); } finally { setBusy(false); }
  };
  if (!newer && !work.ack && work.bucket !== "needs") return null;
  return (
    <div className="seen">
      {newer ? <p role="status">A newer attempt arrived while you were reading, so nothing was marked. It is the one shown now.</p> : null}
      {work.ack ? <p>Marked as seen by {work.ack.by} {ago(work.ack.at)}. A new attempt brings it back to Needs you. <button className="linkish" disabled={busy} onClick={() => void act(() => unackWork(work.id))}>Put it back</button></p>
        : work.bucket !== "needs" ? null : <><p><b>Needs you.</b> {work.waiting?.why}</p><button className="btn" disabled={busy} title="Takes it out of Needs you for everyone, until a new attempt arrives" onClick={() => void act(() => ackWork(work.id, work.latest.run_id))}>Mark as seen</button></>}
      {bad ? <p className="msg bad" role="alert">{bad}</p> : null}
    </div>
  );
}

/** One plain sentence on why the run is where it is, from the data the run carries; null when there is nothing to say. */
export function reasonLine(r: RunRow, d: RunDetail | null, total: number, proven: number, holding = 0, holdLine = ""): string | null {
  if (d?.blocked_question) return null;
  if (isRunning(r)) return runningStage(r.current_stage, d?.stages ?? []).sentence;
  const v = String(verdictOf(r) ?? "").trim();
  // A NOT PROVEN run with its items grouped names them (holdLine, lib/model.ts holdingLine) instead of a second count in other words.
  const shown = String(labelOf(r) ?? "").trim(), why = v === "NOT_PROVEN" && r.display_reason && !(holdLine && holding > 0) ? ` (${r.display_reason})` : "";
  const parts = [v ? `Loki labelled this ${labelWord(shown || v)}${why}.` : "", d?.stop_reason ?? "", total > 0 ? `${promisedText(proven, total)}.` : "", holding > 0 && v === "NOT_PROVEN" ? (holdLine || `${holding} open item${holding === 1 ? " keeps" : "s keep"} it from VERIFIED.`) : ""].filter(Boolean);
  if (v && parts.length === 1 && !why) parts.push(holdCause(shown || v, r.display_reason)); // a hold always says its cause, even when nothing else was recorded
  return parts.filter(Boolean).length ? parts.filter(Boolean).join(" ") : null;
}
