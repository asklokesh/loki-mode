// The chat door in the Hub: the thread behind a piece of work, and the matched people with a Test button. New file: no component owned chat.
import { useCallback, useEffect, useState } from "react";
import { getPeople, getThread, matchPerson, testChat, unmatchPerson, type ChatTestAnswer, type PeopleAnswer, type ThreadAnswer } from "../lib/chat";
import { Button, TextField } from "./Controls";
import { DataTable, type Column } from "./Table";
import { Empty, ErrorNote, Loading, Note, Time } from "./Status";

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function ChatThread({ workId }: { workId: string }) {
  const [a, setA] = useState<ThreadAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setA(null);
    setFailed(null);
    getThread(workId).then((x) => { if (live) setA(x); }, (e: unknown) => { if (live) setFailed(words(e)); });
    return () => { live = false; };
  }, [workId]);
  // work that did not come from chat, or a Hub with the door off, shows no section at all
  if (failed !== null || !a || a.lines.length === 0) return null;
  return (
    <section className="lk-sect" aria-label="Chat thread">
      <h2>Chat thread</h2>
      {a.mark === "stand-in" ? <Note>These lines came through a stand-in, not a real chat workspace.</Note> : null}
      <ul>
        {a.lines.map((l) => (
          <li key={l.id}><strong>{l.who}</strong> <span className="lk-f3"><Time at={l.at} /></span><div style={{ whiteSpace: "pre-wrap" }}>{l.text}</div></li>
        ))}
      </ul>
    </section>
  );
}

type Person = PeopleAnswer["people"][number];

export function ChatDoor() {
  const [a, setA] = useState<PeopleAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [test, setTest] = useState<ChatTestAnswer | null>(null);
  const [user, setUser] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setFailed(null); getPeople().then(setA, (e: unknown) => setFailed(words(e))); }, []);
  useEffect(load, [load]);
  const run = (job: () => Promise<void>) => { setBusy(true); setFailed(null); job().catch((e: unknown) => setFailed(words(e))).finally(() => setBusy(false)); };
  if (!a) return failed !== null ? <ErrorNote what="Team chat could not be read." who={failed} action={<Button onClick={load}>Try again</Button>} /> : <Loading what="Reading team chat" rows={2} />;
  const cols: Column<Person>[] = [
    { key: "chat_user", label: "Chat user", w: 200, cell: (p) => p.chat_user },
    { key: "person", label: "Person", w: 200, cell: (p) => p.person },
    { key: "by", label: "Matched by", w: 200, cell: (p) => p.by },
    { key: "undo", label: "", cell: (p) => (a.can.change ? <Button small kind="harm" disabled={busy} onClick={() => run(async () => setA(await unmatchPerson(p.chat_user, p.adapter)))}>Remove</Button> : null) },
  ];
  return (
    <section className="lk-sect" aria-label="Team chat">
      <h2>Team chat</h2>
      <p className="lk-f2">{a.say}</p>
      {failed !== null ? <ErrorNote what="That did not work." who={failed} /> : null}
      {a.people.length === 0 ? <Empty icon="list" title="No chat user is matched">Match a chat user to a person here before they can ask or start work from chat.</Empty> : <DataTable label="Matched chat users" columns={cols} rows={a.people} rowId={(p) => `${p.adapter}:${p.chat_user}`} />}
      {a.can.change ? (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => { setA(await matchPerson(user.trim(), name.trim())); setUser(""); setName(""); }); }}>
          <TextField label="Chat user id" value={user} onChange={(e) => setUser(e.target.value)} width="s" />
          <TextField label="Person (id or email)" value={name} onChange={(e) => setName(e.target.value)} width="s" />
          <Button type="submit" busy={busy} disabled={!user.trim() || !name.trim()}>Match</Button>
          <Button busy={busy} onClick={() => run(async () => setTest(await testChat()))}>Test</Button>
        </form>
      ) : null}
      {test ? (
        <>
          <p>{test.say}</p>
          <ul>{test.checks.map((c) => <li key={c.id}>{c.result === "pass" ? "Passed" : c.result === "fail" ? "Failed" : "Not run"}: {c.name}{c.why ? ` (${c.why})` : ""}</li>)}</ul>
        </>
      ) : null}
    </section>
  );
}
