// Settings: one page with tabs. This Hub (#743: version, Restart and Stop; the process ids sit under Details; the providers on this machine; sign out),
// Runners (the one place that says how to add a runner), People and limits and Access and audit (only with tenancy on and for an admin), What is real today,
// and Start here (the Get started screen App passes in). Each repository's project knowledge moved to its own page (Repo.tsx, Knowledge tab).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { getHealth, getMontrics, getProviders, getService, restartService, sendJson, setPeopleNames, stopService, type ProviderRow, type ServiceInfo, type WhoAmI } from "../api";
import { useAct } from "../lib/data";
import { releaseLine, mayAdminister, plainScope, restartsLine, serviceText, SERVICE_HINT, type ServicePhase } from "../lib/model";
import { Connect, ConnectNotAllowed } from "./Connect";
import { Access, PeopleLimits } from "./Org";
import { Real } from "./Real";
import { Runners } from "./Runners";
import { EmptyState, Loading, Said, Say } from "./Shell";
import { StandIns } from "./StandIns";

/** The service's facts, pure: what a person wants first (version, since when), then the process ids under Details. */
export function ServiceFacts({ info }: { info: ServiceInfo }) {
  const line = restartsLine(info.restarts), newer = releaseLine(info);
  return (
    <>
      <dl className="kv" style={{ marginTop: 12 }}>
        <dt>Version</dt><dd>{info.version === "unknown" ? "not known, because this Hub was not started by the loki command" : info.version}{info.installed_version !== "unknown" && info.installed_version !== info.version ? ` (installed: ${info.installed_version})` : ""}</dd>
        <dt>Running since</dt><dd>{info.started_at ? new Date(info.started_at).toLocaleString() : "not known"}</dd>
        {line ? <><dt>Restarts</dt><dd>{line}</dd></> : null}
      </dl>
      {newer ? <p className="plain">{newer}. To update, run <span className="cmd">npm i -g loki-mode</span> (or <span className="cmd">bun install -g loki-mode</span>), then restart this Hub.</p> : null}
      <details><summary>Details</summary>
        <dl className="kv" style={{ marginTop: 10 }}><dt>Process</dt><dd>pid {info.pid}{info.keeper_pid ? `, kept up by pid ${info.keeper_pid}` : ""}</dd></dl>
      </details>
    </>
  );
}

/** The providers on this machine, pure; null rows: still being read (asking each command its version takes seconds), shown as a loading row. The server
 *  sees only whether a key is set in its environment, so the page says that and no more: a provider signed in by its own login has no key here. */
export function ProvidersTable({ rows }: { rows: ProviderRow[] | null }) {
  return (
    <>
      <div className="tw anyw"><table><thead><tr><th>Provider</th><th>Installed</th><th>API key</th><th>Planning</th><th>Development</th><th>Fast</th></tr></thead>
        <tbody>{rows === null ? <tr><td colSpan={6} className="load-cell"><Loading what="Asking each provider on this machine" rows={2} /></td></tr>
          : rows.map((p) => <tr key={p.id}><td>{p.id}</td><td>{p.in_image ? `in the sandbox image${p.version ? ` (${p.version})` : ""}` : p.installed ? (p.version ?? "yes") : "no"}</td><td>{p.auth_present ? "set" : "not set"}</td><td>{p.tiers.planning ?? ""}</td><td>{p.tiers.development ?? ""}</td><td>{p.tiers.fast ?? ""}</td></tr>)}</tbody></table></div>
      <p className="note">A provider signed in through its own login needs no API key here. This page cannot see such a login.</p>
    </>
  );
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
  return (
    <div className="card"><h2>This Hub</h2>
      {err ? <div className="err">{err}</div> : info === null ? <Loading what="Reading this Hub's version" rows={2} /> : (
        <>
          <ServiceFacts info={info} />
          <div className="acts">
            <button className="btn pri" disabled={busy || !info.supervised} onClick={() => void restart()}>Restart</button>
            {confirm
              ? <><button className="btn" onClick={() => void stop()}>Stop it</button><button className="btn" onClick={() => setConfirm(false)}>Keep it running</button></>
              : <button className="btn" disabled={busy || !info.supervised} onClick={() => setConfirm(true)}>Stop</button>}
          </div>
          <p className="hint" role="status" aria-live="polite" style={{ marginTop: 10 }}><Say text={!info.supervised ? serviceText("unsupervised") : msg || (confirm ? "Stop this Hub? It stays down until the next `loki start` or `loki dashboard`." : SERVICE_HINT)} /></p>
        </>
      )}
    </div>
  );
}

/** Signs this browser out: the token it holds stops working (DELETE /v1/session). Drawn only for a person's sign-in; the Hub's owner holds no session to end. */
function SignOut({ who }: { who: WhoAmI | null }) {
  const { busy, said, act } = useAct();
  if (!who || who.kind === "owner") return null;
  const out = (): Promise<string> => sendJson("DELETE", "/v1/session", {}).then(() => { try { sessionStorage.removeItem("loki-control-token"); } catch { /* storage blocked */ } setTimeout(() => location.reload(), 600); return "Signed out."; });
  return (
    <div className="card"><h2>Sign out</h2>
      <p className="plain">{who.actor ? `You are signed in as ${who.actor}.` : "You are signed in."} Signing out stops this sign-in from working on every device that holds it.</p>
      <div className="acts"><button type="button" className="btn" disabled={busy} onClick={() => void act(out)}>Sign out</button></div>
      <Said said={said} />
    </div>
  );
}

/** One switch, off by default: whether Montrics names the people behind the work. For an organisation admin only; the reason is one sentence beside it. */
function PeopleNames({ who }: { who: WhoAmI | null }) {
  const [on, setOn] = useState<boolean | null>(null);
  const { busy, said, act } = useAct();
  useEffect(() => { let live = true; getMontrics({}).then((m) => { if (live) setOn(m.people_names); }).catch(() => { if (live) setOn(null); }); return () => { live = false; }; }, []);
  if (!mayAdminister(who)) return null;
  const flip = (to: boolean): void => void act(async () => { await setPeopleNames(to); setOn(to); return to ? "Montrics now shows people by name." : "Montrics now shows no names."; });
  return (
    <div className="card"><h2>Montrics</h2>
      <label className="tick"><input type="checkbox" checked={on === true} disabled={busy || on === null} onChange={(e) => flip(e.target.checked)} /> Show people by name on Montrics</label>
      <p className="sub">Off by default, because a count of work per person can be read as a judgement of the person; turn it on only if your organisation agrees to that.</p>
      <Said said={said} />
    </div>
  );
}

export type SettingsTab = "hub" | "connections" | "runners" | "people" | "access" | "real" | "start";
export const SETTINGS_TABS: readonly [SettingsTab, string][] = [["hub", "This Hub"], ["connections", "Connections"], ["runners", "Runners"], ["people", "People and limits"], ["access", "Access and audit"], ["real", "What is real today"], ["start", "Start here"]];
/** The tabs a viewer sees: the two admin tabs only with tenancy on and for an admin; Connections for an admin and for the owner, who on a Hub with no organisations is
 *  whoever opened it (the server names nobody there, so who is null). */
export const settingsTabsOf = (tenancy: boolean, who: WhoAmI | null): [SettingsTab, string][] => SETTINGS_TABS.filter(([k]) => (k === "people" || k === "access" ? tenancy && mayAdminister(who) : k === "connections" ? (!tenancy && who === null) || mayAdminister(who) : true)) as [SettingsTab, string][];

function Hub({ tick, who }: { tick: number; who: WhoAmI | null }) {
  const [rows, setRows] = useState<ProviderRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { getProviders().then((p) => setRows(p.providers)).catch((e: Error) => setErr(e.message)); }, []);
  return (
    <>
      <Dashboard tick={tick} />
      <p className="plain">Runners report here when they work. <a href="#settings/runners">How to add a runner</a></p>
      <div className="card"><h2>Providers</h2>
        {err ? <div className="err">{plainScope(err)}</div> : <ProvidersTable rows={rows} />}
        <StandIns who={who} />
      </div>
      <SignOut who={who} />
    </>
  );
}

/** tenancyState: whether the read of organisations has finished (cards-ui passes it from useTenancy); without it the answer is taken as read. error is its sentence, onRetry reads again. */
export function Settings({ tab, tick = 0, who, tenancy, start, tenancyState = "ready", tenancyError = null, onRetry = () => location.reload() }: { tab: SettingsTab; repos?: string[]; tick?: number; who: WhoAmI | null; tenancy: boolean; start: ReactNode; tenancyState?: "loading" | "ready" | "error"; tenancyError?: string | null; onRetry?: () => void }) {
  const tabs = settingsTabsOf(tenancy, who);
  const shown: SettingsTab = tabs.some(([k]) => k === tab) ? tab : "hub";
  const away = tab !== shown && (tab === "people" || tab === "access");
  const noConnections = tab === "connections" && shown !== "connections";
  let body: ReactNode;
  if (away && tenancyState === "loading") body = <Loading what="Reading who may use this Hub" />;
  else if (away && tenancyState === "error") body = <div><div className="err" role="alert">{plainScope(tenancyError ?? "Who may use this Hub could not be read.")}</div><div className="btns"><button type="button" className="btn" onClick={onRetry}>Try again</button></div></div>;
  else if (noConnections) body = <ConnectNotAllowed />;
  else if (away) body = <EmptyState say={tenancy ? "These pages are for admins of the organisation and the owner of this Hub." : "Organisations are not turned on for this Hub, so there are no people or limits to set here."} next={<a className="btn" href="#settings/hub">Go to This Hub</a>} />;
  else if (shown === "hub") body = <Hub tick={tick} who={who} />;
  else if (shown === "connections") body = <Connect />;
  else if (shown === "runners") body = <Runners tick={tick} />;
  else if (shown === "people") body = <><PeopleLimits who={who} tick={tick} /><PeopleNames who={who} /></>;
  else if (shown === "access") body = <Access who={who} />;
  else if (shown === "real") body = <div className="card"><h2>What is real today</h2><Real /></div>;
  else body = <>{start}</>;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">This Hub, who may use it, and what this machine offers for new work.</p>
        <nav className="tabs" aria-label="Settings">
          {tabs.map(([k, label]) => <a key={k} href={`#settings/${k}`} aria-current={shown === k ? "page" : undefined}>{label}</a>)}
        </nav>
        {body}
      </div>
    </section>
  );
}
