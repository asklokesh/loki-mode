// #773 / #772: does a brief input measurably help? Compares the recorded runs of one repository with and without shared knowledge
// (.loki-knowledge/, knowledge-read.json), the earlier-outcomes block (outcomes-brief.json) or lessons in the brief (lessons-injected.json): label, cost, time, fix rounds,
// and what later happened to the pull request (outcomes.jsonl). New file: no module owns comparing recorded runs by a brief input (improve_loop.ts
// compares its own candidate trials on its own ledger). Reads only the repository record (runs.jsonl, the run copies under runs/<id>/,
// outcomes.jsonl); no model call, no network call; it never changes a label, a switch or a default. It states numbers, never that an input helps.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../engine10/events.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { listRuns, readOutcomes, recordDir, repoId, type RunOutcome } from "../util/repo_record.ts";

/** LOKI_COMPARE_ID: one id two runs share so they read as a pair (same issue, one with the input, one with it switched off). */
export const COMPARE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const comparisonId = (env: NodeJS.ProcessEnv = process.env): string | null => { const v = (env["LOKI_COMPARE_ID"] ?? "").trim(); return COMPARE_ID_RE.test(v) ? v : null; };
/** Fewer runs than this in an arm (or pairs) and the comparison says nothing: with 4 runs one run moves a finish rate by 25 points, and these are
 *  plain counts and medians, not a significance test. */
export const MIN_PER_ARM = 5, MIN_PAIRS = 5;

export type Input = "knowledge" | "outcomes" | "lessons";
export const INPUTS: Record<Input, { file: string; title: string; name: string }> = {
  knowledge: { file: "knowledge-read.json", title: "Shared knowledge", name: "shared knowledge" },
  outcomes: { file: "outcomes-brief.json", title: "Earlier-outcomes block", name: "the earlier-outcomes block" },
  lessons: { file: "lessons-injected.json", title: "Lessons in the brief", name: "lessons in the brief" },
};
/** Which arm a run is in: with (the input reached its brief), off (switched off for the run), none (on but nothing to read), unknown (no record). */
export type Arm = "with" | "off" | "none" | "unknown";
export interface ArmRun { run_id: string; issue: number | null; arm: Arm; comparison: string | null; label: string | null; finished: boolean; usd: number | null; seconds: number | null; fix_rounds: number; outcome: RunOutcome | null }

const readJson = (p: string): Record<string, unknown> | null => { try { const j: unknown = JSON.parse(readFileSync(p, "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j as Record<string, unknown> : null; } catch { return null; } };
/** The arm of one run copy for an input, from the file the run wrote at implement. A run from before that file (knowledge only) is "with" when its
 *  knowledge.pack event says committed facts were kept, else unknown: an older run cannot tell switched off from nothing to read. */
export function armOf(input: Input, runCopy: string, events: readonly EventEnvelope[] = []): { arm: Arm; comparison: string | null } {
  const j = readJson(join(runCopy, INPUTS[input].file));
  if (!j) {
    const kept = (events.findLast((e) => e.type === "knowledge.pack")?.data as { committed?: { kept?: unknown } } | undefined)?.committed?.kept;
    return { arm: input === "knowledge" && typeof kept === "number" && kept > 0 ? "with" : "unknown", comparison: null };
  }
  const comparison = typeof j["comparison_id"] === "string" && COMPARE_ID_RE.test(j["comparison_id"]) ? j["comparison_id"] : null;
  if (input === "lessons") { // a lesson on trial reaches the brief with the switch off, so what was given is read first; a worked example alone is no lesson
    const given = Array.isArray(j["ids"]) ? j["ids"].length - (typeof j["worked"] === "string" ? 1 : 0) : 0;
    if (given > 0) return { arm: "with", comparison };
    if (typeof j["switch"] !== "string") return { arm: "unknown", comparison };
  }
  if (j["off"] === true || j["switch"] === "off") return { arm: "off", comparison };
  const some = (k: string): boolean => typeof j[k] === "number" && (j[k] as number) > 0;
  return { arm: some("bytes") || some("files") ? "with" : "none", comparison }; // files: what of the folder was in the checkout; bytes: an older run, and the outcomes brief
}
const FINISHED = new Set(["VERIFIED", "ALREADY_SATISFIED"]);
/** One run's measures from its copied events: label (the record's end line first), cost and wall time of run.completed (null cost when run.completed
 *  has none), and the fix rounds it took. */
export function measures(events: EventEnvelope[], endVerdict: string | null): Pick<ArmRun, "label" | "finished" | "usd" | "seconds" | "fix_rounds"> {
  const done = events.findLast((e) => e.type === "run.completed"), d = (done?.data ?? {}) as Record<string, unknown>;
  const label = endVerdict ?? (typeof d["verdict"] === "string" ? d["verdict"] : null);
  const usd = typeof d["cost_usd"] === "number" && Number.isFinite(d["cost_usd"]) ? d["cost_usd"] : null; // a run that did not price itself stays unpriced: the cost events alone can undercount
  const started = events.find((e) => e.type === "run.started");
  const seconds = typeof d["wall_s"] === "number" && d["wall_s"] > 0 ? d["wall_s"] : started && done ? Math.max(0, (Date.parse(done.ts) - Date.parse(started.ts)) / 1000) : null;
  return { label, finished: label !== null && FINISHED.has(label.toUpperCase().replace(/ /g, "_")), usd, seconds, fix_rounds: events.filter((e) => e.type === "fix.round").length };
}
/** Every ended run of a record that has a run copy, with its arm for the input. Runs with no copy are counted apart. Never throws. */
export function armRuns(record: string, input: Input): { runs: ArmRun[]; noCopy: number } {
  const out: ArmRun[] = [], outcomes = readOutcomes(record); let noCopy = 0;
  for (const { start, end } of listRuns(record)) {
    if (!end) continue;
    if (!end.copy) { noCopy++; continue; }
    const copy = join(record, end.copy), events = readEvents(join(copy, "events.jsonl")), { arm, comparison } = armOf(input, copy, events);
    out.push({ run_id: start.run_id, issue: start.issue, arm, comparison, ...measures(events, end.verdict), outcome: outcomes.get(start.run_id) ?? null });
  }
  return { runs: out, noCopy };
}

const median = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
export interface ArmStats { n: number; finished: number; finish_rate: number | null; median_usd: number | null; priced: number; median_seconds: number | null; mean_fix_rounds: number | null; merged_as_delivered: number; outcomes_read: number }
export function armStats(rs: readonly ArmRun[]): ArmStats {
  const usd = rs.flatMap((r) => (r.usd === null ? [] : [r.usd])), sec = rs.flatMap((r) => (r.seconds === null ? [] : [r.seconds])), read = rs.filter((r) => r.outcome);
  return { n: rs.length, finished: rs.filter((r) => r.finished).length, finish_rate: rs.length ? rs.filter((r) => r.finished).length / rs.length : null, median_usd: median(usd), priced: usd.length,
    median_seconds: median(sec), mean_fix_rounds: rs.length ? rs.reduce((a, r) => a + r.fix_rounds, 0) / rs.length : null,
    merged_as_delivered: read.filter((r) => r.outcome!.state === "merged" && r.outcome!.edit.kind === "as-delivered").length, outcomes_read: read.length };
}
export interface Comparison {
  input: Input; repo: string; with: ArmStats; without: ArmStats; without_off: number; without_none: number; unknown: number; no_copy: number;
  pairs: { n: number; with_better: number; without_better: number; same: number }; enough: boolean; enough_pairs: boolean; verdict: string;
}
/** The comparison for one input. "without" joins the off and none arms (each count is shown). A pair is two runs of the same issue that share a
 *  comparison id, one in each arm; better means finished where the other did not. Only pairs hold the issue fixed: the arm totals mix issues and times. `enough` needs MIN_PER_ARM in each arm; the sentence says plainly when there are too few. */
export function compare(input: Input, repo: string, all: { runs: ArmRun[]; noCopy: number }): Comparison {
  const w = all.runs.filter((r) => r.arm === "with"), wo = all.runs.filter((r) => r.arm === "off" || r.arm === "none");
  const byId = new Map<string, ArmRun[]>();
  for (const r of all.runs) if (r.comparison && r.arm !== "unknown") byId.set(r.comparison, [...(byId.get(r.comparison) ?? []), r]);
  const pairs = { n: 0, with_better: 0, without_better: 0, same: 0 };
  for (const rs of byId.values()) {
    const a = rs.find((r) => r.arm === "with"), b = rs.find((r) => (r.arm === "off" || r.arm === "none") && a !== undefined && r.issue !== null && r.issue === a.issue);
    if (!a || !b) continue;
    pairs.n++;
    if (a.finished === b.finished) pairs.same++; else if (a.finished) pairs.with_better++; else pairs.without_better++;
  }
  const ws = armStats(w), wos = armStats(wo), enough = ws.n >= MIN_PER_ARM && wos.n >= MIN_PER_ARM, enoughPairs = pairs.n >= MIN_PAIRS;
  const { name } = INPUTS[input];
  const verdict = enough || enoughPairs
    ? `Measured over ${ws.n} runs with ${name} and ${wos.n} without; only the ${pairs.n} pair${pairs.n === 1 ? "" : "s"} ran the same issue, the arm totals mix different issues and times. These are counts and medians, not a significance test; read them, do not take them as proof.`
    : `Too few runs to say anything about ${name}: ${ws.n} with and ${wos.n} without (${pairs.n} pair${pairs.n === 1 ? "" : "s"}); at least ${MIN_PER_ARM} in each arm, or ${MIN_PAIRS} pairs, are needed, because with fewer one run moves the finish rate by 20 points or more.`;
  return { input, repo, with: ws, without: wos, without_off: all.runs.filter((r) => r.arm === "off").length, without_none: all.runs.filter((r) => r.arm === "none").length,
    unknown: all.runs.filter((r) => r.arm === "unknown").length, no_copy: all.noCopy, pairs, enough, enough_pairs: enoughPairs, verdict };
}

const pct = (x: number | null): string => (x === null ? "-" : `${Math.round(x * 100)}%`), money = (x: number | null): string => (x === null ? "-" : `$${x.toFixed(2)}`), secs = (x: number | null): string => (x === null ? "-" : `${Math.round(x / 60)} min`), num1 = (x: number | null): string => (x === null ? "-" : x.toFixed(1));
export function renderComparison(c: Comparison): string {
  const row = (name: string, s: ArmStats): string => `  ${name.padEnd(8)} runs ${String(s.n).padStart(3)}  finished ${pct(s.finish_rate).padStart(4)} (${s.finished})  median cost ${money(s.median_usd)} (${s.priced} priced)  median time ${secs(s.median_seconds)}  fix rounds ${num1(s.mean_fix_rounds)}  merged as delivered ${s.merged_as_delivered} of ${s.outcomes_read} read`;
  return [`${INPUTS[c.input].title} in ${c.repo}:`, row("with", c.with), row("without", c.without),
    `  without = ${c.without_off} switched off + ${c.without_none} with nothing to read; ${c.unknown} run${c.unknown === 1 ? "" : "s"} recorded nothing about it (older versions); ${c.no_copy} without a run copy`,
    `  pairs (same LOKI_COMPARE_ID): ${c.pairs.n}; with finished and without did not: ${c.pairs.with_better}; the other way: ${c.pairs.without_better}; same: ${c.pairs.same}`,
    ...(c.input === "lessons" ? ["  the approved notes in .loki-knowledge/reviews/ are there in both arms: this compares only what the brief carried"] : []),
    c.verdict].join("\n") + "\n";
}
/** `loki runs --compare knowledge|outcomes|lessons [--json]`: the comparison for this folder's repository record. Exit 0 always (information); 1 on a bad input name. */
export function runCompare(input: string, json: boolean, o: { repoDir?: string; env?: NodeJS.ProcessEnv; out?: (s: string) => void } = {}): number {
  const out = o.out ?? ((s: string) => { process.stdout.write(s); }), env = o.env ?? process.env;
  if (!Object.hasOwn(INPUTS, input)) { process.stderr.write("loki runs: --compare takes knowledge, outcomes or lessons\n"); return 1; }
  let record: string, repo: string;
  try { const id = repoId(o.repoDir ?? process.cwd()); record = recordDir(id, env); repo = id.key; } catch { out("No comparison: this folder's repository has no record.\n"); return 0; }
  const c = compare(input as Input, repo, armRuns(record, input as Input));
  out(json ? `${JSON.stringify(c)}\n` : renderComparison(c));
  return 0;
}
