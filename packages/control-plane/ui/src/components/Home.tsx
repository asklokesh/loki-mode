// Home, the first screen: the start box, then what needs the person, what runs and what just finished. New file: no file owns the first screen.
// HomeView is pure in its props; Home asks for each list itself and shows the rows this browser saw last, marked with their age, until the answer is in.
import { useEffect, useState } from "react";
import { getMe, getQuestionState, HttpError, type QuestionState, type WorkItem } from "../api";
import { getBacklog } from "../lib/backlog";
import { inFolder, useKept, useNeeds, useWorkIndex } from "../lib/data";
import { hubGet, missingFrom, type DoctorCheck, type FirstWork, type Missing } from "../lib/pages";
import { href, questionOf, useRoute } from "../lib/router";
import { Button, CopyButton } from "./Controls";
import { NeedsView, type NeedsViewProps } from "./NeedsYou";
import { Proposals } from "./Proposals";
import { firstSentence } from "./QuestionCard";
import { StartBox } from "./StartBox";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { AsOf, Bar, proofSay, Quiet, StillReading, Time } from "./Status";
import { ListRow, ListRows } from "./Table";
import { ownerName } from "./VerifySetup";

/** The examples. One about a repository is offered only when there is one, and chooses it: with none chosen, words start a new app. */
const TRY: readonly { text: string; inRepo: boolean }[] = [
  { text: "Build a small to-do app", inRepo: false },
  { text: "Fix an open issue in one of my repositories", inRepo: true },
  { text: "Explain this repository to me", inRepo: true },
];

export interface HomeList { rows: WorkItem[] | null; asOf: number | null; error: string | null; onRetry: () => void }

function Short({ title, list, done = false }: { title: string; list: HomeList; done?: boolean }) {
  const { rows, asOf, error, onRetry } = list;
  if (rows && rows.length === 0 && !error) return null;
  return (
    <section className="lk-list" aria-label={title}>
      <div className="lk-list-head"><h2>{title}</h2><AsOf at={asOf} />{done ? null : <a href={href.view("all")}>All work</a>}</div>
      {error ? <Quiet action={<Button small kind="plain" onClick={onRetry}>Try again</Button>}>Could not refresh: {error}</Quiet> : null}
      {!rows && !error ? <><Bar w="l" /><Bar w="l" /><Bar w="l" /><StillReading what="the work list" on /></> : null}
      {rows?.length ? (
        <ListRows label={title}>
          {rows.map((w) => {
            const at = done ? w.updated_at : w.started_at ?? w.latest.started_at;
            return <ListRow key={w.id} href={href.work(w.id)} mark={<Mark state={w.state ?? (done ? "merged" : "running")} label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} />} title={firstSentence(w.title || w.issue_ref || "Untitled work", 160)}
              facts={[(w.origin_repo ?? w.folder ?? "").replace(/^github\.com\//, ""), done ? proofSay(w.proof) : ""].filter(Boolean).join(" \u00b7 ")}
              right={<>{done ? <LabelWord label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} /> : null}<Time at={at} ago={false} /></>} />;
          })}
        </ListRows>
      ) : null}
    </section>
  );
}

export interface HomeViewProps {
  needs: NeedsViewProps; running: HomeList; done: HomeList; /** every piece of work the server counts; null: not answered yet */ total: number | null;
  canStart: boolean; repos: string[]; repo?: string | null; onStarted: () => void; onMore: () => void;
  missing?: Missing | null; checkFailed?: boolean; onCheck?: () => void; /** the first piece of work the backlog proposes */ first?: FirstWork | null;
}

export function HomeView({ needs, running, done, total, canStart, repos, repo = null, onStarted, onMore, missing = null, checkFailed = false, onCheck, first = null }: HomeViewProps) {
  const [fill, setFill] = useState<{ text: string; repo?: string } | null>(null), [fix, setFix] = useState(false);
  const a = needs.a;
  const fresh = canStart && total === 0 && !!a && !needs.stale && !(a.queue ?? a.items).length && !a.odd?.length && !a.changes?.length;
  const again = onCheck ? <Button small kind="plain" onClick={onCheck}>Try again</Button> : null;
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Home">
      <div className="lk-home">
        {canStart ? <><h1 className="lk-ask">What should Loki build or fix?</h1><StartBox chips defaultRepo={repo} origins={repos} onStarted={onStarted} onMore={onMore} fill={fill} /></> : null}
        {missing ? (
          <>
            <Quiet action={missing.do ? <Button small kind="plain" aria-expanded={fix} onClick={() => setFix(!fix)}>Fix it</Button> : <a href={href.settings("hub")}>Fix it</a>}>Loki cannot run yet: {missing.say}</Quiet>
            {fix && missing.do ? (
              <div className="lk-sect">
                {missing.command ? <><p className="lk-f2">Run this in a terminal on that computer.</p><pre className="lk-code">{missing.do}</pre><CopyButton small text={missing.do} what="the command" /></> : <p className="lk-f2">{missing.do}</p>}
                {onCheck ? <Button small onClick={onCheck}>Check again</Button> : null}
              </div>
            ) : null}
          </>
        ) : checkFailed ? <Quiet action={again}>Could not check that Loki can run.</Quiet> : null}
        {fresh ? (
          <div className="lk-try">
            <p>Try one:</p>
            {TRY.filter((t) => !t.inRepo || repos.length > 0).map((t) => <button key={t.text} type="button" onClick={() => setFill({ text: t.text, repo: t.inRepo ? repos[0]! : "" })}>{t.text}</button>)}
            {first?.kind === "issue" ? <button type="button" onClick={() => setFill({ text: first.start.issue ?? first.start.words ?? first.title, repo: first.start.repo })}>{first.title}</button> : null}
            {first?.kind === "hole" ? <p><a href={href.repo(first.start.repo, "holes")}>{first.title}</a></p> : null}
          </div>
        ) : null}
        {fresh && !needs.told ? <Proposals /> : <NeedsView {...needs} />}
        <Short title="Running" list={running} />
        <Short title="Just finished" list={done} done />
      </div>
    </div>
  );
}

export function Home({ tick, repos, folders, canStart, me, onStarted, onMore }: { tick: string; repos: string[]; folders: Readonly<Record<string, string>>; canStart: boolean; me: string | null; onStarted: () => void; onMore: () => void }) {
  const route = useRoute(), repo = route.query?.["repo"] ?? null, person = route.query?.["person"] ?? null, filtered = !!(repo || person);
  const n = useNeeds(tick, { repo, person });
  const run = useWorkIndex({ state: "running", limit: 5 }, tick), fin = useWorkIndex({ state: "merged", limit: 5 }, tick);
  // a filtered list is never kept as the whole
  const keptNeeds = useKept("home.needs", filtered ? null : n.a);
  const keptRun = useKept("home.running", run.data ? run.rows : null), keptFin = useKept("home.done", fin.data ? fin.rows : null);
  const needs = filtered ? { shown: n.a, asOf: null } : keptNeeds;
  const q = questionOf(route), key = q ? `${q.source}/${q.run}` : "", [told, setTold] = useState<QuestionState | null>(null), [name, setName] = useState<string | null>(null);
  useEffect(() => { let live = true; getMe().then((v) => { if (live && v.kind !== "service") setName(v.name); }, () => undefined); return () => { live = false; }; }, []);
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
  const total = run.data?.states.all ?? null, firstRepo = total === 0 ? ownerName(repos[0] ?? "") : null;
  const [first, setFirst] = useState<FirstWork | null>(null);
  useEffect(() => {
    if (!firstRepo) return;
    let live = true;
    getBacklog(firstRepo).then((r) => { if (live) setFirst(r.first?.first ?? null); }).catch(() => { /* no proposal without an answer */ });
    return () => { live = false; };
  }, [firstRepo]);
  const named = (rows: WorkItem[] | null): WorkItem[] | null => rows && rows.map((w) => inFolder(w, w.latest.source_id, folders));
  return <HomeView
    needs={{ a: needs.shown, error: n.error, loading: n.loading, onRetry: n.retry, onDone: n.retry, onMore: n.more, told, me: me ?? name, stale: needs.asOf !== null, top: <AsOf at={needs.asOf} /> }}
    running={{ rows: named(keptRun.shown), asOf: keptRun.asOf, error: run.error, onRetry: run.retry }}
    done={{ rows: named(keptFin.shown), asOf: keptFin.asOf, error: fin.error, onRetry: fin.retry }}
    total={total} canStart={canStart} repos={repos} repo={repo} onStarted={onStarted} onMore={onMore} first={first}
    missing={missing} checkFailed={checkFailed} onCheck={() => setAgain((k) => k + 1)} />;
}
