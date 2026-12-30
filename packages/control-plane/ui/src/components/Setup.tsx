// Setup starts with the administrator profile. Address, company sign-in and invitations can wait.
import { useEffect, useRef, useState } from "react";
import { authToken, base, get, HttpError, keepToken, newRequestId, sendJson } from "../api";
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
  addressError?: boolean; profileError?: "refused" | "unconfirmed" | null;
  recovered?: boolean; onReadProfile?: () => void;
  onAddress: (v: string) => void; onName: (v: string) => void; onEmail: (v: string) => void; onSaveAddress: () => void; onSaveYou: () => void; onInvite: (open: boolean) => void; onOpen: () => void;
  /** a Hub on a server: its address was set when it was installed, so step one only shows it */ fixed?: boolean;
}
/** Profile is the required step. Optional settings use the same actions as Settings. */
export function SetupView({ address, name, email, youDone, addressDone, busy, inviting, onAddress, onName, onEmail, onSaveAddress, onSaveYou, onInvite, onOpen, fixed = false, addressError, profileError, recovered = false, onReadProfile }: SetupViewProps) {
  const plain = address.trim() !== "" && !/^https:\/\//i.test(address.trim());
  const okYou = name.trim() !== "";
  const finished = useRef<HTMLHeadingElement>(null), wasDone = useRef(youDone);
  useEffect(() => {
    if (youDone && !wasDone.current) finished.current?.focus();
    wasDone.current = youDone;
  }, [youDone]);
  return (
    <>
      <PageHead title="Set up this Hub" />
      <section className="lk-sect" data-setup-current="" aria-labelledby="setup-profile">
        <h2 id="setup-profile" ref={finished} tabIndex={-1}>{youDone ? "Your profile is ready" : "Create your administrator profile"}</h2>
        {youDone ? <>
          {recovered && fixed
            ? <p className="lk-f2">The Hub confirmed the administrator profile. Open People as the machine owner to confirm how this person signs in.</p>
            : <p className="lk-f2">The Hub confirmed the administrator profile.</p>}
          <Button kind="main" onClick={onOpen}>{recovered && fixed ? "Open People" : "Open the Hub"}</Button>
          {!(recovered && fixed) ? <details>
            <summary>Get to your first result</summary>
            <ul>
              <li><code>loki tour</code> checks a bundled sample receipt without a model account.</li>
              <li><code>loki onboard --preflight</code> checks local prerequisites for pull request verification. Run it from an authorized checkout on the machine where you use Loki.</li>
              <li>For a real result, open your repository’s Checks tab. Review the result for the current pull request revision or follow the local verification steps for a pull request you’re authorized to check.</li>
            </ul>
          </details> : null}
        </> : (
          <form className="lk-field" onSubmit={(e) => { e.preventDefault(); if (okYou && !busy && profileError !== "unconfirmed") onSaveYou(); }}>
            <TextField kind="name" label="Your name" value={name} autoComplete="name" required pattern=".*[^ ].*" disabled={busy} onChange={(e) => onName(e.target.value)} />
            <TextField kind="email" label="Your email address" type="email" value={email} autoComplete="email" required disabled={busy} autoCapitalize="none" spellCheck={false} onChange={(e) => onEmail(e.target.value)} />
            {profileError === "refused" ? <Note tone="bad">The Hub refused the profile. Check your details and the Hub's sign-in requirements before trying again.</Note> : null}
            {profileError === "unconfirmed" ? <Note tone="bad">The Hub did not confirm this profile. It may already exist. Check the original receipt or ask the machine owner to check People in Settings.</Note> : null}
            <div><Button type="submit" kind="main" busy={busy} disabled={profileError === "unconfirmed"}>Create profile</Button></div>
            {profileError === "unconfirmed" && onReadProfile ? <div><Button busy={busy} onClick={onReadProfile}>Check original profile</Button></div> : null}
          </form>
        )}
      </section>
      <details className="lk-block">
        <summary>Hub address {fixed || addressDone ? <StateWord word={fixed ? "Set" : "Saved"} /> : null}</summary>
        {fixed ? <><p className="lk-line"><code className="lk-cut">{address}</code></p><p className="lk-f2">This address was set when the Hub was installed.</p></> : <>
          <TextField kind="url" label="The address people will type to reach this Hub" value={address} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => onAddress(e.target.value)} placeholder="https://loki.example.com" />
          {addressError ? <Note tone="bad">The address could not be confirmed. Check it and save again, or continue to your profile.</Note> : null}
          <Button busy={busy} disabled={address.trim() === ""} onClick={onSaveAddress}>Save the address</Button>
        </>}
        {plain ? <Note tone="warn">Use an HTTPS address to encrypt the connection.</Note> : null}
      </details>
      {youDone ? <details className="lk-block">
        <summary>Company sign-in and invitations</summary>
        <CompanySignIn org={undefined} />
        <div><Button icon="plus" onClick={() => onInvite(true)}>Invite people</Button></div>
        {inviting ? <InviteHere onClose={() => onInvite(false)} /> : null}
      </details> : null}
    </>
  );
}

/** The profile makes the person an admin (POST /v1/setup/admin). The address saves public_url, and sign-in and invites use the Settings controls. Those are the owner's to change,
 *  so this browser keeps the owner's sign-in until the last button; there a Hub on a server takes the person's own sign-in, and the Hub of this computer stays the owner's. */
type PendingProfile = { id: string; user?: string; hub: string; actor: string | null };
const setupKey = (hub: string) => "loki.setup.request:" + hub;
function pendingProfile(): PendingProfile | null {
  const hub = base(), actor = authToken();
  try {
    const id = sessionStorage.getItem(setupKey(hub));
    return id && /^[0-9a-f-]{36}$/.test(id) ? { id, hub, actor } : null;
  } catch { return null; }
}
export default function Setup({ door }: { door?: SetupDoor | null }) {
  const fixed = door?.here === false, [profile, setProfile] = useState<{ token: string | null; hub: string; actor: string | null } | null>(null);
  const [address, setAddress] = useState(door?.hub ?? (door?.here === false ? location.origin : "")), [name, setName] = useState(""), [email, setEmail] = useState("");
  const [addressDone, setAddressDone] = useState(false), [inviting, setInviting] = useState(false);
  const [original] = useState(pendingProfile);
  const [addressError, setAddressError] = useState(false), [profileError, setProfileError] = useState<SetupViewProps["profileError"]>(original ? "unconfirmed" : null);
  const { busy, run } = useDo();
  const youDone = profile !== null && profile.hub === base() && profile.actor === authToken();
  const saving = useRef(false);
  const pending = useRef<PendingProfile | null>(original);
  const clearPending = (id: string): void => {
    if (pending.current?.id !== id) return;
    try {
      const key = setupKey(pending.current.hub);
      if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
    } catch { /* this browser disallows storage */ }
    pending.current = null;
  };
  const save = async (act: () => Promise<string>, setError: (failed: boolean) => void): Promise<void> => {
    if (saving.current) return;
    saving.current = true;
    setError(false);
    try { setError(!(await run(act))); } finally { saving.current = false; }
  };
  const checkProfile = async (): Promise<void> => {
    const request = pending.current;
    if (saving.current || !request || request.hub !== base() || request.actor !== authToken()) return;
    saving.current = true;
    try {
      await run(async () => {
        const r = await get<{ ok: boolean; org: string; user: string; request_id: string; state: string }>(
          `/v1/setup/admin?request_id=${encodeURIComponent(request.id)}`, { fresh: true });
        if (request !== pending.current || request.hub !== base() || request.actor !== authToken() ||
            r?.ok !== true || r.state !== "accepted" || r.request_id !== request.id || typeof r.user !== "string" || !r.user ||
            (request.user !== undefined && r.user !== request.user) ||
            typeof r.org !== "string" || !r.org) throw new Error("The original profile is still unconfirmed. Check People before submitting again.");
        setProfile({ token: null, hub: request.hub, actor: request.actor });
        setProfileError(null);
        clearPending(request.id);
        return "The Hub confirmed your original setup request.";
      });
    } finally { saving.current = false; }
  };
  return <div className="lk-scroll"><div className="lk-pad"><div className="lk-read"><SetupView address={address} name={name} email={email} youDone={youDone} addressDone={addressDone} busy={busy} inviting={inviting}
    addressError={addressError} profileError={profileError} recovered={youDone && profile?.token === null} onReadProfile={pending.current ? () => void checkProfile() : undefined}
    onAddress={(value) => { setAddress(value); setAddressDone(false); setAddressError(false); }} onName={(value) => { setName(value); setProfileError(error => error === "unconfirmed" ? error : null); }} onEmail={(value) => { setEmail(value); setProfileError(error => error === "unconfirmed" ? error : null); }} onInvite={setInviting} fixed={fixed}
    onOpen={() => {
      if (!profile || profile.hub !== base() || profile.actor !== authToken()) { location.reload(); return; }
      location.hash = fixed && profile.token === null ? href.settings("people") : href.hub("goals");
      if (fixed && profile.token) { keepToken(profile.token); location.reload(); }
    }}
    onSaveAddress={() => void save(async () => { await sendJson("PUT", "/v1/share", { public_url: address.trim() }); setAddressDone(true); return "The address is saved."; }, setAddressError)}
    onSaveYou={() => {
      if (saving.current || profileError === "unconfirmed") return;
      const here = base(), actor = authToken(), user = email.trim().toLowerCase();
      const id = newRequestId();
      if (!id) return;
      pending.current = { id, user, hub: here, actor };
      try { sessionStorage.setItem(setupKey(here), id); } catch { /* recover while this view stays open */ }
      void save(async () => {
        const r = await sendJson<{ ok: boolean; org: string; user: string; token: string; request_id?: string }>("POST", "/v1/setup/admin", { name: name.trim(), email: user, request_id: id }).catch(error => {
          if (error instanceof HttpError && (error.status === 401 || error.status === 403 || (error.status === 400 && error.code === "refused"))) {
            clearPending(id);
            setProfileError("refused");
          }
          throw error;
        });
        if (here !== base() || actor !== authToken() || r?.ok !== true || typeof r.org !== "string" || !r.org ||
            r.user !== user || typeof r.token !== "string" || !/^lkt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/.test(r.token))
          throw new Error("Check the original profile from the Hub before trying again.");
        if (r.request_id !== undefined && r.request_id !== id)
          throw new Error("Check the original profile from the Hub before trying again.");
        clearPending(id);
        setProfile({ token: r.token, hub: here, actor }); return "You are an admin of this Hub now.";
      }, failed => { if (!failed) setProfileError(null); else setProfileError(current => current ?? "unconfirmed"); });
    }} /></div></div></div>;
}
