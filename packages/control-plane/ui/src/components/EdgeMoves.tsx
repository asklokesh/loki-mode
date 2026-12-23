// What a new service answered against the old one, per replay. New file: no component shows an edge replay.
// EdgeMoves {repo}   self-reading: GET /v1/edge. Read only; a replay is started on the machine that holds the recording.
import { useCallback, useEffect, useState } from "react";
import { type EdgeAnswer, getEdge } from "../lib/edge";
import { Button } from "./Controls";
import { Empty, ErrorNote, Loading, Time } from "./Status";
import { DataTable } from "./Table";

export function EdgeMoves({ repo }: { repo: string }) {
  const [a, setA] = useState<EdgeAnswer | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    getEdge(repo).then(setA, (e: Error) => setErr(e.message));
  }, [repo]);
  useEffect(() => { setA(null); load(); }, [load]);

  if (err) return <ErrorNote what="The replays could not be read." action={<Button onClick={load}>Try again</Button>} details={err} />;
  if (!a) return <Loading what="Reading the replays" />;
  if (a.moves.length === 0) return <Empty title="Old and new compared">{a.say} Record the old service with: loki modernize edge record --old &lt;address&gt; --port N</Empty>;
  return (
    <section className="lk-sect">
      <h2>Old and new compared</h2>
      <p className="lk-f2">{a.say}</p>
      <DataTable label="Replays" rows={a.moves} rowId={(r) => r.id} wrap
        summary={(r) => ({ icon: r.cases > 0 && r.same === r.cases ? "check" : "alert", title: `${r.same} of ${r.cases} answers the same`, facts: `${r.old_address} to ${r.new_address} · first difference: ${r.first_diff ?? "None"}`, right: <Time at={r.at} /> })}
        columns={[
        { key: "same", label: "Result", cell: (r) => `${r.same} of ${r.cases} answers the same` },
        { key: "first_diff", label: "First difference", cell: (r) => r.first_diff ?? "None" },
        { key: "old", label: "Old", cell: (r) => r.old_address },
        { key: "new", label: "New", cell: (r) => r.new_address },
        { key: "at", label: "When", cell: (r) => <Time at={r.at} /> },
      ]} />
    </section>
  );
}
