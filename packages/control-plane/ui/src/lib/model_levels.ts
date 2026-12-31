// The level table's answers and their calls. New file: no lib module owns model levels.
import { hubGet } from "./pages";

export interface LevelsAnswer { rows: { model: string; kind: string; settled: number; kept: number; kept_text: string; cost_per_kept: string; cost_per_kept_usd: number | null; enough: boolean; would_choose: boolean; because: string | null }[]; note: string; say: string }

export const getLevels = (): Promise<LevelsAnswer> => hubGet<LevelsAnswer>("/v1/montrics/levels");

/** Accepted and held per model over the server's windows, oldest first; model null: not recorded. */
export interface Rate { n: number; of: number; rate: number | null; text: string }
export interface RateWindow { from: string; to: string; accepted: Rate; held: Rate }
export interface ModelRatesAnswer { window_days: number; only_your_repositories: boolean; say: string; models: { model: string | null; windows: RateWindow[] }[] }
export const getModelRates = (): Promise<ModelRatesAnswer> => hubGet<ModelRatesAnswer>("/v1/montrics/model-rates");

/** The newest window against the one before, in points of the percentages the server prints; "" unless both have a rate. Pure. */
export function rateChange(what: "accepted" | "held", windows: readonly RateWindow[]): string {
  const now = windows[windows.length - 1]?.[what].rate, before = windows[windows.length - 2]?.[what].rate;
  if (typeof now !== "number" || typeof before !== "number") return "";
  const d = Math.round(now * 100) - Math.round(before * 100);
  return d === 0 ? `${what}: the same as the window before` : `${what}: ${Math.abs(d)} point${Math.abs(d) === 1 ? "" : "s"} ${d < 0 ? "lower" : "higher"} than the window before`;
}

/** Which model was picked for one run and why; choice null when nothing was picked. */
export interface ChoiceOf { choice: { model: string; chosen: boolean; from: string; because: string } | null; say: string }
export const getChoiceOf = (runId: string): Promise<ChoiceOf> => hubGet<ChoiceOf>(`/v1/choose/of?run=${encodeURIComponent(runId)}`);
