// Pure helpers for the Hub pages (Repo, Runners, Spend, Get started, What is real today): label colours, totals from GET /v1/work, the first-run
// step states and the release's live, preview and not built list (read from the CLI's evidence registry, the one import from loki-ts). New file: model.ts owns one run's words; these read the Hub contract's shapes.
// Only hubGet fetches; everything else is pure, so each page's numbers can be checked from fixed inputs.
import { authToken, failIfNotOk, type WorkItem, type WorkResponse, type WorkResults } from "../api";
import { labelWord } from "./model";
import { EVIDENCE_WORD, EXPERIMENTAL_HEADING, FEATURES, type EvidenceClass, type FeatureSpec, type FeatureState } from "../../../../../loki-ts/src/cli/registry";

/** GET a route api.ts has no function for (doctor, fleet summary), with the same token header and the same error sentences api.ts uses. */
export async function hubGet<T>(path: string): Promise<T> {
  const t = authToken();
  const res = await fetch(`${(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}${path}`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  await failIfNotOk(res);
  return (await res.json()) as T;
}
export interface DoctorCheck { name: string; status: "pass" | "warn" | "fail"; detail: string }

export interface CheckLike { kind: string | null; conclusion: string | null; title?: string }
/** A check that says a test fails: the red ones, which the sidebar counts. Their words and chips are in STATES (components/Checks.tsx). A check from before
 *  kinds were written is read from its title, because Loki 11.247 and 11.248 wrote "failure" for every Not proven. */
export const isRedCheck = (c: CheckLike | null): boolean => !!c && (c.kind ? c.kind === "FAILED" : /^Not proven: a test fails/.test(c.title?.trim() ?? ""));

/** The one chip rule: the class for a run's display label (VERIFIED, TESTED, NOT PROVEN, FAILED, TAMPERED, RUNNING, ...) and for a check's kind,
 *  so a colour means the same on every page. Colour only: nothing gates on it. */
export function labelClass(label: string | null | undefined): string {
  if (/^EDITED RECORD$/i.test(String(label ?? "").trim())) return "chip warn"; // the second chip of a record that does not hold (Odd.record), never a result label
  if (/^NOT SIGNED$/i.test(String(label ?? "").trim())) return "chip bad";
  if (/^NO[ _]PROOF$/i.test(String(label ?? "").trim())) return "chip idle"; // a check's kind (Checks.tsx STATES), not a run's label: nothing ran, so nothing is claimed
  const w = labelWord(label);
  if (w === "RUNNING") return "chip run";
  if (w === "VERIFIED" || w === "ALREADY DONE") return "chip ok";
  if (w === "TESTED") return "chip c-rev";
  if (w === "NOT PROVEN" || w === "NEEDS ANSWER" || w === "STOPPED") return "chip warn";
  if (w === "FAILED") return "chip bad";
  return "chip idle";
}
/** The words on a chip: one of the four labels through the one display mapper (lib/model.ts labelWord), RUNNING, or "no label". */
export const labelText = (label: string | null | undefined): string => labelWord(label) || "NO LABEL";

export const usd = (n: number): string => `$${n.toFixed(2)}`;
/** The caption under Pieces of work: only the counts that are not zero, as the server counted them. */
export function piecesCaption(w: Pick<WorkResponse, "counts" | "results">): string {
  const v = w.results?.verified ?? 0, c = w.counts;
  return [`${v} verified`, c.needs ? `${c.needs} ${c.needs === 1 ? "needs" : "need"} you` : "", c.running ? `${c.running} running` : ""].filter(Boolean).join(", ");
}
/** Spent, and its caption: work with no full price is counted apart, never as $0. */
export const spentText = (r: WorkResults | undefined): string => (!r ? "..." : r.pieces > r.unpriced ? usd(r.spend_usd) : "not measured");
export const spentCaption = (r: WorkResults | undefined): string => (!r || r.pieces === 0 ? "" : r.unpriced ? `${r.pieces - r.unpriced} of ${r.pieces} pieces of work priced, the rest left out` : "every attempt priced");
/** Everything spent on finished work divided by the pieces that were verified, so failed work counts against it; "not measured" when none is both verified and priced. */
export const perVerifiedText = (r: WorkResults | undefined): string => (!r ? "..." : r.cost_per_verified_usd === null ? "not measured" : usd(r.cost_per_verified_usd));
export const perVerifiedCaption = (r: WorkResults | undefined): string => (!r ? "" : r.verified === 0 ? "nothing verified yet" : r.cost_per_verified_n === 0 ? "no verified work is fully priced" : `all finished work, over the ${r.cost_per_verified_n} verified`);
/** A piece of work's money: its priced total, or "unpriced". */
export const workMoney = (w: Pick<WorkItem, "cost_usd_total">): string => (typeof w.cost_usd_total === "number" ? usd(w.cost_usd_total) : "unpriced");
/** The latest attempt's money. */
export const latestMoney = (w: Pick<WorkItem, "latest">): string => (typeof w.latest?.cost_usd === "number" ? usd(w.latest.cost_usd) : "unpriced");

/** The first-run steps' state from what the server knows. null: the server could not say (the step shows no tick and no claim). */
export interface StepFacts { doctor: { fail: number; warn: number; pass: number } | null; reporters: number | null; runs: number | null; finished: number | null }
export interface StepState { machine: boolean | null; connected: boolean | null; handedIn: boolean | null; decided: boolean | null }
export function stepStates(f: StepFacts): StepState {
  return {
    machine: f.doctor ? f.doctor.fail === 0 : null,
    connected: f.reporters !== null ? f.reporters > 0 : f.runs !== null ? f.runs > 0 : null,
    handedIn: f.runs !== null ? f.runs > 0 : null,
    decided: f.finished !== null ? f.finished > 0 : null,
  };
}

/** What each label means, in the order a person meets them (label definition version 1). Older receipts read through the one display mapper (lib/model.ts labelWord). */
export const GLOSSARY: [string, string][] = [
  ["VERIFIED", "Every promise is proven and nothing is open. The only label that says ready to merge."],
  ["TESTED", "Every line asked for has a check that passed. A short list of things still needs a person, such as an edited test."],
  ["NOT PROVEN", "Work is unfinished or unproven. The reason says what, for example how many acceptance lines are not met."],
  ["FAILED", "The change broke something, or Loki could not produce one."],
  ["NEEDS ANSWER", "Loki stopped on a question about the request. Answer it to let the run go on."],
  ["ALREADY DONE", "What was asked is already true on the target branch, so nothing was built."],
  ["STOPPED", "A person stopped the run. It did not fail."],
];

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
