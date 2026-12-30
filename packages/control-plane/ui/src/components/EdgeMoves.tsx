// What a new service answered against the old one, per replay. New file: no component shows an edge replay.
// EdgeMoves {repo}   self-reading: GET /v1/edge. Read only; a replay is started on the machine that holds the recording.
import { useCallback, useEffect, useState } from "react";
import { type EdgeAnswer, getEdge } from "../lib/edge";
import { HttpError } from "../api";
import { Button } from "./Controls";
import { Empty, Loading, Time, Unread } from "./Status";
import { DataTable } from "./Table";

export function EdgeMoves({ repo }: { repo: string }) {
  const scoped = repo.toLowerCase().replace(/^github\.com\//, "").replace(/\.git$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(scoped) || scoped.startsWith("local/"))
    return <Empty small title="Replays unavailable for this repository key">Hub can read recorded replay history by GitHub owner and repository.</Empty>;
  return <ReplaysForRepo key={scoped} repo={scoped} />;
}

function ReplaysForRepo({ repo }: { repo: string }) {
  const [a, setA] = useState<EdgeAnswer | null>(null);
  const [err, setErr] = useState<{ status: number; message: string } | null>(null);
  const [turn, setTurn] = useState(0);
  const load = useCallback(() => {
    setTurn((n) => n + 1);
  }, []);
  useEffect(() => {
    let live = true;
    setA(null); setErr(null);
    getEdge(repo).then((x) => {
      if (!live) return;
      if (x.repo !== repo) setErr({ status: 409, message: "Hub could not confirm the requested repository." });
      else setA(x);
    }, (e: unknown) => { if (live) setErr({ status: e instanceof HttpError ? e.status : 0, message: (e as Error).message }); });
    return () => { live = false; };
  }, [repo, turn]);

  if (err && [401, 403, 404].includes(err.status)) return <Empty small icon="lock" title="Replays unavailable">This sign-in cannot read replay records for this repository.</Empty>;
  if (err) return <Unread what="The replays could not be read." details={err.message} retry={load} />;
  if (!a) return <Loading what="Reading the replays" />;
  if (a.moves.length === 0) return <Empty small title="No recorded HTTP replays">Use <code>loki modernize edge record --old ADDRESS --port PORT</code> on the machine that can reach the old service.</Empty>;
  const result = (r: EdgeAnswer["moves"][number]) => r.cases > 0 ? `${r.same} of ${r.cases} responses matched` : "No responses compared";
  return (
    <section className="lk-sect">
      <h2>Recorded HTTP replays</h2>
      <p className="lk-f2 lk-long">{repo}. These comparisons cover recorded requests. Confirm the serving revision on the deployment target.</p>
      <Button small onClick={load}>Refresh replay history</Button>
      <DataTable label="Replays" rows={a.moves} rowId={(r) => r.id} wrap
        summary={(r) => ({ title: result(r), facts: `Replay ${r.id}. ${r.old_address} to ${r.new_address}. ${r.first_diff ? `First difference: ${r.first_diff}` : r.differ ? `${r.differ} differences. Details unavailable.` : "No difference recorded."}`, right: <Time at={r.at} /> })}
        columns={[
        { key: "same", label: "Replay result", cell: (r) => <>{result(r)}<div className="lk-f3 lk-xs lk-long">{r.id}</div></> },
        { key: "first_diff", label: "First difference", cell: (r) => <span className="lk-long">{r.first_diff ?? (r.differ ? "Details unavailable" : "None recorded")}</span> },
        { key: "old", label: "Old endpoint", cell: (r) => <span className="lk-long">{r.old_address}</span> },
        { key: "new", label: "New endpoint", cell: (r) => <span className="lk-long">{r.new_address}</span> },
        { key: "at", label: "Recorded at", cell: (r) => <Time at={r.at} ago={false} /> },
      ]} />
    </section>
  );
}
