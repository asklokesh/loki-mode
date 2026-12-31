// One repository's page (#repo/<name>): its name, one sentence of what it needs, and three tabs. Work lists its pieces of work and says what the product is; Issues lists its
// open GitHub issues (RepoIssues.tsx); About is one line a part (guide, safety checks, known holes, what Loki knows, live), each opening in place, and practice on past work (Practice.tsx); Move shows only while an
// old system is being moved. Read only apart from Start and practice.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { getImported, getKnowledge, getWorkIndex, HttpError, ownsHub, type ImportedRun, type RepoKnowledge, type WorkItem } from "../api";
import { keep, useKept, useWorkIndex } from "../lib/data";
import { href, withQuery, type AboutPart, type RepoTab } from "../lib/router";
import { amountText, plainScope, sigUnchecked, workHref, workTitle } from "../lib/model";
import { copyText } from "../lib/touch";
import { GuideIntro, GuideLine } from "./Book";
import { ChecksLine } from "./Checks";
import { Button, FoldLine, MenuButton, PageHead, Tabs, type MenuItem } from "./Controls";
import { HolesLine } from "./Holes";
import { Icon } from "./Icon";
import { KnowledgeLine } from "./Knowledge";
import { OrgReady } from "./OrgReady";
import { RepoLevel } from "./RepoLevel";
import { VerifySetupView } from "./VerifySetup";
import { LabelWord, StateWord } from "./LabelWord";
import { Delivery, hasLocalRehearsalLearning } from "./Learning";
import { Mark } from "./Mark";
import { MoveTab, useHasMove } from "./Moves";
import { Practice } from "./Practice";
import { IssuesCard } from "./RepoIssues";
import { DAY30, getRepoCounts, isProven, needLine, RepoSeal } from "./Repos";
import { NEW_WORK, useFrame } from "./Shell";
import { AsOf, Empty, ErrorNote, Loading, metWords, STATE_WORD, Time, Unread, proofWord } from "./Status";
import { ListRow, ListRows } from "./Table";
import { WideForRepo } from "./Wide";

export const REPO_TABS: readonly [RepoTab, string][] = [["work", "Work"], ["issues", "Issues"], ["about", "About"], ["move", "Move"]];
const KB = (n: number): string => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} kB`);
const NO_COPY = "This Hub has no copy of this repository. Connect its folder to read this.";

/** The whole repository's counts, from the server: the rows below are only the pages read so far. */
export interface RepoTotals { waiting: number; ready: number; running: number; all: number; proven?: number; merged30?: number }
export interface RepoData { totals?: RepoTotals; work: WorkItem[] | null; workErr: string | null; know: RepoKnowledge | null; knowErr: string | null; imported?: ImportedRun[]; /** side reads that failed, each in words */ unread?: string[] }

/** The Open issues of one repository, keyed by it: going to another repository's page mounts a new list (fresh list, selection and result),
 *  so a start still in flight on the old one can never fill the new page with the old repository's issues or answer. */
export const issuesCard = (name: string): ReactNode => (name ? <IssuesCard key={name} repo={name} /> : null);

/** The files about the product, the design and what is protected. Nothing while the answer has no list (an older Hub). */
function caresPart(cares: { path: string; found: boolean; bytes: number }[] | undefined): ReactNode {
  if (!cares) return null;
  const found = cares.filter((c) => c.found);
  return (
    <>
      <h3>What this repository says it cares about</h3>
      {found.map((c) => <p key={c.path} className="lk-line"><Icon id="file" /><span><span className="lk-mono lk-long">{c.path}</span> ({KB(c.bytes)})</span></p>)}
      <p className="lk-text lk-f2">{found.length ? "Loki's reviewer and builder read these from the base branch. They can add weight to a finding. They cannot remove a check." : "No file about what this repository cares about was found. When docs/PRODUCT.md, docs/DESIGN.md or docs/SECURITY.md exist on the base branch, Loki's reviewer and builder read them."}</p>
    </>
  );
}

/** The instructions file and the notes Loki keeps for a repository, as the server read them. */
function knowledgeCard(d: RepoData): ReactNode {
  return (
    <section className="lk-sect" aria-label="Files sessions read">
      <h2>Files sessions read</h2>
      {d.knowErr ? <p className="lk-text lk-f2">{plainScope(d.knowErr)}</p> : !d.know ? <p className="lk-f3">Reading its files</p> : (
        <>
          {d.know.instructions.length === 0 && d.know.notes.length === 0 ? <p className="lk-text lk-f2">No instructions file and no notes were found in its checkout on this machine.</p> : null}
          {d.know.instructions.map((i) => (
            <div key={`i${i.path}`}><p className="lk-line"><Icon id="file" /><span>Its instructions file <span className="lk-mono lk-long">{i.path}</span> ({KB(i.bytes)}{i.truncated ? ", shown in part" : ""})</span></p>
              <details><summary className="lk-tap">Read it</summary><pre className="lk-code lk-long">{i.text}</pre></details></div>
          ))}
          {d.know.notes.map((n) => (
            <div key={`n${n.path}`}><p className="lk-line"><Icon id="book" /><span>A note Loki keeps: <span className="lk-mono lk-long">{n.path}</span> ({KB(n.bytes)})</span></p>
              <details><summary className="lk-tap">Preview</summary><pre className="lk-code lk-long">{n.preview}</pre></details></div>
          ))}
          {caresPart(d.know.cares)}
          {d.know.unsteady ? <p className="lk-text">{d.know.unsteady} {d.know.unsteady === 1 ? "test" : "tests"} gave two results on the same commit. <a className="lk-link" href={href.state("recurring", { new: "unsteady", repo: d.know.repo })}>Make a job that fixes the cause</a></p> : null}
        </>
      )}
    </section>
  );
}

/** Runs loaded from another machine's record, apart from the work done here: no seal and no label of this Hub's own. Nothing when there are none. */
function importedPart(runs: ImportedRun[] | undefined): ReactNode {
  if (!runs?.length) return null;
  return (
    <details className="lk-pad">
      <summary className="lk-tap">Imported from another machine ({runs.length}), not counted as work done here</summary>
      {runs.map((r) => (
        <div key={r.run_id}>
          <p className="lk-text lk-long">{r.asked ?? r.run_id}</p>
          <p className="lk-f2 lk-sm lk-long">Said {r.result} there. {r.cost_usd === null ? "Cost not measured" : amountText(r.cost_usd)}, model {r.model ?? "not recorded"}. From machine {r.from.machine}, file {r.from.file}, exported {r.from.exported_at.slice(0, 10)}. Here: {r.signature.say}.</p>
          {r.reasons.slice(0, 3).map((why, i) => <p key={i} className="lk-f3 lk-sm lk-long">{why}</p>)}
        </div>
      ))}
    </details>
  );
}

const inLast30 = (w: WorkItem, now: number): boolean => {
  const t = Date.parse(w.updated_at ?? w.latest.started_at ?? "");
  return Number.isFinite(t) && now - t <= DAY30;
};

/** One piece of work as one row: its seal, its name, its label word and its age. The label is the server's. */
function workRow(w: WorkItem): ReactNode {
  const p = w.proof, unsure = sigUnchecked(p);
  return (
    <ListRow key={w.id} href={workHref(w)} title={workTitle(w)}
      mark={<Mark state={w.state ?? "queued"} label={p?.label} proven={p?.proven} total={p?.total} />}
      facts={(p && metWords(proofWord(p.label), p.proven, p.total, p.missing)) || (unsure ? "signature not checked here" : w.issue_ref ?? undefined)}
      right={<>{w.state === "running" || w.state === "queued" ? <StateWord word={STATE_WORD[w.state]} weight="quiet" /> : <LabelWord label={p?.label} proven={p?.proven} total={p?.total} />}<Time at={w.updated_at ?? w.latest.started_at} ago={false} /></>} />
  );
}

interface RepoViewProps {
  name: string;
  d: RepoData;
  tab?: RepoTab;
  part?: AboutPart | null;
  folder?: boolean;
  onShowWork: (repo: string) => void;
  onHandIn?: (repo: string) => void;
  /** the Issues tab (IssuesCard, or IssuesView in a test) */
  issues?: ReactNode;
  /** wide changes that include this repository (WideForRepo) */
  wide?: ReactNode;
  readiness?: ReactNode;
  hasMove?: boolean;
  /** when the work shown is a kept copy, the time it was read */
  asOf?: number | null;
  onRetry?: () => void;
  /** reads the next page, while there is one */
  onMore?: () => void;
}

/** The next page is read when the end of the list comes into view; the button is for a browser that cannot tell. */
function More({ onMore }: { onMore: () => void }) {
  const at = useRef<HTMLDivElement>(null), go = useRef(onMore); go.current = onMore;
  useEffect(() => {
    const el = at.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) go.current(); });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return <div ref={at} className="lk-pad"><Button small onClick={() => go.current()}>Show more</Button></div>;
}

/** The repository page, pure in its props, so a test can draw it from fixed data. */
const readinessRepo = /^(?:([a-z0-9.-]+(?::[0-9]{1,5})?)\/)?([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i;

export function RepoView({ name, d, tab = "work", part = null, folder = false, onShowWork, onHandIn, issues, wide, readiness, hasMove = false, asOf = null, onRetry, onMore }: RepoViewProps) {
  const work = d.work, now = Date.now();
  const count = (s: WorkItem["state"]): number => work?.filter((w) => w.state === s).length ?? 0;
  const t: RepoTotals | null = d.totals ?? (work ? { waiting: count("waiting"), ready: count("ready"), running: count("running"), proven: work.filter(isProven).length, all: work.length, merged30: work.filter((w) => w.state === "merged" && inLast30(w, now)).length } : null);
  const code = name.includes("/") && !folder;
  const qualified = readinessRepo.exec(name), checksRepo = qualified?.[1]?.toLowerCase() === "github.com" ? qualified[2]! : name;
  // what waits for a person comes before starting more
  const owed = t ? t.waiting + t.ready : 0;
  const start = onHandIn ? <Button kind={owed ? "quiet" : "main"} icon="plus" onClick={() => onHandIn(name)}>{NEW_WORK}</Button> : null;
  const review = owed ? <Button kind="main" href={href.state("needs", { repo: name })}>Review {owed} that {owed === 1 ? "needs" : "need"} you</Button> : null;
  useFrame({ title: name, repo: name, ownMain: !!onHandIn || !!review });
  const more: MenuItem[] = [
    ...(/^[\w.-]+\/[\w.-]+$/.test(name) ? [{ label: "Open on GitHub", icon: "ext" as const, onSelect: () => { window.open(`https://github.com/${name}`, "_blank", "noopener,noreferrer"); } }] : []),
    { label: "Copy name", icon: "copy", onSelect: () => { void copyText(name); } },
    { label: "Runners here", href: withQuery(href.settings("runners"), { repo: name, include_gone: "1" }) },
    { label: "Move an old system", href: href.repo(name, "move") },
    { label: "Show its work in Work", icon: "work", onSelect: () => onShowWork(name) },
  ];
  const line = (k: AboutPart) => ({ repo: name, folder, open: part === k, onToggle: () => { location.hash = href.repo(name, part === k ? "about" : k); } });
  const tabs = REPO_TABS.filter(([k]) => k !== "move" || hasMove || tab === "move").map(([k, label]) => ({ id: k, label, href: href.repo(name, k), count: k === "work" ? t?.all : undefined }));
  return (
    <>
      <div className="lk-pad lk-nobot lk-long">
        <PageHead title={name} seal={t ? <RepoSeal size="page" c={t} /> : undefined}
          facts={t ? <span>{needLine({ needs: t.waiting + t.ready, running: t.running, merged30: t.merged30, all: t.all })}</span> : undefined} actions={<>{review}{start}<MenuButton ariaLabel={`More actions for ${name}`} items={more} /></>} />
      </div>
      <Tabs label={`Repository sections for ${name}`} current={tab} tabs={tabs} />
      {tab === "issues" ? <div className="lk-scroll">{issues ?? null}</div>
        : tab === "about" ? (
          <div className="lk-scroll lk-pad" tabIndex={0} aria-label="About this repository">
            {name ? (
              <>
                <GuideIntro repo={name} />
                {readiness}
                <GuideLine {...line("guide")} />
                {!folder && checksRepo.split("/").length > 2 ? <FoldLine label="Checks" state="Code host setup" open={part === "checks"} onToggle={line("checks").onToggle}>
                  <VerifySetupView repo={name} st={{ data: null, err: null, loading: false }} noAction={false} onNoAction={() => {}} onRefresh={() => {}} />
                </FoldLine> : <ChecksLine {...line("checks")} repo={checksRepo} />}
                <HolesLine {...line("holes")} />
                <KnowledgeLine {...line("knowledge")} noCopy={d.knowErr === NO_COPY} />
                {part === "knowledge" && !hasLocalRehearsalLearning() && d.knowErr !== NO_COPY ? knowledgeCard(d) : null}
                <FoldLine label="Live" state={code ? "Where it runs and the last release" : null} quiet={code ? undefined : "Loki recorded no code host for this folder, so there is nothing to take live."} open={part === "live"} onToggle={line("live").onToggle}>
                  {code ? <Delivery key={name} repo={name} /> : null}
                </FoldLine>
                {code ? <Practice key={name} repo={name} /> : null}
              </>
            ) : null}
          </div>
        )
        : tab === "move" ? (
          name ? <MoveTab repo={name} folder={folder} /> : null
        )
        : (
          <>
            {wide ?? null}
            <div className="lk-scroll" tabIndex={0} aria-label="Work of this repository">
              {asOf !== null ? <div className="lk-list-head"><h2>Work</h2><AsOf at={asOf} /></div> : null}
              {d.workErr ? <ErrorNote title="The work could not be read" what={d.workErr} action={onRetry ? <Button onClick={onRetry}>Try again</Button> : undefined} /> : null}
              {!work ? (d.workErr ? null : <Loading what="Reading the work" />)
                : work.length ? <><ListRows label="Work">{work.map(workRow)}</ListRows>{onMore ? <More key={work.length} onMore={onMore} /> : null}</>
                : d.workErr ? null : <Empty icon="work" title="No work in this repository" action={code ? <Button href={href.repo(name, "issues")}>Review open issues</Button> : undefined}>{start ? `Press ${NEW_WORK} above to start the first.` : null}</Empty>}
              {d.unread?.length ? <div className="lk-pad"><Unread what={`Not read: ${d.unread.join(" and ")}.`} retry={onRetry} /></div> : null}
              {importedPart(d.imported)}
              {name ? (
                <div className="lk-pad">
                  <div className="lk-list-head"><h2>About this repository</h2></div>
                  <GuideIntro repo={name} />
                </div>
              ) : null}
            </div>
          </>
        )}
    </>
  );
}

/** Loads the repository's work a page at a time with the server's counts (again when the runs change: tick) and, while its line is open, its knowledge. App mounts one
 *  per repository. folder: the name is a folder whose runs name no GitHub repository, so there are no issues to list. */
export function Repo({ name, tab = "work", part = null, folder = false, onShowWork, onHandIn, tick = 0 }: { name: string; tab?: RepoTab; part?: AboutPart | null; folder?: boolean; onShowWork: (repo: string) => void; onHandIn: (repo: string) => void; tick?: number }) {
  const [d, setD] = useState<RepoData>({ work: null, workErr: null, know: null, knowErr: null });
  const [again, setAgain] = useState(0);
  const hasMove = useHasMove(name) === true;
  const list = useWorkIndex({ repo: name, state: "all", limit: 50 }, `${tick}.${again}`);
  // what the pages of the list cannot say: how many are proven, and how many were merged lately
  const [extra, setExtra] = useState<{ proven?: number; merged30?: number }>({});
  const [lost, setLost] = useState({ extra: false, imported: false });
  useEffect(() => {
    if (!name) return;
    let alive = true;
    const since = new Date(Date.now() - DAY30).toISOString();
    Promise.all([getRepoCounts(), getWorkIndex({ repo: name, state: "merged", since, limit: 1 })])
      .then(([c, m]) => { if (alive) setExtra({ proven: c.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase())?.proven, merged30: m.total }); setLost((o) => ({ ...o, extra: false })); })
      .catch(() => { if (alive) setLost((o) => ({ ...o, extra: true })); });
    return () => { alive = false; };
  }, [name, tick, again]);
  const s = list.data?.states;
  const live = s ? { rows: list.rows, totals: { waiting: s.waiting, ready: s.ready, running: s.running, all: s.all, ...extra } satisfies RepoTotals } : null;
  const { shown, asOf } = useKept<{ rows: WorkItem[]; totals: RepoTotals }>(`repopage.${name}`, null);
  useEffect(() => { if (s) keep(`repopage.${name}`, live); }, [list.data, list.rows, extra]); // eslint-disable-line react-hooks/exhaustive-deps
  const seen = live ?? shown;
  useEffect(() => {
    if (!name) return;
    let alive = true;
    ownsHub().then((owner) => (owner ? getImported(name) : null)).then((r) => { if (alive && r) setD((o) => ({ ...o, imported: r.runs })); if (alive) setLost((o) => ({ ...o, imported: false })); })
      .catch((e: unknown) => { if (alive) setLost((o) => ({ ...o, imported: !(e instanceof HttpError && (e.status === 403 || e.status === 404)) })); }); // the route is this machine's owner's only; an older Hub has no such answer
    return () => { alive = false; };
  }, [name, tick, again]);
  const wantKnow = part === "knowledge" && !hasLocalRehearsalLearning();
  useEffect(() => {
    if (!name || !wantKnow) return;
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getKnowledge(name)
      .then((k) => put({ know: k, knowErr: null }))
      .catch((e: unknown) => put({ know: null, knowErr: e instanceof HttpError && e.code === "repo_unknown" ? NO_COPY : (e as Error).message }));
    return () => { alive = false; };
  }, [name, wantKnow]);
  const scanRepo = !folder && tab === "about" ? readinessRepo.exec(name) : null;
  return <RepoView name={name} d={{ ...d, work: seen?.rows ?? null, totals: seen?.totals, workErr: list.error, unread: [...(lost.extra ? ["how many pieces are proven and merged lately"] : []), ...(lost.imported ? ["runs imported from another machine"] : [])] }} tab={tab} part={part} folder={folder} onShowWork={onShowWork} onHandIn={onHandIn} hasMove={hasMove} asOf={live ? null : asOf} onMore={list.hasMore && !list.loading ? list.more : undefined} onRetry={() => { setAgain((n) => n + 1); list.retry(); }}
    wide={tab === "work" && !folder ? <WideForRepo repo={name} /> : null}
    readiness={scanRepo ? <><RepoLevel repo={scanRepo[2]!} /><OrgReady repo={scanRepo[2]} host={scanRepo[1]?.toLowerCase()} /></> : null}
    issues={folder ? <Empty icon="list" title="No issues to list">Loki recorded no GitHub repository for this folder, so it has no issues to list.</Empty> : issuesCard(name)} />;
}
