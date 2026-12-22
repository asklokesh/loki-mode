// The frame: the rounded window, the six-entry menu (side bar; a bottom bar of icons with words under 620px), the top bar (page title,
// "Search or do anything", one Start button) and the theme switch. The one badge is Needs you (counts.needs).
// Also the two states every page shares: EmptyState (nothing to show: one sentence, one next step) and Loading (grey bars with their words).
// Renders with no browser globals, so it can be drawn to static markup.
import { useRef, type ReactNode } from "react";
import type { WhoAmI } from "../api";
import { href } from "../lib/router";
import { MENU, type MenuId } from "../lib/nav";
import { goalIdOf, SERVICE_DOWN } from "../lib/model";
import type { Said as SaidOf, Theme } from "../lib/data";
import { Icon, Sprite } from "./Icon";
/** The palette key as this computer names it: Cmd K on a Mac, Ctrl K elsewhere (a lower-case k steps the list, so the hint never shows K alone). */
const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "") ? "Cmd" : "Ctrl";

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
/** A tab the Hub does not know: a link opened from a terminal or another program, or a sign-in that is no longer good. When the Hub has a company sign-in (GET /health sign_in) the button to it comes first;
 *  then the one command that signs in (it opens a tab of its own). here: the Hub is on this computer; elsewhere the person who runs it has the link. */
export function SignIn({ here, signIn = null }: { here: boolean; signIn?: string | null }) {
  return <main className="signin"><span className="mark" aria-hidden="true">L</span><h1>This tab is not signed in to your Loki Hub.</h1>
    {signIn ? <p><a className="btn pri" href={signIn}>Sign in with your company account</a></p> : null}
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

export function Shell({ menu, down = false, needs = 0, canStart = true, open, onStart, onToggleTheme, theme, onSearch, title, who = null, release = null, children }: {
  /** the entry the address is marked under (lib/nav.ts menuOf) */ menu: MenuId; down?: boolean;
  /** counts.needs: the one badge in the menu */ needs?: number;
  /** this viewer may start work from here (WorkCaps.start); false draws no Start pill */ canStart?: boolean;
  /** a run, piece of work or goal is open beside its list (phone: the detail shows alone) */ open: boolean;
  /** the Start button of the top bar */ onStart: () => void; onToggleTheme: () => void; theme: Theme;
  /** opens "Search or do anything"; without it the search pill is not drawn */ onSearch?: () => void;
  /** the top bar's title */ title: string;
  /** the signed-in token, when tenancy is on and the server said who it is */ who?: WhoAmI | null;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the side bar; null hides it */ release?: string | null;
  children: ReactNode;
}) {
  const main = useRef<HTMLElement>(null);
  const dark = theme ? theme === "dark" : prefersDark();
  const whoName = who ? (who.user ?? who.actor ?? null) : null;
  return (
    <div className={`app${open ? " open" : ""}`}>
      <Sprite />
      <button className="skip" onClick={() => main.current?.focus()}>Skip to the page</button>
      <aside className="side" aria-label="Navigation">
        <div className="brand"><span className="mark">L</span>Loki Hub</div>
        <nav className="nav" aria-label="Pages">
          {MENU.map((m) => (
            <a key={m.id} href={m.href} className={m.id === "needs" && needs ? "hot" : undefined} aria-current={menu === m.id ? "page" : undefined}>
              <Icon id={m.icon} /><span className="w">{m.label}</span>
              {m.id === "needs" && needs ? <span className="n">{needs}<span className="sr"> need you</span></span> : null}
            </a>
          ))}
        </nav>
        <div className="foot">
          <button className="tog" aria-pressed={dark} onClick={onToggleTheme}><span className="sw" />Dark</button>
          {release ? <a className="upd" href={href.settings("hub")}>{release}.</a> : null}
          {whoName ? <div className="me"><span className="av">{whoName.replace(/^[a-z]+:/i, "").slice(0, 1).toUpperCase()}</span><div>{whoName}{who?.role ? <span>{who.role}</span> : null}</div></div> : null}
        </div>
      </aside>
      <main className="main" ref={main} tabIndex={-1}>
        <header className="bar">
          <h1 title={title.length > 20 ? title : undefined}>{title}</h1>
          {onSearch ? <button className="gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="Shift+K Control+K Meta+K"><Icon id="search" /><span>Search or do anything</span><kbd>{MOD} K</kbd></button> : null}
          {canStart ? <button className="pill" onClick={onStart} aria-label="Start"><Icon id="plus" /><span>Start</span></button> : null}
        </header>
        {down ? <div className="err" role="status"><Say text={SERVICE_DOWN} /></div> : null}
        {children}
      </main>
    </div>
  );
}
