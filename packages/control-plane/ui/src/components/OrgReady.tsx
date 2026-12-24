// Which repositories of an owner build and start their tests: one field to scan, one row per repository. New file: no part shows readiness across repositories.
import { useLive } from "../lib/touch";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { forgetRepo, getOrgReady, scanOrg, stopRepo, type OrgReadyAnswer, type OrgReadyRow } from "../lib/org_ready";
import { Button, TextField } from "./Controls";
import { StateWord, type Weight } from "./LabelWord";
import { DataTable, type Column } from "./Table";
import { Empty, Loading, Note, Unread } from "./Status";

const STATE: Record<OrgReadyRow["state"], [string, Weight]> = { ready: ["Ready", undefined], not_yet: ["Not yet", "look"], not_read: ["Not read", "quiet"] };
const STEP: Record<NonNullable<OrgReadyRow["step"]>, string> = { clone: "Getting the code", install: "Installing packages", build: "Building", test: "Starting the tests" };
const since = (at: string): string => {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function OrgReady({ org }: { org?: string }) {
  const [data, setData] = useState<OrgReadyAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getOrgReady(org).then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))), [org]);
  useEffect(() => { void load(); }, [load]);
  useLive(load, 5000, !!data?.scanning);
  const act = (p: Promise<OrgReadyAnswer>): void => {
    setBusy(true);
    p.then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))).finally(() => setBusy(false));
  };
  const scan = (e: FormEvent): void => {
    e.preventDefault();
    const name = (owner || data?.owner || "").trim();
    if (name) act(scanOrg(name));
  };
  if (!data) return failed ? <Unread what="Repository readiness could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading repository readiness" />;
  const columns: Column<OrgReadyRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => r.repo },
    { key: "state", label: "State", w: 120, cell: (r) => (r.running_since ? <StateWord word="Running" /> : <StateWord word={STATE[r.state][0]} weight={STATE[r.state][1]} />) },
    ...(data.rows.some((r) => r.running_since) ? [{ key: "now", label: "Now", cell: (r: OrgReadyRow) => (r.running_since ? `${r.step ? STEP[r.step] : "Starting"}, ${since(r.running_since)}` : "") }] : []),
    { key: "error", label: "First error", cell: (r) => (r.running_since ? "" : r.first_error ?? "") },
    ...(data.rows.some((r) => r.missing_secret) ? [{ key: "secret", label: "Missing secret", cell: (r: OrgReadyRow) => r.missing_secret ?? "" }] : []),
    { key: "recipe", label: "Recipe file", w: 150, cell: (r) => (r.recipe_file ? <span title={r.recipe_file}>{r.recipe_file.split("/").pop()}</span> : "") },
    ...(data.rows.some((r) => r.can_stop) ? [{ key: "stop", label: "", w: 100, cell: (r: OrgReadyRow) => (r.can_stop ? <Button small disabled={busy} onClick={() => act(stopRepo(r.repo))}>Stop</Button> : null) }] : []),
    ...(data.can.forget ? [{ key: "forget", label: "", w: 100, cell: (r: OrgReadyRow) => <Button small disabled={busy} onClick={() => act(forgetRepo(r.repo))}>Forget</Button> }] : []),
  ];
  return (
    <section className="lk-sect" aria-label="Repository readiness">
      <h2>Repository readiness</h2>
      {data.rows.length || data.can.scan === false ? <p className="lk-f2">{data.say}</p> : null}
      {failed ? <Note tone="bad">{failed}</Note> : null}
      {data.can.scan ? (
        <form className="lk-block" onSubmit={scan}>
          <TextField kind="code" label="Organisation or owner" value={owner} placeholder={data.owner ?? ""} onChange={(e) => setOwner(e.target.value)} />
          <Button type="submit" busy={busy}>Scan</Button>
        </form>
      ) : null}
      <DataTable label="Repository readiness" columns={columns} rows={data.rows} rowId={(r) => r.repo} wrap empty={<Empty small title="Nothing scanned yet">Scan an owner to see which repositories build and start their tests.</Empty>} />
    </section>
  );
}
