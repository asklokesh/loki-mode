// Settings: the Hub itself (#743: version, Restart and Stop; the process ids sit under Details), then a read-only view of the providers on this machine
// and each repository's project knowledge (CLAUDE.md and notes).
import { Fragment, useEffect, useRef, useState } from "react";
import { HttpError, getHealth, getKnowledge, getProviders, getService, restartService, stopService, type ProviderRow, type RepoKnowledge, type ServiceInfo } from "../api";
import { releaseLine, restartsLine, serviceText, SERVICE_HINT, type ServicePhase } from "../lib/model";
import { Connect } from "./Connect";
import { Real } from "./Real";
import { Loading, Say } from "./Shell";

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
      <div className="tw"><table><thead><tr><th>Provider</th><th>Installed</th><th>API key</th><th>Planning</th><th>Development</th><th>Fast</th></tr></thead>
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

export function Settings({ repos, tick = 0 }: { repos: string[]; tick?: number }) {
  const [rows, setRows] = useState<ProviderRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [repo, setRepo] = useState("");
  const [know, setKnow] = useState<RepoKnowledge | null>(null);
  const [kerr, setKerr] = useState<string | null>(null);
  useEffect(() => { getProviders().then((p) => setRows(p.providers)).catch((e: Error) => setErr(e.message)); }, []);
  useEffect(() => { if (!repo && repos[0]) setRepo(repos[0]); }, [repos, repo]);
  useEffect(() => {
    if (!repo) return;
    setKnow(null); setKerr(null);
    getKnowledge(repo).then(setKnow).catch((e: unknown) => setKerr(e instanceof HttpError && e.code === "repo_unknown" ? "Loki found no copy of this repository on this machine, so it cannot read its instructions and notes." : (e as Error).message));
  }, [repo]);
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">This Hub, and what this machine offers for new work.</p>
        <Dashboard tick={tick} />
        <div className="card"><h2>Providers</h2>
          {err ? <div className="err">{err}</div> : <ProvidersTable rows={rows} />}
        </div>
        <details className="card"><summary><b>Deploy and connect</b></summary><Connect /></details>
        <details className="card"><summary><b>What is real today</b></summary><Real /></details>
        <div className="card"><h2>Project knowledge</h2>
          {repos.length === 0 ? <p className="plain">No repository to choose yet. One is listed here when this Hub knows the name of a repository or folder Loki worked in.</p> : (
            <>
              <label className="hint" htmlFor="kr">Repository </label>
              <select id="kr" className="inp" value={repo} onChange={(e) => setRepo(e.target.value)} style={{ maxWidth: 360 }}>{repos.map((r) => <option key={r} value={r}>{r}</option>)}</select>
              {kerr ? <p className="plain">{kerr}</p> : know === null ? <Loading what="Reading its instructions and notes" rows={2} /> : (
                <dl className="kv" style={{ marginTop: 14 }}>
                  {know.instructions.length === 0 ? <><dt>Instructions</dt><dd>none found</dd></> : know.instructions.map((i) => <Fragment key={i.path}><dt>Instructions</dt><dd>{i.path} ({i.bytes} bytes{i.truncated ? ", shown in part" : ""})</dd></Fragment>)}
                  {know.notes.map((n) => <Fragment key={n.path}><dt>Note</dt><dd>{n.path} ({n.bytes} bytes)</dd></Fragment>)}
                </dl>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
