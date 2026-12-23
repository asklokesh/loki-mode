// The fetches of "Where does the time go?" and the target on Montrics (server routes/montrics.ts and routes/targets.ts). The browser prints these as sent.
import { get, sendJson } from "../api";
import type { StageRow as TimeRow, StagesAnswer as TimeAnswer } from "../../../../../loki-ts/src/measures/stages";

// Dollars beside the time, as GET /v1/montrics/stages sends them. A null is not measured, never zero.
export type BuildPartKey = "first_build" | "proof" | "hand_back" | "fix" | "other";
export interface BuildPart { key: BuildPartKey; name: string; usd: number | null; minutes: number | null; sessions: number; share_pct: number | null }
export type StageRow = TimeRow & { usd: number | null; usd_share_pct: number | null; /** only on the build row */ parts: BuildPart[] | null };
export type StagesAnswer = Omit<TimeAnswer, "rows"> & { rows: StageRow[]; usd_total: number | null; usd_not_delivered: number | null; /** runs per delivered piece */ tries: number | null; own_agents: { sessions: number; usd: number; other_sessions: number; other_usd: number } | null; money_say: string };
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
