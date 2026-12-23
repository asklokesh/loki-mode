// The places a paused run was refused, read before the person decides to go on or stop. Reads the existing safety answer (GET /v1/runs/:source/:run/safety,
// network.refused) unless the caller already holds the places from the server's need. Draws nothing when none was refused.
import { useEffect, useState } from "react";
import { getRunSafety } from "../api";
import { Note } from "./Status";

export function PausedPlaces({ source, run, places }: { source: string; run: string; /** from the server's need, when the caller has it */ places?: string[] }) {
  const [read, setRead] = useState<string[] | null>(null);
  useEffect(() => {
    if (places) return;
    let live = true;
    setRead(null);
    getRunSafety(source, run).then((x) => { if (live) setRead(x.network.refused.map((r) => r.host)); }).catch(() => { if (live) setRead(null); });
    return () => { live = false; };
  }, [source, run, places]);
  const list = places ?? read ?? [];
  if (list.length === 0) return null;
  return <Note icon="lock">It asked for: <span className="lk-long">{list.join(", ")}</span>.</Note>;
}
