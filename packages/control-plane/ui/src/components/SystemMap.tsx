// The system map inside the Knowledge screen: what is known, the file and line it was read from, how old that is, and what could not be read. Drawn from
// GET /v1/knowledge?view=system, read when the section is opened. Every name and reason is text somebody else wrote and is drawn as text.
// The same section holds two more reads, each made only when a person opens it: view=people and view=incidents. Both are answered only on the Hub's own machine.
import { useEffect, useRef, useState } from "react";
import { get, HttpError } from "../api";
import { Button, Fold, TextField } from "./Controls";
import { Loading, Time, Unread } from "./Status";

interface Source { repo: string; path: string; line: number; date: string | null }
interface Node { id: string; kind: string; name: string; repo: string; source: Source; detail?: Record<string, string | null> }
interface Link { from: string; to: string; kind: string; source: Source }
interface Gap { repo: string; path: string | null; why: string }
/** repos: absent on view=people, which does not say which repositories were read. */
export interface SystemMapData { repos?: string[]; nodes: Node[]; links: Link[]; unread: Gap[] }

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

/** One repository under either of its source names, a checkout's or the code host's (github:owner/repo). */
export const repoId = (s: string): string => s.toLowerCase().replace(/^(?:github:|github\.com\/)/, "");

/** The map, pure in its props. scope: one repository's name. */
export function SystemMapRows({ map, scope }: { map: SystemMapData; scope?: string }) {
  const [limit, setLimit] = useState(PAGE), [gaps, setGaps] = useState(PAGE);
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  // two folders may differ only in case; only a code host name is matched loosely
  const hosted = (s: string): boolean => /^github:/i.test(s);
  const mine = (r: string | undefined): boolean => !!r && !!scope && (r === scope || ((hosted(r) || hosted(scope)) && repoId(r) === repoId(scope)));
  const links = map.links.filter((l) => !scope || mine(l.source.repo) || mine(byId.get(l.from)?.repo) || mine(byId.get(l.to)?.repo));
  const ends = new Set(links.flatMap((l) => [l.from, l.to]));
  const order = Object.keys(KINDS);
  const nodes = map.nodes.filter((n) => !scope || mine(n.repo) || ends.has(n.id))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));
  const unread = map.unread.filter((u) => !scope || mine(u.repo));
  const read = !map.repos || (scope ? map.repos.some(mine) : map.repos.length > 0);
  return (
    <div className="lk-rows">
      <p className="lk-f3 lk-xs">{!read ? "No connected repository that you can open was read for this map."
        : nodes.length ? "Each row cites the file it was read from. What is not listed may still exist."
        : unread.length ? "Nothing is shown, and some of it could not be read." : map.repos ? "Nothing for the map was found in what was read. What is not listed may still exist." : "Nothing is shown. What is not listed may still exist."}</p>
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

export const LOCAL_ONLY = "Shown only on the machine that runs this Hub";
/** What a failed local read says. retry false: asking again from here gets the same refusal. */
export const localRefusal = (e: unknown): { what: string; retry: boolean } =>
  e instanceof HttpError && e.status === 403 && e.code === "local_only" ? { what: LOCAL_ONLY, retry: false } : { what: (e as Error).message, retry: true };

function People({ scope }: { scope?: string }) {
  const [open, setOpen] = useState(false), [map, setMap] = useState<SystemMapData | null>(null), [err, setErr] = useState<{ what: string; retry: boolean } | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setErr(null);
    get<Partial<SystemMapData>>("/v1/knowledge?view=people").then(
      (a) => {
        if (!live) return;
        // a Hub from before this view answers with the knowledge map
        if (a.nodes && a.links && a.unread) setMap(a as SystemMapData);
        else { setMap(null); setErr({ what: "People and teams are not available from this Hub.", retry: false }); }
      },
      (e: unknown) => { if (live) { setMap(null); setErr(localRefusal(e)); } },
    );
    return () => { live = false; };
  }, [open, again]);
  return <>
    <Fold label="People and teams found" open={open} onToggle={() => setOpen((v) => !v)} />
    {!open ? null : <>
      <p className="lk-f3 lk-xs">This list grants nothing and creates no account.</p>
      {err ? <Unread what={err.what} retry={err.retry ? () => setAgain((n) => n + 1) : undefined} /> : map ? <SystemMapRows key={scope ?? ""} map={map} scope={scope} /> : <Loading what="Reading people and teams" rows={3} />}
    </>}
  </>;
}

export interface IncidentRow { id: string; service: string | null; opened_at: string | null; resolved_at: string | null; open: boolean | null; url: string | null }
export interface IncidentsData { status: "complete" | "partial" | "refused" | "failed" | "off" | "not_available"; incidents: IncidentRow[] | null; why: string[]; read_at?: string }
const STATUS: Record<IncidentsData["status"], string> = {
  complete: "complete", partial: "partial", refused: "refused", failed: "failed", off: "off", not_available: "not available",
};

/** One answer of view=incidents, pure in its props. Zero rows mean none only when the read was complete. */
export function IncidentRows({ read }: { read: IncidentsData }) {
  const [limit, setLimit] = useState(PAGE);
  const rows = read.incidents ?? [];
  return (
    <div className="lk-rows">
      {rows.slice(0, limit).map((i) => (
        <p key={i.id} className="lk-long lk-sm">
          <span className="lk-name">{i.id}</span> <span className="lk-f3">{i.service ?? "service unknown"}</span>
          <span className="lk-line lk-f3 lk-xs">
            opened {i.opened_at ? <Time at={i.opened_at} /> : "unknown"} · {i.open === null ? "unknown" : i.open ? "open" : <>resolved {i.resolved_at ? <Time at={i.resolved_at} /> : "at a time unknown"}</>}
            {i.url && /^https?:\/\//i.test(i.url) ? <> · <a href={i.url} target="_blank" rel="noopener noreferrer">Open in the ticketing system</a></> : " · no link"}
          </span>
        </p>
      ))}
      {rows.length > limit ? <Button small onClick={() => setLimit((n) => n + PAGE)}>Show more incidents</Button> : null}
      {rows.length ? null : <p className="lk-f2">{read.status === "complete" ? "none open or recent" : "unknown"}</p>}
      <p className="lk-f3 lk-xs">Read: {STATUS[read.status] ?? "unknown"}{read.read_at ? <> · <Time at={read.read_at} /></> : null}</p>
      {read.why.map((w, n) => <p key={n} className="lk-long lk-xs lk-f3">{w}</p>)}
    </div>
  );
}

function Incidents() {
  const [open, setOpen] = useState(false), [days, setDays] = useState(""), [read, setRead] = useState<IncidentsData | null>(null);
  const [err, setErr] = useState<{ what: string; retry: boolean } | null>(null), [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const n = /^\d+$/.test(days.trim()) ? Number(days.trim()) : 0, valid = Number.isSafeInteger(n) && n >= 1;
  const go = () => {
    if (!valid) return;
    const my = ++turn.current;
    setBusy(true); setRead(null); setErr(null);
    get<Partial<IncidentsData>>(`/v1/knowledge?view=incidents&days=${n}`).then(
      (a) => {
        if (my !== turn.current) return;
        setBusy(false);
        if (typeof a.status === "string" && Array.isArray(a.why)) setRead(a as IncidentsData);
        else setErr({ what: "Incidents are not available from this Hub.", retry: false });
      },
      (e: unknown) => { if (my === turn.current) { setBusy(false); setErr(localRefusal(e)); } },
    );
  };
  return <>
    <Fold label="Incidents in the ticketing system" open={open} onToggle={() => setOpen((v) => !v)} />
    {!open ? null : err && !err.retry ? <Unread what={err.what} /> : <>
      <form className="lk-line" onSubmit={(e) => { e.preventDefault(); go(); }}>
        <TextField kind="number" label="Recent days" help="Open incidents, and those opened in this many days" width="s" inputMode="numeric" value={days} onChange={(e) => { turn.current++; setDays(e.target.value); setRead(null); setErr(null); setBusy(false); }} />
        <Button small type="submit" busy={busy} disabled={!valid}>Read</Button>
      </form>
      {err ? <Unread what={err.what} retry={go} /> : read ? <IncidentRows read={read} /> : busy ? <Loading what="Reading incidents" rows={3} /> : null}
    </>}
  </>;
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
    {!open ? null : <><People scope={scope} /><Incidents /></>}
  </>;
}
