// Setup: the first steps of a new Hub on one page (#setup): the address people will type, who you are, the company sign-in and who to invite. Only the second
// step is needed; the others can be left for later and are found again in Settings. The last button opens the Hub. It is one page, not four, and no page of the list.
import { useState } from "react";
import { keepToken, sendJson } from "../api";
import { href } from "../lib/router";
import { Button, PageHead, TextField } from "./Controls";
import { CompanySignIn, InviteHere } from "./Org";
import { Note } from "./Status";
import { useDo } from "./Admin";
import { StateWord } from "./LabelWord";

/** What the page reads of the door the server shows before sign-in; only what it uses. */
export interface SetupDoor { here?: boolean; hub?: string | null }

export interface SetupViewProps {
  address: string; name: string; email: string; youDone: boolean; addressDone: boolean; busy: boolean; inviting: boolean;
  onAddress: (v: string) => void; onName: (v: string) => void; onEmail: (v: string) => void; onSaveAddress: () => void; onSaveYou: () => void; onInvite: (open: boolean) => void; onOpen: () => void;
  /** a Hub on a server: its address was set when it was installed, so step one only shows it */ fixed?: boolean;
}
const NEEDED_FIRST = "Do step 2 first: tell Loki who you are.";
function Step({ n, title, tag, children }: { n: number; title: string; tag: React.ReactNode; children: React.ReactNode }) {
  return <section className="lk-sect" aria-label={title}><h2>{n}. {title} {tag}</h2>{children}</section>;
}
/** The four steps, pure in their props. Open the Hub waits for step two. */
export function SetupView({ address, name, email, youDone, addressDone, busy, inviting, onAddress, onName, onEmail, onSaveAddress, onSaveYou, onInvite, onOpen, fixed = false }: SetupViewProps) {
  const plain = address.trim() !== "" && !/^https:\/\//i.test(address.trim());
  const okYou = name.trim() !== "" && /^\S+@\S+$/.test(email.trim());
  return (
    <>
      <PageHead title="Set up this Hub" facts={<span>Four steps. Only the second is needed; the others can wait.</span>} />
      <Step n={1} title="Address" tag={fixed || addressDone ? <StateWord word={fixed ? "Set" : "Saved"} /> : <StateWord word="Later is fine" weight="quiet" />}>
        {fixed ? <><p className="lk-line"><code className="lk-cut">{address}</code></p><p className="lk-f2">People open this Hub here. It was set when the Hub was installed.</p>{plain ? <Note tone="warn" icon="alert">The connection is not encrypted.</Note> : null}</> : <>
        <TextField kind="url" label="The address people will type to reach this Hub" value={address} autoComplete="off" spellCheck={false} onChange={(e) => onAddress(e.target.value)} placeholder="https://loki.example.com" />
        {plain ? <Note tone="warn" icon="alert">Without a certificate the connection is not encrypted.</Note> : null}
        <div><Button busy={busy} disabled={address.trim() === ""} onClick={onSaveAddress}>Save the address</Button></div>
        </>}
      </Step>
      <Step n={2} title="You" tag={youDone ? <StateWord word="Done" /> : <StateWord word="Needed" weight="look" />}>
        {youDone ? <p className="lk-f2">You are an admin of this Hub{name.trim() ? `, as ${name.trim()}` : ""}.</p> : (
          <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (okYou && !busy) onSaveYou(); }}>
            <TextField kind="name" label="Your name" value={name} autoComplete="name" onChange={(e) => onName(e.target.value)} />
            <TextField kind="email" label="Your email address" type="email" value={email} autoComplete="email" autoCapitalize="none" spellCheck={false} onChange={(e) => onEmail(e.target.value)} />
            <div><Button type="submit" kind="main" busy={busy} disabled={!okYou}>Continue</Button></div>
          </form>
        )}
      </Step>
      <Step n={3} title="Company sign-in" tag={<StateWord word="Later is fine" weight="quiet" />}>
        {youDone ? <CompanySignIn org={undefined} /> : <p className="lk-f2">{NEEDED_FIRST}</p>}
      </Step>
      <Step n={4} title="Invite people" tag={<StateWord word="Later is fine" weight="quiet" />}>
        <p className="lk-f2">Give each person a link, or let them in through the company sign-in.</p>
        <div><Button icon="plus" disabled={!youDone} reason={NEEDED_FIRST} onClick={() => onInvite(true)}>Invite people</Button></div>
        {inviting ? <InviteHere onClose={() => onInvite(false)} /> : null}
      </Step>
      <div className="lk-acts"><Button kind="main" onClick={onOpen} disabled={!youDone} reason={NEEDED_FIRST}>Open the Hub</Button>{youDone ? null : <span className="lk-f2 lk-sm">{NEEDED_FIRST}</span>}</div>
    </>
  );
}

/** The set-up page. Step one saves public_url, step two makes the person an admin (POST /v1/setup/admin), the rest are the parts of Settings. Those are the owner's to change,
 *  so this browser keeps the owner's sign-in until the last button; there a Hub on a server takes the person's own sign-in, and the Hub of this computer stays the owner's. */
export default function Setup({ door }: { door?: SetupDoor | null }) {
  const fixed = door?.here === false, [token, setToken] = useState<string | null>(null);
  const [address, setAddress] = useState(door?.hub ?? (door?.here === false ? location.origin : "")), [name, setName] = useState(""), [email, setEmail] = useState("");
  const [addressDone, setAddressDone] = useState(false), [youDone, setYouDone] = useState(false), [inviting, setInviting] = useState(false);
  const { busy, run } = useDo();
  return <div className="lk-scroll"><div className="lk-pad"><div className="lk-read"><SetupView address={address} name={name} email={email} youDone={youDone} addressDone={addressDone} busy={busy} inviting={inviting}
    onAddress={setAddress} onName={setName} onEmail={setEmail} onInvite={setInviting} fixed={fixed}
    onOpen={() => { location.hash = href.hub("goals"); if (fixed && token) { keepToken(token); location.reload(); } }}
    onSaveAddress={() => void run(async () => { await sendJson("PUT", "/v1/share", { public_url: address.trim() }); setAddressDone(true); return "The address is saved."; })}
    onSaveYou={() => void run(async () => { const r = await sendJson<{ token: string }>("POST", "/v1/setup/admin", { name: name.trim(), email: email.trim() }); setToken(r.token); setYouDone(true); return "You are an admin of this Hub now."; })} /></div></div></div>;
}
