// The Home block "What changed for customers": one line per delivered change and per decision, with who is affected and how as somebody stated it.
// New file: no component owns statements of effect.
import { useEffect, useState } from "react";
import { HttpError } from "../api";
import { hubGet } from "../lib/pages";
import { useKept, useTenancy } from "../lib/data";
import { href, setQuery, useRoute } from "../lib/router";
import { Button } from "./Controls";
import { AsOf, Quiet, StillReading, Time } from "./Status";
import { ListRow, ListRows } from "./Table";

interface Said { text: string; source: string }
interface Line { kind: "change" | "decision"; change_id: string; repo: string | null; at: string | null; title: string; what: string; who: Said | null; how: Said | null; unread?: boolean; run: { source_id: string; run_id: string } | null }
interface Effects { lines: Line[]; read: number; total: number }

const FIRST = 5;
const said = (label: string, s: Said | null, unread?: boolean): string => `${label}: ${s ? `${s.text} (from the ${s.source})` : unread ? "not known" : "not stated"}`;

const silent = (l: Line): boolean => !l.who && !l.how && !l.unread;
/** The list's rows: a row with neither statement carries no line, and the list says it once. */
export function CustomerLines({ lines }: { lines: Line[] }) {
  const quiet = lines.filter(silent).length;
  return <>
    {quiet ? <p className="lk-quiet">{quiet === lines.length ? "Who is affected and how: not stated for any of these." : "Where a row says nothing more, who is affected and how is not stated."}</p> : null}
    <ListRows label="What changed for customers">
      {lines.map((l, i) => (
        <div key={`${l.kind} ${l.change_id} ${i}`}>
          <ListRow href={l.run ? href.run(l.run.source_id, l.run.run_id) : undefined} title={l.title} facts={`${l.what}${l.repo ? `, ${l.repo}` : ""}`} right={l.at ? <Time at={l.at} /> : <span className="lk-f3">time unknown</span>} />
          {silent(l) ? null : <p className="lk-quiet">{said("Who is affected", l.who, l.unread)}. {said("How", l.how, l.unread)}.</p>}
        </div>
      ))}
    </ListRows>
  </>;
}

/** run: draw only that run's line, for the run page. */
export function CustomerEffect({ tick, run }: { tick: string; run?: { source_id: string; run_id: string } }) {
  const [read, setData] = useState<Effects | null>(null), [failed, setFailed] = useState<"error" | "denied" | "absent" | null>(null);
  const { who } = useTenancy();
  // whose changes these are, for anybody who does not read all of the Hub
  const scope = !who || who.kind === "owner" ? null : who.held_to ? `From the repositories you may read: ${who.held_to.join(", ") || "none"}.` : `From the repositories of your organisation${who.org ? `, ${who.org}` : ""}.`;
  const query = useRoute().query ?? {}, all = query["effects"] === "all", repo = run ? undefined : query["repo"]?.toLowerCase();
  // what was read last stays through a reload and a Hub restart, marked with its age; a sign-in that is refused is shown none of it
  const kept = useKept("home.customers", read);
  const data = failed === "denied" || failed === "absent" ? null : run ? read : kept.shown;
  useEffect(() => {
    let live = true;
    hubGet<Effects>("/v1/customer-effect").then((r) => { if (live) { setData(r); setFailed(null); } })
      .catch((e: unknown) => {
        if (!live) return;
        const status = e instanceof HttpError ? e.status : 0, kind = status === 403 ? "denied" : status === 404 ? "absent" : "error";
        if (kind !== "error") setData(null);
        setFailed(kind);
      });
    return () => { live = false; };
  }, [tick]);
  // an older Hub has no such route
  if (failed === "absent") return null;
  // the Home filter narrows the lines as it narrows the lists; a short name is the end of a full one
  const inRepo = (l: Line): boolean => { const r = (l.repo ?? "").toLowerCase(); return !repo || r === repo || r === `github.com/${repo}` || r.endsWith(`/${repo}`); };
  const lines = (data?.lines ?? []).filter(inRepo);
  if (run) {
    if (!data && !failed) return null;
    const own = lines.filter((l) => l.run?.source_id === run.source_id && l.run.run_id === run.run_id);
    const l = own.find((x) => x.kind === "change") ?? own[0];
    return <p className="lk-f2">{failed === "denied" ? "Who this change affects is not shown from here."
      : l ? `${said("Who is affected", l.who, l.unread)}. ${said("How", l.how, l.unread)}.${failed ? " This could not be read again; it is from before." : ""}`
      : failed ? "Who this change affects could not be read."
      : "Who this change affects is not known here. It is listed after a merge, a deploy or a decision, among the newest changes."}</p>;
  }
  return (
    <section className="lk-block" aria-label="What changed for customers">
      <h2>What changed for customers</h2>
      {scope && failed !== "denied" ? <p className="lk-quiet">{scope}</p> : null}
      {failed === "denied" ? <Quiet action={<Button small kind="plain" href={href.state("delivered")}>See what merged</Button>}>This sign-in may not read what changed for customers.</Quiet> : failed ? <Quiet>{data ? "This could not be read again; what is shown is from before." : "This could not be read."}</Quiet> : null}
      {!run && kept.asOf !== null && data ? <AsOf at={kept.asOf} /> : null}
      {!data && !failed ? <StillReading what="what changed" on /> : null}
      {data && !lines.length ? <Quiet>No merged or deployed change and no decision {repo ? "in this repository " : ""}is known to this Hub among the changes read.</Quiet> : null}
      {query["person"] && lines.length ? <p className="lk-quiet">These are for everyone; they are not filtered by person.</p> : null}
      {lines.length ? <CustomerLines lines={all ? lines : lines.slice(0, FIRST)} /> : null}
      {lines.length > FIRST ? <Button small kind="plain" onClick={() => setQuery({ ...query, effects: all ? null : "all" })}>{all ? "Show fewer" : `Show all ${lines.length}`}</Button> : null}
      {data && data.total > data.read ? <p className="lk-quiet">Read from the newest {data.read} of {data.total} changes.</p> : null}
    </section>
  );
}
