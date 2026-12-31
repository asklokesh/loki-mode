// GET /v1/runs/:source/:run/safety: what the safe-at-scale records say about one run, folded from its events and the trust mark. New file: the events
// are written by loki-ts (network.summary, watch.*, session.*); nothing here decides again, it only reads them for the run page.
import { and, eq } from "drizzle-orm";
import type { EventEnvelope } from "../../../../../loki-ts/src/engine10/types.ts";
import type { NetworkSummary, WatchCounts } from "../../../../../loki-ts/src/util/safe_types.ts";
import { traceIdOfLog, traceLink } from "../../../../../loki-ts/src/trace/ids.ts";
import { usedWithdrawn, withdrawnNote } from "../../../../../loki-ts/src/util/provenance.ts";
import { readShip, type ReadLine } from "../../../../../loki-ts/src/ship/ledger.ts";
import { readOutside, type OutsideLine } from "../../../../../loki-ts/src/util/outside_log.ts";
import { callsOf, HUB_ACTS, spansOf, spansOfHub, spansOfShip, type Span } from "../../../../../loki-ts/src/trace/spans.ts";
import { recordsHere, registeredCheckouts } from "../../../../../loki-ts/src/util/repo_record.ts";
import { runTrust, runs } from "../../db/schema.ts";
import { currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { runInOrg } from "../auth.ts";
import { runFolderOf } from "../repos.ts";
import { resultLines } from "../result_lines.ts";
import { loadEvents } from "../runs.ts";
import type { RouteCtx } from "./index.ts";
import { repoDirsOf } from "./workspace.ts";
import { groupOf, pausedRuns, retriedRuns, type IsRun } from "./work.ts";

export interface RunSafety {
  trace: { id: string | null; link: string | null };
  agents: { agent_id: string; role: string; acts_for: string; stage: string | null; started: string; ended: string | null }[];
  network: NetworkSummary & { sessions: number; log_sha256: string | null; source: "proxy" | "none"; /** reached and refused hold the busiest 20 hosts; these count them all */ reached_total: number; refused_total: number; refused_requests: number };
  watch: { at: string; kind: "counts" | "noted" | "paused" | "stopped"; why: string | null; counts: WatchCounts | null; decided_by: "rule" | "model" | null }[];
  trust: { state: "trusted" | "not_trusted"; why: string | null; by: string | null; at: string | null; /** the CLI's sentence when this run used what was later withdrawn; null: none, or the record is not on this machine. For a person; nothing that sets a label reads it */ withdrawn_note?: string | null };
  /** every command the sessions ran; shown is the whole list when the outside log is here, else the longest of each session. null: not recorded */
  commands: { total: number; shown: { at: string; session: string; agent: string | null; text: string; seconds: number | null }[] } | null;
  /** the run's repository as "owner/name" (origin_repo), for a host allowance; null when the run recorded none */ repo: string | null;
  /** paused by the watch and alive: after an allowance it is let go on */ paused: boolean;
  /** ended, and this Hub may start it again */ again: boolean;
}
interface TrustRow { state: string; why: string | null; markedBy: string; markedAt: string }

type Rec = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const TOP = 20;
const WATCH_KIND: Record<string, RunSafety["watch"][number]["kind"]> = { "watch.counts": "counts", "watch.noted": "noted", "watch.paused": "paused", "watch.stopped": "stopped" };

/** The one fold: a run's events (and its trust row) into RunSafety. Pure, so the page and a test read the same answer. */
export function safetyOf(events: readonly EventEnvelope[], trust: TrustRow | null | undefined, env: NodeJS.ProcessEnv = process.env): Omit<RunSafety, "repo" | "paused" | "again" | "commands"> {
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
      reached_total: reached.size, refused_total: refused.size, refused_requests: [...refused.values()].reduce((a, n) => a + n, 0),
      commands, denied, sessions, log_sha256: logSha, source: proxy ? "proxy" : "none",
    },
    watch,
    trust: trust && trust.state === "not_trusted" ? { state: "not_trusted", why: trust.why, by: trust.markedBy, at: trust.markedAt } : { state: "trusted", why: null, by: null, at: null },
  };
}

/** The commands of a run. lines: the outside log the events vouch for, null when it is not on this machine. */
export function commandsOf(events: readonly EventEnvelope[], lines: readonly OutsideLine[] | null): RunSafety["commands"] {
  const said = events.filter((e) => e.type === "session.commands" && typeof e.data["total"] === "number");
  if (said.length === 0) return null;
  const total = said.reduce((a, e) => a + num(e.data["total"]), 0);
  if (lines) return { total, shown: lines.filter((l) => l.kind === "command").map((l) => ({ at: l.ts, session: l.session, agent: l.agent || null, text: l.what ?? "", seconds: l.seconds ?? null })) };
  const agentOf = new Map(events.filter((e) => e.type === "session.started").map((e) => [str(e.data["session_id"]), str(e.data["agent_id"])]));
  const shown = said.flatMap((e) => (Array.isArray(e.data["commands"]) ? (e.data["commands"] as unknown[]) : []).map((r) => {
    const row = rec(r), session = str(e.data["session_id"]) ?? "";
    return { at: e.ts, session, agent: agentOf.get(session) ?? null, text: str(row["what"]) ?? "", seconds: typeof row["seconds"] === "number" ? row["seconds"] : null };
  }));
  return { total, shown };
}
/** The run's outside log, from the first checkout of this machine whose copy is intact and ends where the events say it does. */
function vouchedLog(events: readonly EventEnvelope[], run: string): OutsideLine[] | null {
  const head = str(events.findLast((e) => e.type === "network.summary")?.data["log_sha256"]);
  if (!head) return null;
  for (const dir of registeredCheckouts()) {
    try {
      const log = readOutside(dir, run);
      if (log.intact && log.head === head) return log.lines;
    } catch { /* not readable: the next one */ }
  }
  return null;
}
/** What `loki status <run>` says about withdrawn items, from this machine's record of the folder. null: no folder, nothing withdrawn, or not readable. */
export function withdrawnNoteOf(dir: string | null | undefined, run: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!dir) return null;
  try {
    return withdrawnNote(usedWithdrawn(dir, run, env).length);
  } catch {
    return null;
  }
}

/** GET /v1/runs/:source/:run/trace: one run's spans, made by spansOf over the stored events, so the Hub shows a trace with no collector. */
export interface RunTrace {
  trace_id: string | null; link: string | null; goal_id: string | null; work_id: string | null;
  recording: {
    sequence: "unknown" | "gap" | "continuous"; ended: boolean;
    tool_source: "outside_log" | "session_summary" | "none"; tools_reported: number | null;
  };
  spans: { id: string; parent: string | null; kind: Span["kind"]; name: string; start: string; end: string; /** null: no definite outcome recorded */ ok: boolean | null; usd: number | null; model: string | null; agent: string | null; session: string | null }[];
  missing: string[];
}
const iso = (nano: string): string => new Date(Number(BigInt(nano) / 1000000n)).toISOString();
const att = (s: Span, k: string): string | null => { const v = s.attributes[k]; return v === undefined ? null : String(v); };
/** What happened to the build of a run after it ended (trace/spans.ts spansOfShip), in a person's words. */
const SHIP_SAY: Record<string, string> = { "deploy": "Deploy", "deploy.take_back": "Deploy taken back", "deploy.accept": "Held deploy accepted", "deploy.yes": "Yes to a deploy", "deploy.approve": "Change approved", "deploy.database": "Database created", "deploy.incident": "Incident", "deploy.program": "Deploy across repositories", "deploy.program.take_back": "Deploy across repositories taken back" };
/** Plain words for a span: what it was, never a command, a path or a task. */
function plainName(s: Span): string {
  const stage = att(s, "loki.stage"), role = att(s, "loki.role");
  switch (s.kind) {
    case "goal": return "Goal";
    case "run": return "Run";
    case "stage": return stage ? `Stage: ${stage}` : "Stage";
    case "session": return stage || role ? `Agent: ${stage ?? role}` : "Agent";
    case "model_call": return "Model call";
    case "tool": return att(s, "loki.tool") ? `Tool: ${att(s, "loki.tool")}` : "Tool";
    case "check": return att(s, "loki.check") ? `Check: ${att(s, "loki.check")}` : "Check";
    default: {
      const said = SHIP_SAY[att(s, "loki.act") ?? ""], where = att(s, "loki.environment");
      if (said) return `${said}${where ? ` (${where})` : ""}`;
      return att(s, "loki.act") ? `Outside: ${att(s, "loki.act")}` : s.name;
    }
  }
}
export function traceOf(events: readonly EventEnvelope[], runRow: typeof runs.$inferSelect | undefined, isRun: IsRun = () => false, env: NodeJS.ProcessEnv = process.env, ships: readonly ReadLine[] = [], hub: Parameters<typeof spansOfHub>[0] = [], lines: readonly OutsideLine[] | null = null): RunTrace {
  const started = events.find((e) => e.type === "run.started")?.data ?? {};
  const traceId = traceIdOfLog(events), goal = str(started["goal_id"]);
  const run = events[0]?.run, spans = spansOf(events, traceId ?? "0".repeat(32), goal ?? undefined, lines ? callsOf(lines) : undefined);
  // what became of its build, from the ship records of this machine: the acts about this run, and those of its whole goal
  if (traceId) spans.push(...spansOfShip(ships).filter((s) => s.traceId === traceId && (s.run === run || String(s.attributes["loki.act"]).startsWith("deploy.program"))));
  // a line firing, a notice, a wrong call and a move, from the Hub's own record, with the ids they carry
  if (traceId) spans.push(...spansOfHub(hub).filter((s) => s.traceId === traceId));
  // The Hub loads one run in sequence order, starting at zero. Continuity says nothing about unrecorded activity.
  const sequence = !events.length ? "unknown" : events[0]!.type !== "run.started" || events.some((e, i) => e.seq !== i) ? "gap" : "continuous";
  const summaries = events.filter((e) => e.type === "session.commands");
  const totals = summaries.map((e) => e.data["total"]);
  const reported = totals.length && totals.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
    ? totals.reduce((a, n) => a + n, 0) : null;
  const ids = new Set(spans.map((s) => s.spanId));
  const work = runRow ? groupOf(runRow, isRun) : null;
  const missing: string[] = [];
  if (!traceId) missing.push("This run was made before every run kept a trace id, so it has none to open in a tracing tool.");
  if (!spans.some((s) => s.kind === "model_call")) missing.push((runRow?.costUsd ?? 0) > 0 ? "This run used an AI model and its cost is known, but its calls were not recorded one by one, so they are not in this list." : "No model calls were recorded for this run.");
  return {
    trace_id: traceId, link: traceLink(env["LOKI_TRACE_LINK"], traceId), goal_id: goal, work_id: work, missing,
    recording: {
      sequence, ended: spans.some((s) => s.kind === "run" && s.ok !== null),
      tool_source: lines ? "outside_log" : summaries.length ? "session_summary" : "none", tools_reported: reported,
    },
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
    const fold = safetyOf(events, row ? { state: row.state, why: row.why, markedBy: row.markedBy, markedAt: row.markedAt } : null);
    const repo = db.select({ originRepo: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.originRepo ?? null;
    let dir: string | null | undefined = null;
    try { dir = runFolderOf(db, source, run) ?? (repo ? repoDirsOf(db, repo)[0] : undefined); } catch { /* not on this machine: no note */ }
    const safety = { ...fold, trust: { ...fold.trust, withdrawn_note: withdrawnNoteOf(dir, run) } };
    const paused = pausedRuns(db, actor).some((p) => p.source_id === source && p.run_id === run);
    const again = resultLines(db, source, run)?.can_rerun === true;
    return c.json({ ...safety, repo, paused, again, commands: commandsOf(events, vouchedLog(events, run)) } satisfies RunSafety);
  });
  app.get("/v1/runs/:source/:run/trace", (c) => {
    const source = c.req.param("source"), run = c.req.param("run"), actor = currentActor();
    if (actor && actor.kind !== "owner" && !isAgentActor(actor) && !runInOrg(db, source, run, actor)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const events = loadEvents(db, source, run);
    if (events.length === 0) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const row = db.select().from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
    // a change across repositories writes its line in the record of its home, so every record is read and the trace id picks
    const traceId = traceIdOfLog(events);
    const hub = traceId ? (ctx.sqlite?.query(`select ts, kind, target, detail from actions where detail like ? and kind in (${[...HUB_ACTS].map(() => "?").join(",")}) order by id limit 500`).all(`%${traceId}%`, ...HUB_ACTS) ?? []) as { ts: string; kind: string; target: string | null; detail: string | null }[] : [];
    return c.json(traceOf(events, row, retriedRuns(db), process.env, recordsHere().flatMap(({ dir }) => readShip(dir)), hub, vouchedLog(events, run)));
  });
}
