// The scorecard (#1015, #772): per repository and kind of change, what became of the changes Loki labelled, beside what became of the changes people made
// in the same repository over the same time. New file: it replaces four reports that counted runs, iterations, receipts and commits and never agreed on
// how much was verified (docs/metrics.md names them). One unit here: a pull request that Loki opened and labelled, and that has closed.
// Read only. Sources: the repository record (runs.jsonl, the run copies, outcomes.jsonl, ship.jsonl) and git. Nothing unread is counted as good.
import { usdText } from "../measures/compute.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readEvents } from "../engine10/events.ts";
import { labelWords } from "../engine10/output.ts";
import { byLabelVersion, currentLabel, labelVersionOf, labelVersionWords, type EventEnvelope } from "../engine10/types.ts";
import { categoryOf, type Category } from "../ship/change.ts";
import { costPerKept, gradeOf, isSettled, kept, KEPT_MIN, keptText, resultOf, settledOf, STAY_DAYS, stayedOf } from "../measures/kept.ts";
import { deliveredHeadOf, outcomeRows, outcomeWords, pullIdentity, refreshOutcomes } from "../util/receipt_record.ts";
import { type CheckRun, checkRuns } from "../util/recall.ts";
import { listRuns, registeredCheckouts, repoId, type RunEnd, type RunOutcome, type RunStart } from "../util/repo_record.ts";
import { safeGit } from "../util/safe_git.ts";
import { UNSAFE_TERMINAL_CHARS_RE } from "../util/redact.ts";
import { measures } from "./compare_arms.ts";

export { STAY_DAYS } from "../measures/kept.ts";
/** How far back people's own record is read for a repository with no closed change of Loki's. */
export const COLD_DAYS = 180;
/** The human baseline is quoted only from at least this many changes: a rate from a handful supports nothing. */
export const HUMAN_MIN = 100;
const DAY_MS = 86_400_000;
const HELD = new Set(["NOT_PROVEN", "FAILED", "UNVERIFIED"]);

export interface CardRow {
  run_id: string;
  pr_url: string;
  label: string; // with its definition named when it is an older one than the newest here: labels of two definitions are never counted together (#939)
  category: Category | "unknown";
  outcome: RunOutcome;
  stayed: boolean | null; // null: merged too recently, or something about it could not be read
  usd: number | null; // null when any run of this change has no measured cost
  asks: number;
  answer_minutes: number[];
}

type Pair = { start: RunStart; end: RunEnd | null };
const copyOf = (record: string, r: Pair): string => (r.end?.copy ? join(record, r.end.copy) : join(r.start.path, ".loki", "runs", r.start.run_id));

/** The definition a run's label was decided under, read from its receipt. */
const labelVersionAt = (folder: string): number => {
  try {
    return labelVersionOf(JSON.parse(readFileSync(join(folder, "receipt.json"), "utf8")));
  } catch {
    return 0;
  }
};

/** Puts the definition beside every label of an older one than the newest here, so labels of two definitions are never one count. */
export function nameOlderLabels<R extends { label: string }>(rows: readonly R[], versionOf: (r: R) => number): void {
  for (const older of byLabelVersion(rows, versionOf).slice(1)) for (const r of older.rows) r.label = `${r.label} (${labelVersionWords(older.version)})`;
}

/** How often a run stopped to ask, and how long each answer took. */
export function asksOf(events: readonly EventEnvelope[]): { asks: number; minutes: number[] } {
  let asks = 0;
  let open: number | null = null;
  const minutes: number[] = [];
  for (const e of events) {
    if (e.type === "run.completed" && e.data["verdict"] === "SPEC_CONFLICT") {
      asks++;
      open = Date.parse(e.ts);
    } else if (e.type === "run.resumed" && e.data["answered"] === true && open !== null) {
      minutes.push(Math.max(0, (Date.parse(e.ts) - open) / 60_000));
      open = null;
    }
  }
  return { asks, minutes };
}

function categoryOfRun(repoDir: string, folder: string, o: RunOutcome): CardRow["category"] {
  try {
    const r = JSON.parse(readFileSync(join(folder, "receipt.json"), "utf8")) as { base_sha?: unknown; head_sha?: unknown };
    if (typeof r.base_sha !== "string" || typeof r.head_sha !== "string") return "unknown";
    const names = safeGit(repoDir, ["diff", "--name-only", "--no-renames", "-z", r.base_sha, o.merge_sha && o.edit.kind !== "as-delivered" ? o.final_head ?? r.head_sha : r.head_sha]).split("\0").filter(Boolean);
    return names.length ? categoryOf(names) : "unknown";
  } catch {
    return "unknown";
  }
}

/** The money of the ended runs that opened no pull request, work on no pull request's issue, and ended neither verified nor waiting on a person: the cost
 *  per kept change carries it, as measures/compute.ts does with the work not delivered. */
function lostUsd(record: string, all: readonly Pair[], rows: readonly { run_id: string; outcome?: { pr_url: string } | null }[]): number | null {
  const delivered = new Set(rows.map((r) => r.run_id));
  const issues = new Set(all.filter((r) => delivered.has(r.start.run_id) || r.end?.pr_url).map((r) => r.start.issue).filter((i) => i !== null));
  let usd = 0;
  for (const r of all) {
    if (!r.end || r.end.pr_url || delivered.has(r.start.run_id) || (r.start.issue !== null && issues.has(r.start.issue)) || /^(VERIFIED|ALREADY_SATISFIED|SPEC_CONFLICT)/.test(r.end.verdict ?? "")) continue;
    const log = join(copyOf(record, r), "events.jsonl");
    const cost = existsSync(log) ? measures(readEvents(log), r.end.verdict ?? null).usd : null;
    if (cost === null) return null;
    usd += cost;
  }
  return usd;
}

/** One row per closed, labelled pull request, and how many closed or unread ones there are, so what was not read is visible. */
export async function cardRows(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<{ rows: CardRow[]; complete: boolean; unread: number; open: number; /** what the runs that delivered nothing cost; null when one has no measured cost */ lost_usd: number | null; loki: { shas: Set<string>; prs: Set<number> } } | null> {
  const rec = await outcomeRows(repoDir, env);
  if (!rec) return null;
  const all = listRuns(rec.dir);
  // every change of Loki's, read or not, so none of them is counted as a person's
  const heads = all.flatMap((r) => deliveredHeadOf(rec.dir, r) ?? []);
  const merged = rec.rows.flatMap((r) => [r.outcome?.merge_sha, r.outcome?.final_head]).filter((s): s is string => typeof s === "string");
  const versions = new Map<CardRow, number>();
  const out = { rows: [] as CardRow[], complete: rec.complete, unread: 0, open: 0, lost_usd: lostUsd(rec.dir, all, rec.rows), loki: { shas: new Set([...heads, ...merged]), prs: new Set(rec.rows.map((r) => r.pr)) } };
  // A run is counted in one row only: its own pull request's, else one of the same issue (the first opened at or after it, else the newest).
  // rec.rows is newest first; `all` is oldest first.
  const mineOf = new Map(rec.rows.map((row) => [row, rec.runs.find((r) => r.start.run_id === row.run_id)!]));
  const oldestFirst = [...rec.rows].reverse();
  const ownerOf = new Map(all.map((r, i) => {
    const sameIssue = oldestFirst.filter((row) => r.start.issue !== null && mineOf.get(row)!.start.issue === r.start.issue);
    const owner = rec.rows.find((row) => !!r.end?.pr_url && mineOf.get(row)!.end?.pr_url === r.end.pr_url)
      ?? sameIssue.find((row) => all.findIndex((x) => x.start.run_id === row.run_id) >= i) ?? sameIssue.at(-1);
    return [r, owner] as const;
  }));
  for (const row of rec.rows) {
    const o = row.outcome;
    if (!o) {
      out.unread++;
      continue;
    }
    if (o.state === "open" || o.state === "draft") {
      out.open++;
      continue;
    }
    const mine = mineOf.get(row)!;
    const runs = all.filter((r) => ownerOf.get(r) === row);
    let usd: number | null = 0;
    let asks = 0;
    const answer_minutes: number[] = [];
    for (const r of runs) {
      const ev = readEvents(join(copyOf(rec.dir, r), "events.jsonl"));
      const cost = measures(ev, r.end?.verdict ?? null).usd;
      usd = usd === null || cost === null ? null : usd + cost;
      const a = asksOf(ev);
      asks += a.asks;
      answer_minutes.push(...a.minutes);
    }
    const line: CardRow = { run_id: row.run_id, pr_url: o.pr_url, label: currentLabel(o.verdict ?? "no label"), category: categoryOfRun(repoDir, copyOf(rec.dir, mine), o), outcome: o, stayed: stayedOf(o, now.getTime()), usd, asks, answer_minutes };
    out.rows.push(line);
    versions.set(line, labelVersionAt(copyOf(rec.dir, mine)));
  }
  nameOlderLabels(out.rows, (r) => versions.get(r)!);
  return out;
}

// ---------- the human baseline ----------

export interface HumanChange { sha: string; at: string; category: Category; reverted: boolean }
/** The changes people merged into the default branch since a time, from its first-parent history: Loki's own merges and the reverts themselves left out.
 *  A change is reverted when a commit within STAY_DAYS after it names it: by its id ("This reverts commit <sha>"), else the newest one before the revert
 *  with the title it quotes. Loki's own changes are read no longer than that, so a later revert is counted for neither. */
export function humanChanges(repoDir: string, since: string, loki: { shas: ReadonlySet<string>; prs: ReadonlySet<number> }): HumanChange[] {
  let ref = "HEAD";
  try {
    ref = safeGit(repoDir, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD"]).trim() || "HEAD";
  } catch {
    // no remote head here: this checkout's own branch
  }
  const text = safeGit(repoDir, ["-c", "core.quotePath=false", "log", "--first-parent", "-m", "--no-renames", `--since=${since}`, "--format=%x1e%H%x1f%cI%x1f%s%x1f%b%x1f", "--name-only", ref]);
  const commits = text.split("\x1e").filter((x) => x.trim()).map((x) => {
    const [sha = "", at = "", subject = "", body = "", names = ""] = x.split("\x1f");
    return { sha: sha.trim(), at, subject, body, names: names.split("\n").filter(Boolean) };
  });
  const taken = new Map<string, number>(); // the commit that was reverted, and when (newest commit first, as git lists them)
  commits.forEach((c, i) => {
    const ids = [...c.body.matchAll(/This reverts commit ([0-9a-f]{7,64})/g)].map((m) => m[1]!);
    const title = /^Revert "(.+)"/.exec(c.subject)?.[1];
    const older = commits.slice(i + 1);
    const hit = ids.length ? older.filter((x) => ids.some((id) => x.sha.startsWith(id))) : title === undefined ? [] : older.filter((x) => x.subject === title).slice(0, 1);
    for (const x of hit) taken.set(x.sha, Date.parse(c.at));
  });
  const soon = (c: (typeof commits)[number]): boolean => (taken.get(c.sha) ?? Infinity) - Date.parse(c.at) <= STAY_DAYS * DAY_MS;
  const isRevert = (c: (typeof commits)[number]): boolean => /^Revert "/.test(c.subject) || /This reverts commit/.test(c.body);
  const prOf = (subject: string): number => Number(/\(#(\d+)\)\s*$|^Merge pull request #(\d+)\b/.exec(subject)?.slice(1).find(Boolean) ?? 0);
  const byLoki = (c: (typeof commits)[number]): boolean => loki.shas.has(c.sha) || loki.prs.has(prOf(c.subject)) || /^Loki-Run:/m.test(c.body);
  return commits.filter((c) => c.names.length && !isRevert(c) && !byLoki(c)).map((c) => ({ sha: c.sha, at: c.at, category: categoryOf(c.names), reverted: soon(c) }));
}

// ---------- the bound ----------

/** The highest true rate that still leaves a 5% chance of seeing at most k in n (the exact one-sided 95% bound). 1 when nothing was seen. */
export function upperBound(k: number, n: number): number {
  if (n === 0 || k >= n) return 1;
  const atMost = (p: number): number => {
    let term = n * Math.log1p(-p);
    let sum = Math.exp(term);
    for (let i = 1; i <= k; i++) {
      term += Math.log((n - i + 1) / i) + Math.log(p) - Math.log1p(-p);
      sum += Math.exp(term);
    }
    return sum;
  };
  let lo = k / n;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (atMost(mid) > 0.05) lo = mid;
    else hi = mid;
  }
  return hi;
}

export interface Compared { loki: { reverted: number; merged: number; rate: number | null; upper: number | null }; human: { reverted: number; merged: number; rate: number | null }; not_shown_worse: boolean; say: string }
/** Loki's revert rate beside the repository's own. The sentence "not shown worse" is written only when even the upper bound of Loki's rate is at or
 *  below the human rate, and that rate comes from enough changes. */
export function compared(loki: { reverted: number; merged: number }, human: { reverted: number; merged: number }): Compared {
  const upper = loki.merged ? upperBound(loki.reverted, loki.merged) : null;
  const rate = human.merged ? human.reverted / human.merged : null;
  const ok = upper !== null && rate !== null && human.merged >= HUMAN_MIN && upper <= rate;
  const pct = (x: number | null): string => (x === null ? "not measured" : `${(x * 100).toFixed(1)}%`);
  const why = !loki.merged ? "no merged change is old enough to count" : human.merged < HUMAN_MIN ? `only ${human.merged} changes by people in this time, ${HUMAN_MIN} are needed` : `Loki's rate could be as high as ${pct(upper)}, above the ${pct(rate)} of people here`;
  return { loki: { ...loki, rate: loki.merged ? loki.reverted / loki.merged : null, upper }, human: { ...human, rate }, not_shown_worse: ok, say: ok ? "not shown worse than the human baseline" : `nothing is shown yet: ${why}` };
}

// ---------- the card ----------

export interface CardLine {
  category: CardRow["category"] | "all";
  closed: number;
  labels: Record<string, { closed: number; as_delivered: number; edited: number; closed_unmerged: number; reverted: number; failed_after_merge: number; after_deploy: number; stayed: number; too_early: number }>;
  stayed: { n: number; of: number; rate: number | null }; // of: merged long enough ago to know
  kept: { n: number; of: number; text: string }; // reviewed or checked, and still standing, of the settled ones (measures/kept.ts)
  unreviewed: number; // merged with no review and no green check
  reviews_not_read: number; // merged, and the reviews could not be read
  wrong_holds: { n: number; of: number }; // a change held below VERIFIED that somebody else reviewed, merged as delivered, not repaired, and that stayed
  cost_per_kept_usd: number | null;
  unpriced: number;
  asks_per_change: number | null;
  minutes_to_answer: number | null; // the median
  revert: Compared;
  merge_without_review: boolean; // the team's own policy for this kind (loki merge policy)
}
export interface Scorecard { repo: string; since: string | null; closed: number; outcomes_read: { n: number; of: number; rate: number | null }; open: number; stay_days: number; lines: CardLine[]; /** only with no closed change of Loki's */ people_record?: PeopleRecord; /** absent with no run record */ checks?: ChecksPart }

const median = (xs: readonly number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;

type DeliveryScope = { team: string; repo: string; risk: string };
export type DeliveryCohort = DeliveryScope & { from: number; split: number; until: number };
/** One row per deployment. Times are epoch milliseconds. Only confirmed restoration supplies verified_recovery. */
export type DeliveryOutcome = DeliveryScope & {
  id: string; started: number | null; deployed: number;
  failed: boolean | null; rework: boolean | null;
  incident_at?: number | null; verified_recovery?: number | null;
};

/** Compare adjacent equal windows [from, split) and [split, until) for the caller's authorized team. */
export function compareDelivery(team: string, cohort: DeliveryCohort, rows: readonly DeliveryOutcome[]) {
  const { repo, risk, from, split, until } = cohort;
  const valid = (s: string) => typeof s === "string" && !!s.trim() && s === s.trim();
  const time = (t: unknown): t is number => typeof t === "number" && Number.isSafeInteger(t) && t >= 0;
  if (team !== cohort.team || ![team, repo, risk].every(valid) || ![from, split, until].every(time)
    || from >= split || split - from !== until - split) return null;
  const frozen = Object.freeze({ team, repo, risk, from, split, until });
  const seen = new Set<string>();
  const baseline: DeliveryOutcome[] = [], current: DeliveryOutcome[] = [];
  for (const r of rows) {
    if (r.team !== team || r.repo !== repo || r.risk !== risk) continue;
    if (!time(r.deployed)) return null;
    if (r.deployed < from || r.deployed >= until) continue;
    if (!valid(r.id) || seen.has(r.id)) return null;
    seen.add(r.id);
    (r.deployed < split ? baseline : current).push(r);
  }

  const summarize = (group: DeliveryOutcome[], end: number) => {
    const rate = (key: "failed" | "rework") => {
      const of = group.filter(r => typeof r[key] === "boolean").length;
      const n = group.filter(r => r[key] === true).length;
      return { n, of, missing: group.length - of, value: of ? n / of : null };
    };
    const minutes = (eligible: DeliveryOutcome[], duration: (r: DeliveryOutcome) => number | null) => {
      const known = eligible.flatMap(r => duration(r) ?? []);
      return { of: known.length, missing: eligible.length - known.length, value: median(known) };
    };
    return {
      deployments: group.length,
      delivery_minutes: minutes(group, r => time(r.started) && r.started <= r.deployed ? (r.deployed - r.started) / 60_000 : null),
      failures: rate("failed"),
      recovery_minutes: minutes(group.filter(r => r.failed === true), r =>
        time(r.incident_at) && time(r.verified_recovery) && r.deployed <= r.incident_at
        && r.incident_at <= r.verified_recovery && r.verified_recovery < end ? (r.verified_recovery - r.incident_at) / 60_000 : null),
      rework: rate("rework"),
    };
  };
  const before = summarize(baseline, split), after = summarize(current, until);
  const delta = (key: "delivery_minutes" | "failures" | "recovery_minutes" | "rework") => {
    const a = before[key], b = after[key];
    if (key === "recovery_minutes" && (before.failures.missing || after.failures.missing)) return null;
    return a.missing || b.missing || a.value === null || b.value === null ? null : b.value - a.value;
  };
  return {
    cohort: frozen, baseline: before, current: after,
    delta: { delivery_minutes: delta("delivery_minutes"), failures: delta("failures"), recovery_minutes: delta("recovery_minutes"), rework: delta("rework") },
  };
}

// read STAY_DAYS or more after the merge, so "no revert" means something: the one rule, asked as of the day it was read and about reverts alone
const revertKnown = (r: CardRow): boolean => r.outcome.state === "merged" && r.outcome.reverted !== null && (!!r.outcome.reverted || stayedOf({ ...r.outcome, after_deploy: [] }, Date.parse(r.outcome.read_at)) === true);
const settledRow = (r: CardRow) => settledOf(r.outcome, r.stayed);
/** What the outside says about one delivered change: wrong when it was taken back, repaired or failed afterwards; right by the wrong-holds rule
 *  (stood, merged as delivered, reviewed by somebody else, no later fix); else null. */
export const outsideOf = (o: RunOutcome, stayed: boolean | null): "right" | "wrong" | null =>
  o.reverted || o.later_fix || o.merge_checks?.failed || o.after_deploy?.length ? "wrong"
    : stayed === true && o.state === "merged" && o.edit.kind === "as-delivered" && gradeOf(o) === "reviewed" && o.later_fix === false ? "right" : null;
/** Every count of the card, as the question it asks of one row. The card counts with these and the Hub's company view lists the rows with the same ones, so a
 *  number and its rows can never disagree. */
export const PICKS = {
  closed: () => true,
  as_delivered: (r) => r.outcome.state === "merged" && r.outcome.edit.kind === "as-delivered",
  edited: (r) => r.outcome.state === "merged" && r.outcome.edit.kind === "edited",
  closed_unmerged: (r) => r.outcome.state !== "merged",
  reverted: (r) => !!r.outcome.reverted,
  failed_after_merge: (r) => !!r.outcome.merge_checks?.failed,
  after_deploy: (r) => !!r.outcome.after_deploy?.length,
  stayed: (r) => r.stayed === true,
  too_early: (r) => r.stayed === null,
  known: (r) => r.stayed !== null,
  settled: (r) => isSettled(settledRow(r)),
  kept: (r) => kept(settledRow(r)),
  unreviewed: (r) => r.outcome.state === "merged" && gradeOf(r.outcome) === "unreviewed",
  reviews_not_read: (r) => gradeOf(r.outcome) === "not_read",
  held: (r) => HELD.has(r.label) && r.stayed !== null,
  wrong_holds: (r) => HELD.has(r.label) && r.stayed === true && r.outcome.edit.kind === "as-delivered" && gradeOf(r.outcome) === "reviewed" && r.outcome.later_fix === false,
  // the twin of wrong holds: a held change that the outside record later shows was wrong
  right_holds: (r) => HELD.has(r.label) && outsideOf(r.outcome, r.stayed) === "wrong",
  unpriced: (r) => r.usd === null,
  // one that was rolled back in production is not a revert, so it counts as "not reverted" only once it is as old as the others
  revert_known: (r) => revertKnown(r),
  revert_counted: (r) => revertKnown(r) && !!r.outcome.reverted,
} satisfies Record<string, (r: CardRow) => boolean>;
export type CardPick = keyof typeof PICKS;

export function cardLine(category: CardLine["category"], rows: readonly CardRow[], human: readonly HumanChange[], allowed: readonly string[], lost: number | null = 0): CardLine {
  const labels: CardLine["labels"] = {};
  for (const r of rows) {
    const l = (labels[r.label] ??= { closed: 0, as_delivered: 0, edited: 0, closed_unmerged: 0, reverted: 0, failed_after_merge: 0, after_deploy: 0, stayed: 0, too_early: 0 });
    for (const k of Object.keys(l) as (keyof typeof l)[]) if (PICKS[k](r)) l[k]++;
  }
  const known = rows.filter(PICKS.known);
  const stayed = rows.filter(PICKS.stayed);
  const held = rows.filter(PICKS.held);
  const settled = rows.filter(PICKS.settled);
  const kept = rows.filter(PICKS.kept).length;
  const priced = rows.filter((r) => !PICKS.unpriced(r));
  const merged = rows.filter(PICKS.revert_known);
  // work that delivered nothing has no kind of change, so only the line of all changes and of the unread kind carry it
  const extra = category === "all" || category === "unknown" ? lost : 0;
  const people = category === "all" ? human : human.filter((h) => h.category === category);
  return {
    category,
    closed: rows.length,
    labels,
    stayed: { n: stayed.length, of: known.length, rate: known.length ? round(stayed.length / known.length, 4) : null },
    wrong_holds: { n: rows.filter(PICKS.wrong_holds).length, of: held.length },
    kept: { n: kept, of: settled.length, text: keptText(kept, settled.length) },
    unreviewed: rows.filter(PICKS.unreviewed).length,
    reviews_not_read: rows.filter(PICKS.reviews_not_read).length,
    cost_per_kept_usd: costPerKept(extra === null || settled.some(PICKS.unpriced) ? null : settled.reduce((n, r) => n + r.usd!, extra), kept),
    unpriced: rows.length - priced.length,
    asks_per_change: rows.length ? round(rows.reduce((n, r) => n + r.asks, 0) / rows.length, 2) : null,
    minutes_to_answer: median(rows.flatMap((r) => r.answer_minutes)),
    revert: compared({ reverted: rows.filter(PICKS.revert_counted).length, merged: merged.length }, { reverted: people.filter((h) => h.reverted).length, merged: people.length }),
    merge_without_review: category !== "all" && allowed.includes(category),
  };
}

/** All that a card is made of, so that a card can be made again somewhere else: a Hub adds those of an organisation up (packages/control-plane
 *  routes/company.ts). `people`: the changes people made since the first row, or in the last COLD_DAYS when there is no row, old enough to judge. */
export interface CardParts { repo: string; rows: CardRow[]; people: HumanChange[]; people_since?: string; unread: number; open: number; merge_without_review: string[]; /** null: not known; absent: built without it */ lost_usd?: number | null }
export async function cardParts(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<CardParts | null> {
  // a repository Loki never ran in has no record: it still has people's own record, when it has a remote to be named by
  const got = (await cardRows(repoDir, env, now)) ?? (hasRemote(repoDir) ? { rows: [], unread: 0, open: 0, lost_usd: 0, loki: { shas: new Set<string>(), prs: new Set<number>() } } : null);
  if (!got) return null;
  const since = sinceOf(got.rows) ?? new Date(now.getTime() - COLD_DAYS * DAY_MS).toISOString();
  // young ones are left out whether reverted or not: counting only the reverted ones would raise the rate Loki is held against
  const old = (h: HumanChange): boolean => now.getTime() - Date.parse(h.at) >= STAY_DAYS * DAY_MS;
  let people: HumanChange[] = [];
  try {
    people = humanChanges(repoDir, since, got.loki).filter(old);
  } catch (e) {
    if (got.rows.length) throw e; // with no row of Loki's, a checkout with no commit has no record of people either
  }
  const { allowedKinds } = await import("../ship/merge_policy.ts"); // inside the function: merge_policy.ts reads this card back
  return { repo: repoId(repoDir).key, rows: got.rows, people, people_since: since, unread: got.unread, open: got.open, lost_usd: got.lost_usd, merge_without_review: allowedKinds(repoDir, env) };
}
const hasRemote = (repoDir: string): boolean => {
  try {
    return !repoId(repoDir).local;
  } catch {
    return false;
  }
};

export interface PeopleRecord { since: string | null; merged: number; reverted: number; say: string }
/** The repository's own record of the changes people made, never counted as Loki's. */
export function peopleRecord(p: CardParts): PeopleRecord {
  const since = p.people_since ?? p.people.map((h) => h.at).sort()[0] ?? null;
  const merged = p.people.length;
  const reverted = p.people.filter((h) => h.reverted).length;
  const from = since ? ` since ${since.slice(0, 10)}` : "";
  const say = merged
    ? `People merged ${merged} change${merged === 1 ? "" : "s"} here${from} and reverted ${reverted} within ${STAY_DAYS} days. This is people's own record, not Loki's.`
    : `No change by people${from} is old enough to judge here.`;
  return { since, merged, reverted, say };
}

/** The parts as a Hub keeps them: the record's key without its host (how a Hub names a repository), and no name of a file a person edited. */
export function hubParts(p: CardParts): CardParts {
  const rows = p.rows.map((r) => ({ ...r, outcome: { ...r.outcome, edit: { ...r.outcome.edit, names: [] } } }));
  return { ...p, repo: p.repo.split("/").slice(1).join("/").toLowerCase(), rows };
}
const sinceOf = (rows: readonly CardRow[]): string | null => rows.map((r) => r.outcome.merged_at ?? r.outcome.read_at).sort()[0] ?? null;

export function cardOf(p: CardParts): Scorecard & { rows: CardRow[] } {
  const { rows, people, merge_without_review: allowed } = p;
  const kinds = [...new Set(rows.map((r) => r.category))].sort();
  const total = rows.length + p.unread;
  return {
    repo: p.repo,
    since: sinceOf(rows),
    closed: rows.length,
    outcomes_read: { n: rows.length, of: total, rate: total ? round(rows.length / total, 4) : null },
    open: p.open,
    stay_days: STAY_DAYS,
    lines: rows.length ? [cardLine("all", rows, people, allowed, p.lost_usd), ...kinds.map((k) => cardLine(k, rows.filter((r) => r.category === k), people, allowed, p.lost_usd))] : [],
    ...(rows.length ? {} : { people_record: peopleRecord(p) }),
    rows,
  };
}
// ---------- which checks earned their time ----------

export interface CheckValue {
  name: string; runs: number; passed: number; failed: number; not_run: number;
  /** the measured time of its runs; `untimed` runs have none */
  seconds: number; untimed: number;
  /** pull requests it told apart: failed and later passed, or failed in the last run of one closed without a merge */
  told_apart: number;
  /** merged pull requests whose last run passed it, and what became of them */
  changes: number; stood: number; taken_back: number; repaired: number; too_early: number; not_read: number;
  /** the kinds of the changes taken back or repaired */
  kinds: string[]; say: string;
}
export interface ChecksPart { rows: CheckValue[]; receipts_read: number; receipts_not_read: number; complete: boolean }

const didNotHold = (v: CheckValue): boolean => v.changes >= KEPT_MIN && v.taken_back + v.repaired > 0;
const neverTold = (v: CheckValue): boolean => v.changes >= KEPT_MIN && !didNotHold(v) && v.failed === 0 && v.told_apart === 0;
const secondsWords = (v: CheckValue): string => (v.untimed === v.runs ? "no time measured" : `${Math.round(v.seconds)} seconds measured${v.untimed ? `, ${v.untimed} of ${v.runs} runs with none` : ""}`);
function sayOf(v: CheckValue): string {
  if (v.changes < KEPT_MIN) return `Not enough yet: ${v.changes} of ${KEPT_MIN} changes`;
  if (didNotHold(v)) return `A pass did not hold on ${v.taken_back + v.repaired} of ${v.changes} merged changes (${v.kinds.map((k) => (k === "unknown" ? "kind not read" : k)).join(", ")}).`;
  if (neverTold(v)) return `Passed on all ${v.changes} merged changes it was counted on; ${secondsWords(v)} over ${v.runs} runs. No failure in the final receipt of any pull request run; failures repaired inside a run are not counted.`;
  return `Failed in ${v.failed} of ${v.runs} runs and told changes apart on ${v.told_apart} pull requests.`;
}

/** For each check name: how often it ran, whether a final receipt shows it told two changes apart, and what became of the merged changes it passed. It retires nothing. */
export function checkValues(rows: readonly CardRow[], runs: readonly CheckRun[]): CheckValue[] {
  const byName = new Map<string, Map<string, CheckRun & { untimed: boolean }>>();
  for (const r of runs) {
    let mine = byName.get(r.name);
    if (!mine) byName.set(r.name, (mine = new Map()));
    const was = mine.get(r.run_id);
    // a name listed twice in one receipt is one run of it: a failure wins, and it passed only when every entry did
    const result = !was ? r.result : was.result === "fail" || r.result === "fail" ? "fail" : was.result === "pass" && r.result === "pass" ? "pass" : "not_run";
    const untimed = r.seconds === null || (r.seconds === 0 && r.result !== "pass" && r.result !== "fail"); // a check that did not run is written with 0
    mine.set(r.run_id, { ...r, result, seconds: (was?.seconds ?? 0) + (r.seconds ?? 0), untimed: (was?.untimed ?? false) || untimed });
  }
  return [...byName].map(([name, mine]) => {
    const all = [...mine.values()]; // oldest first
    const v: CheckValue = { name, runs: all.length, passed: all.filter((r) => r.result === "pass").length, failed: all.filter((r) => r.result === "fail").length, not_run: 0,
      seconds: all.reduce((n, r) => n + (r.untimed ? 0 : r.seconds!), 0), untimed: all.filter((r) => r.untimed).length, told_apart: 0, changes: 0, stood: 0, taken_back: 0, repaired: 0, too_early: 0, not_read: 0, kinds: [], say: "" };
    v.not_run = v.runs - v.passed - v.failed;
    const told = new Set<string>(), failedOn = new Set<string>(), kinds = new Set<string>();
    for (const r of all) {
      if (!r.pr) continue;
      if (r.result === "fail") failedOn.add(r.pr);
      else if (r.result === "pass" && failedOn.has(r.pr)) told.add(r.pr);
    }
    for (const row of rows) {
      const last = mine.get(row.run_id);
      if (!last) continue;
      const pr = pullIdentity(row.pr_url);
      if (row.outcome.state === "closed") { if (last.result === "fail" && pr) told.add(pr); continue; }
      if (row.outcome.state !== "merged" || last.result !== "pass") continue;
      v.changes++;
      const result = resultOf(settledOf(row.outcome, row.stayed));
      if (result === "taken_back" || result === "repaired") { v[result]++; kinds.add(row.category); }
      else if (result === "merged_not_read") v.not_read++;
      else if (row.stayed === true) v.stood++;
      else v.too_early++;
    }
    v.told_apart = told.size;
    v.kinds = [...kinds].sort();
    v.say = sayOf(v);
    return v;
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** The checks of one repository beside the rows of its card; null with no run record. */
export async function checksPart(repoDir: string, rows: readonly CardRow[], env: NodeJS.ProcessEnv = process.env): Promise<ChecksPart | null> {
  const got = await checkRuns(repoDir, env);
  return got && { rows: checkValues(rows, got.runs), receipts_read: got.read, receipts_not_read: got.not_read, complete: got.complete };
}

/** The part of the printed card and of the page: what did not hold, what failed in no final receipt, and a count of the rest. */
function checkLines(c: ChecksPart | undefined, name: (s: string) => string): string[] {
  if (!c || (!c.rows.length && !c.receipts_not_read && c.complete)) return [];
  const out = ["Checks, by what became of the changes they passed"];
  const shown = [...c.rows.filter(didNotHold), ...c.rows.filter(neverTold)];
  for (const v of shown) out.push(`  ${name(v.name)}: ${clean(v.say)}`);
  const rest = c.rows.length - shown.length, short = Math.max(0, ...c.rows.map((v) => v.changes));
  if (c.rows.length && c.rows.every((v) => v.changes < KEPT_MIN)) out.push(`  Not enough yet: ${short} of ${KEPT_MIN} changes`);
  if (rest) out.push(`  ${rest} ${shown.length ? "more " : ""}check${rest === 1 ? "" : "s"}`);
  if (c.receipts_not_read) out.push(`  ${c.receipts_not_read} receipt${c.receipts_not_read === 1 ? " was" : "s were"} not read, so ${c.receipts_not_read === 1 ? "it is" : "they are"} not counted.`);
  if (!c.complete) out.push("  The run record is not complete, so checks may be missing.");
  return out;
}

/** The card of one repository, or null when it has neither a Loki record nor a remote. */
export async function scorecard(repoDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<(Scorecard & { rows: CardRow[] }) | null> {
  const p = await cardParts(repoDir, env, now);
  return p && cardWithChecks(repoDir, p, env);
}
async function cardWithChecks(repoDir: string, p: CardParts, env: NodeJS.ProcessEnv): Promise<Scorecard & { rows: CardRow[] }> {
  const checks = await checksPart(repoDir, p.rows, env);
  return { ...cardOf(p), ...(checks ? { checks } : {}) };
}

/** Sends a repository's rows to the Hub, which adds the cards of an organisation and a company up. The names of the files a person edited stay here. */
async function sendParts(p: CardParts, env: NodeJS.ProcessEnv): Promise<string> {
  const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
  const { hubHeaders } = await import("../util/credential_env.ts");
  const url = await discoverControlUrl(env);
  if (!url) return `${p.repo}: not sent: no Hub is running here, and LOKI_CONTROL_URL names none`;
  const body = hubParts(p);
  const r = await fetch(`${url.replace(/\/+$/, "")}/v1/scorecards`, { method: "PUT", headers: { ...hubHeaders(env, url), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (r?.ok) return `${p.repo}: ${body.rows.length} closed changes sent to the Hub`;
  const why = r ? ((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `the Hub answered ${r.status}` : "the Hub did not answer";
  return `${p.repo}: not sent: ${why}`;
}

const clean = (s: string): string => s.replace(UNSAFE_TERMINAL_CHARS_RE, "?");
const share = (n: number, of: number): string => (of ? `${n} of ${of} (${Math.round((n / of) * 100)}%)` : "none yet");
const money = (x: number | null): string => (x === null ? "not measured" : usdText(x));

export function renderScorecard(c: Scorecard): string {
  const out = [`Scorecard for ${clean(c.repo)}: ${c.closed} closed changes with a label${c.since ? ` since ${c.since.slice(0, 10)}` : ""}, ${c.open} open`, `Outcomes read: ${share(c.outcomes_read.n, c.outcomes_read.of)}`];
  if (!c.lines.length) out.push(...(c.people_record ? [clean(c.people_record.say)] : []), "Nothing of Loki's has settled here yet.");
  for (const l of c.lines) {
    out.push("", `${l.category === "all" ? "All changes" : l.category}${l.merge_without_review ? " (allowed to merge without a reviewer)" : ""}`);
    for (const [label, x] of Object.entries(l.labels)) out.push(`  ${clean(labelWords(label))}: ${x.closed} closed; merged as delivered ${x.as_delivered}, edited first ${x.edited}, not merged ${x.closed_unmerged}; reverted ${x.reverted}, checks failed after the merge ${x.failed_after_merge}, rolled back or in an incident ${x.after_deploy}; stayed ${x.stayed}, too early to say ${x.too_early}`);
    out.push(`  stayed ${c.stay_days} days: ${share(l.stayed.n, l.stayed.of)}; wrong holds: ${share(l.wrong_holds.n, l.wrong_holds.of)}`);
    out.push(`  kept (reviewed or checked, and stood): ${l.kept.text}; merged, not reviewed: ${l.unreviewed}; reviews not read: ${l.reviews_not_read}; cost per kept change: ${money(l.cost_per_kept_usd)}${l.unpriced ? ` (${l.unpriced} changes have no measured cost)` : ""}; questions per change: ${l.asks_per_change ?? "none yet"}; minutes to an answer: ${l.minutes_to_answer === null ? "none asked" : Math.round(l.minutes_to_answer)}`);
    out.push(`  reverted: Loki ${share(l.revert.loki.reverted, l.revert.loki.merged)}${l.revert.loki.upper === null ? "" : `, at most ${(l.revert.loki.upper * 100).toFixed(1)}% at 95%`}; people ${share(l.revert.human.reverted, l.revert.human.merged)}: ${l.revert.say}`);
  }
  const checks = checkLines(c.checks, clean);
  if (checks.length) out.push("", ...checks);
  return `${out.join("\n")}\n`;
}

// ---------- the page for somebody outside (--out) ----------

/** A name from outside, shown as it is: in a code span nothing is read as a link, a mention or markup. */
const codeName = (s: string): string => `\`${clean(s).replace(/`/g, "?")}\``;
const kindWords = (k: CardLine["category"]): string => (k === "all" ? "All changes" : k === "unknown" ? "Kind not read" : k);

/** One markdown page from the cards --json prints: nothing is counted again here. No path, link, run id or issue text goes in, so no check is named: a test check's name is its file. */
export function scorecardPage(cards: readonly (Scorecard & { rows: readonly CardRow[] })[], notRefreshed = 0): string {
  const out = ["# What stayed and what it cost", "", "Changes that Loki, an automated coding tool, opened as pull requests and that have since closed."];
  const short: string[] = [];
  for (const c of cards) {
    const name = codeName(c.repo);
    out.push("", `## Repository ${name}`, "");
    if (!c.lines.length) {
      out.push("No change Loki opened has closed here yet.");
      const p = c.people_record;
      if (p && p.merged >= HUMAN_MIN) out.push("", clean(p.say));
      else if (p) short.push(`${name}: ${p.merged} changes by people are old enough to judge, ${HUMAN_MIN} are needed for a comparison.`);
    } else {
      const read = c.rows.map((r) => r.outcome.read_at).sort().at(-1);
      out.push(`Period: ${c.since?.slice(0, 10) ?? "not known"} to ${read?.slice(0, 10) ?? "not known"}.`, "", "| Kind of change | Closed | Settled | Kept | Reverted | Rolled back or in an incident | Cost per kept change |", "|---|---|---|---|---|---|---|");
      const people: string[] = [];
      for (const l of c.lines) {
        const few = l.kept.of < KEPT_MIN;
        const of = (k: "reverted" | "after_deploy"): number => Object.values(l.labels).reduce((n, x) => n + x[k], 0);
        const cost = few ? `too few to say (${l.kept.of} settled)` : l.cost_per_kept_usd !== null ? money(l.cost_per_kept_usd) : l.kept.n ? "not measured" : "none kept";
        out.push(`| ${kindWords(l.category)} | ${l.closed} | ${l.kept.of} | ${few ? `too few to say (${l.kept.n} of ${l.kept.of} settled)` : l.kept.text} | ${of("reverted")} | ${of("after_deploy")} | ${cost} |`);
        const h = l.revert.human, k = l.revert.loki, kind = kindWords(l.category);
        if (h.merged < HUMAN_MIN) short.push(`${name}, ${kind}: no comparison with people, who have ${h.merged} changes old enough to judge (${HUMAN_MIN} are needed).`);
        else if (few) people.push(`- ${kind}: people reverted ${share(h.reverted, h.merged)}. Loki: too few to say (${l.kept.of} settled).`);
        else people.push(`- ${kind}: Loki reverted ${share(k.reverted, k.merged)}, people ${share(h.reverted, h.merged)}: ${l.revert.say}.`);
        if (l.reviews_not_read) short.push(`${name}, ${kind}: merged changes whose reviews could not be read, so not counted as kept: ${l.reviews_not_read}.`);
        if (l.unpriced) short.push(`${name}, ${kind}: changes with no measured cost: ${l.unpriced}.`);
      }
      if (people.length) out.push("", "Beside the changes people made in this repository over the same time:", "", ...people);
    }
    const [head, ...checks] = checkLines(c.checks, () => "One check");
    if (head) out.push("", `${head}:`, "", ...checks.map((x) => `- ${x.trim()}`));
    if (c.outcomes_read.n < c.outcomes_read.of) short.push(`${name}: what became of ${c.outcomes_read.of - c.outcomes_read.n} of ${c.outcomes_read.of} pull requests could not be read.`);
    if (c.open) short.push(`${name}: pull requests still open, so in no figure: ${c.open}.`);
  }
  if (notRefreshed) short.push(`The code host could not be read for ${notRefreshed} of these repositories; their stored results are shown.`);
  out.push("", "## What could not be read, or was too little to say", "", ...(short.length ? short.map((x) => `- ${x}`) : ["Nothing to report."]));
  out.push("", "## What the numbers mean", "",
    "- Closed: a pull request Loki opened that was merged or closed.",
    `- Settled: closed without a merge, or merged and either taken back or merged at least ${STAY_DAYS} days ago.`,
    `- Kept: merged with no edit by a person, reviewed by somebody else (or VERIFIED, with every check of the code host green), not repaired later on the same lines, and still standing after ${STAY_DAYS} days. A share is given from ${KEPT_MIN} settled changes.`,
    "- Reverted: merged, then undone by a revert.",
    "- Rolled back or in an incident: taken out of production, or linked to an incident, after a deploy.",
    `- Cost per kept change: the measured cost of the runs for all settled changes and, in all changes, of the runs that delivered nothing, divided by the kept ones. Given from ${KEPT_MIN} settled changes.`,
    `- Beside people: reverts among merged changes at least ${STAY_DAYS} days old, for people counted within ${STAY_DAYS} days. Shown from ${HUMAN_MIN} changes by people.`);
  return `${out.join("\n")}\n`;
}

const HELP = `loki report scorecard: what became of the changes Loki labelled, beside the changes people made

  loki report scorecard [--json] [--no-refresh]   This repository
  loki report scorecard --all [--json]            Every repository on this machine that Loki worked in
  loki report scorecard --out FILE [--all]        Write a markdown page to hand to somebody outside (never overwrites a file)
  loki report scorecard --sample N                N closed changes with their links and what was read, to check by hand
  loki report scorecard --send [--all]            Send the rows to the Hub, for the figures of an organisation and a company
                                                  (a Hub reads the repositories of its own machine by itself)

A change stayed when it was merged and ${STAY_DAYS} days passed with no revert, rollback or linked incident. "Not shown worse than the human baseline"
is written only when the upper 95% bound of Loki's revert rate is at or below the rate of at least ${HUMAN_MIN} changes by people in the same time.
`;

export async function runScorecard(argv: readonly string[], o: { env?: NodeJS.ProcessEnv; repoDir?: string; out?: (s: string) => void } = {}): Promise<number> {
  const env = o.env ?? process.env;
  const out = o.out ?? ((s: string) => void process.stdout.write(s));
  const has = (f: string): boolean => argv.includes(f);
  if (has("--help") || has("-h")) {
    out(HELP);
    return 0;
  }
  const at = argv.indexOf("--sample");
  const sample = at >= 0 ? Number(argv[at + 1]) : 0;
  const to = argv.indexOf("--out");
  const file = to >= 0 ? argv[to + 1] : undefined;
  const known = argv.filter((a, i) => !["--json", "--all", "--no-refresh", "--send", "--sample", "--out"].includes(a) && !(at >= 0 && i === at + 1) && !(to >= 0 && i === to + 1));
  if (known.length || (at >= 0 && !(Number.isInteger(sample) && sample > 0))) {
    process.stderr.write(`loki report scorecard: ${known.length ? `unknown option ${known[0]}` : "--sample needs a whole number"}\n`);
    return 2;
  }
  const taken = (): number => (process.stderr.write(`loki report scorecard: ${clean(file!)} already exists. Loki never overwrites a file; name a new one.\n`), 2);
  if (to >= 0) {
    const why = !file || file.startsWith("-") ? "--out needs a file name" : has("--json") || has("--send") || at >= 0 ? "--out cannot be used with --json, --send or --sample" : null;
    if (why) return (process.stderr.write(`loki report scorecard: ${why}\n`), 2);
    if (existsSync(resolve(file!))) return taken();
  }
  let notRefreshed = 0;
  const dirs = has("--all") ? registeredCheckouts(env) : [o.repoDir ?? process.cwd()];
  const seen = new Set<string>();
  const cards: (Scorecard & { rows: CardRow[] })[] = [];
  const sent: string[] = [];
  for (const dir of dirs) {
    const key = (() => {
      try {
        return repoId(dir).key;
      } catch {
        return null;
      }
    })();
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    if (!has("--no-refresh")) {
      const r = await refreshOutcomes(dir, { env, max: 200 });
      if (r.failed) notRefreshed++;
      if (r.failed) process.stderr.write(`loki report scorecard: ${key}: ${r.failed}; showing what is stored\n`);
    }
    const p = await cardParts(dir, env);
    if (p) cards.push(await cardWithChecks(dir, p, env));
    if (p && has("--send")) sent.push(await sendParts(p, env));
  }
  if (has("--send")) {
    out(sent.length ? `${sent.map(clean).join("\n")}\n` : "No Loki pull request has been recorded here yet, so there is nothing to send.\n");
    return sent.every((l) => l.includes(" sent to the Hub")) ? 0 : 1;
  }
  if (file !== undefined) {
    if (!cards.length) return (out("No Loki pull request has been recorded here yet, so there is nothing to score. No file was written.\n"), 1);
    out(`Repositories named in the file: ${cards.map((c) => clean(c.repo)).join(", ")}\n`);
    try {
      writeFileSync(resolve(file), scorecardPage(cards, notRefreshed), { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return taken();
      return (process.stderr.write(`loki report scorecard: cannot write ${clean(file)}\n`), 1);
    }
    out(`Wrote ${clean(file)}. Nothing was uploaded.\n`);
    return 0;
  }
  if (sample) {
    const rows = cards.flatMap((c) => c.rows.map((r) => ({ ...r, repo: c.repo }))).sort((a, b) => (a.run_id < b.run_id ? 1 : -1)).slice(0, sample);
    if (has("--json")) out(`${JSON.stringify(rows)}\n`);
    else if (!rows.length) out("No Loki pull request has been recorded here yet, so there is nothing to sample.\n");
    else for (const r of rows) {
      const w = outcomeWords(r.outcome);
      out(clean(`${r.pr_url}  ${labelWords(r.label)}  ${r.category}  ${w.state}; edits: ${w.edit}; reverted: ${w.reverted}; checks: ${w.checks}; after deploy: ${w.after}`) + "\n");
    }
    return 0;
  }
  if (has("--json")) out(`${JSON.stringify(cards.map(({ rows: _rows, ...c }) => c))}\n`);
  else out(cards.length ? cards.map(renderScorecard).join("\n") : "No Loki pull request has been recorded here yet, so there is nothing to score.\n");
  return 0;
}
