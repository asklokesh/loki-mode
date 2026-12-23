// The playbook shelf and the button that saves a finished piece of work as a playbook. New file: no screen part shows a shared way of doing work.
// Built from the shared parts only (Status, Table, Controls). Buttons follow the server's `can`.
import { byName } from "../lib/wide";
import { useCallback, useEffect, useState } from "react";
import { expectedCost, getPlaybooks, removePlaybook, restorePlaybook, runPlaybook, savePlaybook, writePlaybook, type PlaybookRow, type PlaybooksAnswer } from "../lib/playbooks";
import { Button, Dialog, TextArea, TextField, Tip } from "./Controls";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";
import { DataTable, type Column } from "./Table";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function Playbooks({ repo }: { repo?: string }) {
  const [data, setData] = useState<PlaybooksAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<string | null>(null);
  const [writing, setWriting] = useState(false), [running, setRunning] = useState<PlaybookRow | null>(null);
  const load = useCallback(() => { setErr(null); getPlaybooks().then(setData, (e) => setErr(why(e))); }, []);
  useEffect(load, [load]);
  const change = (p: Promise<PlaybooksAnswer>) => void p.then((a) => { setData(a); setSaid(a.say); }, (e) => setSaid(why(e)));
  if (err) return <ErrorNote what="The playbooks could not be read." details={err} action={<Button onClick={load}>Try again</Button>} />;
  if (!data) return <Loading what="Reading the playbooks" />;
  const columns: Column<PlaybookRow>[] = [
    { key: "name", label: "Name", cell: (r) => <Tip text={r.body}><span className="lk-long">{r.removed ? `${r.name} (removed)` : r.name}</span></Tip> },
    { key: "by", label: "Written by", cell: (r) => <span>{byName(r.by)}, <Time at={r.at} /></span> },
    { key: "runs", label: "Times run", cell: (r) => r.runs },
    { key: "act", label: "", cell: (r) => r.removed
      ? (data.can.write ? <Button small onClick={() => change(restorePlaybook(r.id))}>Restore</Button> : null)
      : <span>{data.can.run ? <Button small kind="main" onClick={() => setRunning(r)}>Run</Button> : null} {data.can.write ? <Button small onClick={() => change(removePlaybook(r.id))}>Remove</Button> : null}</span> },
  ];
  return (
    <section className="lk-sect">
      <h2>Playbooks</h2>
      {data.can.write ? <Button onClick={() => setWriting(true)}>Write</Button> : null}
      {said ? <Note tone="ok">{said}</Note> : null}
      {data.playbooks.length === 0
        ? <Empty title="No playbooks yet">Write how your organisation does a kind of work, then start work with it.</Empty>
        : <DataTable label="Playbooks" columns={columns} rows={data.playbooks} rowId={(r) => r.id} wrap />}
      {writing ? <Write onClose={() => setWriting(false)} onSaved={(a) => { setData(a); setSaid(a.say); setWriting(false); }} /> : null}
      {running ? <Start playbook={running} repo={repo} onClose={() => setRunning(null)} onStarted={(s) => { setSaid(s); setRunning(null); load(); }} /> : null}
    </section>
  );
}

function Write({ onClose, onSaved }: { onClose: () => void; onSaved: (a: PlaybooksAnswer) => void }) {
  const [name, setName] = useState(""), [body, setBody] = useState(""), [err, setErr] = useState<string | null>(null);
  return (
    <Dialog title="Write a playbook" onClose={onClose} foot={<Button kind="main" disabled={!name.trim() || !body.trim()} onClick={() => void writePlaybook(name, body).then(onSaved, (e) => setErr(why(e)))}>Save</Button>}>
      <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <TextArea label="How this work is done" rows={10} maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} />
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

function Start({ playbook, repo, onClose, onStarted }: { playbook: PlaybookRow; repo?: string; onClose: () => void; onStarted: (say: string) => void }) {
  const [where, setWhere] = useState(repo ?? ""), [goal, setGoal] = useState(""), [cost, setCost] = useState<string | null>(null), [err, setErr] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const look = () => { setBusy(true); setErr(null); expectedCost(where, `${goal}\n\n${playbook.body}`).then((r) => setCost(r.output), (e) => setCost(`The expected cost could not be read: ${why(e)}`)).finally(() => setBusy(false)); };
  const start = () => { setBusy(true); runPlaybook(playbook.id, where, goal).then((r) => onStarted(r.say), (e) => { setErr(why(e)); setBusy(false); }); };
  return (
    <Dialog title={`Run ${playbook.name}`} onClose={onClose} foot={cost === null
      ? <Button kind="main" busy={busy} disabled={!where.trim() || !goal.trim()} onClick={look}>See the expected cost</Button>
      : <Button kind="main" busy={busy} onClick={start}>Start</Button>}>
      <TextField label="Repository (owner/name)" value={where} onChange={(e) => { setWhere(e.target.value); setCost(null); }} />
      <TextArea label="Goal" rows={4} value={goal} onChange={(e) => { setGoal(e.target.value); setCost(null); }} />
      {cost !== null ? <pre>{cost}</pre> : null}
      {err ? <Note tone="bad">{err}</Note> : null}
    </Dialog>
  );
}

export function SavePlaybook({ sourceId, runId }: { sourceId: string; runId: string }) {
  const [name, setName] = useState(""), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null), [can, setCan] = useState(false);
  useEffect(() => { getPlaybooks().then((a) => setCan(a.can.write), () => setCan(false)); }, []);
  if (!can) return null;
  return (
    <div>
      <TextField label="Playbook name" value={name} onChange={(e) => setName(e.target.value)} />
      <Button disabled={!name.trim()} onClick={() => void savePlaybook(name, sourceId, runId).then((a) => setSaid({ ok: true, text: a.say }), (e) => setSaid({ ok: false, text: why(e) }))}>Save as playbook</Button>
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
    </div>
  );
}
