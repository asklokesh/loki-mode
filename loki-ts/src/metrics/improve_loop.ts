// loki improve loop: a ranked cause becomes a candidate change on this machine, watched first, applied only on counted evidence, taken back if
// it does not help. New file: no module owns candidate changes and their counts. CORE ships the final exports; the LOOP lane fills the bodies.
// Imports CORE only (improve.ts, blame.ts), never improve_causes.ts or improve_data.ts.
import type { RuleMode } from "../engine10/closure.ts";
import type { BlameLayer } from "./blame.ts";
import type { AppliedItem, CandidateKind, LaneMain } from "./improve.ts";

export type CandidateState = "observe" | "ready" | "trial" | "kept" | "rolled_back" | "retired";
export interface Tally { runs: string[]; n: number; recurred: number; verified: number }
export interface Candidate {
  id: string;                  // "c-" + first 12 hex of sha256(kind \0 layer \0 cause \0 target)
  kind: CandidateKind;
  layer: BlameLayer; cause: string;
  target: string;              // lesson: the lesson id. setup_fact: cause + "\0" + subject. route_raise: the model the runs were on
  also: string[];              // lesson only: other lesson ids with exactly the same source runs (one cause seen as many lines), at most 30
  text: string;                // what a session would be told, one line, at most 300 characters
  advise_only: boolean;        // true for setup_fact and route_raise in this version
  state: CandidateState;
  created_at: string; source_runs: string[];
  observe: Tally;              // later counted runs where it would have applied (advice: later counted runs)
  trial: Tally;                // later counted runs where it was applied
  decided_at: string | null; reason: string | null;
}
export interface SeenRun { run_id: string; task_sha256: string | null; verdict: string | null; layer: BlameLayer | null; cause: string | null; subject: string | null; lesson_ids: string[]; applied: AppliedItem[] }
export interface LoopLedger { v: 1; recent: SeenRun[]; candidates: Candidate[] }   // ~/.loki/improve/<repo key>/loop.json; recent = the runs already tallied, at most LOKI_IMPROVE_WINDOW rows
export interface LoopEvent { at: string; id: string; from: CandidateState | null; to: CandidateState; by: "loop" | "person"; mode: RuleMode; reason: string; observe: Tally; trial: Tally }   // history.jsonl, append only

/** One step of the loop over new run folders. Never throws; null when the switch is off or there is no ledger and create is not set. */
export function stepLoop(_repoDir: string, _env: NodeJS.ProcessEnv = process.env, _o: { create?: boolean; maxRuns?: number; wait?: boolean } = {}): LoopLedger | null {
  return null;
}
/** The brief's one read: loop.json only, no lock, no step; [] when off, absent or unreadable. */
export function liveLessonCandidates(_repoDir: string, _env: NodeJS.ProcessEnv = process.env): Candidate[] {
  return [];
}
/** `loki improve loop` and its subcommands. */
export const runLoop: LaneMain = async () => {
  process.stderr.write("loki improve loop: this part is not in this build\n");
  return 2;
};
