// Repositories (#repos): one plain list of the repositories this Hub knows, most needing a person first, each with the server's own count of its work (GET /v1/work/counts),
// and Add a repository (POST /v1/repos/add, or many at once). needLine is the count sentence of this list and of a repository's page.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { get, getRepos, getWorkCaps, sendJson, type RepoCountsAnswer, type WorkCaps, type WorkItem } from "../api";
import { keep, useAct, useKept } from "../lib/data";
import { sigUnchecked } from "../lib/model";
import { href, HUB_TITLES } from "../lib/router";
import { NEW_WORK, useFrame } from "./Shell";
import { Button, Dialog, MenuButton, TextField, type MenuItem } from "./Controls";
import { Mark } from "./Mark";
import { AsOf, Empty, ErrorNote, Loading, NotAllowed, Note, Time } from "./Status";
import { FilterBar, ListRow, ListRows, type FilterDef } from "./Table";
import { ownerName } from "./VerifySetup";
import { ReposAddMany } from "./ReposAddMany";

export const DAY30 = 30 * 86_400_000;

export const getRepoCounts = (): Promise<RepoCountsAnswer> => get<RepoCountsAnswer>("/v1/work/counts?by=repo");

/** proven: its pieces that are Verified, with no signature this Hub could not check; absent in a list kept from an older Hub. */
export interface RepoCount { repo: string; waiting: number; ready: number; running: number; all: number; proven?: number; last: string | null }

/** Verified, and this Hub did not fail to check its signature: the only label a repository's seal counts as proven. */
export const isProven = (w: WorkItem): boolean => w.proof?.label === "verified" && !sigUnchecked(w.proof);
/** A repository's own seal: one bead for each of its pieces of work, the proven ones solid, the dot when one waits for you. */
export const RepoSeal = ({ c, size }: { c: Omit<RepoCount, "repo" | "last">; size?: "row" | "page" }) => <Mark size={size} state={c.waiting + c.ready ? "waiting" : c.running ? "running" : "ready"} proven={c.proven} total={c.all} say={c.all ? `${c.proven === undefined ? "" : `${c.proven} of `}${c.all} pieces of work${c.proven === undefined ? "" : " proven"}` : "No work yet"} />;

/** One row per repository: the server's counts, then zeros for a repository this Hub knows that has no work yet. */
export function countRepos(counts: readonly RepoCount[], repos: readonly string[]): RepoCount[] {
  const by = new Map(counts.map((c) => [c.repo.toLowerCase(), c])); // one repository however it is spelled, as the server counts it
  for (const repo of repos) if (!by.has(repo.toLowerCase())) by.set(repo.toLowerCase(), { repo, waiting: 0, ready: 0, running: 0, all: 0, proven: 0, last: null });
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

/** The pages about every repository at once. */
const ACROSS: MenuItem[] = [{ group: "All repositories" }, ...(["checks", "holes", "knowledge", "moves"] as const).map((page): MenuItem => ({ label: HUB_TITLES[page], href: href.hub(page) }))];

/** Add a repository: it is copied onto the machine that runs this Hub. A viewer who cannot add one is told who can. */
function AddDialog({ caps, onClose, onAdded, onMany, onStart }: { caps: WorkCaps | null | undefined; onClose: () => void; onAdded: (repo: string) => void; onMany: () => void; onStart: (repo: string) => void }) {
  const [v, setV] = useState("");
  const [done, setDone] = useState<string | null>(null), form = useRef<HTMLFormElement>(null);
  const { busy, said, act } = useAct();
  const name = ownerName(v), can = !!caps?.act;
  const go = (): void => {
    if (!can || !name || busy) return;
    void act(async () => {
      const r = await sendJson<{ repo: string; folder: string; searchable: boolean; access: { say: string; wider: string[]; narrow: string } | null }>("POST", "/v1/repos/add", { repo: name });
      setV("");
      setDone(r.repo);
      onAdded(r.repo);
      form.current?.querySelector("input")?.focus(); // Add it, which may hold the focus, gives its place to the next step
      return [`${r.repo} is on this machine now.`,
        r.searchable ? "" : `It is not read for search: on the Hub's computer, loki knowledge add ${r.folder} says why.`,
        r.access ? [r.access.say, ...r.access.wider.map((w) => `Wider: ${w}.`), r.access.narrow].filter(Boolean).join(" ") : "How far this sign-in reaches could not be read."].filter(Boolean).join(" ");
    });
  };
  const many = <Button kind="plain" onClick={onMany}>Add many at once</Button>;
  // once one is added the next step is to work in it; a new name typed in the field makes Add it the main button again
  const added = done && said && !said.bad && !v.trim() ? done : null, mayStart = caps?.start !== false;
  const next = added ? <>
    {mayStart ? <Button href={href.repo(added)}>Open {added}</Button> : <Button kind="main" href={href.repo(added)}>Open {added}</Button>}
    {mayStart ? <Button kind="main" icon="plus" onClick={() => { onClose(); onStart(added); }}>{NEW_WORK}</Button> : null}
  </> : <Button kind="main" busy={busy} disabled={!name} onClick={go}>Add it</Button>;
  return (
    <Dialog title="Add a repository" slim onClose={onClose} foot={can ? <>{many}<Button onClick={onClose}>Close</Button>{next}</> : <>{many}<Button onClick={onClose}>Close</Button></>}>
      {caps === undefined ? <Loading what="Reading what you may add" rows={1} /> : can ? (
        <form ref={form} onSubmit={(e) => { e.preventDefault(); go(); }}>
          <TextField autoFocus label="Repository on GitHub" help="Loki copies it onto this machine with the GitHub login this machine already has." value={v} onChange={(e) => setV(e.target.value)} placeholder="owner/name" kind="code" autoComplete="off"
            error={v.trim() && !name ? "Write it as owner/name, the way it reads in its GitHub address." : undefined} aria-invalid={v.trim() !== "" && !name} />
          {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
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
export function Repos({ repos, tick, onHandIn, loading = false, error = null, onRetry = () => undefined }: { repos: string[]; tick: number; onHandIn: (repo: string) => void; folders?: Readonly<Record<string, string>>; loading?: boolean; error?: string | null; onRetry?: () => void }) {
  useFrame({ ownMain: true });
  const [counts, setCounts] = useState<RepoCount[] | null>(null), [caps, setCaps] = useState<WorkCaps | null | undefined>(undefined), [err, setErr] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>([]), [dlg, setDlg] = useState(false), [many, setMany] = useState(false), [q, setQ] = useState(""), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    getRepoCounts().then((r) => { if (live) { setCounts(r.repos); setErr(null); } }).catch((e: unknown) => { if (live) setErr((e as Error).message || "Could not read the work."); });
    return () => { live = false; };
  }, [tick, again]);
  // the ones added and not worked in yet: they are repositories of this Hub too, with no work to count
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => { let live = true; getRepos().then((k) => { if (live) setKnown(k.repos.filter((x) => x !== k.default_repo)); }).catch(() => { /* not on this machine: the list itself is all there is */ }); return () => { live = false; }; }, [tick, added, again]);
  // what this viewer may do is asked only when a dialog that needs it is open, so the page itself reads no list of work
  const asking = dlg || many;
  useEffect(() => {
    if (!asking) return;
    let live = true;
    getWorkCaps().then((value) => { if (live) setCaps(value); }, () => { if (live) setCaps(null); });
    return () => { live = false; };
  }, [asking]);
  const counted = useMemo(() => {
    const worked = new Set([...added, ...repos, ...(counts ?? []).map((c) => c.repo)].map((x) => x.toLowerCase()));
    const all = countRepos(counts ?? [], [...new Set([...added, ...repos, ...known.filter((k) => !worked.has(k.toLowerCase()))])]);
    // the ones that need a person first, then the newest work
    return all.sort((a, b) => b.waiting + b.ready - (a.waiting + a.ready) || (b.last ?? "").localeCompare(a.last ?? "") || a.repo.localeCompare(b.repo));
  }, [counts, repos, added, known]);
  const { shown, asOf } = useKept<RepoCount[]>("repos", counts && !err ? counted : null);
  useEffect(() => { if (counts && !err) keep("repos", counted); }, [counts, err, counted]);
  const words = q.trim().toLowerCase();
  const available = shown ?? (counted.length ? counted : null);
  const rows = (available ?? []).filter((r) => !words || r.repo.toLowerCase().includes(words));
  const failed = err ?? error;
  const add = <><Button onClick={() => { setCaps(undefined); setMany(true); }}>Applications</Button><Button kind="main" icon="plus" onClick={() => { setCaps(undefined); setDlg(true); }}>Add a repository</Button></>;
  const retry = useCallback(() => { setErr(null); setAgain((n) => n + 1); onRetry(); }, [onRetry]);
  // an empty list holds the button itself
  const none = !!available && !failed && !rows.length && !words && !loading;
  const refreshedAfterImport = useCallback(() => { setAgain((n) => n + 1); window.dispatchEvent(new Event("loki-hub-changed")); }, []);
  const note = failed ? <ErrorNote title="The repositories could not be read" what={failed} who="The Hub may be down, or you may be signed out." action={<Button onClick={retry}>Try again</Button>} /> : null;
  return (
    <>
      <FilterBar filters={[]} search={{ value: q, onChange: setQ, placeholder: "Search repositories by name" }}
        more={<>{none ? null : <><span className="lk-grow" />{add}</>}<MenuButton align="end" ariaLabel="More on Repositories" items={ACROSS} /></>} />
      <div className="lk-scroll" tabIndex={0} aria-label="List of repositories">
        {asOf !== null ? <div className="lk-list-head"><h2>Repositories</h2><AsOf at={asOf} /></div> : null}
        {note}
        {(!available || (loading && rows.length === 0)) && !failed ? <Loading what="Reading the repositories" />
          : rows.length ? (
            <ListRows label="Repositories">
              {rows.map((r) => <ListRow key={r.repo} href={href.repo(r.repo)} mark={<RepoSeal c={r} />} title={r.repo} facts={!counts && !shown ? "Work counts unavailable" : r.all ? needLine({ needs: r.waiting + r.ready, running: r.running, all: r.all }) : "No work yet"} right={<Time at={r.last} ago={false} />} />)}
            </ListRows>
          ) : !available || failed ? null : words ? <Empty icon="repo" title="No repository matches that" action={<Button onClick={() => setQ("")}>Clear the search</Button>}>Search by repository name or owner.</Empty>
          : <Empty icon="repo" title="No repository yet" action={add}>Connect a repository to see its work here.</Empty>}
      </div>
      {many ? <Dialog title="Add many repositories" onClose={() => setMany(false)}>{caps === undefined ? <Loading what="Reading what you may add" rows={1} /> : <ReposAddMany caps={caps} onAdded={refreshedAfterImport} onStart={repo => { setMany(false); onHandIn(repo); }} />}</Dialog> : null}
      {dlg ? <AddDialog caps={caps} onClose={() => setDlg(false)} onAdded={(r) => setAdded((o) => [r, ...o.filter((x) => x !== r)])} onMany={() => { setDlg(false); setMany(true); }} onStart={onHandIn} /> : null}
    </>
  );
}
