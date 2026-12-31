// One place that loads the runs and the repositories and refreshes them when the server's event stream says a run changed. Events are gathered, one reload at most every EVENTS_EVERY_MS.
import { useLive } from "./touch";
import { useCallback, useEffect, useRef, useState } from "react";
import { answerAsk, authToken, checkAccess, scopedSignIn, followSignIn, forgetAnswers, getAsks, getDoor, getMe, moveToken, waitForHub, noDoor, type Door, type PendingAsk, getNeeds, getRepoIssues, getRunners, getStartRequest, getStops, getViews, getWork, getWorkIndex, getWorkspace, HttpError, listAllRuns, notServed, ownsHub, probeWhoami, putMe, recordMoved, type Need, type NeedsAnswer, type RunRow, type SavedView, type StartAck, type StopView, type Viewer, type WhoAmI, type Workspace, type WorkIndexQuery, type WorkIndexResponse, type WorkItem, type WorkQuery, type WorkResponse } from "../api";
import { repoName, runKey, runTitle, startView, tenancyFrom, workHref, type GoalRow } from "./model";
import type { RecentWork } from "../components/Shell";
import { hubGet } from "./pages";
import { pulse } from "./pulse";
import { digest, watchHub, who } from "./stream";

// ---- The first runs answer: what the shell keys on a tick waits for it, so a tab with no sign-in asks nothing more ----
let answered = false, openAnswered: () => void = () => undefined;
const firstAnswer = new Promise<void>((res) => { openAnswered = res; });
const runsAnswered = (): void => { answered = true; openAnswered(); };
const afterRuns = (f: () => void): void => { if (answered) f(); else void firstAnswer.then(f); };
/** The list a page is there for: a tab that holds a sign-in reads it beside the runs, so a slow runs answer does not hold up the first rows. With none it waits. */
const pageRead = (f: () => void): void => { if (authToken()) f(); else afterRuns(f); };

/** True once the runs answered and either the page drew its first content or AFTER_MS passed: the shell's own reads and the warming of parts wait for it. */
export const AFTER_MS = 1500;
export function useAfterContent(ready: boolean): boolean {
  const [drawn, setDrawn] = useState(false), [late, setLate] = useState(false), [known, setKnown] = useState(answered);
  useEffect(() => { let on = true; afterRuns(() => { if (on) setKnown(true); }); return () => { on = false; }; }, []);
  useEffect(() => { const t = setTimeout(() => setLate(true), AFTER_MS); return () => clearTimeout(t); }, []);
  useEffect(() => {
    if (!ready || drawn || late) return;
    const look = (): void => { const m = document.querySelector("main"); if (m && m.textContent && !m.querySelector("[data-testid=loading]")) setDrawn(true); };
    const seen = new MutationObserver(look);
    seen.observe(document.body, { childList: true, subtree: true });
    look();
    return () => seen.disconnect();
  }, [ready, drawn, late]);
  return ready && known && (drawn || late);
}

// ---- The Hub pushes open asks (hello frame): the ask reader hears it here ----
let asksPushed = false;
const askSubs = new Set<(frame: boolean) => void>();
const hearAsks = (pushed: boolean, frame: boolean): void => { asksPushed = pushed; for (const f of askSubs) f(frame); };

export interface Data { runs: RunRow[]; repos: string[]; /** source id to folder name, for runs that name no repository */ folders: Readonly<Record<string, string>>; error: string | null; /** the list of repositories could not be read; no page is replaced for it */ reposError?: string | null; /** this tab holds no sign-in the Hub takes: nothing can be read until the person signs in */ signedOut: boolean; loading: boolean; tick: number; reload: () => void; /** #743: the service stopped answering (two failed stream connections in a row) */ down: boolean;
  /** the tab held a sign-in and the Hub no longer takes it: the sign-in page says it ended */ ended: boolean;
  /** The sign-in still works but the open views were loaded under different permissions. */ accessChanged: boolean;
  /** the Hub refused to list anything for this person: they have no rights to open it */ forbidden: boolean;
  /** when everything shown was last read with no failure; null: never */ readAt: number | null;
  /** the run list was cut short: only the newest of them are held; null: all of them */ cut: { shown: number; total: number } | null;
  /** the Hub did not answer (no answer, 502, 503) and nothing is loaded yet: it is starting again, which is never a sign-out; the page asks again by itself */ restarting: boolean }

export const EVENTS_EVERY_MS = 2000;
/** What of the runs the lists and counts are drawn from: heartbeats and costs change none of it. */
export const runsDigest = (rows: readonly RunRow[]): string => digest(JSON.stringify(rows.map((x) => [x.source_id, x.run_id, x.status, x.current_stage, x.verdict, x.effective_verdict, x.pr_url, x.pr_state?.state, x.ended_at])));

export function useData(): Data {
  const [closed, setClosed] = useState<"changed" | "ended" | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [ws, setWs] = useState<{ repos: string[]; folders: Record<string, string> }>({ repos: [], folders: {} });
  const [error, setError] = useState<string | null>(null), [reposError, setReposError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [readAt, setReadAt] = useState<number | null>(null), [cut, setCut] = useState<Data["cut"]>(null);
  const lastWs = useRef<Workspace>({ repos: [] });
  const [down, setDown] = useState(false), [signedOut, setSignedOut] = useState(false), [ended, setEnded] = useState(false), [forbidden, setForbidden] = useState(false), [restarting, setRestarting] = useState(false);
  const busy = useRef(false), again = useRef(false);
  const mark = useRef<string | null>(null), failed = useRef(false), forced = useRef(false);
  // force: a person did something, so the tick moves even when the runs read the same
  const read = useCallback((force: boolean): void => {
    if (force) forced.current = true;
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    void (async () => {
      try {
        // a sign-in that may not read the workspace (a person: 403) or an older Hub (404) has none; any other failure keeps what was read before and is said
        let wsFailed = false;
        const [r, w] = await Promise.all([listAllRuns(), getWorkspace().then((x) => (lastWs.current = x), (e: unknown): Workspace => {
          if (e instanceof HttpError && [401, 403, 404].includes(e.status)) return (lastWs.current = { repos: [] });
          wsFailed = true;
          return lastWs.current;
        })]);
        const folders = w.folders ?? {}, named = r.runs.map((x) => inFolder(x, x.source_id, folders));
        setRuns(named); setWs({ repos: repoList(named, w.recorded), folders }); setError(null); setReposError(wsFailed ? "The list of repositories could not be read." : null);
        if (!wsFailed) setReadAt(Date.now());
        setCut(r.next_cursor ? { shown: r.runs.length, total: r.total } : null); setSignedOut(false); setEnded(false); setForbidden(false); setRestarting(false);
        // the tick moves when the runs read differently, never on the first answer (what waited for it has not read yet)
        const sig = runsDigest(named), moved = mark.current === null ? failed.current : forced.current || sig !== mark.current;
        mark.current = sig; forced.current = false; failed.current = false;
        if (moved) { recordMoved(); setTick((t) => t + 1); }
        runsAnswered();
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 0, held = !!authToken(), slow = e instanceof HttpError && e.code === "timeout";
        // no answer, 502 and 503 are the Hub starting again: never a sign-out (a slow answer is neither). 401 is signed out, or ended when a token was held (and stays ended on the next try). 403 is no rights.
        const starting = !slow && (status === 0 || status === 502 || status === 503);
        setRestarting(starting); setSignedOut(status === 401); setEnded((was) => status === 401 && (held || was)); setForbidden(status === 403);
        setError((e as Error).message); failed.current = true;
        if (status === 401 || status === 403) clearKept(); // signed out, ended or no rights any more: the lists this browser kept go
        else if (!starting) runsAnswered(); // the runs could not be read: the other pages still say what they can
      }
      finally { busy.current = false; setLoading(false); if (again.current) { again.current = false; read(false); } }
    })();
  }, []);
  const reload = useCallback((): void => read(true), [read]);
  useEffect(() => {
    void moveToken(); read(false);
    // run events are gathered: the first reloads at once, then at most one reload per EVENTS_EVERY_MS. A hidden tab reads when it is looked at again.
    let last = 0, timer: ReturnType<typeof setTimeout> | undefined, unread = false, wasDown = false, force = false;
    const now = (): void => { timer = undefined; last = Date.now(); const f = force; force = false; read(f); };
    const soon = (): void => {
      if (document.visibilityState === "hidden") { unread = true; return; }
      if (timer) return;
      const wait = last + EVENTS_EVERY_MS - Date.now();
      if (wait <= 0) now(); else timer = setTimeout(now, wait);
    };
    const close = (reason: "changed" | "ended"): void => {
      clearKept();
      setClosed((was) => was === "ended" ? was : reason); // even an older in-flight answer must not reopen this page
    };
    const check = (): void => { void checkAccess().then((why) => { if (why) close(why); }); };
    const look = (): void => {
      if (document.visibilityState === "hidden") return;
      check();
      if (unread) { unread = false; soon(); }
    };
    document.addEventListener("visibilitychange", look);
    const stop = watchHub({
      run: soon,
      asks: () => hearAsks(true, true),
      down: () => { wasDown = true; setDown(true); hearAsks(false, false); },
      up: () => { check(); setDown(false); if (wasDown) { wasDown = false; force = true; } soon(); }, // after an outage every page reads again, changed runs or not
      access: () => close("changed"),
      end: () => authToken() ? close("ended") : read(false),
    });
    return () => { stop(); clearTimeout(timer); document.removeEventListener("visibilitychange", look); };
  }, [read]);
  useEffect(followSignIn, []);
  // while the Hub is starting again, ask /health until it answers, then read everything once more
  useEffect(() => (restarting ? waitForHub(reload) : undefined), [restarting, reload]);
  useEffect(() => { // something was decided on a page: the lists and the count are read again
    window.addEventListener("loki-hub-changed", reload);
    return () => window.removeEventListener("loki-hub-changed", reload);
  }, [reload]);
  return { runs, repos: ws.repos, folders: ws.folders, readAt, cut, error, reposError, signedOut: signedOut || closed === "ended", loading, tick, reload, down,
    ended: ended || closed === "ended", accessChanged: closed === "changed", forbidden, restarting };
}

/** The stops of this Hub and whether this person may stop: read on each tick and after any stop or lift; nobody may until it is read. */
export function useStops(tick: unknown, on = true): { stops: StopView[]; inForce: boolean; mayStop: boolean } {
  const [stops, setStops] = useState<StopView[]>([]);
  const [mayStop, setMayStop] = useState(false);
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    const bump = (): void => setChanged((n) => n + 1);
    window.addEventListener("loki-hub-changed", bump);
    return () => window.removeEventListener("loki-hub-changed", bump);
  }, []);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    afterRuns(() => { if (!alive) return; getStops().then((r) => { if (alive) setStops(r.stops); }, (e: unknown) => { if (alive && notServed(e)) setStops([]); }); // an older Hub has no /v1/stop: nothing to show. A read that failed says nothing, so a stop in force stays on screen
    // With tenancy on, only the owner may stop or forget; tenancy off (no whoami route) means this page is the owner's.
    void probeWhoami().then(({ status, body }) => { if (alive) setMayStop(status === 404 || (status === 200 && (body as { kind?: string } | null)?.kind === "owner")); }); });
    return () => { alive = false; };
  }, [tick, changed, on]);
  return { stops, inForce: stops.some((s) => s.kind === "all" && !s.lifted_at), mayStop };
}

// ---- Kept lists: what this browser saw last, drawn in the first second and marked with its age ----
const KEPT = "loki.kept.";
// A kept list belongs to one sign-in (lib/stream.ts who: a digest of the token, "local" with none). The token itself is never stored.
export function keep<T>(key: string, v: T): void {
  if (scopedSignIn()) return; // a scoped token can lose a repository while this tab is closed
  try { localStorage.setItem(KEPT + key, JSON.stringify({ v, at: Date.now(), who: who() })); } catch { /* storage blocked or full: nothing is kept */ }
}
/** Null unless this same sign-in kept it; another sign-in's record, or a broken one, is removed. */
export function kept<T>(key: string): { v: T; at: number } | null {
  try {
    const raw = localStorage.getItem(KEPT + key);
    if (raw === null) return null;
    type Rec = { v?: T; at?: unknown; who?: unknown } | null;
    let r: Rec = null;
    try { r = JSON.parse(raw) as Rec; } catch { /* half written: removed below */ }
    if (!scopedSignIn() && r && r.who === who() && typeof r.at === "number" && r.v !== undefined) return { v: r.v, at: r.at };
    localStorage.removeItem(KEPT + key);
  } catch { /* storage blocked */ }
  return null;
}
export function clearKept(): void {
  try { for (const k of Object.keys(localStorage)) if (k.startsWith(KEPT)) localStorage.removeItem(k); } catch { /* storage blocked */ }
  forgetAnswers();
}
/** The live list when there is one (and it is kept), else the kept copy with the time it was read. */
export function useKept<T>(key: string, live: T | null): { shown: T | null; asOf: number | null } {
  const [, draw] = useState(0);
  // only a new answer is written: a key that changes while the old answer is still held must not file it under the new key
  useEffect(() => { if (live !== null) keep(key, live); }, [live]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { // a sign out in another tab empties this one
    const on = (e: StorageEvent): void => { if (e.newValue === null && (e.key === null || e.key.startsWith(KEPT))) draw((n) => n + 1); };
    addEventListener("storage", on);
    return () => removeEventListener("storage", on);
  }, []);
  if (live !== null) return { shown: live, asOf: null };
  const k = kept<T>(key);
  return { shown: k?.v ?? null, asOf: k?.at ?? null };
}
/** The last five pieces of work, newest first, one row a piece. */
export function recentWork(rows: readonly RunRow[]): RecentWork[] {
  const seen = new Set<string>(), out: RecentWork[] = [];
  for (const r of [...rows].sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))) {
    const id = r.change_id ?? runKey(r);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: runTitle(r), href: workHref({ change_id: r.change_id, latest: r }) });
    if (out.length === 5) break;
  }
  return out;
}

/** The first `want` pieces of work of a list, page by page through next_cursor, as one answer: a refresh reads them all again, so what is on screen is one reading of the
 *  store. A piece that a new run moved to another page in between is kept once. */
export const WORK_PAGE = 100;
export async function readWork(q: WorkQuery, want = WORK_PAGE, get: typeof getWork = getWork): Promise<WorkResponse> {
  const first = await get({ ...q, limit: Math.min(want, 200) }), work = new Map<string, WorkItem>(first.work.map((i) => [i.id, i]));
  let cursor = first.next_cursor;
  while (cursor && work.size < want) {
    const p = await get({ ...q, limit: Math.min(want - work.size, 200), cursor });
    for (const i of p.work) if (!work.has(i.id)) work.set(i.id, i);
    cursor = p.next_cursor;
  }
  return { ...first, work: [...work.values()], next_cursor: cursor };
}

/** The same run or piece of work, with the folder its source is (GET /v1/workspace folders) when it names no repository of its own. */
export const inFolder = <T extends { origin_repo: string | null; folder?: string }>(x: T, source: string, folders: Readonly<Record<string, string>>): T =>
  x.origin_repo === null && Object.hasOwn(folders, source) ? { ...x, folder: folders[source]! } : x;
/** The repositories Loki worked in, the only ones the sidebar lists: the ones a run names, the folders of runs that name none, and the ones this machine
 *  has a Loki record of (recorded). A folder the server merely found or was started in is not one of them. One spelling each, a run's first. */
export function repoList(runs: RunRow[], recorded: readonly string[] = []): string[] {
  const s = new Set<string>();
  for (const r of runs) { const n = repoName(r); if (n !== "unknown") s.add(n); }
  const have = new Set([...s].map((n) => n.toLowerCase()));
  for (const n of recorded) if (!have.has(n.toLowerCase())) s.add(n);
  return [...s].sort();
}
/** GET /v1/repos/issues said it cannot match the name to a repository (repos.ts resolveRepo: no run names it and no record has it). That route does not
 *  know a folder with no remote, so the folders are looked up first. Any other failure is not that. */
export const isUnknownRepo = (e: unknown): boolean => e instanceof HttpError && (e.code === "repo_unknown" || (e.status === 400 && /not a repository this machine knows/.test(e.message)));
/** Whether this Hub knows a repository: true at once when it is listed (repoList), else asked of the server. Null while it is
 *  not known, so the page never shows an error first. */
export function useRepoKnown(name: string | null, repos: readonly string[], loading: boolean): boolean | null {
  const [a, setA] = useState<{ name: string; known: boolean } | null>(null);
  const named = !!name && repos.some((r) => r.toLowerCase() === name.toLowerCase() || r.endsWith(`/${name}`));
  useEffect(() => {
    if (!name || named || loading) return;
    let alive = true;
    const put = (known: boolean): void => { if (alive) setA({ name, known }); };
    // the issues route is the Hub owner's: a person of an organisation (403) is answered by the work list, which refuses a repository they cannot see
    getRepoIssues(name).then(() => put(true), (e: unknown) => {
      if (e instanceof HttpError && e.status === 403) void getWorkIndex({ repo: name, limit: 1 }).then(() => put(true), (x: unknown) => put(!isUnknownRepo(x)));
      else put(!isUnknownRepo(e));
    });
    return () => { alive = false; };
  }, [name, named, loading]);
  return named ? true : a && a.name === name ? a.known : null;
}

/** One repository a new run can start in. value is what POST /v1/start and POST /v1/contract accept as repo: the folder name of the service's own
 *  directory (default_repo) or of a checkout this machine discovered (GET /v1/repos repos, the local_repos names that routes/start.ts and contract.ts
 *  resolve through repoPathsByName). An origin name such as owner/name is never sent: it has a slash, so the routes read it as a path and refuse it.
 *  label is the readable origin name when exactly one origin the runs name ends in that folder name, else the folder name. */
export interface RepoChoice { value: string; label: string }
export function startChoices(accepted: { repos: string[]; default_repo: string | null }, origins: readonly string[]): RepoChoice[] {
  const names = [...new Set(accepted.repos.filter((n) => n && !n.includes("/")))].sort();
  const first = accepted.default_repo && !accepted.default_repo.includes("/") ? [accepted.default_repo] : [];
  const label = (v: string): string => { const o = [...new Set(origins.filter((x) => x.split("/").pop() === v && x.includes("/")))]; return o.length === 1 ? o[0]! : v; };
  return [...new Set([...first, ...names])].map((value) => ({ value, label: label(value) }));
}
/** The choice a caller asked for (an origin name from the repository page or the sidebar, or a folder name), else null. */
export function choiceFor(choices: readonly RepoChoice[], want: string | null): RepoChoice | null {
  if (!want) return null;
  return choices.find((c) => c.value === want || c.label === want) ?? null;
}


export type Theme = "light" | "dark" | null;
export type Density = Viewer["density"];
const THEME_KEY = "loki-control-theme";
const themeHere = (): Theme => { try { const v = localStorage.getItem(THEME_KEY); return v === "light" || v === "dark" ? v : null; } catch { return null; } };
const keepTheme = (t: Theme): void => { try { if (t) localStorage.setItem(THEME_KEY, t); else localStorage.removeItem(THEME_KEY); } catch { /* storage blocked */ } };
/** Who is signed in and how they read the Hub (GET and PUT /v1/me). The server keeps theme and density per person; this browser keeps the theme too, so the first paint is in it.
 *  A theme chosen here before the server kept one stays until the person chooses again. null theme: as the system is. me is null until the answer, or on a server without the route. */
export function useViewer(notSaved: (what: "theme" | "density") => void = () => undefined): { me: Viewer | null; theme: Theme; density: Density; setTheme: (t: Theme) => void; toggleTheme: () => void; setDensity: (d: Density) => void } {
  const [me, setMe] = useState<Viewer | null>(null), [theme, setT] = useState<Theme>(themeHere), [density, setD] = useState<Density>("comfortable");
  useEffect(() => {
    let live = true;
    getMe().then((v) => { if (!live) return; setMe(v); setD(v.density); if (v.theme !== "system") { setT(v.theme); keepTheme(v.theme); } }, () => undefined);
    return () => { live = false; };
  }, []);
  useEffect(() => { if (theme) document.documentElement.dataset.theme = theme; else delete document.documentElement.dataset.theme; }, [theme]);
  // the browser bar of a phone follows the picked theme; with none picked each tag answers for its own colour scheme
  useEffect(() => { for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = (theme ?? (m.media.includes("dark") ? "dark" : "light")) === "dark" ? "#121215" : "#FFFFFF"; }, [theme]);
  useEffect(() => { if (density === "compact") document.documentElement.dataset.density = density; else delete document.documentElement.dataset.density; }, [density]);
  const setTheme = useCallback((t: Theme): void => { setT(t); keepTheme(t); void putMe({ theme: t ?? "system" }).catch((e: unknown) => { if (!notServed(e)) notSaved("theme"); }); }, [notSaved]);
  const toggleTheme = useCallback((): void => setTheme((theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark" ? "light" : "dark"), [theme, setTheme]);
  const setDensity = useCallback((d: Density): void => { setD(d); void putMe({ density: d }).catch((e: unknown) => { if (!notServed(e)) notSaved("density"); }); }, [notSaved]);
  return { me, theme, density, setTheme, toggleTheme, setDensity };
}
/** The side bar's own readings, again on every beat: how many runners are live (null: none was ever heard, or it could not be read) and the person's saved views of Work. */
export function useSide(tick: unknown, on = true): { runners: number | null; views: SavedView[] } {
  const [runners, setRunners] = useState<number | null>(null), [views, setViews] = useState<SavedView[]>([]);
  useEffect(() => {
    if (!on) return;
    let live = true;
    afterRuns(() => {
      if (!live) return;
      getRunners().then((r) => { if (live) setRunners(r.runners.length ? r.runners.filter((x) => x.state === "live").length : null); }, () => undefined);
      getViews("work").then((r) => { if (live) setViews(r.views); }, () => undefined);
    });
    return () => { live = false; };
  }, [tick, on]);
  return { runners, views };
}

/** Lane E1: whether the server reports tenancy on, asked once per page load (GET /v1/whoami, a plain fetch). who is the signed-in token when the
 *  server said who it is (null on a 403: tenancy is on but this token may not ask). Off until the answer comes, so nothing flickers in. */
export function useTenancy(): { on: boolean; who: WhoAmI | null; state: "loading" | "ready" | "error" } {
  const [t, setT] = useState<{ on: boolean; who: WhoAmI | null; state: "loading" | "ready" | "error" }>({ on: false, who: null, state: "loading" });
  useEffect(() => {
    let alive = true, pending = false, retrying = false, delay = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = async (): Promise<void> => {
      if (pending || !alive) return;
      clearTimeout(timer);
      pending = true;
      const { status, body } = await probeWhoami();
      pending = false;
      if (!alive) return;
      retrying = status === 0 || status === 429 || status >= 500;
      if (retrying) {
        setT({ on: false, who: null, state: "error" });
        timer = setTimeout(() => void probe(), delay);
        delay = Math.min(delay * 2, 60000);
        return;
      }
      setT(tenancyFrom(status, body)
        ? { on: true, who: status === 200 ? (body as WhoAmI) : null, state: "ready" }
        : { on: false, who: null, state: "ready" });
    };
    const resume = () => { if (retrying) void probe(); };
    window.addEventListener("online", resume);
    void probe();
    return () => { alive = false; clearTimeout(timer); window.removeEventListener("online", resume); };
  }, []);
  return t;
}

/** A start click's state on the same screen (Fix, Continue, Start again, New work): starting, then the run once it began, or the refusal in the CLI's
 *  words. A start still starting is read again from its poll path every 1.5 seconds for up to 90 seconds; a refusal never reads as started. */
export type StartWatch = { view: ReturnType<typeof startView> | null; busy: boolean; run: (f: () => Promise<StartAck>) => Promise<ReturnType<typeof startView>>; clear: () => void };
export function useStartWatch(): StartWatch {
  const [view, setView] = useState<ReturnType<typeof startView> | null>(null);
  const alive = useRef(true), gen = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const run = useCallback(async (f: () => Promise<StartAck>) => {
    const my = ++gen.current, live = (): boolean => alive.current && my === gen.current;
    setView(startView({ state: "starting" }));
    let v: ReturnType<typeof startView>;
    try {
      const ack = await f();
      v = startView(ack);
      if (live()) setView(v);
      for (let i = 0; v.phase === "starting" && ack.poll && i < 60 && live(); i++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        if (!live()) break;
        try { v = startView(await getStartRequest(ack.poll)); } catch { break; } // a lost request record (the Hub restarted) keeps "starting"; the list refreshes on its own
        if (live()) setView(v);
      }
    } catch (e) { v = startView(null, actionFailure(e)); if (live()) setView(v); }
    return v;
  }, []);
  return { view, busy: view?.phase === "starting", run, clear: useCallback(() => { gen.current++; setView(null); }, []) };
}

/** The one reader of goals (GET /v1/programs, read through the CLI's own status in each checkout this machine knows). Everything that shows a goal reads here:
 *  the sidebar count, the Needs you rows, the Goals page. One answer is kept for the page's life; it is read again at most once a minute while a page is open
 *  (a run's event stream asking sooner changes nothing), one read at a time, and never waited on: a slow or failed read leaves the last answer where it is
 *  and the rest of the Hub draws as before. A server with no such route (older) and one that is not this machine (403) are told apart from a failure. */
export const GOALS_EVERY_MS = 60_000;
export interface GoalsRead { read_at: string; programs: GoalRow[]; skipped: { repo: string; why: string }[] }
export interface GoalsState {
  data: GoalsRead | null; error: string | null; loading: boolean;
  /** false: this server has no goals route (an older Control Plane); nothing about goals is shown */ served: boolean;
  /** false: the server said this is not the machine it runs on (403), so the folders cannot be read from here */ here: boolean;
}
const goalsInit: GoalsState = { data: null, error: null, loading: true, served: true, here: true };
let goalsNow: GoalsState = goalsInit, goalsAt = 0, goalsBusy = false;
const goalsSubs = new Set<(s: GoalsState) => void>();
const goalsPut = (s: GoalsState): void => { goalsNow = s; for (const f of goalsSubs) f(s); };
/** Read goals unless one was read (or is being read) in the last GOALS_EVERY_MS; force skips the wait. Never throws and never blocks a caller on the answer. */
export function readGoals(force = false, get: <T>(path: string) => Promise<T> = hubGet, now: () => number = Date.now): Promise<void> | undefined {
  if (goalsBusy || (!force && goalsAt && now() - goalsAt < GOALS_EVERY_MS) || !goalsNow.served || !goalsNow.here) return;
  goalsBusy = true; goalsAt = now();
  return get<GoalsRead>("/v1/programs").then((d) => goalsPut({ ...goalsNow, data: { read_at: d.read_at, programs: Array.isArray(d.programs) ? d.programs : [], skipped: Array.isArray(d.skipped) ? d.skipped : [] }, error: null, loading: false }),
    (e: unknown) => goalsPut(notServed(e) ? { ...goalsNow, served: false, loading: false } : e instanceof HttpError && e.status === 403 ? { ...goalsNow, here: false, loading: false } : { ...goalsNow, error: (e as Error).message || "Could not read the goals.", loading: false }))
    .finally(() => { goalsBusy = false; });
}
/** What was last read, without subscribing (a test reads it; pages use useGoals). */
export const goalsSnapshot = (): GoalsState => goalsNow;
/** Forget what was read (a test starts from nothing). */
export function resetGoals(): void { goalsNow = goalsInit; goalsAt = 0; goalsBusy = false; goalsSubs.clear(); }
export function useGoals(tick = 0): GoalsState {
  const [s, setS] = useState<GoalsState>(goalsNow);
  useEffect(() => { goalsSubs.add(setS); setS(goalsNow); return () => { goalsSubs.delete(setS); }; }, []);
  useLive(() => (answered ? readGoals() : undefined), GOALS_EVERY_MS);
  useEffect(() => { afterRuns(() => { void readGoals(); }); }, [tick]); // a run changing may mean a part changed; the wait above keeps this to one read a minute
  return s;
}

/** A write whose reply was lost, timed out or failed on the server may have happened: it is never worded as a refusal. */
export const outcomeUnknown = (e: unknown): boolean => e instanceof HttpError ? e.status === 0 || e.status === 408 || e.status >= 500
  : e instanceof TypeError || (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError"));
/** The sentence for an action that did not come back with a yes. */
export function actionFailure(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  if (!outcomeUnknown(e)) return m || "It did not work.";
  const server = e instanceof HttpError && typeof e.body?.["error"] === "string" ? ` The Hub said: ${m}` : "";
  return `The Hub did not confirm this. It may already have happened. Check the item before you try again.${server}`;
}

/** One action at a time and what came of it, said beside the button that did it (components/Shell.tsx Said). f answers with the sentence to show; a refusal shows the
 *  server's own. */
export type Said = { t: string; bad: boolean; warn?: boolean } | null;
type ActMessage = string | { t: string; warn: boolean };
export function useAct(onDone?: () => void): { busy: boolean; said: Said; act: (f: () => Promise<ActMessage>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  // The button is disabled on the next render. Guard a second submission in the same turn too.
  const pending = useRef(false);
  const act = async (f: () => Promise<ActMessage>): Promise<boolean> => {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setSaid(null);
    try {
      const message = await f();
      setSaid(typeof message === "string" ? { t: message, bad: false } : { ...message, bad: false });
      pulse();
      onDone?.();
      return true;
    } catch (e) {
      setSaid({ t: actionFailure(e), bad: true });
      if (outcomeUnknown(e)) pulse(); // the lists are read again, so what did happen shows
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return { busy, said, act };
}

/** The Needs you page's reading of GET /v1/needs: loaded again when tick changes or retry is called, a page more on request. An answer is kept unless a newer one is already
 *  drawn or the filter changed: the ticks come faster than a slow answer, and dropping every overtaken one left the page on its loading bars. */
/** One more page on what is already held. top gives the fields that are not rows: the server sends some of them, the changes among them, with the first page only. */
const joinNeeds = (had: NeedsAnswer, next: NeedsAnswer, top: NeedsAnswer = next): NeedsAnswer => {
  const add = (a: Need[], b: Need[]): Need[] => [...a, ...b.filter((i) => !a.some((o) => o.id === i.id))];
  return { ...top, next_cursor: next.next_cursor, items: add(had.items, next.items), ...(next.queue ? { queue: add(had.queue ?? [], next.queue) } : {}) };
};
/** The first `pages` pages as one answer, so a refresh keeps what "Show more" brought in. */
export async function readNeedPages(read: (cursor: string | null) => Promise<NeedsAnswer>, pages: number): Promise<NeedsAnswer> {
  let out = await read(null);
  for (let i = 1; i < pages && out.next_cursor; i++) out = joinNeeds(out, await read(out.next_cursor), out);
  return out;
}

export function useNeeds(tick: unknown, f: { repo?: string | null; person?: string | null } = {}): { /** when the answer on screen was read */ readAt: number | null; a: NeedsAnswer | null; /** the Hub refused this sign-in the list: not the same as a failed read */ denied: boolean; error: string | null; loading: boolean; retry: () => void; more: () => void } {
  const [got, setGot] = useState<{ of: string; a: NeedsAnswer; at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [again, setAgain] = useState(0), [refused, setRefused] = useState<string | null>(null);
  const turn = useRef(0), drawn = useRef(0), of = `${f.repo ?? ""} ${f.person ?? ""}`, asked = useRef(of);
  asked.current = of;
  const loaded = useRef({ of, pages: 1 });
  const a = got?.of === of ? got.a : null; // the answer to another filter is never shown, or kept, as the answer to this one
  const failed = (my: number, e: Error): void => {
    if (asked.current !== of || my < drawn.current) return;
    drawn.current = my;
    if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
      setGot(null);
      setRefused(of);
      try { localStorage.removeItem(KEPT + "home.needs"); } catch { /* storage blocked */ }
    }
    setError(e.message);
  };
  useEffect(() => {
    const my = ++turn.current;
    setLoading(true);
    pageRead(() => { if (my === turn.current) readNeedPages((c) => getNeeds(c, f), loaded.current.of === of ? loaded.current.pages : 1).then((x) => { if (asked.current === of && my > drawn.current) { drawn.current = my; setGot({ of, a: x, at: Date.now() }); setError(null); setRefused(null); } }).catch((e: Error) => failed(my, e)).finally(() => { if (my === turn.current) setLoading(false); }); });
  }, [tick, again, f.repo, f.person]); // eslint-disable-line react-hooks/exhaustive-deps -- f is read by its two values
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  const more = (): void => {
    const my = turn.current;
    setLoading(true);
    getNeeds(a?.next_cursor ?? null, f).then((x) => {
      if (my !== turn.current) return;
      loaded.current = { of, pages: loaded.current.of === of ? loaded.current.pages + 1 : 2 };
      drawn.current = my; // a read of this turn that was asked for fewer pages does not replace this
      setGot((was) => { const had = was?.of === of ? was.a : null; return { of, at: Date.now(), a: had ? joinNeeds(had, x) : x }; });
    }).catch((e: Error) => { if (my === turn.current) failed(my, e); }).finally(() => { if (my === turn.current) setLoading(false); });
  };
  return { a, readAt: a ? got!.at : null, denied: refused === of, error, loading, retry, more };
}

/** The list of work the new Work page draws: the first page and then, as the person scrolls, the next ones by cursor, never the whole store. The counts by state and the total are the
 *  server's for the filters asked; the rows are only those loaded. A refresh reads the pages loaded so far again, and an answer to an older question is dropped. */
export interface WorkIndexState { /** when the rows on screen were last read whole */ readAt: number | null; data: WorkIndexResponse | null; rows: WorkItem[]; error: string | null; denied: boolean; loading: boolean; hasMore: boolean; more: () => void; retry: () => void }
const EMPTY_WORK_INDEX: WorkItem[] = [];
export function useWorkIndex(q: WorkIndexQuery, refresh: unknown, enabled = true): WorkIndexState {
  const key = JSON.stringify(q);
  const [snapshot, setSnapshot] = useState<{ key: string; data: WorkIndexResponse; rows: WorkItem[]; at: number } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string; denied: boolean } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const turn = useRef(0), drawn = useRef(0), dropped = useRef(0), loaded = useRef({ key, pages: 0 }), paginating = useRef<string | null>(null);
  const asked = useRef<string | null>(null), gone = useRef(false);
  asked.current = enabled ? key : null;
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  const current = enabled && snapshot?.key === key ? snapshot : null;
  const issue = enabled && failure?.key === key ? failure : null;
  useEffect(() => {
    if (!enabled) return;
    const my = ++turn.current, keep = loaded.current.key === key ? Math.max(loaded.current.pages, 1) : 1;
    setPending(key);
    // A newer refresh does not drop this answer: reads slower than the changes would never be shown. An answer to another question, or older than the one on screen, is dropped.
    const stale = (): boolean => gone.current || asked.current !== key || my < drawn.current || my <= dropped.current;
    const failed = (e: unknown) => {
      if (stale()) return;
      drawn.current = my;
      const denied = e instanceof HttpError && [401, 403, 404].includes(e.status);
      if (denied) setSnapshot(null);
      setFailure({ key, message: (e as Error).message || "Could not load the work list.", denied });
    };
    pageRead(() => { if (my === turn.current) void (async (): Promise<void> => {
      const out = new Map<string, WorkItem>();
      let first: WorkIndexResponse | null = null, cursor: string | null = null;
      for (let pages = 0; pages < keep; pages++) {
        const r: WorkIndexResponse = await getWorkIndex({ ...q, cursor });
        if (stale()) return;
        first ??= r;
        for (const w of r.work) out.set(w.id, w);
        cursor = r.next_cursor;
        if (!cursor) break;
      }
      drawn.current = my;
      loaded.current = { key, pages: Math.max(1, pageCount(out.size, q.limit)) };
      setSnapshot({ key, data: { ...first!, next_cursor: cursor }, rows: [...out.values()], at: Date.now() });
      setFailure(null);
    })().catch(failed).finally(() => { if (my === turn.current) setPending(null); }); });
  }, [key, refresh, again, enabled]); // eslint-disable-line react-hooks/exhaustive-deps -- key holds q
  const cursor = current?.data.next_cursor;
  const more = useCallback((): void => {
    const my = turn.current;
    if (!enabled || !cursor || pending === key || paginating.current === key) return;
    paginating.current = key;
    setPending(key);
    const stale = (): boolean => gone.current || asked.current !== key || my < drawn.current;
    getWorkIndex({ ...q, cursor }).then((r) => {
      if (stale()) return;
      const passed = turn.current > my;
      if (passed) dropped.current = turn.current; // a read asked while this page was on its way holds fewer pages and does not replace it
      loaded.current = { key, pages: loaded.current.pages + 1 };
      if (passed) setAgain((n) => n + 1); // what that read was asked for is read again, with this page
      setSnapshot((had) => had?.key === key ? { key, at: had.at, data: { ...had.data, states: r.states, total: r.total, next_cursor: r.next_cursor }, rows: [...had.rows, ...r.work.filter((w) => !had.rows.some((o) => o.id === w.id))] } : had);
      setFailure(null);
    }).catch((e: unknown) => {
      if (stale()) return;
      const denied = e instanceof HttpError && [401, 403, 404].includes(e.status);
      if (denied) setSnapshot(null);
      setFailure({ key, message: (e as Error).message || "Could not load more work.", denied });
    }).finally(() => {
      if (paginating.current === key) paginating.current = null;
      if (my === turn.current) setPending(null);
    });
  }, [cursor, key, pending, enabled]); // eslint-disable-line react-hooks/exhaustive-deps -- key holds q
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  return { readAt: current?.at ?? null, data: current?.data ?? null, rows: current?.rows ?? EMPTY_WORK_INDEX, error: issue?.message ?? null, denied: issue?.denied ?? false,
    loading: enabled && (pending === key || (!current && !issue)), hasMore: !!cursor, more, retry };
}
const pageCount = (rows: number, size = 100): number => Math.ceil(rows / Math.max(size, 1));

/** The door of this Hub (GET /auth/door), read once when asked for. null while it is being read; restarting when the Hub did not answer; an older Hub without a door gets the plain one. */
export function useDoor(on: boolean): { door: Door | null; restarting: boolean; again: () => void } {
  const [door, setDoor] = useState<Door | null>(null), [restarting, setRestarting] = useState(false), [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    getDoor().then((d) => { if (!live) return; if (d === "restarting") { setRestarting(true); setDoor(null); } else { setRestarting(false); setDoor(d); } }, () => { if (live) setDoor(noDoor()); });
    return () => { live = false; };
  }, [on, n]);
  useEffect(() => (restarting ? waitForHub(() => setN((x) => x + 1)) : undefined), [restarting]);
  return { door, restarting, again: () => setN((x) => x + 1) };
}
/** What is waiting for this person to answer: a browser asking to open the Hub, a computer asking to use it as them (GET /v1/open/asks). A Hub that pushes asks on its stream
 *  is read when it says so and once a minute; an older one every few seconds while the tab is in view. A Hub or a credential that does not serve it (403, 404) is asked no more. */
export function useAsks(on: boolean, code: string | null = null): { asks: PendingAsk[]; ready: boolean; /** this sign-in may not answer */ denied: boolean; answer: (id: string, allow: boolean) => Promise<void>; reload: () => void } {
  const [asks, setAsks] = useState<PendingAsk[]>([]), [n, setN] = useState(0), [ready, setReady] = useState(false), [denied, setDenied] = useState(false);
  const [pushed, setPushed] = useState(asksPushed);
  const reading = useRef<(fresh?: boolean) => Promise<void> | void>(() => undefined);
  useEffect(() => {
    if (!on) return;
    let live = true, off = false, going: Promise<void> | null = null, more = false;
    // on the Hub's own computer the questions are its owner's; on a Hub people sign in to, each person answers their own
    const may = ownsHub().then(async (owner) => owner || (await getDoor().then((d) => d === "restarting" || !d.here)));
    // one read at a time; a push that lands during one reads once more after it, for that answer may be from before
    const ask = (fresh: boolean): Promise<void> => {
      if (going) { more ||= fresh; return going; }
      return (going = getAsks(code ?? undefined).then((r) => { if (live) { setAsks(r.asks); setReady(true); } }, (e: unknown) => { if (live) setReady(true); if (e instanceof HttpError && (e.status === 403 || e.status === 404)) off = true; if (live && e instanceof HttpError && e.status === 403) setDenied(true); throw e; })
        .finally(() => { going = null; if (more && live && !off) { more = false; void ask(false).catch(() => undefined); } }));
    };
    reading.current = (fresh = false) => may.then((yes) => { if (!live || off) return undefined; if (!yes) { setReady(true); setDenied(true); off = true; return undefined; } return ask(fresh); });
    // the first read, and that of a new code, is useLive's; this one is a reload
    if (n > 0) void Promise.resolve(reading.current(true)).catch(() => undefined);
    return () => { live = false; };
  }, [on, n, code]);
  useEffect(() => {
    let unread = false, had = asksPushed;
    const now = (): void => { void Promise.resolve(reading.current(true)).catch(() => undefined); };
    const heard = (frame: boolean): void => {
      const first = !had;
      had = asksPushed;
      setPushed(asksPushed);
      if (!frame) return;
      if (document.visibilityState === "hidden") unread = true; else if (!first) now(); // the first one changes how often, and that reads at once
    };
    const look = (): void => { if (unread && document.visibilityState !== "hidden") { unread = false; now(); } };
    askSubs.add(heard);
    setPushed(asksPushed);
    document.addEventListener("visibilitychange", look);
    return () => { askSubs.delete(heard); document.removeEventListener("visibilitychange", look); };
  }, []);
  useLive(() => reading.current(), pushed ? 60_000 : 3000, on, code ?? "");
  const answer = useCallback(async (id: string, allow: boolean, shown?: string): Promise<void> => { await answerAsk(id, allow, shown); setAsks((a) => a.filter((x) => x.id !== id)); setN((x) => x + 1); }, []);
  return { asks, ready, denied, answer, reload: () => setN((x) => x + 1) };
}
