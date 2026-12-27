// The one rule for "settled" and "kept: reviewed or checked, and still standing" (13.22.0). New file: the scorecard and the measure table import each other, so the rule
// both count by needs a leaf that imports nothing. Every reader (loki metrics, the Hub, the scorecard, the merge policy, the improvement loop) counts with these.
/** A merge counts as stayed once this many days have passed with no revert, rollback or incident. */
export const STAY_DAYS = 14;
/** The level row that is not narrowed to a kind of change. */
export const ALL_CHANGES = "all changes";
/** Under this many settled changes a share is not shown as a rate. */
export const KEPT_MIN = 10;
const DAY_MS = 86_400_000;
export interface OutcomeLike {
  state: string; merged_at: string | null; read_at: string; reverted: { sha: string } | false | null; after_deploy?: readonly unknown[];
  edit: { kind: string; commits: number | null; base_merges: number | null };
  verdict?: string | null; review?: { others: number } | null; later_fix?: { sha: string } | false | null; checks?: { passed: number; failed: number; pending: number } | null;
}
/** reviewed: by somebody else. checked: no such review, but VERIFIED with every host check green. not_read: the reviews are not known. */
export type Grade = "reviewed" | "checked" | "unreviewed" | "not_read";
export interface Settled { state: "open" | "draft" | "merged" | "closed" | null; stayed: boolean | null; edited: boolean | null; grade: Grade | null; fixed: boolean | null }
/** Did it stay: false when never merged or taken back, true when merged STAY_DAYS ago and read after that with no revert, null when too early or not read. */
export function stayedOf(o: OutcomeLike, now: number): boolean | null {
  if (o.state !== "merged") return false;
  if (o.reverted || o.after_deploy?.length) return false;
  if (o.reverted === null || !o.merged_at) return null;
  const merged = Date.parse(o.merged_at);
  return now - merged >= STAY_DAYS * DAY_MS && Date.parse(o.read_at) - merged >= STAY_DAYS * DAY_MS ? true : null;
}
/** null: not merged. */
export function gradeOf(o: OutcomeLike): Grade | null {
  if (o.state !== "merged") return null;
  if (!o.review) return "not_read";
  if (o.review.others >= 1) return "reviewed";
  const c = o.checks;
  return o.review.others === 0 && o.verdict === "VERIFIED" && c && c.failed === 0 && c.pending === 0 && c.passed >= 1 ? "checked" : "unreviewed";
}
/** edited: a person put a commit on it after Loki's that is not a merge of the base. null: the delivered commit is not known. */
export function settledOf(o: OutcomeLike, stayed: boolean | null): Settled {
  const state = o.state === "open" || o.state === "draft" || o.state === "merged" || o.state === "closed" ? o.state : null;
  const edited = o.edit.kind === "as-delivered" ? false : o.edit.kind === "edited" ? (o.edit.commits ?? 1) > (o.edit.base_merges ?? 0) : null;
  const fixed = o.later_fix === false ? false : o.later_fix ? true : null;
  return { state, stayed, edited, grade: gradeOf(o), fixed };
}
export const isSettled = (x: Settled): boolean => x.state === "closed" || (x.state === "merged" && x.stayed !== null);
export const kept = (x: Settled): boolean => x.state === "merged" && x.stayed === true && x.edited === false && x.fixed === false && (x.grade === "reviewed" || x.grade === "checked");
export const takenBack = (x: Settled): boolean => x.state === "merged" && x.stayed === false;
export type Result = "open" | "closed" | "taken_back" | "repaired" | "merged_unreviewed" | "merged_not_read" | "too_early" | "merged_edited" | "kept";
/** The one result of a change, first match in this order. */
export function resultOf(x: Settled): Result {
  if (x.state !== "merged") return x.state === "closed" ? "closed" : "open";
  if (takenBack(x)) return "taken_back";
  if (x.fixed === true) return "repaired";
  if (x.grade === "unreviewed") return "merged_unreviewed";
  if (x.grade === "not_read" || x.grade === null) return "merged_not_read";
  if (x.stayed === null) return "too_early";
  if (x.edited === true) return "merged_edited";
  return kept(x) ? "kept" : "merged_not_read"; // the edit or a later fix was not read
}
export const RESULT_SAY: Readonly<Record<Result, string>> = {
  open: "open", closed: "closed without a merge", taken_back: "taken back", repaired: "merged, repaired later on the same lines",
  merged_unreviewed: "merged, not reviewed", merged_not_read: "merged, reviews not read", too_early: "merged, too early to say",
  merged_edited: "merged after a person's edit", kept: "kept: reviewed or checked, and still standing",
};
export function keptText(n: number, settled: number): string {
  if (settled === 0) return "Not enough yet: no change has settled";
  if (settled < KEPT_MIN) return `Not enough yet: ${n} of ${settled} settled (${KEPT_MIN} are needed)`;
  return `${n} of ${settled} (${Math.round((n / settled) * 100)}%)`;
}
/** null: nothing kept, or the money of the settled changes is not fully known. */
export const costPerKept = (usdOfSettled: number | null, n: number): number | null => (usdOfSettled === null || n === 0 ? null : Math.round((usdOfSettled / n) * 100) / 100);
