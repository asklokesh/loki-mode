// The one section that says when the Hub was last copied. New file: no part shows a copy of the Hub.
import { useCallback, useEffect, useState } from "react";
import { getBackup, sizeWords, type BackupAnswer } from "../lib/backup";
import { CopyButton } from "./Controls";
import { Loading, Time, Unread } from "./Status";

export function Backup() {
  const [data, setData] = useState<BackupAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(() => getBackup().then((d) => { setData(d); setFailed(null); }, (e) => setFailed(e instanceof Error ? e.message : String(e))), []);
  useEffect(() => { void load(); }, [load]);
  if (!data) return failed ? <Unread what="The copy of this Hub could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading the copy of this Hub" />;
  return (
    <section className="lk-sect" aria-label="Copy of this Hub">
      <h2>Copy of this Hub</h2>
      <p className="lk-f2">{data.say}</p>
      {data.last ? (
        <p>
          <span className="lk-long">{data.last.file}</span>
          <br />
          <Time at={data.last.at} />, {sizeWords(data.last.size_bytes)}, {data.last.with_keys ? "holds the kept keys" : "holds no keys"}
        </p>
      ) : null}
      {data.store === "file" ? (
        <>
          <p>At the computer the Hub runs on: <code className="lk-long">{data.command}</code> <CopyButton small text={data.command} what="the copy command" /></p>
          {data.last ? <p className="lk-f2">Keep the checksum beside the copy. A full restore replaces the selected store and requires its Hub to be stopped. Rehearse against an isolated store before restoring a live Hub.</p> : null}
        </>
      ) : null}
    </section>
  );
}
