// Settings: a list of five pages on the left and the chosen page beside it; on a phone the same list is a row of tabs. This Hub (version, Restart and Stop in a menu, on the
// network, browsers signed in, connect a computer, the providers on this machine, who steps in, where settings come from, sign out), Connections (with Runners), People
// (with Access), the Audit log and What is real today. #settings/runners and #settings/access open their page scrolled to that part. Each repository's project
// knowledge is on its own page.
import { byName } from "../lib/wide";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { dropToken, get, getHealth, getProviders, getService, HttpError, restartService, sendJson, signOut, stopService, type ProviderRow, type ServiceInfo, type WhoAmI } from "../api";
import { releaseLine, mayAdminister, plainScope, restartsLine, serviceText, SERVICE_HINT, type ServicePhase } from "../lib/model";
import { actionFailure, outcomeUnknown } from "../lib/data";
import { healthRows, type HubFact } from "../lib/hubHealth";
import { href, setQuery, useRoute, withQuery, type SettingsPart, type SettingsTab } from "../lib/router";
import { Connect, ConnectNotAllowed } from "./Connect";
import { Button, ConfirmDialog, Fold, MenuButton, PageHead, SidePanel, Switch, Tabs, TextField, type TabItem, CopyButton } from "./Controls";
import { Empty, ErrorNote, FactList, Loading, NotAllowed, Note, Tag, Time, Unread } from "./Status";
import { Icon } from "./Icon";
import { Access, AuditLog, InviteHere, PeopleLimits, useRead } from "./Org";
import { getPools } from "../lib/teams";
import { Real } from "./Real";
import { Runners } from "./Runners";
import { StandIns } from "./StandIns";
import { DataTable, usePhone, type Column } from "./Table";
import { useDo } from "./Admin";
import { getSwitches, setSwitch, setUp, undoSetUp, type Profile, type SwitchesAnswer, type SwitchView } from "../lib/switches";
import { PARTS } from "../lib/switches";
import { ChatDoor } from "./ChatDoor";
import { ModelLevels } from "./ModelLevels";
import { ToolDoor } from "./ToolDoor";
import { SignalDoor } from "./Proposals";
import { A2aDoor } from "./A2aDoor";
import { NumberDoor } from "./Moved";
import { EventsOut, OwnSteps } from "./EventsOut";
import { Notices } from "./Notices";
import { Backup } from "./Backup";
import { StateWord, type Weight } from "./LabelWord";
import type { DoctorCheck } from "../lib/pages";

/** What starts the Hub after a restart of the computer; an older Hub sends nothing and nothing is said. */
export function atLoginLine(at: ServiceInfo["at_login"]): ReactNode {
  if (at === undefined) return null;
  if (at === "service") return "Starts with this computer and starts again when it stops.";
  if (at === "helper") return "Starts again after you sign in to this computer.";
  return <>Nothing starts the Hub after a restart of this computer. Run <code>loki control unattended install</code> once in a terminal; until then work goes on when you next run a loki command.</>;
}

/** The service's facts, pure: what a person wants first (version, since when), then the process ids under Details. */
export function ServiceFacts({ info }: { info: ServiceInfo }) {
  const line = restartsLine(info.restarts), newer = releaseLine(info), atLogin = atLoginLine(info.at_login);
  const health = healthRows(info as ServiceInfo & { health?: HubFact[] | null }); // an older Hub sends none
  return (
    <>
      {newer ? <Note tone="warn" icon="alert">{newer}. Copy the database first with <code>loki control backup &lt;file&gt;</code> (a Hub on Postgres is copied with Postgres's own tools). To update, run <code>npm i -g loki-mode</code> (or <code>bun install -g loki-mode</code>), then restart this Hub.</Note> : null}
      {health.length ? <><p className="lk-f2">Health, problems first</p><FactList rail items={health} /></> : null}
      <FactList rail items={[
        ["Version", `${info.version === "unknown" ? "Not known, because this Hub was not started by the loki command" : info.version}${info.installed_version !== "unknown" && info.installed_version !== info.version ? ` (installed: ${info.installed_version})` : ""}`],
        ["Running since", info.started_at ? <Fragment key="t"><Time at={info.started_at} />{info.updated_from && info.updated_from !== info.version ? `, updated from ${info.updated_from} to ${info.version}` : null}</Fragment> : "Not known"],
        ["Address", typeof location === "undefined" ? "" : location.origin],
        ["Restarts", line],
      ]} />
      {atLogin ? <p className="lk-f2">{atLogin}</p> : null}
      <details><summary>Details</summary><FactList rail items={[["Process", `pid ${info.pid}${info.keeper_pid ? `, kept up by pid ${info.keeper_pid}` : ""}`]]} />
        {info.restarts.length ? <><p className="lk-f2">Restart history, newest first</p><ul>{[...info.restarts].reverse().map((r, i) => <li key={`${r.at} ${i}`}><Time at={r.at} />, {r.requested ? "requested" : r.signal ? `signal ${r.signal}` : `exit ${r.exit}`}</li>)}</ul></> : <p className="lk-f2">No restart is recorded.</p>}
      </details>
    </>
  );
}

/** The state of a provider in a few words; one that only builds inside a container says that. The server sees only a key in its own environment, so it says only that no key was seen. */
export const providerState = (p: ProviderRow): { word: string; weight?: Weight } => (!p.installed && !p.in_image ? { word: "Not installed", weight: "quiet" } : p.in_image ? { word: "In a container" } : p.auth_present ? { word: "Ready" } : { word: "No key seen", weight: "look" });

/** The providers on this machine, pure; null rows: still being read (asking each command its version takes seconds). */
export function ProvidersTable({ rows, open = null, onPeek = () => {} }: { rows: ProviderRow[] | null; open?: string | null; onPeek?: (r: ProviderRow) => void }) {
  const cols: Column<ProviderRow>[] = [
    { key: "id", label: "Provider", cell: (p) => <b className="lk-name">{p.id}</b> },
    { key: "state", label: "State", w: 180, cell: (p) => { const s = providerState(p); return <StateWord word={s.word} weight={s.weight} />; } },
    { key: "version", label: "Version", w: 130, cell: (p) => p.version ?? <span className="lk-f3">Not known</span> },
  ];
  const list = (rows ?? []).filter((p) => p.id !== "loki");
  return <DataTable label="AI providers" columns={cols} rows={list} rowId={(p) => p.id} loading={rows === null} openId={open} onPeek={onPeek} flush
    summary={(p) => ({ title: p.id, facts: p.version ?? "no version", right: <StateWord {...providerState(p)} /> })}
    empty={<Empty small title="No provider was found">Install a model command on the machine that runs this Hub.</Empty>} />;
}

/** The service block. Restart: the service exits and its wrapper starts a new one on the same port; this page polls /health every 500 ms for up
 *  to 30 s until the PID differs. Stop asks once more before it stops. A service not started by loki cannot restart itself: Restart is disabled. */
function Dashboard({ tick }: { tick: number }) {
  const [info, setInfo] = useState<ServiceInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [phase, setPhase] = useState<ServicePhase>("idle");
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState("");
  const alive = useRef(true);
  const load = (): Promise<void> => getService().then((s) => { if (alive.current) { setInfo(s); setErr(null); } }).catch((e: Error) => { if (alive.current) setErr(e.message); });
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const restart = async (): Promise<void> => {
    if (!info) return;
    setPhase("restarting"); setMsg(serviceText("restarting"));
    try { await restartService(); } catch (e) {
      if (!outcomeUnknown(e)) { setPhase("error"); setMsg(serviceText("error", { error: (e as Error).message })); return; }
      setMsg(actionFailure(e)); // the reply was lost: watch for the new process, do not ask again
    }
    const was = info.pid;
    for (const until = Date.now() + 30_000; Date.now() < until && alive.current;) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const h = await getHealth();
        if (typeof h.pid === "number" && h.pid !== was) {
          const s = await getService().catch(() => null);
          if (!alive.current) return;
          if (s) setInfo(s);
          setPhase("back"); setMsg(serviceText("back", { version: s?.version ?? h.version, since: s?.started_at ?? null }));
          return;
        }
      } catch { /* not back yet */ }
    }
    if (alive.current) { setPhase("timeout"); setMsg(serviceText("timeout")); }
  };
  const stop = async (): Promise<void> => {
    setConfirm(false); setPhase("stopping"); setMsg(serviceText("stopping"));
    try { await stopService(); setPhase("stopped"); setMsg(serviceText("stopped")); } catch (e) { setPhase("error"); setMsg(outcomeUnknown(e) ? actionFailure(e) : serviceText("error", { error: (e as Error).message })); }
  };
  const busy = phase === "restarting" || phase === "stopping" || phase === "stopped";
  const more = info ? <MenuButton ariaLabel="More actions for this Hub" items={[{ label: "Restart", icon: "run", harm: true, disabled: busy || !info.supervised, hint: SERVICE_HINT, onSelect: () => void restart() }, { label: "Stop", icon: "stop", harm: true, disabled: busy || !info.supervised, onSelect: () => setConfirm(true) }]} /> : null;
  return (
    <>
      <PageHead title="This Hub" actions={more} />
      {err ? <ErrorNote what="This Hub's version could not be read." who={plainScope(err)} action={<Button onClick={() => void load()}>Try again</Button>} details={err} />
        : info === null ? <Loading what="Reading this Hub's version" rows={2} />
        : (
          <>
            <div className="lk-field"><ServiceFacts info={info} /></div>
            {!info.supervised ? <NotAllowed>{serviceText("unsupervised")}</NotAllowed> : null}
            {msg ? <Note tone={phase === "error" || phase === "timeout" ? "bad" : phase === "back" ? "ok" : "warn"}>{msg}</Note> : null}
          </>
        )}
      {confirm ? <ConfirmDialog title="Stop this Hub?" say="It stays down until the next loki start or loki dashboard. Runs keep going." verb="Stop it" onClose={() => setConfirm(false)} onConfirm={() => void stop()} /> : null}
    </>
  );
}

const CHECK_WORD: Record<DoctorCheck["status"], { word: string; weight?: Weight }> = { pass: { word: "Passes" }, warn: { word: "Warning", weight: "look" }, fail: { word: "Fails", weight: "look" } };
/** Every check of `loki doctor` on the machine that serves this Hub. The route is the owner's alone; the server keeps one answer for a minute, so it says when it was checked. */
function ThisMachine() {
  const r = useRead(() => get<{ checks: DoctorCheck[]; checked_at?: string }>("/v1/doctor"), []);
  return (
    <section className="lk-sect" aria-label="This machine">
      <h2>This machine</h2>
      {r.err ? <Unread what="The checks of this machine could not be read." details={r.err.message} retry={r.again} />
        : !r.data ? <Loading what="Checking this machine" rows={3} />
        : <>
          <p className="lk-f2">{r.data.checked_at ? <>Checked <Time at={r.data.checked_at} />.</> : null} <Button small aria-label="Read the checks of this machine again" onClick={r.again}>Read again</Button></p>
          <ul aria-label="Checks of this machine" className="lk-picks">
            {r.data.checks.map((c) => (
              <li key={c.name}>
                <p className="lk-line"><b className="lk-name lk-grow">{c.name}</b><StateWord {...CHECK_WORD[c.status]} /></p>
                <p className="lk-f2 lk-long">{c.detail}</p>
                {!c.do ? null : c.command ? <p className="lk-line"><span>Fix:</span><code className="lk-grow lk-long">{c.do}</code><CopyButton small text={c.do} what={`the fix for ${c.name}`} /></p> : <p className="lk-long">Fix: {c.do}</p>}
              </li>
            ))}
          </ul>
        </>}
    </section>
  );
}

/** This browser forgets its sign-in, then the page reads again and shows the sign-in page. */
const forget = (): void => { dropToken(); setTimeout(() => location.reload(), 600); };

/** Who this browser is signed in as, in one sentence: the address or name they came in with, never the token's own label. */
const personOf = (who: WhoAmI | null): string => {
  const name = who?.user || who?.actor?.replace(/^[a-z]+:/, "").replace(/@[^@.]+$/, "");
  const identity = name ? `Signed in as ${name}` : who?.kind === "owner" ? "Signed in as Hub owner" : "Signed in";
  return `${identity}${who?.org ? ` in ${who.org}` : ""}${who?.role ? ` with the ${who.role} role` : ""}.`;
};

/** Signs this browser out: the sign-in it holds stops working (DELETE /v1/sessions/<id>). Drawn only for a person's sign-in; the Hub's owner ends sessions in Browsers signed in. */
function SignOut({ who }: { who: WhoAmI | null }) {
  const [busy, setBusy] = useState(false);
  if (!who || who.kind === "owner") return null;
  return (
    <section className="lk-sect" aria-label="Sign out">
      <h2>Sign out</h2>
      <p className="lk-f2">{personOf(who)} Signing out stops this sign-in from working in this browser.</p>
      <div><Button busy={busy} onClick={() => { setBusy(true); void signOut(); }}>Sign out</Button></div>
    </section>
  );
}

// ---- On the network ----
export interface Share { on: boolean; /** why nothing answers on the network although the switch is on */ problem?: string | null; port: number; addresses: { url: string; kind: "ip" | "name" }[]; names: string[]; encrypted: boolean; /** this computer made the certificate */ made_here?: boolean; cert: { subject: string; ends_at: string } | null; sign_in: "invite" | "company"; public_url: string | null; away?: Away }
export interface Away { through: string | null; url: string | null; since: string | null; state: "unset" | "on" | "waiting" | "stopped" }
export interface NetworkViewProps { share: Share; busy: boolean; restarting: boolean; onSwitch: (on: boolean) => void; onCert: (c: { cert_file: string; key_file: string } | null) => void; onNames: (names: string[]) => void; onInvite: () => void; /** opens the Hub to a phone over https and makes its link */ onPhone?: () => void; phone?: PhoneLink | null; onAwayLink?: () => void; awayLink?: { url: string; link: string } | null; /** when this browser signed in */ signedAt?: string | null }
export interface PhoneLink { url: string; link: string; others: string[]; made_here: boolean; fingerprint: string | null; away?: { url: string; link: string } }
const AWAY_COMMAND = "loki dashboard share --away --through '<your carrier command with {port}>'";
/** The card "On the network": one switch, and when it is on each address to give out, what the connection is, how people sign in and the two folds. */
export function NetworkView({ share, busy, restarting, onSwitch, onCert, onNames, onInvite, onPhone, phone, onAwayLink, awayLink, signedAt }: NetworkViewProps) {
  const away = share.away;
  const [cert, setCert] = useState(false), [names, setNames] = useState(false);
  const [files, setFiles] = useState({ cert_file: "", key_file: "" }), [typed, setTyped] = useState(share.names.join(", "));
  if (restarting) return <section className="lk-sect" aria-label="On the network"><h2>On the network</h2><Loading what="Loki Hub is restarting" rows={2} /><p className="lk-f2">Loki Hub is restarting. This page reads again when it answers.</p></section>;
  return (
    <section className="lk-sect" aria-label="On the network"><h2>On the network</h2>
      <p className="lk-line"><Switch label="Let people on my network open this Hub" checked={share.on} disabled={busy} onChange={onSwitch} /><span>Let people on my network open this Hub</span></p>
      {onPhone ? <div><Button busy={busy} onClick={onPhone}>Use it on my phone</Button></div> : null}
      {phone ? (
        <div className="lk-part">
          <p>Open this link on the phone, on the same network. It works once, for ten minutes, and signs the phone in as the owner of this Hub.</p>
          <p className="lk-line"><code className="lk-grow lk-long">{phone.link}</code><CopyButton text={phone.link} what="the phone link" /></p>
          {phone.made_here ? <p className="lk-f2">The phone warns once, because this computer made the certificate itself. iPhone: Show Details, then visit this website. Android: Advanced, then Proceed.</p> : null}
          {phone.fingerprint ? <p className="lk-f2" style={{ overflowWrap: "anywhere" }}>SHA-256 fingerprint of the certificate: {phone.fingerprint}</p> : null}
        </div>
      ) : null}
      {away ? (
        <div className="lk-part">
          <h3>Away from home</h3>
          {away.state === "on" ? <p className="lk-long">On at {away.url}{away.since ? <> since <Time at={away.since} /></> : null}.</p>
            : <p>{away.state === "unset" ? "Not set. This Hub cannot be opened from outside your network this way." : away.state === "waiting" ? "Waiting for the carrier to print its address." : "The carrier stopped. Run the command again on this computer, or restart this Hub."}</p>}
          {away.state === "unset" ? <p className="lk-line"><code className="lk-grow lk-long">{AWAY_COMMAND}</code><CopyButton text={AWAY_COMMAND} what="the away command" /></p> : null}
          {away.state === "on" && signedAt && away.since && away.since > signedAt ? <Note tone="warn" icon="alert">The address changed since this phone signed in: open the new link once.</Note> : null}
          {away.state === "on" && onAwayLink ? <div><Button busy={busy} onClick={onAwayLink}>Get the away link</Button></div> : null}
          {away.state === "on" && awayLink ? <p className="lk-line"><code className="lk-grow lk-long">{awayLink.link}</code><CopyButton text={awayLink.link} what="the away link" /></p> : null}
        </div>
      ) : null}
      {!share.on ? <p className="lk-f2">Only this computer can open this Hub.</p> : (
        <>
          {share.problem ? <ErrorNote title="This Hub does not answer on the network" what={share.problem} who="The switch is on, but other computers cannot open this Hub. Fix it, then switch it off and on again. This computer is not affected." /> : null}
          {share.addresses.map((a) => <p key={a.url} className="lk-line"><code className="lk-grow lk-long lk-cut">{a.url}</code><CopyButton text={a.url} what={`the address ${a.url}`} /></p>)}
          {share.problem ? null : share.encrypted ? <Note tone="ok" icon="lock">{share.made_here ? "The connection is encrypted with a certificate this computer made. A browser on another device warns once." : "The connection is encrypted with your certificate."}</Note>
            : <Note tone="warn" icon="alert">Anyone who can reach this computer on the network sees the sign-in page. They need an invite or your company sign-in to get in. The connection is not encrypted.</Note>}
          <p className="lk-f2">People sign in with: {share.sign_in === "company" ? "Company sign-in" : "Invite links"}.{share.sign_in === "company" ? null : <> <a href={href.settings("access")}>Set up a company sign-in</a></>}</p>
          <div className="lk-acts"><Button icon="plus" onClick={onInvite}>Invite people</Button></div>
          <Fold label="Add a certificate" open={cert} onToggle={() => setCert(!cert)} />
          {cert ? (
            <div className="lk-part">
              {share.cert ? <p className="lk-f2">In use: {share.cert.subject}, ends <Time at={share.cert.ends_at} ago={false} />.</p> : null}
              <TextField kind="code" label="Certificate file" value={files.cert_file} autoComplete="off" spellCheck={false} onChange={(e) => setFiles({ ...files, cert_file: e.target.value })} placeholder="/etc/loki/hub.crt" help="The path on this computer." />
              <TextField kind="code" label="Key file" value={files.key_file} autoComplete="off" spellCheck={false} onChange={(e) => setFiles({ ...files, key_file: e.target.value })} placeholder="/etc/loki/hub.key" />
              <div className="lk-acts"><Button kind="main" busy={busy} disabled={!files.cert_file.trim() || !files.key_file.trim()} onClick={() => onCert({ cert_file: files.cert_file.trim(), key_file: files.key_file.trim() })}>Use this certificate</Button>{share.cert ? <Button busy={busy} onClick={() => onCert(null)}>Stop using it</Button> : null}</div>
            </div>
          ) : null}
          <Fold label="Other names for this Hub" open={names} onToggle={() => setNames(!names)} />
          {names ? (
            <div className="lk-part">
              <TextField kind="code" label="Names" value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} placeholder="loki.example.com" help="Names people type to reach this Hub. Separate with commas." />
              <div><Button busy={busy} onClick={() => onNames(typed.split(/[\s,]+/).map((n) => n.trim()).filter(Boolean))}>Save names</Button></div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The card, loaded. Only the owner at the Hub's own computer may change it; the server refuses everybody else and the card then says so. After the switch the Hub restarts: this reads again every second until it answers. */
function Network({ share: s, onShare, owner }: { share: ReturnType<typeof useRead<Share>>; onShare: (v: Share) => void; owner: boolean }) {
  const [restarting, setRestarting] = useState(false), [inviting, setInviting] = useState(false), [phone, setPhone] = useState<PhoneLink | null>(null), alive = useRef(true);
  const [awayLink, setAwayLink] = useState<{ url: string; link: string } | null>(null);
  const sessions = useRead(() => (owner ? get<{ sessions: SessionRow[] }>("/v1/sessions") : Promise.resolve(null)), [owner]);
  const { busy, run } = useDo();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  if (!owner) return <section className="lk-sect" aria-label="On the network"><h2>On the network</h2><NotAllowed>Only the person who runs this Hub can change this, on its own computer.</NotAllowed></section>;
  if (s.err && s.err.status !== 403 && !ownComputer()) return <section className="lk-sect" aria-label="On the network"><h2>On the network</h2><p className="lk-f2">This Hub runs on a server. The address people open it on is set where it is installed.</p></section>;
  if (s.err) return s.err.status === 401 || s.err.status === 403 || s.err.status === 404 ? <section className="lk-sect" aria-label="On the network"><h2>On the network</h2><NotAllowed>Only the person who runs this Hub can change this, on its own computer.</NotAllowed></section>
    : <section className="lk-sect"><ErrorNote what="This Hub's network settings could not be read." who={plainScope(s.err.message ?? "")} action={<Button onClick={s.again}>Try again</Button>} details={s.err.message} /></section>;
  if (!s.data) return <section className="lk-sect"><Loading what="Reading the network settings" rows={2} /></section>;
  const put = (body: Record<string, unknown>, said: string, then?: () => Promise<void>): void => void run(async () => {
    setPhone(null);
    const r = await sendJson<{ ok: boolean; restarting: boolean }>("PUT", "/v1/share", body);
    if (r.restarting) {
      setRestarting(true);
      await pause(800);
      while (alive.current) { try { onShare(await get<Share>("/v1/share")); break; } catch { await pause(1000); } }
      if (alive.current) setRestarting(false);
    } else onShare(await get<Share>("/v1/share"));
    await then?.();
    return said;
  });
  return <>
    <NetworkView share={s.data} busy={busy} restarting={restarting}
      onSwitch={(on) => put({ on }, on ? "This Hub can be opened from your network." : "Only this computer can open this Hub now.")}
      onCert={(cert) => put({ cert }, cert ? "This Hub uses your certificate." : "The certificate is not used any more.")}
      onNames={(names) => put({ names }, "The names are saved.")} onInvite={() => setInviting(true)} phone={phone}
      awayLink={awayLink} signedAt={sessions.data?.sessions.find((x) => x.current)?.created_at ?? null}
      onAwayLink={() => void run(async () => { setAwayLink((await sendJson<PhoneLink>("POST", "/v1/share/link", {})).away ?? null); return "The away link is ready."; })}
      onPhone={() => put({ on: true, phone: true }, "The link for the phone is ready.", async () => setPhone(await sendJson<PhoneLink>("POST", "/v1/share/link", {})))} />
    {inviting ? <InviteHere onClose={() => setInviting(false)} /> : null}
  </>;
}

// ---- Browsers signed in ----
export interface SessionRow { id: string; kind: "browser" | "sign_in" | "computer"; label: string; how: string; created_at: string; last_used_at: string | null; current: boolean }
const HOW: Record<string, string> = { link: "Opened by loki dashboard", allowed_tab: "Allowed from another browser", allowed_screen: "Allowed on this computer", moved: "Signed in before", phone: "A link for a phone", invite: "Invite link", company: "Company sign-in", setup: "First set-up", computer: "Connected with a code" };
export const howText = (how: string): string => HOW[how] ?? (how ? `${how[0]!.toUpperCase()}${how.slice(1).replace(/_/g, " ")}` : "Not known");
export interface SessionsViewProps {
  /** a person's own sign-ins, not every one of the Hub */ mine?: boolean; rows: SessionRow[] | null; busy: boolean; confirm: boolean; onOut: (s: SessionRow) => void; onAll: () => void; onConfirm: (open: boolean) => void }
/** The card "Browsers signed in": every place that holds a sign-in, Sign out for each, and Sign out everywhere behind a question. */
export function SessionsView({ mine = false, rows, busy, confirm, onOut, onAll, onConfirm }: SessionsViewProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const session = rows?.find((s) => s.id === selected);
  const labelOf = (s: SessionRow): string => `End session for ${s.label}${s.current ? ", this browser" : `, created ${s.created_at}`}`;
  const cols: Column<SessionRow>[] = [
    { key: "label", label: "Session", cell: (s) => <span className="lk-line"><b className="lk-name lk-long">{s.label}</b>{s.current ? <Tag>This browser</Tag> : null}</span> },
    { key: "how", label: "Signed in", w: 230, cell: (s) => howText(s.how) },
    { key: "created", label: "Created", from: 1280, w: 120, cell: (s) => <Time at={s.created_at} ago={false} /> },
    { key: "last", label: "Last used", w: 120, cell: (s) => (s.last_used_at ? <Time at={s.last_used_at} /> : <span className="lk-f3">Not used yet</span>) },
    { key: "do", label: "", w: 120, num: true, cell: (s) => <Button small disabled={busy} aria-label={labelOf(s)} onClick={() => setSelected(s.id)}>End session</Button> },
  ];
  return (
    <section className="lk-sect" aria-label="Browsers signed in"><h2>{mine ? "Your signed-in browsers and computers" : "Hub owner browser sessions"}</h2>
      <p className="lk-f2">{mine ? "These sessions belong to your account in this organisation." : "These sessions were granted owner access to this Hub."}</p>
      <DataTable label={mine ? "Your sessions" : "Hub owner browser sessions"} columns={cols} rows={rows ?? []} rowId={(s) => s.id} loading={rows === null} flush
        summary={(s) => ({ title: `${s.label}${s.current ? " (this browser)" : ""}`, facts: howText(s.how), right: <Button small disabled={busy} aria-label={labelOf(s)} onClick={() => setSelected(s.id)}>End session</Button> })}
        empty={<Empty small title="No browser is signed in">A browser shows up here once it signs in.</Empty>} />
      {rows && rows.length ? <div><Button kind="harm" disabled={busy} onClick={() => onConfirm(true)}>{mine ? "End all my sessions" : "End all owner browser sessions"}</Button></div> : null}
      {session ? <ConfirmDialog key={session.id} title={`End session for ${session.label}?`} say={session.current ? "This browser loses access now. You will need to sign in again." : `${howText(session.how)}. Created ${session.created_at}. This session loses access now and must sign in again.`} verb="End session" busy={busy} onClose={() => setSelected(null)} onConfirm={() => { onOut(session); setSelected(null); }} /> : null}
      {confirm ? <ConfirmDialog title={mine ? "End all your sessions?" : "End all owner browser sessions?"} say={mine ? "Ends all browser and connected-computer sessions for your account in this organisation. To return, use company sign-in or ask an administrator for a link." : "Revokes every Hub owner browser session. To return as the owner, run loki dashboard on the Hub's computer."} verb="End all sessions" busy={busy} onClose={() => onConfirm(false)} onConfirm={onAll} /> : null}
    </section>
  );
}
function Sessions({ mine = false }: { mine?: boolean }) {
  const r = useRead(() => get<{ sessions: SessionRow[] }>("/v1/sessions").then((x) => x.sessions), []);
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useDo();
  if (r.err) return <section className="lk-sect"><ErrorNote what="The list of signed in browsers could not be read." who={plainScope(r.err.message ?? "")} action={<Button onClick={r.again}>Try again</Button>} details={r.err.message} /></section>;
  return <SessionsView mine={mine} rows={r.data} busy={busy} confirm={confirm} onConfirm={setConfirm}
    onOut={(s) => void run(async () => { await sendJson("DELETE", `/v1/sessions/${encodeURIComponent(s.id)}`, {}); if (s.current) forget(); else r.again(); return s.current ? "Signed out." : `${s.label} is signed out.`; })}
    onAll={() => void run(async () => { await sendJson("DELETE", "/v1/sessions", {}); setConfirm(false); forget(); return "Signed out everywhere."; })} />;
}

// ---- Connect a computer ----
/** The command for another computer: where this Hub can be reached, and a Copy button. Without the network switch the other computer cannot reach it, and the card says so. */
export function ConnectComputer({ address, reachable }: { address: string; reachable: boolean }) {
  const cmd = `loki dashboard connect ${address}`;
  return (
    <section className="lk-sect" aria-label="Connect a computer"><h2>Connect a computer</h2>
      {reachable ? <>
        <p className="lk-f2">On the other computer run:</p>
        <p className="lk-line"><code className="lk-grow lk-long lk-cut">{cmd}</code><CopyButton text={cmd} what="the command" /></p>
      </> : <p className="lk-f2">Another computer cannot reach this Hub yet. Switch on "Let people on my network open this Hub" above, and the command to run there shows here.</p>}
    </section>
  );
}

// ---- Where settings come from ----
export interface SettingsFrom { errors?: string[]; sources?: { key: string; from: "loki.yaml" | "environment" | "default"; set_by_repo: boolean; env?: string }[]; host_only?: string[] }
type SourceRow = NonNullable<SettingsFrom["sources"]>[number];

/** One answer per setting of loki.yaml, for the folder this Hub runs in. Set ones show; the ones at their default are folded. */
export function WhereSettingsView({ a, open, onToggle }: { a: SettingsFrom; open: boolean; onToggle: () => void }) {
  const sources = a.sources ?? [], hostOnly = a.host_only ?? [];
  const set = sources.filter((r) => r.from !== "default"), rest = sources.filter((r) => r.from === "default");
  const cols: Column<SourceRow>[] = [
    { key: "key", label: "Setting", cell: (r) => <span className="lk-long">{r.key}</span> },
    { key: "from", label: "Comes from", w: 320, cell: (r) => <span className="lk-long">{r.from === "environment" ? `This Hub's environment (${r.env})${r.set_by_repo ? ", over loki.yaml" : ""}` : r.from === "default" ? "Default" : "loki.yaml"}</span> },
    { key: "pr", label: "Pull request", w: 200, cell: (r) => (hostOnly.includes(r.key) ? "Cannot set it" : "") },
  ];
  return (
    <section className="lk-sect" aria-label="Where settings come from">
      <h2>Where settings come from</h2>
      <p className="lk-f2">For the folder this Hub runs in.{hostOnly.length ? ` A pull request cannot set: ${hostOnly.join(", ")}.` : ""}</p>
      {sources.length && a.errors?.length ? <p className="lk-note lk-bad" role="alert">loki.yaml has a problem: {a.errors.join("; ")}</p> : null}
      {sources.length === 0 ? <p className="lk-f2" role="status">{a.errors?.length ? `loki.yaml could not be read: ${a.errors[0]}` : "This Hub did not say where its settings come from."}</p> : <>
        {set.length ? <DataTable label="Settings that are set" columns={cols} rows={set} rowId={(r) => r.key} flush wrap /> : <p className="lk-f2" role="status">Nothing is set. Every setting is at its default.</p>}
        {rest.length ? <Fold label="At their default" count={rest.length} open={open} onToggle={onToggle} /> : null}
        {open && rest.length ? <DataTable label="Settings at their default" columns={cols} rows={rest} rowId={(r) => r.key} flush wrap /> : null}
      </>}
    </section>
  );
}

function WhereSettings() {
  const [a, setA] = useState<SettingsFrom | null>(null), [err, setErr] = useState<string | null>(null), [open, setOpen] = useState(false);
  useEffect(() => { get<SettingsFrom>("/v1/config").then(setA, (e: Error) => setErr(e.message)); }, []);
  if (err) return <section className="lk-sect" aria-label="Where settings come from"><h2>Where settings come from</h2><Unread what="The settings could not be read. They show only on the Hub's own computer, to its owner." details={err} /></section>;
  if (!a) return <section className="lk-sect" aria-label="Where settings come from"><h2>Where settings come from</h2><Loading what="Reading the settings" rows={2} /></section>;
  return <WhereSettingsView a={a} open={open} onToggle={() => setOpen((o) => !o)} />;
}

function Providers({ who }: { who: WhoAmI | null }) {
  const [rows, setRows] = useState<ProviderRow[] | null>(null), [err, setErr] = useState<string | null>(null), route = useRoute(), open = route.query?.["open"] ?? null;
  useEffect(() => { getProviders().then((p) => setRows(p.providers)).catch((e: Error) => setErr(e.message)); }, []);
  const one = rows?.find((p) => p.id === open) ?? null;
  return (
    <>
      <section className="lk-sect" aria-label="AI providers">
        <h2>AI providers</h2>
        {err ? <Unread what="The providers could not be read." details={err} /> : <ProvidersTable rows={rows} open={open} onPeek={(p) => setQuery({ open: p.id })} />}
      </section>
      <StandIns who={who} />
      <WhereSettings />
      {one ? (
        <SidePanel held title={one.id} onClose={() => setQuery({ open: null })} label={`${one.id}, models`}>
          <FactList rail items={[["State", providerState(one).word], ["Version", one.version ?? "Not known"], ["Where", one.in_image ? "In the sandbox image" : one.installed ? "On this machine" : "Not installed"], ["Planning", one.tiers.planning ?? ""], ["Development", one.tiers.development ?? ""], ["Fast", one.tiers.fast ?? ""]]} />
          <p className="lk-f2 lk-sm">This page sees only a key set in this Hub's environment. A provider signed in through its own login needs no key here, and reads "No key seen" here.</p>
        </SidePanel>
      ) : null}
    </>
  );
}

/** True when this page was opened on the Hub's own computer: no other computer can use that address. */
const ownComputer = (): boolean => typeof location === "undefined" || /^(127\.|localhost$|\[::1\]$)/.test(location.hostname);
function Hub({ tick, who }: { tick: number; who: WhoAmI | null }) {
  const owner = who === null || who.kind === "owner";
  const share = useRead(() => (owner ? get<Share>("/v1/share") : Promise.resolve(null as unknown as Share)), [owner]);
  // a person who signed in here reads what is theirs: this browser, their computers, the way out. The Hub's own service and network are its owner's.
  if (!owner) return <><PageHead title="This Hub" facts={<span>{personOf(who)}</span>} /><Sessions mine /><Notices /><ConnectComputer address={typeof location === "undefined" ? "" : location.origin} reachable={!ownComputer()} /><SignOut who={who} /></>;
  const ours = owner && share.data?.on ? share.data.addresses[0]?.url : undefined;
  return <><Dashboard tick={tick} /><ThisMachine /><Backup /><Network share={share} onShare={share.set} owner={owner} /><Sessions /><Notices /><ConnectComputer address={ours ?? (typeof location === "undefined" ? "" : location.origin)} reachable={!!ours || !ownComputer()} /><Providers who={who} /></>;
}

const LABELS = new Map(PARTS);
const labelOf = (name: string): string => LABELS.get(name) ?? name;
/** The form or the one-line hint a part shows under its switch. */
const FORMS: Record<string, () => ReactNode> = {
  chat: () => <ChatDoor />,
  choose_model: () => <ModelLevels />,
  tools: () => <ToolDoor />,
  signals: () => <SignalDoor />,
  a2a: () => <A2aDoor />,
  numbers: () => <NumberDoor />,
  events_out: () => <EventsOut />,
  keep_up: () => <p className="lk-f2">Each open pull request says when it was last brought up to date.</p>,
  stations: () => <OwnSteps />,
};

const COUNT = ["no", "one", "two", "three", "four", "five", "six"];
/** The one sentence a viewer who may not set reads about a group. */
export function groupSentence(label: string, parts: readonly { name: string; on: boolean }[]): string {
  const on = parts.filter((p) => p.on).map((p) => labelOf(p.name)), off = parts.length - on.length;
  const all = parts.length === 1 ? "it is" : `all ${COUNT[parts.length] ?? parts.length} are`;
  if (on.length === 0) return `${label}: ${all} off`;
  if (off === 0) return `${label}: ${all} on`;
  const names = on.length === 1 ? `${on[0]} is` : `${on.slice(0, -1).join(", ")} and ${on[on.length - 1]} are`;
  return `${label}: ${names} on, the other ${off === 1 ? "one is" : `${COUNT[off] ?? off} are`} off`;
}

/** The hash of the lines a yes is for. With every part ticked it is the server's own, so a page without crypto.subtle (plain http) still works. */
async function hashOf(p: Profile, lines: string[]): Promise<string> {
  const text = lines.join("\n");
  if (text === p.text) return p.shown;
  if (!globalThis.crypto?.subtle) throw new Error("This browser cannot confirm a shorter list over this address. Tick every part, or open the Hub over https.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The guided set-up: three choices, a tick per part that is off, one yes, and a way back. compact is one line that opens the same in a sheet. */
export function SetUpFor({ compact, onRead }: { compact?: boolean; onRead?: (a: SwitchesAnswer) => void }): ReactNode {
  const read = useRead(getSwitches, []), { busy, run } = useDo();
  const [key, setKey] = useState<Profile["key"]>("me"), [left, setLeft] = useState<string[]>([]), [said, setSaid] = useState<string | null>(null), [open, setOpen] = useState(false);
  useEffect(() => {
    if (read.data) onRead?.(read.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.data]);
  if (read.err) return <Unread what="The switches could not be read." details={read.err.message} retry={read.again} />;
  const a = read.data;
  if (!a) return <Loading what="Reading the switches" />;
  if (!a.can.set) return <p className="lk-f2">Someone who may change this Hub's settings can turn its parts on.</p>;
  const profile = a.profiles.find((p) => p.key === key) ?? a.profiles[0];
  if (!profile) return null;
  const part = (name: string) => a.switches.find((x) => x.name === name);
  // profile.text holds one line per part that is off, in the order of turns_on
  const texts = profile.text.split("\n");
  const off = profile.turns_on.filter((n) => !part(n)?.on).map((name, i) => ({ name, line: texts[i] ?? "" }));
  const picked = off.filter((o) => !left.includes(o.name));
  const turnOn = (): void => void run(async () => {
    const done = await setUp(profile.key, picked.map((o) => o.name), await hashOf(profile, picked.map((o) => o.line)));
    read.set(done);
    setSaid(done.say);
    return done.say;
  });
  const putBack = (id: string): void => void run(async () => {
    const done = await undoSetUp(id);
    read.set(done);
    setSaid(done.say);
    return done.say;
  });
  const act = off.length ? <Button kind="main" className="lk-tap" busy={busy} disabled={picked.length === 0} onClick={turnOn}>Turn these on</Button> : null;
  const last = a.last_setup;
  const body = (
    <>
      <div role="radiogroup" aria-label="Who uses this Hub" className="lk-picks">
        {a.profiles.map((p) => (
          <label key={p.key} className="lk-check lk-tap">
            <input type="radio" className="lk-box" name={compact ? "set-up-sheet" : "set-up"} checked={p.key === profile.key} onChange={() => { setKey(p.key); setLeft([]); setSaid(null); }} />
            <span className="lk-grow"><b className="lk-name">{p.label}</b> <span className="lk-f2">{p.say}</span></span>
          </label>
        ))}
      </div>
      <ul aria-label="Parts this turns on" className="lk-picks">
        {profile.turns_on.map((name) => {
          const sw = part(name), line = off.find((o) => o.name === name)?.line;
          if (line === undefined) return <li key={name} className="lk-check"><Icon id="check" /><span className="lk-grow"><b className="lk-name">{labelOf(name)}</b> <span className="lk-f3">Already on</span></span></li>;
          return (
            <li key={name}>
              <label className="lk-check lk-tap">
                <input type="checkbox" className="lk-box" checked={!left.includes(name)} onChange={(e) => setLeft(e.target.checked ? left.filter((n) => n !== name) : [...left, name])} />
                <span className="lk-grow"><b className="lk-name">{line.split(": ")[0]}</b> <span className="lk-f2">{sw?.say}</span>{sw?.spends ? <span className="lk-f3"> {sw.spends}</span> : null}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {profile.offers.length ? <p className="lk-line"><span>Worth setting up next:</span>{profile.offers.map((n) => <a key={n} className="lk-tap" href={href.settings(`connections?part=${n}`)}>{labelOf(n)}</a>)}</p> : null}
      {said ? <Note tone="ok" icon="check">{said}</Note> : null}
      {last?.can_undo ? <div className="lk-acts"><Button className="lk-tap" busy={busy} onClick={() => putBack(last.id)}>Put it back</Button></div> : null}
    </>
  );
  if (!compact) return <>{body}{act ? <div className="lk-acts">{act}</div> : null}</>;
  return (
    <>
      <p className="lk-line"><span className="lk-f2">Parts are off until you turn them on.</span><Button small className="lk-tap" onClick={() => { read.again(); setOpen(true); }}>Set up for me</Button></p>
      {open ? <SidePanel title="Set up for me" label="Set up for me" onClose={() => setOpen(false)} foot={act}>{body}</SidePanel> : null}
    </>
  );
}

/** The parts under an organisation switch, in the groups the server names, with a filter. A viewer who may not set reads one sentence per group. */
function Parts() {
  const read = useRead(getSwitches, []), { busy, run } = useDo();
  const service = useRead(getService, []), atLogin = service.data?.at_login;
  const want = useRoute().query?.["part"] ?? null;
  const [find, setFind] = useState(""), [opened, setOpened] = useState<Record<string, boolean>>({});
  const sought = useRef<string | null>(null), loaded = !!read.data;
  useEffect(() => {
    if (!want) { sought.current = null; return; }
    if (!loaded || sought.current === want) return;
    sought.current = want;
    setFind("");
    setOpened({});
    requestAnimationFrame(() => {
      const el = document.getElementById(`part-${want}`);
      el?.scrollIntoView({ block: "start" });
      el?.focus({ preventScroll: true });
    });
  }, [want, loaded]);
  if (read.err) return <Unread what="The switches could not be read." details={read.err.message} retry={read.again} />;
  if (!read.data) return <Loading what="Reading the switches" />;
  const { switches, groups, can } = read.data;
  const inGroup = (names: readonly string[]): SwitchView[] => names.flatMap((n) => switches.filter((x) => x.name === n));
  if (!can.set) return <>{groups.map((g) => <p key={g.key} className="lk-f2">{`${groupSentence(g.label, inGroup(g.names))}.`}</p>)}</>;
  const put = (name: SwitchView["name"], v: boolean) => void run(async () => {
    const a = await setSwitch(name, v);
    read.set(a);
    return a.switches.find((x) => x.name === name)?.say ?? "Saved.";
  });
  const q = find.trim().toLowerCase();
  const found = groups.map((g) => ({ g, all: inGroup(g.names), list: inGroup(g.names).filter((x) => !q || `${labelOf(x.name)} ${x.say} ${g.label}`.toLowerCase().includes(q)) })).filter((f) => f.list.length);
  const part = (sw: SwitchView) => {
    const label = labelOf(sw.name), form = FORMS[sw.name];
    const by = sw.by ? <span className="lk-f3">{`, set by ${byName(sw.by)}`}{sw.at ? <> <Time at={sw.at} /></> : null}</span> : null;
    const spends = sw.spends ? <p className="lk-f3 lk-sm">{sw.spends}</p> : null;
    return (
      <section key={sw.name} id={`part-${sw.name}`} tabIndex={-1} className="lk-sect" aria-label={label}>
        {sw.kind === "connect" && !sw.on ? (
          <p className="lk-line"><b className="lk-name lk-grow">{label}</b><span className="lk-f3">Not set up</span><Button disabled={busy} aria-label={`Set up ${label}`} onClick={() => put(sw.name, true)}>Set up</Button></p>
        ) : sw.kind === "connect" ? (
          <>
            <p className="lk-line"><b className="lk-name lk-grow">{label}</b><span>On{by}</span><Button disabled={busy} aria-label={`Turn off ${label}`} onClick={() => put(sw.name, false)}>Turn off</Button></p>
            <p className="lk-f2">{sw.say}</p>
            {spends}
            {form?.()}
          </>
        ) : (
          <>
            <p className="lk-line"><Switch label={label} checked={sw.on} disabled={busy} onChange={(v) => put(sw.name, v)} /><b className="lk-name">{label}</b><span>{sw.on ? "On" : "Off"}{by}</span></p>
            <p className="lk-f2">{sw.say}</p>
            {spends}
            {sw.name === "after_restart" && sw.on && atLogin === null ? <Note tone="warn">{atLoginLine(atLogin)}</Note> : null}
            {sw.name === "keep_up" && !sw.on ? null : <Fragment key={sw.on ? "on" : "off"}>{form?.()}</Fragment>}
          </>
        )}
      </section>
    );
  };
  return (
    <>
      <SetUpFor compact onRead={read.set} />
      <TextField label="Find a part" kind="search" value={find} onChange={(e) => setFind(e.target.value)} />
      {found.length === 0 ? <p className="lk-line"><span className="lk-f2">No part matches</span><Button onClick={() => setFind("")}>Clear</Button></p> : null}
      {found.map(({ g, all, list }) => {
        const open = q ? true : opened[g.key] ?? all.some((x) => x.on || x.name === want);
        return (
          <div key={g.key} className="lk-pgroup">
            <Fold label={`${g.label}, ${all.filter((x) => x.on).length} of ${all.length} on`} open={open} onToggle={() => setOpened((o) => ({ ...o, [g.key]: !open }))} />
            {open ? list.map(part) : null}
          </div>
        );
      })}
    </>
  );
}

export const SETTINGS_TABS: readonly [SettingsTab, string][] = [["hub", "This Hub"], ["connections", "Connections"], ["people", "People"], ["audit", "Audit log"], ["about", "What is real today"]];
interface TeamImpact {
  org: string;
  team: string;
  repos: string[];
  usd: number;
  days: number;
  spent: number | null;
  reached: boolean | null;
  aged: { runs: number; logs: number } | null;
  expiring: number | null;
  protected: number | null;
  expiring_logs: number | null;
  protected_logs: number | null;
  hold_status: "missing" | "unverified" | "matched" | "scope_unavailable";
  hold_as_of?: string;
  hold_expires_at?: string;
  preview_sha256?: string | null;
}

export function TeamPreview({ impact }: { impact: TeamImpact }) {
  return <div role="status">
    <p>{impact.org} / {impact.team} ({impact.repos.join(", ") || "No repositories"})</p>
    <p>Preview only. Proposed monthly cap ${impact.usd} and retention {impact.days} days.</p>
    <p>{impact.spent === null || impact.reached === null ? "Spending unavailable (incomplete attribution, pricing or dates)" :
      `Spent $${impact.spent} this month. Proposed cap ${impact.reached ? "reached" : "not reached"}.`}</p>
    <p>{impact.aged ? `${impact.aged.runs} finished run(s) and ${impact.aged.logs} log(s) older than the limit.` :
      "Age counts unavailable (incomplete attribution or dates)."}</p>
    {impact.hold_status === "matched" && impact.expiring !== null && impact.protected !== null ? <>
      <p>Operator inventory as of {impact.hold_as_of}. Valid until {impact.hold_expires_at}.</p>
      <p>After holds, {impact.expiring} run(s) and {impact.expiring_logs ?? "unknown"} log(s) meet the proposed expiry rule.</p>
      <p>The supplied holds cover {impact.protected} run(s) and {impact.protected_logs ?? "unknown"} log(s).</p>
      {impact.expiring_logs === null && <p>Log expiry unavailable because a retained log has no last event time.</p>}
    </> : <p>Expiry and protected evidence counts unavailable. {impact.hold_status === "unverified"
      ? "The operator inventory is stale, incomplete or differs from the current scope."
      : impact.hold_status === "scope_unavailable" ? "Check repository attribution and dates." : "Evidence hold data is missing."}</p>}
  </div>;
}

export function TeamPolicy({ selectedOrg }: { selectedOrg?: string }) {
  if (selectedOrg) return <p>Team spending and retention previews are available in the Hub’s home organisation.</p>;
  return <TeamPolicyForm />;
}

function TeamPolicyForm() {
  const pools = useRead(getPools, []);
  const [preview, setPreview] = useState<{ query: string; attempt: number } | null>(null);
  const attempt = useRef(0);
  return <details>
    <summary>Preview team spending and retention</summary>
    <p className="lk-f2">Choose a team, then preview its current budget and retention impact. Select Preview again to refresh the same inputs.</p>
    {pools.err ? <Unread what="The team list could not be read." retry={pools.again} /> : <form onChange={() => setPreview(null)} onSubmit={e => {
      e.preventDefault();
      const query = new URLSearchParams(Array.from(new FormData(e.currentTarget), ([key, value]) => [key, String(value)])).toString();
      setPreview({ query, attempt: ++attempt.current });
    }}>
      <label>Team <select name="team" required>
        <option value="">Choose a team</option>
        {pools.data?.teams.map(t => <option key={t.team} value={t.team}>{t.name}</option>)}
      </select></label>
      <label>Monthly USD <input name="usd" type="number" required min="0.000001" step="0.000001" max="1000000000" /></label>
      <label>Retention days <input name="days" type="number" required min="1" max="36500" /></label>
      <button type="submit">Preview</button>
    </form>}
    {preview && !pools.err && <TeamResult key={preview.attempt} query={preview.query} />}
  </details>;
}

function TeamResult({ query }: { query: string }) {
  const result = useRead(() => get<{ preview: TeamImpact }>(`/v1/teams/pools?preview=1&${query}`), [query]);
  const [owner, setOwner] = useState("");
  const [confirmedOwner, setConfirmedOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [message, setMessage] = useState("");
  if (message) return <p role="status">{message}</p>;
  if (result.err?.status === 401 || result.err?.status === 403) return <NotAllowed>Only an administrator with access to the whole organisation can review team retention.</NotAllowed>;
  if (result.err || (result.data && !result.data.preview)) return <Unread what="The team policy preview could not be read." retry={result.again} />;
  if (!result.data) return <Loading what="Reading the team policy preview" />;
  const impact = result.data.preview;
  const apply = async () => {
    if (inFlight.current || !impact.preview_sha256 || !confirmedOwner) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await sendJson("PUT", "/v1/teams/pools", { team: impact.team, owner: confirmedOwner, usd: impact.usd,
        days: impact.days, apply_retention: true, preview_sha256: impact.preview_sha256 });
      setMessage("The reviewed team budget and retention action were applied. Preview again for a new inventory.");
    } catch (error) {
      if (error instanceof HttpError && error.code === "preview_changed") {
        setMessage("The team policy or evidence changed. Select Preview again to review the current impact.");
      } else if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
        setMessage("This sign-in no longer has permission to apply team policy. Ask an organisation administrator to review it.");
      } else {
        setMessage("The action could not be confirmed. Check the team budget and audit history before previewing again.");
      }
    } finally {
      setConfirmedOwner(null);
      setBusy(false);
    }
  };
  return <>
    <TeamPreview impact={impact} />
    {impact.preview_sha256 ? <>
      <label>Budget owner <input value={owner} disabled={busy || confirmedOwner !== null} onChange={e => setOwner(e.target.value)} /></label>
      <button type="button" disabled={busy || !owner.trim()} onClick={() => setConfirmedOwner(owner.trim())}>Review application</button>
      {confirmedOwner && <ConfirmDialog title={`Apply policy to ${impact.team}?`} typeName={impact.team}
        say={`In ${impact.org}, assign ${confirmedOwner} as budget owner, set the team’s monthly cap to $${impact.usd}, and remove ${impact.expiring} expired run(s) and ${impact.expiring_logs} log(s). Future retention requires another review.`}
        verb="Apply budget and retention" busy={busy} onClose={() => setConfirmedOwner(null)} onConfirm={() => void apply()} />}
    </> : <p>Application unavailable. Check spending, current-month evidence, the hold inventory and organisation-wide retention.</p>}
  </>;
}

/** The pages a viewer sees: People only with tenancy on and for an admin; Connections for an admin and for the owner, who on a Hub with no organisations is
 *  whoever opened it (the server names nobody there, so who is null). The Audit log is there too on such a Hub, for its owner: with no organisations no scoped token is
 *  accepted, so /v1/audit/records answers the owner alone. */
export const settingsTabsOf = (tenancy: boolean, who: WhoAmI | null): [SettingsTab, string][] => SETTINGS_TABS.filter(([k]) => (k === "people" ? tenancy && mayAdminister(who) : k === "audit" ? (tenancy ? mayAdminister(who) : who === null || who.kind === "owner") : k === "connections" ? (!tenancy && who === null) || mayAdminister(who) : true)) as [SettingsTab, string][];

/** tenancyState: whether the read of organisations has finished (cards-ui passes it from useTenancy); without it the answer is taken as read. error is its sentence, onRetry reads again. */
export function Settings({ tab, part = null, tick = 0, who, tenancy, tenancyState = "ready", tenancyError = null, onRetry = () => location.reload() }: { tab: SettingsTab; part?: SettingsPart | null; tick?: number; who: WhoAmI | null; tenancy: boolean; tenancyState?: "loading" | "ready" | "error"; tenancyError?: string | null; onRetry?: () => void }) {
  const phone = usePhone();
  const selectedOrg = useRoute().query?.["org"];
  // until it is known whether there are organisations, the Audit log of a Hub without them is not offered
  const tabs = settingsTabsOf(tenancy, who).filter(([k]) => k !== "audit" || tenancy || tenancyState === "ready"), seen = new Set(tabs.map(([k]) => k));
  const shown: SettingsTab = seen.has(tab) ? tab : "hub";
  const away = tab !== shown && (tab === "people" || tab === "audit");
  const noConnections = tab === "connections" && shown !== "connections";
  // whoever may not see Connections still sees the runners, alone and with no entry marked current
  const runnersAlone = noConnections && part === "runners";
  const pad = useRef<HTMLDivElement>(null);
  // Landing on a part: what stands above it loads later and pushes it down, so it is scrolled to again until the person moves or the address changes.
  useEffect(() => {
    const box = pad.current;
    if (!part || !box) return;
    let focused = false, watch: ResizeObserver | null = null;
    const go = (): void => {
      const el = document.getElementById(`set-${part}`);
      if (!el) return;
      el.scrollIntoView({ block: "start" });
      if (!focused) el.focus({ preventScroll: true });
      focused = true;
    };
    const moves = ["wheel", "touchmove", "keydown", "pointerdown", "hashchange"] as const;
    const stop = (): void => {
      watch?.disconnect();
      for (const m of moves) window.removeEventListener(m, stop, true);
    };
    for (const m of moves) window.addEventListener(m, stop, true);
    if (typeof ResizeObserver !== "undefined") {
      watch = new ResizeObserver(go);
      watch.observe(box);
    }
    go();
    return stop;
  }, [shown, part]);
  // offered only to a person who may stop: the route refuses anybody else
  const org = who?.org && (who.kind === "owner" || who.scopes?.includes("fleet:stop")) ? { id: who.org, name: who.org } : undefined;
  let body: ReactNode;
  if (away && tenancyState === "loading") body = <Loading what="Reading who may use this Hub" />;
  else if (away && tenancyState === "error") body = <ErrorNote what="Who may use this Hub could not be read." who={plainScope(tenancyError ?? "")} action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (runnersAlone) body = <Runners tick={tick} org={org} />;
  else if (noConnections) body = <ConnectNotAllowed />;
  else if (away) body = <Empty icon="lock" title="These pages are for admins" action={<Button href={href.settings("hub")}>Go to This Hub</Button>}>{tenancy ? "These pages are for admins of the organisation and the owner of this Hub." : "Organisations are not turned on for this Hub, so there are no people or limits to set here."}</Empty>;
  else if (shown === "hub") body = <><Hub tick={tick} who={who} />{seen.has("connections") ? null : <Parts />}</>;
  else if (shown === "connections") body = <><PageHead title="Connections" /><section className="lk-parts" aria-label="Parts of this Hub"><Parts /></section><Connect /><section id="set-runners" tabIndex={-1} aria-label="Runners"><Runners tick={tick} under org={org} /></section></>;
  else if (shown === "people") body = <><PeopleLimits who={who} tick={tick} /><TeamPolicy selectedOrg={who?.kind === "owner" ? selectedOrg : undefined} /><section id="set-access" tabIndex={-1} aria-label="Access"><div className="lk-read"><Access who={who} tick={tick} /></div></section></>;
  else if (shown === "audit") body = <AuditLog who={!tenancy && who === null ? { kind: "owner" } : who} />;
  else body = <Real />;
  const narrow = away || (noConnections && !runnersAlone) || (shown === "hub" && !runnersAlone);
  const current = runnersAlone ? "" : shown === "people" && part === "access" ? "access" : shown;
  const settingsHref = (key: SettingsTab): string => key === "people" && who?.kind === "owner"
    ? withQuery(href.settings(key), { org: selectedOrg }) : href.settings(key);
  // Access is a part of People with its own entry in the list
  const items: TabItem[] = tabs.flatMap(([k, label]): TabItem[] => {
    const own = { id: k, label, href: settingsHref(k) };
    return k === "people" ? [own, { id: "access", label: "Access", href: who?.kind === "owner" ? withQuery(href.settings("access"), { org: selectedOrg }) : href.settings("access") }] : [own];
  });
  return (
    <div className="lk-set" data-testid="settings">
      <nav className="lk-nav" aria-label="Settings">
        {items.map((t) => <a key={t.id} className="lk-sub" href={t.href} aria-current={current === t.id ? "page" : undefined}>{t.label}</a>)}
      </nav>
      <div className="lk-view">
        {phone ? <Tabs label="Settings" tabs={items} current={current} /> : null}
        <div className="lk-scroll"><div className="lk-pad" ref={pad}><div className={narrow ? "lk-read" : undefined}>{body}</div></div></div>
      </div>
    </div>
  );
}
