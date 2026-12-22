// The one rule for "settled" and "merged as delivered and still standing" (13.22.0). New file: the scorecard and the measure table import each other, so the rule
// both count by needs a leaf that imports nothing. Every reader (loki metrics, the Hub, the scorecard, the merge policy, the improvement loop) counts with these.
/** A merge counts as stayed once this many days have passed with no revert, rollback or incident. */
export const STAY_DAYS = 14;
/** Under this many settled changes a share is not shown as a rate. */
export const KEPT_MIN = 10;
const DAY_MS = 86_400_000;
export interface OutcomeLike { state: string; merged_at: string | null; read_at: string; reverted: { sha: string } | false | null; after_deploy?: readonly unknown[]; edit: { kind: string; commits: number | null; base_merges: number | null } }
export interface Settled { state: "open" | "draft" | "merged" | "closed" | null; stayed: boolean | null; edited: boolean | null }
/** Did it stay: false when never merged or taken back, true when merged STAY_DAYS ago and read after that with no revert, null when too early or not read. */
export function stayedOf(o: OutcomeLike, now: number): boolean | null {
  if (o.state !== "merged") return false;
  if (o.reverted || o.after_deploy?.length) return false;
  if (o.reverted === null || !o.merged_at) return null;
  const merged = Date.parse(o.merged_at);
  return now - merged >= STAY_DAYS * DAY_MS && Date.parse(o.read_at) - merged >= STAY_DAYS * DAY_MS ? true : null;
}
/** edited: a person put a commit on it after Loki's that is not a merge of the base. null: the delivered commit is not known. */
export function settledOf(o: OutcomeLike, stayed: boolean | null): Settled {
  const state = o.state === "open" || o.state === "draft" || o.state === "merged" || o.state === "closed" ? o.state : null;
  const edited = o.edit.kind === "as-delivered" ? false : o.edit.kind === "edited" ? (o.edit.commits ?? 1) > (o.edit.base_merges ?? 0) : null;
  return { state, stayed, edited };
}
export const isSettled = (x: Settled): boolean => x.state === "closed" || (x.state === "merged" && x.stayed !== null);
export const keptAsDelivered = (x: Settled): boolean => x.state === "merged" && x.stayed === true && x.edited === false;
export const takenBack = (x: Settled): boolean => x.state === "merged" && x.stayed === false;
export function keptText(kept: number, settled: number): string {
  if (settled === 0) return "Not enough yet: no change has settled";
  if (settled < KEPT_MIN) return `Not enough yet: ${kept} of ${settled} settled (${KEPT_MIN} are needed)`;
  return `${kept} of ${settled} (${Math.round((kept / settled) * 100)}%)`;
}
/** null: nothing kept, or the money of the settled changes is not fully known. */
export const costPerKept = (usdOfSettled: number | null, kept: number): number | null => (usdOfSettled === null || kept === 0 ? null : Math.round((usdOfSettled / kept) * 100) / 100);
