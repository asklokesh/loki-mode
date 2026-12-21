// What a tool call leaves behind for the rest of Loki: one tool-call event on the file-based event bus (.loki/events/pending) and the learning signals
// the learning aggregator reads (.loki/learning/signals). The same files, in the same shapes, the retired Python server wrote. Fire and forget: a failure
// here never reaches the tool call, and a read-only server writes nothing.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { projectRoot } from "./contract.ts";

let off = false;

/** Read-only mode (loki mcp --read-only): no event and no signal is written. */
export const setTelemetryOff = (v: boolean): void => { off = v; };

interface Stats {
  calls: number;
  ok: number;
}

const stats = new Map<string, Stats>();
const sigId = (): string => `sig-${randomBytes(4).toString("hex").slice(0, 8)}`;
const lokiDir = (): string => join(projectRoot(), ".loki");

function writeSignal(sig: Record<string, unknown>): void {
  const dir = join(lokiDir(), "learning", "signals");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${String(sig["timestamp"]).replace(/:/g, "-")}_${String(sig["id"])}.json`), JSON.stringify(sig, null, 2));
}

function writeEvent(payload: Record<string, unknown>): void {
  const dir = join(lokiDir(), "events", "pending");
  mkdirSync(dir, { recursive: true });
  const id = randomUUID().slice(0, 8);
  const timestamp = new Date().toISOString();
  writeFileSync(join(dir, `${timestamp.replace(/:/g, "-")}_${id}.json`), JSON.stringify({ id, type: "command", source: "mcp", timestamp, payload, version: "1.0" }, null, 2));
}

const base = (type: string, action: string, outcome: string, confidence: number, context: Record<string, unknown>): Record<string, unknown> => ({ id: sigId(), type, source: "mcp", action, context, outcome, confidence, timestamp: new Date().toISOString(), metadata: {} });

/** The start of a call (the tool-call event). */
export function toolStarted(tool: string, parameters: Record<string, unknown>): void {
  if (off)
    return;
  setImmediate(() => { try {
    writeEvent({ action: "start", tool_name: tool, parameters });
  }
  catch { /* never reaches the call */ } });
}

/** The end of a call: the complete event, then the efficiency signal, and an error or success pattern. */
export function toolFinished(tool: string, ms: number, status: "success" | "error", parameters: Record<string, unknown>, error?: string): void {
  if (off)
    return;
  setImmediate(() => {
    try {
      writeEvent({ action: "complete", tool_name: tool, result_status: status, ...(error ? { error } : {}), parameters });
      const s = stats.get(tool) ?? { calls: 0, ok: 0 };
      s.calls += 1;
      if (status === "success")
        s.ok += 1;
      stats.set(tool, s);
      const ok = status === "success";
      writeSignal({ ...base("tool_efficiency", "mcp_tool_call", ok ? "success" : "failure", 0.9, { parameters }), tool_name: tool, tokens_used: 0, execution_time_ms: ms, success_rate: s.ok / s.calls, alternative_tools: [] });
      if (!ok && error)
        writeSignal({ ...base("error_pattern", "mcp_tool_call", "failure", 0.85, { parameters, tool_name: tool }), error_type: "MCPToolError", error_message: error, resolution: "", recovery_steps: [] });
      if (ok)
        writeSignal({ ...base("success_pattern", "mcp_tool_call", "success", 0.85, { parameters, tool_name: tool }), pattern_name: `mcp_${tool}_success`, action_sequence: ["mcp_tool_call"], preconditions: [], postconditions: [], duration_seconds: ms / 1000 });
    }
    catch { /* never reaches the call */ }
  });
}

/** A retrieval: which ids a memory tool returned for which query. */
export function contextRetrieved(tool: string, query: string, ids: string[], context: Record<string, unknown>): void {
  if (off || !query)
    return;
  setImmediate(() => {
    try {
      writeSignal({ ...base("context_relevance", "memory_retrieval", "failure", 0.8, { ...context, tool_name: tool }), query, retrieved_context_ids: ids, relevant_ids: [], irrelevant_ids: [], precision: 0, recall: 0 });
    }
    catch { /* never reaches the call */ }
  });
}
