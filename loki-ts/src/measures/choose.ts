// Which model builds a piece of work: the one decider, for the run start and for the level table (compute.ts). New file: compute.ts counts and policy.ts
// holds what a person allows; neither owned the choice between them. Pure: rows in, one model and its reason out.
import { resolveClaudeModel } from "../util/claude_model.ts";
import type { LevelRow } from "./compute.ts";
import { KEPT_MIN } from "./kept.ts";

export interface ChooseIn { on: boolean; pinned: { model: string; by: "person" | "project" } | null; usual: string; runnable: readonly string[]; never: readonly string[]; repoRows: readonly LevelRow[]; orgRows: readonly LevelRow[] }
export interface Choice { model: string; chosen: boolean; from: "pin" | "repository" | "organization" | "usual" | "off"; because: string }

const PINNED_BY = { person: "a person named it", project: "the project's model policy names it" } as const;

/** Off gives the usual model; a pin always wins; else the cheapest model per kept change among those whose kept share is at least the usual model's in the
 *  same scope, on the repository's rows, then the organization's; else the usual. With no usual named (the level table) the floor is the largest share. */
export function chooseBuilder(i: ChooseIn): Choice {
  if (!i.on) return { model: i.usual, chosen: false, from: "off", because: "choosing a model is turned off" };
  if (i.pinned) return { model: i.pinned.model, chosen: false, from: "pin", because: PINNED_BY[i.pinned.by] };
  const runnable = new Set(i.runnable.map((m) => resolveClaudeModel(m)));
  const never = i.never.filter(Boolean).map((n) => n.toLowerCase());
  const barred = (m: string): boolean => never.some((n) => n.includes(m.toLowerCase()) || m.toLowerCase().includes(n));
  const usual = i.usual && resolveClaudeModel(i.usual);
  let why = `no model has ${KEPT_MIN} settled changes here yet, so the usual model is used`;
  for (const [from, rows] of [["repository", i.repoRows], ["organization", i.orgRows]] as const) {
    // the rows the floor is read from: the usual model's own (an alias and its id may be two rows, counted together), or every model when none is named
    const base = rows.filter((r) => (usual ? resolveClaudeModel(r.model) === usual : r.enough && !barred(r.model)));
    const settled = base.reduce((n, r) => n + r.settled, 0), kept = base.reduce((n, r) => n + r.kept, 0);
    if (usual ? settled < KEPT_MIN : base.length === 0) {
      if (rows.some((r) => r.enough)) why = `the usual model has fewer than ${KEPT_MIN} settled changes here to compare with, so it is used`;
      continue;
    }
    if (usual && kept > 0 && base.every((r) => r.cost_per_kept_usd === null)) { // nothing can be called cheaper than a cost nobody knows
      why = `what the usual model costs per kept change is not known in this ${from}, so it is used`;
      continue;
    }
    const floor: { kept: number; settled: number } = usual ? { kept, settled } : base.reduce((a, r) => (r.kept * a.settled > a.kept * r.settled ? r : a));
    const best = rows
      .filter((r) => r.enough && r.kept > 0 && r.cost_per_kept_usd !== null && runnable.has(resolveClaudeModel(r.model)) && !barred(r.model))
      .filter((r) => r.kept * floor.settled >= floor.kept * r.settled)
      .sort((a, b) => a.cost_per_kept_usd! - b.cost_per_kept_usd! || b.kept / b.settled - a.kept / a.settled || a.model.localeCompare(b.model))[0];
    const among = usual ? "that kept at least as large a share of their changes as the usual model" : "that kept the largest share of their changes";
    if (best) return { model: best.model, chosen: true, from, because: `it has the lowest cost per kept change (${best.cost_per_kept}) among models with a known cost ${among}, ${best.kept_text} held up in this ${from}` };
    // the narrower scope could compare and nothing passed: a wider one does not overrule it
    why = `no model with a known cost kept as large a share of its changes as the usual model in this ${from}, so the usual model is used`;
    break;
  }
  return { model: i.usual, chosen: false, from: "usual", because: why };
}

export const builtByLine = (c: Choice): string => `built by ${c.model} because ${c.because}`;
