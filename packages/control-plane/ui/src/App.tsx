// The whole UI: load the runs once, pick the pane from the address, draw it inside the shell. "Search or do anything" opens on K and Cmd or Ctrl K.
import { useEffect, useRef, useState } from "react";
import { Loading, RepoUnknown, Shell, SignIn } from "./components/Shell";
import { WorkList, WorkPills } from "./components/WorkList";
import { WorkDetail, WorkPage } from "./components/WorkDetail";
import { NewWork } from "./components/NewWork";
import { StartBox } from "./components/StartBox";
import { Montrics } from "./components/Montrics";
import { Settings, type SettingsTab } from "./components/Settings";
import { Repos } from "./components/Repos";
import { Palette, paletteActions } from "./components/Palette";
import { Dialog } from "./components/Controls";
import { FactList } from "./components/Status";
import { Checks } from "./components/Checks";
import { Goals } from "./components/Goals";
import { Lines } from "./components/Lines";
import { VerifySetup } from "./components/VerifySetup";
import { Repo } from "./components/Repo";
import { NeedsYou } from "./components/NeedsYou";
import { Knowledge } from "./components/Knowledge";
import { Deploys } from "./components/Deploys";
import { Moves } from "./components/Moves";
import { Holes } from "./components/Holes";
import { GetStarted } from "./components/GetStarted";
import { StartedLine } from "./components/Started";
import { getHealth, getService, getWorkCaps, signOut } from "./api";
import { useData, readGoals, useGoals, useNeeds, useRepoKnown, useSide, useTableLabels, useTenancy, useViewer } from "./lib/data";
import { goalTitle, mayAdminister, releaseLine, repoName, runKey, runTitle, tabTitle, TITLES, VIEWS, type ListView, type View } from "./lib/model";
import { menuOf, viewLink } from "./lib/nav";
import { usePulse } from "./lib/pulse";
import { href, HUB_TITLES, parse, useRoute } from "./lib/router";

const isListView = (v: View): v is ListView => v in VIEWS;

export function App() {
  const d = useData();
  const route = useRoute();
  const { me, theme, setTheme, toggleTheme, density, setDensity } = useViewer();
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
  // may this viewer start work here? read once; an older server (or a failed read) says nothing, and Start is drawn as before
  const [canStart, setCanStart] = useState(true);
  const canStartRef = useRef(true); canStartRef.current = canStart;
  useEffect(() => { let live = true; getWorkCaps().then((c) => { if (live) setCanStart(c?.start !== false); }, () => undefined); return () => { live = false; }; }, []);
  const [newOpen, setNewOpenRaw] = useState(false);
  const setNewOpen = (v: boolean): void => { if (!v || canStartRef.current) setNewOpenRaw(v); };
  const [newRepo, setNewRepo] = useState<string | null>(null); // a repository page's "Hand in work" names its repository for the dialog
  const [palOpen, setPalOpen] = useState(false), [keysOpen, setKeysOpen] = useState(false);
  const [repo, setRepo] = useState<string | null>(null);
  const [last, setLast] = useState<ListView>(() => (route.run || route.work ? "all" : isListView(route.view) ? route.view : "needs")); // the list a run was opened from, for the back link
  useEffect(() => { if (!route.run && !route.work && (!route.hub || route.hub === "needs") && isListView(route.view)) setLast(route.view); }, [route.view, route.run, route.work, route.hub]);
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
      if (e.key === "?") { e.preventDefault(); setKeysOpen(true); return; }
      // j and k step through the rows of the list on screen (the arrows are left to scroll the page); a digit opens that section of the open run; Escape goes back to the list.
      const at = parse(location.hash), cur = at.run ?? at.work ?? at.goal ?? (at.view === "org" ? at.org : null);
      if (e.key === "j" || e.key === "k") {
        const links = [...document.querySelectorAll<HTMLAnchorElement>(".list a.row")];
        if (links.length === 0) return;
        // Two rows can share an address (two pieces of work of one change): the step starts from the row last stepped to and passes over rows of the same address.
        const on = (a: HTMLAnchorElement | undefined): boolean => a?.getAttribute("aria-current") === "true" || (!!a && a === document.activeElement), to = (a: HTMLAnchorElement): string => a.getAttribute("href")!;
        const i = on(links[rowAt.current]) ? rowAt.current : links.findIndex(on), by = e.key === "j" ? 1 : -1;
        let n = i < 0 ? 0 : i + by;
        while (i >= 0 && links[n] && to(links[n]!) === to(links[i]!)) n += by;
        e.preventDefault();
        if (links[n]) {
          rowAt.current = n; links[n]!.scrollIntoView({ block: "nearest" });
          // Beside pieces of work a goal row opens a page of its own, so stepping onto it only moves focus (Enter opens it); the next step goes on to the first piece of work.
          if (links[n]!.hasAttribute("data-goal")) links[n]!.focus({ preventScroll: true }); else { location.hash = to(links[n]!); }
        }
      } else if (cur && /^[1-9]$/.test(e.key)) {
        const tab = document.querySelectorAll<HTMLAnchorElement>(".tabs:not(.views) a")[Number(e.key) - 1];
        if (tab) { e.preventDefault(); location.hash = tab.getAttribute("href")!; }
      } else if (cur && e.key === "Escape" && at.goal) { e.preventDefault(); location.hash = href.view(lastRef.current); }
      else if (cur && e.key === "Escape" && (at.run || at.work)) { e.preventDefault(); location.hash = href.view(lastRef.current); }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  // The goals are read apart (lib/data.ts useGoals) and never held up for; once the Hub has read them its lists and counts hold them, so both are asked again then.
  const goalsRead = useGoals(d.tick), allGoals = goalsRead.data?.programs, pulse = usePulse(), tick = `${d.tick} ${goalsRead.data?.read_at ?? ""} ${pulse}`;
  // Leaving a goal's page is when an answer may have just been sent: read again at once, so Needs you never says a question waits that was answered.
  const wasGoal = useRef(false);
  useEffect(() => { const on = route.hub === "goals" && !!route.goal; if (wasGoal.current && !on) readGoals(true); wasGoal.current = on; }, [route.hub, route.goal]);
  // the menu badge and the tab title: the server's one count of the queue; red only when its first group, what could cause harm, holds something
  const queue = useNeeds(tick).a, needs = queue?.count ?? queue?.total ?? 0, side = useSide(tick);
  const repos = d.repos;
  const repoKnown = useRepoKnown(route.hub === "repo" ? route.repo ?? null : null, repos, d.loading);
  const fresh = !d.loading && !d.error && d.runs.length === 0 && !allGoals?.length && needs === 0; // nothing has ever run and nothing waits (a held deploy does): one sentence and one first step, not empty lists
  useTableLabels();

  const view = route.view;
  const menu = menuOf(route);
  const listView: ListView = route.run || route.work || !isListView(view) ? last : view;
  const sel = route.run ? `${route.run.source}/${route.run.run}` : null;
  const selRow = sel ? d.runs.find((r) => runKey(r) === sel) ?? null : null;
  const hub = route.hub === "goals" ? null : route.hub ?? null; // a goal opens beside its list, as a piece of work does
  const onList = !hub && !route.run && !route.work; // the Work list itself
  const [title, sub] = VIEWS[listView];
  const page = d.signedOut ? "Sign in" : hub === "repo" ? route.repo ?? HUB_TITLES.repo : hub ? HUB_TITLES[hub] : menu === "work" ? "Work" : TITLES[listView];
  useEffect(() => { document.title = tabTitle(needs, page); }, [needs, page]);
  // a row of tabs wider than a phone starts with the open one in view
  useEffect(() => { for (const t of document.querySelectorAll<HTMLElement>('.tabs [aria-current="page"], .lchips [aria-current="page"]')) { const row = t.parentElement!; row.scrollLeft = t.offsetLeft - row.offsetLeft - (row.clientWidth - t.offsetWidth) / 2; } }, [route]);
  // a company sign-in, when the Hub has one: asked only once the tab is known to be signed out
  const [signIn, setSignIn] = useState<string | null>(null);
  useEffect(() => { if (d.signedOut) getHealth().then((h) => setSignIn((h as { sign_in?: string | null }).sign_in ?? null), () => undefined); }, [d.signedOut]);

  if (d.signedOut) return <SignIn here={/^(127\.|localhost$|\[::1\]$)/.test(location.hostname)} signIn={signIn} />;

  let main;
  const showWork = (r: string): void => { setRepo(r); location.hash = href.view("all"); };
  const firstRepo = repos.find((r) => r.includes("/")) ?? repos[0] ?? null;
  // An empty Hub: the one box that starts work first (it draws the line of what was started itself), with Get started under it.
  const freshHub = (
    <div className="body" style={{ overflow: "auto" }}><div style={{ gridColumn: "1/-1" }}>
      <section className="page"><div className="dwrap narrow"><StartBox defaultRepo={null} origins={repos} onStarted={d.reload} autoFocus /><Lines quiet /></div></section>
      <GetStarted onNew={() => setNewOpenRaw(true)} onSearch={() => setPalOpen(true)} tick={d.tick} firstRepo={firstRepo} />
    </div></div>
  );
  const openNew = (): void => setNewOpen(true);
  // a button on the page always opens the dialog: for a viewer who may not start work it says who can, where a dead button would say nothing
  const handIn = (r: string): void => { setNewRepo(r); setNewOpenRaw(true); };
  if (onList && (route.state === "recurring" || route.query?.["view"] === "jobs")) main = <div className="body"><section className="page"><div className="dwrap narrow"><WorkPills /><Lines /></div></section></div>;
  else if (hub === "repo" && repoKnown === null) main = <div className="body"><section className="page"><div className="dwrap"><Loading what="Looking for this repository" /></div></section></div>;
  // Turning the check on needs no earlier run, so its card stays for a repository named owner/name.
  else if (hub === "repo" && !repoKnown) main = <div className="body"><RepoUnknown onHandIn={() => handIn(route.repo ?? "")}>{route.repo?.includes("/") ? <VerifySetup repo={route.repo} /> : null}</RepoUnknown></div>;
  else if (hub === "repo") main = <div className="body"><Repo key={route.repo} name={route.repo ?? ""} tab={(route.tab ?? "work") as "work" | "issues" | "checks" | "knowledge" | "moves"} folder={Object.values(d.folders).includes(route.repo ?? "")} onShowWork={showWork} tick={d.tick} onHandIn={handIn} /></div>;
  else if (hub === "repos") main = <div className="body"><Repos repos={repos} tick={d.tick} onHandIn={handIn} loading={d.loading} error={d.error} onRetry={d.reload} /></div>;
  else if (hub === "needs" && fresh) main = freshHub;
  else if (hub === "needs") main = <div className="body"><NeedsYou tick={tick} top={<StartedLine />} /></div>;
  else if (hub === "knowledge") main = <div className="body"><Knowledge /></div>;
  else if (hub === "deploys") main = <div className="body"><Deploys /></div>;
  else if (hub === "holes") main = <div className="body"><section className="page"><div className="dwrap"><Holes /></div></section></div>;
  else if (hub === "moves") main = <div className="body"><Moves /></div>;
  else if (hub === "checks") main = <div className="body"><Checks tick={d.tick} /></div>;
  else if (hub === "montrics") main = <div className="body"><Montrics who={tenancy.who} /></div>;
  else if (hub === "settings") main = <div className="body"><Settings tab={(route.tab ?? "hub") as SettingsTab} repos={repos} tick={d.tick} who={tenancy.who} tenancy={tenancy.on} tenancyState={tenancy.state} start={<GetStarted onNew={() => setNewOpenRaw(true)} onSearch={() => setPalOpen(true)} tick={d.tick} firstRepo={firstRepo} />} /></div>;
  else if (d.error && d.runs.length === 0) main = <div className="body"><section className="page"><div className="dwrap"><div className="err" role="alert">{d.error}</div><div className="btns"><button className="btn" onClick={d.reload}>Try again</button></div></div></section></div>;
  else if (fresh && !route.run && !route.work && !route.goal) main = freshHub;
  else main = (
    <div className="body" id="body">
      <WorkList goalsState={goalsRead} title={title} sub={d.loading ? "Loading" : sub} bucket={listView} tick={tick} selected={sel} selectedWork={route.work?.id ?? null} selectedGoal={route.goal ?? null} filter={repo} folders={d.folders} onClearFilter={() => setRepo(null)} />
      {route.run
        ? <WorkDetail row={selRow} source={route.run.source} run={route.run.run} section={route.run.section} tick={d.tick}
            onGone={() => { location.hash = href.view(last); d.reload(); }} onBack={() => { location.hash = href.view(last); }} backLabel={TITLES[last]} backHref={href.view(last)} />
        : route.work
        ? <WorkPage id={route.work.id} section={route.work.section} tick={d.tick} rows={d.runs}
            onGone={() => { location.hash = href.view(last); d.reload(); }} onBack={() => { location.hash = href.view(last); }} backLabel={TITLES[last]} backHref={href.view(last)} />
        : route.goal
        ? <Goals tick={d.tick} id={route.goal} back={{ href: href.view(last), label: TITLES[last] }} />
        : <section className="detail"><div className="empty" style={{ paddingTop: 120 }}>Pick a piece of work to see what Loki promised and what it proved.</div></section>}
    </div>
  );

  // what the open run, piece of work or goal is called, for the breadcrumbs, until its page says it better (Shell.tsx useFrame)
  const goal = route.goal ? allGoals?.find((g) => g.program_id === route.goal) : undefined, openRow = selRow ?? (route.work ? d.runs.find((r) => r.change_id === route.work!.id) : undefined);
  const place = goal ? { title: goalTitle(goal.goal), repo: goal.origin ?? goal.repo } : openRow ? { title: runTitle(openRow), repo: repoName(openRow) } : undefined;
  const actions = paletteActions({ repos, org: tenancy.on && mayAdminister(tenancy.who), onNew: openNew, onToggleTheme: toggleTheme }).filter((x) => canStart || x.go !== openNew);
  return (
    <Shell menu={menu} title={page} place={place} onSearch={() => setPalOpen(true)} name={me?.name} role={me?.role} org={tenancy.on && me?.org ? { name: me.org_name ?? me.org } : null} known={repoKnown === true} release={release} down={d.down} needs={needs} harm={(queue?.groups?.harm ?? 0) > 0}
      runners={side.runners} views={side.views.map(viewLink)} canStart={canStart} open={(!!route.run || !!route.work || !!route.goal) && !hub} onStart={() => setNewOpen(true)}
      theme={theme} onTheme={setTheme} density={density} onDensity={setDensity} onKeys={() => setKeysOpen(true)} onSignOut={me?.kind === "user" ? () => void signOut() : undefined}>
      {main}
      <Palette open={palOpen} onClose={() => setPalOpen(false)} actions={actions} />
      {keysOpen ? <Dialog title="Keys" slim onClose={() => setKeysOpen(false)}><FactList items={actions.filter((a) => a.group === "Keys").map((a) => [a.cli, a.label])} /></Dialog> : null}
      <NewWork open={newOpen} onClose={() => { setNewOpen(false); setNewRepo(null); }} origins={repos} defaultRepo={newRepo ?? repo} onStarted={d.reload} />
    </Shell>
  );
}
