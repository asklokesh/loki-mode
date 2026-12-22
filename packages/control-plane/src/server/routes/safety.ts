// GET /v1/runs/:source/:run/safety: what the safe-at-scale records say about one run, folded from its events and the trust mark. New file: the events
// are written by loki-ts (network.summary, watch.*, session.*); nothing here decides again, it only reads them for the run page.
import { and, eq } from "drizzle-orm";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import type { NetworkSummary, WatchCounts } from "../../../../../loki-ts/src/util/safe_types.ts";
import { traceLink } from "../../../../../loki-ts/src/util/trace_export.ts";
import { runTrust } from "../../db/schema.ts";
import { currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { runInOrg } from "../auth.ts";
import { loadEvents } from "../runs.ts";
import type { RouteCtx } from "./index.ts";

export interface RunSafety {
  trace: { id: string | null; link: string | null };
  agents: { agent_id: string; role: string; acts_for: string; stage: string | null; started: string; ended: string | null }[];
  network: NetworkSummary & { sessions: number; log_sha256: string | null; source: "proxy" | "none" };
  watch: { at: string; kind: "counts" | "noted" | "paused"; why: string | null; counts: WatchCounts | null; decided_by: "rule" | "model" | null }[];
  trust: { state: "trusted" | "not_trusted"; why: string | null; by: string | null; at: string | null };
}
export interface TrustRow { state: string; why: string | null; markedBy: string; markedAt: string }

type Rec = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const TOP = 20;
const WATCH_KIND: Record<string, "counts" | "noted" | "paused"> = { "watch.counts": "counts", "watch.noted": "noted", "watch.paused": "paused" };

/** The one fold: a run's events (and its trust row) into RunSafety. Pure, so the page and a test read the same answer. */
export function safetyOf(events: readonly EventEnvelope[], trust: TrustRow | null | undefined, env: NodeJS.ProcessEnv = process.env): RunSafety {
  const traceId = str(events.find((e) => e.type === "run.started")?.data["trace_id"]);
  const agents = new Map<string, RunSafety["agents"][number]>();
  const reached = new Map<string, { count: number; bytes: number }>(), refused = new Map<string, number>();
  const watch: RunSafety["watch"] = [];
  let sessions = 0, commands = 0, denied = 0, logSha: string | null = null, proxy = false;
  for (const e of events) {
    const d = rec(e.data);
    if (e.type === "session.started" || e.type === "session.ended") {
      const id = str(d["agent_id"]);
      if (!id) continue;
      const row = agents.get(id) ?? { agent_id: id, role: str(d["role"]) ?? "", acts_for: str(d["acts_for"]) ?? "", stage: e.stage ?? null, started: e.ts, ended: null };
      if (e.type === "session.ended") row.ended = e.ts;
      agents.set(id, row);
    } else if (e.type === "network.summary") {
      sessions++;
      commands += num(d["commands"]);
      denied += num(d["denied"]);
      logSha = str(d["log_sha256"]) ?? logSha;
      if (d["source"] === "proxy") proxy = true;
      for (const r of Array.isArray(d["reached"]) ? (d["reached"] as Rec[]) : []) {
        const h = str(r["host"]);
        if (h) { const x = reached.get(h) ?? { count: 0, bytes: 0 }; x.count += num(r["count"]); x.bytes += num(r["bytes"]); reached.set(h, x); }
      }
      for (const r of Array.isArray(d["refused"]) ? (d["refused"] as Rec[]) : []) {
        const h = str(r["host"]);
        if (h) refused.set(h, (refused.get(h) ?? 0) + num(r["count"]));
      }
    } else if (WATCH_KIND[e.type]) {
      const by = d["decided_by"];
      watch.push({ at: e.ts, kind: WATCH_KIND[e.type]!, why: str(d["why"]), counts: d["counts"] && typeof d["counts"] === "object" ? (d["counts"] as WatchCounts) : null, decided_by: by === "rule" || by === "model" ? by : null });
    }
  }
  return {
    trace: { id: traceId, link: traceLink(env["LOKI_TRACE_LINK"], traceId) },
    agents: [...agents.values()],
    network: {
      reached: [...reached].map(([host, x]) => ({ host, count: x.count, bytes: x.bytes })).sort((a, b) => b.count - a.count).slice(0, TOP),
      refused: [...refused].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count).slice(0, TOP),
      commands, denied, sessions, log_sha256: logSha, source: proxy ? "proxy" : "none",
    },
    watch,
    trust: trust && trust.state === "not_trusted" ? { state: "not_trusted", why: trust.why, by: trust.markedBy, at: trust.markedAt } : { state: "trusted", why: null, by: null, at: null },
  };
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  app.get("/v1/runs/:source/:run/safety", (c) => {
    const source = c.req.param("source"), run = c.req.param("run"), actor = currentActor();
    // the guard (auth.ts apiGuard) holds a request to its run; checked again here, as the other run routes do, for a person of one organisation
    if (actor && actor.kind !== "owner" && !isAgentActor(actor) && !runInOrg(db, source, run, actor)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const events = loadEvents(db, source, run);
    if (events.length === 0) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const row = db.select().from(runTrust).where(and(eq(runTrust.sourceId, source), eq(runTrust.runId, run))).get();
    return c.json(safetyOf(events, row ? { state: row.state, why: row.why, markedBy: row.markedBy, markedAt: row.markedAt } : null));
  });
}
