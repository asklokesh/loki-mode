// The whole UI: load the runs once, pick the pane from the address, draw it inside the shell. "Search or do anything" opens on K and Cmd or Ctrl K.
import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { RepoUnknown, Shell } from "./components/Shell";
import { Button, Dialog, toast, useMedia } from "./components/Controls";
import { ErrorNote, FactList, Loading } from "./components/Status";
import { Home } from "./components/Home";
import { clearStartMemory } from "./lib/started";
import { authToken, getGoalAssignments, getService, getWorkCaps, goalAssignmentInboxAvailable, signOut } from "./api";
import { recentWork, useAfterContent, useAsks, useData, useDoor, readGoals, useGoals, useNeeds, useRepoKnown, useSide, useStops, useTenancy, useViewer } from "./lib/data";
import { MEDIA, useLive } from "./lib/touch";
import { goalTitle, mayAdminister, releaseLine, repoName, runTitle, tabTitle, TITLES, VIEWS, type ListView, type View } from "./lib/model";
import { forgetWorkReturns, menuOf, readWorkReturn, rememberWorkReturn, safeWorkReturn, withWorkReturn, workViewerDigest } from "./lib/nav";
import { usePulse } from "./lib/pulse";
import { digest } from "./lib/stream";
// Loaded with the app for its listener: a tapped notice tells the open page where to go, whether or not Settings was opened.
import "./lib/push";
import { href, HUB_TITLES, parse, useRoute, withQuery, type AboutPart, type RepoTab, type SettingsPart, type SettingsTab } from "./lib/router";

const isListView = (v: View): v is ListView => v in VIEWS;

// Each page is a part of its own, asked for when it is first opened. Shell and Home come with the first script.
const LAST_PART = "loki.part", parts = new Map<string, () => Promise<unknown>>();
const lastPart = ((): string | null => { try { return localStorage.getItem(LAST_PART); } catch { return null; } })(); // read before this visit writes its own
const Again = createContext<() => void>(() => undefined);
function PartMissing() {
  const again = useContext(Again);
  return <div className="lk-scroll"><div className="lk-pad"><ErrorNote what="This page did not load. Check the connection." action={<Button onClick={again}>Try again</Button>} /></div></div>;
}
/** page false: a part drawn inside a page, so it is not remembered as the page opened last. */
function lazyPage<P extends object>(name: string, load: () => Promise<ComponentType<P>>, page = true): ComponentType<P> {
  let retried = false;
  // A browser may remember that a part failed and answer the same again: a retry that fails while online loads the Hub again, at the same address.
  const make = () => lazy(() => load().then((c) => ({ default: c }), () => { if (retried && navigator.onLine) location.reload(); return { default: PartMissing as ComponentType<P> }; }));
  let Part = make();
  parts.set(name, load);
  return function Page(props: P) {
    const [, draw] = useState(0);
    useEffect(() => { if (page) try { localStorage.setItem(LAST_PART, name); } catch { /* private window: nothing is remembered */ } }, []);
    const Drawn = Part as unknown as ComponentType<P>;
    return <Again.Provider value={() => { retried = true; Part = make(); draw((n) => n + 1); }}><Drawn {...props} /></Again.Provider>;
  };
}
const Setup = lazyPage("setup", () => import("./components/Setup").then((m) => m.default));
const WorkList = lazyPage("work", () => import("./components/WorkList").then((m) => m.WorkList));
const WorkDetail = lazyPage("run", () => import("./components/WorkDetail").then((m) => m.WorkDetail));
const WorkPage = lazyPage("piece", () => import("./components/WorkDetail").then((m) => m.WorkPage));
const Montrics = lazyPage("montrics", () => import("./components/Montrics").then((m) => m.Montrics));
const Settings = lazyPage("settings", () => import("./components/Settings").then((m) => m.Settings));
const Repos = lazyPage("repos", () => import("./components/Repos").then((m) => m.Repos));
const Repo = lazyPage("repo", () => import("./components/Repo").then((m) => m.Repo));
const Checks = lazyPage("checks", () => import("./components/Checks").then((m) => m.Checks));
const Goals = lazyPage("goals", () => import("./components/Goals").then((m) => m.Goals));
const Knowledge = lazyPage("knowledge", () => import("./components/Knowledge").then((m) => m.Knowledge));
const Deploys = lazyPage("deploys", () => import("./components/Deploys").then((m) => m.Deploys));
const Moves = lazyPage("moves", () => import("./components/Moves").then((m) => m.Moves));
const Holes = lazyPage("holes", () => import("./components/Holes").then((m) => m.Holes));
const Wide = lazyPage("wide", () => import("./components/Wide").then((m) => m.Wide));
// Parts most opens never show. The sign-in ones are one module, so asking for one of them brings all.
const signIn = () => import("./components/SignIn"), palette = () => import("./components/Palette");
const SignIn = lazyPage("signin", () => signIn().then((m) => m.SignIn), false);
const Join = lazyPage("join", () => signIn().then((m) => m.Join), false);
const LinkIn = lazyPage("link", () => signIn().then((m) => m.LinkIn), false);
const Restarting = lazyPage("restarting", () => signIn().then((m) => m.Restarting), false);
const NoRights = lazyPage("norights", () => signIn().then((m) => m.NoRights), false);
const AllowBrowser = lazyPage("allowbrowser", () => signIn().then((m) => m.AllowBrowser), false);
const ConnectComputer = lazyPage("connectcomputer", () => signIn().then((m) => m.ConnectComputer), false);
const NewWork = lazyPage("newwork", () => import("./components/StartBox").then((m) => m.NewWork), false);
const StopEverything = lazyPage("stop", () => import("./components/Runners").then((m) => m.StopEverything), false);
const VerifySetup = lazyPage("verifysetup", () => import("./components/VerifySetup").then((m) => m.VerifySetup), false);
/** A part drawn before there is a shell. */
const alone = (part: ReactNode) => <Suspense fallback={<Loading what="Reading" />}>{part}</Suspense>;

/** Once the first page has its content (useAfterContent) and the browser is idle, the parts of Work, Deploys and the page opened last, so the bottom bar answers at once. None when the connection asks to save data. */
function useWarmParts(drawn: boolean): void {
  useEffect(() => {
    if (!drawn) return;
    signIn().catch(() => undefined); // asked even when saving data: the page shown while the Hub restarts cannot be fetched then
    if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const ask = (): void => { for (const name of new Set(["work", "deploys", "newwork", lastPart])) if (name) parts.get(name)?.().catch(() => undefined); palette().catch(() => undefined); };
    if (typeof requestIdleCallback === "function") { const id = requestIdleCallback(ask); return () => cancelIdleCallback(id); }
    const t = setTimeout(ask, 1500);
    return () => clearTimeout(t);
  }, [drawn]);
}

const notSaved = (what: "theme" | "density"): void => toast({ text: `The ${what} is changed here, but the Hub did not save it.`, error: true });

export function App() {
  const d = useData();
  // the shell's own reads (release, start rights, runners, views, stops) and the warming of parts come after the page's content
  const later = useAfterContent(!d.loading && !d.signedOut && !d.forbidden && !d.accessChanged);
  useWarmParts(later);
  const route = useRoute();
  const { me, theme, setTheme, toggleTheme, density, setDensity } = useViewer(notSaved);
  const tenancy = useTenancy();
  // Keep list context within one viewer, but discard stale UI on a change of identity or scope.
  const { who } = tenancy;
  const viewerScope = JSON.stringify([tenancy.on, who?.kind, who?.actor, who?.org, who?.user, who?.role, who?.token_id,
    who?.scopes, who?.held_to, who?.company, me?.kind, me?.org, me?.name, me?.role]);
  const assignmentOwner = tenancy.state === "ready" && who?.kind === "owner";
  const [assignmentsFor, setAssignmentsFor] = useState<string | null>(null);
  useEffect(() => {
    if (!assignmentOwner || d.restarting || d.signedOut || d.forbidden || d.accessChanged) { setAssignmentsFor(null); return; }
    let current = true, generation = 0;
    const refresh = () => {
      const id = ++generation;
      setAssignmentsFor(null);
      void getGoalAssignments().then(data => {
        if (current && generation === id) setAssignmentsFor(goalAssignmentInboxAvailable(data) ? viewerScope : null);
      }, () => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { current = false; window.removeEventListener("focus", refresh); };
  }, [assignmentOwner, viewerScope, d.restarting, d.signedOut, d.forbidden, d.accessChanged]);
  const assignmentInbox = assignmentOwner && !d.restarting && !d.signedOut && !d.forbidden && !d.accessChanged &&
    assignmentsFor === viewerScope ? href.goalAssignments() : undefined;
  // E3: the newer-release line in the sidebar; read at load, when the page is looked at again and hourly (the server answers from its update-check cache, never waiting on the registry)
  const [release, setRelease] = useState<string | null>(null), askedAgain = useRef(false);
  const readRelease = (): Promise<void> => {
    return getService().then((s) => {
      setRelease(releaseLine(s));
      // a server whose cache was cold answers null while its registry read runs: ask once more shortly after
      if (s.latest_version || askedAgain.current) return;
      askedAgain.current = true;
      setTimeout(readRelease, 15_000);
    }, () => undefined);
  };
  useLive(readRelease, 3_600_000, later);
  // A pending intent belongs only to the person who opened it.
  const [startScope, setStartScope] = useState<string | null>(null);
  const canStart = later && tenancy.state === "ready" && startScope === viewerScope;
  const canStartRef = useRef<string | null>(null);
  canStartRef.current = canStart ? viewerScope : null;
  useEffect(() => {
    setStartScope(null);
    if (!later || tenancy.state !== "ready") return;
    let live = true, generation = 0;
    const read = () => { const request = ++generation; void getWorkCaps().then((c) => {
      if (live && generation === request) setStartScope(c?.start === true ? viewerScope : null);
    }, () => { if (live && generation === request) setStartScope(null); }); };
    read();
    window.addEventListener("online", read);
    return () => { live = false; window.removeEventListener("online", read); };
  }, [later, viewerScope, tenancy.state]);
  const [newIntent, setNewIntent] = useState<string | null>(null);
  const newOpen = canStart && newIntent === viewerScope;
  const setNewOpen = (v: boolean): void => setNewIntent(v ? canStartRef.current : null);
  const [newRepo, setNewRepo] = useState<string | null>(null); // a repository page's New work names its repository for the dialog
  const [palOpen, setPalOpen] = useState(false), [keysOpen, setKeysOpen] = useState(false);
  const [last, setLast] = useState<ListView>(() => (route.run || route.work ? "all" : isListView(route.view) ? route.view : "needs")); // the list a run was opened from, for the back link
  useEffect(() => { if (!route.run && !route.work && (!route.hub || route.hub === "home") && isListView(route.view)) setLast(route.view); }, [route.view, route.run, route.work, route.hub]);
  // A verified assignment hop keeps its exact goal return only within this viewer.
  const assignmentReturn = useRef<{ scope: string; source: string; run: string; goal: string; repo: string; item: string; change?: string } | null>(null);
  // Keep the originating Work list or Home panel within this tab.
  const previousList = useRef<{ scope: string; address: string } | null>(null);
  const savedViewer = useRef<{ scope: string; digest: string } | null>(null);
  const [workViewer, setWorkViewer] = useState<{ scope: string; digest: string } | null>(null);
  const [workReturn, setWorkReturn] = useState<{ viewer: string; address: string; id: string } | null>(null);
  const returnScope = tenancy.state === "ready" && !d.signedOut && !d.forbidden && !d.accessChanged &&
    (who?.kind === "owner" || (who?.kind === "user" && !!who.actor)) ? viewerScope : null;
  useEffect(() => {
    let live = true;
    const prior = savedViewer.current;
    if (prior && prior.scope !== returnScope) {
      forgetWorkReturns(prior.digest);
      savedViewer.current = null;
    }
    if (!returnScope) return;
    void workViewerDigest(returnScope).then(digest => {
      if (!live) return;
      const next = { scope: returnScope, digest };
      savedViewer.current = next;
      setWorkViewer(next);
    }, () => { /* Secure storage is optional. Same-tab return stays in memory. */ });
    return () => { live = false; };
  }, [returnScope]);
  const returnViewer = returnScope && workViewer?.scope === returnScope ? workViewer.digest : null;
  const safeList = safeWorkReturn(route);
  useEffect(() => {
    if (!returnViewer || !safeList) return;
    const id = rememberWorkReturn(returnViewer, safeList);
    if (id) setWorkReturn({ viewer: returnViewer, address: safeList, id });
  }, [returnViewer, safeList]);
  const returnToken = returnViewer && workReturn?.viewer === returnViewer && workReturn.address === safeList ? workReturn.id : null;
  const detailReturn = returnViewer && (route.run || route.work || route.goal) && route.query?.back ? readWorkReturn(returnViewer, route.query.back) : null;
  const openedAssignment = assignmentReturn.current;
  if (openedAssignment) {
    const origin = parse(openedAssignment.goal);
    const atGoal = route.goal === origin.goal && (!route.query?.repo || route.query.repo === origin.query?.repo);
    const atRun = route.run?.source === openedAssignment.source && route.run.run === openedAssignment.run;
    if (d.signedOut || d.forbidden || d.accessChanged || openedAssignment.scope !== viewerScope || (!atGoal && !atRun))
      assignmentReturn.current = null;
  }
  if (d.signedOut || d.forbidden || d.accessChanged) previousList.current = null;
  else if (!route.run && !route.work && !route.goal) {
    previousList.current = route.hub === "home" || (route.hub === "settings" && route.tab === "audit") || (!route.hub && route.state && !route.query?.["open"])
      ? { scope: viewerScope, address: location.hash || href.home() } : null;
  }
  const backHref = previousList.current?.scope === viewerScope ? previousList.current.address : detailReturn ?? href.view(last);
  const backRoute = parse(backHref), backLabel = backRoute.hub === "home" ? "Home" : backRoute.hub === "settings" ? "Audit log" : backRoute.state === "needs" ? TITLES.needs : backRoute.state === "done" ? "Done" : TITLES[backRoute.view];
  const lastRef = useRef(backHref); lastRef.current = backHref;
  // the palette's part is asked when it is first wanted; a press before it arrived stays in palOpen (or keysOpen) and opens it then
  const [pal, setPal] = useState<Awaited<ReturnType<typeof palette>> | null>(null), newSeen = useRef(false);
  if (newOpen) newSeen.current = true; // once opened, the dialog stays mounted and keeps what was typed
  useEffect(() => {
    if (pal || !(palOpen || keysOpen)) return;
    palette().then(setPal, () => { setPalOpen(false); setKeysOpen(false); toast({ text: "This did not load. Check the connection.", error: true }); });
  }, [pal, palOpen, keysOpen]);
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      // Cmd or Ctrl K opens the palette from anywhere, even a text box; a plain capital K (Shift K) when not typing. Lower-case k still steps up the list.
      if (e.isComposing || e.defaultPrevented) return;
      const target = e.target as HTMLElement;
      const typing = target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey && !document.querySelector("dialog[open]")) { e.preventDefault(); setPalOpen(true); return; }
      if (e.key === "K" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && !document.querySelector("dialog[open]")) { e.preventDefault(); setPalOpen(true); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || typing || document.querySelector("dialog[open]")) return;
      if (e.key === "n") { e.preventDefault(); setNewOpen(true); return; }
      if (e.key === "?") { e.preventDefault(); setKeysOpen(true); return; }
      // j and k step through the rows on screen: a table takes its own first (Table.tsx), a list of one-line rows is stepped here, by each row's link or button
      if ((e.key === "j" || e.key === "k") && !e.defaultPrevented && !(e.target as HTMLElement).closest("[role=menu],[role=listbox]")) {
        const rows = [...document.querySelectorAll<HTMLElement>("main [data-testid=list-row]")].flatMap((r) => (r.checkVisibility() ? (r.matches("a,button") ? r : r.querySelector<HTMLElement>("a,button")) ?? [] : [])), i = rows.indexOf(document.activeElement as HTMLElement);
        rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "j" ? 1 : -1)))]?.focus();
        return;
      }
      // a digit opens that section of the open run; Escape goes back to the list.
      const at = parse(location.hash), cur = at.run ?? at.work ?? at.goal ?? (at.view === "org" ? at.org : null);
      if (cur && /^[1-9]$/.test(e.key)) {
        // beside its list the piece has tabs of its own, and the digits are theirs
        const tab = (document.querySelector('[data-testid="detail-page"]') ?? document).querySelectorAll<HTMLAnchorElement>(".lk-tabs a, .tabs:not(.views) a")[Number(e.key) - 1];
        if (tab) { e.preventDefault(); location.hash = tab.getAttribute("href")!; }
      } else if (cur && e.key === "Escape" && at.goal) { e.preventDefault(); location.hash = lastRef.current; }
      else if (cur && e.key === "Escape" && (at.run || at.work)) { e.preventDefault(); location.hash = lastRef.current; }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);

  // The goals are read apart (lib/data.ts useGoals) and never held up for; once the Hub has read them its lists and counts hold them, so both are asked again then.
  const goalsRead = useGoals(d.tick), allGoals = goalsRead.data?.programs, pulse = usePulse();
  // the goals move the tick when they read differently; when the Hub last asked (read_at) is not a difference
  const goalsMark = digest(JSON.stringify(allGoals ?? [], (k, v: unknown) => (k === "read_at" ? undefined : v))), tick = `${d.tick} ${goalsMark} ${pulse}`;
  // Leaving a goal's page is when an answer may have just been sent: read again at once, so Needs you never says a question waits that was answered.
  const wasGoal = useRef(false);
  useEffect(() => { const on = route.hub === "goals" && !!route.goal; if (wasGoal.current && !on) readGoals(true); wasGoal.current = on; }, [route.hub, route.goal]);
  // the menu badge and the tab title: the server's one count of the queue; red only when its first group, what could cause harm, holds something
  const owed = useNeeds(tick), queue = owed.a, needs = queue?.can?.answer === false ? 0 : queue?.count ?? queue?.total ?? 0, unread = !queue && !!owed.error, side = useSide(tick, later);
  const repos = d.repos;
  const repoKnown = useRepoKnown(route.hub === "repo" ? route.repo ?? null : null, repos, d.loading);
  // Stop everything: with a stop in force the button goes to where it is lifted, else it opens the dialog
  const stops = useStops(tick, later), [stopIntent, setStopIntent] = useState<string | null>(null);
  const stopOpen = stops.mayStop && !stops.inForce && stopIntent === viewerScope;
  useLayoutEffect(clearStartMemory, [viewerScope, d.accessChanged, d.signedOut, d.forbidden]);
  useEffect(() => {
    setStopIntent(null);
    setNewIntent(null);
    setNewRepo(null);
    setPalOpen(false);
    setKeysOpen(false);
  }, [viewerScope]);
  const onStop = stops.mayStop ? (): void => { if (stops.inForce) location.hash = href.settings("runners"); else setStopIntent(viewerScope); } : undefined;

  // under 1024 px a new page starts at the top, and going back to a page keeps where it was
  const narrow = useMedia(MEDIA.narrow), tops = useRef(new Map<string, number>()), path = typeof location === "undefined" ? "" : location.hash.split("?")[0]!;
  // the link that was pressed left with its page: the keyboard goes to the new one. A page that places its own focus keeps it.
  const shownPath = useRef(path);
  useEffect(() => {
    if (shownPath.current === path) return;
    shownPath.current = path;
    const f = requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>("main.main")?.focus({ preventScroll: true }); });
    return () => cancelAnimationFrame(f);
  }, [path]);
  useEffect(() => {
    if (!narrow) return;
    const on = (e: Event): void => { const t = e.target as HTMLElement; if (t.classList?.contains("lk-scroll")) tops.current.set(location.hash.split("?")[0]!, t.scrollTop); };
    addEventListener("scroll", on, true);
    return () => removeEventListener("scroll", on, true);
  }, [narrow]);
  useEffect(() => {
    if (!narrow) return;
    const seen = !!(history.state as { seen?: boolean } | null)?.seen;
    if (!seen) history.replaceState({ ...(history.state as object | null), seen: true }, "");
    const f = requestAnimationFrame(() => { const el = document.querySelector("main .lk-scroll"); if (el) el.scrollTop = seen ? tops.current.get(path) ?? 0 : 0; });
    return () => cancelAnimationFrame(f);
  }, [narrow, path]);

  const view = route.view;
  const menu = menuOf(route);
  const listView: ListView = route.run || route.work || !isListView(view) ? last : view;
  const selectedRun = route.run;
  const selRow = selectedRun ? d.runs.find((r) => r.source_id === selectedRun.source && r.run_id === selectedRun.run) ?? null : null;
  const hub = route.hub === "goals" ? null : route.hub ?? null; // a goal opens beside its list, as a piece of work does
  const assignmentPage = route.goal === "assignments";
  const page = d.signedOut ? "Sign in" : assignmentPage ? "Goal assignments" : hub === "repo" ? route.repo ?? HUB_TITLES.repo : hub ? HUB_TITLES[hub] : menu === "work" ? "Work" : TITLES[listView];
  useEffect(() => { document.title = d.signedOut ? tabTitle(0, "Sign in") : d.accessChanged || d.forbidden ? "Loki Hub" : tabTitle(needs, page, unread); }, [needs, unread, page, d.accessChanged, d.signedOut, d.forbidden]);
  // The door (GET /auth/door) is read only where it is drawn: a tab that is signed out, the sign-in page, the first-visit set-up. Questions other browsers and computers ask wait here for an answer.
  const door = useDoor(d.signedOut || route.hub === "signin" || route.hub === "setup");
  const asks = useAsks(!d.loading && !d.signedOut && !d.restarting, route.hub === "connect" ? route.code ?? null : null);
  const q = route.query ?? {};
  // someone who is signed in and opens #signin goes on to the page they asked for: a used link or an ended sign-in is no news to a browser that is in
  const why = q["why"] && !(!d.signedOut && ["link_used", "ended", "setup"].includes(q["why"])) ? q["why"] : null;
  useEffect(() => { if (route.hub === "signin" && !d.signedOut && !d.loading && !d.restarting && !why) signIn().then((m) => { location.hash = m.afterSignIn(q["to"]); }, () => undefined); }, [route.hub, d.signedOut, d.loading, d.restarting, why, q["to"]]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { // a card that says "ask again" opens the same New work
    const on = (): void => { if (canStartRef.current) setNewOpen(true); else toast({ text: "Start permission is unavailable. Check your connection and access with the Hub owner.", error: true }); };
    addEventListener("loki-new-work", on);
    return () => removeEventListener("loki-new-work", on);
  });
  if (route.hub === "join" && route.code) return alone(<Join token={route.code} />);
  if (route.hub === "link" && route.code) return alone(<LinkIn token={route.code} />);
  if (d.accessChanged && !d.signedOut) return alone(<NoRights changed />);
  // No answer, 502 and 503 are the Hub starting again: that page comes back by itself and nobody is signed out for it.
  if ((d.restarting && d.runs.length === 0) || door.restarting) return alone(<Restarting />);
  if (d.forbidden) return alone(<NoRights role={me?.role ?? null} org={me?.org_name ?? me?.org ?? null} />);
  if (d.signedOut || (route.hub === "signin" && (!!why || d.loading))) return alone(<SignIn door={door.door} why={q["why"] ?? (d.ended ? "ended" : null)} detail={q["detail"] ?? null} to={q["to"] ?? null} />);

  let main;
  const showWork = (r: string): void => { location.hash = withQuery("#work", { repo: r }); };
  const openNew = (): void => setNewOpen(true);
  const handIn = (r: string): void => {
    if (!canStart) { toast({ text: "Start permission is unavailable. Check your connection and access with the Hub owner.", error: true }); return; }
    setNewRepo(r);
    setNewOpen(true);
  };
  const limited = !!tenancy.who && tenancy.who.kind !== "owner"; // signed in as a person of an organisation, not the Hub's owner
  if (hub === "repo" && repoKnown === null) main = <div className="lk-scroll"><div className="lk-pad"><Loading what="Looking for this repository" /></div></div>;
  // Turning the check on needs no earlier run, so its card stays for a repository named owner/name.
  else if (hub === "repo" && !repoKnown) main = <div className="lk-view"><RepoUnknown limited={limited} onHandIn={() => handIn(limited ? "" : route.repo ?? "")}>{!limited && route.repo?.includes("/") ? <VerifySetup repo={route.repo} /> : null}</RepoUnknown></div>;
  else if (hub === "repo") main = <div className="lk-view"><Repo key={route.repo} name={route.repo ?? ""} tab={(route.tab ?? "work") as RepoTab} part={(route.part ?? null) as AboutPart | null} folder={Object.values(d.folders).includes(route.repo ?? "")} onShowWork={showWork} tick={d.tick} onHandIn={handIn} /></div>;
  else if (hub === "repos") main = <div className="lk-view"><Repos repos={repos} folders={d.folders} tick={d.tick} onHandIn={handIn} loading={d.loading} error={d.error ?? d.reposError ?? null} onRetry={d.reload} /></div>;
  else if (hub === "home") main = <div className="lk-view"><Home tick={tick} repos={repos} folders={d.folders} canStart={canStart} me={me?.name ?? null} user={tenancy.who?.kind === "user" && tenancy.who.scopes?.includes("work:start") ? tenancy.who.user ?? null : null} onStarted={d.reload} onMore={openNew} /></div>;
  else if (hub === "connect" && route.code) main = <div className="lk-view"><ConnectComputer code={route.code} asks={asks.asks} ready={asks.ready} denied={asks.denied} onAnswer={asks.answer} /></div>;
  else if (hub === "setup") main = <div className="lk-view">{door.door ? <Setup door={door.door} /> : <div className="lk-scroll"><div className="lk-pad"><Loading what="Reading set-up" /></div></div>}</div>;
  else if (hub === "knowledge") main = <div className="lk-view"><Knowledge /></div>;
  else if (hub === "deploys") main = <div className="lk-view"><Deploys /></div>;
  else if (hub === "holes") main = <div className="lk-view"><Holes /></div>;
  else if (hub === "moves") main = <div className="lk-view"><Moves /></div>;
  else if (hub === "wide") main = <div className="lk-scroll"><Wide id={route.wide ?? null} /></div>;
  else if (hub === "checks") main = <div className="lk-view"><Checks tick={d.tick} /></div>;
  else if (hub === "montrics") main = <div className="lk-view"><Montrics who={tenancy.who} /></div>;
  else if (hub === "settings") main = <div className="lk-view"><Settings tab={(route.tab ?? "hub") as SettingsTab} part={(route.part ?? null) as SettingsPart | null} tick={d.tick} who={tenancy.who} tenancy={tenancy.on} tenancyState={tenancy.state} /></div>;
  else if (assignmentPage) main = <div className="lk-scroll"><Goals tick={d.tick} id="assignments" viewer={viewerScope}
    assignmentOwner={assignmentOwner} back={{ href: backHref, label: backLabel }} /></div>;
  else if (d.error && d.runs.length === 0) main = <div className="lk-scroll"><div className="lk-pad"><ErrorNote what={d.error} action={<Button onClick={d.reload}>Try again</Button>} /></div></div>;
  else if (route.run || route.work || route.goal) {
    const wide = !narrow && !hub;
    const back = { onGone: () => { location.hash = backHref; d.reload(); }, onBack: () => { location.hash = backHref; }, backLabel, backHref };
    const link = assignmentReturn.current;
    const assignmentBack = route.run && link?.source === route.run.source && link.run === route.run.run ? link : undefined;
    const piece = route.goal ? <Goals tick={d.tick} id={route.goal} viewer={viewerScope} assignmentOwner={assignmentOwner} back={{ href: back.backHref, label: back.backLabel }}
      onAssignmentOpen={(source, run, work, checkout) => {
        const current = parse(location.hash);
        if (!current.goal || current.goal !== route.goal || current.query?.repo !== route.query?.repo) return;
        const pin = current.query?.assignment;
        if (pin !== undefined && pin !== work.assignment_sha256) return;
        const goal = withWorkReturn(withQuery(href.goal(current.goal), { repo: checkout, assignment: work.assignment_sha256 }), route.query?.back);
        assignmentReturn.current = { scope: viewerScope, source, run, goal, repo: work.repo, item: work.item_id, change: work.change_id };
        location.hash = withWorkReturn(href.run(source, run), route.query?.back);
      }} />
      : route.run ? <WorkDetail row={selRow} source={route.run.source} run={route.run.run} section={route.run.section} tick={d.tick} assignmentBack={assignmentBack} {...back} />
      : <WorkPage id={route.work!.id} section={route.work!.section} tick={d.tick} rows={d.runs} beside={wide} {...back} />;
    main = wide ? <WorkList goalsState={goalsRead} tick={tick} folders={d.folders} onStart={openNew} canStart={canStart} me={me?.name ?? null} beside={piece} returnAddress={detailReturn} returnToken={detailReturn ? route.query?.back : null} /> : <div className="lk-scroll">{piece}</div>;
  }
  else main = <WorkList goalsState={goalsRead} tick={tick} folders={d.folders} onStart={openNew} canStart={canStart}
    me={me?.name ?? null} returnToken={returnToken} assignmentInbox={assignmentInbox} />;

  // what the open run, piece of work or goal is called, for the breadcrumbs, until its page says it better (Shell.tsx useFrame)
  // A change can have multiple attempts on different branches. Wait for its own detail.
  const matches = route.goal ? allGoals?.filter((g) => g.program_id === route.goal &&
    (!route.query?.["repo"] || g.repo === route.query["repo"])) : undefined;
  const goal = matches?.length === 1 ? matches[0] : undefined, openRow = selRow;
  const place = goal ? { title: goalTitle(goal.goal), repo: goal.origin ?? goal.repo } : openRow ? { title: runTitle(openRow), repo: repoName(openRow) } : undefined;
  const browserAsk = asks.asks.find((a) => a.kind === "browser");
  const actions = pal?.paletteActions({ repos, org: tenancy.on && mayAdminister(tenancy.who), onNew: openNew, onToggleTheme: toggleTheme, onStop }).filter((x) => canStart || x.go !== openNew) ?? [];
  return (
    <Shell key={viewerScope} menu={menu} title={page} place={place} onSearch={() => setPalOpen(true)} name={me?.name} role={me?.role} org={tenancy.on && me?.org ? { name: me.org_name ?? me.org } : null} recent={recentWork(d.runs)} onStop={onStop} stopped={stops.inForce} stops={stops.stops} stale={d.error && (d.readAt !== null || d.runs.length > 0) ? { at: d.readAt } : null} needsStale={owed.a && owed.error ? owed.readAt : null} onRetry={() => { d.reload(); owed.retry(); }} cut={d.cut} release={release} down={d.down} needs={unread ? null : needs} harm={(queue?.groups?.harm ?? 0) > 0}
      runners={side.runners} canStart={canStart} open={(!!route.run || !!route.work || !!route.goal) && !hub} onStart={() => setNewOpen(true)}
      theme={theme} onTheme={setTheme} density={density} onDensity={setDensity} onKeys={() => setKeysOpen(true)} onSignOut={authToken() ? () => void signOut() : undefined}>
      <Suspense fallback={<div className="lk-scroll"><div className="lk-pad"><Loading what={`Reading ${page}`} /></div></div>}>{main}</Suspense>
      {browserAsk ? <Suspense fallback={null}><AllowBrowser key={browserAsk.id} ask={browserAsk} onAnswer={asks.answer} /></Suspense> : null}
      {pal ? <pal.Palette open={palOpen} onClose={() => setPalOpen(false)} actions={actions} /> : null}
      {stopOpen ? <Suspense fallback={null}><StopEverything onClose={() => setStopIntent(null)} onDone={d.reload} /></Suspense> : null}
      {keysOpen && pal ? <Dialog title="Keyboard shortcuts" slim onClose={() => setKeysOpen(false)}><FactList items={actions.filter((a) => a.group === "Keys").map((a) => [a.cli ?? "", a.label])} /></Dialog> : null}
      {newSeen.current && canStart ? <Suspense fallback={null}><NewWork open={newOpen} onClose={() => { setNewOpen(false); setNewRepo(null); }} origins={repos} defaultRepo={newRepo} onStarted={d.reload} /></Suspense> : null}
    </Shell>
  );
}
