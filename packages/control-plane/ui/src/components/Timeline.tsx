// The stage view types lib/detail.ts folds a run's stages into. The run page draws the run's path and spans with TraceTimeline.tsx; this file draws nothing.
export type StageStatus = "done" | "running" | "waiting" | "skipped" | "failed";
export interface TimelineStageView {
  name: string;
  status: StageStatus;
  /** The words under the name, already plain: "3s", "11m 11s", "opened", "skipped". Null shows a word for the status. */
  duration: string | null;
  /** Seconds, only to size the segment. */
  seconds?: number | null;
  /** The whole reason a skipped stage gave. */
  why?: string;
}
