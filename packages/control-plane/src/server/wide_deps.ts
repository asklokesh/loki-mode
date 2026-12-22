// What a wide change needs from this Hub: starts, run rows, pull requests, undo. New file: lines_keeper.ts starts recurring jobs and follows none of them.
import type { Knowledge } from "../../../../loki-ts/src/knowledge/knowledge.ts";
import type { Who as Reader } from "../../../../loki-ts/src/knowledge/access.ts";
import type { WideDeps, WideItem, WideRecord } from "../../../../loki-ts/src/wide/types.ts";
import type { RouteCtx } from "./routes/index.ts";

/** The knowledge layer and the reading rights of rec.asker as they are now, or the sentence of why it may not be read. */
export function readerFor(_ctx: RouteCtx, _rec: Pick<WideRecord, "org" | "asker" | "asked_by">): { k: Knowledge; who: Reader } | { refused: string } { throw new Error("not built"); }
/** The checkout a run of this item may start in: read again from the knowledge source at the moment of the start, never from a request. Refused when the
 *  source is gone, is only a copy Loki keeps to read, or is not the folder the scope was read from. */
export function folderToStart(_ctx: RouteCtx, _rec: WideRecord, _item: WideItem): { folder: string } | { refused: string } { throw new Error("not built"); }
export function hubDeps(_ctx: RouteCtx): WideDeps { throw new Error("not built"); }
/** One pass over every open wide change on this machine, taking each record's lock; called every 5 seconds and never twice at once. */
export async function drive(_ctx: RouteCtx, _deps: WideDeps): Promise<void> { throw new Error("not built"); }
