// GET /v1/runs/:source/:run/safety: what the safe-at-scale records say about one run, folded from its events and the trust mark. New file: the events
// are written by loki-ts (network.summary, watch.*, session.*); nothing here decides again, it only reads them for the run page.
import { and, eq } from "drizzle-orm";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import type { NetworkSummary, WatchCounts } from "../../../../../loki-ts/src/util/safe_types.ts";
import { canonicalIssueRef } from "../../../../../loki-ts/src/engine10/events.ts";
import { traceIdFor, traceIdOfLog, traceLink } from "../../../../../loki-ts/src/trace/ids.ts";
import { spansOf, type Span } from "../../../../../loki-ts/src/trace/spans.ts";
import { runTrust, runs } from "../../db/schema.ts";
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

/** GET /v1/runs/:source/:run/trace: one run's spans, made by spansOf over the stored events, so the Hub shows a trace with no collector. */
export interface RunTrace {
  trace_id: string | null; link: string | null; goal_id: string | null; work_id: string | null;
  spans: { id: string; parent: string | null; kind: Span["kind"]; name: string; start: string; end: string; ok: boolean; usd: number | null; model: string | null; agent: string | null; session: string | null }[];
  missing: string[];
}
const iso = (nano: string): string => new Date(Number(BigInt(nano) / 1000000n)).toISOString();
const att = (s: Span, k: string): string | null => { const v = s.attributes[k]; return v === undefined ? null : String(v); };
/** Plain words for a span: what it was, never a command, a path or a task. */
function plainName(s: Span): string {
  const stage = att(s, "loki.stage"), role = att(s, "loki.role");
  switch (s.kind) {
    case "run": return "Run";
    case "stage": return stage ? `Stage: ${stage}` : "Stage";
    case "session": return stage || role ? `Agent: ${stage ?? role}` : "Agent";
    case "model_call": return "Model call";
    case "tool": return att(s, "loki.tool") ? `Tool: ${att(s, "loki.tool")}` : "Tool";
    case "check": return att(s, "loki.check") ? `Check: ${att(s, "loki.check")}` : "Check";
    default: return att(s, "loki.act") ? `Outside: ${att(s, "loki.act")}` : s.name;
  }
}
export function traceOf(events: readonly EventEnvelope[], runRow: { issueRef: string | null; originRepo: string | null; changeId: string | null; runId: string; sourceId: string } | undefined, env: NodeJS.ProcessEnv = process.env): RunTrace {
  const started = events.find((e) => e.type === "run.started")?.data ?? {};
  const traceId = traceIdOfLog(events), goal = str(started["goal_id"]);
  const spans = spansOf(events, traceId ?? traceIdFor({}, events[0]?.run ?? ""), goal ?? undefined);
  const ids = new Set(spans.map((s) => s.spanId));
  const issue = runRow?.issueRef ? (canonicalIssueRef(runRow.issueRef, runRow.originRepo) ?? runRow.issueRef.toLowerCase()) : null;
  const work = !runRow ? null : issue ? `issue:${issue}` : runRow.changeId && runRow.changeId !== runRow.runId ? `change:${runRow.changeId}` : `run:${runRow.sourceId}/${runRow.runId}`; // the same key as groupOf in routes/work.ts
  const missing: string[] = [];
  if (!traceId) missing.push("This run did not record a trace id, so the id shown to a tracing tool is not known.");
  if (!spans.some((s) => s.kind === "model_call")) missing.push("No model calls were recorded for this run.");
  return {
    trace_id: traceId, link: traceLink(env["LOKI_TRACE_LINK"], traceId), goal_id: goal, work_id: work, missing,
    spans: spans.map((s) => ({ id: s.spanId, parent: s.parentSpanId && ids.has(s.parentSpanId) ? s.parentSpanId : null, kind: s.kind, name: plainName(s), start: iso(s.startUnixNano), end: iso(s.endUnixNano), ok: s.ok,
      usd: typeof s.attributes["loki.usd"] === "number" ? (s.attributes["loki.usd"] as number) : null, model: att(s, "loki.model"), agent: att(s, "loki.agent"), session: att(s, "loki.session") })),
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
  app.get("/v1/runs/:source/:run/trace", (c) => {
    const source = c.req.param("source"), run = c.req.param("run"), actor = currentActor();
    if (actor && actor.kind !== "owner" && !isAgentActor(actor) && !runInOrg(db, source, run, actor)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const events = loadEvents(db, source, run);
    if (events.length === 0) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const row = db.select().from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
    return c.json(traceOf(events, row));
  });
}
