// Settings: the dashboard service itself (#743: version, PID, restarts, Restart and Stop), then a read-only view of the providers on this machine
// and each repository's project knowledge (CLAUDE.md and notes).
import { useEffect, useRef, useState } from "react";
import { getHealth, getKnowledge, getProviders, getService, restartService, stopService, type ProviderRow, type RepoKnowledge, type ServiceInfo } from "../api";
import { releaseLine, restartsLine, serviceText, SERVICE_HINT, type ServicePhase } from "../lib/model";

/** The Dashboard block. Restart: the service exits and its wrapper starts a new one on the same port; this page polls /health every 500 ms for up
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
  const line = info ? restartsLine(info.restarts) : "";
  return (
    <div className="card"><h3>Dashboard</h3>
      {err ? <div className="err">{err}</div> : info === null ? <div className="empty">Loading</div> : (
        <>
          <dl className="kv">
            <dt>Version</dt><dd>{info.version}{info.installed_version !== "unknown" && info.installed_version !== info.version ? ` (installed ${info.installed_version})` : ""}{releaseLine(info) ? <span className="note"> {releaseLine(info)}. To update, run npm i -g loki-mode (or bun install -g loki-mode), then restart this Hub.</span> : null}</dd>
            <dt>Process</dt><dd>pid {info.pid}{info.keeper_pid ? `, kept up by pid ${info.keeper_pid}` : ""}</dd>
            <dt>Running since</dt><dd>{info.started_at ? new Date(info.started_at).toLocaleString() : "unknown"}</dd>
            {line ? <><dt>Restarts</dt><dd>{line}</dd></> : null}
          </dl>
          <div className="acts">
            <button className="btn pri" disabled={busy || !info.supervised} onClick={() => void restart()}>Restart</button>
            {confirm
              ? <><button className="btn" onClick={() => void stop()}>Stop it</button><button className="btn" onClick={() => setConfirm(false)}>Keep it running</button></>
              : <button className="btn" disabled={busy || !info.supervised} onClick={() => setConfirm(true)}>Stop</button>}
          </div>
          <p className="hint" role="status" aria-live="polite" style={{ marginTop: 10 }}>{!info.supervised ? serviceText("unsupervised") : msg || (confirm ? "Stop the dashboard? It stays down until the next `loki start` or `loki dashboard`." : SERVICE_HINT)}</p>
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
    getKnowledge(repo).then(setKnow).catch((e: Error) => setKerr(e.message));
  }, [repo]);
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">The dashboard service, and what this machine offers for new work.</p>
        <Dashboard tick={tick} />
        <div className="card"><h3>Providers</h3>
          {err ? <div className="err">{err}</div> : rows === null ? <div className="empty">Loading</div> : (
            <div className="tw"><table><thead><tr><th>Provider</th><th>Installed</th><th>Signed in</th><th>Planning</th><th>Development</th><th>Fast</th></tr></thead>
              <tbody>{rows.map((p) => <tr key={p.id}><td>{p.id}</td><td>{p.installed ? (p.version ?? "yes") : "no"}</td><td>{p.auth_present ? "key set" : "no key in env"}</td><td>{p.tiers.planning ?? ""}</td><td>{p.tiers.development ?? ""}</td><td>{p.tiers.fast ?? ""}</td></tr>)}</tbody></table></div>
          )}
        </div>
        <div className="card"><h3>Project knowledge</h3>
          {repos.length === 0 ? <div className="empty">No repository seen yet.</div> : (
            <>
              <label className="hint" htmlFor="kr">Repository </label>
              <select id="kr" className="inp" value={repo} onChange={(e) => setRepo(e.target.value)} style={{ maxWidth: 360 }}>{repos.map((r) => <option key={r} value={r}>{r}</option>)}</select>
              {kerr ? <div className="err">{kerr}</div> : know === null ? <div className="empty">Loading</div> : (
                <dl className="kv" style={{ marginTop: 14 }}>
                  {know.instructions.length === 0 ? <><dt>Instructions</dt><dd>none found</dd></> : know.instructions.map((i) => <><dt key={`k${i.path}`}>Instructions</dt><dd key={i.path}>{i.path} ({i.bytes} bytes{i.truncated ? ", truncated" : ""})</dd></>)}
                  {know.notes.map((n) => <><dt key={`n${n.path}`}>Note</dt><dd key={n.path}>{n.path} ({n.bytes} bytes)</dd></>)}
                </dl>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
