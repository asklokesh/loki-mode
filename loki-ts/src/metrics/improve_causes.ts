// loki improve causes: the same cause across runs grouped, ranked, and the place it gets fixed. New file: no module owns cross-run failure
// causes (stats --outcomes owns numbers per run, lessons owns PR lessons). The dashboard route (control-plane routes/improve.ts) builds the
// same report with the same functions from the events it stores. FixPlace and fixPlaceOf live in CORE's improve.ts, so LOOP does not depend
// on this file. Read and advise only: nothing here writes a file, changes a label, a check or a verdict, or makes a model or network call.
import { dirname } from "node:path";
import { HOLD_LABELS } from "../engine10/hold_labels.ts";
import { plainLine } from "../engine10/output.ts";
import { readOutside } from "../util/outside_log.ts";
import { outcomeRows } from "../util/receipt_record.ts";
import { stayedOf } from "../measures/kept.ts";
import { receiptSha256 } from "../engine10/stages/seal.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { receiptSplit } from "../measures/local.ts";
import { NO_FACTS, runFacts, type RunFacts } from "../measures/stages.ts";
import { pubkeysFromEnv, sealedPrefix, verifyRunIntegrity, type KeyResolver } from "../../../packages/control-plane/src/server/integrity.ts";
import { outsideOf } from "./scorecard.ts";
import { modelRank } from "../runner/model_rank.ts";
import { policyInForce } from "../runner/router/policy.ts";
import { PROVIDER_DEFAULT_MODEL } from "../util/claude_model.ts";
import type { BlameLayer, Confidence } from "./blame.ts";
import { fixPlaceOf, improveWindow, readRunDir, recordsFor, runLessonIdsOf, runsHere, type FixPlace, type ImproveRecord, type LaneMain, type SkipReason, type Trust } from "./improve.ts";

export interface CauseGroup {
  key: string;                 // layer + "|" + cause
  layer: BlameLayer; cause: string; plain: string;
  count: number;               // blamed runs whose primary step is this cause
  tasks: number;               // distinct task_sha256 among them (runs with none count one each)
  cost: { usd: number | null; priced: number };      // sum over runs with a measured cost; usd null when priced is 0
  wall_s: { total: number | null; measured: number };
  last_at: string | null;
  runs: string[];              // every run of the group, newest first
  rules: string[];             // the rules of the primary steps, sorted (for --detail and the Details button)
  confidence: Record<Confidence, number>;
  subjects: { subject: string; count: number; tasks: number }[];   // the most frequent subjects, at most 5; tasks = distinct task_sha256 the subject was seen on
  note: string | null;         // set when one subject of a model group was seen on 3 or more tasks
  fix: FixPlace; fix_plain: string; next_step: string;
}
export interface CausesReport {
  schema: "loki.improve.causes/1";
  window: { runs_read: number; ok: number; blamed: number; skipped: Record<SkipReason, number>; older_not_read?: number };
  groups: CauseGroup[];        // ranked
  holds?: { contradicted: HoldCut[]; agreed: HoldCut[] }; // attached by runCauses: holds against the outside record, by Loki version and hold kind
}
export interface HeldRow { run: string; version: string | null; label: string; held_by: { kind: string; cause: string | null }[]; outside: "right" | "wrong" | null }
export interface HoldCut { version: string; kind: string; contradicted: number; judged: number; runs: string[] }
const holdCut = (rows: readonly HeldRow[], against: "right" | "wrong"): HoldCut[] => {
  const by = new Map<string, HoldCut>();
  for (const r of rows) {
    if (r.outside === null || r.label === "VERIFIED" || r.label === "ALREADY_SATISFIED") continue;
    const version = r.version ?? "unknown";
    for (const kind of new Set(r.held_by.map((h) => h.kind))) {
      const key = `${version}\0${kind}`, c = by.get(key) ?? { version, kind, contradicted: 0, judged: 0, runs: [] };
      c.judged += 1;
      if (r.outside === against) { c.contradicted += 1; c.runs.push(r.run); }
      by.set(key, c);
    }
  }
  return [...by.values()].sort((a, b) => b.contradicted - a.contradicted || b.judged - a.judged || a.version.localeCompare(b.version) || a.kind.localeCompare(b.kind));
};
/** Holds on changes the outside record shows were right. */
export const contradictedHolds = (rows: HeldRow[]): HoldCut[] => holdCut(rows, "right");
/** The twin: holds on changes the outside record shows were wrong. `contradicted` counts the holds it agrees with. */
export const wrongHolds = (rows: HeldRow[]): HoldCut[] => holdCut(rows, "wrong");

export interface RunView { trust: Trust; facts: RunFacts; held_by: HeldRow["held_by"] | null }
/** One run's facts and how far they can be trusted. Reads only: the log's seal chain, the receipt against its sealed hash, the outside log's chain. */
export function factsOf(events: readonly EventEnvelope[], receipt: Record<string, unknown> | null, o: { outsideIntact: boolean; pubkeyFor?: KeyResolver }): RunView {
  const prefix = sealedPrefix(events), sealed = prefix.at(-1)?.type === "log.sealed" && prefix.at(-2)?.type === "run.completed";
  const line = prefix.findLast((e) => e.type === "receipt.sealed")?.data;
  const after = events.slice(prefix.length).some((e) => FACT_LINES.test(e.type) || typeof e.data["verdict"] === "string");
  const swapped = receipt !== null && line !== undefined && receiptSha256(receipt as never) !== line["receipt_sha256"];
  if (!o.outsideIntact || after || swapped || verifyRunIntegrity(events, o.pubkeyFor ? { pubkeyFor: o.pubkeyFor } : {}).tampered) return { trust: "broken", facts: NO_FACTS, held_by: null };
  const held = Array.isArray(line?.["held_by"]) ? (line!["held_by"] as HeldRow["held_by"]) : null;
  return { trust: sealed ? "sealed" : "live", facts: runFacts(prefix, receiptSplit(line?.["receipt_sha256"], receipt)), held_by: held };
}
/** factsOf for one run folder on this machine. */
export function viewRun(repoDir: string, runsDir: string, runId: string): RunView {
  const input = readRunDir(runsDir, runId);
  return factsOf(input.events, input.receipt, { outsideIntact: readOutside(repoDir, runId).intact, pubkeyFor: pubkeysFromEnv() });
}
/** The rows the outside record can judge: a delivered run with a stored outcome (no forge call), a sealed log and a sealed line that names its holds. */
async function heldRows(repoDir: string, records: readonly ImproveRecord[], at: ReadonlyMap<string, string>, now: number): Promise<HeldRow[]> {
  const stored = new Map(((await outcomeRows(repoDir))?.rows ?? []).map((r) => [r.run_id, r.outcome]));
  return records.flatMap((r): HeldRow[] => {
    const o = stored.get(r.run_id);
    const outside = o ? outsideOf(o, stayedOf(o, now)) : null;
    if (outside === null || r.verdict === null) return [];
    const v = viewRun(repoDir, dirname(at.get(r.run_id) ?? ""), r.run_id);
    return v.trust === "sealed" && v.held_by ? [{ run: r.run_id, version: r.loki_version, label: r.verdict, held_by: v.held_by, outside }] : [];
  });
}
const holdLines = (title: string, word: string, cuts: readonly HoldCut[]): string[] => {
  const shown = cuts.filter((c) => c.contradicted > 0);
  return shown.length ? ["", title, ...shown.map((c) => `  ${say(c.kind, 80)} (Loki ${say(c.version, 40)}): ${c.contradicted} of ${c.judged} ${word}. Runs: ${c.runs.map((x) => say(x, 80)).join(" ")}`)] : [];
};
/** What grouping needs beyond the records: the rank of the escalation target (it reads the environment, so the caller computes it)
 *  and whether a run teaches a run lesson (runLessonIdsOf needs the run's events, which the record does not keep). Asked only for model groups. */
export interface CausesCtx { topRank: number; hasRunLesson: (runId: string) => boolean }

/** Where a group gets fixed, in plain words (the plan's table in 2.4). */
export const FIX_PLAIN: Readonly<Record<FixPlace, string>> = {
  users_task: "The task itself: answer the question or rewrite the task",
  loki_bug: "Loki: this is a fault of Loki's own, report it",
  route: "The model the work starts on",
  tool_or_setup: "Your setup: a tool, a service, the checkout or the provider account",
  training_data: "Model training: no setting on your machine fixes this",
  brief_or_lesson: "A note for the next session (a lesson)",
  not_known: "Not known yet",
};
/** One fixed next step per fix place. A flag is named only when `loki start --help` prints it. */
export const NEXT_STEP: Readonly<Record<FixPlace, string>> = {
  users_task: "Answer the question the run asked, or rewrite the task so it decides it, then start it again.",
  loki_bug: "Report it to Loki with the run id; loki improve why <run> --detail shows the record.",
  route: "Start the next run on a stronger model (loki start --session-model <model>).",
  tool_or_setup: "Fix the setup the record names (loki improve why <run> shows it), then run it again.",
  training_data: "Nothing on this machine fixes it: the runs already used the strongest default model.",
  brief_or_lesson: "Run loki improve loop to watch a lesson for this cause on the next runs.",
  not_known: "Open one run with loki improve why <run> --detail, and mark the blame if you can tell whose it is.",
};
const LIMIT_STEP = "Run it again with more time, or report it to Loki.";
const CAP_CAUSE = "the run's time or cost cap was reached";
const CAP_STEP = "Raise the run's time or cost cap (loki start --max-duration or --budget), or split the task.";
/** The next step of one group: two causes name their own, every other one the fixed sentence of its fix place. */
export const nextStepOf = (cause: string, fix: FixPlace): string => (cause.endsWith("reached its time limit") ? LIMIT_STEP : cause === CAP_CAUSE ? CAP_STEP : NEXT_STEP[fix]);

/** Group sentences for the causes whose step sentence names one run's check, stage or count. Every other cause's step sentence is the same on every run. */
const CAUSE_PLAIN: Readonly<Record<string, string>> = {
  "a check fails": "A check fails with the change.",
  "a failing check also fails without the change": "A check fails, and it also fails without the change.",
  "a failing check Loki could not compare with the base": "A check fails, and Loki could not compare it with the code before the change.",
  "a check Loki owns did not pass": "A check Loki itself owns did not pass.",
  "a check did not run": "A check did not run.",
  [CAP_CAUSE]: "The run reached its time or cost cap.",
  "provider refused": "The provider refused the work.",
  "lines no rule knows": "Lines on the record name no cause Loki knows.",
  "no record says why": "No record says why the run ended below VERIFIED.",
};
let plainByKind: Map<string, string> | null = null;
const kindPlain = (): Map<string, string> => (plainByKind ??= new Map(HOLD_LABELS.flatMap((r) => r.kinds.map((k) => [k, r.plain] as const)))); // read at the first use: hold_labels.ts can still be loading when this file loads
const UNKNOWN_LEAD = "Loki's records do not say why.";
/** The plain sentence of a group: the fixed sentence of its cause, else the hold kind's, else the newest run's step sentence. The unknown layer leads with
 *  "Loki's records do not say why." */
function groupPlain(layer: BlameLayer, cause: string, newestStep: string): string {
  if (layer === "unknown" && cause === "no record says why") return "Loki's records do not say why these runs ended below VERIFIED.";
  const body = CAUSE_PLAIN[cause] ?? kindPlain().get(cause) ?? newestStep;
  return layer === "unknown" ? `${UNKNOWN_LEAD} ${body}` : body;
}
const SUBJECT_NOTE = (n: number): string => `The same check failed on ${n} different tasks. A check that fails whatever the task is usually fails without Loki's change too: run it on a clean checkout.`;

/** A line of one of these types after the sealing line is a forged record, not a late note. */
const FACT_LINES = /^(receipt\.sealed|log\.sealed|run\.completed|stage\.|session\.|cost$|fix\.round|loop\.repeat|review\.|judge$)/;
const SKIPS: readonly SkipReason[] = ["no_event_log", "running", "cancelled", "refused", "discarded", "unreadable"];
const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const newestFirst = (a: ImproveRecord, b: ImproveRecord): number => ((b.at ?? "") < (a.at ?? "") ? -1 : (b.at ?? "") > (a.at ?? "") ? 1 : b.run_id < a.run_id ? -1 : b.run_id > a.run_id ? 1 : 0);
/** A run's task identity: its task_sha256, else the run itself (a run with no task hash counts as its own task). */
const taskOf = (r: ImproveRecord): string => r.task_sha256 ?? `run:${r.run_id}`;

/** Rank: known layers before unknown; then count; then measured cost (a group with no priced run goes after one with); then key. */
export function rankGroups(a: CauseGroup, b: CauseGroup): number {
  const ua = a.layer === "unknown" ? 1 : 0, ub = b.layer === "unknown" ? 1 : 0;
  if (ua !== ub) return ua - ub;
  if (a.count !== b.count) return b.count - a.count;
  const ca = a.cost.usd, cb = b.cost.usd;
  if ((ca === null) !== (cb === null)) return ca === null ? 1 : -1;
  if (ca !== null && cb !== null && ca !== cb) return cb - ca;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** The causes report over records. Pure: same records and context, same report. Skipped runs are counted in the window and are in no group. */
export function causesOf(records: readonly ImproveRecord[], ctx: CausesCtx): CausesReport {
  const skipped = Object.fromEntries(SKIPS.map((s) => [s, 0])) as Record<SkipReason, number>;
  let ok = 0, blamed = 0;
  const byKey = new Map<string, ImproveRecord[]>();
  for (const r of records) {
    if (r.status === "skipped") { skipped[r.skip ?? "unreadable"] += 1; continue; }
    if (r.status === "ok" || !r.blame) { ok += 1; continue; }
    blamed += 1;
    const p = r.blame.primary, key = `${p.layer}|${p.cause}`;
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }
  const groups: CauseGroup[] = [];
  for (const [key, list] of byKey) {
    const rs = [...list].sort(newestFirst), p0 = rs[0]!.blame!.primary, layer = p0.layer, cause = p0.cause;
    const priced = rs.filter((r) => r.cost_usd !== null), timed = rs.filter((r) => r.wall_s !== null);
    const confidence: Record<Confidence, number> = { recorded: 0, mapped: 0, wording: 0 };
    const subj = new Map<string, { runs: number; tasks: Set<string> }>();
    for (const r of rs) {
      const p = r.blame!.primary;
      if (p.confidence) confidence[p.confidence] += 1;
      if (p.subject !== null) { const s = subj.get(p.subject) ?? { runs: 0, tasks: new Set<string>() }; s.runs += 1; s.tasks.add(taskOf(r)); subj.set(p.subject, s); }
    }
    const subjects = [...subj].map(([subject, s]) => ({ subject, count: s.runs, tasks: s.tasks.size }))
      .sort((a, b) => b.count - a.count || b.tasks - a.tasks || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
    const widest = layer === "model" ? Math.max(0, ...subjects.map((s) => s.tasks)) : 0;
    const fix = fixPlaceOf({ layer, models: rs.map((r) => r.model), hasRunLesson: layer === "model" && rs.some((r) => { try { return ctx.hasRunLesson(r.run_id); } catch { return false; } }), topRank: ctx.topRank });
    groups.push({
      key, layer, cause, plain: groupPlain(layer, cause, p0.plain),
      count: rs.length,
      tasks: new Set(rs.map(taskOf)).size,
      cost: { usd: priced.length ? r6(priced.reduce((n, r) => n + r.cost_usd!, 0)) : null, priced: priced.length },
      wall_s: { total: timed.length ? r6(timed.reduce((n, r) => n + r.wall_s!, 0)) : null, measured: timed.length },
      last_at: rs.find((r) => r.at !== null)?.at ?? null,
      runs: rs.map((r) => r.run_id),
      rules: [...new Set(rs.map((r) => r.blame!.primary.rule))].sort(),
      confidence,
      subjects: subjects.slice(0, 5),
      note: widest >= 3 ? SUBJECT_NOTE(widest) : null,
      fix, fix_plain: FIX_PLAIN[fix], next_step: nextStepOf(cause, fix),
    });
  }
  groups.sort(rankGroups);
  return { schema: "loki.improve.causes/1", window: { runs_read: records.length, ok, blamed, skipped }, groups };
}

/** The rank of the model a failing run would move to (the last one the model policy allows from the provider default). Reads the environment. */
export const escalationTopRank = (): number => modelRank(policyInForce("claude", PROVIDER_DEFAULT_MODEL).build.at(-1)!);

/** `--since`: "30d", "12h", or a date or time (YYYY-MM-DD...). Null for anything else. */
export function sinceOf(raw: string, now: number): string | null {
  const m = /^(\d{1,4})([dh])$/.exec(raw.trim());
  if (m) return new Date(now - Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000)).toISOString();
  if (!/^\d{4}-\d{2}-\d{2}([T ][0-9:.]+Z?)?$/.test(raw.trim())) return null;
  const t = Date.parse(raw.trim());
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const SKIP_PLAIN: Readonly<Record<SkipReason, string>> = {
  no_event_log: "had no event log", running: "still running", cancelled: "cancelled", refused: "refused at start", discarded: "discarded", unreadable: "could not be read",
};
/** The blame rules whose subject is a check name (B07 failing, B08 Loki-owned, B11 not run). Their subjects show in the plain text; any other subject
 *  (a stop code, a stage name, a model id) is technical and shows only with --detail. */
export const CHECK_RULES: ReadonlySet<string> = new Set(["B07", "B08", "B11"]);
export const checkCause = (g: Pick<CauseGroup, "rules">): boolean => g.rules.length > 0 && g.rules.every((r) => CHECK_RULES.has(r));
const say = (v: unknown, max = 300): string => plainLine(v, max).replace(/[{}]/g, (c) => (c === "{" ? "(" : ")"));
const runsWord = (n: number): string => `${n} ${n === 1 ? "run" : "runs"}`;
/** Cost in words: the sum with its priced count, or "not measured". Never $0 for an unpriced group. */
export function costText(g: Pick<CauseGroup, "cost" | "count">): string {
  if (g.cost.usd === null) return "Cost: not measured.";
  const rest = g.count - g.cost.priced;
  return `Cost: $${g.cost.usd.toFixed(2)} over ${runsWord(g.cost.priced)} with a measured price${rest > 0 ? ` (${rest} not measured)` : ""}.`;
}

/** The plain text of `loki improve`: sentences and a short list. --detail adds the layer key, cause key, rules, confidence counts and the runs. */
export function renderCauses(rep: CausesReport, detail: boolean): string {
  const w = rep.window, lines: string[] = [];
  if (w.runs_read === 0) return "No runs in this repository yet. Run loki start, then come back to see why runs end below VERIFIED.\n";
  const skippedN = SKIPS.reduce((n, s) => n + w.skipped[s], 0);
  lines.push(`Why runs here end below VERIFIED: ${runsWord(w.runs_read)} read, ${w.blamed} below VERIFIED, ${w.ok} VERIFIED or already done${skippedN ? `, ${skippedN} not counted` : ""}.`);
  if (!rep.groups.length) lines.push("", "No run in this window ended below VERIFIED for a reason Loki could blame.");
  rep.groups.forEach((g, i) => {
    lines.push("", `${i + 1}. ${say(g.plain)}`);
    lines.push(`   ${runsWord(g.count)} on ${g.tasks} ${g.tasks === 1 ? "task" : "tasks"}. ${costText(g)}`);
    lines.push(`   Where it is fixed: ${g.fix_plain}.`);
    lines.push(`   Next: ${g.next_step}`);
    lines.push(`   Runs: ${g.runs.map((r) => say(r, 80)).join(" ")}`);
    const subjects = g.subjects.map((s) => `${say(s.subject, 120)} (${runsWord(s.count)}, ${s.tasks} ${s.tasks === 1 ? "task" : "tasks"})`).join("; ");
    if (subjects && checkCause(g)) lines.push(`   Most often: ${subjects}`);
    if (g.note) lines.push(`   Note: ${g.note}`);
    if (detail) {
      lines.push(`   layer ${g.layer}, cause ${JSON.stringify(g.cause)}, rules ${g.rules.join(" ")}, confidence recorded ${g.confidence.recorded} mapped ${g.confidence.mapped} wording ${g.confidence.wording}`);
      if (subjects && !checkCause(g)) lines.push(`   subjects: ${subjects}`);
      lines.push(`   time: ${g.wall_s.total === null ? "not measured" : `${Math.round(g.wall_s.total)}s over ${runsWord(g.wall_s.measured)}`}; last ${g.last_at ?? "unknown"}`);
    }
  });
  const notCounted = SKIPS.filter((s) => w.skipped[s] > 0).map((s) => `${w.skipped[s]} ${SKIP_PLAIN[s]}`);
  if (notCounted.length) lines.push("", `Not counted: ${notCounted.join(", ")}.`);
  if (w.older_not_read) lines.push("", `${runsWord(w.older_not_read)} older than the newest ${w.runs_read} ${w.older_not_read === 1 ? "was" : "were"} not read (set LOKI_IMPROVE_WINDOW to read more).`);
  lines.push(...holdLines("Holds on changes that were merged as delivered, reviewed, and stood:", "judged held a good change", rep.holds?.contradicted ?? []));
  lines.push(...holdLines("Holds on changes that were later taken back or repaired:", "judged were borne out", rep.holds?.agreed ?? []));
  lines.push("", "One run in detail: loki improve why <run>. To accept or refuse a proposed change for a cause that repeats: loki improve loop");
  return lines.join("\n") + "\n";
}

/** `loki improve` and `loki improve causes`: the ranked causes of the current repository. 0 on any report, 2 on a usage error. */
export const runCauses: LaneMain = async (argv) => {
  let json = false, detail = false, since: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--detail") detail = true;
    else if (a === "--since" || a.startsWith("--since=")) {
      const raw = a === "--since" ? argv[++i] : a.slice("--since=".length);
      since = raw === undefined ? null : sinceOf(raw, Date.now());
      if (since === null) { process.stderr.write("loki improve: --since takes a count of days or hours (30d, 12h) or a date (YYYY-MM-DD)\n"); return 2; }
    } else { process.stderr.write(`loki improve: unknown argument ${say(a, 40)}. Run 'loki improve --help'.\n`); return 2; }
  }
  const repoDir = process.cwd();
  const at = new Map(runsHere(repoDir).map((r) => [r.id, r.dir]));
  const records = recordsFor(repoDir, { since });
  const rep = causesOf(records, { topRank: escalationTopRank(), hasRunLesson: (id) => runLessonIdsOf(repoDir, readRunDir(dirname(at.get(id) ?? ""), id).events).length > 0 });
  const held = await heldRows(repoDir, records, new Map(at), Date.now());
  rep.holds = { contradicted: contradictedHolds(held), agreed: wrongHolds(held) };
  // --since leaves runs out on purpose; a full window means some inside the period were not read too
  if ((since === null || records.length === improveWindow()) && at.size > records.length) rep.window.older_not_read = at.size - records.length;
  // a window that --since emptied is not a repository with no runs: say which it is
  const sinceEmpty = since !== null && rep.window.runs_read === 0;
  process.stdout.write(json ? JSON.stringify(rep, null, 2) + "\n" : sinceEmpty ? `No run here started after ${say(since, 40)}. Use a longer --since, or leave it out.\n` : renderCauses(rep, detail));
  return 0;
};
