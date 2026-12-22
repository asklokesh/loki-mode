// The wide change routes as the page reads them (server routes/wide.ts). New file: api.ts holds the routes of runs and goals and is edited elsewhere now.
import type { Need } from "../api";
import type { AfterEnd, Sign, UndoLine, WideCounts, WideEvent, WideItem, WidePlan, WideSummary } from "../../../../../loki-ts/src/wide/types";

export type { AfterEnd, Sign, UndoLine, WideCounts, WideEvent, WideItem, WidePlan };
export type WideView = WideSummary & { needs: Need[]; can: { act: boolean; start: boolean; why_not: string | null } };
export interface ItemQuery { place?: string; state?: string; wave?: number; owner?: string; repo?: string; cursor?: string; limit?: number }

export async function createWide(_b: { text: string; only?: string[]; signs?: Sign[]; plan?: Partial<WidePlan> }): Promise<{ id: string }> { throw new Error("not built"); }
/** repo: only those that have this repository in scope. */
export async function listWide(_state: "open" | "all", _repo?: string): Promise<{ read_at: string; wide: WideView[] }> { throw new Error("not built"); }
export async function getWide(_id: string): Promise<WideView> { throw new Error("not built"); }
export async function getWideItems(_id: string, _q: ItemQuery): Promise<{ items: WideItem[]; next: string | null }> { throw new Error("not built"); }
export async function getWideEvents(_id: string, _after: number): Promise<{ events: WideEvent[] }> { throw new Error("not built"); }
export async function changeScope(_id: string, _b: { set?: { repo: string; to: "in" | "out"; reason: string }[]; pilot?: string[]; plan?: Partial<WidePlan>; go?: true }): Promise<WideView> { throw new Error("not built"); }
export async function changeWay(_id: string, _b: { text?: string; approve?: true }): Promise<WideView> { throw new Error("not built"); }
export async function letGo(_id: string, _b: { items?: { repo: string; do: AfterEnd; note?: string }[]; all?: AfterEnd; note?: string }): Promise<WideView> { throw new Error("not built"); }
export async function stopWide(_id: string, _reason: string): Promise<WideView> { throw new Error("not built"); }
export async function undoWide(_id: string, _b: { apply?: true; repos?: string[] }): Promise<{ plan: UndoLine[] }> { throw new Error("not built"); }

/** "41 of 43 repositories read. 3 need this change, 1 I am not sure about, 37 do not." Pure. */
export function scopeSentence(_c: WideCounts): string { throw new Error("not built"); }
/** "4 in scope: 3 done, 1 needs you." Pure. */
export function boardSentence(_c: WideCounts): string { throw new Error("not built"); }
