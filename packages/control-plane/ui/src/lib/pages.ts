// Pure helpers for the Hub pages (Repo, Runners, Spend, Get started, What is real today): label colours, totals from GET /v1/work, the first-run
// step states and the release's live, preview and not built list (read from the CLI's evidence registry, the one import from loki-ts). New file: model.ts owns one run's words; these read the Hub contract's shapes.
// Only hubGet fetches; everything else is pure, so each page's numbers can be checked from fixed inputs.
import { authToken, failIfNotOk, type WorkItem } from "../api";
import { EVIDENCE_WORD, EXPERIMENTAL_HEADING, FEATURES, type EvidenceClass, type FeatureSpec, type FeatureState } from "../../../../../loki-ts/src/cli/registry";

/** GET a route api.ts has no function for (doctor, fleet summary), with the same token header and the same error sentences api.ts uses. */
export async function hubGet<T>(path: string): Promise<T> {
  const t = authToken();
  const res = await fetch(`${(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}${path}`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  await failIfNotOk(res);
  return (await res.json()) as T;
}
export interface DoctorCheck { name: string; status: "pass" | "warn" | "fail"; detail: string }

/** The kinds a "Loki verify" check carries (its external_id, loki-verify/1 <KIND>) and the word a person reads on its chip. QUEUE is a merge queue's
 *  own run and OTHER_COMMIT a result for an earlier push: neither says anything about the pull request, so both stay grey. */
export const CHECK_WORD: Readonly<Record<string, string>> = { VERIFIED: "Verified", TESTED: "Tested", FAILED: "A test fails", NOT_PROVEN: "Not proven", NO_PROOF: "Nothing to run", BLOCKED: "Blocked", QUEUE: "In the merge queue", OTHER_COMMIT: "No result for this commit" };
export interface CheckLike { kind: string | null; conclusion: string | null }
/** A check that says a test fails: the red ones, which the sidebar counts and the checks page puts first. */
export const isRedCheck = (c: CheckLike | null): boolean => !!c && (c.kind ? c.kind === "FAILED" : c.conclusion === "failure");
/** One check's chip, class and word. A check from before kinds were written has only its conclusion, which cannot tell Verified from Tested apart from
 *  success; no check at all is grey. */
export function checkChip(c: CheckLike | null): { cls: string; word: string } {
  if (!c) return { cls: labelClass("NO CHECK"), word: "No check yet" };
  const kind = c.kind && CHECK_WORD[c.kind] ? c.kind : c.conclusion === "success" ? "VERIFIED" : c.conclusion === "failure" ? "FAILED" : "";
  return kind ? { cls: labelClass(kind), word: CHECK_WORD[kind]! } : { cls: labelClass("NOT_PROVEN"), word: "Not proven" };
}

/** The one chip rule: the class for a run's display label (VERIFIED, READY FOR REVIEW, PARTIAL, FAILED, TAMPERED, RUNNING, ...) and for a check's kind,
 *  so a colour means the same on every page. Colour only: nothing gates on it. */
export function labelClass(label: string | null | undefined): string {
  const v = String(label ?? "").toUpperCase().replace(/_/g, " ").trim();
  if (v === "RUNNING") return "chip run";
  if (v === "VERIFIED" || v.startsWith("ALREADY")) return "chip ok";
  if (v.startsWith("READY FOR REVIEW") || v === "TESTED") return "chip c-rev";
  if (/^(PARTIAL|SPEC CONFLICT|UNVERIFIED|NOT PROVEN|BLOCKED)/.test(v) || v.includes("NOT CHECKED") || v.includes("UNATTESTED")) return "chip warn";
  if (/^(FAILED|TAMPERED)/.test(v)) return "chip bad";
  return "chip idle";
}
/** The words on a chip: the label as the server sent it, upper case, underscores as spaces. */
export const labelText = (label: string | null | undefined): string => String(label ?? "no label").toUpperCase().replace(/_/g, " ");

export const usd = (n: number): string => `$${n.toFixed(2)}`;
const isVerified = (w: Pick<WorkItem, "label">): boolean => String(w.label).toUpperCase().replace(/_/g, " ").trim() === "VERIFIED";
const isReview = (w: Pick<WorkItem, "label">): boolean => String(w.label).toUpperCase().startsWith("READY FOR REVIEW");

export interface WorkTotals {
  pieces: number; runs: number; verified: number; review: number; needs: number; running: number;
  /** Sum of the priced pieces; null when no piece has a price. */
  spend: number | null; unpriced: number;
  /** Spend divided by verified pieces; null unless at least one piece is verified and some spend is priced. */
  perVerified: number | null;
}
/** Totals for a set of pieces of work. A piece with no price is counted apart, never as $0. */
export function workTotals(work: readonly Pick<WorkItem, "label" | "bucket" | "attempts" | "cost_usd_total">[]): WorkTotals {
  let runs = 0, verified = 0, review = 0, needs = 0, running = 0, spend = 0, priced = 0, unpriced = 0;
  for (const w of work) {
    runs += Number.isFinite(w.attempts) ? w.attempts : 0;
    if (isVerified(w)) verified++;
    if (isReview(w)) review++;
    if (w.bucket === "needs" && !isReview(w)) needs++;
    if (w.bucket === "running") running++;
    if (typeof w.cost_usd_total === "number" && Number.isFinite(w.cost_usd_total)) { spend += w.cost_usd_total; priced++; } else unpriced++;
  }
  const s = priced > 0 ? spend : null;
  return { pieces: work.length, runs, verified, review, needs, running, spend: s, unpriced, perVerified: verified > 0 && s !== null ? s / verified : null };
}
/** The caption under Pieces of work: only the counts that are not zero. */
export function piecesCaption(t: WorkTotals): string {
  const parts = [`${t.verified} verified`, t.review ? `${t.review} ready for review` : "", t.needs ? `${t.needs} need work` : "", t.running ? `${t.running} running` : ""].filter(Boolean);
  return parts.join(", ");
}
/** The caption under Spent: cost per verified change only when something is verified, and the unpriced pieces named. */
export function spentCaption(t: WorkTotals): string {
  const head = t.perVerified !== null ? `${usd(t.perVerified)} per verified change` : t.verified === 0 ? "nothing verified yet" : "no priced spend";
  return t.unpriced ? `${head}; ${t.unpriced} piece${t.unpriced === 1 ? "" : "s"} not priced` : head;
}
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

/** What each label means, in the order a person meets them. */
export const GLOSSARY: [string, string][] = [
  ["VERIFIED", "Every promise is proven and nothing is open. The only label that says ready to merge."],
  ["READY FOR REVIEW", "The work is done and proven. A short list of things needs a person, such as an edited test."],
  ["PARTIAL", "Work is unfinished or unproven. The reason says what, for example how many acceptance lines are not met."],
  ["FAILED", "The change broke something, or Loki could not produce one."],
  ["SPEC_CONFLICT", "Loki stopped on a question about the request. Answer it to let the run go on."],
  ["ALREADY_SATISFIED", "What was asked is already true on the target branch, so nothing was built."],
  ["TAMPERED", "The run's files no longer match its signed receipt. Nothing it says can be trusted."],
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
