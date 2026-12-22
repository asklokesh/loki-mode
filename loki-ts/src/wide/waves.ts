// The order of a wide change: what goes first and what waits for what. New file: plan/orders.ts holds the work orders of one goal; workspace/select.ts
// orders a set listed by hand.
import type { Wave, WideDeps, WideItem, WideRecord } from "./types.ts";

/** One layer of the order; cycle: its repositories depend on each other and go together. */
export interface Layer { repos: string[]; cycle: boolean }
/** The "in" items by what they need, first layer first. Needs that are not "in" are ignored. */
export function layers(_items: readonly WideItem[]): Layer[] { throw new Error("not built"); }
/** The waves after the pilot, numbered from 1, for the items that are "in", not left out and not in the pilot. Sizes double from 5, or are plan.wave_size;
 *  a layer never goes before one it needs. A wave that has started is never changed. */
export function proposeWaves(_rec: WideRecord): Wave[] { throw new Error("not built"); }
/** plan.pilot repositories that are "in" and differ most, always with those that others in scope depend on first. With no model answer: by order and by
 *  number of hits. */
export async function pickPilot(_rec: WideRecord, _ask: WideDeps["ask"]): Promise<{ repo: string; why: string }[]> { throw new Error("not built"); }
/** What keeps an item from starting: each repository in its needs that is "in" and is neither good, nor left out, nor in a wave a person let go; one of its
 *  own cycle never does. [] : it may start. */
export function blockedBy(_rec: WideRecord, _item: WideItem): string[] { throw new Error("not built"); }
