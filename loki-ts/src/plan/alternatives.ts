// The approaches to a standard or deep goal: what the planner is asked for, what of its answer is kept, what a person reads and how their pick is recorded.
// New file: record.ts holds the record's shape and planner.ts the round; neither owns reading or choosing approaches.
import { usdText } from "../measures/compute.ts";
import { extractJson, oneLine } from "./orders.ts";
import type { PlanAlternative, ProgramRecord } from "./record.ts";

/** `cost_basis` is what the planner says its range rests on. A range without one is not kept. */
export type OfferedAlternative = PlanAlternative & { cost_basis?: string };

/** Static text for the planner's brief: it sits in the cache-stable prefix. */
export const ALTERNATIVES_ASK = `This goal also needs its approaches written down for a person to choose from. Add "alternatives" to the JSON object: two or more ways to reach the goal that really differ (in structure, in what changes, or in how it is rolled out), never one way worded twice. The first is the one your plans and orders follow. For each give "approach" (what is built and how), "risk" (what is most likely to go wrong with it), "preview" (what the person would see or get once it is built), "cost_usd" ({"low":<number>,"high":<number>} in US dollars for the whole goal, or null) and "cost_basis" (what that range rests on, for example recorded costs of earlier orders that you read). Give null unless you can name a basis: an unknown cost is a correct answer, a guessed one is not.`;
export const ALTERNATIVES_FORM = '"alternatives":[{"approach":"<what and how>","risk":"<what can go wrong>","preview":"<what the person gets>","cost_usd":null,"cost_basis":""}]';

/** The line added to a round's brief once a person has picked. */
export const chosenNote = (a: PlanAlternative): string =>
  `A person chose this approach, and the plans and orders follow it: ${a.id}: ${a.approach}. Its risk: ${a.risk}. What they expect to get: ${a.preview}. Do not offer other approaches.`;

const text = (v: unknown): string => (typeof v === "string" ? oneLine(v) : "");
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The approaches in the planner's reply, numbered by this code. Fewer than two different ones is not a choice: none are kept. */
export function alternativesOf(reply: string): OfferedAlternative[] {
  const raw = (extractJson(reply) as { alternatives?: unknown } | null | undefined)?.alternatives;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>(), out: OfferedAlternative[] = [];
  for (const x of raw as (Record<string, unknown> | null)[]) {
    const approach = text(x?.["approach"]), key = approach.toLowerCase();
    if (!approach || seen.has(key)) continue;
    seen.add(key);
    const c = x?.["cost_usd"] as { low?: unknown; high?: unknown } | null | undefined, basis = text(x?.["cost_basis"]);
    const cost = basis && amount(c?.low) && amount(c?.high) && c.low <= c.high ? { low: c.low, high: c.high } : null;
    out.push({ id: `A${out.length + 1}`, approach, cost_usd: cost, ...(cost ? { cost_basis: basis } : {}),
      risk: text(x?.["risk"]) || "not given", preview: text(x?.["preview"]) || "not given" });
  }
  return out.length >= 2 ? out : [];
}

/** The approaches as a person reads them with the plan. A light goal has none and shows nothing. */
export function alternativesText(rec: ProgramRecord): string[] {
  const list = (rec.alternatives ?? []) as OfferedAlternative[], picked = rec.alternative;
  // a record shown before approaches existed (no edge_rulings) keeps its text, so a plan held for review still matches
  if (!list.length) return rec.edge_rulings === undefined || !rec.plan || rec.plan.depth.level === "light" ? [] : ["## Approaches", "not given", ""];
  return [
    "## Approaches",
    ...list.map((a) => `- ${a.id}: ${a.approach}. Cost: ${a.cost_usd ? `planner's estimate ${usdText(a.cost_usd.low)} to ${usdText(a.cost_usd.high)}${a.cost_basis ? ` (basis: ${a.cost_basis})` : ""}` : "unknown"}. Risk: ${a.risk}. Preview: ${a.preview}`),
    picked ? `Chosen: ${picked.id}, by ${picked.by} at ${picked.at}. The plan follows it.` : `No approach has been chosen. The plan follows ${list[0]!.id}. To choose: pick <id>.`,
    "",
  ];
}

/** "pick A2" as a person writes it; null for anything else. */
export function pickOf(line: string): string | null {
  return /^pick\s+(A\d+)\W*$/i.exec(oneLine(line))?.[1]?.toUpperCase() ?? null;
}

/** Records a person's pick. `replan`: the current plan follows another approach, so it has to be made again. Nothing is recorded once an order has run. */
export function recordPick(rec: ProgramRecord, id: string, by: string, at: string): { say: string; replan: boolean } {
  const list = rec.alternatives ?? [];
  if (!list.some((a) => a.id === id)) return { say: `${id} is not an approach offered for this goal; nothing was chosen`, replan: false };
  if (rec.waves.some((w) => Object.values(w.parts).some((x) => x.attempt || x.state === "started" || x.state === "done")))
    return { say: `the build has started, so ${id} was not recorded as the choice; write what should change as a direction instead`, replan: false };
  const follows = rec.alternative?.id ?? list[0]!.id;
  rec.alternative = { id, at, by };
  return { say: `approach ${id} chosen`, replan: id !== follows };
}
