// loki improve causes: the same cause across runs grouped, ranked, and the place it gets fixed. New file: no module owns cross-run failure
// causes (stats --outcomes owns numbers per run, lessons owns PR lessons). CORE ships the final exports; the TRIAGE lane fills the bodies.
// FixPlace and fixPlaceOf live in CORE's improve.ts, so LOOP does not depend on this file.
import type { BlameLayer, Confidence } from "./blame.ts";
import type { FixPlace, LaneMain, SkipReason } from "./improve.ts";

export interface CauseGroup {
  key: string;                 // layer + "|" + cause
  layer: BlameLayer; cause: string; plain: string;
  count: number;               // blamed runs whose primary step is this cause
  tasks: number;               // distinct task_sha256 among them (runs with none count one each)
  cost: { usd: number | null; priced: number };      // sum over runs with a measured cost; usd null when priced is 0
  wall_s: { total: number | null; measured: number };
  last_at: string | null;
  runs: string[];              // newest first, at most 20
  confidence: Record<Confidence, number>;
  subjects: { subject: string; count: number; tasks: number }[];   // the most frequent subjects, at most 5; tasks = distinct task_sha256 the subject was seen on
  note: string | null;         // set when one subject was seen on 3 or more tasks
  fix: FixPlace; fix_plain: string; next_step: string;
}
export interface CausesReport {
  schema: "loki.improve.causes/1";
  window: { runs_read: number; ok: number; blamed: number; skipped: Record<SkipReason, number> };
  groups: CauseGroup[];        // ranked
}

/** `loki improve` and `loki improve causes`. */
export const runCauses: LaneMain = async () => {
  process.stderr.write("loki improve causes: this part is not in this build\n");
  return 2;
};
