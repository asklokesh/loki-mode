// Which repositories of an owner build and start their tests: one field to scan, one row per repository. New file: no part shows readiness across repositories.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { forgetRepo, getOrgReady, scanOrg, type OrgReadyAnswer, type OrgReadyRow } from "../lib/org_ready";
import { Button, TextField } from "./Controls";
import type { IconId, Tone } from "./Icon";
import { DataTable, type Column } from "./Table";
import { Empty, ErrorNote, Loading, Note, Tag } from "./Status";

const STATE: Record<OrgReadyRow["state"], [string, IconId, Tone]> = { ready: ["Ready", "check", "ok"], not_yet: ["Not yet", "alert", "warn"], not_read: ["Not read", "dash", "f3"] };
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function OrgReady({ org }: { org?: string }) {
  const [data, setData] = useState<OrgReadyAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getOrgReady(org).then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))), [org]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!data?.scanning) return;
    const t = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(t);
  }, [data?.scanning, load]);
  const act = (p: Promise<OrgReadyAnswer>): void => {
    setBusy(true);
    p.then((d) => { setData(d); setFailed(null); }, (e) => setFailed(why(e))).finally(() => setBusy(false));
  };
  const scan = (e: FormEvent): void => {
    e.preventDefault();
    const name = (owner || data?.owner || "").trim();
    if (name) act(scanOrg(name));
  };
  if (!data) return failed ? <ErrorNote what={failed} action={<Button onClick={() => { void load(); }}>Try again</Button>} /> : <Loading what="Loading repository readiness" />;
  const columns: Column<OrgReadyRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => r.repo },
    { key: "state", label: "State", w: 120, cell: (r) => <Tag icon={STATE[r.state][1]} tone={STATE[r.state][2]}>{STATE[r.state][0]}</Tag> },
    { key: "error", label: "First error", cell: (r) => r.first_error ?? "" },
    { key: "recipe", label: "Recipe file", cell: (r) => r.recipe_file ?? "" },
    ...(data.can.forget ? [{ key: "forget", label: "", w: 100, cell: (r: OrgReadyRow) => <Button small disabled={busy} onClick={() => act(forgetRepo(r.repo))}>Forget</Button> }] : []),
  ];
  return (
    <section aria-label="Repository readiness">
      <h2>Repository readiness</h2>
      <p className="lk-f2">{data.say}</p>
      {failed ? <Note tone="bad">{failed}</Note> : null}
      {data.can.scan ? (
        <form onSubmit={scan}>
          <TextField label="Organisation or owner" value={owner} placeholder={data.owner ?? ""} onChange={(e) => setOwner(e.target.value)} />
          <Button type="submit" busy={busy}>Scan</Button>
        </form>
      ) : null}
      <DataTable label="Repository readiness" columns={columns} rows={data.rows} rowId={(r) => r.repo} wrap empty={<Empty title="Nothing scanned yet">Scan an owner to see which repositories build and start their tests.</Empty>} />
    </section>
  );
}
