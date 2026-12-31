// What one failure scenario showed, and what a set of them adds up to. Pure data and pure reading, as the rest of measures: no database, file or fetch.
// New file: defs.ts counts delivery records; no module owns how a failure ended (recovered, sent twice, needing a person).

export interface RecoveryRecord {
  scenario: string;
  /** null: the scenario did not get far enough to say */
  recovered: boolean | null;
  /** effects on an outside system beyond the one that was asked for; null: not known */
  duplicate_effects: number | null;
  /** acts only a person can take that were needed to reach the end; null: not known */
  human_acts: number | null;
  /** what was seen instead, or why it is not known; null when there is nothing to add */
  why: string | null;
}

export interface RecoverySummary {
  scenarios: number;
  /** recovered, and nothing sent twice */
  safe: number;
  /** did not recover, or sent something twice */
  unsafe: number;
  not_known: number;
  /** named in the catalogue and with no record */
  not_run: string[];
  /** null when any catalogued scenario is not run or its count is not known: a part is never reported as the whole */
  duplicate_effects: number | null;
  human_acts: number | null;
}

export type Safety = "safe" | "unsafe" | "not_known";

/** A repeat that was sent is unsafe whatever else is unknown; safe needs both facts. */
export function safetyOf(r: RecoveryRecord): Safety {
  if (r.recovered === false || (r.duplicate_effects ?? 0) > 0) return "unsafe";
  return r.recovered === true && r.duplicate_effects === 0 ? "safe" : "not_known";
}

export function recoverySummary(catalogue: readonly string[], records: readonly RecoveryRecord[]): RecoverySummary {
  const by = new Map(records.map((r) => [r.scenario, r]));
  const named = catalogue.map((name) => by.get(name));
  const ran = named.filter((r): r is RecoveryRecord => !!r);
  const total = (k: "duplicate_effects" | "human_acts"): number | null =>
    ran.length === catalogue.length && ran.length > 0 && ran.every((r) => r[k] !== null) ? ran.reduce((n, r) => n + (r[k] ?? 0), 0) : null;
  const count = (s: Safety) => ran.filter((r) => safetyOf(r) === s).length;
  return {
    scenarios: catalogue.length, safe: count("safe"), unsafe: count("unsafe"), not_known: count("not_known"),
    not_run: catalogue.filter((name) => !by.has(name)),
    duplicate_effects: total("duplicate_effects"), human_acts: total("human_acts"),
  };
}
