// Overview uses the same needs queue and work indexes as the detail pages. Counts never come from a page of rows.
// HomeView is pure in its props; Home asks for each list itself and shows the rows this browser saw last, marked with their age, until the answer is in.
import { useEffect, useRef, useState } from "react";
import { authToken, base, getMe, getQuestionState, HttpError, type Need, type PieceState, type QuestionState, type WorkIndexResponse, type WorkItem } from "../api";
import { getBacklog } from "../lib/backlog";
import { inFolder, useKept, useNeeds, useWorkIndex } from "../lib/data";
import { hubGet, missingFrom, type DoctorCheck, type FirstWork, type Missing } from "../lib/pages";
import { href, questionOf, setQuery, useRoute, withQuery } from "../lib/router";
import { Bars, Tile, Tiles } from "./Chart";
import { Icon } from "./Icon";
import { STAGES, stageIndex } from "../lib/model";
import { Button, CopyButton, Segmented, Tabs } from "./Controls";
import { NeedsView, type NeedsViewProps } from "./NeedsYou";
import { Proposals } from "./Proposals";
import { firstSentence } from "./QuestionCard";
import { StartBox } from "./StartBox";
import { LabelWord } from "./LabelWord";
import { Mark } from "./Mark";
import { AsOf, Bar, Count, proofSay, STATE_WORD, Quiet, StillReading, Time } from "./Status";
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

export interface HomeList { rows: WorkItem[] | null; asOf: number | null; error: string | null; onRetry: () => void }

function resultHref(work: WorkItem): string | null {
  const attempt = work.shown ?? (work.attempts === 1 ? work.latest : null);
  return attempt ? href.run(attempt.source_id, attempt.run_id) : null;
}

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
            return <ListRow key={w.id} href={(done && resultHref(w)) || href.work(w.id)} mark={<Mark state={w.state ?? (done ? "merged" : "running")} label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} />} title={firstSentence(w.title || w.issue_ref || "Untitled work", 160)}
              facts={[(w.origin_repo ?? w.folder ?? "").replace(/^github\.com\//, ""), done ? proofSay(w.proof) : ""].filter(Boolean).join(" \u00b7 ")}
              right={<>{done ? <LabelWord label={w.proof?.label} proven={w.proof?.proven} total={w.proof?.total} /> : stage ?? null}<Time at={at} ago={false} /></>} />;
          })}
        </ListRows>
      ) : null}
    </section>
  );
}

/** The first available decision follows the server's priority order. */
function Focus({ needs, running, done, query }: Pick<HomeViewProps, "needs" | "running" | "done"> & { query: Record<string, string> }) {
  const a = needs.a;
  if (needs.error || needs.stale || query.kind || query.open || query.run) return null;
  if (!a) return <section data-focus="" aria-label="Reading priorities" aria-busy="true"><Bar w="s" /><Bar w="l" /><Bar w="m" /></section>;
  const card = (a.queue ?? a.items)[0], waiting = a.count ?? a.total, stopped = a.groups?.stopped;
  const current = !running.error && running.asOf === null ? running.rows?.[0] : null;
  const merged = !done.error && done.asOf === null ? done.rows?.[0] : null;
  const next = current ?? merged;
  const review = !current && merged ? resultHref(merged) : null;
  const showNeeds = (n?: Need) => setQuery({ ...query, flow: "needs", open: n ? `${n.id} ${n.goal?.repo ?? ""}`.trim() : null, run: null });
  return (
    <section data-focus="" data-needs-summary="" aria-label="Next action">
      <div className="lk-notes lk-long">
        <h2>{card ? firstSentence(card.about || card.title || card.why, 115) : waiting ? "Review the decision queue" : next ? firstSentence(next.title || next.issue_ref || "Untitled work", 120) : "No decisions waiting"}</h2>
        {card ? <p className="lk-text lk-f2">{card.why}</p> : next && !waiting ? <p className="lk-f2">{current ? "In progress" : "Recently merged"}</p> : null}
      </div>
      <footer className="lk-line">
        {card || waiting ? <Button kind="main" onClick={() => showNeeds(card)}>{card?.kind === "question" ? "Review question" : card ? "Review details" : "Open decisions"} <Icon id="right" /></Button>
          : <Button kind="main" href={review ?? (next ? href.work(next.id) : href.view("all"))}>{current ? "Follow work" : review ? "Review result" : merged ? "Open work" : "Browse work"} <Icon id="right" /></Button>}
        {stopped ? <Button kind="plain" onClick={() => setQuery({ ...query, flow: "needs", kind: "stopped", open: null, run: null })}>Review stopped work ({stopped})</Button> : null}
        {card ? <span className="lk-sm lk-f3"><Time at={card.at} /></span> : null}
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

export function HomeView({ index, needs, running, done, total, canStart, repos, repo = null, onStarted, onMore, missing = null, checkFailed = false, onCheck, first }: HomeViewProps) {
  const [fill, setFill] = useState<{ text: string; repo?: string } | null>(null), [fix, setFix] = useState(false);
  const token = authToken(), hub = base();
  const [choice, setChoice] = useState<{ repo: string; token: string | null; hub: string }>();
  const [proposalRead, setProposalRead] = useState<{ repo: string; token: string | null; hub: string; address: string;
    turn: number; work: FirstWork | "unavailable" | null }>();
  const [proposalTurn, setProposalTurn] = useState(0);
  const composerHeading = useRef<HTMLHeadingElement>(null);
  const overviewHeading = useRef<HTMLHeadingElement>(null);
  const a = needs.a;
  const noWork = total === 0 && !running.error && running.asOf === null;
  const empty = noWork && !!a && !needs.stale && !needs.error && !done.error && done.asOf === null && !!done.rows &&
    !(a.count ?? a.total) && !(a.queue ?? a.items).length && !a.odd?.length && !a.changes?.length;
  const fresh = canStart && empty;
  const again = onCheck ? <Button small kind="plain" onClick={onCheck}>Try again</Button> : null;
  const query = useRoute().query ?? {}, metrics = query.layout === "metrics";
  const address = globalThis.location?.hash ?? "";
  const flow = query.open || query.run || query.kind || query.person || query.repo ? "needs" : query.flow ?? "recent";
  const tab = (id: string, label: string, count?: number) => ({
    id, label, count, href: withQuery(href.home(), { layout: query.layout, flow: id === "recent" ? null : id }),
  });
  const counts = running.error ? null : index?.states;
  const owed = a && !needs.error && !needs.stale ? a.count ?? a.total : undefined;
  const tabs = [tab("recent", "Recent"), tab("running", "In progress", counts?.running), tab("needs", "Needs you", owed), tab("merged", "Merged", counts?.merged)];
  const recent = flow === "recent" || !tabs.some((t) => t.id === flow);
  const firstCheck = query["first-check"];
  const showFirstCheck = recent && (firstCheck === "1" || (noWork && firstCheck !== "0"));
  const composer = query.compose === "1" || (fresh && !missing);
  const offeredRepos = [...new Set(repos.filter(name => firstRepoName.test(name)))];
  const chosen = choice?.token === token && choice.hub === hub ? choice.repo : undefined;
  const selected = repo ?? (chosen ?? (offeredRepos.length === 1 ? offeredRepos[0] : undefined));
  const firstRepo = selected && offeredRepos.includes(selected) ? selected : undefined;
  const slug = firstRepo ? firstRepoSlug(firstRepo) : undefined;
  // The backlog projection is keyed by slug. A host-qualified Checks link
  // can still be opened when an offer cannot be safely attached to that slug.
  const offerRepo = firstRepo && slug && (firstRepo === slug || firstRepo === `github.com/${slug}`) &&
    offeredRepos.filter(name => firstRepoSlug(name).toLowerCase() === slug.toLowerCase()).length === 1 ? firstRepo : undefined;
  const readOffer = fresh && recent && !missing && !checkFailed && first === undefined ? offerRepo : undefined;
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
  const toggle = () => setQuery({ ...query, compose: composer ? null : "1" });
  return (
    <div className="lk-scroll" tabIndex={0} aria-label="Home">
      <div className="lk-home" data-overview="">
        <header className="lk-head">
          <h1 ref={overviewHeading} tabIndex={-1}>Overview</h1>
          <div className="lk-acts">
            {counts?.all ? <Segmented label="Overview layout" value={metrics ? "metrics" : "focus"} options={[{ value: "focus", label: "Focus" }, { value: "metrics", label: "Metrics" }]} onChange={(layout) => setQuery({ ...query, layout: layout === "focus" ? null : layout })} /> : null}
            {canStart && !fresh ? <Button kind={composer ? "quiet" : "main"} icon={composer ? "x" : "plus"} onClick={toggle} aria-expanded={composer}>{composer ? "Close" : "Create"}</Button> : null}
          </div>
        </header>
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
        {showFirstCheck ? <section data-focus="" aria-labelledby="home-first-check">
          <div className="lk-notes lk-long">
            <h2 id="home-first-check">Find your first verification result</h2>
            <p>Open a repository’s Checks to review evidence for the exact pull request revision or see what is needed to run a check. Opening Checks is read-only.</p>
            {!repo && offeredRepos.length > 1 ? <label className="lk-field">Repository for the first check
              <select className="lk-in" value={firstRepo ?? ""} onChange={e => {
                setChoice({ repo: e.target.value, token, hub });
                setProposalTurn(n => n + 1);
              }}>
                <option value="">Choose a repository</option>
                {offeredRepos.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            </label> : null}
          </div>
          <footer className="lk-line">
            {firstRepo ? <Button kind="main" href={href.repo(firstRepo, "checks")}>Open repository checks</Button> :
              offeredRepos.length > 1 && !repo ? null : <Button kind="main" href={href.hub("repos")}>Browse repositories</Button>}
            {firstRepo ? <span className="lk-long">{firstRepo}</span> : null}
            {firstCheck === "1" ? <Button kind="plain" onClick={() => {
              overviewHeading.current?.focus();
              setQuery({ ...query, "first-check": "0" });
            }}>Dismiss first-check guide</Button> : null}
          </footer>
        </section> : null}
        {fresh && recent && !missing ? (
          <section data-focus="" aria-labelledby="home-first-work">
            <div className="lk-notes lk-long">
              <h2 id="home-first-work">{useFirst ? useFirst.title : "Find your first task"}</h2>
              {useFirst ? <p className="lk-text lk-f2">{firstRepo}. {useFirst.why}</p> : null}
              {readOffer && proposal === undefined ? <p role="status">Reading the repository’s suggested task.</p> :
                readOffer && proposal === "unavailable" ? <p role="status">A task suggestion could not be confirmed. You can still review the repository.</p> : null}
            </div>
            <footer className="lk-line">
              {useFirst?.kind === "issue" && firstRepo ? (
                <Button kind="main" onClick={() => {
                  setFill({ text: useFirst.ref, repo: firstRepo });
                  composerHeading.current?.focus();
                }}>Prepare {useFirst.ref}</Button>
              ) : useFirst?.kind === "hole" && firstRepo ? (
                <Button kind="main" href={href.repo(firstRepo, "holes")}>Review proposed fixes</Button>
              ) : firstRepo ? (
                <Button kind="main" href={href.repo(firstRepo, "issues")}>Review issues in {firstRepo}</Button>
              ) : (
                <Button kind="main" href={href.hub("repos")}>Browse repositories</Button>
              )}
              {readOffer && previous?.work === "unavailable" ?
                <Button small busy={proposal === undefined} onClick={() => setProposalTurn(n => n + 1)}>Retry task suggestion</Button> : null}
            </footer>
          </section>
        ) : null}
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
        {fresh && !query.repo && !query.person ? <StoreSample repos={repos} /> : null}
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
                {recent || flow === "needs" ? <NeedsView {...needs} /> : null}
                {recent || flow === "running" ? <Short title="Running" list={running} selected={!recent} /> : null}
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
  const total = run.data?.states.all ?? null;
  const named = (rows: WorkItem[] | null): WorkItem[] | null => rows && rows.map((w) => inFolder(w, w.latest.source_id, folders));
  return <HomeView index={run.data}
    needs={{ a: needs.shown, error: n.error, loading: n.loading, onRetry: n.retry, onDone: n.retry, onMore: n.more, told, me: me ?? name, stale: needs.asOf !== null, top: <AsOf at={needs.asOf} /> }}
    running={{ rows: run.denied ? null : named(keptRun.shown), asOf: run.denied ? null : keptRun.asOf, error: run.error, onRetry: run.retry }}
    done={{ rows: fin.denied ? null : named(keptFin.shown), asOf: fin.denied ? null : keptFin.asOf, error: fin.error, onRetry: fin.retry }}
    total={total} canStart={canStart} repos={repos} repo={repo} onStarted={onStarted} onMore={onMore}
    missing={missing} checkFailed={checkFailed} onCheck={() => setAgain((k) => k + 1)} />;
}
