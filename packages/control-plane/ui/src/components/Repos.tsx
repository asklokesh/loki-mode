// Repositories (#repos): one row per repository this Hub knows, with the counts the server gives for it, and Add a repository (POST /v1/repos/add).
// New file: the side bar no longer lists repositories, so no page did. Each row reads its own counts (GET /v1/work?repo=) and fails alone.
import { useEffect, useState } from "react";
import { getRepos, getWorkCaps, sendJson, type WorkCaps } from "../api";
import { useAct, useWork } from "../lib/data";
import { href } from "../lib/router";
import { spentText } from "../lib/pages";
import { Icon } from "./Icon";
import { ownerName } from "./VerifySetup";
import { ReposAddMany } from "./ReposAddMany";
import { EmptyState, Loading, Said } from "./Shell";

const n = (v: number | undefined): string => (v === undefined ? "not measured" : String(v));

function Row({ repo, tick, onHandIn }: { repo: string; tick: number; onHandIn: (repo: string) => void }) {
  const w = useWork({ repo }, tick, 1), c = w.data?.counts;
  return (
    <tr>
      <td><a className="lnk" href={href.repo(repo)} style={{ fontWeight: 500 }}>{repo}</a></td>
      {w.data ? (
        <>
          <td className="num">{n(c?.needs)}</td><td className="num">{n(c?.running)}</td><td className="num">{n(c?.delivered)}</td><td className="num">{n(c?.all)}</td><td className="num">{spentText(w.data.results)}</td>
        </>
      ) : <td colSpan={5}>{w.error ? <span className="hint">{w.error}</span> : <span className="hint">Loading</span>}</td>}
      <td><button type="button" className="btn" onClick={() => onHandIn(repo)} aria-label={`Hand in work to ${repo}`}><Icon id="plus" />Hand in work</button></td>
    </tr>
  );
}

/** Add a repository: it is cloned onto the machine that runs this Hub. Drawn only when the Hub said it can act here. */
function AddRepo({ caps, onAdded }: { caps: WorkCaps | null; onAdded: (repo: string) => void }) {
  const [v, setV] = useState("");
  const { busy, said, act } = useAct();
  const name = ownerName(v);
  if (!caps?.act) return <p className="note">To add a repository, open this Hub on the machine that runs it, or run <span className="cmd">gh repo clone owner/name</span> there.</p>;
  return (
    <form className="blk" onSubmit={(e) => { e.preventDefault(); if (name && !busy) void act(async () => { const r = await sendJson<{ repo: string; folder: string }>("POST", "/v1/repos/add", { repo: name }); setV(""); onAdded(r.repo); return `${r.repo} is on this machine now.`; }); }}>
      <h2>Add a repository</h2>
      <div className="fields" style={{ maxWidth: 560, marginTop: 10 }}>
        <label>Repository on GitHub<input value={v} onChange={(e) => setV(e.target.value)} placeholder="owner/name" autoCapitalize="none" autoComplete="off" spellCheck={false} aria-invalid={v.trim() !== "" && !name} /></label>
      </div>
      {v.trim() && !name ? <p className="msg bad" role="alert">Write it as owner/name, the way it reads in its GitHub address.</p> : null}
      <div className="btns"><button type="submit" className="btn pri" disabled={busy || !name}>{busy ? "Adding" : "Add it"}</button></div>
      <Said said={said} />
      <p className="note">Loki copies it onto this machine with the GitHub login this machine already has.</p>
    </form>
  );
}

/** loading, error and onRetry are the read of the repository list; until App passes them (cards-ui) the list is taken as read. */
export function Repos({ repos, tick, onHandIn, loading = false, error = null, onRetry = () => undefined }: { repos: string[]; tick: number; onHandIn: (repo: string) => void; loading?: boolean; error?: string | null; onRetry?: () => void }) {
  const [added, setAdded] = useState<string[]>([]);
  const [caps, setCaps] = useState<WorkCaps | null>(null);
  useEffect(() => { let live = true; getWorkCaps().then((c) => { if (live) setCaps(c); }).catch(() => { if (live) setCaps(null); }); return () => { live = false; }; }, [tick]);
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => { let live = true; getRepos().then((k) => { if (live) setKnown(k.repos.filter((x) => x !== k.default_repo)); }).catch(() => { /* not on this machine: the list above is all there is */ }); return () => { live = false; }; }, [tick, added]);
  const all = [...new Set([...added, ...repos])].sort((a, b) => a.localeCompare(b));
  const worked = new Set(all.flatMap((x) => [x.toLowerCase(), x.toLowerCase().split("/").pop() ?? ""])), idle = known.filter((k) => !worked.has(k.toLowerCase())).sort((a, b) => a.localeCompare(b));
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">Every repository Loki has worked in on this Hub, with its work counted from the records.</p>
        {all.length === 0 && loading && !error ? (
          <Loading what="Reading the repositories" />
        ) : all.length === 0 && error ? (
          <div><div className="err" role="alert">{error}</div><div className="btns"><button type="button" className="btn" onClick={onRetry}>Try again</button></div></div>
        ) : all.length === 0 ? (
          idle.length ? null : <EmptyState say="No repository yet. One is listed here when Loki works in it, or when you add it below." />
        ) : (
          <div className="card flush"><div className="tw"><table>
            <thead><tr><th>Repository</th><th className="num">Needs you</th><th className="num">Running</th><th className="num">Delivered</th><th className="num">All work</th><th className="num">Spent</th><th><span className="sr">Actions</span></th></tr></thead>
            <tbody>{all.map((r) => <Row key={r} repo={r} tick={tick} onHandIn={onHandIn} />)}</tbody>
          </table></div></div>
        )}
        {idle.length ? (
          <details className="blk">
            <summary>{idle.length === 1 ? "1 repository is added and has no work yet" : `${idle.length} repositories are added and have no work yet`}</summary>
            <p className="note">{idle.map((k, i) => <span key={k}>{i ? ", " : ""}<a className="lnk" href={href.repo(k)}>{k}</a></span>)}</p>
          </details>
        ) : null}
        <AddRepo caps={caps} onAdded={(r) => setAdded((o) => [r, ...o.filter((x) => x !== r)])} />
        <ReposAddMany caps={caps} onAdded={() => window.dispatchEvent(new Event("loki-hub-changed"))} />
      </div>
    </section>
  );
}

