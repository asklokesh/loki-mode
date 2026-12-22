// /v1/wide: one change in every repository it applies to, asked for, decided and followed here. New file: programs.ts owns a goal in one repository and
// campaigns.ts a sealed list for queue workers.
import type { UndoLine, WideEvent, WideItem, WideSummary } from "../../../../../loki-ts/src/wide/types.ts";
import type { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import type { Need } from "./needs.ts";

/** can.act: this viewer may decide here. can.start: this Hub starts the runs itself; why_not says why it does not. */
export type WideView = WideSummary & { needs: Need[]; can: { act: boolean; start: boolean; why_not: string | null } };
export interface WideList { read_at: string; wide: WideView[] }
export interface WideItems { items: WideItem[]; next: string | null }
export interface WideEvents { events: WideEvent[] }
export interface WideUndo { plan: UndoLine[] }

/** The routes, and the driver's timer. */
export function mount(_ctx: RouteCtx): void { throw new Error("not built"); }
/** What each open wide change waits for from this person: one card each. Read by GET /v1/needs and by every count of what waits. */
export function wideNeeds(_ctx: RouteCtx, _actor: ReturnType<typeof currentActor>): Need[] { throw new Error("not built"); }
