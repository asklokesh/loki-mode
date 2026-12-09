// Runners (#runners): one row per source that reports runs here, from GET /v1/runners, plus how to add one (the two settings a runner reads:
// LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN) and the projects the serving machine's registry knows (GET /v1/fleet/summary). An older control
// service does not serve /v1/runners; the page then says so instead of showing anything made up.
import { useEffect, useState } from "react";
import { getRunners, notServed, type Runner } from "../api";
import { ago } from "../lib/model";
import { hubGet, usd } from "../lib/pages";

export interface FleetSummary { total_runs: number; running_runs: number; stopped_runs: number; total_cost_usd: number | null; total_cost_partial: boolean }
const getFleetSummary = (): Promise<FleetSummary> => hubGet<FleetSummary>("/v1/fleet/summary");

export interface RunnersData { rows: Runner[] | null; err: string | null; missing: boolean; fleet: FleetSummary | null }

const doing = (r: Runner): string => (r.running > 0 ? `${r.running} run${r.running === 1 ? "" : "s"}` : "idle");

/** The page, pure in its props. origin is this page's own address, the value LOKI_CONTROL_URL takes; null when it cannot be read. */
export function RunnersView({ d, origin }: { d: RunnersData; origin: string | null }) {
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">A runner is anything that runs Loki and reports here: a laptop, a container, a cluster job, a CI step. The Hub itself runs no code.</p>
        {d.missing ? <div className="card"><p className="plain">This control service does not list runners yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</p></div>
          : d.err ? <div className="err" role="status">{d.err}</div>
          : d.rows === null ? <div className="empty">Loading</div>
          : d.rows.length === 0 ? <div className="card"><p className="plain">No runner has reported a run here yet. Add one with the two settings below.</p></div>
          : (
            <div className="card flush">
              <div className="tw"><table>
                <thead><tr><th>Runner</th><th>Version</th><th>Doing</th><th className="num">Runs</th><th>Last heard</th></tr></thead>
                <tbody>{d.rows.map((r) => (
                  <tr key={r.id}><td><b style={{ fontWeight: 500 }}>{r.name}</b></td><td className="mono">{r.version ?? "not recorded"}</td><td>{doing(r)}</td><td className="num">{r.runs_total}</td><td>{r.last_event_at ? ago(r.last_event_at) : "never"}</td></tr>
                ))}</tbody>
              </table></div>
            </div>
          )}
        <p className="note">Each row is one source that sent runs here, read from what those runs recorded. Loki keeps no separate runner registry: no heartbeat, capacity or version check is shown, because none is recorded.</p>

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
  const [d, setD] = useState<RunnersData>({ rows: null, err: null, missing: false, fleet: null });
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<RunnersData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    getRunners().then((r) => put({ rows: r.runners, err: null, missing: false }))
      .catch((e: unknown) => put({ rows: null, err: (e as Error).message, missing: notServed(e) }));
    getFleetSummary().then((f) => put({ fleet: typeof f.total_runs === "number" && f.total_runs > 0 ? f : null })).catch(() => put({ fleet: null }));
    return () => { alive = false; };
  }, [tick]);
  let origin: string | null = null;
  try { origin = globalThis.location?.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : null; } catch { origin = null; }
  return <RunnersView d={d} origin={origin} />;
}
