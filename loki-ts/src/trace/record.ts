// What a run leaves for a trace, collector or not: the ids each session is told, and the model calls of the run's child sessions as events of its own log.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { readEvents } from "../engine10/events.ts";
import { eventsRelPath } from "../util/engine_origin.ts";
import type { SessionSeat } from "../util/safe_types.ts";
import { spanIdOf, traceIdFor, traceparentOf } from "./ids.ts";

const HEX32 = /^[0-9a-f]{32}$/;
const known = new Map<string, string>();

/** The trace id of the run, from the first line of its log (where run.started wrote it), else the environment. Read once per run. */
function traceOfSeat(seat: SessionSeat, env: NodeJS.ProcessEnv): string {
  const hit = known.get(seat.runId);
  if (hit) return hit;
  let id: string | null = null;
  try {
    const fd = openSync(join(seat.repoDir, eventsRelPath(seat.runId)), "r");
    try {
      const buf = Buffer.alloc(65536), n = readSync(fd, buf, 0, buf.length, 0);
      const first = JSON.parse(buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "") as { type?: unknown; data?: { trace_id?: unknown } };
      if (first.type === "run.started" && typeof first.data?.trace_id === "string" && HEX32.test(first.data.trace_id)) id = first.data.trace_id;
    } finally { closeSync(fd); }
  } catch { /* no log yet or a line too long to read: the environment decides */ }
  const out = id ?? traceIdFor(env, seat.runId);
  if (seat.runId) known.set(seat.runId, out);
  return out;
}

/** sessionEnv listener: the session is told the run's trace and its own span as the parent of what it does. Nothing it sends back changes either. */
export function traceSeatEnv(seat: SessionSeat, env: NodeJS.ProcessEnv): Record<string, string> {
  const traceId = traceOfSeat(seat, env);
  const parent = traceparentOf(traceId, spanIdOf(traceId, "session", `${seat.runId}|${seat.sessionId}`));
  return { LOKI_TRACE_ID: traceId, LOKI_TRACEPARENT: parent, TRACEPARENT: parent };
}

const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
/** The role a ledger phase is read as; a phase is no stage, so this is by its words. */
const roleOfPhase = (phase: string): string => (/review|council|grill|cross/.test(phase) ? "reviewer" : /plan/.test(phase) ? "planner" : "judge");

/** The one stage open at that moment by the run's own log, else undefined: two at once is not guessed. */
function stageAt(events: readonly { ts: string; type: string; stage: string | null }[], at: string): string | undefined {
  const open = new Set<string>(), t = Date.parse(at);
  for (const e of events) {
    if (!e.stage || !(Date.parse(e.ts) <= t)) continue;
    if (e.type === "stage.started") open.add(e.stage);
    else if (e.type === "stage.completed" || e.type === "stage.failed" || e.type === "stage.skipped") open.delete(e.stage);
  }
  return open.size === 1 ? [...open][0] : undefined;
}

/** The child sessions of this run (<lokiRoot>/metrics/child-sessions.jsonl) not yet in its log become model.call events, once, before run.completed is written.
 *  usd is the line's dollars, or null with outcome "unmeasured" when it has none (a $0 line with no usage counts as none). Returns how many were written. */
export function noteCalls(emit: (type: string, data: Record<string, unknown>) => void, lokiRoot: string, runId: string): number {
  let lines: string[];
  try { lines = readFileSync(join(lokiRoot, "metrics", "child-sessions.jsonl"), "utf8").split("\n"); } catch { return 0; }
  const have = new Set<string>(), events = readEvents(join(dirname(lokiRoot), eventsRelPath(runId)));
  for (const e of events) if (e.type === "model.call" && typeof e.data["call_id"] === "string") have.add(e.data["call_id"]);
  let n = 0, own = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!r || typeof r !== "object" || r["run_id"] !== runId) continue;
    const callId = createHash("sha256").update(`${runId}|${own++}|${line}`).digest("hex").slice(0, 16);
    if (have.has(callId)) continue;
    const usage = nonNeg(r["input_tokens"]) + nonNeg(r["output_tokens"]) + nonNeg(r["cache_creation_tokens"]) + nonNeg(r["cache_read_tokens"]);
    const usd = typeof r["usd"] === "number" && Number.isFinite(r["usd"]) && r["usd"] >= 0 && !(r["usd"] === 0 && usage === 0) ? r["usd"] : null;
    const phase = typeof r["phase"] === "string" ? r["phase"] : "";
    const times = typeof r["started_at"] === "string" && typeof r["ended_at"] === "string" ? { started_at: r["started_at"], ended_at: r["ended_at"] } : {};
    const stage = typeof r["stage"] === "string" ? r["stage"] : times.started_at ? stageAt(events, times.started_at) : undefined;
    emit("model.call", {
      ...times, ...(stage ? { stage } : {}),
      call_id: callId, phase, role: roleOfPhase(phase), model: typeof r["model"] === "string" ? r["model"] : "",
      input_tokens: nonNeg(r["input_tokens"]), output_tokens: nonNeg(r["output_tokens"]), cache_read_tokens: nonNeg(r["cache_read_tokens"]), cache_creation_tokens: nonNeg(r["cache_creation_tokens"]),
      usd, outcome: r["error"] ? "failed" : usd === null ? "unmeasured" : "ok", source: typeof r["source"] === "string" ? r["source"] : "",
    });
    n++;
  }
  return n;
}
