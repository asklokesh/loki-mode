// The level table's answer and its one call. New file: no lib module owns model levels.
import { hubGet } from "./pages";

export interface LevelsAnswer { rows: { model: string; kind: string; settled: number; kept: number; kept_text: string; cost_per_kept: string; cost_per_kept_usd: number | null; enough: boolean; would_choose: boolean; because: string | null }[]; note: string; say: string }

export const getLevels = (): Promise<LevelsAnswer> => hubGet<LevelsAnswer>("/v1/montrics/levels");

/** Which model was picked for one run and why; choice null when nothing was picked. */
export interface ChoiceOf { choice: { model: string; chosen: boolean; from: string; because: string } | null; say: string }
export const getChoiceOf = (runId: string): Promise<ChoiceOf> => hubGet<ChoiceOf>(`/v1/choose/of?run=${encodeURIComponent(runId)}`);
