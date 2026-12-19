// One repository's page (#repo/<name>): its pieces of work with attempts and spend (GET /v1/work?repo=), the totals they add up to, and what
// Loki knows about it (GET /v1/repo/knowledge: the instructions files and notes as the route returns them). Read only. Hand in work opens New
// work with this repository set when the shell passes onHandIn; without it the button is not drawn. Its open GitHub issues, with a start of several,
// are the Open issues card (RepoIssues.tsx), drawn above the work list. The Loki verify card (VerifySetup.tsx) comes first: it needs no run of Loki.
// A repository this machine has no checkout and no work for gets one plain sentence, not empty cards and not an error.
import { useEffect, useState, type ReactNode } from "react";
import { getKnowledge, getRunners, getWork, HttpError, notServed, type RepoKnowledge, type Runner, type WorkItem } from "../api";
import { href, withQuery } from "../lib/router";
import { ago, workHref } from "../lib/model";
import { labelClass, labelText, piecesCaption, spentCaption, usd, workMoney, workTotals } from "../lib/pages";
import { Icon } from "./Icon";
import { IssuesCard } from "./RepoIssues";
import { VerifySetup } from "./VerifySetup";

const KB = (n: number): string => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} kB`);

export interface RepoData { work: WorkItem[] | null; workErr: string | null; workMissing: boolean; know: RepoKnowledge | null; knowErr: string | null; /** the machine has no checkout under this name (knowledge answered repo_unknown) */ noCheckout?: boolean; runners?: Runner[] | null } // runners: HUB FILTERS R2, the runners seen for this repository (null: not loaded or not served)

/** The Open issues card of one repository, keyed by it: going to another repository's page mounts a new card (fresh list, selection and result),
 *  so a start still in flight on the old one can never fill the new page with the old repository's issues or answer. */
export const issuesCard = (name: string): ReactNode => (name ? <IssuesCard key={name} repo={name} /> : null);

/** The repository page, pure in its props, so a test can draw it from fixed data. issues is the Open issues card (IssuesCard, or IssuesView in a test); setup replaces the
 *  Loki verify card in a test (the page passes none and the card loads itself). */
export function RepoView({ name, d, onShowWork, onHandIn, issues, setup }: { name: string; d: RepoData; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; issues?: ReactNode; setup?: ReactNode }) {
  const t = d.work ? workTotals(d.work) : null, unknown = !!d.noCheckout && d.work?.length === 0;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">{unknown ? "Loki has not worked in this repository on this machine." : "Every piece of work Loki has recorded in this repository, with its attempts and what it cost."}</p>
        <div className="btns">
          {onHandIn ? <button className="btn pri" onClick={() => onHandIn(name)}><Icon id="plus" />Hand in work</button> : null}
          {unknown ? null : <button className="btn" onClick={() => onShowWork(name)}>Show its runs in All work</button>}
        </div>

        {name ? (setup ?? <VerifySetup key={name} repo={name} />) : null}
        {unknown ? null : issues ?? null}

        {unknown ? null
          : d.workMissing ? <div className="card"><p className="plain">This control service does not list pieces of work yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</p></div>
          : d.workErr ? <div className="err" role="status">{d.workErr}</div>
          : !t ? <div className="empty">Loading</div>
          : (
            <>
              <div className="grid3">
                <div className="card fact"><div className="k">Pieces of work</div><div className="v">{t.pieces}</div><div className="s">{piecesCaption(t)}</div></div>
                <div className="card fact"><div className="k">Runs</div><div className="v">{t.runs}</div><div className="s">{t.pieces ? `${(t.runs / t.pieces).toFixed(1)} attempts per piece of work` : "none yet"}</div></div>
                <div className="card fact"><div className="k">Spent</div><div className="v">{t.spend !== null ? usd(t.spend) : "not measured"}</div><div className="s">{spentCaption(t)}</div></div>
              </div>
              {d.work!.length === 0 ? <div className="card"><p className="plain">Loki has no recorded work in this repository yet.</p></div> : (
                <div className="card flush"><div className="tw"><table>
                  <thead><tr><th>Work</th><th>Now</th><th className="num">Attempts</th><th className="num">Spent</th><th>Last attempt</th></tr></thead>
                  <tbody>{d.work!.map((w) => (
                    <tr key={w.id}>
                      <td><a className="lnk" href={workHref(w)} style={{ fontWeight: 500 }}>{w.title}</a>{w.issue_ref ? <div className="sub">{w.issue_ref}</div> : null}</td>
                      <td><span className={labelClass(w.label)}>{labelText(w.label)}</span></td>
                      <td className="num">{w.attempts}</td>
                      <td className="num">{workMoney(w)}</td>
                      <td>{ago(w.latest.started_at)}</td>
                    </tr>
                  ))}</tbody>
                </table></div></div>
              )}
            </>
          )}

        {d.runners && d.runners.length ? (
          <div className="card">
            <h3>Runners</h3>
            <p className="plain">{d.runners.map((r) => `${r.name}${r.where ? ` (${r.where})` : ""}, ${r.state}${r.version ? `, Loki ${r.version}` : ""}`).join("; ")}. <a href={withQuery(href.hub("runners"), { repo: name, include_gone: "1" })}>See them on Runners</a></p>
          </div>
        ) : null}
        {unknown ? null : <div className="card">
          <h3>What Loki knows about this repository</h3>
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
        </div>}
      </div>
    </section>
  );
}

/** Loads the repository's work (again when the runs change: tick) and its knowledge (once per repository). */
export function Repo({ name, onShowWork, onHandIn, tick = 0 }: { name: string; onShowWork: (repo: string) => void; onHandIn?: (repo: string) => void; tick?: number }) {
  const [d, setD] = useState<RepoData>({ work: null, workErr: null, workMissing: false, know: null, knowErr: null });
  useEffect(() => { setD({ work: null, workErr: null, workMissing: false, know: null, knowErr: null }); }, [name]);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getWork({ bucket: "all", repo: name }).then((w) => put({ work: w.work, workErr: null, workMissing: false }))
      .catch((e: unknown) => put({ work: null, workErr: (e as Error).message, workMissing: notServed(e) }));
    return () => { alive = false; };
  }, [name, tick]);
  useEffect(() => {
    if (!name) return;
    let alive = true;
    const put = (p: Partial<RepoData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getKnowledge(name).then((k) => put({ know: k, knowErr: null }))
      .catch((e: unknown) => put({ know: null, noCheckout: e instanceof HttpError && e.code === "repo_unknown", knowErr: e instanceof HttpError && e.code === "repo_unknown" ? "Loki has no checkout of this repository on the machine that serves this page, so it cannot read its instructions here." : (e as Error).message }));
    return () => { alive = false; };
  }, [name]);
  useEffect(() => { if (!name) return; let alive = true; getRunners({ repo: name, include_gone: "1" }).then((r) => { if (alive) setD((o) => ({ ...o, runners: r.runners })); }).catch(() => { if (alive) setD((o) => ({ ...o, runners: null })); }); return () => { alive = false; }; }, [name, tick]); // HUB FILTERS R2
  // The issues card asks GitHub, so it waits until both answers say the machine knows the repository: a name it does not know never flashes an error.
  const settled = (d.work || d.workErr) && (d.know || d.knowErr);
  return <RepoView name={name} d={d} onShowWork={onShowWork} onHandIn={onHandIn} issues={settled ? issuesCard(name) : null} />;
}
