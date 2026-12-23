// What is real today: the release's live, preview and not built list, for Real.tsx. New file: every page loads lib/pages.ts, and the command registry this reads is a fifth of the first script.
import { EVIDENCE_WORD, EXPERIMENTAL_HEADING, FEATURES, type EvidenceClass, type FeatureSpec, type FeatureState } from "../../../../../loki-ts/src/cli/registry";

export type RealState = FeatureState;
export interface RealRow { part: string; state: RealState; behind: string; evidence: EvidenceClass; basis: string }
const realRow = (f: FeatureSpec): RealRow => ({ part: f.part, state: f.state, behind: f.behind, evidence: f.evidence.cls, basis: f.evidence.basis });
/** The release as it is, read from the one evidence registry (loki-ts/src/cli/registry.ts FEATURES, #777): the Hub parts, then the
 *  documented features. Nothing here is hand-kept, so this page and `loki --help` cannot disagree about what is proven. */
export const REAL: RealRow[] = FEATURES.filter((f) => f.surface === "hub").map(realRow);
export const REAL_FEATURES: RealRow[] = FEATURES.filter((f) => f.surface === "feature").map(realRow);
export interface RealGroups { proven: RealRow[]; experimental: RealRow[]; notBuilt: RealRow[] }
/** Released rows with evidence beyond code, released rows with code only (shown under the Experimental heading), and not built. */
export function realGroups(rows: readonly RealRow[]): RealGroups {
  const released = rows.filter((r) => r.state !== "none");
  return {
    proven: released.filter((r) => r.evidence !== "code-only"),
    experimental: released.filter((r) => r.evidence === "code-only"),
    notBuilt: rows.filter((r) => r.state === "none"),
  };
}
export { EVIDENCE_WORD, EXPERIMENTAL_HEADING };
export const REAL_WORD: Record<RealState, string> = { live: "live", prev: "preview", none: "not built" };
