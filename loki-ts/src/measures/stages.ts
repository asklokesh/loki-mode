// Where the time and the dollars of delivered work went, stage by stage. Pure: no database, no fetch, no clock. compute.ts counts pieces; this splits their time and their cost.
export type StageKey = "asked_to_start" | "plan" | "build" | "check" | "review" | "seal" | "unassigned" | "finished_to_merged" | "merged_to_live";
/** A stage event's name to the row it is counted in. A name that is not here is counted under "build" and named in that row's note. */
export const STAGE_OF: Readonly<Record<string, StageKey>> = { intake: "plan", plan: "plan", wall: "plan", blind: "plan", implement: "build", fix: "build", verify: "check", prove: "check", deep: "check", xreview: "review", commit: "seal", seal: "seal", pr: "seal" };
/** The seconds one run spent in one stage (runSpans below: the receipt's time split, else data.duration_s). run is "<source_id>/<run_id>". */
export interface StageSpan { run: string; stage: string; seconds: number }
/** runs: "<source_id>/<run_id>" of every try. */
export interface PieceTimes { id: string; asked_at: string | null; started_at: string | null; ended_at: string | null; merged_at: string | null; live_at: string | null; runs: string[] }
export interface StageRow { key: StageKey; name: string; whose: "Loki" | "people"; median_ms: number | null; slow_ms: number | null; n: number; share_pct: number | null; text: string; longest: boolean; do: { say: string; href: string } | null; note: string | null; usd: number | null; usd_share_pct: number | null; parts: BuildPart[] | null }
export interface StagesAnswer { rows: StageRow[]; say: string; pieces: number; full_suite_ms: number | null; usd_total: number | null; usd_not_delivered: number | null; tries: number | null; own_agents: { sessions: number; usd: number; other_sessions: number; other_usd: number } | null; later_runs: LaterRuns | null; money_say: string; rounds: RoundsFigure | null; rounds_say: string; /** Only the Hub sends it: the looks before a yes of the period. */ looks?: Looks }
/** One run's length from its first event to its end (null while it has no end), and whether its stage seconds are the sealed receipt's time split. */
export interface RunTime { seconds: number | null; receipt: boolean }
/** One run's record of rounds: back is how often its work went back to the builder inside the run. */
export interface RunRounds { run: string; back: number }
/** changes: delivered pieces. median and most are over those that went back; null when none did. no_record: pieces none of whose runs has a record. */
export interface RoundsFigure { changes: number; went_back: number; median: number | null; most: number | null; no_record: number }
/** n: looks that ended. usd: the sum of those with a price, null when none has one. unpriced: those without. */
export interface Looks { n: number; usd: number | null; unpriced: number }
export const looksSay = (l: Looks): string => {
  const cost = l.usd === null ? "cost not measured" : `$${l.usd.toFixed(2)}${l.unpriced ? ` for ${l.n - l.unpriced} of them, ${l.unpriced} not measured` : ""}`;
  return `Looks before a yes: ${l.n}, ${cost}. They belong to no run.`;
};
/** The counts on a cost event: input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens. */
export interface TokenSplit { fresh: number; read: number; written: number; out: number }
/** One work.step event of a run; run is "<source_id>/<run_id>". */
export interface RunStep { run: string; step: string }
/** The runs of the delivered pieces after each piece's first run. */
export interface LaterRuns { went_on: number; started_over: number; unknown: number }
/** A session resumed after another ran: -impl-pf, -impl-rv, -prv-r, -prv-rn. */
export const calledBack = (session: string): boolean => /-(impl|prv)-[a-z-]+$/.test(session);
/** One cost event. usd is null when data.usd is not a number. own_agents: the session.started event of the same session_id has data.ultracode set. */
export interface StageCost { run: string; stage: string; session: string; usd: number | null; seconds: number | null; own_agents: boolean; tokens: TokenSplit | null; discarded?: boolean }
export type BuildPartKey = "first_build" | "proof" | "hand_back" | "fix" | "judging" | "reader" | "other";
export interface BuildPart { key: BuildPartKey; name: string; usd: number | null; minutes: number | null; sessions: number; share_pct: number | null; tokens: TokenSplit | null; called_back: number; written_again: number | null; note?: string }
/** The tokens of one part of building as a sentence; null when none were measured, or when an older Hub does not send them. */
export const tokensSay = (p: BuildPart): string | null => {
  if (!p.tokens) return null;
  const n = (v: number): string => (v >= 1e6 ? `${(v / 1e6).toFixed(1)} million` : v >= 1e3 ? `${Math.round(v / 1e3)} thousand` : String(v));
  let say = `${p.name}: the model wrote ${n(p.tokens.out)} tokens and read ${n(p.tokens.read)} from its cache; ${n(p.tokens.written)} were put in the cache and ${n(p.tokens.fresh)} were read without it.`;
  if (p.called_back > 0 && p.written_again !== null) say += ` ${p.called_back} called-back ${p.called_back === 1 ? "session" : "sessions"} put ${n(p.written_again)} in again after a wait.`;
  return say;
};
const PARTS: readonly [BuildPartKey, string][] = [
  ["first_build", "First build"],
  ["proof", "Writing the proof"],
  ["hand_back", "Going back after the proof or the review"],
  ["fix", "Fix rounds"],
  ["judging", "Review and judging calls"],
  ["reader", "The second reader's reads"],
  ["other", "Other"],
];
/** Which part of building a session is; null: not a part of building. The id suffixes are the ones phaseOfIteration lists (engine10/stages/implement.ts line 935). */
export const partOfSession = (stage: string, session: string): BuildPartKey | null => {
  if (session.startsWith("reader:")) return "reader"; // one read (readerReads): a child call, so no cost event names it
  if (session.startsWith("judge:")) return stage === "implement" || stage === "fix" || stage === "prove" ? "judging" : null;
  if (stage === "prove") return "proof";
  if (stage === "fix") return "fix";
  if (stage !== "implement") return null;
  if (session.endsWith("-impl")) return "first_build";
  return session.includes("-impl-pf") || session.endsWith("-rv") ? "hand_back" : "other";
};
/** The second reader's reads of one run, for the Hub and `loki metrics` alike. A run with any review.cost event is read from those alone (an early read is a part of
 *  building, the final one is the review row); an older run is read from review.early, where a read that did not run and names no price is no row. */
export function readerReads(run: string, events: readonly { type: string; stage: string | null; seq: number; data: Record<string, unknown> }[]): StageCost[] {
  const costed = events.filter((e) => e.type === "review.cost");
  const thrown = new Set(events.filter((e) => e.type === "review.discarded").flatMap((d) => {
    const of = costed.filter((e) => e.seq < d.seq && e.data["cost_iteration"] === d.data["cost_iteration"]).sort((a, b) => b.seq - a.seq)[0];
    return of ? [of.seq] : [];
  }));
  const reads = costed.length ? costed : events.filter((e) => e.type === "review.early" && (typeof e.data["usd"] === "number" || e.data["level"] !== "not_run"));
  return reads.map((e) => {
    const usd = e.data["usd"];
    const stage = e.type === "review.cost" ? (e.data["early"] ? "implement" : "xreview") : (e.stage ?? "");
    return { run, stage, session: `reader:${e.seq}`, usd: typeof usd === "number" ? usd : null, seconds: null, own_agents: false, tokens: null, ...(thrown.has(e.seq) ? { discarded: true } : {}) };
  });
}
/** What a part says about reads thrown away; null when none was. */
function thrownSay(name: string, reads: readonly StageCost[], usd: number | null): string | null {
  const thrown = reads.filter((c) => c.discarded).length;
  if (thrown === 0) return null;
  const unpriced = reads.filter((c) => c.usd === null).length;
  const cost = usd === null ? "not measured" : `$${usd.toFixed(2)}${unpriced ? ` for ${reads.length - unpriced} of them, ${unpriced} not measured` : ""}`;
  return `${name}: ${reads.length}, ${cost}. ${thrown} of them ${thrown === 1 ? "was" : "were"} thrown away because the change moved on.`;
}
/** The row a cost event's dollars are counted in. A proof session runs inside the implement stage, so its dollars are building. */
export const COST_KEY = (stage: string): StageKey => (stage === "prove" || !Object.hasOwn(STAGE_OF, stage) ? "build" : STAGE_OF[stage]!);

const ROWS: readonly [StageKey, string, "Loki" | "people"][] = [
  ["asked_to_start", "Asked to started", "people"],
  ["plan", "Understanding and planning", "Loki"],
  ["build", "Building", "Loki"],
  ["check", "Checking", "Loki"],
  ["review", "Review by a second reader", "Loki"],
  ["seal", "Sealing and opening the pull request", "Loki"],
  ["unassigned", "Not assigned to a stage", "Loki"],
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
/** The sum of the numbers that were measured; null when none was. */
const totalOf = (a: readonly (number | null)[]): number | null => {
  const known = a.filter((v): v is number => v !== null);
  return known.length === 0 ? null : known.reduce((n, v) => n + v, 0);
};
const cents = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100);
const percent = (part: number | null, whole: number | null): number | null => (part === null || !whole ? null : Math.round((part / whole) * 100));
/** The time between two marks; null when one is missing or they are out of order. */
const between = (from: string | null, to: string | null): number | null => {
  if (from === null || to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

export function stageRows(pieces: readonly PieceTimes[], spans: readonly StageSpan[], fullSuite: readonly { run: string; seconds: number }[], costs: readonly StageCost[] = [], notDelivered: readonly { run: string; usd: number | null }[] = [], steps?: readonly RunStep[], rounds?: readonly RunRounds[], runTimes?: ReadonlyMap<string, RunTime>): StagesAnswer {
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
  let silent = 0, timed = 0, receipted = 0, over = 0;
  for (const p of pieces) {
    const sums = new Map<StageKey, number>();
    let suite: number | null = null;
    for (const run of p.runs) {
      const own = byRun.get(run);
      if (!own) silent++;
      const time = runTimes?.get(run);
      if (time) {
        timed++;
        if (time.receipt) receipted++;
        // what no stage claims is its own row, so one piece's rows add up to its runs; a run with no end has no length to take it from
        if (time.seconds !== null) {
          const rest = (time.seconds - (own ?? []).reduce((n, s) => n + s.seconds, 0)) * 1000;
          if (rest < -1000) over++;
          sums.set("unassigned", (sums.get("unassigned") ?? 0) + Math.max(0, rest));
        }
      }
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
    silent ? `${silent} ${silent === 1 ? "run" : "runs"} sent no stage events and ${silent === 1 ? "is" : "are"} in no stage's row` : "",
    unknown.size ? `also counts the stages ${[...unknown].sort().join(", ")}` : "",
  ].filter(Boolean).join("; ");
  const split = [
    "Setup, the gaps between stages, the time after the seal and any wait before a run went on",
    receipted ? `Stage times are the sealed receipt's time split for ${receipted} of ${timed} ${timed === 1 ? "run" : "runs"}` : "",
    timed > receipted ? `${timed - receipted} of ${timed} ${timed === 1 ? "run" : "runs"} had no receipt here with a time split, so the stage events' own durations are used` : "",
    over ? `${over} ${over === 1 ? "run has" : "runs have"} stage times that add to more than the run` : "",
  ].filter(Boolean).join("; ");
  const rows: StageRow[] = ROWS.filter(([key]) => key !== "unassigned" || times.get(key)!.length > 0).map(([key, name, whose]) => {
    const all = times.get(key)!;
    const median_ms = median(all);
    return { key, name, whose, median_ms, slow_ms: slow(all), n: all.length, share_pct: null, text: words(median_ms), longest: false, do: null, note: (key === "build" ? notes : key === "unassigned" ? split : "") || null, usd: null, usd_share_pct: null, parts: null };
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
  const later_runs = laterRuns(pieces, steps);
  return { rows, say, pieces: pieces.length, full_suite_ms, later_runs, ...money(rows, pieces, costs, notDelivered), ...wentBack(pieces, rounds, later_runs) };
}

/** How the later runs of the delivered pieces began; null when the steps were not read or no piece has a later run. */
function laterRuns(pieces: readonly PieceTimes[], steps: readonly RunStep[] | undefined): LaterRuns | null {
  const later = pieces.flatMap((p) => p.runs.slice(1));
  if (steps === undefined || later.length === 0) return null;
  const kind = new Map<string, "went_on" | "started_over">();
  for (const s of steps) {
    if (s.step === "continue_pr" || s.step === "continue_attempt") kind.set(s.run, "went_on");
    else if (s.step === "start" && !kind.has(s.run)) kind.set(s.run, "started_over");
  }
  const found: LaterRuns = { went_on: 0, started_over: 0, unknown: 0 };
  for (const run of later) found[kind.get(run) ?? "unknown"]++;
  return found;
}
/** One definition of going back: the rounds inside every run of a delivered piece, plus its later runs. Nothing is said when the rounds were not read. */
function wentBack(pieces: readonly PieceTimes[], rounds: readonly RunRounds[] | undefined, later: LaterRuns | null): Pick<StagesAnswer, "rounds" | "rounds_say"> {
  if (rounds === undefined || pieces.length === 0) return { rounds: null, rounds_say: "" };
  const back = new Map(rounds.map((r) => [r.run, r.back]));
  let no_record = 0;
  const times: number[] = [];
  for (const p of pieces) {
    if (!p.runs.some((run) => back.has(run))) no_record++;
    const n = p.runs.reduce((sum, run) => sum + (back.get(run) ?? 0), 0) + Math.max(0, p.runs.length - 1);
    if (n > 0) times.push(n);
  }
  const figure: RoundsFigure = { changes: pieces.length, went_back: times.length, median: median(times), most: times.length ? Math.max(...times) : null, no_record };
  const plural = (n: number): string => `${n} ${n === 1 ? "time" : "times"}`;
  let say = `Of ${figure.changes} delivered ${figure.changes === 1 ? "change" : "changes"}, ${figure.went_back || "none"} went back to the builder at least once, inside a run after a review or to close open items, or as a later run`;
  say += figure.most === null ? "." : `: ${plural(figure.median!)} in the middle, ${figure.most} at most.`;
  if (no_record) say += ` ${no_record} ${no_record === 1 ? "has" : "have"} no record of rounds inside ${no_record === 1 ? "its runs, so only its" : "their runs, so only their"} later runs are counted.`;
  if (later) say += laterSay(later);
  return { rounds: figure, rounds_say: say };
}
const laterSay = (l: LaterRuns): string => {
  const n = l.went_on + l.started_over + l.unknown;
  const parts = [
    l.went_on ? `${l.went_on} went on from the run before` : "",
    l.started_over ? `${l.started_over} started over` : "",
    l.unknown ? `${l.unknown} ${l.unknown === 1 ? "does" : "do"} not say` : "",
  ].filter(Boolean);
  const last = parts.pop()!;
  return ` Of the ${n} later ${n === 1 ? "run" : "runs"}, ${parts.length ? `${parts.join(", ")} and ${last}` : last}.`;
};

/** The sum of each kind over the events that carry tokens; null when none does. */
const tokensOf = (a: readonly StageCost[]): TokenSplit | null => {
  const known = a.flatMap((c) => (c.tokens ? [c.tokens] : []));
  if (known.length === 0) return null;
  return known.reduce((n, t) => ({ fresh: n.fresh + t.fresh, read: n.read + t.read, written: n.written + t.written, out: n.out + t.out }), { fresh: 0, read: 0, written: 0, out: 0 });
};

/** Every cost counted in the building row is in exactly one part; a stage with no part of its own is "Other". */
const inPart = (c: StageCost, key: BuildPartKey): boolean => COST_KEY(c.stage) === "build" && (partOfSession(c.stage, c.session) ?? "other") === key;

/** Rounds the parts so their cents add up to the row's: the cents left over go to the largest remainders. A part with no price stays unpriced. */
function toTheCent(parts: BuildPart[], row: number | null, rawOf: (key: BuildPartKey) => number | null): void {
  if (row === null) return;
  const priced = parts.flatMap((p) => {
    const raw = rawOf(p.key);
    return raw === null ? [] : [{ p, exact: raw * 100, cents: Math.floor(raw * 100 + 1e-6) }];
  });
  let left = Math.round(row * 100) - priced.reduce((n, x) => n + x.cents, 0);
  for (const x of [...priced].sort((a, b) => b.exact - b.cents - (a.exact - a.cents))) {
    if (left <= 0) break;
    x.cents++;
    left--;
  }
  for (const x of priced) x.p.usd = x.cents / 100;
}

/** Fills the dollar fields of the rows, summed over the runs of the delivered pieces only, and answers the dollar fields of the whole. */
function money(rows: StageRow[], pieces: readonly PieceTimes[], costs: readonly StageCost[], notDelivered: readonly { run: string; usd: number | null }[]): Pick<StagesAnswer, "usd_total" | "usd_not_delivered" | "tries" | "own_agents" | "money_say"> {
  const delivered = new Set(pieces.flatMap((p) => p.runs));
  const own = costs.filter((c) => delivered.has(c.run));
  const sum = totalOf(own.map((c) => c.usd));
  const usd_total = cents(sum);
  for (const r of rows) {
    const raw = totalOf(own.filter((c) => COST_KEY(c.stage) === r.key).map((c) => c.usd));
    r.usd = cents(raw);
    r.usd_share_pct = percent(raw, sum);
    if (r.key !== "build") continue;
    const parts: BuildPart[] = [];
    for (const [key, name] of PARTS) {
      const mine = own.filter((c) => inPart(c, key));
      if (mine.length === 0) continue;
      const usd = totalOf(mine.map((c) => c.usd));
      const seconds = totalOf(mine.map((c) => c.seconds));
      const again = mine.filter((c) => calledBack(c.session));
      parts.push({ key, name, usd: cents(usd), minutes: seconds === null ? null : Math.round(seconds / 6) / 10, sessions: new Set(mine.map((c) => `${c.run} ${c.session}`)).size, share_pct: percent(usd, raw), tokens: tokensOf(mine), called_back: new Set(again.map((c) => `${c.run} ${c.session}`)).size, written_again: tokensOf(again)?.written ?? null });
    }
    toTheCent(parts, r.usd, (key) => totalOf(own.filter((c) => inPart(c, key)).map((c) => c.usd)));
    for (const p of parts) {
      const note = thrownSay(p.name, own.filter((c) => inPart(c, p.key)), p.usd);
      if (note) p.note = note;
    }
    r.parts = parts.length ? parts : null;
  }
  const usd_not_delivered = cents(totalOf(notDelivered.map((c) => c.usd)));
  const read = costs.length > 0 || notDelivered.length > 0;
  const tries = read && pieces.length ? Math.round((pieces.reduce((n, p) => n + p.runs.length, 0) / pieces.length) * 10) / 10 : null;
  const firsts = own.filter((c) => c.usd !== null && partOfSession(c.stage, c.session) === "first_build");
  const count = (a: readonly StageCost[]): number => new Set(a.map((c) => `${c.run} ${c.session}`)).size;
  const withAgents = firsts.filter((c) => c.own_agents);
  const without = firsts.filter((c) => !c.own_agents);
  const own_agents = withAgents.length === 0 ? null : { sessions: count(withAgents), usd: cents(totalOf(withAgents.map((c) => c.usd)))!, other_sessions: count(without), other_usd: cents(totalOf(without.map((c) => c.usd))) ?? 0 };
  const top = rows.reduce<StageRow | null>((best, r) => (r.usd !== null && (best === null || r.usd > best.usd!) ? r : best), null);
  let money_say = "Dollars were not measured for these runs.";
  if (usd_total !== null && top) {
    money_say = `$${usd_total.toFixed(2)} went to work that was delivered, ${top.usd_share_pct ?? 0} percent of it to ${top.name}.`;
    if (usd_not_delivered !== null && usd_not_delivered > 0) money_say += ` $${usd_not_delivered.toFixed(2)} more went to runs of work not known to be merged.`;
    const unpriced = count(own.filter((c) => c.usd === null));
    if (unpriced) money_say += ` ${unpriced} ${unpriced === 1 ? "session" : "sessions"} of delivered work had no measured cost and ${unpriced === 1 ? "is" : "are"} not in that sum.`;
    if (tries !== null && tries > 1.5) money_say += ` A delivered piece took ${tries} runs.`;
    if (own_agents) money_say += ` ${own_agents.sessions} first ${own_agents.sessions === 1 ? "build started its" : "builds started their"} own agents and cost $${own_agents.usd.toFixed(2)}; the other ${own_agents.other_sessions} cost $${own_agents.other_usd.toFixed(2)}.`;
  }
  return { usd_total, usd_not_delivered, tries, own_agents, money_say };
}

type StageEvent = { type: string; stage: string | null; seq: number; ts?: string; data: unknown };
/** The stage seconds of one run. With the receipt's split: its buckets (a parallel group counts as its first stage; setup and orchestration are no stage) and the stages
 *  that ran after the seal, which the receipt cannot hold. Without: each stage event's own duration_s. */
export function runSpans(run: string, events: readonly StageEvent[], split: Record<string, number> | null): StageSpan[] {
  const sealed = split ? Math.max(...events.filter((e) => e.type === "receipt.sealed").map((e) => e.seq)) : -1;
  const spans: StageSpan[] = Object.entries(split ?? {}).filter(([k]) => k !== "setup" && k !== "orchestration").map(([k, seconds]) => ({ run, stage: k.split("+")[0]!, seconds }));
  for (const e of events) {
    const s = (e.data as { duration_s?: unknown } | null)?.duration_s;
    if ((e.type === "stage.completed" || e.type === "stage.failed") && e.stage && typeof s === "number" && (!split || (e.seq > sealed && e.stage !== "seal"))) spans.push({ run, stage: e.stage, seconds: s });
  }
  return spans;
}

/** What one run's own record says about where its time and rounds went. null: the record cannot say, which is never 0. */
export interface RunFacts {
  stages_s: Record<string, number> | null;        // null without the sealed receipt's time split
  unnamed_s: number | null;                       // the split's setup and orchestration buckets
  before_first_call_s: number | null;             // first event to the first session.started
  fix_rounds: number | null;
  rounds_no_hold: number | null;                  // rounds after which everything they were given still held; null when no round can be told
  repeats: number | null;                         // loop.repeat lines that ran a round
  thrown_reviews: { n: number; usd: number | null; unpriced: number } | null;
  judged: { kind: string; outcome: string }[] | null; // the open-items judge's verdict on each hold that stayed
}
export const NO_FACTS: RunFacts = { stages_s: null, unnamed_s: null, before_first_call_s: null, fix_rounds: null, rounds_no_hold: null, repeats: null, thrown_reviews: null, judged: null };
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** The failing check names of one verify stage's end. */
const failing = (e: StageEvent): string[] => list(rec(e.data)["checks"]).map(rec).filter((c) => c["result"] === "fail").map((c) => String(c["name"]));
const roundsWithoutHold = (events: readonly StageEvent[], held: ReadonlySet<string> | null): number | null => {
  let none = 0, told = 0, from = 0;
  events.forEach((e, i) => {
    if (e.type !== "fix.round") return;
    const closure = events.slice(from, i).filter((x) => x.type === "loop.repeat" && rec(x.data)["closure"] === true).at(-1);
    from = i + 1;
    const verifies = (xs: readonly StageEvent[]): StageEvent[] => xs.filter((x) => x.type === "stage.completed" && x.stage === "verify");
    const given = list(rec(closure?.data)["items"]).map(String), before = verifies(events.slice(0, i)).at(-1), after = verifies(events.slice(i + 1))[0];
    const failed = before ? failing(before) : [];
    const stayed = closure ? (held && given.length ? given.every((k) => held.has(k)) : null) : after && failed.length ? failed.every((n) => failing(after).includes(n)) : null;
    if (stayed === null) return;
    told += 1;
    if (stayed) none += 1;
  });
  return told ? none : events.some((e) => e.type === "fix.round") ? null : 0;
};
/** The facts of one run. `events` are the lines the caller trusts; `split` is the sealed receipt's time split, or null. */
export function runFacts(events: readonly StageEvent[], split: Record<string, number> | null): RunFacts {
  const lines = events.map((e) => ({ ...e, data: rec(e.data) }));
  const stages: Record<string, number> = {};
  if (split) for (const s of runSpans("", events, split)) stages[s.stage] = (stages[s.stage] ?? 0) + s.seconds;
  const t0 = Date.parse(events[0]?.ts ?? ""), t1 = Date.parse(events.find((e) => e.type === "session.started")?.ts ?? "");
  const sealedBy = lines.filter((e) => e.type === "receipt.sealed").at(-1)?.data["held_by"];
  const held = Array.isArray(sealedBy) ? new Set(sealedBy.map((h) => String(rec(h)["kind"]))) : null;
  const thrown = readerReads("", lines).filter((c) => c.discarded);
  const priced = thrown.filter((c) => c.usd !== null);
  const judged = lines.filter((e) => e.type === "judge" && e.data["key"] === "open-items").flatMap((e) => list(e.data["items"]).map(rec))
    .map((j) => ({ kind: String(j["kind"]), outcome: String(j["outcome"]) }));
  return {
    stages_s: split ? stages : null,
    unnamed_s: split ? (split["setup"] ?? 0) + (split["orchestration"] ?? 0) : null,
    before_first_call_s: Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0 ? (t1 - t0) / 1000 : null,
    fix_rounds: events.filter((e) => e.type === "fix.round").length,
    rounds_no_hold: roundsWithoutHold(events, held),
    repeats: lines.filter((e) => e.type === "loop.repeat" && e.data["skipped"] !== true).length,
    thrown_reviews: { n: thrown.length, usd: thrown.length && !priced.length ? null : priced.reduce((n, c) => n + c.usd!, 0), unpriced: thrown.length - priced.length },
    judged: held ? judged.filter((j) => held.has(j.kind)) : null,
  };
}
