// The safety of one run on its page: one plain sentence first (which sessions reached which hosts, what was refused), the detail on expand, and the run's trust state.
// New file: no component owns what a run reached or whether its facts may be trusted. Reads GET /v1/runs/:source/:run/safety; marking a run not trusted is a person's act.
import { useEffect, useState } from "react";
import { distrustRun, getRunSafety, type RunSafety } from "../api";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { Loading, Said } from "./Shell";

const s = (n: number): string => (n === 1 ? "" : "s");
const COUNT_WORDS: [keyof NonNullable<RunSafety["watch"][number]["counts"]>, string][] = [["refused_hosts", "refused host"], ["refused_requests", "refused request"], ["denied_commands", "denied command"], ["credential_reads", "credential read"], ["far_edits", "edit far from the task"]];

/** The first line, in plain words. A process-tier run kept no network record: it says so and never shows an empty table. */
export function safetySentence(x: RunSafety): string {
  const n = x.agents.length, sessions = `${n} session${s(n)}`;
  if (x.network.source === "none") return `${n === 0 ? "No session was recorded" : sessions}; this run's network was not recorded, so what it reached is not known.`;
  const hosts = x.network.reached.length, refusedTimes = x.network.refused.reduce((a, r) => a + r.count, 0);
  const reached = `${sessions} reached ${hosts} host${s(hosts)}`;
  if (x.network.refused.length === 0) return `${reached}; nothing was refused.`;
  const one = x.network.refused.length === 1;
  return `${reached}; ${one ? "1 host was" : `${x.network.refused.length} hosts were`} refused ${refusedTimes} time${s(refusedTimes)}.`;
}

function Hosts({ title, rows, bytes }: { title: string; rows: { host: string; count: number; bytes?: number }[]; bytes?: boolean }) {
  return (
    <div className="blk">
      <h4>{title}</h4>
      {rows.length === 0 ? <p className="sub">None.</p> : (
        <table className="tbl"><thead><tr><th>Host</th><th>Requests</th>{bytes ? <th>Bytes</th> : null}</tr></thead>
          <tbody>{rows.map((r) => <tr key={r.host}><td className="mono clip">{r.host}</td><td>{r.count}</td>{bytes ? <td>{r.bytes ?? 0}</td> : null}</tr>)}</tbody></table>
      )}
    </div>
  );
}

function Trust({ source, run, x, onDone }: { source: string; run: string; x: RunSafety["trust"]; onDone: () => void }) {
  const [asking, setAsking] = useState(false), [why, setWhy] = useState("");
  const [after, setAfter] = useState<{ withdrawn: string[]; used_by: string[] } | null>(null);
  const { busy, said, act } = useAct(onDone);
  if (x.state === "not_trusted") {
    return <div className="blk"><h4>Trust</h4><p className="plain">Marked as not trusted{x.by ? ` by ${x.by}` : ""}{x.at ? `, ${ago(x.at)}` : ""}{x.why ? `: ${x.why}` : "."}</p>{after ? <Withdrawn a={after} /> : null}</div>;
  }
  const go = (): void => void act(async () => {
    const r = await distrustRun(source, run, why.trim());
    setAfter({ withdrawn: r.withdrawn ?? [], used_by: r.used_by ?? [] });
    setAsking(false);
    return "Marked as not trusted.";
  });
  return (
    <div className="blk"><h4>Trust</h4>
      <p className="plain">Nothing has marked this run as not trusted.</p>
      {asking ? (
        <>
          <label className="sub" htmlFor={`why-${run}`}>Why is it not trusted?</label>
          <textarea id={`why-${run}`} className="inl" value={why} onChange={(e) => setWhy(e.target.value)} maxLength={500} />
          <div className="btns"><button type="button" className="btn pri" disabled={busy || why.trim() === ""} onClick={go}>Mark as not trusted</button><button type="button" className="btn" disabled={busy} onClick={() => setAsking(false)}>Cancel</button></div>
        </>
      ) : <div className="btns"><button type="button" className="btn" onClick={() => setAsking(true)}>Mark as not trusted</button></div>}
      <Said said={said} />
      {after ? <Withdrawn a={after} /> : null}
    </div>
  );
}

function Withdrawn({ a }: { a: { withdrawn: string[]; used_by: string[] } }) {
  return (
    <>
      <p className="plain">{a.withdrawn.length === 0 ? "No facts were withdrawn on this machine." : `${a.withdrawn.length} fact${s(a.withdrawn.length)} this run made ${a.withdrawn.length === 1 ? "is" : "are"} withdrawn: ${a.withdrawn.join(", ")}.`}</p>
      <p className="plain">{a.used_by.length === 0 ? "No other run used them." : `${a.used_by.length} run${s(a.used_by.length)} used them: ${a.used_by.join(", ")}.`}</p>
    </>
  );
}

export interface SafetyViewProps { x: RunSafety | null; error: string | null; source: string; run: string; onChanged: () => void }
/** Pure in its props. */
export function SafetyView({ x, error, source, run, onChanged }: SafetyViewProps) {
  if (!x) return error ? <div className="err" role="alert">{error}</div> : <Loading what="Reading what this run reached" />;
  const none = x.network.source === "none";
  return (
    <div className="card">
      <p className="plain" role="status">{safetySentence(x)}{x.trust.state === "not_trusted" ? " Marked as not trusted." : ""}</p>
      <details>
        <summary>What it reached, who acted and what was watched</summary>
        <div className="blk first"><h4>Agents</h4>
          {x.agents.length === 0 ? <p className="sub">No session was recorded.</p> : (
            <table className="tbl"><thead><tr><th>Role</th><th>Acts for</th><th>Stage</th><th>Started</th></tr></thead>
              <tbody>{x.agents.map((a) => <tr key={a.agent_id}><td>{a.role}</td><td className="clip">{a.acts_for}</td><td>{a.stage ?? ""}</td><td>{ago(a.started)}</td></tr>)}</tbody></table>
          )}
        </div>
        {none ? <div className="blk"><h4>Network</h4><p className="plain">The network of this run was not recorded, because its sessions ran as plain processes. What they reached is not known.</p></div> : (
          <>
            <Hosts title="Hosts reached" rows={x.network.reached} bytes />
            <Hosts title="Hosts refused" rows={x.network.refused} />
            <p className="sub">{x.network.commands} command{s(x.network.commands)} run, {x.network.denied} denied.</p>
          </>
        )}
        <div className="blk"><h4>What the watch noted</h4>
          {x.watch.length === 0 ? <p className="sub">The watch noted nothing.</p> : (
            <ul className="plainlist">{x.watch.map((w, i) => (
              <li key={`${w.at}-${i}`}>{w.kind === "paused" ? "Paused the run" : w.kind === "noted" ? "Noted" : "Counted"} {ago(w.at)}{w.why ? `: ${w.why}` : ""}{!w.why && w.counts ? `: ${COUNT_WORDS.filter(([k]) => w.counts![k] > 0).map(([k, word]) => `${w.counts![k]} ${word}${s(w.counts![k])}`).join(", ")}` : ""}</li>
            ))}</ul>
          )}
        </div>
        <p className="plain">The trace of this run, with its path and timeline, is on <a className="lnk" href={`#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}/overview`}>the run's Overview</a>.</p>
        {x.network.log_sha256 ? <p className="sub">Network log fingerprint <span className="mono">{x.network.log_sha256.slice(0, 16)}</span></p> : null}
        <Trust source={source} run={run} x={x.trust} onDone={onChanged} />
      </details>
    </div>
  );
}

export function Safety({ source, run, tick }: { source: string; run: string; tick?: unknown }) {
  const [x, setX] = useState<RunSafety | null>(null), [error, setError] = useState<string | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    getRunSafety(source, run).then((r) => { if (live) { setX(r); setError(null); } }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [source, run, tick, again]);
  return <SafetyView x={x} error={error} source={source} run={run} onChanged={() => setAgain((n) => n + 1)} />;
}
