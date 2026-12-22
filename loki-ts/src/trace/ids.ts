// The ids a run's trace is made of. Every run has a trace id, with or without a collector: the run.started line holds it and a resume reads it back from there.
import { createHash, randomBytes } from "node:crypto";
import type { EventEnvelope } from "../engine10/types.ts";

/** Names no session ever receives: where traces are sent, and the login for it. */
export const TRACE_OUTER_ONLY = ["LOKI_TRACE_ENDPOINT", "LOKI_OTEL_ENDPOINT", "LOKI_TRACE_HEADERS", "LOKI_TRACE_FILE"] as const;

const HEX32 = /^[0-9a-f]{32}$/;

/** A valid LOKI_TRACE_ID, else one worked out from the goal (every run of a goal shares it), else a fresh random one. A resume does not call this: it reads traceIdOfLog. */
export function traceIdFor(env: NodeJS.ProcessEnv, _runId: string): string {
  const given = env["LOKI_TRACE_ID"] ?? "";
  if (HEX32.test(given)) return given;
  const goal = env["LOKI_GOAL_ID"] ?? "";
  if (goal !== "") return createHash("sha256").update(`loki-trace|${goal}`).digest("hex").slice(0, 32);
  return randomBytes(16).toString("hex");
}

/** The trace id the run.started line holds, else the one its first resume wrote (a run started before every run had one), or null. */
export function traceIdOfLog(events: readonly EventEnvelope[]): string | null {
  for (const e of events) {
    const t = e.type === "run.started" || e.type === "run.resumed" ? e.data["trace_id"] : null;
    if (typeof t === "string" && HEX32.test(t)) return t;
  }
  return null;
}

export const spanIdOf = (traceId: string, kind: string, key: string): string => createHash("sha256").update(`${traceId}|${kind}|${key}`).digest("hex").slice(0, 16);

/** The trace a signed ship line names, else one of its own: an act that belongs to no run and no goal is still one that can be looked up. */
export const traceOfAct = (named: unknown, id: string): string => (typeof named === "string" && HEX32.test(named) ? named : createHash("sha256").update(`loki-trace|${id}`).digest("hex").slice(0, 32));

/** W3C traceparent: version 00, sampled. */
export const traceparentOf = (traceId: string, spanId: string): string => `00-${traceId}-${spanId}-01`;

/** LOKI_TRACE_LINK with {trace_id}; https only. */
export function traceLink(pattern: string | undefined, traceId: string | null): string | null {
  if (!pattern || !traceId || !HEX32.test(traceId)) return null;
  const url = pattern.replaceAll("{trace_id}", traceId);
  return /^https:\/\/[^\s]+$/i.test(url) ? url : null;
}
