// The frame of every page, filled: the parts of components/Controls.tsx (Frame, SideBar, TopBar, PhoneBar) with the three entries, the one badge, New work, recent work, Stop everything, More,
// the person's menu (runner health is in it) and where you are; the error boundary around the page; the toasts. A page says what it knows with useFrame.
// Also what the pages share and the parts do not hold: Said, Say, PartOfGoal and RepoUnknown. The sign-in page is components/SignIn.tsx.
// Renders with no browser globals, so it can be drawn to static markup.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { href, parse, useHash } from "../lib/router";
import { crumbsOf, entryOf, MENU, MORE_LINKS, PHONE, type MenuId } from "../lib/nav";
import { goalIdOf, SERVICE_DOWN } from "../lib/model";
import type { Density, Said as SaidOf, Theme } from "../lib/data";
import { Button, Frame, MenuButton, PhoneBar, SideBar, ToastHost, TopBar, useMedia, type MenuItem, type NavEntry } from "./Controls";
import { MEDIA, useTouch } from "../lib/touch";
import { Icon, Logo, Sprite } from "./Icon";
import type { MarkState } from "./Mark";
import { Count, Empty, ErrorBoundary, Note, Time, UnreadableNote } from "./Status";
import type { StopView } from "../api";

export { Loading } from "./Status";
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const STOPPED: Partial<Record<StopView["kind"], string>> = { all: "Everything is stopped", org: "An organisation is stopped", goal: "A goal is stopped" };
export const NEW_WORK = "New work";

/** A change whose id is program-<16 hex> is one part of a long goal: the words, and the link to that goal (a link only when asked for one: a row of a list is itself a link). */
export function PartOfGoal({ changeId, link = true }: { changeId: string | null | undefined; link?: boolean }) {
  const id = goalIdOf(changeId);
  if (!id) return null;
  return link ? <a className="lk-link" href={href.goal(id)}>Part of a long goal</a> : <span>Part of a long goal</span>;
}
/** What came of an action (lib/data.ts useAct); nothing before there is any. */
export const Said = ({ said }: { said: SaidOf }) => (said ? <Note tone={said.bad ? "bad" : said.warn ? "warn" : "ok"}>{said.t}</Note> : null);
/** A sentence that names a command between backticks: the command is drawn as one. */
export const Say = ({ text }: { text: string }) => <>{text.split("`").map((s, i) => (i % 2 ? <span key={i} className="lk-mono">{s}</span> : s))}</>;

/** The page of a name this Hub cannot match to a repository: plain words and the way to start, not an error. It never says Loki did not work there: work
 *  from a folder that is gone, or from before the Hub's database, can be missing here. children: what still works for it. */
/** limited: a person of an organisation, who is told no more than that there is no such repository they can see. */
export function RepoUnknown({ onHandIn, limited = false, children = null }: { onHandIn: () => void; limited?: boolean; children?: ReactNode }) {
  return (
    <div className="lk-scroll"><div className="lk-pad">
      <Empty title={limited ? "There is no repository with this name that you can see." : "This Hub has no work under this repository name."} action={<Button kind="main" onClick={onHandIn}>{NEW_WORK}</Button>} />
      {children}
    </div></div>
  );
}

/** What only the page knows and the frame shows: the title of the one thing it is about and its repository (the breadcrumbs), and that it holds the main button of the screen
 *  itself (ownMain). A page calls it once; what it said goes when the page does. */
export type FrameSay = { title?: string | null; repo?: string | null; ownMain?: boolean };
const FrameTold = createContext<(s: FrameSay) => void>(() => undefined);
export function useFrame({ title = null, repo = null, ownMain = false }: FrameSay): void {
  const tell = useContext(FrameTold);
  useEffect(() => { tell({ title, repo, ownMain }); return () => tell({}); }, [tell, title, repo, ownMain]);
}

/** One of the last pieces of work, as the side bar draws it. */
export interface RecentWork { id: string; title: string; href: string }

export function Shell({ menu, down = false, needs = 0, canStart = true, open, onStart, theme, onTheme, onSearch, title, place, name = "Local owner", role = "", release = null, org = null, recent = [], onStop, stopped = false, stops = [], stale = null, needsStale = null, cut = null, onRetry, runners = null, density = "comfortable", onDensity, onKeys, onSignOut, children }: {
  /** the entry the address is marked under (lib/nav.ts menuOf) */ menu: MenuId | "more"; down?: boolean;
  /** how many things wait on a person: the one badge in the menu; null: not read */ needs?: number | null;
  /** the menu draws one count, so nothing here reads it */ harm?: boolean;
  /** this viewer may put work in from here (WorkCaps.start); false draws no New work button */ canStart?: boolean;
  /** a run, piece of work or goal is open beside its list (phone: the detail shows alone) */ open: boolean;
  onStart: () => void; theme: Theme; onTheme?: (t: Theme) => void;
  /** opens "Search or do anything" (key / or Cmd K); without it the search field is not drawn */ onSearch?: () => void;
  /** the page title; it stands alone in the top bar on a page of the menu */ title: string;
  /** the title and repository of the open thing until its page says them (useFrame) */ place?: { title?: string | null; repo?: string | null };
  /** the person's name and role as the server says them (GET /v1/me) */ name?: string; role?: string;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the side bar; null hides it */ release?: string | null;
  /** the organisation; its menu shows only when the viewer has others */ org?: { name: string; menu?: MenuItem[] } | null;
  /** the last pieces of work */ recent?: readonly RecentWork[];
  /** asks to stop everything (the page opens its dialog); absent draws no button */ onStop?: () => void; /** a stop is in force */ stopped?: boolean;
  /** the Hub's stops; those in force for everything, an organisation or a goal are said above the page */ stops?: readonly StopView[];
  /** the last refresh of the lists failed; at: when what is shown was read */ stale?: { at: number | null } | null;
  /** the count of what needs a person could not be read again: when the one shown was read */ needsStale?: number | null;
  /** the run list was cut short (lib/data.ts) */ cut?: { shown: number; total: number } | null;
  onRetry?: () => void;
  /** how many runners are live, a line in the person's menu; null draws nothing */ runners?: number | null;
  density?: Density; onDensity?: (d: Density) => void; onKeys?: () => void; /** ends this browser's sign-in (a person's, or the owner's, the Hub's own token too) */ onSignOut?: () => void;
  children: ReactNode;
}) {
  const hash = useHash(), route = parse(hash), narrow = useMedia(MEDIA.narrow), phone = useMedia(MEDIA.phone), touch = useTouch();
  const [folded, setFolded] = useState(false);
  // A previous detail's effect can outlive navigation. Never borrow its title or action.
  const [report, setReport] = useState<{ at: string; value: FrameSay } | null>(null);
  const tell = useCallback((value: FrameSay) => setReport({ at: hash, value }), [hash]);
  const told: FrameSay = report?.at === hash ? report.value : {};
  useEffect(() => {
    if (!onSearch) return;
    const on = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement;
      if (e.isComposing || e.defaultPrevented || e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      onSearch();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [onSearch]);
  const entry = (id: MenuId): NavEntry => ({ ...entryOf(id), ...(id === "home" ? { count: needs } : {}) });
  const themes: MenuItem[] = onTheme ? [{ group: "Theme" }, ...([["System", null], ["Light", "light"], ["Dark", "dark"]] as const).map(([label, t]): MenuItem => ({ label, checked: theme === t, onSelect: () => onTheme(t) }))] : [];
  const density_: MenuItem[] = onDensity ? [{ group: "Density" }, { label: "Comfortable", checked: density !== "compact", onSelect: () => onDensity("comfortable") }, { label: "Compact", checked: density === "compact", onSelect: () => onDensity("compact") }] : [];
  const out: MenuItem[] = onSignOut ? [{ label: "Sign out", onSelect: onSignOut }] : [];
  const keys: MenuItem[] = onKeys && !touch ? [{ label: "Keyboard shortcuts", icon: "key", hint: "?", onSelect: onKeys }] : [];
  const runnersLine: MenuItem[] = runners === null ? [] : [{ label: runners ? `${runners} ${runners === 1 ? "runner" : "runners"} live` : "No runner live", href: href.settings("runners") }];
  const links: MenuItem[] = MORE_LINKS.map((m): MenuItem => ({ label: m.label, icon: m.icon, href: m.href }));
  const find: MenuItem[] = onSearch ? [{ label: "Search", icon: "search", hint: "/", onSelect: onSearch }] : [];
  // once stopped, the entry only leads to where the stop is shown: a second press never stops again
  const stop: MenuItem[] = !onStop ? [] : stopped ? [{ label: "Everything is stopped", icon: "stop", href: href.settings("runners") }] : [{ label: "Stop everything", icon: "stop", harm: true, onSelect: onStop }];
  const repos = entryOf("repos");
  // The More sheet: what the side bar holds and the phone bar has no room for. The rail of a tablet, and of a phone on its side, opens the same list from the person's entry.
  const groups: { heading?: string; items: MenuItem[] }[] = [
    { heading: "Places", items: [{ label: repos.label, icon: repos.icon, href: repos.href }, ...links, ...find, ...stop] },
    { heading: "Yours", items: org?.menu ?? [] },
    { heading: "This Hub", items: [...runnersLine, ...themes, ...density_, ...(release ? [{ label: `${release}.`, href: href.settings("hub") }] : []), ...keys, ...out] },
  ];
  const rail = narrow || folded;
  const person: MenuItem[] = rail && !phone
    ? groups.flatMap((g): MenuItem[] => (g.items.length ? [{ group: g.heading! }, ...g.items] : []))
    : [...runnersLine, ...themes, ...density_, ...(keys.length || out.length ? ["line" as const] : []), ...keys, ...out];
  const onNew = canStart ? onStart : undefined;
  const crumbs = crumbsOf(route, { title: told.title ?? place?.title, repo: told.repo ?? place?.repo }) ?? [{ label: title }];
  const titled = !!told.title || route.hub === "home";
  const active = route.hub === "deploys" ? "#live" : route.hub === "montrics" ? "#montrics" : "#settings";
  const history = recent.filter((r) => r.href);
  const more: MenuItem[] = [
    ...(history.length ? [{ group: "Recent" }, ...history.map((r) => ({ label: r.title || "Work with no title", href: r.href })), "line" as const] : []),
    ...(release ? [{ label: release, href: href.settings("hub") }] : []),
    { label: "Use compact navigation", icon: "fold", onSelect: () => setFolded(true) },
    ...stop,
  ];
  const mast = (
    <header className="lk-mast lk-top" data-testid="side-bar">
      <Logo /><b>Autonomi</b>
      {org ? <><span className="lk-f3" aria-hidden="true">/</span>{org.menu?.length
        ? <MenuButton bare="lk-org" items={org.menu} ariaLabel="Organisation" chevron><span className="lk-cut">{org.name}</span></MenuButton>
        : <span className="lk-cut" title={org.name}>{org.name}</span>}</> : null}
      <nav className="lk-tabs nav" aria-label="Workspace">
        {MENU.map((m) => <a key={m.id} href={m.href} aria-current={menu === m.id ? (open ? "location" : "page") : undefined}><Icon id={m.icon} /><span className="w">{m.label}</span>{m.id === "home" && needs !== 0 ? <Count n={needs} say="need you" /> : null}</a>)}
      </nav>
      <nav className="lk-tabs" aria-label="Delivery and administration">
        {MORE_LINKS.map((m) => <a key={m.href} className="lk-line" href={m.href} aria-current={menu === "more" && active === m.href ? "page" : undefined}><Icon id={m.icon} />{m.label}</a>)}
      </nav>
      <span className="lk-grow" />
      {onSearch ? <button type="button" className="lk-find gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="/ Shift+K Control+K Meta+K" data-testid="search-field"><Icon id="search" /><span className="lk-mast-label">Search</span><kbd className="lk-kbd">/</kbd></button> : null}
      {onNew ? <button type="button" className="lk-btn lk-mast-new" aria-label={NEW_WORK} onClick={onNew}><Icon id="plus" /><span className="lk-mast-label">{NEW_WORK}</span></button> : null}
      <MenuButton align="end" items={more} ariaLabel="More" />
      {person.length ? <MenuButton align="end" bare="lk-face lk-big" items={[{ group: [name, role].filter(Boolean).join(" · ") }, ...person]} ariaLabel={`Your menu, ${name}`}>{name.slice(0, 1).toUpperCase()}</MenuButton> : null}
    </header>
  );
  const inForce = stops.filter((x) => !x.lifted_at && STOPPED[x.kind]).sort((a, b) => Number(b.kind === "all") - Number(a.kind === "all"));
  const retry = onRetry ? <>{" "}<Button small onClick={onRetry}>Try again</Button></> : null;
  return (
    <Frame folded={folded} open={open}
      side={rail ? <SideBar entries={MENU.map((m) => entry(m.id))} current={menu} org={org ?? { name: "Loki Hub" }}
        onNew={onNew} quietNew={!!told.ownMain || (menu === "home" && canStart)} recent={recent} onStop={onStop} stopped={stopped} more={[...links, ...find]}
        note={release ? { text: `${release}.`, href: href.settings("hub") } : undefined} person={{ name, role: role && role[0]!.toUpperCase() + role.slice(1), menu: person }} /> : mast}
      top={rail || !titled || crumbs.length > 1 ? <TopBar banner={rail} crumbs={crumbs} titled={titled} onSearch={rail ? onSearch : undefined} unfold={folded && !narrow ? () => setFolded(false) : undefined} /> : null}
      phone={<PhoneBar entries={PHONE.map(entry)} current={menu} onNew={onNew} more={{ current: menu === "more" || menu === "repos", groups: groups.filter((g) => g.items.length > 0) }} />}>
      <Sprite />
      {down ? <p className="lk-note lk-bad lk-down" role="status"><span><Say text={SERVICE_DOWN} /></span></p> : null}
      {inForce.slice(0, 3).map((x) => <p key={x.id} className="lk-note lk-bad lk-down" role="status"><span>{STOPPED[x.kind]}{x.reached?.not_reached?.length ? ", not yet confirmed everywhere" : ""}. Stopped by {x.by}, <Time at={x.at} />. <a className="lk-link" href={href.settings("runners")}>Manage stops</a></span></p>)}
      {inForce.length > 3 ? <p className="lk-note lk-down"><a className="lk-link" href={href.settings("runners")}>{inForce.length - 3} more stops are in force</a></p> : null}
      {stale ? <p className="lk-note lk-bad lk-down" role="status"><span>Could not refresh. {stale.at === null ? "Some lists may be missing." : `Showing what was read at ${clock(stale.at)}.`}{retry}</span></p> : null}
      {needsStale !== null && !stale ? <p className="lk-note lk-bad lk-down" role="status"><span>Could not refresh what needs you. The count was read at {clock(needsStale)}.{retry}</span></p> : null}
      {cut && (menu === "repos" || menu === "home") ? <p className="lk-note lk-down">Read the newest {cut.shown} of {cut.total} runs, so the list of repositories may be incomplete.</p> : null}
      <ErrorBoundary at={hash}><FrameTold value={tell}>{children}</FrameTold></ErrorBoundary>
      <ToastHost><UnreadableNote /></ToastHost>
    </Frame>
  );
}
