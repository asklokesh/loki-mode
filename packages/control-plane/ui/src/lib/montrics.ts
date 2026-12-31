// The fetches of "Where does the time go?" and the target on Montrics (server routes/montrics.ts and routes/targets.ts). The browser prints these as sent.
import type { MontricsPage, RunRef } from "../api";
import { get, sendJson, type LabelRule } from "../api";
import type { StagesAnswer } from "../../../../../loki-ts/src/measures/stages";

export type { BuildPart, BuildPartKey, StageRow, StagesAnswer } from "../../../../../loki-ts/src/measures/stages";
export type Speed = "time_to_delivered" | "opened_to_live";
export interface TargetNumbers { ms: number | null; n: number; back: number; settled: number; text: string }
export interface TargetView { set: boolean; speed: Speed; goal_ms: number | null; goal_text: string; base: TargetNumbers; now: TargetNumbers; day: number; days: 30; verdict: "none" | "too_early" | "met_held" | "met_worse" | "missed_held" | "missed_worse" | "not_measured"; say: string; by: string | null; at: string | null; can: { set: boolean } }

export const getStages = (q: Record<string, string>): Promise<StagesAnswer> => {
  const sp = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
  return get<StagesAnswer>(`/v1/montrics/stages${sp ? `?${sp}` : ""}`);
};
export const getTarget = (): Promise<TargetView> => get<TargetView>("/v1/montrics/target");
export const setTarget = (speed: Speed, goal_ms: number): Promise<unknown> => sendJson("PUT", "/v1/montrics/target", { speed, goal_ms });
export const removeTarget = (): Promise<unknown> => sendJson("DELETE", "/v1/montrics/target", {});

/** Cost per accepted change over named windows against the organisation's limit (routes/targets.ts; the windows are drift_facts.ts CostWindow). */
export interface CostWindow { from: string; to: string; accepted: number; per_accepted_usd: number | null; at_least_usd: number | null; missing: number; over: boolean | null; say: string }
export interface CostAnswer { available: boolean; limit_usd: number | null; say: string; only_your_repositories: boolean; windows: CostWindow[]; can: { set: boolean } }
export const getCostLimit = (): Promise<CostAnswer> => get<CostAnswer>("/v1/montrics/cost-limit");
export const setCostLimit = (usd: number): Promise<CostAnswer> => sendJson<CostAnswer>("PUT", "/v1/montrics/cost-limit", { usd });
export const removeCostLimit = (): Promise<CostAnswer> => sendJson<CostAnswer>("DELETE", "/v1/montrics/cost-limit", {});

/** The sentence beside a number that moved; server/routes/stats.ts holds the same text (that module cannot be loaded in a browser). */
export function ruleSay(rule: LabelRule): string {
  const from = rule.since ? `, a rule since ${rule.since}` : "";
  return `A run with an open reviewer finding, or without a check that stands, no longer counts as verified${from}. ${rule.lowered === 1 ? "1 earlier run reads" : `${rule.lowered} earlier runs read`} lower because of it.`;
}

// The decision figures and the version comparison of GET /v1/montrics (routes/montrics.ts judged and compared), beside what api.ts types of them.

/** absent upper_95: an older server; null: no sample, so no bound. */
export interface DecisionFigure { n: number; of: number; upper_95?: number | null }
export interface DecisionScope { from: string; to: string; tz: "UTC"; org: string | null; team: string | null; repo: string | null; goal: string | null; model: string | null; person: string | null; organisations: string[] | null; repositories: string[] | null; not_applied: string[]; sample: string; undecided: string }
export interface ComparedPair { title: string; a: RunRef & { label: string }; b: RunRef & { label: string } }
type Outside = NonNullable<MontricsPage["outside"]>;
type Compare = NonNullable<MontricsPage["compare"]>;
export type OutsideRead = Outside & {
  definitions: Partial<Record<"wrong_approvals" | "wrong_holds_of_correct", { name: string; rule: string }>>;
  decisions?: { wrong_approvals: DecisionFigure; wrong_holds: DecisionFigure; undecided: number; scope?: DecisionScope };
};
export type CompareRead = Compare & { missing?: { title: string; lacks: "a" | "b"; run: RunRef & { label: string } }[]; shrunk?: (ComparedPair & { lost: string[] })[]; checks_unknown?: ComparedPair[]; improved?: boolean; refused?: string[]; rule?: string };

/** No sample is not known, never zero; a server without the bound gives the counts alone. */
export const figureSay = (x: DecisionFigure): string => x.of === 0 ? "not known, no sample"
  : `${x.n} of ${x.of}${x.upper_95 == null ? "" : `, at most ${(x.upper_95 * 100).toFixed(1)}% (one-sided 95% bound)`}`;

/** null: an older server, which judges no improvement. "improved" is never said while a list of missing, shrunk or unknown checks has a row. */
export function improvedSay(c: CompareRead): string | null {
  if (c.improved === undefined) return null;
  const listed = [c.missing?.length ? "work is missing a finished run of one version" : "", c.shrunk?.length ? "runs executed fewer checks" : "", c.checks_unknown?.length ? "check lists are not recorded" : ""].filter(Boolean);
  if (c.improved && !listed.length) return `Loki ${c.b} improved on ${c.a} over this work.`;
  const why = c.refused?.length ? c.refused : listed;
  return why.length ? `Not shown as improved: ${why.join("; ")}.` : "Not shown as improved.";
}

/** The export of the decision figures, asked over the scope they were counted in. */
export function decisionsCsvPath(s: DecisionScope): string {
  const q = new URLSearchParams({ of: "decisions", from: s.from, to: s.to });
  for (const k of ["org", "team", "repo", "goal", "model", "person"] as const) { const v = s[k]; if (v !== null && v !== undefined) q.set(k, v); }
  return `/v1/montrics.csv?${q}`;
}

/** What the figures were counted over, in one line. */
export function scopeSay(s: DecisionScope): string {
  const narrowed = (["org", "team", "repo", "goal", "model", "person"] as const).map((k) => (s[k] == null ? "" : `, ${k} ${s[k]}`)).join("");
  const held = s.repositories ? `, held to ${s.repositories.join(", ") || "no repository"}` : "";
  const off = s.not_applied?.length ? ` The ${s.not_applied.join(" and ")} filter does not narrow these.` : "";
  return `Counted over ${s.sample}, ${s.from} to ${s.to} UTC${narrowed}${held}.${off}`;
}
