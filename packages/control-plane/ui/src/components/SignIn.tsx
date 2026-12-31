// The door of the Hub, in every state a person can meet it: this computer ("Open in this browser" and the answer on the computer), the network (company sign-in, work e-mail),
// a sign-in that ended or a link that was used, no rights, the Hub starting again, a wrong address, an invite that cannot be used, a company sign-in that failed, a Hub not set up
// yet, and joining with an invite. Also the two questions a signed-in person answers for others: let another browser in, connect a computer. The page asked for stays in the
// address through every state (the Hub sends the person to #signin?why=&to=; "to" is where they land). Built from Status.tsx, Controls.tsx and parts.css only.
// Renders with no browser globals except where a person acts, so it can be drawn to static markup.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { askToOpen, discoverCompany, endAsk, getInviteInfo, joinWithInvite, keepToken, readAsk, signInWithLink, signOut, tokenWorks, type AskRefusal, type Door, type InviteInfo, type OpenAsk, type PendingAsk } from "../api";
import { Button, Dialog, TextField, CopyButton } from "./Controls";
import { Logo, Sprite } from "./Icon";
import { Dots } from "./Mark";
import { ErrorNote, Loading, Note } from "./Status";
import { Say } from "./Shell";
import { useTouch } from "../lib/touch";

/** The page to open after a sign-in: the one the address asked for, never the sign-in or join page itself. */
export function afterSignIn(to: string | null | undefined, hash: string = typeof location === "undefined" ? "" : location.hash): string {
  const own = (h: string): boolean => /^#?\/?(signin|join)(\/|\?|$)/.test(h);
  const pick = [to, hash].find((h): h is string => !!h && !own(h) && h !== "#" && h !== "");
  return pick ? (pick.startsWith("#") ? pick : `#${pick}`) : "#home";
}
/** Keep the sign-in and open the page that was asked for. */
function enter(token: string, to: string | null | undefined): void {
  keepToken(token);
  location.hash = afterSignIn(to);
  location.reload();
}
const browserName = (): string => {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
};

/** The page: the logo, the one heading, and what goes with it. */
function Page({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <main className="lk-base lk-signin signin" data-testid="sign-in">
      <Sprite />
      <Logo />
      {title ? <h1>{title}</h1> : <h1 className="lk-sr">Sign in to Loki Hub</h1>}
      {children}
    </main>
  );
}

/** The Hub did not answer: it is starting again. The page asks by itself and goes on when it answers. */
export function Restarting() {
  return <Page title="Loki Hub is restarting"><p className="lk-f2 lk-waiting" role="status"><Dots className="is-lit" /> This page comes back by itself.</p></Page>;
}

/** This person's role does not reach the page. role and org are what the Hub said of them (null when it said nothing). */
export function NoRights({ role = null, org = null, changed = false }: { role?: string | null; org?: string | null; changed?: boolean }) {
  if (changed) return (
    <Page title="Your access changed">
      <p className="lk-f2" role="status">Your role or the repositories you can open changed. Check the latest work before sending an answer or trying an action again.</p>
      <div className="lk-door-act">
        <Button kind="main" onClick={() => { history.replaceState(null, "", "#home"); location.reload(); }}>Reload my work</Button>
        <Button onClick={() => void signOut()}>Sign in as someone else</Button>
      </div>
    </Page>
  );
  return (
    <Page title="You cannot open this page">
      <p className="lk-f2">{role ? `Your role here is ${role}. Ask an admin of ${org || "this Hub"}.` : `Ask an admin of ${org || "this Hub"}.`}</p>
      <div className="lk-door-act"><Button kind="main" href="#work">Go to Work</Button><Button onClick={() => void signOut()}>Sign in as someone else</Button></div>
    </Page>
  );
}

/** The Hub's reason as a sentence of its own: a capital first, a full stop last. */
const sentence = (t: string): string => `${t[0]!.toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
const SSO_WHY: Record<string, string> = {
  sso_failed: "The company sign-in did not finish.",
  sso_old: "This sign-in took too long or was already used.",
  not_allowed: "This account is not allowed to open this Hub.",
};

/** The sign-in page. why: the state the Hub sent the person here for (#signin?why=), detail its plain words, to the page to open after. door: GET /auth/door (null while it is read). */
export function SignIn({ door, why = null, detail = null, to = null, refusal = null }: { door: Door | null; why?: string | null; detail?: string | null; to?: string | null; refusal?: string | null }) {
  if (why === "wrong_address") return <Page title="This Hub does not answer at this address"><p className="lk-f2">Use the address the person who runs it gave you.</p></Page>;
  if (why === "invite_used") return <Page title="This invite cannot be used"><p className="lk-f2">{refusal ? sentence(refusal) : "It was already used, taken back, or ended."} Ask {detail || "the person who sent it"} for a new one.</p></Page>;
  if (why && SSO_WHY[why]) {
    const again = `#signin${to ? `?to=${encodeURIComponent(to)}` : ""}`;
    return (
      <Page>
        <ErrorNote title="Company sign-in did not work" what={sentence(detail || SSO_WHY[why]!)} who="Ask an admin of this Hub." details={`${why}${detail ? `: ${detail}` : ""}`}
          action={<Button kind="main" href={again}>Try again</Button>} />
      </Page>
    );
  }
  if (!door) return <Page><Loading what="Reading the sign-in page" rows={2} /></Page>;
  if (why === "setup" || (door.setup && !door.here && door.company.length === 0)) return <Page title="This Hub is not set up yet"><p className="lk-f2">The person who installed it finishes set-up with the link the install printed. The link works for ten minutes; this prints a new one there:</p><p className="lk-line"><code className="lk-grow">loki dashboard link --setup</code><CopyButton text="loki dashboard link --setup" what="the command" /></p><OtherWays to="#setup" own={false} /></Page>;
  const note = why === "ended" ? <Note>Your sign-in ended. Sign in again to go back to where you were.</Note>
    : why === "link_used" ? <Note>This sign-in link was already used or is too old.</Note> : null;
  return door.here ? <Here door={door} to={to} note={note} /> : <Network door={door} to={to} note={note} />;
}

type Phase = { k: "idle" } | { k: "asking" } | { k: "unavailable" } | { k: "waiting"; ask: OpenAsk } | { k: "refused"; why: AskRefusal };

/** The Hub is on this computer: one button asks to open it in this browser, and the person answers on the computer. */
function Here({ door, to, note }: { door: Door; to: string | null; note: ReactNode }) {
  const [phase, setPhase] = useState<Phase>({ k: "idle" });
  const starting = useRef(false), cancelled = useRef<string | null>(null);
  const ask = phase.k === "waiting" ? phase.ask : null;
  const start = async (): Promise<void> => {
    if (starting.current) return;
    starting.current = true;
    setPhase({ k: "asking" });
    try {
      const r = await askToOpen("browser", browserName());
      setPhase("ask" in r ? { k: "waiting", ask: r.ask } : "refused" in r ? { k: "refused", why: r.refused } : { k: "unavailable" });
    } catch {
      setPhase({ k: "unavailable" });
    } finally { starting.current = false; }
  };
  useEffect(() => {
    if (!ask) return;
    let live = true, t: ReturnType<typeof setTimeout> | undefined;
    const look = async (): Promise<void> => {
      const r = await readAsk(ask.id, ask.secret);
      if (!live || cancelled.current === ask.id) return;
      if (r?.state === "allowed" && r.token) { enter(r.token, to); return; }
      if (Date.now() >= Date.parse(ask.expires_at)) { setPhase({ k: "unavailable" }); return; }
      if (r && r.state !== "waiting") { setPhase({ k: "refused", why: "other" }); return; }
      t = setTimeout(() => void look(), 1000);
    };
    t = setTimeout(() => void look(), 800);
    return () => { live = false; if (t) clearTimeout(t); };
  }, [ask?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const other = <OtherWays to={to} />;
  if (ask) {
    return (
      <Page title="Confirm on this computer">
        <p className="lk-f2">{ask.ways.includes("screen") ? "A window on this computer asks if this browser may open your Hub. Check that it shows this code, then press Allow." : "Open a browser where your Hub is already open and press Allow there."}</p>
        <p className="lk-pair" aria-label={`Code ${ask.code}`}>{ask.code}</p>
        <p className="lk-f2 lk-waiting" role="status"><Dots className="is-lit" /> Waiting for you to press Allow</p>
        <Button onClick={() => { cancelled.current = ask.id; void endAsk(ask.id, ask.secret); setPhase({ k: "idle" }); }}>Cancel</Button>
      </Page>
    );
  }
  if (phase.k === "unavailable") return (
    <Page title="The Hub could not confirm this request">
      <Note tone="bad">Check the connection to this Hub. You can also use an existing sign-in link.</Note>
      <Button kind="main" onClick={() => void start()}>Try again</Button>
      {other}
    </Page>
  );
  if (phase.k === "refused") {
    const w = phase.why;
    const words = w === "from_a_run" ? "This request came from inside a Loki run, so it was refused. Open the Hub in your own browser."
      : w === "not_this_machine" || w === "other_user" ? "This Hub can only be opened this way from its own computer, by the person who runs it."
      : w === "driven" ? "A program drives this browser, so the request was refused. Open the Hub in your own browser."
      : w === "ask_waiting" ? "Another browser on this computer is asking right now. Answer it first, then try again."
      : "The request was not allowed or ended. Nothing was changed.";
    return (
      <Page title="Not opened">
        <p className="lk-f2">{words}</p>
        {w === "from_a_run" || w === "driven" || w === "not_this_machine" || w === "other_user" ? null : <Button kind="main" onClick={() => void start()}>Try again</Button>}
        {other}
      </Page>
    );
  }
  return (
    <Page title="Open your Loki Hub">
      {note}
      <p className="lk-f2">This browser is not signed in to your Hub.</p>
      <AppLink />
      <Button kind="main" busy={phase.k === "asking"} onClick={() => void start()}>Open in this browser</Button>
      {door.company.length ? <CompanyButtons door={door} to={to} first={false} /> : null}
      {other}
    </Page>
  );
}

/** On a touch screen: an app on the home screen keeps its own sign-in, so it says how to get one. */
function AppLink() {
  return useTouch() ? <p className="lk-f2">A sign-in link opened in this app signs it in. You can also paste one under Other ways.</p> : null;
}

/** Under a fold: the token, and on the Hub's own computer (own) the command that opens it signed in. Never the only way. */
function OtherWays({ to, own = true }: { to: string | null; own?: boolean }) {
  const touch = useTouch();
  const [token, setToken] = useState(""), [bad, setBad] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const submit = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault();
    const t = token.trim();
    if (!t || busy) return;
    const link = /[#/]link\/([^/?#&\s]+)/.exec(t);
    if (link) { location.hash = `#link/${link[1]}`; return; }
    // the links of `loki dashboard share --phone` and `loki dashboard link`: opened on this Hub only, whatever address stands before them
    const opens = /\/open\/([^/?#&\s]+)/.exec(t);
    if (opens) { location.assign(`/open/${opens[1]}`); return; }
    setBusy(true); setBad(null);
    const ok = await tokenWorks(t);
    setBusy(false);
    if (ok === true) enter(t, to); else setBad(ok === "restarting" ? "The Hub did not answer. Try again in a moment." : "That token was not accepted.");
  };
  return (
    <details>
      <summary>Other ways</summary>
      <form onSubmit={(e) => void submit(e)}>
        <TextField kind="secret" label="Token" type="password" autoComplete="current-password" help={touch ? "Or paste a sign-in link." : undefined} value={token} error={bad ?? undefined} onChange={(e) => { setToken(e.target.value); setBad(null); }} />
        <Button type="submit" busy={busy}>Sign in</Button>
      </form>
      {own ? <p className="lk-f2"><Say text="Run `loki dashboard` in a terminal. It opens the Hub signed in." /></p> : null}
    </details>
  );
}

/** A company sign-in's address with the page to open after it. */
const landing = (url: string, to: string | null): string => `${url}${url.includes("?") ? "&" : "?"}to=${encodeURIComponent(afterSignIn(to))}`;
/** One button for each company sign-in; the first is the filled one unless something above it already is. */
function CompanyButtons({ door, to, first }: { door: Door; to: string | null; first: boolean }) {
  return <>{door.company.map((c, i) => <Button key={c.org} kind={first && i === 0 ? "main" : "quiet"} href={landing(c.url, to)}>Continue with {c.name}</Button>)}</>;
}

/** The Hub is on the network: company sign-in, a work e-mail address that finds one, and the invite link. */
function Network({ door, to, note }: { door: Door; to: string | null; note: ReactNode }) {
  const [email, setEmail] = useState(""), [discovery, setDiscovery] = useState<"none" | "unavailable" | null>(null), [busy, setBusy] = useState(false);
  const find = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault();
    const m = email.trim();
    if (!m || busy) return;
    setBusy(true); setDiscovery(null);
    const url = await discoverCompany(m);
    setBusy(false);
    if (url) location.assign(landing(url, to)); else setDiscovery(url === false ? "unavailable" : "none");
  };
  return (
    <Page title="Sign in to Loki Hub">
      {note}
      <CompanyButtons door={door} to={to} first />
      {typeof location !== "undefined" && location.host ? <p className="lk-f2 lk-long">Hub address: {location.host}</p> : null}
      {door.discover ? (
        <form onSubmit={(e) => void find(e)}>
          <TextField kind="email" label="Work email" type="email" autoComplete="email" value={email} error={discovery === "none" ? "No company sign-in is set up for that address. Ask for an invite." : undefined} onChange={(e) => { setEmail(e.target.value); setDiscovery(null); }} />
          {discovery === "unavailable" ? <Note tone="bad">Company sign-in could not be looked up. Check your connection and try again, or use an existing sign-in link.</Note> : null}
          <Button kind={door.company.length ? "quiet" : "main"} type="submit" busy={busy}>Continue</Button>
        </form>
      ) : null}
      <p className="lk-f2">Have an invite? Open the link you were sent.</p>
      <AppLink />
      <OtherWays to={to} own={false} />
    </Page>
  );
}

/** #join/<token>: the page of an invite. A name and an e-mail address make the person's sign-in. */
export function Join({ token }: { token: string }) {
  const [info, setInfo] = useState<InviteInfo | "restarting" | null | undefined>(undefined);
  const [name, setName] = useState(""), [email, setEmail] = useState(""), [said, setSaid] = useState<string | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true, next: ReturnType<typeof setTimeout> | undefined;
    // a Hub that is restarting is asked again, as that page says
    const read = (): void => void getInviteInfo(token).then((i) => { if (!live) return; setInfo(i); if (i === "restarting") next = setTimeout(read, 2000); });
    read();
    return () => { live = false; clearTimeout(next); };
  }, [token]);
  if (info === undefined) return <Page><Loading what="Reading the invite" rows={2} /></Page>;
  if (info === "restarting") return <Restarting />;
  if (!info || info.state !== "open") return <SignIn door={null} why="invite_used" detail={info?.by ?? null} refusal={info?.state === "ended" ? info.error ?? null : null} />;
  const join = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault();
    if (!name.trim() || !email.trim()) { setSaid("Say your name and your email address."); return; }
    setBusy(true); setSaid(null);
    const r = await joinWithInvite(token, name.trim(), email.trim());
    setBusy(false);
    if ("token" in r) enter(r.token, "#home"); else setSaid(r.error);
  };
  return (
    <Page title={`Join ${info.org_name || info.org} on Loki Hub`}>
      <p className="lk-f2">You are invited as {info.role}.</p>
      <form onSubmit={(e) => void join(e)}>
        <TextField kind="name" label="Your name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        <TextField kind="email" label="Your email address" type="email" autoComplete="email" value={email} error={said ?? undefined} onChange={(e) => setEmail(e.target.value)} />
        <Button kind="main" type="submit" busy={busy}>Join</Button>
      </form>
    </Page>
  );
}

/** #link/<token>: the page of a sign-in link. Nothing is spent until the button is pressed. */
export function LinkIn({ token }: { token: string }) {
  const [said, setSaid] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const go = async (): Promise<void> => {
    setBusy(true); setSaid(null);
    const r = await signInWithLink(token);
    setBusy(false);
    if ("token" in r) enter(r.token, "#home"); else setSaid(r.error);
  };
  return (
    <Page title="Sign in to Loki Hub">
      <p className="lk-f2">This link signs this browser in, once.</p>
      {said ? <Note tone="bad">{said}</Note> : null}
      <Button kind="main" busy={busy} onClick={() => void go()}>Sign in</Button>
    </Page>
  );
}

/** In every signed-in tab of the owner: a browser on this computer asks to open the Hub. The code must match the one that browser shows. Closing the question is not allowing. */
export function AllowBrowser({ ask, onAnswer }: { ask: PendingAsk; onAnswer: (id: string, allow: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), done = useRef(false);
  const answer = (allow: boolean): void => { if (done.current) return; done.current = true; setBusy(true); setFailed(false); void onAnswer(ask.id, allow).catch(() => { done.current = false; setBusy(false); setFailed(true); }); };
  return (
    <Dialog title="Allow another browser?" slim onClose={() => answer(false)}
      foot={<><Button disabled={busy} onClick={() => answer(false)}>Do not allow</Button><Button kind="main" busy={busy} onClick={() => answer(true)}>Allow</Button></>}>
      <p className="lk-long">{ask.program} on this computer is requesting a Hub owner browser session. Allow only if you started the request and that browser shows this code: <strong className="lk-pair lk-inline">{ask.code}</strong>.</p>
      {failed ? <Note tone="bad">The Hub did not confirm your answer. Check the requesting browser before trying again.</Note> : null}
    </Dialog>
  );
}

/** #connect/<code>: a program on a computer asks to use this Hub as the signed-in person. The code must match the one in its terminal. */
export function ConnectComputer({ code, asks, ready, denied = false, onAnswer }: { code: string; asks: PendingAsk[]; ready: boolean; denied?: boolean; onAnswer: (id: string, allow: boolean, code?: string) => Promise<void> }) {
  const ask = asks.find((a) => a.kind === "computer" && a.code.toUpperCase() === code.toUpperCase());
  const [done, setDone] = useState<"yes" | "no" | null>(null), [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null);
  const answer = async (allow: boolean): Promise<void> => {
    if (!ask) return;
    setBusy(true); setFailed(null);
    try { await onAnswer(ask.id, allow, ask.code); setDone(allow ? "yes" : "no"); } catch (e) { setFailed((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="lk-scroll"><div className="lk-pad"><div className="lk-read lk-sect">
      {done === "yes" ? <><h1 className="lk-say">Connected.</h1><p className="lk-f2">You can close this tab.</p></>
        : done === "no" ? <><h1 className="lk-say">Not connected.</h1><p className="lk-f2">Nothing was changed. You can close this tab.</p></>
        : ask ? (
          <>
            <h1 className="lk-say">Connect this computer?</h1>
            <p className="lk-long">{ask.name || ask.program} is requesting a session with your current Hub access. Connect only if you started the request and its terminal shows this code: <strong className="lk-pair lk-inline">{ask.code}</strong>.</p>
            {failed ? <Note tone="bad">{failed}</Note> : null}
            <div className="lk-door-act"><Button kind="main" busy={busy} onClick={() => void answer(true)}>Connect</Button><Button disabled={busy} onClick={() => void answer(false)}>Do not connect</Button></div>
          </>
        )
        : denied ? <><h1 className="lk-say">This sign-in cannot connect a computer</h1><p className="lk-f2">Sign out, then sign in with your company sign-in or a sign-in link.</p></>
        : ready ? <><h1 className="lk-say">This request is gone</h1><p className="lk-f2">It was answered or it ended. Start it again from the computer that asked.</p></>
        : <Loading what="Looking for the request" rows={2} />}
    </div></div></div>
  );
}
