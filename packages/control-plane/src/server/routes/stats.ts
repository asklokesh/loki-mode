// GET /v1/stats?since=<ISO>: counts, verified rate, cost (measured and partial kept apart) and the receipts count, folded from the runs projection and stored events.
// An unpriced run is never summed as zero: its known part is reported as partial, and a window with nothing priced reads null.
// GET /v1/stats/outcomes?since=<ISO>&repo=<origin>: L002 outcome metrics (sessions, fix rounds, escalations, cache-read share, cost per VERIFIED run,
// first-pass rate, wall time percentiles), for the window and per repo. `loki stats --outcomes` computes the same numbers from local runs through computeOutcomes.
import { runFilterQuery, runKeysMatching } from "../runs.ts";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/migrate.ts";
import { WHY_UNREADABLE } from "../../db/unreadable.ts";
import { changes, events, prOutcomes, prState, runs } from "../../db/schema.ts";
import { hubKeys } from "../changes.ts";
import { readResult } from "../integrity.ts";
import { hubVersion, prKeyOf } from "../repos.ts";
import { actorLabel } from "../actor.ts";
import { askedView } from "../auth.ts";
import { covers, type View } from "../../db/company.ts";
import { audit } from "../audit.ts";
import type { Hono } from "hono";
import { rowsOf } from "../../../../../loki-ts/src/measures/compute.ts";
import { factsOf } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import type { GoalView } from "./programs.ts";
import { goalsSeenBy } from "./work.ts";
import { STAY_DAYS } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { byLabelVersion, labelVersionOf } from "../../../../../loki-ts/src/engine10/types.ts";

export interface Stats {
  since: string | null;
  runs_total: number;
  runs_finished: number;
  runs_running: number;
  by_verdict: Record<string, number>;
  blocked_waiting: number;
  /** Plain VERIFIED (attested, signature-checked) over the VERIFIABLE finished outcomes (verified, signature-unchecked verified, failed); ALREADY_SATISFIED and other outcomes are not in the denominator. Null when there are none. */
  verified_rate: number | null;
  /** The rate of each label definition version (0: runs from before the labels had one), only when the window holds more than one; verified_rate is then the newest one's (#939). */
  verified_rate_by_label_version?: Record<string, { finished: number; verified_rate: number | null }>;
  /** Finished runs by outcome class: verified (checked), failed (FAILED, NOT PROVEN, TAMPERED), already_satisfied (either signature state), other (SPEC_CONFLICT, UNVERIFIED, unattested, anything else). Unchecked verified runs are in verified_unchecked. */
  breakdown: { verified: number; failed: number; already_satisfied: number; other: number };
  /** Finished successes whose signature could not be checked (VERIFIED (signature not checked)); a rate of 0 with these is "not measured", not "failing". */
  verified_unchecked: number;
  /** At least one receipt verification key is configured (the local signer key or LOKI_CP_RECEIPT_PUBKEYS). */
  keys_configured: boolean;
  /** Present when a named local signing key could not be used (unreadable, malformed, not Ed25519); keys_configured then reflects the remaining keys. */
  keys_reason?: string;
  cost: {
    /** Sum over runs whose cost is fully measured; null when no run in the window is. */
    measured_usd: number | null;
    measured_runs: number;
    /** Sum of the known part of runs with an unpriced session (a lower bound); null when there are none. */
    partial_usd: number | null;
    partial_runs: number;
    label: "measured" | "partial" | "not measured";
  };
  receipts: { total: number; signed: number };
  rule: Rule;
}

type Run = typeof runs.$inferSelect;
/** The run fields the outcome metrics read: a stored runs row, or runs.ts projectRun over a local events.jsonl (loki stats --outcomes). */
export type OutcomeRow = Pick<Run, "originRepo" | "startedAt" | "endedAt" | "verdict" | "tampered" | "attested" | "sigChecked" | "costUsd" | "totalSessions" | "fixRounds" | "escalations" | "inputTokens" | "cacheReadTokens" | "cacheCreationTokens" | "wallS" | "size"> & { /** The label definition the run started under (labelVersions); absent reads 0 */ labelVersion?: number | null; reread?: string | null };
type VerdictFields = Pick<Run, "verdict" | "tampered" | "attested" | "sigChecked"> & { reread?: string | null };
const rowOf = (r: VerdictFields) => readResult({ verdict: r.verdict, tampered: r.tampered === 1, attested: r.attested === 1, sig_checked: r.sigChecked === 1, reread: r.reread ?? null });

/** From which day today's label rule holds here, by which version, and how many finished runs read lower because of it. */
export interface Rule { since: string | null; by: string; lowered: number }
export const loweredIn = (rows: readonly (VerdictFields & { endedAt: string | null })[]): number => rows.filter((r) => r.endedAt && rowOf(r).lowered !== null).length;
export function ruleOf(db: Db, rows: readonly (VerdictFields & { endedAt: string | null })[]): Rule {
  let since: string | null = null;
  try { since = (db.$client.query("select v from work_meta where k = ?").get("receipts_lowered_since") as { v: string } | null)?.v ?? null; } catch { /* a store with no work_meta yet: the day is not known */ }
  return { since, by: hubVersion(), lowered: loweredIn(rows) };
}
/** The sentence beside a number that moved; ui/src/lib/montrics.ts holds the same text for the browser. */
export function ruleSay(rule: Rule): string {
  const from = rule.since ? `, a rule since ${rule.since}` : "";
  return `A run with an open reviewer finding, or without a check that stands, no longer counts as verified${from}. ${rule.lowered === 1 ? "1 earlier run reads" : `${rule.lowered} earlier runs read`} lower because of it.`;
}
export type OutcomeClass = "verified" | "unchecked" | "satisfied" | "failed" | "other";
/** The one outcome classifier: verified = plain VERIFIED (attested, signature-checked); unchecked = VERIFIED (signature not checked); satisfied = ALREADY_SATISFIED in either
 *  signature state; failed = FAILED, NOT PROVEN, TAMPERED; other = SPEC_CONFLICT, UNVERIFIED, unattested and anything else. Null when the run has no verdict. */
export function outcomeClass(r: VerdictFields): OutcomeClass | null {
  const v = r.verdict ? rowOf(r).word : null;
  if (v === null) return null;
  if (v === "VERIFIED") return "verified";
  if (v === "VERIFIED (signature not checked)") return "unchecked";
  if (v === "ALREADY_SATISFIED" || v === "ALREADY_SATISFIED (signature not checked)") return "satisfied";
  if (v === "FAILED" || v === "NOT_PROVEN" || v === "TAMPERED") return "failed";
  return "other";
}

const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
/** Rows with the label definition version their run recorded at its start (#939). */
export function labelVersions<R extends { sourceId: string; runId: string }>(db: Db, rows: readonly R[]): (R & { labelVersion: number })[] {
  // only the runs asked about, 400 ids a query: a page of the work list never parses the start of every run in the store. Ordered by run first, so the
  // run index is the one read, then oldest first, so the newest start of a run speaks.
  const at = new Map<string, number>(), ids = [...new Set(rows.map((r) => r.runId))];
  for (let i = 0; i < ids.length; i += 400)
    for (const e of db.select({ s: events.sourceId, r: events.runId, data: events.data }).from(events).where(and(inArray(events.runId, ids.slice(i, i + 400)), eq(events.type, "run.started"))).orderBy(asc(events.runId), asc(events.ts), asc(events.seq)).all())
      at.set(`${e.s}/${e.r}`, labelVersionOf(e.data));
  return rows.map((r) => ({ ...r, labelVersion: at.get(`${r.sourceId}/${r.runId}`) ?? 0 }));
}
/** The rows a number about labels is read from: those of the newest label definition among them. A number is never carried from one version to another. */
const oneLabelVersion = <R extends { labelVersion?: number | null }>(rows: readonly R[]): readonly R[] => byLabelVersion(rows, (r) => r.labelVersion ?? 0)[0]?.rows ?? [];

const labelled = (rows: readonly VerdictFields[]) => rows.map(outcomeClass).filter((c) => c === "verified" || c === "unchecked" || c === "failed");
const rateOf = (rows: readonly VerdictFields[]): number | null => {
  const k = labelled(rows);
  return k.length ? k.filter((c) => c === "verified").length / k.length : null;
};
/** Label rate and median wall seconds of the finished runs of each Loki version, newest first, each with its own n; no rate where n is 0 and a run with no version
 *  recorded keeps its own row. The rate is verified_rate's, over the newest label definition among a version's runs (#939). */
export interface VersionRow { version: string | null; label_n: number; verified: number; /** of label_n: VERIFIED with a signature this Hub could not check, so not counted as verified */ unchecked: number; label_rate: number | null; seconds_n: number; median_s: number | null }
export function byLokiVersion(rows: readonly (VerdictFields & Pick<Run, "lokiVersion" | "endedAt" | "wallS" | "labelVersion">)[]): VersionRow[] {
  const of = new Map<string | null, (typeof rows)[number][]>();
  for (const r of rows) if (r.endedAt) (of.get(r.lokiVersion) ?? of.set(r.lokiVersion, []).get(r.lokiVersion)!).push(r);
  return [...of].sort(([a], [b]) => (b ?? "").localeCompare(a ?? "", "en", { numeric: true })).map(([version, own]) => {
    const one = oneLabelVersion(own), k = labelled(one), seconds = own.flatMap((r) => (r.wallS === null ? [] : [r.wallS]));
    return { version, label_n: k.length, verified: k.filter((c) => c === "verified").length, unchecked: k.filter((c) => c === "unchecked").length, label_rate: rateOf(one), seconds_n: seconds.length, median_s: median(seconds) };
  });
}

export function computeStats(db: Db, since: string | null, keep: (r: { sourceId: string; runId: string; originRepo: string | null; orgId: string | null }) => boolean = () => true, goals: readonly GoalView[] = []): Stats {
  const all = db.select().from(runs).all().filter((r) => (!since || (r.startedAt !== null && r.startedAt >= since)) && keep(r)); // HUB FILTERS R2: keep is the view's repository, runner, person and model filter
  const by: Record<string, number> = {};
  let finished = 0, verified = 0, unchecked = 0, failed = 0, satisfied = 0, other = 0;
  let mUsd = 0, mRuns = 0, pUsd = 0, pRuns = 0, pKnown = 0;
  for (const r of all) {
    if (r.endedAt) finished++;
    const verdict = r.verdict ? rowOf(r).word : null;
    if (verdict) {
      by[verdict] = (by[verdict] ?? 0) + 1;
      const k = r.endedAt ? outcomeClass(r) : null;
      if (k === "verified") verified++;
      else if (k === "unchecked") unchecked++;
      else if (k === "satisfied") satisfied++;
      else if (k === "failed") failed++;
      else if (k === "other") other++;
    }
    if (r.costUsd !== null) { mUsd += r.costUsd; mRuns++; }
    else if (r.totalSessions > 0) { pRuns++; if (r.measuredSessions > 0) { pUsd += r.partialUsd; pKnown++; } }
  }
  // running now and waiting on a person are the Montrics measures of those names, over the runs this count keeps
  const mine = new Set(all.map((r) => `${r.sourceId}/${r.runId}`)), facts = factsOf(db, undefined, undefined, goals), always = { from: "1970-01-01T00:00:00.000Z", to: new Date(Date.parse(facts.now) + 1).toISOString() };
  const live = (id: "running" | "waiting"): number => rowsOf(id, facts, {}, always).filter((r) => r.source_id === null || r.run_id === null || mine.has(`${r.source_id}/${r.run_id}`)).length;
  const running = live("running"), blocked = live("waiting");
  const versions = byLabelVersion(labelVersions(db, all.filter((r) => r.endedAt)), (r) => r.labelVersion);
  const keys = new Set(all.map((r) => `${r.sourceId}/${r.runId}`));
  let total = 0, signed = 0;
  for (const e of db.select({ s: events.sourceId, r: events.runId, data: events.data }).from(events).where(eq(events.type, "receipt.sealed")).all()) {
    if (!keys.has(`${e.s}/${e.r}`)) continue;
    total++;
    if ((e.data as { signed?: unknown } | null)?.signed === true) signed++;
  }
  const receiptKeys = hubKeys(db);
  return {
    since, runs_total: all.length, runs_finished: finished, runs_running: running, by_verdict: by, blocked_waiting: blocked,
    verified_rate: rateOf(versions[0]?.rows ?? []),
    ...(versions.length > 1 ? { verified_rate_by_label_version: Object.fromEntries(versions.map((g) => [String(g.version), { finished: g.rows.length, verified_rate: rateOf(g.rows) }])) } : {}),
    breakdown: { verified, failed, already_satisfied: satisfied, other }, verified_unchecked: unchecked, keys_configured: receiptKeys.configured === true, ...(receiptKeys.reason ? { keys_reason: receiptKeys.reason } : {}),
    cost: {
      measured_usd: mRuns ? r6(mUsd) : null, measured_runs: mRuns, partial_usd: pKnown ? r6(pUsd) : null, partial_runs: pRuns,
      label: pKnown || (pRuns && mRuns) ? "partial" : mRuns ? "measured" : "not measured",
    },
    receipts: { total, signed },
    rule: ruleOf(db, all),
  };
}

// ---- L002 outcome metrics ----
// Definitions are shared with benchmarks/h2h/h2h.py where they overlap: sessions = cost events in the run's events.jsonl (h2h loki_metrics priced + unpriced; the
// child-session ledger is not in events.jsonl), p50 = the median (h2h statistics.median), every other percentile = h2h pct(). Every value carries its n, and
// n = 0 reads "not measured" with a null value.

/** h2h.py pct(): the sorted value at index round(q * (n - 1)), with Python's round half to even. Null for no values. */
export function pct(vals: readonly number[], q: number): number | null {
  if (vals.length === 0) return null;
  const s = [...vals].sort((a, b) => a - b), x = q * (s.length - 1), f = Math.floor(x), d = x - f;
  const k = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
  return s[Math.max(0, Math.min(s.length - 1, k))]!;
}
/** h2h.py statistics.median: the middle value, or the mean of the two middle values. Null for no values. */
export function median(vals: readonly number[]): number | null {
  if (vals.length === 0) return null;
  const s = [...vals].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : r6((s[m - 1]! + s[m]!) / 2);
}

export type Label = "measured" | "not measured";
const label = (n: number): Label => (n > 0 ? "measured" : "not measured");
export type Percentiles<K extends string> = { [P in "p50" | K]: number | null } & { n: number; label: Label };
const spread = <K extends string>(vals: number[], hi: K, q: number): Percentiles<K> =>
  ({ p50: median(vals), [hi]: pct(vals, q), n: vals.length, label: label(vals.length) }) as Percentiles<K>;
export interface Count { total: number; mean: number | null; n: number; label: Label }
const count = (vals: number[]): Count => {
  const t = vals.reduce((a, b) => a + b, 0);
  return { total: t, mean: vals.length ? r6(t / vals.length) : null, n: vals.length, label: label(vals.length) };
};

export interface CostPerVerified {
  /** Spend of finished priced runs divided by the plain VERIFIED runs among them. ALREADY_SATISFIED and signature-unchecked successes are not successes here. Null when n = 0. */
  value: number | null;
  /** The denominator: finished, priced, plain VERIFIED runs. */
  n: number;
  label: Label;
  /** Sum of cost_usd over finished, priced (every session priced), non-tampered runs, whatever their verdict; null when none is priced. */
  spend_usd: number | null;
  priced_runs: number;
  /** Finished non-tampered runs without a full price (subscription, local provider or an unpriced session): left out of both sides. */
  unpriced_runs: number;
  /** Every finished plain VERIFIED run, priced or not. */
  verified_runs: number;
}
/** THE cost per VERIFIED run. /v1/stats/outcomes, /v1/cost/repos, `loki stats --outcomes` and, with one row for each piece of work, GET /v1/work all read it; nothing else
 *  divides spend by what was verified. */
export function costPerVerified(rows: readonly OutcomeRow[]): CostPerVerified {
  let spend = 0, priced = 0, unpriced = 0, verified = 0, pricedVerified = 0;
  for (const r of oneLabelVersion(rows.filter((x) => x.endedAt))) {
    if (r.tampered === 1) continue; // a tampered log reports no trusted dollars (engine10 partialCost)
    const ok = outcomeClass(r) === "verified";
    if (ok) verified++;
    if (r.costUsd === null) { unpriced++; continue; }
    priced++; spend += r.costUsd;
    if (ok) pricedVerified++;
  }
  return { value: pricedVerified ? r6(spend / pricedVerified) : null, n: pricedVerified, label: label(pricedVerified), spend_usd: priced ? r6(spend) : null, priced_runs: priced, unpriced_runs: unpriced, verified_runs: verified };
}

/** cache_read / (input + cache_read + cache_creation) for one run; null when it recorded no input tokens. */
export const cacheReadShare = (r: Pick<Run, "inputTokens" | "cacheReadTokens" | "cacheCreationTokens">): number | null => {
  const d = r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens;
  return d > 0 ? r6(r.cacheReadTokens / d) : null;
};

export interface Outcomes {
  runs_finished: number;
  /** Finished runs whose log failed integrity: counted as failures in first_pass_rate, left out of every per-run count (their numbers are untrusted). */
  runs_tampered: number;
  sessions: Percentiles<"p90">;
  fix_rounds: Count;
  escalations: Count;
  cache_read_share: { value: number | null; n: number; label: Label; cache_read_tokens: number; input_tokens_total: number };
  cost_per_verified_usd: CostPerVerified;
  first_pass_rate: { value: number | null; n: number; label: Label; first_pass_runs: number };
  wall_s: { all: Percentiles<"p95">; by_size: Record<string, Percentiles<"p95">> };
}

export const OUTCOME_DEFINITIONS = {
  sessions: "cost events per finished run (h2h sessions); p50 is the median, p90 is h2h pct()",
  fix_rounds: "fix.round events per finished run",
  escalations: "escalated plus route.escalated events per finished run",
  cache_read_share: "cache_read_tokens over input + cache_read + cache_creation tokens, summed over finished runs that recorded input tokens",
  cost_per_verified_usd: "spend of finished priced runs over the plain VERIFIED runs among them; ALREADY_SATISFIED is not a success here",
  first_pass_rate: "plain VERIFIED runs with 0 fix rounds over finished verifiable runs (VERIFIED, VERIFIED signature not checked, FAILED, NOT PROVEN, TAMPERED)",
  wall_s: "run.completed wall_s of finished runs: p50 (median) and p95 (h2h pct()), overall and by the plan stage's task size",
  n: "every value carries its n; n = 0 reads not measured and the value is null",
} as const;

/** Outcome metrics over the given runs. Running runs are left out; a tampered run counts only as a failure. */
export function computeOutcomes(rows: readonly OutcomeRow[]): Outcomes {
  const fin = rows.filter((r) => r.endedAt);
  const ok = fin.filter((r) => r.tampered !== 1);
  let fp = 0, verifiable = 0, cr = 0, tot = 0, crN = 0;
  for (const r of oneLabelVersion(fin)) {
    const k = outcomeClass(r);
    if (k === "verified" || k === "unchecked" || k === "failed") verifiable++;
    if (k === "verified" && r.fixRounds === 0) fp++;
  }
  for (const r of ok) {
    const d = r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens;
    if (d > 0) { cr += r.cacheReadTokens; tot += d; crN++; }
  }
  const walled = ok.filter((r) => r.wallS !== null);
  const sizeOf = (r: OutcomeRow): string => r.size ?? "unknown";
  const sizes = [...new Set(walled.map(sizeOf))].sort();
  return {
    runs_finished: fin.length, runs_tampered: fin.length - ok.length,
    sessions: spread(ok.map((r) => r.totalSessions), "p90", 0.9),
    fix_rounds: count(ok.map((r) => r.fixRounds)),
    escalations: count(ok.map((r) => r.escalations)),
    cache_read_share: { value: crN ? r6(cr / tot) : null, n: crN, label: label(crN), cache_read_tokens: cr, input_tokens_total: tot },
    cost_per_verified_usd: costPerVerified(rows),
    first_pass_rate: { value: verifiable ? r6(fp / verifiable) : null, n: verifiable, label: label(verifiable), first_pass_runs: fp },
    wall_s: {
      all: spread(walled.map((r) => r.wallS!), "p95", 0.95),
      by_size: Object.fromEntries(sizes.map((z) => [z, spread(walled.filter((r) => sizeOf(r) === z).map((r) => r.wallS!), "p95", 0.95)])),
    },
  };
}

/** The whole set plus one block per repo (origin_repo; "(unknown)" when the run recorded none, as /v1/cost/repos keys it) and the field definitions. */
export function outcomesReport(rows: readonly OutcomeRow[]) {
  const byRepo = new Map<string, OutcomeRow[]>();
  for (const r of rows) { const k = r.originRepo ?? "(unknown)"; (byRepo.get(k) ?? byRepo.set(k, []).get(k)!).push(r); }
  const versions = byLabelVersion(rows, (r) => r.labelVersion ?? 0);
  const by_label_version = versions.length > 1 ? { by_label_version: Object.fromEntries(versions.map((g) => {
    const o = computeOutcomes(g.rows);
    return [String(g.version), { runs_finished: o.runs_finished, cost_per_verified_usd: o.cost_per_verified_usd, first_pass_rate: o.first_pass_rate }];
  })) } : {};
  return { ...computeOutcomes(rows), ...by_label_version, by_repo: Object.fromEntries([...byRepo.keys()].sort().map((k) => [k, computeOutcomes(byRepo.get(k)!)])), definitions: OUTCOME_DEFINITIONS };
}

// ---- D3 accuracy ledger: of the Changes Loki labelled, what later happened to the pull request each one opened ----
// One row per (Change, pull request): every pull request any run of the Change opened (runs.pr_url), so a later run that opens another pull request
// never removes a merged one. A Change counts once in "changes" and a pull request once in every outcome count and rate. A row's label is the
// effective verdict (CP/integrity.ts readResult, so TAMPERED, UNVERIFIED and "(signature not checked)" are never plain VERIFIED) of the latest finished run
// that carries that pull request and finished at or before its merge (a run lowered after it was sealed keeps the word it had and says `lowered` beside it); with no pull request, of the Change's latest finished run. The outcome comes
// from pr_outcomes (the refresh pass in server/repos.ts), else from the pr_state cache (merge state only, revert not determined), else unknown.
// The window (since) is on the Change's first_seen; repo is the Change's repo (origin of its latest run, "(unknown)" when none).
export const LEDGER_MIN_SAMPLE = 10;
/** A merge must be this old before "no revert found" can count as kept (LOKI_CP_ACCURACY_MIN_AGE_DAYS, whole days, default STAY_DAYS: the 14 days "it lasted" means everywhere). */
export const LEDGER_MIN_AGE_DAYS = STAY_DAYS;
export const ledgerMinAgeDays = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = env.LOKI_CP_ACCURACY_MIN_AGE_DAYS;
  return v !== undefined && /^[0-9]{1,4}$/.test(v) ? Number(v) : LEDGER_MIN_AGE_DAYS;
};
export type LedgerOutcome = "no_pr" | "pr_other_repo" | "pr_unknown" | "open" | "closed_unmerged" | "reverted" | "kept" | "merged_too_recent" | "merged_revert_unknown";
export interface LedgerRow {
  /** set when the run that gives the label reads lower under today's rule; the label stays the word it was sealed with */
  lowered: { sentence: string; why: string; todo: string } | null;
  change_id: string; repo: string; label: string; first_seen: string | null; pr_url: string | null; outcome: LedgerOutcome;
  /** "owner/name#N" (lower case): one pull request under every URL variant; pr_changes lists every Change in the window on it */
  pr_key: string | null; pr_changes: string[];
  /** an earlier finished run of this Change (before the run that gives the label) has an effective verdict other than VERIFIED */
  earlier_not_verified: boolean;
  pr_state: "merged" | "open" | "closed" | null; merged_at: string | null; merge_sha: string | null; merged_into_default: boolean | null;
  revert_rule: string | null; revert_ref: string | null; revert_at: string | null; observed_at: string | null; checked_at: string | null; source: "pr_outcomes" | "pr_state" | "override" | null;
  /** an owner correction in effect (source "override"), shown as such; the scan's own finding stays in the other fields */
  override: { outcome: string; by: string | null; at: string | null; reason: string | null } | null;
  /** a revert the scan recorded and later withdrew (two consecutive complete scans covering its time no longer found it) */
  withdrawn: { at: string; rule: string | null; ref: string | null } | null;
}
export interface LedgerRate { value: number | null; n: number; label: "measured" | "below minimum sample" | "not measured"; text: string }
export interface LedgerBucket {
  /** Changes; with_pr and no_pr count Changes. pull_requests and every outcome count below count each pull request once. */
  changes: number; no_pr: number; with_pr: number; pull_requests: number; changes_sharing_a_pr: number; pr_other_repo: number; pr_unknown: number; open: number; closed_unmerged: number;
  /** merged = reverted + kept + too_recent + revert_unknown; too_recent (merged under the minimum age, no revert found) is in no rate */
  merged: number; reverted: number; kept: number; too_recent: number; revert_unknown: number; merge_rate: LedgerRate; revert_rate: LedgerRate;
  /** selection made visible: Changes with this label that have a merged pull request, over every Change with this label (no pull request included) */
  merged_of_all: LedgerRate;
  /** Changes in this bucket whose earlier finished runs include one that was not VERIFIED (a failed or partial attempt the label leaves out) */
  prior_attempts_not_verified: number;
  /** pull requests whose outcome comes from an owner override */
  overridden: number;
}
export const ledgerDefinitions = (minAgeDays: number) => ({
  label: "effective verdict of the latest finished run that carries the pull request and finished at or before its merge (TAMPERED, UNVERIFIED and signature-unchecked runs are never VERIFIED); a run lowered after it was sealed keeps its word and says lowered beside it; one row per Change and pull request its runs opened, so a later run never removes or relabels a merged one; earlier finished runs of the same Change (failed or partial attempts) are not counted in the label; prior_attempts_not_verified counts the Changes that had one",
  no_pr: "Changes with no GitHub pull request: not a success and not in any rate",
  pr_unknown: "pull request whose state GitHub has not answered for yet: in no rate's denominator, always shown",
  pr_other_repo: "a pull request of another repository than the Change's origin repository: not this Change's merge, in no rate, always shown",
  merge_rate: "merged over merged + closed without merge, per pull request; open and unknown pull requests are listed beside it, never counted as merged. A merge into a non-default branch counts here as merged and its revert stays revert_unknown (the scan reads the default branch only)",
  merged_of_all: "Changes with this label that have a merged pull request over every Change with this label, those with no pull request included, so a label that rarely reaches a pull request cannot look good on its merges alone",
  revert_rate: `reverted over reverted + kept; kept = merged, and a revert scan that covered the merge found no revert within ${minAgeDays} days of the merge (the scan ran at least ${minAgeDays} days after it). A merge younger than ${minAgeDays} days with no revert found is too_recent, and a merge whose revert is not determined is revert_unknown: both are listed beside the rate, never in it. Kept means no revert was found by the two text rules (revert_rules); an undo by a later fix, an edited revert message or a force-push is not detected`,
  min_age_days: `LOKI_CP_ACCURACY_MIN_AGE_DAYS (default ${LEDGER_MIN_AGE_DAYS}): ${minAgeDays} here`,
  min_sample: `a rate is withheld (value null, "below minimum sample") when its denominator is under ${LEDGER_MIN_SAMPLE}`,
  revert_rules: "trailer: a default-branch commit after the merge whose own line says \"This reverts commit <merge sha>.\"; revert_pr: another pull request merged after it whose body has the line \"Reverts owner/name#N\"",
});

const ledgerRate = (num: number, known: number, unknown: number, extra = ""): LedgerRate => ({
  value: known >= LEDGER_MIN_SAMPLE ? r6(num / known) : null, n: known,
  label: known === 0 ? "not measured" : known < LEDGER_MIN_SAMPLE ? "below minimum sample" : "measured",
  text: `${num} of ${known} known, ${unknown} unknown${extra}`,
});
const MERGED_OUTCOMES: ReadonlySet<LedgerOutcome> = new Set(["reverted", "kept", "merged_too_recent", "merged_revert_unknown"]);
export function ledgerBucket(rows: readonly LedgerRow[], ctx: { minAgeDays: number; lastChecked: string | null } = { minAgeDays: LEDGER_MIN_AGE_DAYS, lastChecked: null }): LedgerBucket {
  // a pull request counts once in every outcome count and rate, whatever number of Changes sit on it
  const keyOf = (r: LedgerRow, i: number): string => r.pr_key ?? `change:${r.change_id ?? i}`;
  const per = new Map<string, number>();
  rows.forEach((r, i) => { if (r.outcome !== "no_pr") per.set(keyOf(r, i), (per.get(keyOf(r, i)) ?? 0) + 1); });
  const prs = [...new Map(rows.map((r, i) => [keyOf(r, i), r] as const)).values()];
  const c = (o: LedgerOutcome) => (o === "no_pr" ? rows : prs).filter((r) => r.outcome === o).length;
  const no_pr = c("no_pr"), other = c("pr_other_repo"), pr_unknown = c("pr_unknown"), open = c("open"), closed = c("closed_unmerged"), reverted = c("reverted"), kept = c("kept"), ru = c("merged_revert_unknown"), recent = c("merged_too_recent");
  const merged = reverted + kept + ru + recent;
  return {
    changes: new Set(rows.map((r) => r.change_id)).size, no_pr, with_pr: rows.length - no_pr, pull_requests: per.size, changes_sharing_a_pr: [...per.values()].filter((n) => n > 1).reduce((a, b) => a + b, 0), pr_other_repo: other, pr_unknown, open, closed_unmerged: closed, merged, reverted, kept, too_recent: recent, revert_unknown: ru,
    merge_rate: ledgerRate(merged, merged + closed, pr_unknown, `, ${open} open, ${no_pr} with no pull request`), revert_rate: ledgerRate(reverted, reverted + kept, ru, `, ${recent} too recent; kept = no revert found within ${ctx.minAgeDays} days of merge as of ${ctx.lastChecked ?? "(never checked)"}`),
    prior_attempts_not_verified: rows.filter((r) => r.earlier_not_verified).length,
    merged_of_all: (() => {
      const all = new Set(rows.map((r) => r.change_id)), withMerge = new Set(rows.filter((r) => MERGED_OUTCOMES.has(r.outcome)).map((r) => r.change_id));
      const noPr = new Set(rows.filter((r) => r.outcome === "no_pr").map((r) => r.change_id));
      return { ...ledgerRate(withMerge.size, all.size, 0), text: `${withMerge.size} of ${all.size} Changes with this label have a merged pull request, ${noPr.size} with no pull request` };
    })(),
    overridden: prs.filter((r) => r.source === "override").length,
  };
}
const byLabel = (rows: readonly LedgerRow[], ctx: { minAgeDays: number; lastChecked: string | null }): Record<string, LedgerBucket> => {
  const m = new Map<string, LedgerRow[]>();
  for (const r of rows) (m.get(r.label) ?? m.set(r.label, []).get(r.label)!).push(r);
  return Object.fromEntries([...m.keys()].sort().map((k) => [k, ledgerBucket(m.get(k)!, ctx)]));
};

/** Every Change in the window, with its label and its pull request outcome. Reads the store only; never calls GitHub. */
export function ledgerRows(db: Db, since: string | null, repo: string | null, now: number = Date.now(), minAgeDays: number = ledgerMinAgeDays(), view?: View): LedgerRow[] {
  const ageMs = minAgeDays * 86_400_000;
  // merged and no revert found: too recent while the merge is younger than the minimum age; kept only when a covering scan saw it at that age
  const unreverted = (mergedAt: string | null, revert: string | null, checked: string | null): LedgerOutcome => {
    const m = mergedAt ? Date.parse(mergedAt) : NaN;
    if (!Number.isNaN(m) && now - m < ageMs) return "merged_too_recent";
    return revert === "none" && checked && !Number.isNaN(m) && Date.parse(checked) - m >= ageMs ? "kept" : "merged_revert_unknown";
  };
  const ch = db.select({ id: changes.changeId, repo: changes.repo, org: changes.orgId, pr: changes.prUrl, first: changes.firstSeen }).from(changes).all()
    .filter((c) => (!view || covers(view, c.org, c.repo)) && (!since || (c.first !== null && c.first >= since)) && (repo === null || (c.repo ?? "(unknown)") === repo));
  if (ch.length === 0) return [];
  // every run row of the Changes in the window, in one pass: the pull requests each Change's runs ever opened (runs.pr_url, per run), and the
  // finished runs that may label them
  type R0 = Pick<Run, "changeId" | "prUrl" | "endedAt" | "runId" | "verdict" | "tampered" | "attested" | "sigChecked" | "reread">;
  const want = new Set(ch.map((c) => c.id)), byChange = new Map<string, R0[]>();
  for (const r of db.select({ changeId: runs.changeId, orgId: runs.orgId, originRepo: runs.originRepo, prUrl: runs.prUrl, endedAt: runs.endedAt, runId: runs.runId, verdict: runs.verdict, tampered: runs.tampered, attested: runs.attested, sigChecked: runs.sigChecked, reread: runs.reread }).from(runs).all()) {
    if (r.changeId && want.has(r.changeId) && (!view || covers(view, r.orgId, r.originRepo))) (byChange.get(r.changeId) ?? byChange.set(r.changeId, []).get(r.changeId)!).push(r);
  }
  const latestOf = (rs: R0[]): R0 | undefined => rs.filter((r) => r.endedAt).sort((a, b) => b.endedAt!.localeCompare(a.endedAt!) || b.runId.localeCompare(a.runId))[0];
  const outs = new Map(db.select().from(prOutcomes).all().map((r) => [r.prUrl, r]));
  const cache = new Map(db.select().from(prState).all().map((r) => [r.prUrl, r]));
  // one row per (Change, pull request): every pull request any run of the Change opened. A Change whose runs opened none gets one no_pr row; a
  // Change with no surviving run row (its runs were pruned) falls back to the pull request the changes row recorded, labelled "(no surviving run)".
  type Unit = { c: (typeof ch)[number]; url: string | null; carriers: R0[]; all: R0[] };
  const units: Unit[] = [];
  for (const c of ch) {
    const all = byChange.get(c.id) ?? [], byKey = new Map<string, { url: string; carriers: R0[] }>();
    for (const r of all) { const k = prKeyOf(r.prUrl); if (k) { const u = byKey.get(k.key) ?? byKey.set(k.key, { url: r.prUrl!, carriers: [] }).get(k.key)!; u.carriers.push(r); } }
    if (byKey.size === 0 && all.length === 0 && prKeyOf(c.pr)) byKey.set(prKeyOf(c.pr)!.key, { url: c.pr!, carriers: [] });
    if (byKey.size === 0) units.push({ c, url: null, carriers: [], all });
    for (const u of byKey.values()) units.push({ c, url: u.url, carriers: u.carriers, all });
  }
  const onPr = new Map<string, string[]>();
  for (const u of units) { const k = prKeyOf(u.url); if (k && !(onPr.get(k.key) ?? []).includes(u.c.id)) onPr.set(k.key, [...(onPr.get(k.key) ?? []), u.c.id].sort()); }
  return units.map(({ c, url, carriers, all }): LedgerRow => {
    const k = prKeyOf(url), o = k ? outs.get(k.url) : undefined, p = url && k ? cache.get(url) ?? cache.get(k.url) : undefined;
    const mergedAt = o?.state === "merged" ? o.mergedAt : p?.state === "merged" ? p.mergedAt : null;
    // the label: the latest finished run carrying this pull request that finished at or before its merge (a run that finished later was not what
    // was merged); with no pull request, the latest finished run of the Change
    const pool = k ? carriers : all, fit = mergedAt ? pool.filter((r) => r.endedAt && r.endedAt <= mergedAt) : pool;
    const run = latestOf(fit);
    const lowered = run ? rowOf(run).lowered : null;
    // a receipt that reads lower was sealed VERIFIED: the word at the time is that one, read with the row's own attestation and signature facts. A damaged record proves no word and stays lowered
    const label = run ? (lowered && run.reread !== WHY_UNREADABLE ? rowOf({ ...run, verdict: "VERIFIED", reread: null }).word : run.verdict ? rowOf(run).word : null) ?? "(no verdict)" : all.length === 0 ? "(no surviving run)" : latestOf(pool) ? "(no run finished before the merge)" : "(no verdict)";
    const earlier = !!run && all.some((r) => r.endedAt && r.endedAt < run.endedAt! && rowOf(r).word !== "VERIFIED");
    const base = { change_id: c.id, repo: c.repo ?? "(unknown)", label, lowered, first_seen: c.first, pr_url: url, pr_key: k?.key ?? null, pr_changes: k ? onPr.get(k.key)! : [], earlier_not_verified: earlier };
    const none = { pr_state: null, merged_at: null, merge_sha: null, merged_into_default: null, revert_rule: null, revert_ref: null, revert_at: null, observed_at: null, checked_at: null, source: null, override: null, withdrawn: null } as const;
    if (!k) return { ...base, ...none, outcome: "no_pr" };
    // a pull request of another repository than the Change's (origin_repo) is not this Change's merge: its own outcome, in no rate
    if (c.repo && c.repo.toLowerCase() !== k.repo) return { ...base, ...none, outcome: "pr_other_repo" };
    const withdrawn = o?.withdrawnAt ? { at: o.withdrawnAt, rule: o.withdrawnRule, ref: o.withdrawnRef } : null;
    const scan = o ? { merged_at: o.mergedAt, merge_sha: o.mergeSha, merged_into_default: o.baseDefault === null ? null : o.baseDefault === 1, revert_rule: o.revertRule, revert_ref: o.revertRef, revert_at: o.revertAt, observed_at: o.observedAt, checked_at: o.state === null ? null : o.checkedAt, withdrawn } : null;
    // an owner override decides the revert outcome of a merged (or not yet answered) pull request, and the row says so
    if (o && (o.override === "reverted" || o.override === "not_reverted") && (o.state === "merged" || o.state === null)) {
      const outcome: LedgerOutcome = o.override === "reverted" ? "reverted" : unreverted(o.mergedAt, "none", o.overrideAt);
      return { ...base, ...scan!, outcome, pr_state: o.state as "merged" | null, source: "override", override: { outcome: o.override, by: o.overrideBy, at: o.overrideAt, reason: o.overrideReason } };
    }
    if (o?.state === "merged" || o?.state === "open" || o?.state === "closed") {
      const outcome: LedgerOutcome = o.state === "open" ? "open" : o.state === "closed" ? "closed_unmerged" : o.revert === "reverted" ? "reverted" : unreverted(o.mergedAt, o.revert, o.revertCheckedAt);
      return { ...base, ...scan!, outcome, pr_state: o.state, source: "pr_outcomes", override: null };
    }
    if (p?.state === "merged" || p?.state === "open" || p?.state === "closed") {
      const outcome: LedgerOutcome = p.state === "open" ? "open" : p.state === "closed" ? "closed_unmerged" : unreverted(p.mergedAt, null, null);
      return { ...base, ...none, outcome, pr_state: p.state, merged_at: p.mergedAt, checked_at: p.checkedAt, source: "pr_state" };
    }
    return { ...base, ...none, outcome: "pr_unknown" };
  });
}

/** The accuracy block of GET /v1/stats/outcomes: overall and per repository, each split by label. */
export function accuracyReport(db: Db, since: string | null, repo: string | null, now: number = Date.now(), minAgeDays: number = ledgerMinAgeDays(), view?: View) {
  const rows = ledgerRows(db, since, repo, now, minAgeDays, view);
  const repos = new Map<string, LedgerRow[]>();
  for (const r of rows) (repos.get(r.repo) ?? repos.set(r.repo, []).get(r.repo)!).push(r);
  const mine = view ? new Set(rows.map((r) => r.pr_key)) : null; // how fresh the caller's own pull requests are, not everybody's
  const fresh = db.select({ n: prOutcomes.prUrl, t: prOutcomes.checkedAt, s: prOutcomes.state }).from(prOutcomes).all().filter((x) => mine === null || mine.has(prKeyOf(x.n)?.key ?? null));
  const ctx = { minAgeDays, lastChecked: fresh.filter((x) => x.s !== null).map((x) => x.t).sort().pop() ?? null }; // an owner override alone is no check of GitHub
  return {
    min_sample: LEDGER_MIN_SAMPLE, min_age_days: minAgeDays, changes: new Set(rows.map((r) => r.change_id)).size, rows: rows.length, by_label: byLabel(rows, ctx),
    by_repo: Object.fromEntries([...repos.keys()].sort().map((k) => [k, byLabel(repos.get(k)!, ctx)])),
    refresh: { pr_outcomes_rows: fresh.length, last_checked_at: ctx.lastChecked },
    definitions: ledgerDefinitions(minAgeDays),
  };
}
/** Never fails the route it is added to (lesson 2): an unreadable ledger is one stderr line and an error field. */
function safeAccuracy(db: Db, since: string | null, repo: string | null, view?: View) {
  try { return accuracyReport(db, since, repo, undefined, undefined, view); } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try { process.stderr.write(`loki-control: accuracy ledger not computed: ${msg}\n`); } catch { /* nothing more */ }
    return { error: `accuracy ledger unavailable: ${msg.slice(0, 200)}` };
  }
}

const badSince = (s: string): boolean => !/^\d{4}-\d{2}-\d{2}/.test(s) || Number.isNaN(Date.parse(s));

/** HUB FILTERS R2: a view's row filter from its query: repo (case-insensitive owner/name), and runner, actor and model through runs.ts runFilterSql (the
 *  rule the run and work lists use), read once as a key set. Keeps every row when none is set. view: what the caller may read (auth.ts askedView; the owner's
 *  is everything). since stays with each route (its own parse). */
export function viewFilter(db: Db, q: (k: string) => string | undefined, view?: View): (r: { sourceId: string; runId: string; originRepo: string | null; orgId: string | null }) => boolean {
  const repo = (q("repo") ?? "").trim().toLowerCase(), f = runFilterQuery({ runner: q("runner"), actor: q("actor"), model: q("model") }), keys = runKeysMatching(db, f);
  return (r) => (!view || covers(view, r.orgId, r.originRepo)) && (!repo || (r.originRepo ?? "").toLowerCase() === repo) && (!keys || keys.has(`${r.sourceId}\0${r.runId}`));
}
// Typed by the two fields it reads (not RouteCtx) so `loki stats --outcomes` can import this file without type-checking the whole route registry.
export function mount(ctx: { app: Hono; db: Db } | RouteCtx): void {
  ctx.app.get("/v1/stats", (c) => {
    const since = c.req.query("since") ?? null;
    if (since !== null && badSince(since)) return c.json({ error: "since must be an ISO date or timestamp" }, 400);
    const asked = askedView(c, ctx.db); // #991: a person of an organisation counts its runs, and of those the repositories they are held to
    if (asked instanceof Response) return asked;
    // a goal stands for its parts only where nothing picks runs, as on Work
    const goals = "act" in ctx && !asked.view && !["since", "repo", "runner", "actor", "model"].some((k) => c.req.query(k)) ? goalsSeenBy(ctx, c) : [];
    return c.json(computeStats(ctx.db, since === null ? null : new Date(since).toISOString(), viewFilter(ctx.db, (k) => c.req.query(k), asked.view), goals));
  });
  ctx.app.get("/v1/stats/outcomes", (c) => {
    const since = c.req.query("since") ?? null, repo = c.req.query("repo") ?? null;
    if (since !== null && badSince(since)) return c.json({ error: "since must be an ISO date or timestamp" }, 400);
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const iso = since === null ? null : new Date(since).toISOString();
    const keep = viewFilter(ctx.db, (k) => (k === "repo" ? undefined : c.req.query(k)), asked.view); // HUB FILTERS R2: runner, person and model; repo keeps its own exact rule below
    const rows = ctx.db.select().from(runs).all().filter((r) => (!iso || (r.startedAt !== null && r.startedAt >= iso)) && (repo === null || (r.originRepo ?? "(unknown)") === repo) && keep(r));
    return c.json({ since: iso, repo, ...outcomesReport(labelVersions(ctx.db, rows)), accuracy: safeAccuracy(ctx.db, iso, repo, asked.view) });
  });
  // D3: an owner correction of one pull request's revert outcome (`loki outcomes override`). Owner only (ROUTE_SCOPES "machine"), JSON only, a
  // browser Origin must match the host. Recorded on the row with who, when and why, audited, and shown as an override; "clear" removes it.
  ctx.app.post("/v1/stats/accuracy/override", async (c) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 400);
    const origin = c.req.header("origin");
    if (origin !== undefined) {
      let oh = "";
      try { oh = new URL(origin).host.toLowerCase(); } catch { /* refused below */ }
      if (!oh || oh !== (c.req.header("host") ?? "").toLowerCase()) return c.json({ error: "origin not allowed" }, 403);
    }
    const text = await c.req.text();
    if (text.length > 4000) return c.json({ error: "body too large" }, 413);
    let b: { pr_url?: unknown; outcome?: unknown; reason?: unknown; by?: unknown };
    try { b = JSON.parse(text) as typeof b; } catch { return c.json({ error: "invalid JSON" }, 400); }
    const k = typeof b?.pr_url === "string" ? prKeyOf(b.pr_url) : null;
    if (!k) return c.json({ error: "pr_url must be a GitHub pull request URL" }, 400);
    if (b.outcome !== "reverted" && b.outcome !== "not_reverted" && b.outcome !== "clear") return c.json({ error: "outcome must be reverted, not_reverted or clear" }, 400);
    // E4: a reason typed on two lines is one reason: line breaks and tabs become spaces before the check (it is stored as data, never run)
    if (typeof b.reason === "string") b.reason = b.reason.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
    if (typeof b.reason !== "string" || !/^[^\u0000-\u001f\u007f]{1,300}$/.test(b.reason)) return c.json({ error: "reason must be 1 to 300 printable characters" }, 400);
    if (b.by !== undefined && (typeof b.by !== "string" || !/^[A-Za-z0-9._@-]{1,64}$/.test(b.by))) return c.json({ error: "by must be 1 to 64 of A-Z a-z 0-9 . _ @ -" }, 400);
    const at = new Date().toISOString(), who = `${actorLabel()}${b.by ? ` (${b.by})` : ""}`;
    const set = b.outcome === "clear" ? { override: null, overrideBy: null, overrideAt: null, overrideReason: null } : { override: b.outcome, overrideBy: who, overrideAt: at, overrideReason: b.reason };
    try {
      ctx.db.insert(prOutcomes).values({ prUrl: k.url, repo: k.repo, checkedAt: at, ...set }).onConflictDoUpdate({ target: prOutcomes.prUrl, set }).run();
    } catch (err) { return c.json({ error: `accuracy ledger unavailable: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}` }, 503); }
    audit(ctx.db, { actor: who, kind: "accuracy.override", target: k.url, result: "ok", detail: JSON.stringify({ outcome: b.outcome, reason: b.reason }) });
    return c.json({ pr_url: k.url, pr_key: k.key, outcome: b.outcome, by: who, at, reason: b.reason });
  });
  // D3: the per-Change rows behind the accuracy block, of the caller's organisation, like /v1/stats/outcomes.
  ctx.app.get("/v1/stats/accuracy", (c) => {
    const since = c.req.query("since") ?? null, repo = c.req.query("repo") ?? null, label = c.req.query("label") ?? null;
    if (since !== null && badSince(since)) return c.json({ error: "since must be an ISO date or timestamp" }, 400);
    const lim = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? 200) || 200));
    const asked = askedView(c, ctx.db);
    if (asked instanceof Response) return asked;
    const iso = since === null ? null : new Date(since).toISOString();
    try {
      const rows = ledgerRows(ctx.db, iso, repo, undefined, undefined, asked.view).filter((r) => label === null || r.label === label)
        .sort((a, b) => (b.first_seen ?? "").localeCompare(a.first_seen ?? "") || a.change_id.localeCompare(b.change_id));
      return c.json({ since: iso, repo, label, min_sample: LEDGER_MIN_SAMPLE, min_age_days: ledgerMinAgeDays(), total: rows.length, changes: rows.slice(0, lim), definitions: ledgerDefinitions(ledgerMinAgeDays()) });
    } catch (err) {
      return c.json({ error: `accuracy ledger unavailable: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}` }, 503);
    }
  });
}
