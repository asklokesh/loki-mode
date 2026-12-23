// Repositories (#repos): one table of the repositories this Hub knows, each with its work counted from one read of the work index, and Add a repository
// (POST /v1/repos/add). Tabs: Repositories, Checks, Knowledge, Moves (the last three are the all-repository lists). readAllWork reads the index page by page;
// Repo.tsx reads one repository the same way.
import { useCallback, useEffect, useMemo, useState } from "react";
import { getRepos, getWorkIndex, sendJson, type PieceState, type ProofLabel, type WorkCaps, type WorkIndexQuery, type WorkItem } from "../api";
import { inFolder, useAct } from "../lib/data";
import { href } from "../lib/router";
import { Button, Dialog, TextField, Tabs } from "./Controls";
import { Empty, ErrorNote, Money, NotAllowed, Note, Time, type ProofLabel as ProofWord } from "./Status";
import { DataTable, FilterBar, type Column, type FilterDef } from "./Table";
import { ownerName } from "./VerifySetup";
import { ReposAddMany } from "./ReposAddMany";

export const DAY30 = 30 * 86_400_000;

/** Every piece of work the index holds for the question, page by page (the server sorts and counts; this joins its pages). */
export async function readAllWork(q: WorkIndexQuery): Promise<{ work: WorkItem[]; caps: WorkCaps | null }> {
  const out: WorkItem[] = [];
  let cursor: string | null = null, caps: WorkCaps | null = null;
  for (let pages = 0; pages < 400; pages++) {
    const r = await getWorkIndex({ ...q, state: "all", limit: 500, cursor });
    out.push(...r.work); caps ??= r.caps ?? null; cursor = r.next_cursor;
    if (!cursor) break;
  }
  return { work: out, caps };
}

export interface RepoCount { repo: string; waiting: number; running: number; merged30: number; all: number; spent30: number | null; last: string | null }
const inLast30 = (w: WorkItem, now: number): boolean => { const t = Date.parse(w.updated_at ?? w.latest.started_at ?? ""); return Number.isFinite(t) && now - t <= DAY30; };

/** One row per repository, counted from the pieces of work (a repository with no work yet has zeros and no spend). */
export function countRepos(work: readonly WorkItem[], repos: readonly string[], now = Date.now()): RepoCount[] {
  const by = new Map<string, RepoCount>();
  const at = (repo: string): RepoCount => { let c = by.get(repo); if (!c) { c = { repo, waiting: 0, running: 0, merged30: 0, all: 0, spent30: null, last: null }; by.set(repo, c); } return c; };
  for (const r of repos) at(r);
  for (const w of work) {
    const repo = w.origin_repo ?? w.folder; if (!repo) continue;
    const c = at(repo), s: PieceState | undefined = w.state;
    c.all++;
    if (s === "waiting") c.waiting++;
    if (s === "running") c.running++;
    if (s === "merged" && inLast30(w, now)) c.merged30++;
    if (inLast30(w, now) && typeof w.cost_usd_total === "number") c.spent30 = (c.spent30 ?? 0) + w.cost_usd_total;
    const t = w.updated_at ?? w.latest.started_at ?? null;
    if (t && (!c.last || t > c.last)) c.last = t;
  }
  return [...by.values()];
}

/** Add a repository: it is copied onto the machine that runs this Hub. A viewer who cannot add one is told who can. */
function AddDialog({ caps, onClose, onAdded }: { caps: WorkCaps | null; onClose: () => void; onAdded: (repo: string) => void }) {
  const [v, setV] = useState("");
  const { busy, said, act } = useAct();
  const name = ownerName(v), can = !!caps?.act;
  const go = (): void => { if (name && !busy) void act(async () => { const r = await sendJson<{ repo: string; folder: string }>("POST", "/v1/repos/add", { repo: name }); setV(""); onAdded(r.repo); return `${r.repo} is on this machine now.`; }); };
  return (
    <Dialog title="Add a repository" slim onClose={onClose} foot={can ? <><Button onClick={onClose}>Close</Button><Button kind="main" busy={busy} disabled={!name} onClick={go}>Add it</Button></> : <Button onClick={onClose}>Close</Button>}>
      {can ? (
        <form onSubmit={(e) => { e.preventDefault(); go(); }}>
          <TextField autoFocus label="Repository on GitHub" help="Loki copies it onto this machine with the GitHub login this machine already has." value={v} onChange={(e) => setV(e.target.value)} placeholder="owner/name" autoCapitalize="none" autoComplete="off" spellCheck={false}
            error={v.trim() && !name ? "Write it as owner/name, the way it reads in its GitHub address." : undefined} aria-invalid={v.trim() !== "" && !name} />
          {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
        </form>
      ) : <NotAllowed>Adding a repository copies it onto the machine that runs this Hub. Open the Hub on that machine, or ask its owner to add it.</NotAllowed>}
    </Dialog>
  );
}

export type RepoTop = "repos" | "checks" | "knowledge" | "moves" | "holes";
export const repoTabs = (current: RepoTop, n?: number) => (
  <Tabs label="Repository lists" current={current} tabs={[{ id: "repos", label: "Repositories", href: href.hub("repos"), count: n }, { id: "checks", label: "Checks", href: href.hub("checks") }, { id: "knowledge", label: "Knowledge", href: href.hub("knowledge") }, { id: "moves", label: "Moves", href: href.hub("moves") }, { id: "holes", label: "Known holes", href: href.hub("holes") }]} />
);

/** The filter buttons of a list whose filters live in the address: each spec reads its value from the query and writes it back. */
export function filtersOf(specs: readonly { key: string; label: string; options: { value: string; label: string }[] }[], query: Readonly<Record<string, string>> | undefined, set: (q: Record<string, string | null>) => void): FilterDef[] {
  return specs.map((f) => ({ ...f, value: query?.[f.key] ? [query[f.key]!] : [], onChange: (v: string[]) => set({ [f.key]: v[0] ?? null }) }));
}

type SortKey = "repo" | "waiting" | "running" | "merged30" | "all" | "spent30" | "last";
const compare = (a: RepoCount, b: RepoCount, key: SortKey): number => {
  if (key === "repo") return a.repo.localeCompare(b.repo);
  if (key === "last") return (a.last ?? "").localeCompare(b.last ?? "");
  return (a[key] ?? -1) - (b[key] ?? -1);
};

/** loading, error and onRetry are the read of the repository list; until App passes them the list is taken as read. */
export function Repos({ repos, tick, onHandIn, folders, loading = false, error = null, onRetry = () => undefined }: { repos: string[]; tick: number; onHandIn: (repo: string) => void; folders?: Readonly<Record<string, string>>; loading?: boolean; error?: string | null; onRetry?: () => void }) {
  const [work, setWork] = useState<WorkItem[] | null>(null), [caps, setCaps] = useState<WorkCaps | null>(null), [err, setErr] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>([]), [dlg, setDlg] = useState(false), [many, setMany] = useState(false), [q, setQ] = useState(""), [again, setAgain] = useState(0);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" } | null>(null);
  useEffect(() => {
    let live = true;
    readAllWork({}).then((r) => { if (live) { setWork(r.work); setCaps(r.caps); setErr(null); } }).catch((e: unknown) => { if (live) setErr((e as Error).message || "Could not read the work."); });
    return () => { live = false; };
  }, [tick, again]);
  // the ones added and not worked in yet: they are repositories of this Hub too, with no work to count
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => { let live = true; getRepos().then((k) => { if (live) setKnown(k.repos.filter((x) => x !== k.default_repo)); }).catch(() => { /* not on this machine: the list itself is all there is */ }); return () => { live = false; }; }, [tick, added]);
  const rows = useMemo(() => {
    // work that names no repository is counted in the folder it was made in
    const named = (work ?? []).map((w) => inFolder(w, w.latest.source_id, folders ?? {}));
    const worked = new Set([...added, ...repos, ...named.map((w) => w.origin_repo ?? w.folder ?? "")].flatMap((x) => [x.toLowerCase(), x.toLowerCase().split("/").pop() ?? ""]));
    const all = countRepos(named, [...new Set([...added, ...repos, ...known.filter((k) => !worked.has(k.toLowerCase()))])]), words = q.trim().toLowerCase();
    const shown = words ? all.filter((r) => r.repo.toLowerCase().includes(words)) : all;
    const by = sort ?? { key: "waiting" as SortKey, dir: "desc" as const };
    return [...shown].sort((a, b) => (sort ? 0 : compare(b, a, "waiting") || compare(b, a, "last")) || (compare(a, b, by.key) * (by.dir === "asc" ? 1 : -1)) || a.repo.localeCompare(b.repo));
  }, [work, folders, repos, added, known, q, sort]);
  const onSort = (key: string): void => setSort((s) => ({ key: key as SortKey, dir: s?.key === key && s.dir === "desc" ? "asc" : "desc" }));
  const cols: Column<RepoCount>[] = [
    { key: "repo", label: "Repository", sortable: true, cell: (r) => <a className="lk-name lk-cut" href={href.repo(r.repo)} title={r.repo}>{r.repo}</a> },
    { key: "waiting", label: "Waiting", w: 96, num: true, sortable: true, cell: (r) => r.waiting },
    { key: "running", label: "Running", w: 96, num: true, sortable: true, from: 1280, cell: (r) => r.running },
    { key: "merged30", label: "Merged (30 d)", w: 128, num: true, sortable: true, from: 1280, cell: (r) => r.merged30 },
    { key: "all", label: "All work", w: 96, num: true, sortable: true, from: 1400, cell: (r) => r.all },
    { key: "spent30", label: "Spent (30 d)", w: 128, num: true, sortable: true, from: 1280, cell: (r) => (r.all === 0 ? "" : <Money usd={r.spent30} missing="not measured" />) },
    { key: "last", label: "Last work", w: 112, sortable: true, cell: (r) => <Time at={r.last} /> },
    { key: "act", label: "", w: 80, num: true, cell: (r) => <span className="lk-late"><Button small onClick={() => onHandIn(r.repo)} aria-label={`Start in ${r.repo}`}>Start</Button></span> },
  ];
  const failed = err ?? error, waiting = work === null && !err, none = !waiting && rows.length === 0;
  const add = <Button kind="main" icon="plus" onClick={() => setDlg(true)}>Add a repository</Button>;
  const retry = useCallback(() => { setErr(null); setAgain((n) => n + 1); onRetry(); }, [onRetry]);
  return (
    <>
      {repoTabs("repos", rows.length || undefined)}
      <>
          <FilterBar filters={[]} search={{ value: q, onChange: setQ, placeholder: "Search in list" }} right={<><Button onClick={() => setMany(true)}>Add many</Button>{add}</>} />
          <div className="lk-scroll" tabIndex={0} aria-label="List of repositories">
            <DataTable label="Repositories" columns={cols} rows={rows} rowId={(r) => r.repo} sort={sort ?? { key: "waiting", dir: "desc" }} onSort={onSort} hrefOf={(r) => href.repo(r.repo)}
              loading={(waiting || loading) && rows.length === 0 && !failed}
              loadingSay="Reading the repositories"
              error={failed && rows.length === 0 ? <ErrorNote title="The repositories could not be read" what={failed} who="The Hub may be down, or you may be signed out." action={<Button onClick={retry}>Try again</Button>} /> : undefined}
              empty={none ? <Empty icon="repo" title={q.trim() ? "No repository matches that" : "No repository yet"} action={q.trim() ? <Button onClick={() => setQ("")}>Clear the search</Button> : add}>{q.trim() ? "Try a shorter name." : "One is listed here when Loki works in it, or when you add it."}</Empty> : undefined}
              summary={(r) => ({ icon: "repo", title: r.repo, facts: `${r.waiting} waiting · ${r.all} work · ${r.last ? "last work " : "no work yet"}${r.last ? new Date(r.last).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : ""}`, href: href.repo(r.repo) })} />
          </div>
      </>
      {many ? <Dialog title="Add many repositories" onClose={() => setMany(false)}><ReposAddMany caps={caps} onAdded={() => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }} /></Dialog> : null}
      {dlg ? <AddDialog caps={caps} onClose={() => setDlg(false)} onAdded={(r) => setAdded((o) => [r, ...o.filter((x) => x !== r)])} /> : null}
    </>
  );
}
