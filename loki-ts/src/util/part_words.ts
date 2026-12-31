// What a part may do, in the words its result file states: what it needs, what happens when a call fails, what it can safely resume and when it must stop.
// New file because the Hub page reads these words too, and parts.ts reads the disk, so a page cannot import it. A statement a file does not make is "not stated".
export type FailureOutcome = "held" | "retried" | "skipped";
export interface FailureRule { when: string; then: FailureOutcome }
export interface PartFacts { permissions: string[]; on_failure: FailureRule[]; resumes: string[]; stops: string[] }
export type FactKey = keyof PartFacts;

export const FACT_KEYS: readonly FactKey[] = ["permissions", "on_failure", "resumes", "stops"];
export const FACT_TITLES: Record<FactKey, string> = { permissions: "What it needs", on_failure: "When a call fails", resumes: "Safe to resume", stops: "When it stops" };
export const OUTCOME_WORDS: Record<FailureOutcome, string> = { held: "held", retried: "tried again", skipped: "skipped" };
export const NOT_STATED = "not stated";

const sentences = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string" && v.trim() !== "") : []);
const rules = (x: unknown): FailureRule[] => (Array.isArray(x) ? x : []).flatMap((v) => {
  const o = v as { when?: unknown; then?: unknown } | null;
  return o && typeof o.when === "string" && o.when.trim() !== "" && (o.then === "held" || o.then === "retried" || o.then === "skipped") ? [{ when: o.when, then: o.then }] : [];
});

/** The statements of one result file, or of a row that carries them. What is absent or in another shape reads as none. */
export function factsOf(raw: unknown): PartFacts {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { permissions: sentences(o["permissions"]), on_failure: rules(o["on_failure"]), resumes: sentences(o["resumes"]), stops: sentences(o["stops"]) };
}

/** The statements that are missing, by key. [] means all four are there. */
export const unstated = (f: PartFacts): FactKey[] => FACT_KEYS.filter((k) => f[k].length === 0);

/** The lines of one statement, or the one line "not stated". */
export function factLines(f: PartFacts, key: FactKey): string[] {
  const lines = key === "on_failure" ? f.on_failure.map((r) => `${OUTCOME_WORDS[r.then]}: ${r.when}`) : f[key];
  return lines.length ? lines : [NOT_STATED];
}
