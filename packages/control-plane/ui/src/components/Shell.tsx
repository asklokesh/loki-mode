// The frame of every page, filled: the parts of components/Controls.tsx (Frame, SideBar, TopBar, PhoneBar) with the six entries, the one badge, views, recent repositories, runner health,
// the person's menu and where you are; the error boundary around the page; the toasts. A page says what it knows with useFrame.
// Also what the pages share and the parts do not hold: EmptyState (the Empty part in the words of an unmoved page), Said, Say, PartOfGoal, SignIn and RepoUnknown.
// Renders with no browser globals, so it can be drawn to static markup.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { href, parse } from "../lib/router";
import { crumbsOf, DEFAULT_VIEWS, entryOf, MENU, MORE, PHONE, type MenuId, type ViewLink } from "../lib/nav";
import { goalIdOf, SERVICE_DOWN } from "../lib/model";
import type { Density, Said as SaidOf, Theme } from "../lib/data";
import { Button, Frame, PhoneBar, SideBar, TextField, ToastHost, TopBar, useMedia, type MenuItem, type NavEntry } from "./Controls";
import { Icon, Logo, Sprite } from "./Icon";
import { ErrorBoundary } from "./Status";

export { Loading } from "./Status";

const hashNow = (): string => (typeof location === "undefined" ? "" : location.hash);
/** The address of the page, read again on every change (empty when there is no window). */
function useHash(): string {
  const [h, set] = useState(hashNow);
  useEffect(() => { const on = (): void => set(hashNow()); addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  return h;
}

/** An unmoved page with nothing to show: what that means in one sentence, and the one thing to do next. A moved page uses Empty (Status.tsx), which has a title too. */
export function EmptyState({ say, next = null }: { say: string; next?: ReactNode }) {
  return <div className="lk-empty lk-center nothing"><Icon id="inbox" /><p className="lk-f2">{say}</p>{next}</div>;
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

/** A tab the Hub does not know: a link opened from a terminal or another program, or a sign-in that is no longer good. The company sign-in when the Hub has one (GET /health sign_in),
 *  a field for a token, and, under a fold, the one command that signs in on the Hub's own machine (it opens a tab of its own). here: the Hub is on this computer. */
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
    <main className="lk-base lk-signin signin" data-testid="sign-in">
      <Logo />
      <h1>Sign in to Loki Hub</h1>
      <p className="lk-f2">This tab is not signed in to your Loki Hub.</p>
      {signIn ? <Button kind="main" href={signIn}>Sign in with your company account</Button> : null}
      <form onSubmit={submit}>
        <TextField label="Token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
        <Button kind={signIn ? "quiet" : "main"} type="submit">Sign in</Button>
      </form>
      {here
        ? <details><summary>On the Hub's own machine</summary><p><Say text="Run `loki dashboard` in a terminal. It opens the Hub in a new tab, signed in." /></p></details>
        : <p className="lk-f2">Ask the person who runs this Hub for its sign-in link, and open that.</p>}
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

/** What only the page knows and the frame shows: the title of the one thing it is about and its repository (the breadcrumbs), and that it holds the main button of the screen
 *  itself (Start turns quiet, so one filled button is on screen). A page calls it once; what it said goes when the page does. */
export type FrameSay = { title?: string | null; repo?: string | null; ownMain?: boolean };
const FrameTold = createContext<(s: FrameSay) => void>(() => undefined);
export function useFrame({ title = null, repo = null, ownMain = false }: FrameSay): void {
  const tell = useContext(FrameTold);
  useEffect(() => { tell({ title, repo, ownMain }); return () => tell({}); }, [tell, title, repo, ownMain]);
}

export function Shell({ menu, down = false, needs = 0, harm = false, canStart = true, open, onStart, theme, onTheme, onSearch, title, place, known = true, name = "Local owner", role = "", release = null, org = null, views = [], runners = null, density = "comfortable", onDensity, onKeys, onSignOut, children }: {
  /** the entry the address is marked under (lib/nav.ts menuOf) */ menu: MenuId; down?: boolean;
  /** how many things wait on a person: the one badge in the menu */ needs?: number;
  /** the queue holds an item that could cause harm: the badge turns red, and only then */ harm?: boolean;
  /** this viewer may put work in from here (WorkCaps.start); false draws no Start button */ canStart?: boolean;
  /** a run, piece of work or goal is open beside its list (phone: the detail shows alone) */ open: boolean;
  onStart: () => void; theme: Theme; onTheme?: (t: Theme) => void;
  /** opens "Search or do anything" (key / or Cmd K); without it the search field is not drawn */ onSearch?: () => void;
  /** the page title; it stands alone in the top bar on a page of the menu */ title: string;
  /** the title and repository of the open thing until its page says them (useFrame) */ place?: { title?: string | null; repo?: string | null };
  /** false: this Hub has no repository of the name in the address, so it is not kept under Recent */ known?: boolean;
  /** the person's name and role as the server says them (GET /v1/me) */ name?: string; role?: string;
  /** E3: "11.220.0 is available; this Hub runs 11.212.1" (model.ts releaseLine), shown small at the foot of the side bar; null hides it */ release?: string | null;
  /** the organisation; its menu shows only when the viewer has others */ org?: { name: string; menu?: MenuItem[] } | null;
  /** the person's saved views of Work, after the three that ship */ views?: readonly ViewLink[];
  /** how many runners are live, for the foot of the side bar; null draws nothing */ runners?: number | null;
  density?: Density; onDensity?: (d: Density) => void; onKeys?: () => void; /** only for a sign-in: the Hub's own token has no end */ onSignOut?: () => void;
  children: ReactNode;
}) {
  const hash = useHash(), route = parse(hash), narrow = useMedia("(max-width:1023px)");
  const [folded, setFolded] = useState(false), [seen, setSeen] = useState<string[]>([]), [told, setTold] = useState<FrameSay>({});
  const here = route.hub === "repo" && known ? route.repo : undefined;
  useEffect(() => { if (here) setSeen((p) => [here, ...p.filter((x) => x !== here)].slice(0, 5)); }, [here]);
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
  const entry = (id: MenuId): NavEntry => ({ ...entryOf(id), ...(id === "needs" ? { count: needs, hot: harm } : {}) });
  const themes: MenuItem[] = onTheme ? [{ group: "Theme" }, ...([["System", null], ["Light", "light"], ["Dark", "dark"]] as const).map(([label, t]): MenuItem => ({ label, checked: theme === t, onSelect: () => onTheme(t) }))] : [];
  const person: MenuItem[] = [
    ...themes,
    ...(onDensity ? [{ group: "Density" }, { label: "Comfortable", checked: density !== "compact", onSelect: () => onDensity("comfortable") }, { label: "Compact", checked: density === "compact", onSelect: () => onDensity("compact") }] : []),
    ...(onKeys || onSignOut ? ["line" as const] : []),
    ...(onKeys ? [{ label: "Keys", icon: "key" as const, hint: "?", onSelect: onKeys }] : []),
    ...(onSignOut ? [{ label: "Sign out", onSelect: onSignOut }] : []),
  ];
  return (
    <Frame folded={folded} open={open}
      side={<SideBar entries={MENU.map((m) => entry(m.id))} current={menu} onFold={() => setFolded(true)} org={org ?? { name: "Loki Hub" }}
        views={[...DEFAULT_VIEWS, ...views].map((v) => ({ ...v, current: hash === v.href }))} recent={seen.map((r) => ({ label: r.split("/").pop()!, title: r, href: href.repo(r), current: here === r }))}
        runners={runners === null ? undefined : { text: runners ? `${runners} ${runners === 1 ? "runner" : "runners"} live` : "No runner live", tone: runners ? "ok" : "warn", href: href.settings("runners") }}
        note={release ? { text: `${release}.`, href: href.settings("hub") } : undefined} person={{ name, role: role && role[0]!.toUpperCase() + role.slice(1), menu: person }} />}
      top={<TopBar crumbs={crumbsOf(route, { title: told.title ?? place?.title, repo: told.repo ?? place?.repo }) ?? [{ label: title }]} onSearch={onSearch} onStart={onStart} canStart={canStart} quietStart={told.ownMain} unfold={folded && !narrow ? () => setFolded(false) : undefined} />}
      phone={<PhoneBar entries={PHONE.map(entry)} current={menu} more={{ current: MORE.includes(menu), items: [...MORE.map((id): MenuItem => { const m = entryOf(id); return { label: m.label, icon: m.icon, href: m.href }; }), ...themes] }} />}>
      <Sprite />
      {down ? <p className="lk-note lk-bad lk-down" role="status"><Icon id="alert" tone="bad" /><span><Say text={SERVICE_DOWN} /></span></p> : null}
      <ErrorBoundary at={hash}><FrameTold value={setTold}>{children}</FrameTold></ErrorBoundary>
      <ToastHost />
    </Frame>
  );
}
