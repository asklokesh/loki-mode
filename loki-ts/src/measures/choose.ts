// Which model builds a piece of work: the one decider, for the run start and for the level table (compute.ts). New file: compute.ts counts and policy.ts
// holds what a person allows; neither owned the choice between them. Pure: rows in, one model and its reason out.
import { resolveClaudeModel } from "../util/claude_model.ts";
import type { LevelRow } from "./compute.ts";
import { KEPT_MIN } from "./kept.ts";

export interface ChooseIn { on: boolean; pinned: { model: string; by: "person" | "project" } | null; usual: string; runnable: readonly string[]; never: readonly string[]; repoRows: readonly LevelRow[]; orgRows: readonly LevelRow[] }
export interface Choice { model: string; chosen: boolean; from: "pin" | "repository" | "organization" | "usual" | "off"; because: string }

const PINNED_BY = { person: "a person named it", project: "the project's model policy names it" } as const;

/** Off gives the usual model; a pin always wins; else the cheapest model per kept change the repository's rows support, then the organization's; else the usual. */
export function chooseBuilder(i: ChooseIn): Choice {
  if (!i.on) return { model: i.usual, chosen: false, from: "off", because: "choosing a model is turned off" };
  if (i.pinned) return { model: i.pinned.model, chosen: false, from: "pin", because: PINNED_BY[i.pinned.by] };
  const runnable = new Set(i.runnable.map((m) => resolveClaudeModel(m)));
  const never = i.never.filter(Boolean).map((n) => n.toLowerCase());
  const barred = (m: string): boolean => never.some((n) => n.includes(m.toLowerCase()) || m.toLowerCase().includes(n));
  for (const [from, rows] of [["repository", i.repoRows], ["organization", i.orgRows]] as const) {
    const best = rows
      .filter((r) => r.enough && r.kept > 0 && r.cost_per_kept_usd !== null && runnable.has(resolveClaudeModel(r.model)) && !barred(r.model))
      .sort((a, b) => a.cost_per_kept_usd! - b.cost_per_kept_usd! || b.kept / b.settled - a.kept / a.settled || a.model.localeCompare(b.model))[0];
    if (best) return { model: best.model, chosen: true, from, because: `it has the lowest cost per kept change (${best.cost_per_kept}), ${best.kept_text} held up in this ${from}` };
  }
  return { model: i.usual, chosen: false, from: "usual", because: `no model has ${KEPT_MIN} settled changes here yet, so the usual model is used` };
}

export const builtByLine = (c: Choice): string => `built by ${c.model} because ${c.because}`;
