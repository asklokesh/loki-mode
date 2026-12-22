// The frame: the rounded window, the glass sidebar (the work lists with counts and Pull request checks, Repositories, More), the top bar (page title,
// "Search or do anything", New work) and the theme switch. Under 980px the sidebar is a drawer behind the menu button. Children are the main pane.
// Also the two states every page shares: EmptyState (nothing to show: one sentence, one next step) and Loading (grey bars with their words).
// Renders with no browser globals, so it can be drawn to static markup.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { WhoAmI } from "../api";
import { href, HUB_TITLES, type HubPage } from "../lib/router";
import { goalIdOf, SERVICE_DOWN, TITLES, type View } from "../lib/model";
import type { Said as SaidOf, Theme } from "../lib/data";
import { Icon, Sprite, type IconId } from "./Icon";
/** The palette key as this computer names it: Cmd K on a Mac, Ctrl K elsewhere (a lower-case k steps the list, so the hint never shows K alone). */
const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "") ? "Cmd" : "Ctrl";

/** Repositories listed in the sidebar before a find box takes over. */
const REPO_LIST = 10;
const NAV: [View, IconId][] = [["needs", "inbox"], ["running", "run"], ["delivered", "check"], ["history", "list"], ["all", "all"]];
/** The sidebar's words where they differ from the page titles in model.ts. */
const LABEL: Partial<Record<View, string>> = { spend: "Spend and results" };
const label = (v: View): string => LABEL[v] ?? TITLES[v];

const prefersDark = (): boolean => { try { return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; } };

/** A page with nothing to show: what that means in one sentence, and the one thing to do next. Never a row of zeros. */
export function EmptyState({ say, next = null }: { say: string; next?: ReactNode }) {
  return <div className="nothing"><p>{say}</p>{next}</div>;
}
/** A page still loading: the words say what it is reading, the bars keep its place. */
export function Loading({ what, rows = 3 }: { what: string; rows?: number }) {
  return <div className="load" role="status"><span>{what}</span>{Array.from({ length: rows }, (_, i) => <i key={i} />)}</div>;
}
/** A change whose id is program-<16 hex> is one part of a long goal: the words, and the link to that goal (a link only when asked for one: a row of a list is itself a link). */
export function PartOfGoal({ changeId, link = true }: { changeId: string | null | undefined; link?: boolean }) {
  const id = goalIdOf(changeId);
  if (!id) return null;
  return link ? <a className="partof" href={href.goal(id)}>Part of a long goal</a> : <span className="partof">Part of a long goal</span>;
}
/** What came of an action (lib/data.ts useAct); nothing before there is any. */
export const Said = ({ said }: { said: SaidOf }) => (said ? <p className={`msg${said.bad ? " bad" : ""}`} role="status">{said.t}</p> : null);
/** A sentence that names a command between backticks: the command is drawn as one. */
export const Say = ({ text }: { text: string }) => <>{text.split("`").map((s, i) => (i % 2 ? <span key={i} className="cmd">{s}</span> : s))}</>;
/** A tab the Hub does not know: a link opened from a terminal or another program, or a sign-in that is no longer good. One sentence and the one command that signs in (it opens
 *  a tab of its own). here: the Hub is on this computer; elsewhere the person who runs it has the link. */
export function SignIn({ here }: { here: boolean }) {
  return <main className="signin"><span className="mark" aria-hidden="true">L</span><h1>This tab is not signed in to your Loki Hub.</h1>
    <p>{here ? <Say text="Run `loki dashboard` in a terminal. It opens the Hub in a new tab, signed in." /> : "Ask the person who runs this Hub for its sign-in link, and open that."}</p></main>;
}
/** The page of a name this Hub cannot match to a repository: plain words and the way to start, not an error. It never says Loki did not work there: work
 *  from a folder that is gone, or from before the Hub's database, can be missing here. children: what still works for it. */
export function RepoUnknown({ onHandIn, children = null }: { onHandIn: () => void; children?: ReactNode }) {
  return (
    <section className="page"><div className="dwrap">
      <EmptyState say="This Hub has no work under this repository name." next={<button className="btn pri" onClick={onHandIn}>Hand in work</button>} />
      {children}
    </div></section>
  );
}

export function Shell({ view, down = false, counts, repos, repo, open, navOpen, setNavOpen, onNew, onToggleTheme, theme, org = false, hub = null, repoPage = null, onSearch, title, who = null, release = null, redChecks = null, children }: {
  view: View; down?: boolean; counts: Record<string, number>; repos: string[]; repo: string | null; onRepo: (r: string | null) => void; open: boolean;
  navOpen: boolean; setNavOpen: (b: boolean) => void; onNew: () => void; onToggleTheme: () => void; theme: Theme;
  /** the server reports tenancy on and the person signed in is an admin or reads a company, so the Organisation link shows; else nothing about it appears */ org?: boolean;
  /** the Hub page on screen (#repo, #runners, #checks), which then holds the current mark instead of a list view */ hub?: HubPage | null;
  /** the repository whose page is open (#repo/<name>) */ repoPage?: string | null;
  /** opens "Search or do anything"; without it the search pill is not drawn */ onSearch?: () => void;
  /** the top bar's title when the page wants its own */ title?: string;
  /** the signed-in token, when tenancy is on and the server said who it is */ who?: WhoAmI | null;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the sidebar; null hides it */ release?: string | null;
  /** open pull requests whose "Loki verify" check is red (lib/data.ts useRedChecks); null: not known, so no number is shown */ redChecks?: number | null;
  children: ReactNode;
}) {
  const [find, setFind] = useState("");
  const listed = repos.length <= REPO_LIST ? repos : find.trim() ? repos.filter((r) => r.toLowerCase().includes(find.trim().toLowerCase())) : repos.slice(0, REPO_LIST); // past ten, ten are listed and a box finds the rest
  const cur = (v: View): "page" | undefined => ((!hub || (hub === "needs" && v === "needs")) && view === v ? "page" : undefined);
  const close = (): void => setNavOpen(false);
  // The drawer (under 980px): opening it moves the focus into it; Escape closes it and gives the focus back to the menu button.
  const side = useRef<HTMLElement>(null), menu = useRef<HTMLButtonElement>(null), main = useRef<HTMLElement>(null);
  useEffect(() => { if (navOpen) (side.current?.querySelector<HTMLElement>('a[aria-current="page"]') ?? side.current?.querySelector("a"))?.focus(); }, [navOpen]);
  const link = (v: View, icon: IconId, hot = false) => (
    <a key={v} href={href.view(v)} className={hot && counts[v] ? "hot" : undefined} aria-current={cur(v)} onClick={close}>
      <Icon id={icon} />{label(v)}{v in counts ? <span className="n">{counts[v]}</span> : null}
    </a>
  );
  const hubLink = (p: Exclude<HubPage, "repo" | "needs">, icon: IconId, red: number | null = null) => (
    <a key={p} href={href.hub(p)} className={red ? "hot" : undefined} aria-current={hub === p ? "page" : undefined} onClick={close}>
      <Icon id={icon} />{HUB_TITLES[p]}{red !== null ? <span className="n" title={`${red} open pull request${red === 1 ? " has" : "s have"} a failing test`}>{red}<span className="sr"> with a failing test</span></span> : null}
    </a>
  );
  const dark = theme ? theme === "dark" : prefersDark();
  const heading = title ?? (hub === "repo" ? repoPage ?? HUB_TITLES.repo : hub ? HUB_TITLES[hub] : label(view));
  const whoName = who ? (who.user ?? who.actor ?? null) : null;
  return (
    <div className={`app${open ? " open" : ""}${navOpen ? " nav-open" : ""}`}>
      <Sprite />
      <button className="skip" onClick={() => main.current?.focus()}>Skip to the page</button>
      <div className="scrim" onClick={close} />
      <aside className="side" aria-label="Navigation" ref={side} onKeyDown={(e) => { if (navOpen && e.key === "Escape") { e.stopPropagation(); close(); menu.current?.focus(); } }}>
        <div className="brand"><span className="mark">L</span>Loki Hub</div>
        <nav className="nav" aria-label="Views">
          {NAV.map(([v, i]) => link(v, i, v === "needs"))}
          {hubLink("checks", "change", redChecks)}
          <div className="sec">Repositories</div>
          {repos.length > REPO_LIST ? <input className="lfind" type="search" placeholder="Find a repository" aria-label="Find a repository" value={find} onChange={(e) => setFind(e.target.value)} style={{ margin: "2px 8px 6px", width: "calc(100% - 16px)" }} /> : null}
          {repos.length === 0 ? <div className="repo none">{counts.all ? "No name recorded yet" : "None seen yet"}</div> : listed.map((r) => (
            <a key={r} className={`repo${repo === r ? " filtered" : ""}`} href={href.repo(r)} aria-current={hub === "repo" && repoPage === r ? "page" : undefined} onClick={close}><i />{r}</a>
          ))}
          <div className="sec">More</div>
          {hubLink("runners", "server")}
          {hubLink("deploys", "arrow")}
          {hubLink("moves", "change")}
          {hubLink("knowledge", "book")}
          {link("spend", "coin")}
          {link("causes", "why")}
          {link("setup", "gear")}
          {org ? <a href={href.org()} aria-current={view === "org" && !hub ? "page" : undefined} onClick={close}><Icon id="org" />{TITLES.org}</a> : null}
        </nav>
        <div className="foot">
          <button className="tog" aria-pressed={dark} onClick={onToggleTheme}><span className="sw" />Dark</button>
          {release ? <a className="upd" href={href.view("setup")} onClick={close}>{release}.</a> : null}
          {whoName ? <div className="me"><span className="av">{whoName.replace(/^[a-z]+:/i, "").slice(0, 1).toUpperCase()}</span><div>{whoName}{who?.role ? <span>{who.role}</span> : null}</div></div> : null}
        </div>
      </aside>
      <main className="main" ref={main} tabIndex={-1}>
        <header className="bar">
          <button className="iconbtn menubtn" ref={menu} onClick={() => setNavOpen(true)} aria-label="Open navigation" aria-expanded={navOpen}><Icon id="menu" /></button>
          <h1 title={typeof heading === "string" && heading.length > 20 ? heading : undefined}>{heading}</h1>
          {onSearch ? <button className="gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="Shift+K Control+K Meta+K"><Icon id="search" /><span>Search or do anything</span><kbd>{MOD} K</kbd></button> : null}
          <button className="pill" onClick={onNew} aria-label="New work"><Icon id="plus" /><span>New work</span></button>
        </header>
        {down ? <div className="err" role="status"><Say text={SERVICE_DOWN} /></div> : null}
        {children}
      </main>
    </div>
  );
}
