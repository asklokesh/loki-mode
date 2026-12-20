// The whole UI: load the runs once, pick the pane from the address, draw it inside the shell. "Search or do anything" opens on K and Cmd or Ctrl K.
import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, Loading, RepoUnknown, Shell } from "./components/Shell";
import { WorkList } from "./components/WorkList";
import { WorkDetail, WorkPage } from "./components/WorkDetail";
import { NewWork } from "./components/NewWork";
import { Spend } from "./components/Spend";
import { Causes } from "./components/Causes";
import { Settings } from "./components/Settings";
import { ChangesArea, ChangesEmpty, Overview, type ListState } from "./components/Changes";
import { Org } from "./components/Org";
import { Palette, paletteActions } from "./components/Palette";
import { Checks } from "./components/Checks";
import { Goals } from "./components/Goals";
import { VerifySetup } from "./components/VerifySetup";
import { Repo, RepoView, type RepoData } from "./components/Repo";
import { Runners } from "./components/Runners";
import { GetStarted } from "./components/GetStarted";
import { Connect } from "./components/Connect";
import { Real } from "./components/Real";
import { getKnowledge, getService, getWork, notServed, type RunRow, type WorkCounts, type WorkItem } from "./api";
import { inFolder, repoList, useData, readGoals, useGoals, usePrState, useRedChecks, useRepoKnown, useSeen, useTableLabels, useTenancy, useTheme } from "./lib/data";
import { bucket, bucketByLatest, countsWithGoals, goalInRepo, heldByGoal, isRunning, releaseLine, repoName, runKey, TITLES, VIEWS, workCountsSeen, workInRepo, type GoalRow, type View } from "./lib/model";
import { href, parse, useRoute } from "./lib/router";

const PAGE = 100;
type ListView = "needs" | "running" | "delivered" | "all";
const isListView = (v: View): v is ListView => v in VIEWS;

/** The sidebar counts from GET /v1/work (one per piece of work) when this service serves it; null otherwise, and the caller counts the runs it loaded.
 *  They are counted the way the list picks its rows: the same repository filter (a full name asked of the server, a short name matched here) and
 *  "Mark as seen" applied, so a count and the list under it always agree. */
function useWorkCounts(tick: number, repo: string | null, seen: ReadonlySet<string>, folders: Readonly<Record<string, string>>, goals?: readonly GoalRow[]): WorkCounts | null {
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const served = useRef(true);
  useEffect(() => {
    if (!served.current) { setItems(null); return; }
    let alive = true;
    getWork({ bucket: "all", repo: repo && repo.includes("/") ? repo : null })
      .then((w) => { if (alive) setItems(repo && !repo.includes("/") ? w.work.filter((i) => workInRepo(inFolder(i, i.latest.source_id, folders), repo)) : w.work); })
      .catch((e: unknown) => { if (notServed(e)) served.current = false; if (alive) setItems(null); });
    return () => { alive = false; };
  }, [tick, repo]); // eslint-disable-line react-hooks/exhaustive-deps -- folders arrive with the tick
  return useMemo(() => (items ? workCountsSeen(items, seen, goals) : null), [items, seen, goals]);
}

/** The page of a folder whose runs name no GitHub repository: the same page a repository has, from the work made in that folder. The server's own
 *  repository filter goes by owner/name, so the pieces are picked here. */
function FolderRepo({ name, folders, tick, onShowWork, onHandIn }: { name: string; folders: Readonly<Record<string, string>>; tick: number; onShowWork: (r: string) => void; onHandIn: (r: string) => void }) {
  const [d, setD] = useState<RepoData>({ work: null, workErr: null, workMissing: false, know: null, knowErr: null });
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getWork({ bucket: "all" }).then((w) => put({ work: w.work.map((i) => inFolder(i, i.latest.source_id, folders)).filter((i) => repoName(i) === name), workErr: null, workMissing: false }))
      .catch((e: unknown) => put({ work: null, workErr: (e as Error).message, workMissing: notServed(e) }));
    getKnowledge(name).then((know) => put({ know, knowErr: null })).catch((e: unknown) => put({ know: null, knowErr: (e as Error).message }));
    return () => { alive = false; };
  }, [name, tick]); // eslint-disable-line react-hooks/exhaustive-deps -- folders arrive with the tick
  return <RepoView name={name} d={d} onShowWork={onShowWork} onHandIn={onHandIn}
    issues={<div className="card"><h3>Open issues</h3><p className="plain">Loki recorded no GitHub repository for this folder, so it has no issues to list.</p></div>} />;
}

export function App() {
  const d = useData();
  const prs = usePrState(d.tick);
  const route = useRoute();
  const [seen, markSeen] = useSeen();
  const [theme, toggleTheme] = useTheme();
  const tenancy = useTenancy();
  // E3: the newer-release line in the sidebar; read once at load and hourly (the server answers from its update-check cache, never waiting on the registry)
  const [release, setRelease] = useState<string | null>(null);
  useEffect(() => {
    let live = true, retried = false, again: ReturnType<typeof setTimeout> | undefined;
    // a server whose cache was cold answers null while its registry read runs: ask once more shortly after
    const read = (): void => { getService().then((s) => { if (!live) return; setRelease(releaseLine(s)); if (!s.latest_version && !retried) { retried = true; again = setTimeout(read, 15_000); } }, () => undefined); };
    read(); const t = setInterval(read, 3_600_000);
    return () => { live = false; clearInterval(t); if (again) clearTimeout(again); };
  }, []);
  const [chg, setChg] = useState<ListState>({ status: "", repo: "", q: "", cursors: [null] });
  const [navOpen, setNavOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newRepo, setNewRepo] = useState<string | null>(null); // a repository page's "Hand in work" names its repository for the dialog
  const [palOpen, setPalOpen] = useState(false);
  const [repo, setRepo] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [last, setLast] = useState<ListView>(() => (route.run || route.work ? "all" : isListView(route.view) ? route.view : "needs")); // the list a run was opened from, for the back link
  useEffect(() => { if (!route.run && !route.work && !route.hub && isListView(route.view)) setLast(route.view); setShown(PAGE); setNavOpen(false); }, [route.view, route.run, route.work, route.hub, repo]);
  const lastRef = useRef(last); lastRef.current = last;
  const rowAt = useRef(-1); // the row j or k last stepped to
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      // Cmd or Ctrl K opens the palette from anywhere, even a text box; a plain capital K (Shift K) when not typing. Lower-case k still steps up the list.
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey && !document.querySelector("dialog[open]")) { e.preventDefault(); setPalOpen(true); return; }
      if (e.key === "K" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && !document.querySelector("dialog[open]")) { e.preventDefault(); setPalOpen(true); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName) || document.querySelector("dialog[open]")) return;
      if (e.key === "n") { e.preventDefault(); setNewOpen(true); return; }
      // j and k (or the arrows) step through the rows on screen; a digit opens that section of the open run; Escape goes back to the list.
      const at = parse(location.hash), cur = at.run ?? at.work ?? at.change ?? (at.view === "org" ? at.org : null);
      if (e.key === "j" || e.key === "k" || e.key === "ArrowDown" || e.key === "ArrowUp") {
        const links = [...document.querySelectorAll<HTMLAnchorElement>(".list a.row")];
        if (links.length === 0) return;
        // Two rows can share an address (two pieces of work of one change): the step starts from the row last stepped to and passes over rows of the same address.
        const on = (a: HTMLAnchorElement | undefined): boolean => a?.getAttribute("aria-current") === "true" || (!!a && a === document.activeElement), to = (a: HTMLAnchorElement): string => a.getAttribute("href")!;
        const i = on(links[rowAt.current]) ? rowAt.current : links.findIndex(on), by = e.key === "j" || e.key === "ArrowDown" ? 1 : -1;
        let n = i < 0 ? 0 : i + by;
        while (i >= 0 && links[n] && to(links[n]!) === to(links[i]!)) n += by;
        e.preventDefault();
        if (links[n]) {
          rowAt.current = n; links[n]!.scrollIntoView({ block: "nearest" });
          // Beside pieces of work a goal row opens a page of its own, so stepping onto it only moves focus (Enter opens it); the next step goes on to the first piece of work.
          if (links[n]!.hasAttribute("data-goal") && at.hub !== "goals") links[n]!.focus({ preventScroll: true }); else { location.hash = to(links[n]!); }
        }
      } else if (cur && /^[1-9]$/.test(e.key)) {
        const tab = document.querySelectorAll<HTMLAnchorElement>(".tabs:not(.views) a")[Number(e.key) - 1];
        if (tab) { e.preventDefault(); location.hash = tab.getAttribute("href")!; }
      } else if (cur && e.key === "Escape" && at.change) { e.preventDefault(); location.hash = href.view("changes"); }
      else if (cur && e.key === "Escape" && (at.run || at.work)) { e.preventDefault(); location.hash = href.view(lastRef.current); }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const inRepo = (r: RunRow): boolean => !repo || repoName(r) === repo || repoName(r).endsWith(`/${repo}`);
  const scoped = useMemo(() => d.runs.filter(inRepo), [d.runs, repo]); // eslint-disable-line react-hooks/exhaustive-deps
  // Every run takes the bucket of its piece of work's latest attempt (an older server's list; GET /v1/work buckets the same way on the server).
  const bucketed = useMemo(() => { const m = bucketByLatest(scoped, (r) => bucket(r, d.blocked, seen, prs)); return scoped.map((r) => ({ r, b: m.get(runKey(r)) ?? bucket(r, d.blocked, seen, prs) })); }, [scoped, d.blocked, seen, prs]);
  // Goals that wait on a person join Needs you: counted here and listed first there. They are read apart (lib/data.ts useGoals) and never held up for.
  // A goal waiting on a question stands for its own part runs, so those are left out of Needs you (one rule, heldByGoal, for the count and both lists).
  const allGoals = useGoals(d.tick).data?.programs;
  // Leaving a goal's page is when an answer may have just been sent: read again at once, so Needs you never says a question waits that was answered.
  const wasGoal = useRef(false);
  useEffect(() => { const on = route.hub === "goals" && !!route.goal; if (wasGoal.current && !on) readGoals(true); wasGoal.current = on; }, [route.hub, route.goal]);
  const goals = useMemo(() => (repo && allGoals ? allGoals.filter((g) => goalInRepo(g, repo)) : allGoals), [allGoals, repo]); // a repository filter narrows goals too
  const runCounts = useMemo(() => {
    const own = bucketed.filter((x) => !(x.b === "needs" && heldByGoal(x.r.change_id, goals)));
    return { needs: own.filter((x) => x.b === "needs").length, running: bucketed.filter((x) => x.b === "running").length, delivered: bucketed.filter((x) => x.b === "delivered").length, all: bucketed.length };
  }, [bucketed, goals]);
  const workCounts = useWorkCounts(d.tick, repo, seen, d.folders, goals);
  const counts: Record<string, number> = countsWithGoals(workCounts ? { ...workCounts } : runCounts, goals);
  const repos = d.repos;
  const red = useRedChecks(repos, d.tick);
  const repoKnown = useRepoKnown(route.hub === "repo" ? route.repo ?? null : null, repos, d.loading);
  const fresh = !d.loading && !d.error && d.runs.length === 0; // nothing has ever run: one sentence and one first step, not empty lists
  useTableLabels();

  const view = route.view;
  const listView: ListView = route.run || route.work || !isListView(view) ? last : view;
  const rows = bucketed.filter((x) => (listView === "all" || x.b === listView) && !(listView === "needs" && heldByGoal(x.r.change_id, goals))).map((x) => x.r);
  const sel = route.run ? `${route.run.source}/${route.run.run}` : null;
  const selRow = sel ? d.runs.find((r) => runKey(r) === sel) ?? null : null;
  const finished = useMemo(() => d.runs.filter((r) => !isRunning(r)).length, [d.runs]);
  const orgOn = tenancy.on && view === "org"; // tenancy off: #org is not a page, the list shows instead
  const hub = route.hub ?? null;
  const isPage = !!hub || view === "spend" || view === "setup" || view === "causes" || view === "overview" || orgOn;
  const [title, sub] = VIEWS[listView];

  let main;
  const showWork = (r: string): void => { setRepo(r); location.hash = href.view("all"); };
  const handIn = (r: string): void => { setNewRepo(r); setNewOpen(true); };
  if (hub === "repo" && repoKnown === null) main = <div className="body"><section className="page"><div className="dwrap"><Loading what="Looking for this repository" /></div></section></div>;
  // Turning the check on needs no earlier run, so its card stays for a repository named owner/name.
  else if (hub === "repo" && !repoKnown) main = <div className="body"><RepoUnknown onHandIn={() => handIn(route.repo ?? "")}>{route.repo?.includes("/") ? <VerifySetup repo={route.repo} /> : null}</RepoUnknown></div>;
  else if (hub === "repo" && repos.includes(route.repo ?? "") && Object.values(d.folders).includes(route.repo ?? "")) main = <div className="body"><FolderRepo key={route.repo} name={route.repo!} folders={d.folders} tick={d.tick} onShowWork={showWork} onHandIn={handIn} /></div>;
  else if (hub === "repo") main = <div className="body"><Repo name={route.repo ?? ""} onShowWork={showWork} tick={d.tick} onHandIn={handIn} /></div>;
  else if (hub === "runners") main = <div className="body"><Runners tick={d.tick} /></div>;
  else if (hub === "get-started") main = <div className="body"><GetStarted onNew={() => setNewOpen(true)} onSearch={() => setPalOpen(true)} tick={d.tick} firstRepo={repos.find((r) => r.includes("/")) ?? repos[0] ?? null} /></div>;
  else if (hub === "connect") main = <div className="body"><Connect /></div>;
  else if (hub === "real") main = <div className="body"><Real /></div>;
  else if (hub === "goals") main = <div className="body"><Goals tick={d.tick} id={route.goal ?? null} /></div>;
  else if (hub === "checks") main = <div className="body"><Checks tick={d.tick} /></div>;
  else if (d.error && d.runs.length === 0) main = <div className="body"><section className="page"><div className="dwrap"><div className="err" role="alert">{d.error}</div><div className="btns"><button className="btn" onClick={d.reload}>Try again</button></div></div></section></div>;
  else if (view === "spend") main = <div className="body"><Spend runs={d.runs} tick={d.tick} prs={prs} /></div>;
  else if (view === "causes") main = <div className="body"><Causes repo={repo} finished={d.runs.filter((r) => !isRunning(r)).length} /></div>;
  else if (view === "setup") main = <div className="body"><Settings repos={repos} tick={d.tick} /></div>;
  else if ((view === "overview" || (view === "changes" && !route.change)) && fresh) main = <div className="body"><ChangesEmpty /></div>;
  else if (view === "overview") main = <div className="body"><Overview finished={finished} /></div>;
  else if (orgOn) main = <div className="body"><Org tab={route.org ?? "members"} who={tenancy.who} /></div>;
  else if (view === "changes") main = <ChangesArea st={chg} set={setChg} repos={repos.filter((r) => r.includes("/"))} change={route.change ?? null} finished={finished} />;
  else if (fresh && !route.run && !route.work) main = (
    <div className="body"><section className="page"><div className="dwrap">
      <EmptyState say="No work here yet. Each piece of work shows up here as soon as Loki starts on it." next={<a className="btn pri" href={href.hub("get-started")}>Get started</a>} />
    </div></section></div>
  );
  else main = (
    <div className="body" id="body">
      <WorkList title={title} sub={d.loading ? "Loading" : sub} rows={rows.slice(0, shown)} selected={sel} selectedWork={route.work?.id ?? null} filter={repo} folders={d.folders} seen={seen} onClearFilter={() => setRepo(null)} prs={listView === "delivered" ? prs : undefined} goals={goals}
        empty={d.loading ? "Loading" : listView === "needs" ? "Nothing waiting on you. New work starts from the button on the left." : "Nothing here yet."} more={Math.max(0, rows.length - shown)} onMore={() => setShown((n) => n + PAGE)} />
      {route.run
        ? <WorkDetail row={selRow} source={route.run.source} run={route.run.run} section={route.run.section} tick={d.tick} bucket={selRow ? bucket(selRow, d.blocked, seen, prs) : null} onDismiss={markSeen}
            onGone={() => { location.hash = href.view(last); d.reload(); }} onBack={() => { location.hash = href.view(last); }} backLabel={TITLES[last]} backHref={href.view(last)} />
        : route.work
        ? <WorkPage id={route.work.id} section={route.work.section} tick={d.tick} rows={d.runs} bucketOf={(r) => bucket(r, d.blocked, seen, prs)} onDismiss={markSeen}
            onGone={() => { location.hash = href.view(last); d.reload(); }} onBack={() => { location.hash = href.view(last); }} backLabel={TITLES[last]} backHref={href.view(last)} />
        : <section className="detail" aria-live="polite"><div className="empty" style={{ paddingTop: 120 }}>Pick a piece of work to see what it promised and what it proved.</div></section>}
    </div>
  );

  return (
    <Shell view={isPage || view === "changes" ? view : listView} hub={hub} repoPage={route.repo ?? null} onSearch={() => setPalOpen(true)} who={tenancy.who} release={release} redChecks={red} down={d.down} counts={counts} repos={repos} repo={repo} onRepo={setRepo} open={(!!route.run || !!route.work || (view === "changes" && !!route.change)) && !isPage} navOpen={navOpen} setNavOpen={setNavOpen} onNew={() => setNewOpen(true)} onToggleTheme={toggleTheme} theme={theme} org={tenancy.on}>
      {main}
      <Palette open={palOpen} onClose={() => setPalOpen(false)} runs={d.runs} actions={paletteActions({ repos, org: tenancy.on, onNew: () => setNewOpen(true), onToggleTheme: toggleTheme })} />
      <NewWork open={newOpen} onClose={() => { setNewOpen(false); setNewRepo(null); }} origins={repos} defaultRepo={newRepo ?? repo} onStarted={d.reload} />
    </Shell>
  );
}
