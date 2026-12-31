// The environments kept per repository, so a run starts without installing again. New file: no part shows saved environments.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpError } from "../api";
import { sizeText } from "../lib/connect_many";
import { forgetEnv, getEnvs, type EnvRow, type EnvsAnswer } from "../lib/envs";
import { setSwitch } from "../lib/switches";
import { useLive } from "../lib/touch";
import { Button, ConfirmDialog, Switch } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Empty, Loading, Time, Unread } from "./Status";
import { StateWord } from "./LabelWord";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function SavedEnvs({ org, orgName }: { org?: string; orgName?: string }) {
  return <SavedEnvRows key={org ?? ""} org={org} orgName={orgName} />;
}

function SavedEnvRows({ org, orgName }: { org?: string; orgName?: string }) {
  const [data, setData] = useState<EnvsAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const request = useRef(0);
  const changing = useRef(false);
  const failure = useCallback((e: unknown) => {
    if (e instanceof HttpError && [401, 403, 404].includes(e.status)) { setData(null); setRemoving(null); }
    setFailed(why(e));
  }, []);
  const load = useCallback(() => {
    const id = ++request.current;
    return getEnvs(org).then((d) => {
      if (id !== request.current) return;
      if (org && d.org_id !== org) { setData(null); setRemoving(null); setFailed("Hub did not confirm the selected organisation."); }
      else { setData(d); setFailed(null); }
    },
      (e) => { if (id === request.current) failure(e); });
  }, [failure, org]);
  useEffect(() => () => { request.current++; }, [load]);
  useEffect(() => {
    if (busy) return;
    const refresh = () => { setNow(Date.now()); void load(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [busy, load]);
  useLive(() => { setNow(Date.now()); void load(); }, 15_000, !busy, org ?? "");
  const expiresAt = (data?.rows ?? []).reduce((next, row) => {
    const expiry = row.runtime?.state === "worker_reported" ? Date.parse(row.runtime.expires_at) : NaN;
    return expiry > now ? Math.min(next, expiry) : next;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, expiresAt - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const forget = (repo: string): void => {
    if (changing.current || failed || !data?.can.forget) return;
    const id = ++request.current;
    changing.current = true;
    setBusy(true);
    void forgetEnv(repo, data.org_id || undefined).then((d) => {
      if (request.current !== id) return;
      if (org && d.org_id !== org) { setData(null); setFailed("Hub did not confirm the selected organisation."); }
      else { setData(d); setFailed(null); }
      setRemoving(null);
    }, (e: unknown) => {
      if (request.current === id) { failure(e); setRemoving(null); }
    }).finally(() => { changing.current = false; setBusy(false); });
  };
  const keep = (on: boolean): void => {
    if (changing.current || failed || !data?.can.keep) return;
    request.current++;
    changing.current = true;
    setBusy(true);
    void setSwitch("saved_env", on).then(() => load(), failure).finally(() => { changing.current = false; setBusy(false); });
  };
  if (!data) return failed ? <Unread what="The saved environments could not be read." details={failed} retry={() => { void load(); }} /> : <Loading what="Loading saved environments" />;
  const liveWorker = (runtime: EnvRow["runtime"]) => !failed && runtime?.state === "worker_reported" &&
    Date.parse(runtime.expires_at) > Math.max(now, Date.now()) ? runtime : null;
  const workerUnknown = (runtime: EnvRow["runtime"]): string => failed ? "Unknown after failed refresh"
    : runtime?.state === "worker_reported" ? "Worker report expired"
      : runtime?.state === "unconfirmed" && runtime.reason === "multiple_worker_boxes" ? "Unknown: multiple worker boxes" : "Unknown";
  const forgetButton = (r: EnvRow) => data.can.forget
    ? <Button small aria-label={`Forget saved environment for ${r.repo}`} disabled={busy || !!failed} onClick={() => setRemoving(r.repo)}>Forget</Button> : null;
  const columns: Column<EnvRow>[] = [
    { key: "repo", label: "Repository", cell: (r) => <span className="lk-long">{r.repo}</span> },
    { key: "revision", label: "Saved revision", cell: (r) => r.commit
      ? <details><summary><code>{r.commit.slice(0, 12)}</code></summary><div className="lk-long"><code>{r.commit}</code>{r.ref ? <p>Saved ref <code>{r.ref}</code></p> : null}</div></details>
      : "Unknown" },
    { key: "at", label: "Saved", w: 120, cell: (r) => <Time at={r.at} /> },
    { key: "kept", label: "Kept by", w: 140, cell: (r) => <span className="lk-long">{r.kept_by === "run" ? "A run" : r.kept_by}</span> },
    { key: "start", label: "Last reported restore", w: 160, cell: (r) => r.last_start_ms === null || !r.last_used_at ? "No report"
      : <>{r.fell_back ? "Fell back" : `Restored in ${(r.last_start_ms / 1000).toFixed(1)} s`}<br /><Time at={r.last_used_at} ago={false} /></> },
    { key: "runtime", label: "Worker box revision", cell: (r) => {
      const runtime = liveWorker(r.runtime);
      if (!runtime) return workerUnknown(r.runtime);
      return <details><summary>Worker reported <code>{runtime.head.slice(0, 12)}</code></summary>
        <p className="lk-long">Checked-out revision <code>{runtime.head}</code></p>
        <p className="lk-long">Run <code>{runtime.run}</code>, box <code>{runtime.box}</code></p>
        <p>Read inside the box after checkout <Time at={runtime.observed_at} ago={false} />. Expires <Time at={runtime.expires_at} ago={false} />.</p>
      </details>;
    } },
    { key: "state", label: "Saved state", w: 140, cell: (r) => (r.state === "saved" ? <StateWord word="Saved" /> : <StateWord word={r.state === "gone" ? "Gone" : "Failed"} weight="look" />) },
    ...(data.can.forget ? [{ key: "forget", label: "", w: 100, cell: forgetButton }] : []),
  ];
  return (
    <section className="lk-sect" aria-label="Saved environments">
      <h2>Saved environments</h2>
      {org ? <p className="lk-f2 lk-long">Saved for {orgName ?? org}.</p> : null}
      {data.on ? <p className="lk-f2">{data.say}</p> : null}
      {data.rows.length ? <><p><strong>Deployment runtime revision unknown.</strong> Check the deployment target's runtime diagnostics. Worker box revisions are point-in-time reports from the run token's worker after checkout. For an unknown box, read the revision inside the running box. The last restore is a separate report tied to the saved snapshot.</p>
        <p className="lk-f2" role="status">{failed ? "Showing previously read saved inventory." : "Saved inventory from this Hub."} {data.read_at ? <Time at={data.read_at} ago={false} /> : null}</p></> : null}
      <Button small disabled={busy} onClick={() => { void load(); }}>Refresh saved inventory</Button>
      <p className="lk-line">{data.can.keep ? <><Switch label="Keep one environment for each repository" checked={data.on} disabled={busy || !!failed} onChange={keep} /><span>Keep one environment for each repository</span></>
        : <span>The Hub owner manages environment retention for the hosting organisation.</span>}<span className="lk-f2 lk-sm">{sizeText(Math.round((data.total_bytes ?? 0) / 1024))} in all</span></p>
      {failed ? <Unread what="Saved environment state could not be refreshed." details={failed} retry={() => { void load(); }} /> : null}
      <DataTable label="Saved environments" columns={columns} rows={data.rows} rowId={(r) => r.repo} wrap summary={(r) => {
        const runtime = liveWorker(r.runtime);
        const restore = r.last_used_at && r.last_start_ms !== null ? `${r.fell_back ? "fell back" : "restored"} at ${r.last_used_at}` : "no report";
        return { title: r.repo, facts: `Saved state: ${r.state}. Saved revision: ${r.commit ?? "unknown"}. Last restore: ${restore}. Worker box revision: ${runtime ? `${runtime.head} at ${runtime.observed_at}` : workerUnknown(r.runtime)}.`,
          right: forgetButton(r) };
      }} empty={<Empty small title="Nothing saved">{data.on ? "The next run that installs dependencies in a box keeps its environment." : "Turn on the switch above, or save one from a checkout with loki control env save."}</Empty>} />
      {removing && data.can.forget && !failed ? <ConfirmDialog title="Forget this saved environment?" say={`Remove the saved environment for ${removing}. A future run may need to install its dependencies again.`} verb="Forget saved environment" busy={busy}
        onClose={() => { if (!changing.current) setRemoving(null); }} onConfirm={() => forget(removing)} /> : null}
    </section>
  );
}
