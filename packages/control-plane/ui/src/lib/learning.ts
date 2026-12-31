// The checks part of GET /v1/learning, as loki-ts/src/metrics/scorecard.ts answers it (checksPart), and the replay and keep actions on a candidate.
import { sendJson, type LearningDone } from "../api";

/** What a candidate's `can` may name (loki-ts/src/metrics/improve_loop.ts LoopAct). */
export type CandidateCan = "try" | "accept" | "refuse" | "replay" | "keep" | "take_back";
const act = (what: "replay" | "keep") => (repo: string, id: string): Promise<LearningDone> => sendJson<LearningDone>("POST", `/v1/learning/lessons/${encodeURIComponent(id)}/${what}`, { repo });
export const replayChange = act("replay");
export const keepChange = act("keep");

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

/** outcomes_not_read: pull requests whose outcome was never read, so no row counts what became of them. */
export interface ChecksPart { rows: CheckValue[]; receipts_read: number; receipts_not_read: number; outcomes_not_read: number; complete: boolean }

/** checks absent: nothing to draw. null with checks_say: it could not be read. */
export interface ChecksAnswer { checks?: ChecksPart | null; checks_say?: string }
