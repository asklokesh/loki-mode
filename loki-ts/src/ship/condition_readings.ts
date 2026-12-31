// One reading per agreement condition for one change window, from the guard number its source names (ship/business_outcome.ts). New file: business_outcome.ts
// owns the signed outcome and the guard numbers; a condition reading is neither and changes neither. No address is read here. Unknown is never met.
import { withGate } from "../util/repo_record.ts";
import type { AgreementCondition, ConditionState } from "../plan/record.ts";
import type { GuardWindow, OutcomeBoundary } from "./business_outcome.ts";
import { appendShip, newShipId, readShipJournal, shipFile } from "./ledger.ts";

export interface ConditionReading { id: string; text: string; source: string | null; state: ConditionState; value: number | null; read_at: string; note: string }

// A reading belongs to the condition as worded: another text or source under the same id is another condition.
const keyOf = (id: string, text: string, source: string | null): string => JSON.stringify([id, text, source]);

/** A kept missed reading of this window is never read again. A kept met one stands unless the number now says missed; an unknown one is read again. A missed line counts from any writer, a met one only from a signature this machine can check.
 *  `last` is the newest line of each, so an unknown that says the same again is not written again. */
function keptReadings(root: string, boundary_sha256: string, record: string): { kept: Map<string, ConditionReading>; last: Map<string, ConditionReading> } {
  const journal = readShipJournal(root);
  if (!journal.complete) throw new Error("The deployment record could not be confirmed.");
  const kept = new Map<string, ConditionReading>(), last = new Map<string, ConditionReading>();
  for (const l of journal.lines) {
    if (l.kind !== "journey" || l.data.act !== "condition_window" || l.data.boundary_sha256 !== boundary_sha256 || l.data.window_record !== record || !Array.isArray(l.data.conditions)) continue;
    for (const r of l.data.conditions as ConditionReading[]) {
      const key = keyOf(r.id, r.text, r.source);
      last.set(key, r);
      if (r.state === "missed" || (r.state === "met" && l.trusted && kept.get(key)?.state !== "missed")) kept.set(key, r);
    }
  }
  return { kept, last };
}

const tooShort = (c: AgreementCondition, w: { started_at: string; ended_at: string }): boolean => c.observe_s !== undefined && !((Date.parse(w.ended_at) - Date.parse(w.started_at)) / 1000 >= c.observe_s);

function readNow(c: AgreementCondition, window: { started_at: string; ended_at: string }, guards: GuardWindow | null, scope: OutcomeBoundary["scope"]): ConditionReading {
  const answer = (state: ConditionState, note: string, value: number | null = null): ConditionReading =>
    ({ id: c.id, text: c.text, source: c.source ?? null, state, value, read_at: new Date().toISOString(), note });
  if (!c.source) return answer("unknown", "no data source named");
  if (tooShort(c, window)) return answer("unknown", "window shorter than the observation period");
  if (scope !== "deployment") return answer("unknown", "guard numbers are read only for a deployment window");
  const g = guards?.guards.find((x) => x.name === c.source);
  if (!g) return answer("unknown", guards?.problem ?? `no declared number is named ${c.source}`);
  return answer(g.state === "within" ? "met" : g.state === "breached" ? "missed" : "unknown", g.note, g.value);
}

export function conditionWindow(root: string, boundary: OutcomeBoundary, window: { record: string; started_at: string; ended_at: string },
    conditions: readonly AgreementCondition[], guards: GuardWindow | null): ConditionReading[] {
  return withGate(shipFile(root) + ".gate", () => {
    const { kept, last } = keptReadings(root, boundary.boundary_sha256, window.record), due: ConditionReading[] = [];
    const readings = conditions.map((c) => {
      const key = keyOf(c.id, c.text, c.source ?? null), had = tooShort(c, window) ? undefined : kept.get(key);
      if (had?.state === "missed") return had;
      const now = readNow(c, window, guards, boundary.scope), before = last.get(key);
      if (had && now.state !== "missed") return had; // a later breach of the same window is not hidden by an earlier met
      if (now.state !== "unknown" || before?.state !== "unknown" || before.note !== now.note) due.push(now);
      return now;
    });
    if (due.length) {
      const now = new Date();
      appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), target: boundary.target, environment: boundary.environment, by: null, commit: null,
        data: { act: "condition_window", boundary_sha256: boundary.boundary_sha256, move: boundary.move, window_record: window.record, started_at: window.started_at, ended_at: window.ended_at, conditions: due } });
    }
    return readings;
  });
}

const plain = (s: string): string => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
export function conditionLines(readings: readonly ConditionReading[]): string[] {
  return readings.map((r) => plain(`${r.id} ${r.state}: ${r.text} (${r.source ?? "no source"}, ${r.value ?? "unknown"})`));
}
