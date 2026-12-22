// One repository's page (#repo/<name>): its pieces of work with attempts and spend (GET /v1/work?repo=), the totals they add up to, and what
// Loki knows about it (GET /v1/repo/knowledge: the instructions files and notes as the route returns them). Read only. Hand in work opens New
// work with this repository set when the shell passes onHandIn; without it the button is not drawn. On the Work tab the totals and the work come first, a page of rows at a time,
// then its open GitHub issues, with a start of several (the Open issues card, RepoIssues.tsx); the Loki verify card (VerifySetup.tsx, it needs no earlier run) is on the Checks tab.
import { useEffect, useState, type ReactNode } from "react";
import { getKnowledge, getRunners, HttpError, type RepoKnowledge, type Runner, type WorkResponse } from "../api";
import { useWork } from "../lib/data";
import { href, withQuery } from "../lib/router";
import { ago, workHref, workTitle } from "../lib/model";
import { labelClass, labelText, perVerifiedCaption, perVerifiedText, piecesCaption, spentCaption, spentText, workMoney } from "../lib/pages";
import { Icon } from "./Icon";
import { Checks } from "./Checks";
import { Knowledge } from "./Knowledge";
import { Moves } from "./Moves";
import { IssuesCard } from "./RepoIssues";
import { VerifySetup } from "./VerifySetup";
import { WideForRepo } from "./Wide";

const ROWS = 25;
export type RepoTab = "work" | "issues" | "checks" | "knowledge" | "moves";
export const REPO_TABS: readonly [RepoTab, string][] = [["work", "Work"], ["issues", "Issues"], ["checks", "Checks"], ["knowledge", "Knowledge"], ["moves", "Moves"]];
const KB = (n: number): string => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} kB`);

/** work: the server's answer for this repository, its newest pieces with the totals of all of them. */
export interface RepoData { work: WorkResponse | null; workErr: string | null; know: RepoKnowledge | null; knowErr: string | null; runners?: Runner[] | null } // runners: HUB FILTERS R2, the runners seen for this repository (null: not loaded or not served)

/** The Open issues card of one repository, keyed by it: going to another repository's page mounts a new card (fresh list, selection and result),
 *  so a start still in flight on the old one can never fill the new page with the old repository's issues or answer. */
export const issuesCard = (name: string): ReactNode => (name ? <IssuesCard key={name} repo={name} /> : null);

/** The instructions file and the notes Loki keeps for a repository, as the server read them. */
function knowledgeCard(d: RepoData): ReactNode {
  return (
        <div className="card">
          <h2>What Loki knows about this repository</h2>
          {d.knowErr ? <p className="plain">{d.knowErr}</p> : !d.know ? <div className="empty">Loading</div> : (
            <>
              {d.know.instructions.length === 0 && d.know.notes.length === 0 ? <p className="plain">No instructions file and no notes were found in its checkout on this machine.</p> : null}
              <ul className="checks">
                {d.know.instructions.map((i) => (
                  <li key={`i${i.path}`}><Icon id="check" /><span>Its instructions file <span className="mono">{i.path}</span> ({KB(i.bytes)}{i.truncated ? ", shown in part" : ""}).
                    <details><summary>Read it</summary><div className="raw" style={{ maxHeight: 360, overflow: "auto" }}>{i.text}</div></details></span></li>
                ))}
                {d.know.notes.map((n) => (
                  <li key={`n${n.path}`}><Icon id="check" /><span>A note Loki keeps: <span className="mono">{n.path}</span> ({KB(n.bytes)}).
                    <details><summary>Preview</summary><div className="raw">{n.preview}</div></details></span></li>
                ))}
              </ul>
            </>
          )}
        </div>
  );
}

const TAB_LEDE: Record<string, string> = { issues: "The open issues of", checks: "The pull requests and the checks of", knowledge: "What Loki can use about", moves: "Old code being moved in" };
/** The repository page, pure in its props, so a test can draw it from fixed data. issues is the Open issues card (IssuesCard, or IssuesView in a test). */
export function RepoView({ name, d, onShowWork, onHandIn, issues, onMore, tab = "work", checks, knowledge, moves, wide }: { name: string; d: RepoData; onMore?: () => void; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; issues?: ReactNode; tab?: RepoTab; checks?: ReactNode; knowledge?: ReactNode; moves?: ReactNode; /** wide changes that include this repository (WideForRepo) */ wide?: ReactNode }) {
  const w = d.work, res = w?.results, runs = w?.runs ?? 0, left = w ? w.total - w.work.length : 0;
  const nav = (
    <nav className="tabs" aria-label="Repository">
      {REPO_TABS.map(([k, label]) => <a key={k} href={`${href.repo(name)}/${k}`} aria-current={tab === k ? "page" : undefined}>{label}</a>)}
    </nav>
  );
  if (tab !== "work") {
    return (
      <section className="page"><div className="dwrap">
        <p className="lede">{TAB_LEDE[tab]} {name}.</p>
        {nav}
        {tab === "issues" ? issues ?? null : null}
        {tab === "checks" ? <>{name ? <VerifySetup key={name} repo={name} /> : null}{checks ?? null}</> : null}
        {tab === "knowledge" ? <>{knowledgeCard(d)}{knowledge ?? null}</> : null}
        {tab === "moves" ? moves ?? null : null}
      </div></section>
    );
  }
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">Every piece of work Loki has recorded in {name}, with its attempts and what it cost.</p>
        {nav}
        {wide ?? null}
        <div className="btns">
          {onHandIn ? <button className="btn pri" onClick={() => onHandIn(name)}><Icon id="plus" />Hand in work</button> : null}
          <button className="btn" onClick={() => onShowWork(name)}>Show its runs in All work</button>
        </div>

        {d.workErr ? <div className="err" role="status">{d.workErr}</div>
          : !w ? <div className="empty">Loading</div>
          : (
            <>
              <div className="grid3">
                <div className="card fact"><div className="k">Pieces of work</div><div className="v">{w.total}</div><div className="s">{piecesCaption(w)}{w.total ? `, ${(runs / w.total).toFixed(1)} attempts each` : ""}</div></div>
                <div className="card fact"><div className="k">Spent</div><div className="v">{spentText(res)}</div><div className="s">{spentCaption(res)}</div></div>
                <div className="card fact"><div className="k">Cost per verified piece</div><div className="v">{perVerifiedText(res)}</div><div className="s">{perVerifiedCaption(res)}</div></div>
              </div>
              {w.work.length === 0 ? <div className="card"><p className="plain">This Hub has no work from this repository yet.</p></div> : (
                <div className="card flush"><div className="tw"><table>
                  <thead><tr><th>Work</th><th>Now</th><th className="num">Attempts</th><th className="num">Spent</th><th>Last attempt</th></tr></thead>
                  <tbody>{w.work.map((w) => (
                    <tr key={w.id}>
                      <td><a className="lnk" href={workHref(w)} style={{ fontWeight: 500 }}>{workTitle(w)}</a>{w.issue_ref ? <div className="sub">{w.issue_ref}</div> : null}</td>
                      <td><span className={labelClass(w.label)}>{labelText(w.label)}</span></td>
                      <td className="num">{w.attempts}</td>
                      <td className="num">{workMoney(w)}</td>
                      <td>{ago(w.latest.started_at)}</td>
                    </tr>
                  ))}</tbody>
                </table></div></div>
              )}
              {left > 0 && onMore ? <button className="more" onClick={onMore}>Show {Math.min(ROWS, left)} more of {left}</button> : null}
            </>
          )}

        {issues ?? null}
        {d.runners && d.runners.length ? (
          <div className="card">
            <h2>Runners</h2>
            <p className="plain">{d.runners.map((r) => `${r.name}${r.where ? ` (${r.where})` : ""}, ${r.state}${r.version ? `, Loki ${r.version}` : ""}`).join("; ")}. <a href={withQuery(href.hub("runners"), { repo: name, include_gone: "1" })}>See them on Runners</a></p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Loads the repository's work (again when the runs change: tick) and its knowledge (once per repository). App mounts one per repository. folder: the name is a folder whose runs
 *  name no GitHub repository, so there are no issues to list. */
export function Repo({ name, folder = false, onShowWork, onHandIn, tick = 0, tab = "work" }: { name: string; tab?: RepoTab; folder?: boolean; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; tick?: number }) {
  const [d, setD] = useState<Omit<RepoData, "work" | "workErr">>({ know: null, knowErr: null });
  const [want, setWant] = useState(ROWS), w = useWork({ repo: name }, tick, want);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getKnowledge(name).then((k) => put({ know: k, knowErr: null }))
      .catch((e: unknown) => put({ know: null, knowErr: e instanceof HttpError && e.code === "repo_unknown" ? "Loki has no checkout of this repository on the machine that serves this page, so it cannot read its instructions here." : (e as Error).message }));
    return () => { alive = false; };
  }, [name]);
  useEffect(() => { if (!name) return; let alive = true; getRunners({ repo: name, include_gone: "1" }).then((r) => { if (alive) setD((o) => ({ ...o, runners: r.runners })); }).catch(() => { if (alive) setD((o) => ({ ...o, runners: null })); }); return () => { alive = false; }; }, [name, tick]); // HUB FILTERS R2
  return <RepoView name={name} d={{ ...d, work: w.data, workErr: w.data ? null : w.error }} onMore={() => setWant((n) => n + ROWS)} onShowWork={onShowWork} onHandIn={onHandIn} tab={tab}
    checks={tab === "checks" && !folder ? <Checks tick={tick} repo={name} /> : null} knowledge={tab === "knowledge" ? <Knowledge repo={name} /> : null} moves={tab === "moves" ? <Moves repo={name} /> : null} wide={tab === "work" && !folder ? <WideForRepo repo={name} /> : null}
    issues={folder ? <div className="card"><h3>Open issues</h3><p className="plain">Loki recorded no GitHub repository for this folder, so it has no issues to list.</p></div> : issuesCard(name)} />;
}
