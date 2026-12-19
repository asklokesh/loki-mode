// The frame: the rounded window, the glass sidebar (work views with counts, repositories, Operate, Changes, Hub, Account), the top bar
// (page title, "Search or do anything", New work) and the theme switch. Under 980px the sidebar is a drawer behind the menu button. Children are the main pane.
// Renders with no browser globals, so it can be drawn to static markup.
import type { ReactNode } from "react";
import type { WhoAmI } from "../api";
import { href, HUB_TITLES, type HubPage } from "../lib/router";
import { SERVICE_DOWN, TITLES, type View } from "../lib/model";
import type { Theme } from "../lib/data";
import { Icon, Sprite, type IconId } from "./Icon";
/** The palette key as this computer names it: Cmd K on a Mac, Ctrl K elsewhere (a lower-case k steps the list, so the hint never shows K alone). */
const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "") ? "Cmd" : "Ctrl";

const NAV: [View, IconId][] = [["needs", "inbox"], ["running", "run"], ["delivered", "check"], ["all", "all"]];
/** The sidebar's words where they differ from the page titles in model.ts. */
const LABEL: Partial<Record<View, string>> = { overview: "Changes overview", spend: "Spend and results" };
const label = (v: View): string => LABEL[v] ?? TITLES[v];

const prefersDark = (): boolean => { try { return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; } };

export function Shell({ view, down = false, counts, repos, repo, open, navOpen, setNavOpen, onNew, onToggleTheme, theme, org = false, hub = null, repoPage = null, onSearch, title, who = null, release = null, children }: {
  view: View; down?: boolean; counts: Record<string, number>; repos: string[]; repo: string | null; onRepo: (r: string | null) => void; open: boolean;
  navOpen: boolean; setNavOpen: (b: boolean) => void; onNew: () => void; onToggleTheme: () => void; theme: Theme;
  /** lane E1: the server reports tenancy on, so the Organisation link shows; off, nothing about it appears */ org?: boolean;
  /** the Hub page on screen (#repo, #runners, #get-started, #connect, #real), which then holds the current mark instead of a list view */ hub?: HubPage | null;
  /** the repository whose page is open (#repo/<name>) */ repoPage?: string | null;
  /** opens "Search or do anything"; without it the search pill is not drawn */ onSearch?: () => void;
  /** the top bar's title when the page wants its own */ title?: string;
  /** the signed-in token, when tenancy is on and the server said who it is */ who?: WhoAmI | null;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the sidebar; null hides it */ release?: string | null;
  children: ReactNode;
}) {
  const cur = (v: View): "page" | undefined => (!hub && view === v ? "page" : undefined);
  const close = (): void => setNavOpen(false);
  const link = (v: View, icon: IconId, hot = false) => (
    <a key={v} href={href.view(v)} className={hot && counts[v] ? "hot" : undefined} aria-current={cur(v)} onClick={close}>
      <Icon id={icon} />{label(v)}{v in counts ? <span className="n">{counts[v]}</span> : null}
    </a>
  );
  const hubLink = (p: Exclude<HubPage, "repo">, icon: IconId) => (
    <a key={p} href={href.hub(p)} aria-current={hub === p ? "page" : undefined} onClick={close}><Icon id={icon} />{HUB_TITLES[p]}</a>
  );
  const dark = theme ? theme === "dark" : prefersDark();
  const heading = title ?? (hub === "repo" ? repoPage ?? HUB_TITLES.repo : hub ? HUB_TITLES[hub] : label(view));
  const whoName = who ? (who.user ?? who.actor ?? null) : null;
  return (
    <div className={`app${open ? " open" : ""}${navOpen ? " nav-open" : ""}`}>
      <Sprite />
      <div className="scrim" onClick={close} />
      <aside className="side" aria-label="Navigation">
        <div className="brand"><span className="mark">L</span>Loki Hub</div>
        <nav className="nav" aria-label="Views">
          {NAV.map(([v, i]) => link(v, i, v === "needs"))}
          {hubLink("checks", "check")}
          <div className="sec">Repositories</div>
          {repos.length === 0 ? <div className="repo none">None seen yet</div> : repos.map((r) => (
            <a key={r} className={`repo${repo === r ? " filtered" : ""}`} href={href.repo(r)} aria-current={hub === "repo" && repoPage === r ? "page" : undefined} onClick={close}><i />{r}</a>
          ))}
          <div className="sec">Operate</div>
          {hubLink("runners", "server")}
          {link("spend", "coin")}
          {link("causes", "why")}
          <div className="sec">Changes</div>
          {link("overview", "chart")}
          {link("changes", "change")}
          <div className="sec">Hub</div>
          {hubLink("get-started", "book")}
          {hubLink("connect", "plug")}
          {hubLink("real", "list")}
          <div className="sec">Account</div>
          {link("setup", "gear")}
          {org ? <a href={href.org()} aria-current={view === "org" && !hub ? "page" : undefined} onClick={close}><Icon id="org" />{TITLES.org}</a> : null}
        </nav>
        <div className="foot">
          <button className="tog" aria-pressed={dark} onClick={onToggleTheme}><span className="sw" />Dark</button>
          {release ? <a className="upd" href={href.view("setup")} onClick={close}>{release}.</a> : null}
          {whoName ? <div className="me"><span className="av">{whoName.replace(/^[a-z]+:/i, "").slice(0, 1).toUpperCase()}</span><div>{whoName}{who?.role ? <span>{who.role}</span> : null}</div></div> : null}
        </div>
      </aside>
      <div className="main">
        <header className="bar">
          <button className="iconbtn menubtn" onClick={() => setNavOpen(true)} aria-label="Open navigation"><Icon id="menu" /></button>
          <h1>{heading}</h1>
          {onSearch ? <button className="gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="Shift+K Control+K Meta+K"><Icon id="search" /><span>Search or do anything</span><kbd>{MOD} K</kbd></button> : null}
          <button className="pill" onClick={onNew} aria-label="New work"><Icon id="plus" /><span>New work</span></button>
        </header>
        {down ? <div className="err" role="status">{SERVICE_DOWN}</div> : null}
        {children}
      </div>
    </div>
  );
}
