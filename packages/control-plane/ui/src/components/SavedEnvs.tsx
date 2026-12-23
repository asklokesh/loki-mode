// The environments kept per repository, so a run starts without installing again. New file: no part shows saved environments.
import { useCallback, useEffect, useState } from "react";
import { forgetEnv, getEnvs, type EnvRow, type EnvsAnswer } from "../lib/envs";
import { Button } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Empty, Loading, Note, Tag, Time, Unread } from "./Status";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function SavedEnvs({ org }: { org?: string }) {
  const [data, setData] = useState<EnvsAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getEnvs(org).then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))), [org]);
  useEffect(() => { void load(); }, [load]);
  const forget = (repo: string): void => {
    setBusy(true);
    forgetEnv(repo).then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))).finally(() => setBusy(false));
  };
  if (!data) return failed ? <Unread what="The saved environments could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading saved environments" />;
  const columns: Column<EnvRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => <span className="lk-long">{r.repo}</span> },
    { key: "at", label: "Saved", w: 120, cell: (r) => <Time at={r.at} /> },
    { key: "start", label: "Last start", w: 120, num: true, cell: (r) => (r.last_start_ms === null ? "Not yet" : `${(r.last_start_ms / 1000).toFixed(1)} s`) },
    { key: "state", label: "State", w: 140, cell: (r) => (r.fell_back ? <Tag icon="alert" tone="warn">Fell back</Tag> : r.state === "saved" ? <Tag icon="check" tone="ok">Saved</Tag> : <Tag icon="alert" tone="warn">{r.state === "gone" ? "Gone" : "Failed"}</Tag>) },
    ...(data.can.forget ? [{ key: "forget", label: "", w: 100, cell: (r: EnvRow) => <Button small disabled={busy} onClick={() => forget(r.repo)}>Forget</Button> }] : []),
  ];
  return (
    <section className="lk-sect" aria-label="Saved environments">
      <h2>Saved environments</h2>
      <p className="lk-f2">{data.say}</p>
      {failed ? <Note tone="bad">{failed}</Note> : null}
      <DataTable label="Saved environments" columns={columns} rows={data.rows} rowId={(r) => r.repo} wrap empty={<Empty title="Nothing saved">{data.on ? "Save one from a checkout with loki control env save." : "Turn on saved environments in Settings."}</Empty>} />
    </section>
  );
}
