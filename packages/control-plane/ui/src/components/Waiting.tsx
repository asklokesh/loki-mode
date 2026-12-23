// Waiting {repo?}   queued work held behind a piece that touches the same files. New file: no list shows what waits on what.
import { useCallback, useEffect, useState } from "react";
import { getWaiting, type WaitingAnswer } from "../lib/footprint";
import { Button } from "./Controls";
import { Empty } from "./Status";

export function Waiting({ repo }: { repo?: string }) {
  const [a, setA] = useState<WaitingAnswer | null>(null), [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { getWaiting(repo).then((x) => { setA(x); setErr(null); }).catch((e: unknown) => setErr((e as Error).message)); }, [repo]);
  useEffect(() => { load(); }, [load]);

  if (err && !a) return <p className="lk-pad lk-line lk-f2" role="alert">The waiting work could not be read. <Button small onClick={load}>Try again</Button></p>;
  if (!a || !a.on) return null; // switched off, or not read yet: the work list stays as it is
  const held = a.rows.filter((r) => r.behind);
  return (
    <div className="lk-pad"><section className="lk-sect" aria-label="Waiting on the same files">
      <h2>Waiting on the same files</h2>
      <p>{a.say}</p>
      {held.length === 0 ? <Empty icon="list" title="Nothing is waiting">Work that plans to touch the same files as running work is listed here.</Empty> : (
        <ul>{held.map((r) => (
          <li className="lk-sect" key={r.item}>
            <strong className="lk-long">{r.title}</strong>
            {repo ? null : <div className="lk-f3 lk-long">{r.repo}</div>}
            <div>It waits behind <span className="lk-long">{r.behind}</span> because both change these files: <span className="lk-long">{r.shared.join(", ")}</span>.</div>
          </li>
        ))}</ul>
      )}
    </section></div>
  );
}
