// The Home block "What changed for customers": one line per delivered change and per decision, with who is affected and how as somebody stated it.
// New file: no component owns statements of effect.
import { useEffect, useState } from "react";
import { HttpError } from "../api";
import { hubGet } from "../lib/pages";
import { href } from "../lib/router";
import { Button } from "./Controls";
import { Quiet, Time } from "./Status";
import { ListRow, ListRows } from "./Table";

interface Said { text: string; source: string }
interface Line { kind: "change" | "decision"; change_id: string; repo: string | null; at: string | null; title: string; what: string; who: Said | null; how: Said | null; unread?: boolean; run: { source_id: string; run_id: string } | null }
interface Effects { lines: Line[]; read: number; total: number }

const FIRST = 5;
const said = (label: string, s: Said | null, unread?: boolean): string => `${label}: ${s ? `${s.text} (from the ${s.source})` : unread ? "not known" : "not stated"}`;

/** run: draw only that run's line, for the run page. */
export function CustomerEffect({ tick, run }: { tick: string; run?: { source_id: string; run_id: string } }) {
  const [data, setData] = useState<Effects | null>(null), [failed, setFailed] = useState<"error" | "denied" | "absent" | null>(null), [all, setAll] = useState(false);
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
  if (failed === "absent" || (!data && !failed)) return null;
  const lines = data?.lines ?? [];
  if (run) {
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
      {failed === "denied" ? <Quiet>This is not shown from here.</Quiet> : failed ? <Quiet>{data ? "This could not be read again; what is shown is from before." : "This could not be read."}</Quiet> : null}
      {data && !lines.length ? <Quiet>No merged or deployed change and no decision is known to this Hub among the changes read.</Quiet> : null}
      {lines.length ? <ListRows label="What changed for customers">
        {(all ? lines : lines.slice(0, FIRST)).map((l, i) => (
          <div key={`${l.kind} ${l.change_id} ${i}`}>
            <ListRow href={l.run ? href.run(l.run.source_id, l.run.run_id) : undefined} title={l.title} facts={`${l.what}${l.repo ? `, ${l.repo}` : ""}`} right={<Time at={l.at} />} />
            <p className="lk-quiet">{said("Who is affected", l.who, l.unread)}. {said("How", l.how, l.unread)}.</p>
          </div>
        ))}
      </ListRows> : null}
      {lines.length > FIRST ? <Button small kind="plain" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show all ${lines.length}`}</Button> : null}
      {data && data.total > data.read ? <p className="lk-quiet">Read from the newest {data.read} of {data.total} changes.</p> : null}
    </section>
  );
}
