// The fetches of "Where does the time go?" and the target on Montrics (server routes/montrics.ts and routes/targets.ts). The browser prints these as sent.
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

/** The sentence beside a number that moved; server/routes/stats.ts holds the same text (that module cannot be loaded in a browser). */
export function ruleSay(rule: LabelRule): string {
  const from = rule.since ? `, a rule since ${rule.since}` : "";
  return `A run with an open reviewer finding, or without a check that stands, no longer counts as verified${from}. ${rule.lowered === 1 ? "1 earlier run reads" : `${rule.lowered} earlier runs read`} lower because of it.`;
}
