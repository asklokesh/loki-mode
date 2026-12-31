// The checks part of GET /v1/learning, as loki-ts/src/metrics/scorecard.ts answers it (checksPart).

/** The fewest merged changes that say something about a check, as KEPT_MIN in loki-ts/src/measures/kept.ts. */
export const CHECK_MIN = 10;

export interface CheckValue {
  /** text from a repository */
  name: string; runs: number; passed: number; failed: number; not_run: number;
  /** the measured time of its runs; `untimed` runs have none */
  seconds: number; untimed: number;
  /** pull requests it told apart */
  told_apart: number;
  /** merged pull requests whose last run passed it, and what became of them */
  changes: number; stood: number; taken_back: number; repaired: number; too_early: number; not_read: number;
  /** the kinds of the changes taken back or repaired */
  kinds: string[]; say: string;
}

export interface ChecksPart { rows: CheckValue[]; receipts_read: number; receipts_not_read: number; complete: boolean }

/** checks absent: nothing to draw. null with checks_say: it could not be read. */
export interface ChecksAnswer { checks?: ChecksPart | null; checks_say?: string }
