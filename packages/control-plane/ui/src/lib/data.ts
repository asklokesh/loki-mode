// One place that loads the runs and the repositories and refreshes them when the server's event stream says a run changed. No timers.
import { useCallback, useEffect, useRef, useState } from "react";
import { getPrState, getRunDetail, getWork, getWorkspace, listAllRuns, notServed, probeWhoami, watchRuns, type RunRow, type WhoAmI, type WorkQuery, type WorkResponse } from "../api";
import { isRunning, runKey, repoName, tenancyFrom, type PrView } from "./model";

export interface Data { runs: RunRow[]; repos: string[]; blocked: ReadonlySet<string>; error: string | null; loading: boolean; tick: number; reload: () => void; /** #743: the service stopped answering (two failed stream connections in a row) */ down: boolean }

export function useData(): Data {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [repos, setRepos] = useState<string[]>([]);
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
        const [r, w] = await Promise.all([listAllRuns(), getWorkspace().catch(() => ({ repos: [] as string[] }))]);
        // A running run holds a question for the person only in its detail; look at the few that are running.
        const live = r.runs.filter(isRunning).slice(0, 20);
        const asks = await Promise.all(live.map((x) => getRunDetail(x.source_id, x.run_id).then((d) => (d.blocked_question ? runKey(x) : null)).catch(() => null)));
        setRuns(r.runs); setRepos(w.repos); setBlocked(new Set(asks.filter((k): k is string => k !== null))); setError(null); setTick((t) => t + 1);
      } catch (e) { setError((e as Error).message); }
      finally { busy.current = false; setLoading(false); if (again.current) { again.current = false; reload(); } }
    })();
  }, []);
  useEffect(() => { reload(); return watchRuns(reload, 3000, { onDown: () => setDown(true), onUp: () => setDown(false) }); }, [reload]);
  return { runs, repos, blocked, error, loading, tick, reload, down };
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
  const list = `${q.bucket ?? ""}|${q.repo ?? ""}|${q.include_hidden ? 1 : 0}`, key = `${list}|${q.q ?? ""}`;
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

/** Repositories the runs name, for the sidebar filter; when no run names one, the checkouts the workspace knows. */
export function repoList(repos: string[], runs: RunRow[]): string[] {
  const s = new Set<string>();
  for (const r of runs) { const n = repoName(r); if (n !== "unknown") s.add(n); }
  return [...(s.size ? s : new Set(repos))].sort();
}
/** Repositories a new run can start in: the checkouts the workspace knows plus those the runs name. */
export const startableRepos = (repos: string[], runs: RunRow[]): string[] => [...new Set([...repos, ...runs.map(repoName).filter((n) => n !== "unknown")])].sort();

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
