// The way: the short text the pilot taught, which every later run is given, and what each run is told. New file: util/pr_lessons.ts keeps lessons of one
// repository; this text belongs to one change and is approved by a person.
import type { RunStory, Way, WideDeps, WideItem, WideRecord } from "./types.ts";

/** Written from what the pilot runs did and what tripped them, with what the pilot did not show. No model answer: the runs' own lines, listed. */
export async function writeWay(_rec: WideRecord, _stories: readonly RunStory[], _deps: Pick<WideDeps, "ask" | "now">): Promise<Way> { throw new Error("not built"); }
/** The same way with a person's text: a new sha256, not approved. */
export function editWay(_way: Way, _text: string, _by: Way["written_by"], _at: string): Way { throw new Error("not built"); }
/** What a run is asked: the frozen text first and whole, then the approved way, the note for this try and the lines found here. */
export function briefFor(_rec: WideRecord, _item: WideItem): string { throw new Error("not built"); }
/** LOKI_WIDE_ID, LOKI_WIDE_ITEM, LOKI_WIDE_WAY_SHA256 (when there is an approved way), LOKI_TRACE_ID, LOKI_CHANGE_ID (record.ts changeIdOf) and
 *  LOKI_PR_DRAFT=1 when plan.draft_pr. Never LOKI_GOAL_ID. */
export function runEnvFor(_rec: WideRecord, _item: WideItem): Record<string, string> { throw new Error("not built"); }
