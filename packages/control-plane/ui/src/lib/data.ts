// One place that loads the runs and the repositories and refreshes them when the server's event stream says a run changed. No timers.
import { useCallback, useEffect, useRef, useState } from "react";
import { choicesOf as choicesOfRuns } from "../components/FilterBar";
import { getPrState, getRepoIssues, getRunDetail, getStartRequest, getWork, getWorkspace, HttpError, listAllRuns, notServed, probeWhoami, watchRuns, type RunRow, type StartAck, type WhoAmI, type Workspace, type WorkQuery, type WorkResponse } from "../api";
import { isRunning, runKey, repoName, startView, tenancyFrom, type GoalRow, type PrView } from "./model";
import { hubGet, isRedCheck, type CheckLike } from "./pages";

export interface Data { runs: RunRow[]; repos: string[]; /** source id to folder name, for runs that name no repository */ folders: Readonly<Record<string, string>>; blocked: ReadonlySet<string>; error: string | null; loading: boolean; tick: number; reload: () => void; /** #743: the service stopped answering (two failed stream connections in a row) */ down: boolean }

export function useData(): Data {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [ws, setWs] = useState<{ repos: string[]; folders: Record<string, string> }>({ repos: [], folders: {} });
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [down, setDown] = useState(false);
  const busy = useRef(false), again = useRef(false);
  const reload = useCallback((): void => {
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    void (async () => {
      try {
        const [r, w] = await Promise.all([listAllRuns(), getWorkspace().catch((): Workspace => ({ repos: [] }))]);
        // A running run holds a question for the person only in its detail; look at the few that are running.
        const live = r.runs.filter(isRunning).slice(0, 20);
        const asks = await Promise.all(live.map((x) => getRunDetail(x.source_id, x.run_id).then((d) => (d.blocked_question ? runKey(x) : null)).catch(() => null)));
        const folders = w.folders ?? {}, named = r.runs.map((x) => inFolder(x, x.source_id, folders));
        setRuns(named); setWs({ repos: repoList(named, w.recorded), folders }); setBlocked(new Set(asks.filter((k): k is string => k !== null))); setError(null); setTick((t) => t + 1);
      } catch (e) { setError((e as Error).message); }
      finally { busy.current = false; setLoading(false); if (again.current) { again.current = false; reload(); } }
    })();
  }, []);
  useEffect(() => { reload(); return watchRuns(reload, 3000, { onDown: () => setDown(true), onUp: () => setDown(false) }); }, [reload]);
  return { runs, repos: ws.repos, folders: ws.folders, blocked, error, loading, tick, reload, down };
}

/** Pull request states for the runs, from GET /v1/pr-state. The first answer is the server's cache; while it is asking GitHub it is asked again every 3 s, at most 10 times.
 *  A failed call reads as unknown (empty states, not checking), never as "not merged". Null until the first answer. */
export function usePrState(tick: number): PrView | null {
  const [pr, setPr] = useState<PrView | null>(null);
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout> | undefined;
    const go = (n: number): void => {
      getPrState().then((r) => { if (!alive) return; setPr({ states: r.states, checking: r.checking && n < 10 }); if (r.checking && n < 10) timer = setTimeout(() => go(n + 1), 3000); })
        .catch(() => { if (alive) setPr({ states: {}, checking: false }); });
    };
    go(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [tick]);
  return pr;
}

/** One list of work from GET /v1/work. refresh is any value that changes when the runs change (the event stream's tick, or a signature of the rows).
 *  The last answer stays on screen while a new one loads, and an answer that arrives after a newer request started is dropped. served is false once the
 *  server answered that it has no such route (an older Control Plane): the caller then shows the per-run list it already has. Another failure is error. */
export interface WorkState { data: WorkResponse | null; error: string | null; loading: boolean; served: boolean; retry: () => void }
export function useWork(q: WorkQuery, refresh: unknown, enabled = true): WorkState {
  const [data, setData] = useState<WorkResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [served, setServed] = useState(true);
  const [again, setAgain] = useState(0);
  const seq = useRef(0);
  // A new list (bucket, repository, hidden rows) clears the rows on screen; a new search text keeps them until its answer comes.
  const list = `${q.bucket ?? ""}|${q.repo ?? ""}|${q.include_hidden ? 1 : 0}|${q.runner ?? ""}|${q.actor ?? ""}|${q.model ?? ""}|${q.since ?? ""}`, key = `${list}|${q.q ?? ""}`; // RELEASE C: a new filter is a new list
  const lastList = useRef(list);
  useEffect(() => {
    if (!enabled || !served) return;
    const my = ++seq.current;
    if (lastList.current !== list) { lastList.current = list; setData(null); setError(null); }
    setLoading(true);
    getWork(q).then((w) => { if (my !== seq.current) return; setData(w); setError(null); })
      .catch((e: unknown) => { if (my !== seq.current) return; if (notServed(e)) setServed(false); else setError((e as Error).message || "Could not load the work list."); })
      .finally(() => { if (my === seq.current) setLoading(false); });
  }, [key, refresh, again, enabled, served]);
  const retry = useCallback((): void => setAgain((n) => n + 1), []);
  return { data, error, loading, served, retry };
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
    getRepoIssues(name).then(() => put(true), (e: unknown) => put(!isUnknownRepo(e)));
    return () => { alive = false; };
  }, [name, named, loading]);
  return named ? true : a && a.name === name ? a.known : null;
}

/** How many open pull requests of these repositories have a red "Loki verify" check, for the sidebar. Asked one repository at a time (the server keeps an
 *  answer for a minute) and at most every five minutes. Null when it is not known: nothing answered, or a repository failed and no red one was seen. */
export const CHECK_REPOS = 10, CHECK_EVERY_MS = 300_000;
export async function redChecks(repos: readonly string[], read: (repo: string) => Promise<{ prs: { check: CheckLike | null }[] }>): Promise<number | null> {
  let red = 0, missed = false;
  for (const r of repos.filter((x) => x.includes("/")).slice(0, CHECK_REPOS)) {
    try { red += (await read(r)).prs.filter((p) => isRedCheck(p.check)).length; }
    catch (e) { missed = true; if (e instanceof HttpError && (e.status === 403 || e.status === 404)) break; } // not this machine, or an older server: every other one answers the same
  }
  return repos.some((x) => x.includes("/")) && !(missed && red === 0) ? red : null;
}
export function useRedChecks(repos: readonly string[], tick: number): number | null {
  const [n, setN] = useState<number | null>(null);
  const key = repos.join("\n"), last = useRef({ key: "", at: 0 });
  useEffect(() => {
    if (!key) { setN(null); return; }
    if (last.current.key === key && Date.now() - last.current.at < CHECK_EVERY_MS) return;
    last.current = { key, at: Date.now() };
    void redChecks(key.split("\n"), (r) => hubGet(`/v1/verify-pr/checks?repo=${encodeURIComponent(r)}`)).then((x) => { if (last.current.key === key) setN(x); });
  }, [key, tick]);
  return n;
}

/** The one table rule's other half (styles.css, under 620 px): writes each cell's column name into data-label, and the table roles that a stacked layout
 *  would otherwise lose. A cell that spans columns, and one under an empty heading, gets no name. */
export function labelTables(root: ParentNode): void {
  const role = (e: Element, r: string): void => { if (e.getAttribute("role") !== r) e.setAttribute("role", r); };
  for (const t of root.querySelectorAll<HTMLTableElement>(".tw table")) {
    const heads = [...t.querySelectorAll("thead th")];
    role(t, "table");
    for (const g of t.querySelectorAll("thead,tbody")) role(g, "rowgroup");
    for (const h of heads) role(h, "columnheader");
    for (const tr of t.querySelectorAll("tr")) {
      role(tr, "row");
      let col = 0;
      for (const c of tr.querySelectorAll<HTMLTableCellElement>("td")) {
        const name = c.colSpan > 1 ? "" : heads[col]?.textContent?.trim() ?? "";
        col += c.colSpan; role(c, "cell");
        if (c.dataset.label !== name) c.dataset.label = name;
      }
    }
  }
}
/** Keeps every table on the page labelled as pages come and go. */
export function useTableLabels(): void {
  useEffect(() => {
    labelTables(document);
    const o = new MutationObserver(() => labelTables(document));
    o.observe(document.body, { childList: true, subtree: true });
    return () => o.disconnect();
  }, []);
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

/** A set of run keys kept in localStorage (the runs the person dismissed from Needs you). Storage can be missing or blocked: then it lives for the page only. */
export function useSeen(): [ReadonlySet<string>, (k: string) => void] {
  const KEY = "loki-control-seen";
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => { try { return new Set<string>(JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[]); } catch { return new Set(); } });
  const add = useCallback((k: string): void => {
    setSeen((p) => { const n = new Set(p); n.add(k); try { localStorage.setItem(KEY, JSON.stringify([...n].slice(-500))); } catch { /* storage blocked */ } return n; });
  }, []);
  return [seen, add];
}

export type Theme = "light" | "dark" | null;
export function useTheme(): [Theme, () => void] {
  const KEY = "loki-control-theme";
  const [t, setT] = useState<Theme>(() => { try { const v = localStorage.getItem(KEY); return v === "light" || v === "dark" ? v : null; } catch { return null; } });
  useEffect(() => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }, [t]);
  const toggle = useCallback((): void => {
    setT((p) => {
      const dark = p ? p === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      const n: Theme = dark ? "light" : "dark";
      try { localStorage.setItem(KEY, n); } catch { /* storage blocked */ }
      return n;
    });
  }, []);
  return [t, toggle];
}

/** Lane E1: whether the server reports tenancy on, asked once per page load (GET /v1/whoami, a plain fetch). who is the signed-in token when the
 *  server said who it is (null on a 403: tenancy is on but this token may not ask). Off until the answer comes, so nothing flickers in. */
export function useTenancy(): { on: boolean; who: WhoAmI | null } {
  const [t, setT] = useState<{ on: boolean; who: WhoAmI | null }>({ on: false, who: null });
  useEffect(() => {
    let alive = true;
    void probeWhoami().then(({ status, body }) => { if (alive && tenancyFrom(status, body)) setT({ on: true, who: status === 200 ? (body as WhoAmI) : null }); });
    return () => { alive = false; };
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
    } catch (e) { v = startView(null, (e as Error).message || "The start failed."); if (live()) setView(v); }
    return v;
  }, []);
  return { view, busy: view?.phase === "starting", run, clear: useCallback(() => { gen.current++; setView(null); }, []) };
}

/** HUB FILTERS R2: the filter choices every list view offers, from the newest runs (two pages of GET /v1/runs); empty until they load, never an error. */
export function useFilterChoices(): import("../components/FilterBar").FilterChoices {
  const [c, setC] = useState<import("../components/FilterBar").FilterChoices>({ repos: [], runners: [], actors: [], models: [] });
  useEffect(() => { let live = true; listAllRuns({}, 2).then((r) => { if (live) setC(choicesOfRuns(r.runs)); }).catch(() => {}); return () => { live = false; }; }, []);
  return c;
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
export function readGoals(force = false, get: <T>(path: string) => Promise<T> = hubGet, now: () => number = Date.now): void {
  if (goalsBusy || (!force && goalsAt && now() - goalsAt < GOALS_EVERY_MS) || !goalsNow.served || !goalsNow.here) return;
  goalsBusy = true; goalsAt = now();
  get<GoalsRead>("/v1/programs").then((d) => goalsPut({ ...goalsNow, data: { read_at: d.read_at, programs: Array.isArray(d.programs) ? d.programs : [], skipped: Array.isArray(d.skipped) ? d.skipped : [] }, error: null, loading: false }),
    (e: unknown) => goalsPut(notServed(e) ? { ...goalsNow, served: false, loading: false } : e instanceof HttpError && e.status === 403 ? { ...goalsNow, here: false, loading: false } : { ...goalsNow, error: (e as Error).message || "Could not read the goals.", loading: false }))
    .finally(() => { goalsBusy = false; });
}
/** What was last read, without subscribing (a test reads it; pages use useGoals). */
export const goalsSnapshot = (): GoalsState => goalsNow;
/** Forget what was read (a test starts from nothing). */
export function resetGoals(): void { goalsNow = goalsInit; goalsAt = 0; goalsBusy = false; goalsSubs.clear(); }
export function useGoals(tick = 0): GoalsState {
  const [s, setS] = useState<GoalsState>(goalsNow);
  useEffect(() => { goalsSubs.add(setS); setS(goalsNow); readGoals(); const t = setInterval(() => readGoals(), GOALS_EVERY_MS); return () => { goalsSubs.delete(setS); clearInterval(t); }; }, []);
  useEffect(() => { readGoals(); }, [tick]); // a run changing may mean a part changed; the wait above keeps this to one read a minute
  return s;
}
