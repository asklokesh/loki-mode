// Runners (#runners): one row per source that reports runs here, from GET /v1/runners. An older control service does not serve that
// route; the page then says so instead of showing anything made up.
import { useEffect, useState } from "react";
import { getRunners, notServed, type Runner } from "../api";
import { ago } from "../lib/model";

export function Runners({ tick = 0 }: { tick?: number }) {
  const [st, setSt] = useState<{ rows: Runner[] | null; err: string | null; missing: boolean }>({ rows: null, err: null, missing: false });
  useEffect(() => {
    let alive = true;
    getRunners().then((r) => { if (alive) setSt({ rows: r.runners, err: null, missing: false }); })
      .catch((e: unknown) => { if (alive) setSt({ rows: null, err: (e as Error).message, missing: notServed(e) }); });
    return () => { alive = false; };
  }, [tick]);
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">A runner is anything that runs Loki and reports here: a laptop, a container, a cluster job, a CI step.</p>
        {st.missing ? <div className="card"><p className="plain">This control service does not list runners yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</p></div>
          : st.err ? <div className="err" role="status">{st.err}</div>
          : st.rows === null ? <div className="empty">Loading</div>
          : st.rows.length === 0 ? <div className="card"><p className="plain">No runner has reported a run here yet.</p></div>
          : (
            <div className="card flush">
              <div className="tw"><table>
                <thead><tr><th>Runner</th><th>Version</th><th className="num">Running</th><th className="num">Runs</th><th>Last heard</th></tr></thead>
                <tbody>{st.rows.map((r) => (
                  <tr key={r.id}><td><b>{r.name}</b></td><td className="mono">{r.version ?? "not recorded"}</td><td className="num">{r.running}</td><td className="num">{r.runs_total}</td><td>{r.last_event_at ? ago(r.last_event_at) : "never"}</td></tr>
                ))}</tbody>
              </table></div>
            </div>
          )}
      </div>
    </section>
  );
}
