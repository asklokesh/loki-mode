// Runners (#runners): the runner registry from GET /v1/runners (server routes/runners.ts): every machine that reports here, its kind, version and
// whether it is behind the newest one reporting, what it is running (and a queue worker's slots), when it was last heard and whether it is live, quiet
// or gone. "Forget" on a gone runner calls DELETE /v1/runners/:id (the owner's only). Runs from an older Loki that reports no identity show as one
// unnamed row per source. Also how to add a runner (LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN) and the serving machine's projects (GET /v1/fleet/summary).
import { useEffect, useState } from "react";
import { forgetRunner, getRunners, notServed, probeWhoami, type Runner, type RunnersResponse } from "../api";
import { ago } from "../lib/model";
import { hubGet, usd } from "../lib/pages";

export interface FleetSummary { total_runs: number; running_runs: number; stopped_runs: number; total_cost_usd: number | null; total_cost_partial: boolean }
const getFleetSummary = (): Promise<FleetSummary> => hubGet<FleetSummary>("/v1/fleet/summary");

export interface RunnersData { rows: Runner[] | null; thresholds: RunnersResponse["thresholds"] | null; err: string | null; missing: boolean; fleet: FleetSummary | null }

const KIND_WORD: Record<string, string> = { cli: "a person's CLI", queue: "queue worker", ci: "CI", unknown: "runs with no runner identity" };
const doing = (r: Runner): string => {
  const runs = r.running > 0 ? `${r.running} run${r.running === 1 ? "" : "s"}` : "idle";
  return r.capacity !== null ? `${runs}, ${r.holding ?? 0} of ${r.capacity} slot${r.capacity === 1 ? "" : "s"} held` : runs;
};
const STATE_CLASS = { live: "chip ok", quiet: "chip idle", gone: "chip warn" } as const;
const mins = (s: number): string => (s % 3600 === 0 ? `${s / 3600} hour${s === 3600 ? "" : "s"}` : `${Math.round(s / 60)} minutes`);
/** Only a reported runner that is gone can be forgotten, and only by the owner: the button is not drawn otherwise. */
export const canForget = (r: Runner, owner: boolean): boolean => owner && r.identity === "reported" && r.state === "gone";

/** The page, pure in its props. origin is this page's own address, the value LOKI_CONTROL_URL takes; null when it cannot be read. */
export function RunnersView({ d, origin, owner = true, busy = null, msg = null, onForget = () => {} }: { d: RunnersData; origin: string | null; owner?: boolean; busy?: string | null; msg?: { t: string; bad: boolean } | null; onForget?: (id: string) => void }) {
  const th = d.thresholds;
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">A runner is anything that runs Loki and reports here: a laptop, a container, a cluster job, a CI step. The Hub itself runs no code.</p>
        {d.missing ? <div className="card"><p className="plain">This control service does not list runners yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</p></div>
          : d.err ? <div className="err" role="status">{d.err}</div>
          : d.rows === null ? <div className="empty">Loading</div>
          : d.rows.length === 0 ? <div className="card"><p className="plain">No runner has reported here yet. Add one with the two settings below.</p></div>
          : (
            <div className="card flush">
              <div className="tw"><table>
                <thead><tr><th>Runner</th><th>Kind</th><th>Version</th><th>Doing</th><th>Last heard</th><th>State</th><th /></tr></thead>
                <tbody>{d.rows.map((r) => (
                  <tr key={r.id}>
                    <td><b style={{ fontWeight: 500 }}>{r.name}</b></td>
                    <td>{KIND_WORD[r.kind] ?? r.kind}</td>
                    <td className="mono">{r.version ?? "not reported"}{r.version_behind ? <span className="dim"> behind the newest</span> : null}</td>
                    <td>{doing(r)}</td>
                    <td title={r.last_heard_at}>{r.identity === "none" ? `last run ${ago(r.last_heard_at)}` : ago(r.last_heard_at)}</td>
                    <td><span className={STATE_CLASS[r.state] ?? "chip idle"}>{r.state}</span></td>
                    <td>{canForget(r, owner) ? <button className="btn ghost" disabled={busy !== null} onClick={() => onForget(r.id)}>{busy === r.id ? "Forgetting" : "Forget"}</button> : null}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            </div>
          )}
        {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
        <p className="note">A runner reports itself when a run starts and every minute while it works.{th ? ` Live: heard in the last ${mins(th.live_s)}. Quiet: heard within ${mins(th.gone_s)}. Gone: older; only a gone runner can be forgotten, and a later report brings it back.` : ""} Runs from an older Loki that does not report itself are grouped by where they came from.</p>

        <div className="grid2">
          <div className="card">
            <h3>Add a runner</h3>
            <p className="plain">Two settings make any Loki report here. Nothing else changes about how people use the CLI.</p>
            <pre className="cmd"><span className="c"># on the laptop, in CI, or in the pod spec</span>{"\n"}export LOKI_CONTROL_URL={origin ?? "<this Hub's address>"}{"\n"}export LOKI_CONTROL_TOKEN=...   <span className="c"># a token this Hub accepts</span>{"\n"}loki start owner/repo#123</pre>
          </div>
          <div className="card">
            <h3>If the Hub is down</h3>
            <p className="plain">A run never waits for the Hub. It keeps working and keeps its record and signed receipt on disk. To send what did not arrive, run this in the repository once the Hub is back:</p>
            <pre className="cmd">loki control backfill</pre>
          </div>
        </div>

        {d.fleet ? (
          <div className="card">
            <h3>Projects on the machine that serves this page</h3>
            <p className="plain">From that machine's own Loki project registry, not from reports. It counts every project Loki has run there.</p>
            <div className="grid3">
              <div className="fact"><div className="k">Projects</div><div className="v">{d.fleet.total_runs}</div></div>
              <div className="fact"><div className="k">Running now</div><div className="v">{d.fleet.running_runs}</div></div>
              <div className="fact"><div className="k">Measured spend</div><div className="v">{d.fleet.total_cost_usd !== null ? usd(d.fleet.total_cost_usd) : "not measured"}</div>{d.fleet.total_cost_partial ? <div className="s">some projects have no measured cost</div> : null}</div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function Runners({ tick = 0 }: { tick?: number }) {
  const [d, setD] = useState<RunnersData>({ rows: null, thresholds: null, err: null, missing: false, fleet: null });
  const [owner, setOwner] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<RunnersData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getRunners().then((r) => put({ rows: r.runners, thresholds: r.thresholds, err: null, missing: false }))
      .catch((e: unknown) => put({ rows: null, err: (e as Error).message, missing: notServed(e) }));
    getFleetSummary().then((f) => put({ fleet: typeof f.total_runs === "number" && f.total_runs > 0 ? f : null })).catch(() => put({ fleet: null }));
    // With tenancy on, only the owner may forget; tenancy off (no whoami route) means this page is the owner's.
    void probeWhoami().then(({ status, body }) => { if (alive) setOwner(!(status === 200 && (body as { kind?: string } | null)?.kind !== "owner")); });
    return () => { alive = false; };
  }, [tick, again]);
  const forget = (id: string): void => {
    setBusy(id); setMsg(null);
    forgetRunner(id).then(() => setMsg({ t: "Forgotten. If it reports again it comes back.", bad: false }), (e: unknown) => setMsg({ t: (e as Error).message, bad: true }))
      .finally(() => { setBusy(null); setAgain((n) => n + 1); });
  };
  let origin: string | null = null;
  try { origin = globalThis.location?.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : null; } catch { origin = null; }
  return <RunnersView d={d} origin={origin} owner={owner} busy={busy} msg={msg} onForget={forget} />;
}
