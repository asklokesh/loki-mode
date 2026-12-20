// The dark run timeline bar (the concept's "scrub"): one segment per stage, sized by the time it took. Pure: draws only what it is given.
// The Detail lane passes the run's stages; nothing here reads the network.

export type StageStatus = "done" | "running" | "waiting" | "skipped" | "failed";
export interface TimelineStageView {
  name: string;
  status: StageStatus;
  /** The words under the name, already plain: "3s", "11m 11s", "opened", "skipped". Null shows a word for the status. */
  duration: string | null;
  /** Seconds, only to size the segment. Missing or null gives the segment a small fixed share. */
  seconds?: number | null;
  /** The whole reason a skipped stage gave, shown on hover; the duration carries a short form. */
  why?: string;
}

const WORD: Record<StageStatus, string> = { done: "done", running: "working", waiting: "next", skipped: "skipped", failed: "stopped here" };

/** current: the name of the stage that is running now. It wins over the stage's own status, so the bar and the label agree on one source. */
export function Timeline({ stages, current = null, label = "Run timeline" }: { stages: TimelineStageView[]; current?: string | null; label?: string }) {
  if (stages.length === 0) return null;
  const known = stages.map((s) => (typeof s.seconds === "number" && s.seconds > 0 ? s.seconds : 0));
  const total = known.reduce((a, b) => a + b, 0);
  const lc = current ? current.toLowerCase() : null;
  return (
    <ol className="scrub" aria-label={label} tabIndex={0}>
      {stages.map((s, i) => {
        const st: StageStatus = lc && s.name.toLowerCase() === lc ? "running" : s.status;
        const cls = st === "running" ? "sg now" : st === "done" ? "sg on" : st === "failed" ? "sg fail" : "sg wait";
        // Each segment gets at least a 2-share so short stages stay readable; the rest is proportional to measured time.
        const grow = total > 0 ? Math.max(2, Math.round((known[i]! / total) * 24)) : 3;
        return (
          <li key={`${s.name}-${i}`} className={cls} style={{ flex: grow }} aria-current={st === "running" ? "step" : undefined}>
            <b>{s.name}</b>
            <span title={s.why}>{s.duration ?? WORD[st]}</span>
          </li>
        );
      })}
    </ol>
  );
}
