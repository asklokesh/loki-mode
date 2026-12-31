// D61 slice 14: group events and unit lines. Pure rendering plus a small renderer: one plain line per unit status change. Single-run
// output never touches this module. Group events: group.started {group_id, units:[{unit_id, deps}]} and group.unit {group_id, unit_id, status, stage, elapsed_s}.
import type { EventEnvelope } from "../../engine10/types.ts";
import { formatDuration } from "../../engine10/output.ts";
import { makeEvent } from "../../engine10/events.ts";

export type UnitStatus = "pending" | "running" | "done" | "failed" | "blocked";
export interface UnitRow { id: string; deps: string[]; status: UnitStatus; stage: string; elapsedS: number }
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((d): d is string => typeof d === "string") : []);
/** Folds group.started and group.unit events into one row per unit (declared order, then first-seen order). */
export function foldGroup(events: EventEnvelope[]): UnitRow[] {
  const rows = new Map<string, UnitRow>();
  const row = (id: string): UnitRow => {
    let r = rows.get(id);
    if (!r) rows.set(id, (r = { id, deps: [], status: "pending", stage: "-", elapsedS: 0 }));
    return r;
  };
  for (const e of events) {
    if (e.type === "group.started" && Array.isArray(e.data.units)) {
      for (const u of e.data.units as Record<string, unknown>[]) if (typeof u?.unit_id === "string") row(u.unit_id).deps = strs(u.deps);
    } else if (e.type === "group.unit" && typeof e.data.unit_id === "string") {
      const r = row(e.data.unit_id);
      if (typeof e.data.status === "string") r.status = e.data.status as UnitStatus;
      if (typeof e.data.stage === "string") r.stage = e.data.stage;
      if (typeof e.data.elapsed_s === "number") r.elapsedS = e.data.elapsed_s;
    }
  }
  return [...rows.values()];
}
/** `unit u1 done seal 2m05s` */
export const formatUnitLine = (u: UnitRow): string => `unit ${u.id} ${u.status} ${u.stage} ${formatDuration(u.elapsedS)}`;
export function createGroupRenderer(o: { write: (s: string) => void }) {
  const seen = new Map<string, string>();
  return {
    update(next: UnitRow[]): void {
      for (const u of next) {
        const key = `${u.status}|${u.stage}`;
        if (seen.get(u.id) !== key) { seen.set(u.id, key); o.write(formatUnitLine(u) + "\n"); }
      }
    },
  };
}
/** Producer: turns `backlog: unit-<group>-<n> <status>` lines (n is the 1-based DAG position) into group.started / group.unit events and feeds the renderer. */
export function createGroupFeed(groupId: string, dagUnits: { id: string; deps?: string[] }[], r: { update(u: UnitRow[]): void }, now: () => number = Date.now) {
  const events: EventEnvelope[] = [];
  const t0 = now();
  let buf = "";
  const emit = (type: string, data: Record<string, unknown>): void => {
    events.push(makeEvent(groupId, events.length, type, null, { group_id: groupId, ...data }, new Date(now()).toISOString()));
    r.update(foldGroup(events));
  };
  emit("group.started", { units: dagUnits.map((u) => ({ unit_id: u.id, deps: u.deps ?? [] })) });
  const line = new RegExp(`^backlog: unit-${groupId}-(\\d+) (.+)$`);
  return {
    events,
    feed(chunk: string): void {
      const parts = (buf + chunk).split("\n");
      buf = parts.pop() ?? "";
      for (const l of parts) {
        const m = line.exec(l);
        const u = m ? dagUnits[Number(m[1]) - 1] : undefined;
        if (!m || !u) continue;
        const st = m[2]!;
        const status: UnitStatus = /^(VERIFIED|PR )/.test(st) ? "done" : /^SKIPPED/.test(st) ? "blocked" : /^(FAILED|BLOCKED|BUDGET_STOP)/.test(st) ? "failed" : "running";
        emit("group.unit", { unit_id: u.id, status, stage: (st.split(/\s/)[0] ?? "-").toLowerCase(), elapsed_s: (now() - t0) / 1000 });
      }
    },
  };
}
