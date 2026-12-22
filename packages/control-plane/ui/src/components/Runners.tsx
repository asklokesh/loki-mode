// Runners (#runners): the runner registry from GET /v1/runners (server routes/runners.ts): every machine that reports here, its kind, version and
// whether it is behind the newest one reporting, what it is running (and a queue worker's slots), when it was last heard and whether it is live, quiet
// or gone. "Forget" on a gone runner calls DELETE /v1/runners/:id (the owner's only). Runs that carry no runner identity show as one row per source.
// RELEASE C: where it runs, its pool and repositories, filters and group-by from the hash query (#runners?state=live&group=pool), gone runners hidden
// unless asked for (with their count), and the serving machine's projects counted from folders that still exist (GET /v1/fleet/summary), with
// "Running now" from the runs store, the same count as the Running list.
import { useEffect, useState } from "react";
import { forgetRunner, getRunners, getWork, notServed, probeWhoami, type Runner, type RunnersResponse } from "../api";
import { ago } from "../lib/model";
import { hubGet, usd } from "../lib/pages";
import { setQuery, useRoute } from "../lib/router";
import { FilterBar, filterValues, type FilterSpec } from "./FilterBar";
import { StopPanel } from "./StopPanel";

export interface FleetSummary { /** the projects */ total_runs: number; /** the runs of all of them */ every_run?: number; running_runs: number; stopped_runs: number; total_cost_usd: number | null; total_cost_partial: boolean; skipped_folders?: number }
const getFleetSummary = (): Promise<FleetSummary> => hubGet<FleetSummary>("/v1/fleet/summary");

export interface RunnersData { rows: Runner[] | null; thresholds: RunnersResponse["thresholds"] | null; err: string | null; missing: boolean; fleet: FleetSummary | null; hiddenGone?: number; runningNow?: number | null }

const KIND_WORD: Record<string, string> = { cli: "a person's CLI", queue: "queue worker", ci: "CI", unknown: "no runner identity reported" };
const WHERE_WORD: Record<string, string> = { machine: "machine", container: "container", pod: "pod", ci: "CI job" };
export type RunnerGroup = "none" | "pool" | "repo" | "where";
/** The runner filters a person can pick, with choices from the rows on screen (a picked value stays listed). Pure. */
export function runnerSpecs(rows: readonly Runner[]): FilterSpec[] {
  const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return [
    { key: "state", label: "State", options: ["live", "quiet", "gone"].map((v) => ({ value: v, label: v })) },
    { key: "repo", label: "Repository", options: uniq(rows.flatMap((r) => r.repos ?? [])).map((v) => ({ value: v, label: v })) },
    { key: "where", label: "Where", options: uniq(rows.map((r) => r.where)).map((v) => ({ value: v, label: WHERE_WORD[v] ?? v })) },
    { key: "pool", label: "Pool", options: uniq(rows.map((r) => r.pool)).map((v) => ({ value: v, label: v })) },
    { key: "version", label: "Version", options: uniq(rows.map((r) => r.version)).map((v) => ({ value: v, label: v })) },
  ];
}
/** Rows grouped for display: one group per pool, repository (a runner with two repositories is in both) or place; "none" is one unnamed group. Pure. */
export function groupRunners(rows: readonly Runner[], by: RunnerGroup): { key: string; rows: Runner[]; live: number; quiet: number; gone: number }[] {
  const keysOf = (r: Runner): string[] => by === "pool" ? [r.pool || "no pool"] : by === "where" ? [WHERE_WORD[r.where ?? ""] ?? "not reported"] : by === "repo" ? (r.repos?.length ? r.repos : ["no repository"]) : [""];
  const m = new Map<string, Runner[]>(); for (const r of rows) for (const k of keysOf(r)) m.set(k, [...(m.get(k) ?? []), r]);
  return [...m].sort(([a], [b]) => a.localeCompare(b)).map(([key, rs]) => ({ key, rows: rs, live: rs.filter((r) => r.state === "live").length, quiet: rs.filter((r) => r.state === "quiet").length, gone: rs.filter((r) => r.state === "gone").length }));
}
const reposText = (r: Runner): string => { const x = r.repos ?? []; return x.length ? `${x.slice(0, 2).join(", ")}${x.length > 2 ? ` +${x.length - 2}` : ""}` : ""; };
const doing = (r: Runner): string => {
  const runs = r.running > 0 ? `${r.running} run${r.running === 1 ? "" : "s"}` : "idle";
  return r.capacity !== null ? `${runs}, ${r.holding ?? 0} of ${r.capacity} slot${r.capacity === 1 ? "" : "s"} held` : runs;
};
const STATE_CLASS = { live: "chip ok", quiet: "chip idle", gone: "chip warn" } as const;
const mins = (s: number): string => (s % 3600 === 0 ? `${s / 3600} hour${s === 3600 ? "" : "s"}` : `${Math.round(s / 60)} minutes`);
/** Only a reported runner that is gone can be forgotten, and only by the owner: the button is not drawn otherwise. */
export const canForget = (r: Runner, owner: boolean): boolean => owner && r.identity === "reported" && r.state === "gone";

/** The page, pure in its props. origin is this page's own address, the value LOKI_CONTROL_URL takes; null when it cannot be read. */
export function RunnersView({ d, origin, owner = true, busy = null, msg = null, onForget = () => {}, query = {}, onQuery = () => {} }: { d: RunnersData; origin: string | null; owner?: boolean; busy?: string | null; msg?: { t: string; bad: boolean } | null; onForget?: (id: string) => void; query?: Readonly<Record<string, string>>; onQuery?: (q: Record<string, string>) => void }) {
  const th = d.thresholds, specs = runnerSpecs(d.rows ?? []), values = filterValues(specs, query, "q"), group = (["pool", "repo", "where"].includes(query.group ?? "") ? query.group : "none") as RunnerGroup;
  const withGroup = (q: Record<string, string>): Record<string, string> => ({ ...q, ...(group !== "none" ? { group } : {}), ...(query.include_gone === "1" ? { include_gone: "1" } : {}) });
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">A runner is anything that runs Loki and reports here: a laptop, a container, a cluster job, a CI step. The Hub itself runs no code.</p>
        {owner ? <StopPanel /> : null}
        {d.missing ? <div className="card"><p className="plain">This control service does not list runners yet. Update Loki and restart it with <span className="cmd">loki dashboard</span>.</p></div>
          : d.err ? <div className="err" role="status">{d.err}</div>
          : d.rows === null ? <div className="empty">Loading</div>
          : (
            <>
            <FilterBar specs={specs} values={values} textKey="q" textLabel="Name or id" onChange={(v) => onQuery(withGroup(v))} />
            <div className="filter">
              <label>Group by <select value={group} onChange={(e) => onQuery({ ...values, ...(e.target.value !== "none" ? { group: e.target.value } : {}), ...(query.include_gone === "1" ? { include_gone: "1" } : {}) })} aria-label="Group runners by">
                <option value="none">Nothing</option><option value="pool">Pool</option><option value="repo">Repository</option><option value="where">Where</option></select></label>
              {(d.hiddenGone ?? 0) > 0 || query.include_gone === "1" ? <label><input type="checkbox" checked={query.include_gone === "1"} onChange={(e) => onQuery({ ...values, ...(group !== "none" ? { group } : {}), ...(e.target.checked ? { include_gone: "1" } : {}) })} /> Show gone{query.include_gone === "1" ? "" : ` (${d.hiddenGone})`}</label> : null}
            </div>
            {d.rows.length === 0 ? <div className="card"><p className="plain">{Object.keys(values).length ? "No runner matches these filters." : "No runner has reported here yet. Add one with the settings below."}</p></div> : groupRunners(d.rows, group).map((g) => (
            <div className="card flush" key={g.key || "all"}>
              {group !== "none" ? <h2 style={{ padding: "12px 16px 0" }}>{g.key} <span className="dim">{g.live} live, {g.quiet} quiet{g.gone ? `, ${g.gone} gone` : ""}</span></h2> : null}
              <div className="tw"><table>
                <thead><tr><th>Runner</th><th>Kind</th><th>Where</th><th>Pool</th><th>Repositories</th><th>Version</th><th>Doing</th><th>Last heard</th><th>State</th><th><span className="sr">Action</span></th></tr></thead>
                <tbody>{g.rows.map((r) => (
                  <tr key={r.id}>
                    <td><b style={{ fontWeight: 500 }} title={r.id}>{r.name}</b>{r.identity === "local" ? <span className="dim"> this Hub's machine</span> : r.identity === "recorded" ? <span className="dim"> from its runs</span> : null}</td>
                    <td>{KIND_WORD[r.kind] ?? r.kind}</td>
                    <td>{r.where ? WHERE_WORD[r.where] ?? r.where : <span className="dim">not reported</span>}</td>
                    <td>{r.pool ?? ""}</td>
                    <td title={(r.repos ?? []).join(", ")}>{reposText(r)}</td>
                    <td className="mono">{r.version ?? "not reported"}{r.version_behind ? <span className="dim"> behind the newest</span> : null}</td>
                    <td>{doing(r)}</td>
                    <td title={r.last_heard_at}>{r.identity !== "reported" ? `last run ${ago(r.last_heard_at)}` : ago(r.last_heard_at)}</td>
                    <td><span className={STATE_CLASS[r.state] ?? "chip idle"}>{r.state}</span></td>
                    <td>{canForget(r, owner) ? <button className="btn ghost" disabled={busy !== null} onClick={() => onForget(r.id)}>{busy === r.id ? "Forgetting" : "Forget"}</button> : null}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            </div>
            ))}
            </>
          )}
        {msg ? <p className={`msg${msg.bad ? " bad" : ""}`} role="status">{msg.t}</p> : null}
        <p className="note">A runner reports itself when a run starts and every minute while it works.{th ? ` Live: heard in the last ${mins(th.live_s)}. Quiet: heard within ${mins(th.gone_s)}. Gone: older; only a gone runner can be forgotten, and a later report brings it back.` : ""} Runs from an older Loki that does not report itself are grouped by where they came from.</p>

        <div className="grid2">
          <div className="card">
            <h2>Add a runner</h2>
            <p className="plain">Two settings make any Loki report here. Nothing else changes about how people use the CLI. A run on this Hub's own machine reports here with no settings.</p>
            <p className="plain">Names: on this machine a runner is named user@host. A remote Hub never gets a user or host name by default: it shows a neutral name made from the runner's id, with where it runs, its pool and version. Set LOKI_RUNNER_NAME (or LOKI_RUNNER_POOL) on the runner to give it a name you choose.</p>
            <pre className="cmd" tabIndex={0}><span className="c"># on the laptop, in CI, or in the pod spec</span>{"\n"}export LOKI_CONTROL_URL={origin ?? "<this Hub's address>"}{"\n"}export LOKI_CONTROL_TOKEN=...   <span className="c"># a token this Hub accepts</span>{"\n"}loki start owner/repo#123</pre>
          </div>
          <div className="card">
            <h2>If the Hub is down</h2>
            <p className="plain">A run never waits for the Hub. It keeps working and keeps its record and signed receipt on disk. To send what did not arrive, run this in the repository once the Hub is back:</p>
            <pre className="cmd" tabIndex={0}>loki control backfill</pre>
          </div>
        </div>

        {d.fleet ? (
          <div className="card">
            <h2>Projects on the machine that serves this page</h2>
            <p className="plain">From that machine's own Loki project registry, counting only folders that still exist and are not temporary.{d.fleet.skipped_folders ? ` ${d.fleet.skipped_folders} registered folder${d.fleet.skipped_folders === 1 ? " is" : "s are"} gone or temporary and not counted.` : ""}</p>
            <div className="grid3">
              <div className="fact"><div className="k">Projects</div><div className="v">{d.fleet.total_runs}</div>{d.fleet.every_run ? <div className="s">{d.fleet.every_run} run{d.fleet.every_run === 1 ? "" : "s"} in all, wherever each one worked</div> : null}</div>
              <div className="fact"><div className="k">Running now</div><div className="v">{d.runningNow ?? d.fleet.running_runs}</div>{d.runningNow !== undefined && d.runningNow !== null ? <div className="s">the same runs as the Running list</div> : null}</div>
              <div className="fact"><div className="k">Measured spend</div><div className="v">{d.fleet.total_cost_usd !== null ? usd(d.fleet.total_cost_usd) : "not measured"}</div>{d.fleet.total_cost_partial ? <div className="s">some runs have no measured cost</div> : null}</div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function Runners({ tick = 0 }: { tick?: number }) {
  const route = useRoute(), query = route.query ?? {}, qkey = JSON.stringify(query);
  const [d, setD] = useState<RunnersData>({ rows: null, thresholds: null, err: null, missing: false, fleet: null });
  const [owner, setOwner] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let alive = true;
    const put = (p: Partial<RunnersData>): void => { if (alive) setD((o) => ({ ...o, ...p })); };
    const { group: _g, ...server } = query; // group is drawn here, never asked of the server
    getRunners(server).then((r) => put({ rows: r.runners, thresholds: r.thresholds, err: null, missing: false, hiddenGone: r.hidden_gone ?? 0 }))
      .catch((e: unknown) => put({ rows: null, err: (e as Error).message, missing: notServed(e) }));
    getFleetSummary().then((f) => put({ fleet: typeof f.total_runs === "number" && (f.total_runs > 0 || (f.skipped_folders ?? 0) > 0) ? f : null })).catch(() => put({ fleet: null }));
    getWork({ limit: 1 }).then((w) => put({ runningNow: w.counts.running })).catch(() => put({ runningNow: null })); // the Running list's own count
    // With tenancy on, only the owner may forget; tenancy off (no whoami route) means this page is the owner's.
    void probeWhoami().then(({ status, body }) => { if (alive) setOwner(!(status === 200 && (body as { kind?: string } | null)?.kind !== "owner")); });
    return () => { alive = false; };
  }, [tick, again, qkey]); // eslint-disable-line react-hooks/exhaustive-deps
  const forget = (id: string): void => {
    setBusy(id); setMsg(null);
    forgetRunner(id).then(() => setMsg({ t: "Forgotten. If it reports again it comes back.", bad: false }), (e: unknown) => setMsg({ t: (e as Error).message, bad: true }))
      .finally(() => { setBusy(null); setAgain((n) => n + 1); });
  };
  let origin: string | null = null;
  try { origin = globalThis.location?.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : null; } catch { origin = null; }
  return <RunnersView d={d} origin={origin} owner={owner} busy={busy} msg={msg} onForget={forget} query={query} onQuery={setQuery} />;
}
