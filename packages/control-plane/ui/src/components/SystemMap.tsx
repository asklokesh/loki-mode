// The system map inside the Knowledge screen: what is known, the file and line it was read from, how old that is, and what could not be read. Drawn from
// GET /v1/knowledge?view=system, read when the section is opened. Every name and reason is text somebody else wrote and is drawn as text.
import { useEffect, useState } from "react";
import { get, HttpError } from "../api";
import { Button, Fold } from "./Controls";
import { Loading, Time, Unread } from "./Status";

interface Source { repo: string; path: string; line: number; date: string | null }
interface Node { id: string; kind: string; name: string; repo: string; source: Source; detail?: Record<string, string | null> }
interface Link { from: string; to: string; kind: string; source: Source }
interface Gap { repo: string; path: string | null; why: string }
export interface SystemMapData { repos: string[]; nodes: Node[]; links: Link[]; unread: Gap[] }

const KINDS: Record<string, string> = {
  capability: "Capability", artifact: "Deployed artifact", journey: "Journey", table: "Database table", infrastructure: "Infrastructure", pipeline: "Pipeline",
  repository: "Repository", environment: "Environment", person: "Person", team: "Team", setting: "Setting",
};
const LINKS: Record<string, string> = {
  contains: "Contains", provides: "Provides", uses: "Uses", owned_by: "Owned by", built_from: "Built from", deployed_to: "Deployed to", deploys: "Deploys", declares: "Declares", covers: "Covers",
};
const PAGE = 20;

function From({ at }: { at: Source }) {
  return <span className="lk-line lk-f3 lk-xs">{at.repo} · {at.path}{at.line ? `:${at.line}` : ""} · {at.date ? <Time at={at.date} /> : "age unknown"}</span>;
}

/** The map, pure in its props. scope: one repository's name. */
export function SystemMapRows({ map, scope }: { map: SystemMapData; scope?: string }) {
  const [limit, setLimit] = useState(PAGE), [gaps, setGaps] = useState(PAGE);
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const links = map.links.filter((l) => !scope || l.source.repo === scope || byId.get(l.from)?.repo === scope || byId.get(l.to)?.repo === scope);
  const ends = new Set(links.flatMap((l) => [l.from, l.to]));
  const order = Object.keys(KINDS);
  const nodes = map.nodes.filter((n) => !scope || n.repo === scope || ends.has(n.id))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));
  const unread = map.unread.filter((u) => !scope || u.repo === scope);
  const read = scope ? map.repos.includes(scope) : map.repos.length > 0;
  return (
    <div className="lk-rows">
      <p className="lk-f3 lk-xs">{!read ? "No connected repository that you can open was read for this map."
        : nodes.length ? "Each row cites the file it was read from. What is not listed may still exist."
        : unread.length ? "Nothing is shown, and some of it could not be read." : "Nothing for the map was found in what was read. What is not listed may still exist."}</p>
      {nodes.slice(0, limit).map((n) => (
        <div key={n.id} className="lk-block">
          <p className="lk-long"><span className="lk-name">{n.name}</span> <span className="lk-f3 lk-xs">{KINDS[n.kind] ?? n.kind}</span><From at={n.source} /></p>
          {n.detail ? <p className="lk-f2 lk-xs lk-long">{Object.entries(n.detail).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v ?? "unknown"}`).join(" · ")}</p> : null}
          {links.filter((l) => l.from === n.id).map((l, i) => (
            <p key={i} className="lk-long lk-sm">{LINKS[l.kind] ?? l.kind} {byId.get(l.to)?.name}<From at={l.source} /></p>
          ))}
        </div>
      ))}
      {nodes.length > limit ? <Button small onClick={() => setLimit((n) => n + PAGE)}>Show more of the map</Button> : null}
      {unread.length ? <>
        <p className="lk-name">Could not be read ({unread.length})</p>
        {unread.slice(0, gaps).map((u, i) => <p key={i} className="lk-long lk-xs">{u.repo}{u.path ? ` · ${u.path}` : ""}<span className="lk-line lk-f3">{u.why}</span></p>)}
        {unread.length > gaps ? <Button small onClick={() => setGaps((n) => n + PAGE)}>Show more of what could not be read</Button> : null}
      </> : null}
    </div>
  );
}

export function SystemMap({ scope }: { scope?: string }) {
  const [open, setOpen] = useState(false), [map, setMap] = useState<SystemMapData | null>(null), [err, setErr] = useState<string | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setErr(null);
    get<Partial<SystemMapData>>("/v1/knowledge?view=system").then(
      (a) => {
        if (!live) return;
        // a Hub from before the system map answers with the knowledge map
        if (a.repos && a.nodes && a.links && a.unread) setMap(a as SystemMapData);
        else { setMap(null); setErr("The system map is not available from this Hub."); }
      },
      (e: unknown) => { if (live) { setMap(null); setErr(e instanceof HttpError && (e.status === 403 || e.status === 404) ? "The system map is not shown from here." : (e as Error).message); } },
    );
    return () => { live = false; };
  }, [open, again]);
  return <>
    <Fold label="System map" open={open} onToggle={() => setOpen((v) => !v)} />
    {!open ? null : err ? <Unread what={err} retry={() => setAgain((n) => n + 1)} /> : map ? <SystemMapRows key={scope ?? ""} map={map} scope={scope} /> : <Loading what="Reading the system map" rows={3} />}
  </>;
}
