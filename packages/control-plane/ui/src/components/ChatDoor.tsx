// The chat door in the Hub: the thread behind a piece of work, and the matched people with a Test button. New file: no component owned chat.
import { useCallback, useEffect, useState } from "react";
import { getDoor, getPeople, getThread, matchPerson, putDoor, testChat, unmatchPerson, type ChatDoorAnswer, type ChatTestAnswer, type PeopleAnswer, type ThreadAnswer } from "../lib/chat";
import { Button, Segmented, TextField } from "./Controls";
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

const copy = (t: string): void => { try { void navigator.clipboard?.writeText(t); } catch { /* the text stays on the page to select */ } };
const SECRET_FIELDS = [["token_ref", "Bot token name"], ["app_token_ref", "App level token name"], ["signing_ref", "Signing secret name"]] as const;

/** The connection to the chat system: mode, the app description to paste, the names of the secrets and the Test. */
function DoorBlock() {
  const [d, setD] = useState<ChatDoorAnswer | null>(null);
  const [form, setForm] = useState({ mode: "socket" as ChatDoorAnswer["mode"], signing_ref: "", token_ref: "", app_token_ref: "" });
  const [test, setTest] = useState<ChatTestAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const take = useCallback((x: ChatDoorAnswer) => { setD(x); setForm({ mode: x.mode, signing_ref: x.signing_ref ?? "", token_ref: x.token_ref ?? "", app_token_ref: x.app_token_ref ?? "" }); }, []);
  useEffect(() => { getDoor().then(take, (e: unknown) => setFailed(words(e))); }, [take]);
  const run = (job: () => Promise<void>) => { setBusy(true); setFailed(null); job().catch((e: unknown) => setFailed(words(e))).finally(() => setBusy(false)); };
  if (!d) return failed !== null ? <ErrorNote what="The chat connection could not be read." who={failed} /> : <Loading what="Reading the chat connection" rows={2} />;
  return (
    <div>
      <h3>Connection: {d.mark}</h3>
      <p className="lk-f2">{d.say}</p>
      {d.bot_name ? <p>Bot: {d.bot_name}</p> : null}
      {d.last_test ? <p className="lk-f3">Last test: {d.last_test}</p> : null}
      {failed !== null ? <ErrorNote what="That did not work." who={failed} /> : null}
      <Segmented label="Mode" value={form.mode} options={[{ value: "socket", label: "Socket (no public address)" }, { value: "signed", label: "Signed address" }]} onChange={(v) => setForm({ ...form, mode: v as ChatDoorAnswer["mode"] })} />
      <form onSubmit={(e) => { e.preventDefault(); run(async () => { take(await putDoor(form)); setTest(null); }); }}>
        {SECRET_FIELDS.filter(([k]) => (form.mode === "socket" ? k !== "signing_ref" : k !== "app_token_ref")).map(([k, label]) => (
          <TextField key={k} label={label} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} disabled={!d.can.change} width="m" />
        ))}
        {d.can.change ? <Button type="submit" busy={busy}>Save</Button> : null}
        {d.can.change ? <Button busy={busy} onClick={() => run(async () => { setTest(await testChat()); take(await getDoor()); })}>Test</Button> : null}
      </form>
      {test ? <p>{test.say}</p> : null}
      {d.mode === "signed" ? <p>{d.address ? `Event address: ${d.address}` : "This Hub has no public address, so signed mode cannot receive anything."}</p> : null}
      <p>App description to paste (saved mode: {d.mode})</p>
      <pre style={{ whiteSpace: "pre-wrap" }}>{d.manifest}</pre>
      <Button small onClick={() => copy(d.manifest)}>Copy</Button>
    </div>
  );
}

export function ChatDoor() {
  const [a, setA] = useState<PeopleAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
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
      <DoorBlock />
      {failed !== null ? <ErrorNote what="That did not work." who={failed} /> : null}
      {a.people.length === 0 ? <Empty icon="list" title="No chat user is matched">Match a chat user to a person here before they can start work from chat.</Empty> : <DataTable label="Matched chat users" columns={cols} rows={a.people} rowId={(p) => `${p.adapter}:${p.chat_user}`} />}
      {a.can.change ? (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => { setA(await matchPerson(user.trim(), name.trim())); setUser(""); setName(""); }); }}>
          <TextField label="Chat user id" value={user} onChange={(e) => setUser(e.target.value)} width="s" />
          <TextField label="Person" value={name} onChange={(e) => setName(e.target.value)} width="s" />
          <Button type="submit" busy={busy} disabled={!user.trim() || !name.trim()}>Match</Button>
        </form>
      ) : null}
    </section>
  );
}
