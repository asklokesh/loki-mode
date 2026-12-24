// One repository's page (#repo/<name>): its head (name, a link to the code host, Start), four tiles, and the tabs Work (the pieces of work of this repository from the work
// index), Issues (its open GitHub issues, with a start of several: RepoIssues.tsx), Checks (VerifySetup.tsx and the pull request checks), Knowledge and Moves. Read only apart from
// Start. The runners that worked here are one line of the head facts, linking to Settings, Runners.
import { useEffect, useState, type ReactNode } from "react";
import { getKnowledge, getRunners, HttpError, type RepoKnowledge, type Runner, type WorkItem } from "../api";
import { href, withQuery } from "../lib/router";
import { plainScope, sigUnchecked, workHref, workTitle } from "../lib/model";
import { Button, MenuButton, CopyButton, PageHead, Tabs } from "./Controls";
import { Tile, Tiles } from "./Chart";
import { Checks } from "./Checks";
import { Icon } from "./Icon";
import { Knowledge } from "./Knowledge";
import { Delivery, Learning } from "./Learning";
import { Moves } from "./Moves";
import { Journeys } from "./Journeys";
import { IssuesCard } from "./RepoIssues";
import { DAY30, readAllWork } from "./Repos";
import { useFrame } from "./Shell";
import { Empty, ErrorNote, Money, Note, Proof, StateMark, Time, proofWord } from "./Status";
import { DataTable, type Column } from "./Table";
import { VerifySetup } from "./VerifySetup";
import { Holes } from "./Holes";
import { WideForRepo } from "./Wide";
import { Assessment } from "./Assessment";
import { Book } from "./Book";
import { EdgeMoves } from "./EdgeMoves";

export type RepoTab = "work" | "issues" | "checks" | "delivery" | "knowledge" | "moves" | "holes" | "assessment" | "book";
export const REPO_TABS: readonly [RepoTab, string][] = [["work", "Work"], ["issues", "Issues"], ["checks", "Checks"], ["delivery", "Delivery"], ["knowledge", "Knowledge"], ["moves", "Moves"], ["holes", "Known holes"], ["assessment", "Assessment"], ["book", "Book"]];
const KB = (n: number): string => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} kB`);

/** work: this repository's pieces of work, newest first, all of them; null while they load. */
export interface RepoData { work: WorkItem[] | null; workErr: string | null; know: RepoKnowledge | null; knowErr: string | null; runners?: Runner[] | null } // runners: the runners seen for this repository (null: not loaded or not served)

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
      {found.map((c) => <p key={c.path} className="lk-line"><Icon id="file" tone="f2" /><span><span className="lk-mono lk-long">{c.path}</span> ({KB(c.bytes)})</span></p>)}
      <p className="lk-text lk-f2">{found.length ? "Loki's reviewer and builder read these from the base branch. They can add weight to a finding. They cannot remove a check." : "No file about what this repository cares about was found. When docs/PRODUCT.md, docs/DESIGN.md or docs/SECURITY.md exist on the base branch, Loki's reviewer and builder read them."}</p>
    </>
  );
}

/** The instructions file and the notes Loki keeps for a repository, as the server read them. */
function knowledgeCard(d: RepoData): ReactNode {
  return (
    <section className="lk-sect" aria-label="What Loki knows about this repository">
      <h2>What Loki knows about this repository</h2>
      {d.knowErr ? <p className="lk-text lk-f2">{plainScope(d.knowErr)}</p> : !d.know ? <p className="lk-f3">Reading its files</p> : (
        <>
          {d.know.instructions.length === 0 && d.know.notes.length === 0 ? <p className="lk-text lk-f2">No instructions file and no notes were found in its checkout on this machine.</p> : null}
          {d.know.instructions.map((i) => (
            <div key={`i${i.path}`}><p className="lk-line"><Icon id="file" tone="f2" /><span>Its instructions file <span className="lk-mono lk-long">{i.path}</span> ({KB(i.bytes)}{i.truncated ? ", shown in part" : ""})</span></p>
              <details><summary className="lk-tap">Read it</summary><pre className="lk-code lk-long">{i.text}</pre></details></div>
          ))}
          {d.know.notes.map((n) => (
            <div key={`n${n.path}`}><p className="lk-line"><Icon id="book" tone="f2" /><span>A note Loki keeps: <span className="lk-mono lk-long">{n.path}</span> ({KB(n.bytes)})</span></p>
              <details><summary className="lk-tap">Preview</summary><pre className="lk-code lk-long">{n.preview}</pre></details></div>
          ))}
          {caresPart(d.know.cares)}
          {d.know.unsteady ? <p className="lk-text">{d.know.unsteady} {d.know.unsteady === 1 ? "test" : "tests"} gave two results on the same commit. <a className="lk-link" href={href.state("recurring", { new: "unsteady", repo: d.know.repo })}>Make a job that fixes the cause</a></p> : null}
        </>
      )}
    </section>
  );
}

const columnsOf = (items: readonly WorkItem[]): Column<WorkItem>[] => [
  { key: "work", label: "Work", cell: (w) => <><a className="lk-name lk-cut lk-long" href={workHref(w)}>{workTitle(w)}</a>{w.issue_ref ? <span className="lk-f3 lk-xs lk-line">{w.issue_ref}</span> : null}</> },
  { key: "state", label: "Now", w: 152, cell: (w) => (w.state ? <StateMark state={w.state} /> : <span className="lk-f3">-</span>) },
  { key: "proof", label: "Proof", w: items.some((w) => sigUnchecked(w.proof) || w.proof?.missing !== undefined) ? 336 : 200, from: 1280, cell: (w) => (w.proof ? <Proof label={proofWord(w.proof.label)!} n={w.proof.proven} total={w.proof.total} over={w.state === "merged" || w.state === "closed"} unchecked={sigUnchecked(w.proof)} missing={w.proof.missing} row /> : <span className="lk-f3">-</span>) },
  { key: "attempts", label: "Attempts", w: 96, num: true, from: 1280, cell: (w) => w.attempts },
  { key: "spent", label: "Spent", w: 104, num: true, cell: (w) => <Money usd={w.cost_usd_total} missing="not measured" /> },
  { key: "last", label: "Last attempt", w: 120, cell: (w) => <Time at={w.latest.started_at} /> },
];

const inLast30 = (w: WorkItem, now: number): boolean => { const t = Date.parse(w.updated_at ?? w.latest.started_at ?? ""); return Number.isFinite(t) && now - t <= DAY30; };

/** The repository page, pure in its props, so a test can draw it from fixed data. issues is the Issues tab (IssuesCard, or IssuesView in a test). */
export function RepoView({ name, d, onShowWork, onHandIn, issues, tab = "work", checks, knowledge, moves, delivery, wide, onRetry }: { name: string; d: RepoData; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; issues?: ReactNode; tab?: RepoTab; checks?: ReactNode; knowledge?: ReactNode; moves?: ReactNode; delivery?: ReactNode; /** wide changes that include this repository (WideForRepo) */ wide?: ReactNode; onRetry?: () => void }) {
  useFrame({ repo: name, ownMain: !!onHandIn });
  const work = d.work, now = Date.now();
  const waiting = work?.filter((w) => w.state === "waiting").length, running = work?.filter((w) => w.state === "running").length;
  const merged = work?.filter((w) => w.state === "merged" && inLast30(w, now)).length;
  const priced = work?.filter((w) => inLast30(w, now) && typeof w.cost_usd_total === "number") ?? [];
  const spent = priced.reduce((a, w) => a + (w.cost_usd_total ?? 0), 0);
  const gone = d.runners?.filter((r) => r.state === "gone").length ?? 0;
  const github = name.includes("/") ? `https://github.com/${name}` : null;
  const facts = (
    <>
      {work ? <span>{work.length} {work.length === 1 ? "piece" : "pieces"} of work</span> : null}
      {d.runners && d.runners.length ? <a href={withQuery(href.hub("runners"), { repo: name, include_gone: "1" })}>{d.runners.length} runner{d.runners.length === 1 ? "" : "s"}{gone ? `, ${gone} gone` : ""}</a> : null}
    </>
  );
  return (
    <>
      <div className="lk-pad lk-nobot lk-long"><PageHead title={name} facts={facts} actions={
        <>
          {onHandIn ? <Button kind="main" icon="plus" onClick={() => onHandIn(name)}>Start</Button> : null}
          {name ? <CopyButton text={name} label="Copy the name" iconOnly /> : null}
          {github ? <Button icon="ext" href={github} target="_blank" rel="noreferrer">Open on GitHub</Button> : null}
          <MenuButton ariaLabel="More" items={[{ label: "Show its runs in All work", icon: "work", onSelect: () => onShowWork(name) }]} />
        </>} /></div>
      <Tiles>
        <Tile label="Needs you" state={work ? "value" : d.workErr ? "error" : "loading"} value={waiting} href={withQuery("#work/needs", { repo: name })} />
        <Tile label="Running" state={work ? "value" : d.workErr ? "error" : "loading"} value={running} href={withQuery("#work/running", { repo: name })} />
        <Tile label="Merged in 30 days" state={work ? "value" : d.workErr ? "error" : "loading"} value={merged} href={withQuery(href.state("delivered"), { repo: name })} />
        <Tile label="Spent in 30 days" state={work ? (priced.length ? "value" : "missing") : d.workErr ? "error" : "loading"} value={<Money usd={spent} tile />} sample={work && priced.length ? `${priced.length} priced` : undefined} />
      </Tiles>
      <Tabs label="Repository" current={tab} tabs={REPO_TABS.map(([k, label]) => ({ id: k, label, href: href.repo(name, k) }))} />
      {tab === "issues" ? <div className="lk-scroll">{issues ?? null}</div>
        : tab === "checks" ? <div className="lk-scroll" tabIndex={0} aria-label="Checks of this repository">{name ? <div className="lk-pad lk-nobot"><VerifySetup key={name} repo={name} /></div> : null}{checks ?? null}</div>
        : tab === "knowledge" ? <div className="lk-scroll" tabIndex={0} aria-label="What Loki knows here"><div className="lk-pad lk-nobot">{knowledgeCard(d)}</div>{knowledge ?? null}</div>
        : tab === "delivery" ? <div className="lk-scroll" tabIndex={0} aria-label="Delivery of this repository">{delivery ?? null}</div>
        : tab === "moves" ? moves ?? null
        : tab === "holes" ? <Holes repo={name} />
        : tab === "assessment" ? <div className="lk-scroll" tabIndex={0} aria-label="Assessment of this repository"><div className="lk-pad">{name ? <><Assessment key={name} repo={name} /><EdgeMoves key={`edge:${name}`} repo={name} /></> : null}</div></div>
        : tab === "book" ? <div className="lk-scroll" tabIndex={0} aria-label="Book of this repository"><div className="lk-pad">{name ? <Book key={name} repo={name} /> : null}</div></div>
        : (
          <>
          {wide ?? null}
          <div className="lk-scroll" tabIndex={0} aria-label="Work of this repository">
            <DataTable label="Work" columns={columnsOf(work ?? [])} rows={work ?? []} rowId={(w) => w.id} hrefOf={workHref} loading={!work && !d.workErr}
              error={d.workErr ? <ErrorNote title="The work could not be read" what={d.workErr} action={onRetry ? <Button onClick={onRetry}>Try again</Button> : undefined} /> : undefined}
              empty={<Empty icon="work" title="No work from this repository yet" action={onHandIn ? <Button onClick={() => onHandIn(name)}>Start</Button> : undefined}>This Hub has recorded no work in it.</Empty>}
              summary={(w) => ({ icon: w.state === "running" ? "running" : w.state === "merged" ? "merged" : w.state === "closed" ? "closed" : w.state === "ready" ? "ready" : w.state === "waiting" ? "needs" : "queued", title: workTitle(w), facts: `${w.state ?? "work"} · ${w.attempts} attempt${w.attempts === 1 ? "" : "s"}`, href: workHref(w) })} />
          </div>
          </>)}
      {d.runners === null && tab === "work" ? <Note tone="warn">The runners of this repository could not be read.</Note> : null}
    </>
  );
}

/** Loads the repository's work (again when the runs change: tick) and its knowledge (once per repository). App mounts one per repository. folder: the name is a folder whose runs
 *  name no GitHub repository, so there are no issues to list. */
export function Repo({ name, folder = false, onShowWork, onHandIn, tick = 0, tab = "work" }: { name: string; tab?: RepoTab; folder?: boolean; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; tick?: number }) {
  const [d, setD] = useState<RepoData>({ work: null, workErr: null, know: null, knowErr: null });
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    readAllWork({ repo: name }).then((r) => { if (alive) setD((o) => ({ ...o, work: r.work, workErr: null })); }).catch((e: unknown) => { if (alive) setD((o) => ({ ...o, workErr: (e as Error).message || "Could not read the work." })); });
    return () => { alive = false; };
  }, [name, tick, again]);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getKnowledge(name).then((k) => put({ know: k, knowErr: null }))
      .catch((e: unknown) => put({ know: null, knowErr: e instanceof HttpError && e.code === "repo_unknown" ? "Loki has no checkout of this repository on the machine that serves this page, so it cannot read its instructions here." : (e as Error).message }));
    return () => { alive = false; };
  }, [name]);
  useEffect(() => { if (!name) return; let alive = true; getRunners({ repo: name, include_gone: "1" }).then((r) => { if (alive) setD((o) => ({ ...o, runners: r.runners })); }).catch(() => { if (alive) setD((o) => ({ ...o, runners: null })); }); return () => { alive = false; }; }, [name, tick]);
  return <RepoView name={name} d={d} onShowWork={onShowWork} onHandIn={onHandIn} tab={tab} onRetry={() => setAgain((n) => n + 1)}
    checks={tab === "checks" && !folder ? <><Journeys key={name} repo={name} /><Checks tick={tick} repo={name} /></> : null} knowledge={tab === "knowledge" ? <>{name.includes("/") && !folder ? <Learning key={name} repo={name} /> : <Empty icon="book" title="Nothing to learn from here yet">Loki learns from what became of its pull requests, and this folder has no code host.</Empty>}<Knowledge repo={name} /></> : null} delivery={tab !== "delivery" ? null : name.includes("/") && !folder ? <Delivery key={name} repo={name} /> : <Empty icon="ship" title="Nothing to deliver from here">Loki recorded no code host for this folder, so it has no pull requests to take to live.</Empty>} moves={tab === "moves" ? <Moves repo={name} /> : null} wide={tab === "work" && !folder ? <WideForRepo repo={name} /> : null}
    issues={folder ? <Empty icon="list" title="No issues to list">Loki recorded no GitHub repository for this folder, so it has no issues to list.</Empty> : issuesCard(name)} />;
}
