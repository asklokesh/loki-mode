// Repositories (#repos): one plain list of the repositories this Hub knows, most needing a person first, each with its work counted from one read of the work index,
// and Add a repository (POST /v1/repos/add, or many at once). needLine is the count sentence of this list and of a repository's page. readAllWork reads the index page by
// page; Repo.tsx reads one repository the same way.
import { useCallback, useEffect, useMemo, useState } from "react";
import { getRepos, getWorkIndex, sendJson, type PieceState, type WorkCaps, type WorkIndexQuery, type WorkItem } from "../api";
import { inFolder, keep, useAct, useKept } from "../lib/data";
import { sigUnchecked } from "../lib/model";
import { href } from "../lib/router";
import { useFrame } from "./Shell";
import { Button, Dialog, TextField } from "./Controls";
import { Mark } from "./Mark";
import { AsOf, Empty, ErrorNote, Loading, NotAllowed, Note, Time } from "./Status";
import { FilterBar, ListRow, ListRows, type FilterDef } from "./Table";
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

/** proven: its pieces that are Verified, with no signature this Hub could not check; absent in a list kept from an older Hub. */
export interface RepoCount { repo: string; waiting: number; ready: number; running: number; all: number; proven?: number; last: string | null }

/** Verified, and this Hub did not fail to check its signature: the only label a repository's seal counts as proven. */
export const isProven = (w: WorkItem): boolean => w.proof?.label === "verified" && !sigUnchecked(w.proof);
/** A repository's own seal: one bead for each of its pieces of work, the proven ones solid, the dot when one waits for you. */
export const RepoSeal = ({ c, size }: { c: Omit<RepoCount, "repo" | "last">; size?: "row" | "page" }) => <Mark size={size} state={c.waiting + c.ready ? "waiting" : c.running ? "running" : "ready"} proven={c.proven} total={c.all} say={c.all ? `${c.proven === undefined ? "" : `${c.proven} of `}${c.all} pieces of work${c.proven === undefined ? "" : " proven"}` : "No work yet"} />;

/** One row per repository, counted from the pieces of work (a repository with no work yet has zeros). */
export function countRepos(work: readonly WorkItem[], repos: readonly string[]): RepoCount[] {
  const by = new Map<string, RepoCount>();
  const at = (repo: string): RepoCount => {
    let c = by.get(repo);
    if (!c) {
      c = { repo, waiting: 0, ready: 0, running: 0, all: 0, proven: 0, last: null };
      by.set(repo, c);
    }
    return c;
  };
  for (const r of repos) at(r);
  for (const w of work) {
    const repo = w.origin_repo ?? w.folder;
    if (!repo) continue;
    const c = at(repo), s: PieceState | undefined = w.state;
    c.all++;
    if (isProven(w)) c.proven = (c.proven ?? 0) + 1;
    if (s === "waiting") c.waiting++;
    if (s === "ready") c.ready++;
    if (s === "running") c.running++;
    const t = w.updated_at ?? w.latest.started_at ?? null;
    if (t && (!c.last || t > c.last)) c.last = t;
  }
  return [...by.values()];
}

/** The one count sentence. needs is waiting plus ready, the same as #work/needs. Zero parts are left out. */
export const needLine = (c: { needs: number; running: number; merged30?: number; all: number }): string => {
  if (!c.all) return "Nothing has been done here yet.";
  const parts = [
    c.needs ? `${c.needs} ${c.needs === 1 ? "needs" : "need"} you` : "",
    c.running ? `${c.running} running` : "",
    c.merged30 ? `${c.merged30} merged in the last 30 days` : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join(", ")}.` : "Nothing needs you and nothing is running.";
};

/** Add a repository: it is copied onto the machine that runs this Hub. A viewer who cannot add one is told who can. */
function AddDialog({ caps, onClose, onAdded, onMany, onStart }: { caps: WorkCaps | null; onClose: () => void; onAdded: (repo: string) => void; onMany: () => void; onStart: (repo: string) => void }) {
  const [v, setV] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const { busy, said, act } = useAct();
  const name = ownerName(v), can = !!caps?.act;
  const go = (): void => {
    if (!name || busy) return;
    void act(async () => {
      const r = await sendJson<{ repo: string; folder: string }>("POST", "/v1/repos/add", { repo: name });
      setV("");
      setDone(r.repo);
      onAdded(r.repo);
      return `${r.repo} is on this machine now.`;
    });
  };
  const many = <Button kind="plain" onClick={onMany}>Add many at once</Button>;
  return (
    <Dialog title="Add a repository" slim onClose={onClose} foot={can ? <>{many}<Button onClick={onClose}>Close</Button><Button kind="main" busy={busy} disabled={!name} onClick={go}>Add it</Button></> : <>{many}<Button onClick={onClose}>Close</Button></>}>
      {can ? (
        <form onSubmit={(e) => { e.preventDefault(); go(); }}>
          <TextField autoFocus label="Repository on GitHub" help="Loki copies it onto this machine with the GitHub login this machine already has." value={v} onChange={(e) => setV(e.target.value)} placeholder="owner/name" kind="code" autoComplete="off"
            error={v.trim() && !name ? "Write it as owner/name, the way it reads in its GitHub address." : undefined} aria-invalid={v.trim() !== "" && !name} />
          {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
          {done && said && !said.bad ? <div className="lk-acts"><Button onClick={() => { onClose(); onStart(done); }}>Start work in it</Button></div> : null}
        </form>
      ) : <NotAllowed>Adding a repository copies it onto the machine that runs this Hub. Open the Hub on that machine, or ask its owner to add it.</NotAllowed>}
    </Dialog>
  );
}

/** The filter buttons of a list whose filters live in the address: each spec reads its value from the query and writes it back. */
export function filtersOf(specs: readonly { key: string; label: string; options: { value: string; label: string }[] }[], query: Readonly<Record<string, string>> | undefined, set: (q: Record<string, string | null>) => void): FilterDef[] {
  return specs.map((f) => ({ ...f, value: query?.[f.key] ? [query[f.key]!] : [], onChange: (v: string[]) => set({ [f.key]: v[0] ?? null }) }));
}

/** loading, error and onRetry are the read of the repository list; until App passes them the list is taken as read. */
export function Repos({ repos, tick, onHandIn, folders, loading = false, error = null, onRetry = () => undefined }: { repos: string[]; tick: number; onHandIn: (repo: string) => void; folders?: Readonly<Record<string, string>>; loading?: boolean; error?: string | null; onRetry?: () => void }) {
  useFrame({ ownMain: true });
  const [work, setWork] = useState<WorkItem[] | null>(null), [caps, setCaps] = useState<WorkCaps | null>(null), [err, setErr] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>([]), [dlg, setDlg] = useState(false), [many, setMany] = useState(false), [q, setQ] = useState(""), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    readAllWork({}).then((r) => { if (live) { setWork(r.work); setCaps(r.caps); setErr(null); } }).catch((e: unknown) => { if (live) setErr((e as Error).message || "Could not read the work."); });
    return () => { live = false; };
  }, [tick, again]);
  // the ones added and not worked in yet: they are repositories of this Hub too, with no work to count
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => { let live = true; getRepos().then((k) => { if (live) setKnown(k.repos.filter((x) => x !== k.default_repo)); }).catch(() => { /* not on this machine: the list itself is all there is */ }); return () => { live = false; }; }, [tick, added]);
  const counted = useMemo(() => {
    // work that names no repository is counted in the folder it was made in
    const named = (work ?? []).map((w) => inFolder(w, w.latest.source_id, folders ?? {}));
    const worked = new Set([...added, ...repos, ...named.map((w) => w.origin_repo ?? w.folder ?? "")].flatMap((x) => [x.toLowerCase(), x.toLowerCase().split("/").pop() ?? ""]));
    const all = countRepos(named, [...new Set([...added, ...repos, ...known.filter((k) => !worked.has(k.toLowerCase()))])]);
    // the ones that need a person first, then the newest work
    return all.sort((a, b) => b.waiting + b.ready - (a.waiting + a.ready) || (b.last ?? "").localeCompare(a.last ?? "") || a.repo.localeCompare(b.repo));
  }, [work, folders, repos, added, known]);
  const { shown, asOf } = useKept<RepoCount[]>("repos", work ? counted : null);
  useEffect(() => { if (work && !err) keep("repos", counted); }, [work, err, counted]);
  const words = q.trim().toLowerCase();
  const rows = (shown ?? []).filter((r) => !words || r.repo.toLowerCase().includes(words));
  const failed = err ?? error;
  const add = <Button kind="main" icon="plus" onClick={() => setDlg(true)}>Add a repository</Button>;
  const retry = useCallback(() => { setErr(null); setAgain((n) => n + 1); onRetry(); }, [onRetry]);
  const note = failed ? <ErrorNote title="The repositories could not be read" what={failed} who="The Hub may be down, or you may be signed out." action={<Button onClick={retry}>Try again</Button>} /> : null;
  return (
    <>
      <FilterBar filters={[]} search={{ value: q, onChange: setQ, placeholder: "Search in list" }} right={add} />
      <div className="lk-scroll" tabIndex={0} aria-label="List of repositories">
        {asOf !== null ? <div className="lk-list-head"><h2>Repositories</h2><AsOf at={asOf} /></div> : null}
        {note}
        {(!shown || (loading && rows.length === 0)) && !failed ? <Loading what="Reading the repositories" />
          : rows.length ? (
            <ListRows label="Repositories">
              {rows.map((r) => <ListRow key={r.repo} href={href.repo(r.repo)} mark={<RepoSeal c={r} />} title={r.repo} facts={r.all ? needLine({ needs: r.waiting + r.ready, running: r.running, all: r.all }) : "No work yet"} right={<Time at={r.last} ago={false} />} />)}
            </ListRows>
          ) : !shown ? null : words ? <Empty icon="repo" title="No repository matches that" action={<Button onClick={() => setQ("")}>Clear the search</Button>}>Try a shorter name.</Empty>
          : <Empty icon="repo" title="No repository yet" action={add}>Add one, or start a new app from Home.</Empty>}
      </div>
      {many ? <Dialog title="Add many repositories" onClose={() => setMany(false)}><ReposAddMany caps={caps} onAdded={() => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }} /></Dialog> : null}
      {dlg ? <AddDialog caps={caps} onClose={() => setDlg(false)} onAdded={(r) => setAdded((o) => [r, ...o.filter((x) => x !== r)])} onMany={() => { setDlg(false); setMany(true); }} onStart={onHandIn} /> : null}
    </>
  );
}
