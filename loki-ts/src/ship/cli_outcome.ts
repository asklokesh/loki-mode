// What `loki deploy outcome PROGRAM` says of the goal's agreement conditions, after the guard numbers. New file: cli.ts holds the command; this is its
// conditions part, which reads the goal record of this repository and nothing else.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgreementCondition, isProgram } from "../plan/record.ts";
import { redactSecrets } from "../util/redact.ts";
import type { GuardWindow, OutcomeBoundary } from "./business_outcome.ts";
import { conditionLines, conditionWindow, type ConditionReading } from "./condition_readings.ts";

export interface ConditionsSaid { text: string; view: { conditions?: ConditionReading[]; conditions_problem?: string }; clear: boolean }

const why = (e: unknown): string => e instanceof Error ? redactSecrets(e.message.split("\n", 1)[0]!) : "the reason is not known";
const notRead = (e: unknown, clear: boolean): ConditionsSaid => ({ text: `\nconditions not read: ${why(e)}`, view: { conditions_problem: why(e) }, clear });

/** With no condition agreed: no text and no field, so the command's output is as it was. `clear` is false for a missed condition, and when agreed
 *  conditions could not be read against the window: a miss could be among them. */
export function goalConditions(repoDir: string, program: string, root: string, boundary: OutcomeBoundary,
    window: { record: string; started_at: string; ended_at: string } | null | undefined, guards: GuardWindow | null): ConditionsSaid {
  let conditions: AgreementCondition[] | undefined;
  let damaged = false;
  try {
    const rec = JSON.parse(readFileSync(join(repoDir, ".loki", "milestones", `${program}.json`), "utf8")) as unknown;
    if (!isProgram(rec)) throw new Error("the goal record is not a program record");
    conditions = rec.agreement?.conditions;
    if (conditions !== undefined && !Array.isArray(conditions)) { damaged = true; throw new Error("the agreed conditions are not a list"); }
  } catch (e) { return notRead(e, !damaged); } // conditions were written and cannot be read: a miss could be among them
  if (!conditions?.length) return { text: "", view: {}, clear: true };
  try {
    const readings = window ? conditionWindow(root, boundary, window, conditions, guards)
      : conditions.map((c): ConditionReading => ({ id: c.id, text: c.text, source: c.source ?? null, state: "unknown", value: null, read_at: new Date().toISOString(), note: "no window has been admitted" }));
    return { text: `\n${conditionLines(readings).join("\n")}`, view: { conditions: readings }, clear: !readings.some((r) => r.state === "missed") };
  } catch (e) { return notRead(e, false); }
}
