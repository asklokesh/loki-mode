// The whole UI: load the runs once, pick the pane from the address, draw it inside the shell.
import { useEffect, useMemo, useRef, useState } from "react";
import { Shell } from "./components/Shell";
import { WorkList } from "./components/WorkList";
import { WorkDetail } from "./components/WorkDetail";
import { NewWork } from "./components/NewWork";
import { Spend } from "./components/Spend";
import { Causes } from "./components/Causes";
import { Settings } from "./components/Settings";
import { ChangesArea, Overview, type ListState } from "./components/Changes";
import { Org } from "./components/Org";
import { repoList, startableRepos, useData, usePrState, useSeen, useTenancy, useTheme } from "./lib/data";
import { bucket, isRunning, repoName, runKey, TITLES, VIEWS, type View } from "./lib/model";
import { href, parse, useRoute } from "./lib/router";

const PAGE = 100;
type ListView = "needs" | "running" | "delivered" | "all";
const isListView = (v: View): v is ListView => v in VIEWS;

export function App() {
  const d = useData();
  const prs = usePrState(d.tick);
  const route = useRoute();
  const [seen, markSeen] = useSeen();
  const [theme, toggleTheme] = useTheme();
  const tenancy = useTenancy();
  const [chg, setChg] = useState<ListState>({ status: "", repo: "", q: "", cursors: [null] });
  const [navOpen, setNavOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [repo, setRepo] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [last, setLast] = useState<ListView>(() => (route.run ? "all" : isListView(route.view) ? route.view : "needs")); // the list a run was opened from, for the back link
  useEffect(() => { if (!route.run && isListView(route.view)) setLast(route.view); setShown(PAGE); setNavOpen(false); }, [route.view, route.run, repo]);
  const lastRef = useRef(last); lastRef.current = last;
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName) || document.querySelector("dialog[open]")) return;
      if (e.key === "n") { e.preventDefault(); setNewOpen(true); return; }
      // j and k (or the arrows) step through the rows on screen; a digit opens that section of the open run; Escape goes back to the list.
      const at = parse(location.hash), cur = at.run ?? at.change ?? (at.view === "org" ? at.org : null);
      if (e.key === "j" || e.key === "k" || e.key === "ArrowDown" || e.key === "ArrowUp") {
        const links = [...document.querySelectorAll<HTMLAnchorElement>(".list a.row")];
        if (links.length === 0) return;
        const i = links.findIndex((a) => a.getAttribute("aria-selected") === "true"), down = e.key === "j" || e.key === "ArrowDown";
        const next = links[i < 0 ? 0 : Math.min(links.length - 1, Math.max(0, i + (down ? 1 : -1)))]!;
        e.preventDefault(); location.hash = next.getAttribute("href")!; next.scrollIntoView({ block: "nearest" });
      } else if (cur && /^[1-9]$/.test(e.key)) {
        const tab = document.querySelectorAll<HTMLAnchorElement>(".tabs a")[Number(e.key) - 1];
        if (tab) { e.preventDefault(); location.hash = tab.getAttribute("href")!; }
      } else if (cur && e.key === "Escape" && at.change) { e.preventDefault(); location.hash = href.view("changes"); }
      else if (cur && e.key === "Escape" && at.run) { e.preventDefault(); location.hash = href.view(lastRef.current); }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  const inRepo = (r: { origin_repo: string | null; issue_ref: string | null }): boolean => !repo || repoName(r) === repo || repoName(r).endsWith(`/${repo}`);
  const scoped = useMemo(() => d.runs.filter(inRepo), [d.runs, repo]); // eslint-disable-line react-hooks/exhaustive-deps
  const bucketed = useMemo(() => scoped.map((r) => ({ r, b: bucket(r, d.blocked, seen, prs) })), [scoped, d.blocked, seen, prs]);
  const counts = useMemo(() => ({
    needs: bucketed.filter((x) => x.b === "needs").length, running: bucketed.filter((x) => x.b === "running").length,
    delivered: bucketed.filter((x) => x.b === "delivered").length, all: bucketed.length,
  }), [bucketed]);
  const repos = useMemo(() => repoList(d.repos, d.runs), [d.repos, d.runs]);
  const startable = useMemo(() => startableRepos(d.repos, d.runs), [d.repos, d.runs]);

  const view = route.view;
  const listView: ListView = route.run || !isListView(view) ? last : view;
  const rows = bucketed.filter((x) => listView === "all" || x.b === listView).map((x) => x.r);
  const sel = route.run ? `${route.run.source}/${route.run.run}` : null;
  const selRow = sel ? d.runs.find((r) => runKey(r) === sel) ?? null : null;
  const finished = useMemo(() => d.runs.filter((r) => !isRunning(r)).length, [d.runs]);
  const orgOn = tenancy.on && view === "org"; // tenancy off: #org is not a page, the list shows instead
  const isPage = view === "spend" || view === "setup" || view === "causes" || view === "overview" || orgOn;
  const [title, sub] = VIEWS[listView];

  let main;
  if (d.error && d.runs.length === 0) main = <div className="body"><div className="err" style={{ gridColumn: "1/-1" }}>{d.error}</div></div>;
  else if (view === "spend") main = <div className="body"><Spend runs={d.runs} tick={d.tick} prs={prs} /></div>;
  else if (view === "causes") main = <div className="body"><Causes repo={repo} finished={d.runs.filter((r) => !isRunning(r)).length} /></div>;
  else if (view === "setup") main = <div className="body"><Settings repos={repos} tick={d.tick} /></div>;
  else if (view === "overview") main = <div className="body"><Overview finished={finished} /></div>;
  else if (orgOn) main = <div className="body"><Org tab={route.org ?? "members"} who={tenancy.who} /></div>;
  else if (view === "changes") main = <ChangesArea st={chg} set={setChg} repos={repos} change={route.change ?? null} finished={finished} />;
  else main = (
    <div className="body" id="body">
      <WorkList title={title} sub={d.loading ? "Loading" : sub} rows={rows.slice(0, shown)} selected={sel} filter={repo} onClearFilter={() => setRepo(null)} prs={listView === "delivered" ? prs : undefined}
        empty={d.loading ? "Loading" : listView === "needs" ? "Nothing waiting on you. New work starts from the button on the left." : "Nothing here yet."} more={Math.max(0, rows.length - shown)} onMore={() => setShown((n) => n + PAGE)} />
      {route.run
        ? <WorkDetail row={selRow} source={route.run.source} run={route.run.run} section={route.run.section} tick={d.tick} bucket={selRow ? bucket(selRow, d.blocked, seen, prs) : null} onDismiss={markSeen}
            onGone={() => { location.hash = href.view(last); d.reload(); }} onBack={() => { location.hash = href.view(last); }} backLabel={TITLES[last]} backHref={href.view(last)} />
        : <section className="detail" aria-live="polite"><div className="empty" style={{ paddingTop: 120 }}>Pick a piece of work to see what it promised and what it proved.</div></section>}
    </div>
  );

  return (
    <Shell view={isPage || view === "changes" ? view : listView} down={d.down} counts={counts} repos={repos} repo={repo} onRepo={setRepo} open={(!!route.run || (view === "changes" && !!route.change)) && !isPage} navOpen={navOpen} setNavOpen={setNavOpen} onNew={() => setNewOpen(true)} onToggleTheme={toggleTheme} theme={theme} org={tenancy.on}>
      {main}
      <NewWork open={newOpen} onClose={() => setNewOpen(false)} repos={startable} defaultRepo={repo} onStarted={d.reload} />
    </Shell>
  );
}
