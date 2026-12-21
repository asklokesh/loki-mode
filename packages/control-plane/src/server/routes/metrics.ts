// GET /v1/metrics: Prometheus text from what the Loki 10 engine writes in this repository's .loki/: the sealed receipts
// (.loki/runs/<id>/receipt.json), the newest run's event log and process file, and the per-session efficiency records the
// cost ledger reads (.loki/metrics/efficiency, written by engine10/session.ts through providers/provider_cost.ts).
// Honest data: a gauge whose source is absent or unmeasured emits NO sample (only HELP/TYPE plus a "not measured" comment), never a 0.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { NOT_MEASURED, costSnapshot, lokiDirExists, lokiDirOf, readJson } from "./cost_ledger.ts";
import { pidAlive } from "./fleet.ts";
import { currentLabel } from "../../../../../loki-ts/src/engine10/types.ts";

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export function buildMetricsText(repoDir: string): string {
  if (!lokiDirExists(repoDir)) return "# loki_up 0\n";
  const loki = lokiDirOf(repoDir);
  const L: string[] = [];
  const gauge = (name: string, help: string, type: string, samples: string[] | null) => {
    L.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    if (samples === null) L.push(`# ${name} ${NOT_MEASURED}`); else L.push(...samples);
    L.push("");
  };
  const runsDir = join(loki, "runs");
  let runs: string[] = [];
  try { runs = readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { /* no runs yet */ }

  // A run is active while its event log has no run.completed and its recorded process is alive.
  const newest = [...runs].reverse().find((r) => r.startsWith("e10-"));
  let active = 0;
  if (newest) {
    let events = "";
    try { events = readFileSync(join(runsDir, newest, "events.jsonl"), "utf8"); } catch { /* none */ }
    const rp = readJson(join(runsDir, newest, "run.pid")), pid = isObj(rp) ? Number(rp.pid) : NaN; // {pid, start, argv, run_id} (util/run_pid.ts)
    if (events && !events.includes('"type":"run.completed"') && Number.isInteger(pid) && pidAlive(pid)) active = 1;
  }
  gauge("loki_run_active", "1 while the newest run in this repository is running, else 0", "gauge", [`loki_run_active ${active}`]);

  const byVerdict = new Map<string, number>();
  let total = 0;
  for (const r of runs) {
    const d = readJson(join(runsDir, r, "receipt.json"));
    if (!isObj(d)) continue;
    total++;
    const v = typeof d.verdict === "string" && /^[A-Z_]{1,40}$/.test(d.verdict) ? currentLabel(d.verdict).toLowerCase() : "unknown";
    byVerdict.set(v, (byVerdict.get(v) ?? 0) + 1);
  }
  gauge("loki_runs_total", "Runs with a sealed receipt (.loki/runs/<id>/receipt.json)", "gauge", [`loki_runs_total ${total}`]);
  gauge("loki_runs_by_verdict", "Sealed receipts by verdict", "gauge", [...byVerdict.entries()].sort().map(([v, n]) => `loki_runs_by_verdict{verdict="${v}"} ${n}`));

  const cost = costSnapshot(loki);
  gauge("loki_cost_usd", "Estimated total cost in USD from the per-session efficiency records", "gauge", cost.estimated_cost_usd !== null ? [`loki_cost_usd ${cost.estimated_cost_usd}`] : null);
  return L.join("\n") + "\n";
}

export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/metrics", (c) => {
    if (!probeAllowed(ctx, c)) return c.json({ error: "loopback only without a token" }, 403);
    return c.text(buildMetricsText(ctx.repoDir), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
  });
}
