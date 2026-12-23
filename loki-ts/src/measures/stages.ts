// Where the time of delivered work went, stage by stage. Pure: no database, no fetch, no clock. compute.ts counts pieces; this splits their time.
export type StageKey = "asked_to_start" | "plan" | "build" | "check" | "review" | "seal" | "finished_to_merged" | "merged_to_live";
/** A stage event's name to the row it is counted in. A name that is not here is counted under "build" and named in that row's note. */
export const STAGE_OF: Readonly<Record<string, StageKey>> = { intake: "plan", plan: "plan", wall: "plan", blind: "plan", implement: "build", fix: "build", verify: "check", prove: "check", deep: "check", xreview: "review", commit: "seal", seal: "seal", pr: "seal" };
/** One stage.completed or stage.failed event: its stage and data.duration_s. run is "<source_id>/<run_id>". */
export interface StageSpan { run: string; stage: string; seconds: number }
/** runs: "<source_id>/<run_id>" of every try. */
export interface PieceTimes { id: string; asked_at: string | null; started_at: string | null; ended_at: string | null; merged_at: string | null; live_at: string | null; runs: string[] }
export interface StageRow { key: StageKey; name: string; whose: "Loki" | "people"; median_ms: number | null; slow_ms: number | null; n: number; share_pct: number | null; text: string; longest: boolean; do: { say: string; href: string } | null; note: string | null }
export interface StagesAnswer { rows: StageRow[]; say: string; pieces: number; full_suite_ms: number | null }

const ROWS: readonly [StageKey, string, "Loki" | "people"][] = [
  ["asked_to_start", "Asked to started", "people"],
  ["plan", "Understanding and planning", "Loki"],
  ["build", "Building", "Loki"],
  ["check", "Checking", "Loki"],
  ["review", "Review by a second reader", "Loki"],
  ["seal", "Sealing and opening the pull request", "Loki"],
  ["finished_to_merged", "Finished to merged", "people"],
  ["merged_to_live", "Merged to live", "people"],
];
const DO: Partial<Record<StageKey, { say: string; href: string }>> = {
  asked_to_start: { say: "Backlog can start a set number of issues a day by itself.", href: "#repos" },
  finished_to_merged: { say: "A kind of change may merge by itself once its record allows it. See Learning on the repository.", href: "#repos" },
  merged_to_live: { say: "Loki can carry a merged change to live when delivery is on for the repository.", href: "#repos" },
};

const median = (a: readonly number[]): number | null => {
  if (a.length === 0) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return Math.round(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2);
};
/** The value nine in ten are under. */
const slow = (a: readonly number[]): number | null => {
  if (a.length === 0) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]!);
};
const words = (ms: number | null): string => {
  if (ms === null) return "not measured";
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
  return `${Math.round(min / (24 * 60))} days`;
};
/** The time between two marks; null when one is missing or they are out of order. */
const between = (from: string | null, to: string | null): number | null => {
  if (from === null || to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

export function stageRows(pieces: readonly PieceTimes[], spans: readonly StageSpan[], fullSuite: readonly { run: string; seconds: number }[]): StagesAnswer {
  const byRun = new Map<string, StageSpan[]>();
  for (const s of spans) {
    const have = byRun.get(s.run);
    if (have) have.push(s);
    else byRun.set(s.run, [s]);
  }
  const suiteByRun = new Map<string, number>();
  for (const s of fullSuite) suiteByRun.set(s.run, (suiteByRun.get(s.run) ?? 0) + s.seconds * 1000);
  const times = new Map<StageKey, number[]>(ROWS.map(([key]) => [key, []]));
  const suites: number[] = [];
  const unknown = new Set<string>();
  let silent = 0;
  for (const p of pieces) {
    const sums = new Map<StageKey, number>();
    let suite: number | null = null;
    for (const run of p.runs) {
      const own = byRun.get(run);
      if (!own) silent++;
      for (const s of own ?? []) {
        const known = Object.hasOwn(STAGE_OF, s.stage);
        if (!known) unknown.add(s.stage);
        const key = known ? STAGE_OF[s.stage]! : "build";
        sums.set(key, (sums.get(key) ?? 0) + s.seconds * 1000);
      }
      const t = suiteByRun.get(run);
      if (t !== undefined) suite = (suite ?? 0) + t;
    }
    if (suite !== null) suites.push(suite);
    const gaps: [StageKey, number | null][] = [
      ["asked_to_start", between(p.asked_at, p.started_at)],
      ["finished_to_merged", between(p.ended_at, p.merged_at)],
      ["merged_to_live", between(p.merged_at, p.live_at)],
    ];
    for (const [key, ms] of gaps) if (ms !== null) sums.set(key, ms);
    for (const [key, ms] of sums) times.get(key)!.push(ms);
  }
  const notes = [
    silent ? `${silent} ${silent === 1 ? "run" : "runs"} sent no stage events and ${silent === 1 ? "is" : "are"} in none of Loki's rows` : "",
    unknown.size ? `also counts the stages ${[...unknown].sort().join(", ")}` : "",
  ].filter(Boolean).join("; ");
  const rows: StageRow[] = ROWS.map(([key, name, whose]) => {
    const all = times.get(key)!;
    const median_ms = median(all);
    return { key, name, whose, median_ms, slow_ms: slow(all), n: all.length, share_pct: null, text: words(median_ms), longest: false, do: null, note: key === "build" && notes ? notes : null };
  });
  const total = rows.reduce((n, r) => n + (r.median_ms ?? 0), 0);
  for (const r of rows) r.share_pct = r.median_ms === null || total === 0 ? null : Math.round((r.median_ms / total) * 100);
  const full_suite_ms = median(suites);
  const top = rows.reduce<StageRow | null>((best, r) => (r.median_ms !== null && (best === null || r.median_ms > best.median_ms!) ? r : best), null);
  if (top) {
    top.longest = true;
    top.do = top.key === "check" ? (full_suite_ms === null ? null : { say: `The full test command is ${words(full_suite_ms)} of this.`, href: "" }) : DO[top.key] ?? null;
  }
  const say = top
    ? `Most of the time goes to ${top.name}: ${top.text}, ${top.share_pct ?? 0} percent.`
    : pieces.length === 0
      ? "No piece of work was delivered in this period, so there is nothing to split."
      : "The time of the delivered work was not measured, so there is nothing to split.";
  return { rows, say, pieces: pieces.length, full_suite_ms };
}
