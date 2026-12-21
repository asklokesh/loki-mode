// ROUTER-1 R1-09: what the session runner reads from a session's output and cost record. The two marker readers are inert unless LOKI_ROUTER is on.
import { readFileSync } from "node:fs";
import { ROUTER_COST_FIELDS, type ImplementExit, type SessionMarkers } from "../../engine10/types.ts";
import { routerEnabled } from "./flag.ts";

/** LOKI_ESCALATE marker, parsed only under the flag so the flag-off marker shape is byte-identical. */
export function routerMarkers(stdout: string, base: SessionMarkers): SessionMarkers {
  if (!routerEnabled()) return base;
  const m = /^\W*LOKI_ESCALATE:\s*(.+)$/m.exec(stdout);
  return m ? { ...base, escalate: m[1]!.trim() } : base;
}

/** R1-09: only under the flag, only the fields the cost record (R1-08) actually carries. */
export function routedCostFields(dest: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!routerEnabled()) return out;
  try { const rec = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown>; for (const k of ROUTER_COST_FIELDS) if (typeof rec[k] === "number") out[k] = rec[k] as number; } catch { /* no record or unreadable: no extra fields */ }
  return out;
}
export function exitKind(exit: number | null, killed: boolean, markers: SessionMarkers): ImplementExit | "error" {
  if (killed) return "killed";
  if (markers.specConflict) return "spec_conflict";
  if (markers.alreadyDone) return "already_done";
  if (exit === 0) return "done";
  return "error";
}
