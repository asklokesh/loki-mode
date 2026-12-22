// The numbers of a wide change, defined once: the page, the command and the card on Needs you all print from here. New file: measures/ counts pieces of
// work over a period; this counts the repositories of one change.
import type { WideCounts, WideEvent, WideItem, WideRecord, WideSummary } from "./types.ts";

/** The one rule: the newest try's label is VERIFIED, ALREADY_SATISFIED or ALREADY DONE, exactly. Any other word is not good, a marked one
 *  ("VERIFIED (signature not checked)") included. */
export function isGood(_item: WideItem): boolean { throw new Error("not built"); }
export function counts(_rec: WideRecord): WideCounts { throw new Error("not built"); }
/** The record as a reader held to some repositories may see it (lower case names; null: no such limit): the other items are gone from items, needs, waves,
 *  held, only and read, so counts() of the answer covers only theirs. Never changes its argument. */
export function seenBy(_rec: WideRecord, _repos: readonly string[] | null): WideRecord { throw new Error("not built"); }
/** The same for events: one about a repository they may not read is left out, and a list of repositories keeps theirs. */
export function eventsSeenBy(_events: readonly WideEvent[], _repos: readonly string[] | null): WideEvent[] { throw new Error("not built"); }
export function summary(_rec: WideRecord): WideSummary { throw new Error("not built"); }
