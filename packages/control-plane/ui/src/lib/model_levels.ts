// The level table's answer and its one call. New file: no lib module owns model levels.
import { hubGet } from "./pages";

export interface LevelsAnswer { rows: { model: string; kind: string; settled: number; kept: number; kept_text: string; cost_per_kept: string; enough: boolean; would_choose: boolean; because: string | null }[]; note: string; say: string }

export const getLevels = (): Promise<LevelsAnswer> => hubGet<LevelsAnswer>("/v1/montrics/levels");
