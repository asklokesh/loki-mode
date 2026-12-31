// The places a paused run was refused, each with the press that allows it and lets the run go on (Safety.tsx). Reads the safety answer
// (GET /v1/runs/:source/:run/safety) for the repository; the list is the caller's when it holds it from the server's need. Draws nothing when none was refused.
import { useEffect, useState } from "react";
import { getRunSafety, HttpError, type RunSafety } from "../api";
import { Cut, RefusedHosts, useHostGrants } from "./Safety";
import { Note } from "./Status";
import { Button } from "./Controls";

export function PausedPlaces({ source, run, places }: { source: string; run: string; /** from the server's need, when the caller has it */ places?: string[] }) {
  const [again, setAgain] = useState(0);
  return <PlacesForRun key={JSON.stringify([source, run, again])} source={source} run={run} places={places} reload={() => setAgain((n) => n + 1)} />;
}

function PlacesForRun({ source, run, places, reload }: { source: string; run: string; places?: string[]; reload: () => void }) {
  const [read, setRead] = useState<RunSafety | null>(null), [failure, setFailure] = useState<"denied" | "unavailable" | null>(null);
  useEffect(() => {
    let live = true;
    getRunSafety(source, run).then((x) => { if (live) setRead(x); }).catch((e: unknown) => {
      if (live) setFailure(e instanceof HttpError && [401, 403, 404].includes(e.status) ? "denied" : "unavailable");
    });
    return () => { live = false; };
  }, [source, run]);
  const grants = useHostGrants(read?.paused ? read.repo : null, source);
  if (failure === "denied") return <Note icon="lock">This sign-in cannot read the blocked network requests for this run.</Note>;
  if (failure) return <Note tone="bad">The blocked network requests could not be read. <Button small onClick={reload}>Refresh run safety</Button></Note>;
  if (!read) return <p className="lk-f3 lk-sm" role="status">Reading the run’s blocked network requests.</p>;
  if (!read.paused) return <p className="lk-f3 lk-sm">This run’s latest safety record does not show an active pause.</p>;
  const asked = places?.length ? new Set(places.map((host) => host.toLowerCase())) : null;
  const list = read.network.refused.filter((r) => !asked || asked.has(r.host.toLowerCase()));
  const cut = <Cut shown={read.network.refused.length} total={read.network.refused_total} />;
  if (!list.length) return <><Note>No blocked hosts were confirmed for this pause. Refresh the run before granting access.</Note>{cut}</>;
  return (
    <>
      <Note icon="lock">Hosts blocked for this pause{read.repo ? <> in <b className="lk-long">{read.repo}</b></> : null}.</Note>
      {cut}
      {read.repo && grants.rows === null ? <><ul className="lk-text">{list.map(({ host }) => <li key={host}><code className="lk-long">{host}</code></li>)}</ul>
        {grants.error ? <Note tone="bad">Current allowances could not be read. <Button small onClick={reload}>Refresh run safety</Button></Note> : <p role="status">Reading current allowances.</p>}
      </> : <RefusedHosts source={source} run={run} repo={read.repo} rows={list} then="go_on" grants={grants.rows} onDone={reload} />}
    </>
  );
}
