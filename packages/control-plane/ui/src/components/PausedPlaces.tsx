// The places a paused run was refused, each with the press that allows it and lets the run go on (Safety.tsx). Reads the safety answer
// (GET /v1/runs/:source/:run/safety) for the repository; the list is the caller's when it holds it from the server's need. Draws nothing when none was refused.
import { useEffect, useState } from "react";
import { getRunSafety, type RunSafety } from "../api";
import { RefusedHosts, useHostGrants } from "./Safety";
import { Note } from "./Status";

export function PausedPlaces({ source, run, places }: { source: string; run: string; /** from the server's need, when the caller has it */ places?: string[] }) {
  const [read, setRead] = useState<RunSafety | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    getRunSafety(source, run).then((x) => { if (live) setRead(x); }).catch(() => { if (live) setRead(null); });
    return () => { live = false; setRead(null); };
  }, [source, run]);
  const grants = useHostGrants(read?.repo, again);
  const list = places ?? read?.network.refused.map((r) => r.host) ?? [];
  if (list.length === 0) return null;
  // until the answer is read the repository is not known: the names alone, and no word on whether they can be allowed
  if (!read) return <Note icon="lock">It asked for: <span className="lk-long">{list.join(", ")}</span>.</Note>;
  return (
    <>
      <Note icon="lock">It asked for:</Note>
      <RefusedHosts source={source} run={run} repo={read.repo} rows={list.map((host) => ({ host }))} then="go_on" grants={grants.rows ?? []} onDone={() => setAgain((n) => n + 1)} />
    </>
  );
}
