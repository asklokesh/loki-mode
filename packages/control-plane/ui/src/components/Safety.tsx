// The safety of one run on its page: one plain sentence first (which sessions reached which hosts, what was refused), the detail on expand, and the run's trust state.
// New file: no component owns what a run reached or whether its facts may be trusted. Reads GET /v1/runs/:source/:run/safety; marking a run not trusted is a person's act.
import { useEffect, useState } from "react";
import { distrustRun, getRunSafety, type RunSafety } from "../api";
import { useAct } from "../lib/data";
import { ago } from "../lib/model";
import { Button, TextArea } from "./Controls";
import { ErrorNote, Loading, Note } from "./Status";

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
    <div className="lk-sect">
      <h2 className="lk-h2">{title}</h2>
      {rows.length === 0 ? <p className="lk-f3 lk-sm">None.</p> : (
        <ul className="lk-text">{rows.map((r) => <li key={r.host}><span className="lk-mono">{r.host}</span>: {r.count} request{s(r.count)}{bytes ? `, ${r.bytes ?? 0} bytes` : ""}</li>)}</ul>
      )}
    </div>
  );
}

function Trust({ source, run, x, onDone }: { source: string; run: string; x: RunSafety["trust"]; onDone: () => void }) {
  const [asking, setAsking] = useState(false), [why, setWhy] = useState("");
  const [after, setAfter] = useState<{ withdrawn: string[]; used_by: string[] } | null>(null);
  const { busy, said, act } = useAct(onDone);
  if (x.state === "not_trusted") {
    return <div className="lk-sect"><h2 className="lk-h2">Trust</h2><p className="lk-text">Marked as not trusted{x.by ? ` by ${x.by}` : ""}{x.at ? `, ${ago(x.at)}` : ""}{x.why ? `: ${x.why}` : "."}</p>{after ? <Withdrawn a={after} /> : null}</div>;
  }
  const go = (): void => void act(async () => {
    const r = await distrustRun(source, run, why.trim());
    setAfter({ withdrawn: r.withdrawn ?? [], used_by: r.used_by ?? [] });
    setAsking(false);
    return "Marked as not trusted.";
  });
  return (
    <div className="lk-sect"><h2 className="lk-h2">Trust</h2>
      <p className="lk-text">Nothing has marked this run as not trusted.</p>
      {asking ? (
        <>
          <TextArea kind="text" label="Why is it not trusted?" value={why} onChange={(e) => setWhy(e.target.value)} maxLength={500} />
          <div className="lk-line"><Button kind="harm" busy={busy} disabled={why.trim() === ""} reason="Say why first" onClick={go}>Mark as not trusted</Button><Button disabled={busy} onClick={() => setAsking(false)}>Cancel</Button></div>
        </>
      ) : <div className="lk-line"><Button kind="harm" onClick={() => setAsking(true)}>Mark as not trusted</Button></div>}
      {said ? <Note tone={said.bad ? "bad" : "ok"}>{said.t}</Note> : null}
      {after ? <Withdrawn a={after} /> : null}
    </div>
  );
}

function Withdrawn({ a }: { a: { withdrawn: string[]; used_by: string[] } }) {
  return (
    <>
      <p className="lk-text">{a.withdrawn.length === 0 ? "No facts were withdrawn on this machine." : `${a.withdrawn.length} fact${s(a.withdrawn.length)} this run made ${a.withdrawn.length === 1 ? "is" : "are"} withdrawn: ${a.withdrawn.join(", ")}.`}</p>
      <p className="lk-text">{a.used_by.length === 0 ? "No other run used them." : `${a.used_by.length} run${s(a.used_by.length)} used them: ${a.used_by.join(", ")}.`}</p>
    </>
  );
}

export interface SafetyViewProps { x: RunSafety | null; error: string | null; source: string; run: string; onChanged: () => void }
/** Pure in its props. */
export function SafetyView({ x, error, source, run, onChanged }: SafetyViewProps) {
  if (!x) return error ? <ErrorNote title="Could not read what this run reached" what={error} /> : <Loading what="Reading what this run reached" />;
  const none = x.network.source === "none";
  return (
    <div className="lk-sect">
      <p className="lk-text" role="status">{safetySentence(x)}{x.trust.state === "not_trusted" ? " Marked as not trusted." : ""}</p>
      <details>
        <summary className="lk-tap">What it reached, who acted and what was watched</summary>
        <div className="lk-sect"><h2 className="lk-h2">Agents</h2>
          {x.agents.length === 0 ? <p className="lk-f3 lk-sm">No session was recorded.</p> : (
            <ul className="lk-text">{x.agents.map((a) => <li key={a.agent_id}>{a.role} acts for {a.acts_for}{a.stage ? `, in ${a.stage}` : ""}, started {ago(a.started)}</li>)}</ul>
          )}
        </div>
        {none ? <div className="lk-sect"><h2 className="lk-h2">Network</h2><p className="lk-text">The network of this run was not recorded, because its sessions ran as plain processes. What they reached is not known.</p></div> : (
          <>
            <Hosts title="Hosts reached" rows={x.network.reached} bytes />
            <Hosts title="Hosts refused" rows={x.network.refused} />
            <p className="lk-f3 lk-sm">{x.network.commands} command{s(x.network.commands)} run, {x.network.denied} denied.</p>
          </>
        )}
        <div className="lk-sect"><h2 className="lk-h2">What the watch noted</h2>
          {x.watch.length === 0 ? <p className="lk-f3 lk-sm">The watch noted nothing.</p> : (
            <ul className="lk-text">{x.watch.map((w, i) => (
              <li key={`${w.at}-${i}`}>{w.kind === "paused" ? "Paused the run" : w.kind === "noted" ? "Noted" : "Counted"} {ago(w.at)}{w.why ? `: ${w.why}` : ""}{!w.why && w.counts ? `: ${COUNT_WORDS.filter(([k]) => w.counts![k] > 0).map(([k, word]) => `${w.counts![k]} ${word}${s(w.counts![k])}`).join(", ")}` : ""}</li>
            ))}</ul>
          )}
        </div>
        <p className="lk-text">The trace of this run, with its path and timeline, is on <a className="lk-link" href={`#run/${encodeURIComponent(source)}/${encodeURIComponent(run)}/overview`}>the run's Overview</a>.</p>
        {x.network.log_sha256 ? <p className="lk-f3 lk-sm">Network log fingerprint <span className="lk-mono">{x.network.log_sha256.slice(0, 16)}</span></p> : null}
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
