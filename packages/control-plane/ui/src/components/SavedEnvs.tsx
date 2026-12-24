// The environments kept per repository, so a run starts without installing again. New file: no part shows saved environments.
import { useCallback, useEffect, useState } from "react";
import { sizeText } from "../lib/connect_many";
import { forgetEnv, getEnvs, type EnvRow, type EnvsAnswer } from "../lib/envs";
import { setSwitch } from "../lib/switches";
import { Button, Switch } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Empty, Loading, Note, Time, Unread } from "./Status";
import { StateWord } from "./LabelWord";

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
  const keep = (on: boolean): void => {
    setBusy(true);
    setSwitch("saved_env", on).then(() => load(), (e) => setFailed(why(e))).finally(() => setBusy(false));
  };
  if (!data) return failed ? <Unread what="The saved environments could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading saved environments" />;
  const columns: Column<EnvRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => <span className="lk-long">{r.repo}</span> },
    { key: "at", label: "Saved", w: 120, cell: (r) => <Time at={r.at} /> },
    { key: "kept", label: "Kept by", w: 140, cell: (r) => <span className="lk-long">{r.kept_by === "run" ? "A run" : r.kept_by}</span> },
    { key: "start", label: "Last start", w: 120, num: true, cell: (r) => (r.last_start_ms === null ? "Not yet" : `${(r.last_start_ms / 1000).toFixed(1)} s`) },
    { key: "state", label: "State", w: 140, cell: (r) => (r.fell_back ? <StateWord word="Fell back" weight="look" /> : r.state === "saved" ? <StateWord word="Saved" /> : <StateWord word={r.state === "gone" ? "Gone" : "Failed"} weight="look" />) },
    ...(data.can.forget ? [{ key: "forget", label: "", w: 100, cell: (r: EnvRow) => <Button small disabled={busy} onClick={() => forget(r.repo)}>Forget</Button> }] : []),
  ];
  return (
    <section className="lk-sect" aria-label="Saved environments">
      <h2>Saved environments</h2>
      <p className="lk-f2">{data.say}</p>
      <p className="lk-line"><Switch label="Environments" checked={data.on} disabled={busy || !data.can.keep} onChange={keep} /><span>Environments</span><span className="lk-f2 lk-sm">{sizeText(Math.round((data.total_bytes ?? 0) / 1024))} in all</span><a href="#settings/connections?part=saved_env">Also in Settings, Connections</a></p>
      <p className="lk-f2 lk-sm">Each repository keeps one image.</p>
      {failed ? <Note tone="bad">{failed}</Note> : null}
      <DataTable label="Saved environments" columns={columns} rows={data.rows} rowId={(r) => r.repo} wrap empty={<Empty small title="Nothing saved">{data.on ? "The next run that installs dependencies in a box keeps its environment." : "Turn on the switch above, or save one from a checkout with loki control env save."}</Empty>} />
    </section>
  );
}
