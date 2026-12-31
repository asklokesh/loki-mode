// The playbook shelf and the button that saves a finished piece of work as a playbook. New file: no screen part shows a shared way of doing work.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { byName } from "../lib/wide";
import { useCallback, useEffect, useRef, useState } from "react";
import { getStartReceipt, HttpError } from "../api";
import { expectedCost, getPlaybooks, removePlaybook, restorePlaybook, runPlaybook, savePlaybook, writePlaybook, type PlaybookRow, type PlaybooksAnswer } from "../lib/playbooks";
import { Button, ConfirmDialog, Dialog, TextArea, TextField } from "./Controls";
import { Empty, Loading, Note, Time, Unread } from "./Status";
import { DataTable, type Column } from "./Table";
import { usePendingOperation } from "../lib/started";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function Playbooks({ repo }: { repo?: string }) {
  return <PlaybookShelf key={repo ?? ""} repo={repo} />;
}

function PlaybookShelf({ repo }: { repo?: string }) {
  const [data, setData] = useState<PlaybooksAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const [writing, setWriting] = useState(false), [running, setRunning] = useState<PlaybookRow | null>(null);
  const [checking, setChecking] = useState(false);
  const [reading, setReading] = useState<PlaybookRow | null>(null), [removing, setRemoving] = useState<PlaybookRow | null>(null);
  const [busy, setBusy] = useState(false), pending = useRef(false), turn = useRef(0);
  const load = useCallback(() => {
    const my = ++turn.current;
    setData(null); setErr(null);
    void getPlaybooks().then((a) => { if (my === turn.current) setData(a); },
      (e: unknown) => { if (my === turn.current) setErr(why(e)); });
  }, []);
  useEffect(() => { load(); return () => { ++turn.current; }; }, [load]);
  const change = (send: () => Promise<PlaybooksAnswer>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    void send().then((a) => { setData(a); setRemoving(null); setSaid({ text: a.say, bad: false }); },
      (e: unknown) => { setRemoving(null); setSaid({ text: why(e), bad: true }); load(); })
      .finally(() => { pending.current = false; setBusy(false); });
  };
  if (err) return <Unread what="The playbooks could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the playbooks" />;
  const columns: Column<PlaybookRow>[] = [
    { key: "name", label: "Name", cell: (r) => <Button small kind="plain" className="lk-long" aria-label={`Read ${r.name}`} onClick={() => setReading(r)}>{r.removed ? `${r.name} (removed)` : r.name}</Button> },
    { key: "by", label: "Written by", cell: (r) => <span className="lk-long">{byName(r.by)}, <Time at={r.at} /></span> },
    { key: "runs", label: "Times run", cell: (r) => r.runs },
    { key: "act", label: "", cell: (r) => r.removed
      ? (data.can.write ? <Button small disabled={busy} aria-label={`Restore ${r.name}`} onClick={() => change(() => restorePlaybook(r.id))}>Restore</Button> : null)
      : <div className="lk-acts">{data.can.run ? <Button small kind="main" disabled={busy} aria-label={`Run ${r.name}`} onClick={() => { setChecking(false); setRunning(r); }}>Run</Button> : null} {data.can.write ? <Button small disabled={busy} aria-label={`Remove ${r.name}`} onClick={() => setRemoving(r)}>Remove</Button> : null}</div> },
  ];
  return (
    <section className="lk-sect">
      <h2>Playbooks</h2>
      {data.can.write ? <Button disabled={busy} onClick={() => setWriting(true)}>Write a playbook</Button> : null}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.text}</Note> : null}
      {data.playbooks.length === 0
        ? <Empty small title="No playbooks yet">{data.can.write ? "Write how your organisation does a kind of work, then start a run with it." : "Ask a playbook editor to add shared instructions."}</Empty>
        : <DataTable label="Playbooks" columns={columns} rows={data.playbooks} rowId={(r) => r.id} wrap />}
      {reading ? <Dialog title={reading.name} onClose={() => setReading(null)} foot={data.start_receipts ?
        <Button onClick={() => { setChecking(true); setRunning(reading); setReading(null); }}>Check a previous start</Button> : null}>
        <p>Written by {byName(reading.by)}. {reading.removed ? "Removed from use." : null}</p><pre className="lk-code lk-long">{reading.body}</pre>
      </Dialog> : null}
      {removing && data.can.write ? <ConfirmDialog title="Remove this playbook?" say={`${removing.name} will be unavailable for new runs until a playbook editor restores it.`} verb="Remove playbook" busy={busy} onClose={() => { if (!pending.current) setRemoving(null); }} onConfirm={() => change(() => removePlaybook(removing.id))} /> : null}
      {writing && data.can.write ? <Write onClose={() => setWriting(false)} onSaved={(a) => { setData(a); setSaid({ text: a.say, bad: false }); setWriting(false); }} /> : null}
      {running ? <Start key={running.id} playbook={running} repo={repo} receipts={data.start_receipts === true} canStart={!checking && data.can.run && !running.removed}
        onClose={() => setRunning(null)} onStarted={(s) => { setSaid({ text: s, bad: false }); setRunning(null); load(); }} /> : null}
    </section>
  );
}

function Write({ onClose, onSaved }: { onClose: () => void; onSaved: (a: PlaybooksAnswer) => void }) {
  const [name, setName] = useState(""), [body, setBody] = useState(""), [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), pending = useRef(false);
  const save = () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setErr(null);
    void writePlaybook(name, body).then(onSaved, (e: unknown) => setErr(why(e))).finally(() => { pending.current = false; setBusy(false); });
  };
  return (
    <Dialog title="Write a playbook" onClose={() => { if (!pending.current) onClose(); }} foot={<Button kind="main" busy={busy} disabled={!name.trim() || !body.trim()} onClick={save}>Save playbook</Button>}>
      <TextField label="Name" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
      <TextArea label="How this work is done" rows={10} maxLength={4000} value={body} disabled={busy} onChange={(e) => setBody(e.target.value)} />
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

function Start({ playbook, repo, receipts, canStart, onClose, onStarted }: { playbook: PlaybookRow; repo?: string; receipts: boolean; canStart: boolean; onClose: () => void; onStarted: (say: string) => void }) {
  const [where, setWhere] = useState(repo ?? ""), [goal, setGoal] = useState(""), [cost, setCost] = useState<string | null>(null), [err, setErr] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const recovery = usePendingOperation("playbook", playbook.id, receipts);
  const waiting = !!recovery.request;
  const perform = (send: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setErr(null);
    void send().catch((e: unknown) => setErr(why(e))).finally(() => { pending.current = false; setBusy(false); });
  };
  const look = () => perform(() => expectedCost(where, `${goal}\n\n${playbook.body}`).then(
    (r) => setCost(r.output), (e: unknown) => setErr(`The expected cost could not be read. ${why(e)}`)));
  const start = () => perform(async () => {
    const claim = await recovery.reserve();
    if (!claim.fresh) return;
    try {
      const r = await runPlaybook(playbook.id, where, goal, claim.id);
      if (!r.item_id) throw new Error("No work reference returned.");
      await recovery.finish(claim.id);
      onStarted(r.say || `Hub accepted work ${r.item_id}.`);
    } catch (e) {
      const final = e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408 &&
        e.body?.["code"] !== "start_request_reserved";
      if (final) await recovery.finish(claim.id);
      setErr(final ? why(e) : "Hub could not confirm whether work started. Check the original request.");
    }
  });
  const check = () => perform(async () => {
    if (!recovery.request) return;
    const own = await getStartReceipt(recovery.request, playbook.id).catch(() => null);
    if (own?.state === "accepted" && own.item_id) {
      await recovery.finish(recovery.request);
      onStarted(`Hub accepted work ${own.item_id} from this playbook.`);
    } else if (own?.state === "refused") {
      await recovery.finish(recovery.request);
      setErr("Hub recorded that this request started nothing. Review the inputs before trying again.");
    } else setErr("The original request is still unconfirmed. Check Work for its result and keep the reference for another read.");
  });
  return (
    <Dialog title={canStart ? `Run ${playbook.name}` : `Check a start for ${playbook.name}`} onClose={() => { if (!pending.current) onClose(); }} foot={waiting
      ? <Button kind="main" busy={busy} onClick={check}>Check original request</Button> : !canStart ? null : cost === null
      ? <Button kind="main" busy={busy} disabled={!where.trim() || !goal.trim()} onClick={look}>See the expected cost</Button>
      : <Button kind="main" busy={busy} disabled={!recovery.ready} onClick={start}>Start</Button>}>
      {waiting ? <Note>Hub saved a reference for an earlier request. Check it before you use this playbook again.</Note> : null}
      {!receipts ? <Note>Update this Hub to start playbook work with a recoverable request reference.</Note> : recovery.error ? <Note tone="bad">{recovery.error}</Note> : null}
      {canStart ? <>
        <TextField label="Repository (owner/name)" value={where} disabled={busy || waiting} onChange={(e) => { setWhere(e.target.value); setCost(null); setErr(null); }} />
        <TextArea label="Goal" rows={4} value={goal} disabled={busy || waiting} onChange={(e) => { setGoal(e.target.value); setCost(null); setErr(null); }} />
      </> : recovery.ready && !waiting ? <p role="status">This browser has no pending request for this playbook.</p> : null}
      {cost !== null ? <><p>Expected cost for this repository and goal. Starting queues a run with this playbook.</p><pre className="lk-code lk-long">{cost}</pre></> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

export function SavePlaybook({ sourceId, runId }: { sourceId: string; runId: string }) {
  return <SaveFromRun key={JSON.stringify([sourceId, runId])} sourceId={sourceId} runId={runId} />;
}

function SaveFromRun({ sourceId, runId }: { sourceId: string; runId: string }) {
  const [name, setName] = useState(""), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null), [can, setCan] = useState(false);
  const [busy, setBusy] = useState(false), pending = useRef(false);
  useEffect(() => {
    let live = true;
    void getPlaybooks().then((a) => { if (live) setCan(a.can.write); }, () => { if (live) setCan(false); });
    return () => { live = false; };
  }, []);
  if (!can) return null;
  return (
    <details className="lk-sect">
      <summary className="lk-tap">Save as playbook</summary>
      <TextField label="Playbook name" value={name} onChange={(e) => setName(e.target.value)} />
      <Button busy={busy} disabled={!name.trim() || said?.ok} onClick={() => {
        if (pending.current) return;
        pending.current = true; setBusy(true);
        void savePlaybook(name, sourceId, runId).then((a) => setSaid({ ok: true, text: a.say }), (e: unknown) => setSaid({ ok: false, text: why(e) }))
          .finally(() => { pending.current = false; setBusy(false); });
      }}>Save as playbook</Button>
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
    </details>
  );
}
