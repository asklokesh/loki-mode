// Overview uses the same needs queue and work indexes as the detail pages. Counts never come from a page of rows.
// HomeView is pure in its props; Home asks for each list itself and shows the rows this browser saw last, marked with their age, until the answer is in.
import { useEffect, useState } from "react";
import { getMe, getQuestionState, HttpError, type Need, type PieceState, type QuestionState, type WorkIndexResponse, type WorkItem } from "../api";
import { getBacklog } from "../lib/backlog";
import { inFolder, useKept, useNeeds, useWorkIndex } from "../lib/data";
import { hubGet, missingFrom, type DoctorCheck, type FirstWork, type Missing } from "../lib/pages";
import { href, questionOf, setQuery, useRoute, withQuery } from "../lib/router";
import { Bars, Tile, Tiles } from "./Chart";
import { Icon } from "./Icon";
import { STAGES, stageIndex } from "../lib/model";
import { Button, CopyButton, IconButton, Segmented, Tabs } from "./Controls";
import { NeedsView, type NeedsViewProps } from "./NeedsYou";
import { Proposals } from "./Proposals";
import { firstSentence } from "./QuestionCard";
import { StartBox } from "./StartBox";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { AsOf, Bar, Count, proofSay, STATE_WORD, Quiet, StillReading, Time } from "./Status";
import { ListRow, ListRows } from "./Table";
import { ownerName } from "./VerifySetup";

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

export interface HomeList { rows: WorkItem[] | null; asOf: number | null; error: string | null; onRetry: () => void }

function Short({ title, list, done = false, selected }: { title: string; list: HomeList; done?: boolean; selected?: boolean }) {
  const { rows, asOf, error, onRetry } = list;
  if (rows && rows.length === 0 && !error) return selected ? <Quiet action={<Button kind="plain" small href={href.view("all")}>Browse work</Button>}>{done ? "Nothing has merged yet." : "Nothing is running."}</Quiet> : null;
  return (
    <section className="lk-list" aria-label={title}>
      {done || asOf !== null ? <div className="lk-list-head"><h2>{title}</h2><AsOf at={asOf} />{done ? <a href={href.view("delivered")}>All merged</a> : null}</div> : null}
      {error ? <Quiet action={<Button small kind="plain" onClick={onRetry}>Try again</Button>}>Could not refresh: {error}</Quiet> : null}
      {!rows && !error ? <><Bar w="l" /><Bar w="l" /><Bar w="l" /><StillReading what="the work list" on /></> : null}
      {rows?.length ? (
        <ListRows label={title}>
          {rows.map((w) => {
            const at = done ? w.updated_at : w.started_at ?? w.latest.started_at;
            const stage = STAGES[stageIndex(w.latest.current_stage, -1)];
            return <ListRow key={w.id} href={href.work(w.id)} mark={<Mark state={w.state ?? (done ? "merged" : "running")} label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} />} title={firstSentence(w.title || w.issue_ref || "Untitled work", 160)}
              facts={[(w.origin_repo ?? w.folder ?? "").replace(/^github\.com\//, ""), done ? proofSay(w.proof) : ""].filter(Boolean).join(" \u00b7 ")}
              right={<>{done ? <LabelWord label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} /> : stage ?? null}<Time at={at} ago={false} /></>} />;
          })}
        </ListRows>
      ) : null}
    </section>
  );
}

/** Use the same queue, access rules and detail address as NeedsView. A position
 *  is among the available cards, never a replacement for the Hub's count. */
function Focus({ needs, running, done, query }: Pick<HomeViewProps, "needs" | "running" | "done"> & { query: Record<string, string> }) {
  const [selected, select] = useState<string | null>(null);
  const a = needs.a;
  if (needs.error || needs.stale || query.kind) return null;
  if (!a) return <section data-focus="" aria-label="Reading your decisions" aria-busy="true"><Bar w="s" /><Bar w="l" /><Bar w="m" /></section>;
  const cards = a.queue ?? a.items;
  const key = (n: Need) => `${n.id} ${n.goal?.repo ?? ""}`.trim();
  const at = Math.max(0, cards.findIndex((n) => key(n) === selected)), card = cards[at];
  const step = (by: number) => select(key(cards[(at + by + cards.length) % cards.length]!));
  if (!card && (a.count || a.odd?.length || a.changes?.length)) return null;
  const current = !running.error && running.asOf === null ? running.rows?.[0] : null;
  const merged = !done.error && done.asOf === null ? done.rows?.[0] : null;
  const next = current || merged;
  const title = card ? firstSentence(card.about || card.title || card.why, 115) : "No decisions waiting";
  const summary = card ? card.why : next ? `${current ? "In progress" : "Recently merged"} · ${firstSentence(next.title || next.issue_ref || "Untitled work", 120)}` : "Review the work across your repositories.";
  const origin = (card ? card.repo : next?.origin_repo)?.replace(/^github\.com\//, "");
  return (
    <section data-focus="" aria-label="Current priority">
      <div className="lk-line lk-sm">
        <Icon id={card ? "pause" : "check"} tone="ac" /><span className="lk-name">{card ? "Needs you" : query.repo || query.person ? "Current filter" : "Up to date"}</span>
        {cards.length > 1 ? <div className="lk-acts">
          <span className="lk-f3">{at + 1} of {cards.length}{a.next_cursor ? " shown" : ""}</span>
          <IconButton label="Previous decision" icon="back" kind="quiet" onClick={() => step(-1)} />
          <IconButton label="Next decision" icon="right" kind="quiet" onClick={() => step(1)} />
        </div> : null}
      </div>
      <div className="lk-notes lk-long" aria-live="polite" aria-atomic="true">
        <h2>{title}</h2>
        {summary && summary !== title ? <p className="lk-text lk-f2">{summary}</p> : null}
      </div>
      <footer className="lk-line">
        {card ? <>
          <Button kind="main" onClick={() => setQuery({ ...query, flow: "needs", open: key(card), run: null })}>{card.kind === "question" ? "Review question" : "Review details"} <Icon id="right" /></Button>
          {card.link?.startsWith("#work/") || card.link?.startsWith("#goal/") ? <Button kind="plain" href={card.link} icon="work">View work</Button> : null}
        </> : <Button kind="main" href={next ? href.work(next.id) : href.view("all")}>{current ? "Follow work" : merged ? "Review result" : "Browse work"} <Icon id="right" /></Button>}
        {origin ? <span className="lk-line lk-sm lk-f3 lk-long"><Icon id="repo" />{origin}</span> : null}
        <span className="lk-sm lk-f3"><Time at={card ? card.at : next?.updated_at} /></span>
      </footer>
    </section>
  );
}

function Pipeline({ index, running }: Pick<HomeViewProps, "index" | "running">) {
  const counts = index?.states;
  const paths = { queued: "queued", running: "running", waiting: "needs", ready: "ready", merged: "delivered", closed: "history" } as const;
  if (!counts || !counts.all || running.error) return null;
  const items = (Object.keys(paths) as PieceState[]).map((s) => ({
    key: s, label: STATE_WORD[s], n: counts[s], text: counts[s].toLocaleString(), rows: href.state(paths[s]),
  }));
  const repos = index?.facets?.repos;
  return (
    <aside className="lk-rail lk-blocks" aria-label="Work across the Hub">
      <section className="lk-block">
        <div className="lk-line"><h2 className="lk-grow">Pipeline</h2><Button kind="plain" small href={href.montrics()}>Insights <Icon id="ext" /></Button></div>
        <Bars items={items} aria="Work by state" onOpen={(path) => { location.hash = path; }} />
      </section>
      {repos?.length ? <section className="lk-block">
        <div className="lk-line"><h2 className="lk-grow">Repositories</h2><Button kind="plain" small href={href.hub("repos")}>Browse <Icon id="ext" /></Button></div>
        <ListRows label="Work by repository">{repos.slice(0, 5).map(({ value, n }) => <ListRow key={value} href={href.state("all", { repo: value })} icon="repo" title={value.replace(/^github\.com\//, "")} right={<><Count n={n} /> <Icon id="right" /></>} />)}</ListRows>
      </section> : null}
      <section className="lk-block">
        <h2>Delivery</h2>
        <a className="lk-line" href={href.hub("deploys")}><Icon id="ship" />View live deployments <Icon id="right" /></a>
        <a className="lk-line" href={href.hub("checks")}><Icon id="pr" />Review pull request checks <Icon id="right" /></a>
      </section>
    </aside>
  );
}

export interface HomeViewProps {
  index?: WorkIndexResponse | null;
  needs: NeedsViewProps; running: HomeList; done: HomeList; /** every piece of work the server counts; null: not answered yet */ total: number | null;
  canStart: boolean; repos: string[]; repo?: string | null; onStarted: () => void; onMore: () => void;
  missing?: Missing | null; checkFailed?: boolean; onCheck?: () => void; /** the first piece of work the backlog proposes */ first?: FirstWork | null;
}

export function HomeView({ index, needs, running, done, total, canStart, repos, repo = null, onStarted, onMore, missing = null, checkFailed = false, onCheck, first = null }: HomeViewProps) {
  const [fill, setFill] = useState<{ text: string; repo?: string } | null>(null), [fix, setFix] = useState(false);
  const a = needs.a;
  const fresh = canStart && total === 0 && !!a && !needs.stale && !needs.error && !running.error && !done.error && !a.count && !(a.queue ?? a.items).length && !a.odd?.length && !a.changes?.length;
  const again = onCheck ? <Button small kind="plain" onClick={onCheck}>Try again</Button> : null;
  const query = useRoute().query ?? {}, metrics = query.layout === "metrics";
  const flow = query.open || query.run || query.kind || query.person || query.repo ? "needs" : query.flow ?? "recent";
  const tab = (id: string, label: string, count?: number) => ({
    id, label, count, href: withQuery(href.home(), { layout: query.layout, flow: id === "recent" ? null : id }),
  });
  const counts = running.error ? null : index?.states;
  const owed = a && !needs.error && !needs.stale ? a.count ?? a.total : undefined;
  const tabs = [tab("recent", "Recent"), tab("running", "In progress", counts?.running), tab("needs", "Needs you", owed), tab("merged", "Merged", counts?.merged)];
  const recent = flow === "recent" || !tabs.some((t) => t.id === flow);
  const composer = fresh || query.compose === "1";
  const toggle = () => setQuery({ ...query, compose: composer ? null : "1" });
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Home">
      <div className="lk-home" data-overview="">
        <header className="lk-head">
          <h1>Overview</h1>
          <div className="lk-acts">
            {counts?.all ? <Segmented label="Overview layout" value={metrics ? "metrics" : "focus"} options={[{ value: "focus", label: "Focus" }, { value: "metrics", label: "Metrics" }]} onChange={(layout) => setQuery({ ...query, layout: layout === "focus" ? null : layout })} /> : null}
            {canStart && !fresh ? <Button kind={composer ? "quiet" : "main"} icon={composer ? "x" : "plus"} onClick={toggle} aria-expanded={composer}>{composer ? "Close" : "Create"}</Button> : null}
          </div>
        </header>
        {fresh && !query.repo && !query.person ? <StoreSample repos={repos} /> : null}
        {canStart ? <div hidden={!composer}>
          <div className="lk-blocks">
            <h2 className="lk-ask">What should Loki build or fix?</h2>
            <StartBox chips defaultRepo={repo} origins={repos} onStarted={onStarted} onMore={onMore} fill={fill} />
          </div>
        </div> : null}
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
        {metrics && counts?.all ? <Tiles>
          <Tile label="All work" value={counts.all} href={href.view("all")} />
          <Tile label="In progress" value={counts.running} href={href.view("running")} />
          <Tile label={query.person || query.repo ? "Needs you, filtered" : "Needs you"} value={owed} state={owed != null ? "value" : needs.error ? "error" : "loading"} href={withQuery(href.home(), { ...query, flow: "needs" })} />
          <Tile label="Merged" value={counts.merged} href={href.view("delivered")} />
        </Tiles> : null}
        {fresh && !needs.told ? <Proposals /> : (
          <div className="lk-split">
            <div className="lk-blocks">
              {!metrics || !counts?.all ? <Focus needs={needs} running={running} done={done} query={query} /> : null}
              <section className="lk-block" aria-label="Workstream">
                <div>
                  <div className="lk-line"><h2 className="lk-grow">Workstream</h2><Button kind="plain" small href={href.view("all")}>All work <Icon id="ext" /></Button></div>
                  <Tabs current={recent ? "recent" : flow} tabs={tabs} label="Workstream filters" inPage />
                </div>
                {recent || flow === "running" ? <Short title="Running" list={running} selected={!recent} /> : null}
                {recent || flow === "needs" ? <NeedsView {...needs} /> : null}
                {recent || flow === "merged" ? <Short title="Just finished" list={done} done selected={!recent} /> : null}
              </section>
            </div>
            <Pipeline index={index} running={running} />
          </div>
        )}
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
  return <HomeView index={run.data}
    needs={{ a: needs.shown, error: n.error, loading: n.loading, onRetry: n.retry, onDone: n.retry, onMore: n.more, told, me: me ?? name, stale: needs.asOf !== null, top: <AsOf at={needs.asOf} /> }}
    running={{ rows: named(keptRun.shown), asOf: keptRun.asOf, error: run.error, onRetry: run.retry }}
    done={{ rows: named(keptFin.shown), asOf: keptFin.asOf, error: fin.error, onRetry: fin.retry }}
    total={total} canStart={canStart} repos={repos} repo={repo} onStarted={onStarted} onMore={onMore} first={first}
    missing={missing} checkFailed={checkFailed} onCheck={() => setAgain((k) => k + 1)} />;
}
