// The frame: the side bar (organisation, the six entries with the one badge, saved views, recent repositories, runner health, the person menu), the top bar (breadcrumbs or the
// page title, one search field, one Start button), the page head and the tabs a page may draw, the phone bar of four places, and the error boundary around every page.
// Also what every page shares and has not yet moved: EmptyState, Loading, Said, Say, PartOfGoal, SignIn and RepoUnknown (lane Z moves the first two into components/Status.tsx).
// Renders with no browser globals, so it can be drawn to static markup.
import { Component, useEffect, useRef, useState, type KeyboardEvent as ReactKey, type ReactNode } from "react";
import type { WhoAmI } from "../api";
import { href, parse } from "../lib/router";
import { DEFAULT_VIEWS, entryOf, MENU, MORE, PHONE, type Crumb, type MenuId, type SavedView } from "../lib/nav";
import { goalIdOf, SERVICE_DOWN } from "../lib/model";
import type { Said as SaidOf, Theme } from "../lib/data";
import { Icon, Sprite } from "./Icon";

const prefersDark = (): boolean => { try { return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; } };
const hashNow = (): string => (typeof location === "undefined" ? "" : location.hash);
/** The address of the page, read again on every change (empty when there is no window). */
function useHash(): string {
  const [h, set] = useState(hashNow);
  useEffect(() => { const on = (): void => set(hashNow()); addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  return h;
}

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

/** A tab the Hub does not know: a link opened from a terminal or another program, or a sign-in that is no longer good. A centred panel of Read width: the mark, the company sign-in
 *  button when the Hub has one (GET /health sign_in), a field for a token, and, under a fold, the one command that signs in on the Hub's own machine (it opens a tab of its own).
 *  here: the Hub is on this computer; elsewhere the person who runs it has the link. */
export function SignIn({ here, signIn = null }: { here: boolean; signIn?: string | null }) {
  const [token, setToken] = useState("");
  const submit = (e: { preventDefault: () => void }): void => {
    e.preventDefault();
    const t = token.trim();
    if (!t) return;
    location.hash = `#token=${encodeURIComponent(t)}`; // api.ts authToken takes it once, keeps it for this tab and strips it from the address
    location.reload();
  };
  return (
    <main className="signin" data-testid="sign-in">
      <div className="signpanel">
        <span className="logo" aria-hidden="true">L</span>
        <h1>Sign in to Loki Hub</h1>
        <p>This tab is not signed in to your Loki Hub.</p>
        {signIn ? <a className="startbtn" href={signIn}>Sign in with your company account</a> : null}
        <form className="signform" onSubmit={submit}>
          <label htmlFor="sign-token">Token</label>
          <input id="sign-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          <button className={signIn ? "startbtn quiet" : "startbtn"} type="submit">Sign in</button>
        </form>
        {here
          ? <details><summary>On the Hub's own machine</summary><p><Say text="Run `loki dashboard` in a terminal. It opens the Hub in a new tab, signed in." /></p></details>
          : <p>Ask the person who runs this Hub for its sign-in link, and open that.</p>}
      </div>
    </main>
  );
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

/** The head of a page about one thing: its title, a state mark and quiet facts, and on the right at most one main button, two quiet ones and a More menu. A list page draws none. */
export function PageHead({ title, state = null, facts = null, actions = null }: { title: ReactNode; state?: ReactNode; facts?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="pagehead" data-testid="page-head">
      <div className="pagehead-main">
        <h2 className="pagetitle">{title}</h2>
        {state || facts ? <p className="pagefacts">{state}{facts}</p> : null}
      </div>
      {actions ? <div className="pageacts">{actions}</div> : null}
    </header>
  );
}

export type TabDef = { id: string; label: string; href: string; count?: number | null; hot?: boolean };
/** A count as a tab or the badge writes it: the number up to 9,999, then 10k; the exact figure is the tooltip. */
export const countText = (n: number): string => (n > 9999 ? `${Math.floor(n / 1000)}k` : n.toLocaleString("en-US"));
/** Underlined words with a count after them. A tab with nothing in it is not drawn (the open one always is). Every tab is a link, so every tab has an address. */
export function PageTabs({ tabs, current, label = "Sections", page = true }: { tabs: readonly TabDef[]; current: string; label?: string; page?: boolean }) {
  return (
    <nav className={`tabs${page ? " page" : ""}`} aria-label={label} data-testid="tabs">
      {tabs.filter((t) => t.id === current || t.count == null || t.count > 0).map((t) => (
        <a key={t.id} href={t.href} aria-current={t.id === current ? "page" : undefined}>{t.label}{t.count == null ? null : <span className={`c${t.hot ? " hot" : ""}`} title={t.count > 9999 ? t.count.toLocaleString("en-US") : undefined}>{countText(t.count)}</span>}</a>
      ))}
    </nav>
  );
}

/** A page that broke does not take the frame with it: one sentence, Reload and Copy details. It draws again when the address changes. */
class Boundary extends Component<{ at: string; children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  override componentDidUpdate(prev: { at: string }): void { if (prev.at !== this.props.at && this.state.error) this.setState({ error: null }); }
  override render(): ReactNode {
    const e = this.state.error;
    if (!e) return this.props.children;
    const details = `${e.name}: ${e.message}\n${e.stack ?? ""}`.trim();
    return (
      <div className="crash" role="alert" data-testid="error-boundary">
        <h2>This page could not be drawn</h2>
        <p>Something on this page failed. The rest of the Hub still works: use the menu, or reload.</p>
        <div className="acts">
          <button className="btn pri" onClick={() => location.reload()}>Reload</button>
          <button className="btn" onClick={() => { void navigator.clipboard?.writeText(details); }}>Copy details</button>
        </div>
        <details><summary>Details</summary><pre className="raw">{details}</pre></details>
      </div>
    );
  }
}

/** The one menu of the frame (organisation, person, More): arrows move, Enter chooses, Escape closes and returns focus, a letter jumps to the next entry that starts with it. */
function Dropdown({ label, trigger, triggerClass, up = false, sheet = false, children }: { label: string; trigger: ReactNode; triggerClass: string; up?: boolean; sheet?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null);
  const items = (): HTMLElement[] => [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
  useEffect(() => {
    if (!open) return;
    const away = (e: Event): void => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    items()[0]?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const key = (e: ReactKey): void => {
    if (e.key === "Escape") { e.stopPropagation(); setOpen(false); btn.current?.focus(); return; }
    const all = items(), at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus(); }
    else if (e.key === "Home" || e.key === "End") { e.preventDefault(); all[e.key === "Home" ? 0 : all.length - 1]?.focus(); }
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) { const n = [...all.slice(at + 1), ...all.slice(0, at + 1)].find((x) => (x.textContent ?? "").trim().toLowerCase().startsWith(e.key.toLowerCase())); if (n) { e.preventDefault(); n.focus(); } }
  };
  return (
    <div className="dropdown" ref={box} onKeyDown={open ? key : undefined}>
      <button ref={btn} type="button" className={triggerClass} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{trigger}</button>
      {open ? <div className={`fmenu${up ? " up" : ""}${sheet ? " sheet" : ""}`} role="menu" aria-label={label} onClick={(e) => { if ((e.target as HTMLElement).closest('[role^="menuitem"]')) setOpen(false); }}>{children}</div> : null}
    </div>
  );
}

/** The name a person sees for the signed-in viewer: the server's display name when it sends one, the person's name, else "Local owner" (a token with no person, never its id). */
export const displayName = (who: WhoAmI | null): string => {
  const d = (who as { display_name?: string | null } | null)?.display_name;
  if (d) return d;
  const u = who?.user;
  return u && !/^(service|token|hub|owner):/i.test(u) ? u : "Local owner";
};

export type ShellOrg = { name: string; others?: readonly { name: string; href: string }[] };

export function Shell({ menu, down = false, needs = 0, harm = false, canStart = true, open, onStart, startQuiet = false, onToggleTheme, theme, onSearch, title, crumbs = null, who = null, release = null, org = null, views = DEFAULT_VIEWS, recent, runners = null, density, onDensity, onKeys, onSignOut, children }: {
  /** the entry the address is marked under (lib/nav.ts menuOf) */ menu: MenuId; down?: boolean;
  /** counts.needs: the one badge in the menu */ needs?: number;
  /** the queue holds an item that could cause harm: the badge turns red, and only then */ harm?: boolean;
  /** this viewer may start work from here (WorkCaps.start); false draws no Start button */ canStart?: boolean;
  /** a run, piece of work or goal is open beside its list (phone: the detail shows alone) */ open: boolean;
  /** the Start button of the top bar; startQuiet draws it as a quiet button when the page has its own main button (one filled button a page) */ onStart: () => void; startQuiet?: boolean; onToggleTheme: () => void; theme: Theme;
  /** opens "Search or do anything" (key / or Cmd K); without it the search field is not drawn */ onSearch?: () => void;
  /** the page title; it stands alone in the top bar when crumbs is empty (a list page) */ title: string;
  /** where you are, for a page under another (lib/nav.ts crumbsOf); the last part is the page */ crumbs?: readonly Crumb[] | null;
  /** the signed-in token, when tenancy is on and the server said who it is */ who?: WhoAmI | null;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the side bar; null hides it */ release?: string | null;
  /** the organisation; its switcher shows only when the viewer has others */ org?: ShellOrg | null;
  /** saved views of Work (links); recent: the last five repositories opened, from this tab's own visits when the page names none */ views?: readonly SavedView[]; recent?: readonly string[];
  /** runner health for the foot of the side bar; null draws nothing */ runners?: { live: number } | null;
  /** the person's density, and the menu items that change it, show the keys, sign out; an item is drawn only when its handler is given */ density?: "comfortable" | "compact"; onDensity?: (d: "comfortable" | "compact") => void; onKeys?: () => void; onSignOut?: () => void;
  children: ReactNode;
}) {
  const main = useRef<HTMLElement>(null);
  const hash = useHash();
  const [folded, setFolded] = useState(false);
  const [seen, setSeen] = useState<string[]>([]);
  const dark = theme ? theme === "dark" : prefersDark();
  const name = displayName(who);
  useEffect(() => { if (density) document.documentElement.dataset.density = density; else delete document.documentElement.dataset.density; }, [density]);
  useEffect(() => {
    const r = parse(hash);
    if (r.hub === "repo" && r.repo) setSeen((p) => [r.repo!, ...p.filter((x) => x !== r.repo)].slice(0, 5));
  }, [hash]);
  useEffect(() => {
    if (!onSearch) return;
    const on = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      onSearch();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [onSearch]);
  const repos = (recent ?? seen).slice(0, 5);
  const badge = needs ? <span className={`n${harm ? " hot" : ""}`}>{countText(needs)}<span className="sr"> need you</span></span> : null;
  const path = crumbs && crumbs.length > 1 ? crumbs : null;
  return (
    <div className={`app${open ? " open" : ""}${folded ? " folded" : ""}`}>
      <Sprite />
      <button className="skip" onClick={() => main.current?.focus()}>Skip to the page</button>
      <aside className="side" aria-label="Navigation" data-testid="side-bar">
        <div className="brand">
          <span className="logo" aria-hidden="true">L</span>
          {org && org.others?.length
            ? <Dropdown label="Organisations" triggerClass="org" trigger={<span className="cut">{org.name}</span>}>
                <a role="menuitemradio" aria-checked="true" href={hash || "#"}>{org.name}</a>
                {org.others.map((o) => <a key={o.name} role="menuitemradio" aria-checked="false" href={o.href}>{o.name}</a>)}
              </Dropdown>
            : <span className="org"><span className="cut">{org?.name ?? "Loki Hub"}</span></span>}
          <button className="foldbtn fold" onClick={() => setFolded(true)} aria-label="Fold the side bar"><Icon id="menu" /></button>
        </div>
        <nav className="nav" aria-label="Pages">
          {MENU.map((m) => (
            <a key={m.id} href={m.href} title={m.label} className={m.id === "needs" && needs ? "hot" : undefined} aria-current={menu === m.id ? "page" : undefined}>
              <Icon id={m.icon} /><span className="w">{m.label}</span>
              {m.id === "needs" ? badge : null}
            </a>
          ))}
          {views.length ? <p className="group">Views</p> : null}
          {views.map((v) => <a key={v.id} className="sub" href={v.href} title={v.label} aria-current={hash === v.href ? "true" : undefined}><span className="cut">{v.label}</span></a>)}
          {repos.length ? <p className="group">Recent</p> : null}
          {repos.map((r) => <a key={r} className="sub" href={href.repo(r)} title={r} aria-current={parse(hash).repo === r ? "true" : undefined}><span className="cut">{r}</span></a>)}
        </nav>
        <div className="foot">
          {runners ? <a className="live" href={href.settings("runners")} title={runners.live ? `${runners.live} runners live` : "No runner live"}><span className={`ldot${runners.live ? "" : " none"}`} /><span>{runners.live ? `${runners.live} ${runners.live === 1 ? "runner" : "runners"} live` : "No runner live"}</span></a> : null}
          {release ? <a className="upd" href={href.settings("hub")}>{release}.</a> : null}
          <Dropdown label="Your menu" up triggerClass="who" trigger={<><span className="face" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span><span className="cut">{name}</span>{who?.role ? <span className="role">{who.role}</span> : null}</>}>
            <button role="menuitemcheckbox" aria-checked={dark} onClick={onToggleTheme}>Dark theme</button>
            {onDensity ? <>
              <hr />
              <button role="menuitemradio" aria-checked={density !== "compact"} onClick={() => onDensity("comfortable")}>Comfortable</button>
              <button role="menuitemradio" aria-checked={density === "compact"} onClick={() => onDensity("compact")}>Compact</button>
            </> : null}
            {onKeys || onSignOut ? <hr /> : null}
            {onKeys ? <button role="menuitem" onClick={onKeys}>Keys</button> : null}
            {onSignOut ? <button role="menuitem" onClick={onSignOut}>Sign out</button> : null}
          </Dropdown>
        </div>
      </aside>
      <main className="main" ref={main} tabIndex={-1}>
        <header className="topbar" data-testid="top-bar">
          <button className="foldbtn foldopen" onClick={() => setFolded(false)} aria-label="Open the side bar"><Icon id="menu" /></button>
          {path
            ? <nav className="crumbs" aria-label="Where you are">
                <a className="crumbback" href={path[path.length - 2]!.href ?? "#"} aria-label={`Back to ${path[path.length - 2]!.label}`}><Icon id="back" /></a>
                {path.map((c, i) => i < path.length - 1
                  ? <span key={i} className="crumb">{c.href ? <a href={c.href} title={c.label}>{c.label}</a> : <span>{c.label}</span>}<span className="sep" aria-hidden="true"> /</span></span>
                  : <h1 key={i} className="cut" title={c.label}>{c.label}</h1>)}
              </nav>
            : <h1 title={title.length > 20 ? title : undefined}>{title}</h1>}
          <span className="spacer" />
          {onSearch ? <button className="gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="/ Shift+K Control+K Meta+K"><Icon id="search" /><span>Search</span><kbd>/</kbd></button> : null}
          {canStart ? <button className={`startbtn${startQuiet ? " quiet" : ""}`} onClick={onStart} aria-label="Start"><Icon id="plus" /><span>Start</span></button> : null}
        </header>
        {down ? <div className="err" role="status"><Say text={SERVICE_DOWN} /></div> : null}
        <Boundary at={hash}>{children}</Boundary>
      </main>
      <nav className="phonebar" aria-label="Main" data-testid="phone-bar">
        {PHONE.map((id) => { const m = entryOf(id); return <a key={id} href={m.href} aria-current={menu === id ? "page" : undefined}><Icon id={m.icon} /><span>{m.label}</span>{id === "needs" ? badge : null}</a>; })}
        <Dropdown label="More" up sheet triggerClass={MORE.includes(menu) ? "on" : ""} trigger={<><Icon id="menu" /><span>More</span></>}>
          {MORE.map((id) => { const m = entryOf(id); return <a key={id} role="menuitem" href={m.href} aria-current={menu === id ? "page" : undefined}>{m.label}</a>; })}
          <hr />
          <button role="menuitemcheckbox" aria-checked={dark} onClick={onToggleTheme}>Dark theme</button>
        </Dropdown>
      </nav>
    </div>
  );
}
