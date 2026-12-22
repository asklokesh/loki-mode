// Settings: a list of pages on the left in four groups (Organisation, Connections, Security, About) and the chosen page beside it; on a phone the same list is a row of tabs.
// This Hub (version, Restart and Stop in a menu, the providers on this machine, who steps in, sign out), People and limits, Connections, Runners, Access, the Audit log,
// What is real today and Start here (the screen App passes in). Every old address keeps opening its page (#settings/access still opens Access; the audit list moved to
// #settings/audit). Each repository's project knowledge is on its own page (Repo.tsx, Knowledge tab).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { getHealth, getProviders, getService, restartService, sendJson, stopService, type ProviderRow, type ServiceInfo, type WhoAmI } from "../api";
import { releaseLine, mayAdminister, plainScope, restartsLine, serviceText, SERVICE_HINT, type ServicePhase } from "../lib/model";
import { href, setQuery, useRoute } from "../lib/router";
import { Connect, ConnectNotAllowed } from "./Connect";
import { Button, ConfirmDialog, MenuButton, PageHead, SidePanel, Tabs, type TabItem } from "./Controls";
import { Empty, ErrorNote, FactList, Loading, NotAllowed, Note, Time } from "./Status";
import { Icon } from "./Icon";
import { Access, AuditLog, PeopleLimits } from "./Org";
import { Real } from "./Real";
import { Runners } from "./Runners";
import { StandIns } from "./StandIns";
import { DataTable, usePhone, type Column } from "./Table";
import { useDo } from "./Admin";

/** The service's facts, pure: what a person wants first (version, since when), then the process ids under Details. */
export function ServiceFacts({ info }: { info: ServiceInfo }) {
  const line = restartsLine(info.restarts), newer = releaseLine(info);
  return (
    <>
      {newer ? <Note tone="warn" icon="alert">{newer}. To update, run <code>npm i -g loki-mode</code> (or <code>bun install -g loki-mode</code>), then restart this Hub.</Note> : null}
      <FactList rail items={[
        ["Version", `${info.version === "unknown" ? "Not known, because this Hub was not started by the loki command" : info.version}${info.installed_version !== "unknown" && info.installed_version !== info.version ? ` (installed: ${info.installed_version})` : ""}`],
        ["Running since", info.started_at ? <Time key="t" at={info.started_at} /> : "Not known"],
        ["Address", typeof location === "undefined" ? "" : location.origin],
        ["Restarts", line],
        ["Process", `pid ${info.pid}${info.keeper_pid ? `, kept up by pid ${info.keeper_pid}` : ""}`],
      ]} />
    </>
  );
}

/** The state of a provider, in the plan's three words. The server sees only a key in its own environment, so "Not signed in" means no key was seen. */
export const providerState = (p: ProviderRow): { word: string; icon: "check" | "dash" | "x" } => (!p.installed && !p.in_image ? { word: "Not installed", icon: "x" } : p.auth_present || p.in_image ? { word: "Ready", icon: "check" } : { word: "Not signed in", icon: "dash" });

/** The providers on this machine, pure; null rows: still being read (asking each command its version takes seconds). */
export function ProvidersTable({ rows, open = null, onPeek = () => {} }: { rows: ProviderRow[] | null; open?: string | null; onPeek?: (r: ProviderRow) => void }) {
  const cols: Column<ProviderRow>[] = [
    { key: "id", label: "Provider", cell: (p) => <b className="lk-name">{p.id}</b> },
    { key: "state", label: "State", w: 180, cell: (p) => { const s = providerState(p); return <span className="lk-mark"><Icon id={s.icon} tone={s.icon === "check" ? "ok" : s.icon === "x" ? "bad" : "f3"} />{s.word}</span>; } },
    { key: "version", label: "Version", w: 130, cell: (p) => p.version ?? <span className="lk-f3">Not known</span> },
  ];
  const list = (rows ?? []).filter((p) => p.id !== "loki");
  return <DataTable label="AI providers" columns={cols} rows={list} rowId={(p) => p.id} loading={rows === null} openId={open} onPeek={onPeek} flush
    summary={(p) => ({ icon: providerState(p).icon, title: p.id, facts: `${providerState(p).word} · ${p.version ?? "no version"}`, right: <Icon id="right" /> })}
    empty={<Empty icon="server" title="No provider was found">Install a model command on the machine that runs this Hub.</Empty>} />;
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
    try { await restartService(); } catch (e) { setPhase("error"); setMsg(serviceText("error", { error: (e as Error).message })); return; }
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
    try { await stopService(); setPhase("stopped"); setMsg(serviceText("stopped")); } catch (e) { setPhase("error"); setMsg(serviceText("error", { error: (e as Error).message })); }
  };
  const busy = phase === "restarting" || phase === "stopping" || phase === "stopped";
  const more = info ? <MenuButton ariaLabel="More actions for this Hub" items={[{ label: "Restart", icon: "run", harm: true, disabled: busy || !info.supervised, hint: SERVICE_HINT, onSelect: () => void restart() }, { label: "Stop", icon: "stop", harm: true, disabled: busy || !info.supervised, onSelect: () => setConfirm(true) }]} /> : null;
  return (
    <>
      <PageHead title="This Hub" facts={info ? <span>{info.version === "unknown" ? "Version not known" : info.version}</span> : undefined} actions={more} />
      {err ? <ErrorNote what="This Hub's version could not be read." who={plainScope(err)} action={<Button onClick={() => void load()}>Try again</Button>} details={err} />
        : info === null ? <Loading what="Reading this Hub's version" rows={2} />
        : (
          <>
            <ServiceFacts info={info} />
            {!info.supervised ? <NotAllowed>{serviceText("unsupervised")}</NotAllowed> : null}
            {msg ? <Note tone={phase === "error" || phase === "timeout" ? "bad" : phase === "back" ? "ok" : "warn"}>{msg}</Note> : <p className="lk-f2 lk-sm">{SERVICE_HINT}</p>}
          </>
        )}
      {confirm ? <ConfirmDialog title="Stop this Hub?" say="It stays down until the next loki start or loki dashboard. Runs keep going." verb="Stop it" onClose={() => setConfirm(false)} onConfirm={() => void stop()} /> : null}
    </>
  );
}

/** Signs this browser out: the token it holds stops working (DELETE /v1/session). Drawn only for a person's sign-in; the Hub's owner holds no session to end. */
function SignOut({ who }: { who: WhoAmI | null }) {
  const { busy, run } = useDo();
  if (!who || who.kind === "owner") return null;
  const out = (): Promise<string> => sendJson("DELETE", "/v1/session", {}).then(() => { try { sessionStorage.removeItem("loki-control-token"); } catch { /* storage blocked */ } setTimeout(() => location.reload(), 600); return "Signed out."; });
  return (
    <section className="lk-sect" aria-label="Sign out">
      <h2>Sign out</h2>
      <p className="lk-f2">{who.actor ? `You are signed in as ${who.actor}.` : "You are signed in."} Signing out stops this sign-in from working on every device that holds it.</p>
      <div><Button busy={busy} onClick={() => void run(out)}>Sign out</Button></div>
    </section>
  );
}

function Providers({ who }: { who: WhoAmI | null }) {
  const [rows, setRows] = useState<ProviderRow[] | null>(null), [err, setErr] = useState<string | null>(null), route = useRoute(), open = route.query?.["open"] ?? null;
  useEffect(() => { getProviders().then((p) => setRows(p.providers)).catch((e: Error) => setErr(e.message)); }, []);
  const one = rows?.find((p) => p.id === open) ?? null;
  return (
    <>
      <section className="lk-sect" aria-label="AI providers">
        <h2>AI providers</h2>
        {err ? <ErrorNote what="The providers could not be read." who={plainScope(err)} details={err} /> : <ProvidersTable rows={rows} open={open} onPeek={(p) => setQuery({ open: p.id })} />}
      </section>
      <StandIns who={who} />
      {one ? (
        <SidePanel title={one.id} onClose={() => setQuery({ open: null })} label={`${one.id}, models`}>
          <FactList rail items={[["State", providerState(one).word], ["Version", one.version ?? "Not known"], ["Where", one.in_image ? "In the sandbox image" : one.installed ? "On this machine" : "Not installed"], ["Planning", one.tiers.planning ?? ""], ["Development", one.tiers.development ?? ""], ["Fast", one.tiers.fast ?? ""]]} />
          <p className="lk-f2 lk-sm">This page sees only a key set in this Hub's environment. A provider signed in through its own login needs no key here, and reads as not signed in until a run shows it works.</p>
        </SidePanel>
      ) : null}
    </>
  );
}

function Hub({ tick, who }: { tick: number; who: WhoAmI | null }) {
  return <><Dashboard tick={tick} /><Providers who={who} /><SignOut who={who} /></>;
}

export type SettingsTab = "hub" | "people" | "connections" | "runners" | "access" | "audit" | "real" | "start";
/** The groups of the list on the left, in order; every page of Settings is in one of them. */
export const SETTINGS_GROUPS: readonly [string, readonly [SettingsTab, string][]][] = [
  ["Organisation", [["hub", "This Hub"], ["people", "People and limits"]]],
  ["Connections", [["connections", "Connections"], ["runners", "Runners"]]],
  ["Security", [["access", "Access"], ["audit", "Audit log"]]],
  ["About", [["real", "What is real today"], ["start", "Start here"]]],
];
export const SETTINGS_TABS: readonly [SettingsTab, string][] = SETTINGS_GROUPS.flatMap(([, l]) => l);
/** The pages a viewer sees: the admin pages only with tenancy on and for an admin; Connections for an admin and for the owner, who on a Hub with no organisations is
 *  whoever opened it (the server names nobody there, so who is null). */
export const settingsTabsOf = (tenancy: boolean, who: WhoAmI | null): [SettingsTab, string][] => SETTINGS_TABS.filter(([k]) => (k === "people" || k === "access" || k === "audit" ? tenancy && mayAdminister(who) : k === "connections" ? (!tenancy && who === null) || mayAdminister(who) : true)) as [SettingsTab, string][];

/** tenancyState: whether the read of organisations has finished (cards-ui passes it from useTenancy); without it the answer is taken as read. error is its sentence, onRetry reads again. */
export function Settings({ tab, tick = 0, who, tenancy, start, tenancyState = "ready", tenancyError = null, onRetry = () => location.reload() }: { tab: SettingsTab; repos?: string[]; tick?: number; who: WhoAmI | null; tenancy: boolean; start: ReactNode; tenancyState?: "loading" | "ready" | "error"; tenancyError?: string | null; onRetry?: () => void }) {
  const phone = usePhone();
  const tabs = settingsTabsOf(tenancy, who), seen = new Set(tabs.map(([k]) => k));
  const shown: SettingsTab = seen.has(tab) ? tab : "hub";
  const away = tab !== shown && (tab === "people" || tab === "access" || tab === "audit");
  const noConnections = tab === "connections" && shown !== "connections";
  let body: ReactNode;
  if (away && tenancyState === "loading") body = <Loading what="Reading who may use this Hub" />;
  else if (away && tenancyState === "error") body = <ErrorNote what="Who may use this Hub could not be read." who={plainScope(tenancyError ?? "")} action={<Button onClick={onRetry}>Try again</Button>} />;
  else if (noConnections) body = <ConnectNotAllowed />;
  else if (away) body = <Empty icon="lock" title="These pages are for admins" action={<Button href={href.settings("hub")}>Go to This Hub</Button>}>{tenancy ? "These pages are for admins of the organisation and the owner of this Hub." : "Organisations are not turned on for this Hub, so there are no people or limits to set here."}</Empty>;
  else if (shown === "hub") body = <Hub tick={tick} who={who} />;
  else if (shown === "connections") body = <Connect />;
  else if (shown === "runners") body = <Runners tick={tick} />;
  else if (shown === "people") body = <PeopleLimits who={who} tick={tick} />;
  else if (shown === "access") body = <Access who={who} tick={tick} />;
  else if (shown === "audit") body = <AuditLog who={who} />;
  else if (shown === "real") body = <Real />;
  else body = <>{start}</>;
  const narrow = away || noConnections || shown === "hub" || shown === "access" || shown === "start";
  const items: TabItem[] = tabs.map(([k, label]) => ({ id: k, label, href: href.settings(k) }));
  return (
    <div className="set" data-testid="settings">
      <nav className="lk-nav nav" aria-label="Settings">
        {SETTINGS_GROUPS.map(([group, list]) => {
          const mine = list.filter(([k]) => seen.has(k));
          return mine.length ? <div key={group}><p className="lk-group group">{group}</p>{mine.map(([k, label]) => <a key={k} className="lk-sub sub" href={href.settings(k)} aria-current={shown === k ? "page" : undefined}>{label}</a>)}</div> : null;
        })}
      </nav>
      <div className="lk-view">
        {phone ? <Tabs label="Settings" tabs={items} current={shown} /> : null}
        <div className="lk-scroll"><div className="lk-pad"><div className={narrow ? "lk-read" : undefined}>{body}</div></div></div>
      </div>
    </div>
  );
}
