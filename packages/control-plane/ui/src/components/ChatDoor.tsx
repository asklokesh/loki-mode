// The chat door in the Hub: the thread behind a piece of work, and the seven steps that connect a chat system. New file: no component owned chat.
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { forgetDoorKey, getDoor, getPeople, getThread, keepDoorKey, matchPerson, putDoor, testChat, unmatchPerson, type ChatDoorAnswer, type ChatTestAnswer, type DoorKey, type PeopleAnswer, type ThreadAnswer } from "../lib/chat";
import { Field, Button, Segmented, Select, TextField, toast, CopyButton } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Loading, Note, plainTimes, Time, Unread } from "./Status";
import { byName } from "../lib/wide";
import { HttpError } from "../api";

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function ChatThread({ workId }: { workId: string }) {
  const [a, setA] = useState<ThreadAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    setA(null);
    setFailed(null);
    // 403 and 404: the door is off or not this caller's to see, which is not a failure
    getThread(workId).then((x) => { if (live) setA(x); }, (e: unknown) => { if (live && !(e instanceof HttpError && (e.status === 403 || e.status === 404))) setFailed(words(e)); });
    return () => { live = false; };
  }, [workId, turn]);
  // work that did not come from chat, or a Hub with the door off, shows no section at all
  if (failed !== null) return <section className="lk-sect" aria-label="Chat thread"><Unread what="The chat thread could not be read." details={failed} retry={() => setTurn((n) => n + 1)} /></section>;
  if (!a || a.lines.length === 0) return null;
  return (
    <section className="lk-sect" aria-label="Chat thread">
      <h2>Chat thread</h2>
      {a.mark === "stand-in" ? <Note>These lines came through a test copy, not a real chat workspace.</Note> : null}
      <ul>
        {a.lines.map((l) => (
          <li key={l.id}><strong>{l.who}</strong> <span className="lk-f3"><Time at={l.at} /></span><div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{l.text}</div></li>
        ))}
      </ul>
    </section>
  );
}

type Person = PeopleAnswer["people"][number];

/** The steps when the adapter names none (the stand-in). */
const STEPS = ["Copy the app description.", "Make an app in the chat system from it.", "Make its second key.", "Paste the keys.", "Press Test.", "Match your chat user to your name on this Hub.", "Invite the bot to a public channel and mention it with a question."];

/** One key: a password field and Save while it is missing, else where it comes from and Forget. */
function KeyRow({ k, can, busy, run }: { k: ChatDoorAnswer["keys"][number]; can: boolean; busy: boolean; run: (job: () => Promise<ChatDoorAnswer>) => Promise<boolean> }) {
  const [value, setValue] = useState("");
  return (
    <form className="lk-block" onSubmit={(e) => { e.preventDefault(); if (busy || !value.trim()) return; const v = value; void run(() => keepDoorKey(k.key, v)).then((kept) => { if (kept) setValue(""); }); }}>
      <TextField kind="secret" label={`${k.label}: ${k.from}`} type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} disabled={!can} help={k.help} width="m" />
      {can ? <div className="lk-line"><Button type="submit" small busy={busy} disabled={!value.trim()}>{k.from === "kept here" ? "Replace" : "Save"}</Button>
        {k.from === "kept here" ? <Button small kind="harm" busy={busy} onClick={() => void run(() => forgetDoorKey(k.key))}>Forget</Button> : null}</div> : null}
    </form>
  );
}

/** The seven steps from nothing to an answer in a thread, each with what it needs beside it. */
export function ChatDoor() {
  const [d, setD] = useState<ChatDoorAnswer | null>(null);
  const [a, setA] = useState<PeopleAnswer | null>(null);
  const [test, setTest] = useState<ChatTestAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [user, setUser] = useState("");
  const [person, setPerson] = useState<string | null>(null);
  const [refs, setRefs] = useState<Partial<Record<DoorKey, string>>>({});
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setFailed(null); Promise.all([getDoor(), getPeople()]).then(([x, y]) => { setD(x); setA(y); }, (e: unknown) => setFailed(words(e))); }, []);
  useEffect(load, [load]);
  const run = (job: () => Promise<void>): Promise<boolean> => { setBusy(true); setFailed(null); return job().then(() => true, (e: unknown) => { setFailed(words(e)); return false; }).finally(() => setBusy(false)); };
  if (!d || !a) return failed !== null ? <Unread what="Team chat could not be read." details={failed} retry={load} /> : <Loading what="Reading team chat" rows={2} />;
  const change = d.can.change, chosen = person ?? a.members[0]?.id ?? "";
  const cols: Column<Person>[] = [
    { key: "chat_user", label: "Chat user", w: 200, cell: (p) => p.chat_user },
    { key: "person", label: "Person", w: 200, cell: (p) => p.person },
    { key: "by", label: "Matched by", w: 200, cell: (p) => byName(p.by) },
    { key: "undo", label: "", cell: (p) => (a.can.change ? <Button small kind="harm" disabled={busy} aria-label={`Remove ${p.chat_user}`} onClick={() => run(async () => { setA(await unmatchPerson(p.chat_user, p.adapter)); setD(await getDoor()); })}>Remove</Button> : null) },
  ];
  const parts: ReactNode[] = [
    d.manifest ? <><CopyButton text={d.manifest} label="Copy the app description" small /><details><summary>Show it</summary><pre className="lk-code">{d.manifest}</pre></details></> : <p>There is no description to copy yet. {d.say}</p>,
    d.setup_url ? <p><a href={d.setup_url} target="_blank" rel="noreferrer">Open the page where apps are made</a></p> : null,
    null,
    <>
      {d.keys.map((k) => <KeyRow key={`${d.mode}:${k.key}`} k={k} can={d.can.keys} busy={busy} run={(job) => run(async () => { setTest(null); setD(await job()); })} />)}
      <p className="lk-f3">{d.can.keys ? "A key is kept on this Hub and never shown again." : "Only the owner of this Hub hands over a key."}</p>
      {d.can.keys && d.keys.length ? <details><summary>Read the keys from environment variables instead</summary>
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); run(async () => { setD(await putDoor({ mode: d.mode, ...refs })); setRefs({}); setTest(null); }); }}>
          {d.keys.map((k) => <TextField kind="code" key={k.key} label={`Variable for: ${k.label}`} value={refs[k.key] ?? d[k.key].replace(/^env:/, "")} onChange={(e) => setRefs({ ...refs, [k.key]: e.target.value })} width="m" />)}
          <Button type="submit" small busy={busy}>Save the names</Button>
        </form>
      </details> : null}
    </>,
    <>
      {change ? <Button busy={busy} onClick={() => run(async () => { setTest(await testChat()); setD(await getDoor()); })}>Test</Button> : null}
      {test ? <Note tone={test.checks.some((x) => x.result === "fail") ? "bad" : "ok"}>{test.say}</Note> : d.last_test ? <p className="lk-f3">Last test: {plainTimes(d.last_test)}</p> : null}
      {d.address ? <p>The address the chat system sends to: <code className="lk-long">{d.address}</code> <CopyButton text={d.address} small what="the bot address" /></p> : null}
    </>,
    <>
      {a.people.length ? <DataTable label="Matched chat users" columns={cols} rows={a.people} rowId={(p) => `${p.adapter}:${p.chat_user}`} /> : null}
      {a.can.change ? (
        <form className="lk-blocks" onSubmit={(e) => { e.preventDefault(); run(async () => { setA(await matchPerson(user.trim(), chosen)); setUser(""); setD(await getDoor()); }); }}>
          <TextField kind="code" label="Member ID" value={user} onChange={(e) => setUser(e.target.value)} width="s" />
          <Field label="Person on this Hub">{(f) => <Select id={f.id} label="Person on this Hub" value={chosen || null} onChange={setPerson} options={a.members.map((m) => ({ value: m.id, label: m.label }))} />}</Field>
          <Button type="submit" busy={busy} disabled={!user.trim() || !chosen}>Match</Button>
        </form>
      ) : null}
    </>,
    null,
  ];
  return (
    <section aria-label="Team chat">
      <Note tone={d.mark.startsWith("real") ? "ok" : undefined}>{plainTimes(d.say)}</Note>
      {failed !== null ? <Unread what={`That did not work. ${failed}`} /> : null}
      {change ? <Segmented label="How the chat system reaches this Hub" value={d.mode} options={[{ value: "socket", label: "Socket (no public address needed)" }, { value: "signed", label: "Signed address" }]} onChange={(v) => { if (!busy) run(async () => { setTest(null); setD(await putDoor({ mode: v as ChatDoorAnswer["mode"] })); }); }} />
        : <p>Connection method: {d.mode === "socket" ? "Socket" : "Signed address"}. Ask the Hub owner to change it.</p>}
      <ol>{parts.map((part, i) => <li key={i} style={{ marginBottom: 16 }}><p>{d.steps[i] ?? STEPS[i]}</p>{part}</li>)}</ol>
      <p className="lk-f2">{a.say}</p>
    </section>
  );
}
