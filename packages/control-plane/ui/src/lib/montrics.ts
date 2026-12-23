// The fetches of "Where does the time go?" and the target on Montrics (server routes/montrics.ts and routes/targets.ts). The browser prints these as sent.
import { get, sendJson } from "../api";

export type StageKey = "asked_to_start" | "plan" | "build" | "check" | "review" | "seal" | "finished_to_merged" | "merged_to_live";
export interface StageRow { key: StageKey; name: string; whose: "Loki" | "people"; median_ms: number | null; slow_ms: number | null; n: number; share_pct: number | null; text: string; longest: boolean; do: { say: string; href: string } | null; note: string | null }
export interface StagesAnswer { rows: StageRow[]; say: string; pieces: number; full_suite_ms: number | null }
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
