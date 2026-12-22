// Which repositories a change applies to, with the lines that say so. New file: workspace/select.ts guesses inside a set listed by hand; this asks the
// knowledge layer over everything the asker may read, and counts what it could not read.
import type { Knowledge } from "../knowledge/knowledge.ts";
import type { Who as Reader } from "../knowledge/access.ts";
import type { Hit, ScopeRead, Sign, WideDeps, WideItem, WideRecord } from "./types.ts";

type Ask = WideDeps["ask"];
/** One source after the search, before it is placed. */
export interface SourceRead {
  repo: string; source_id: string;
  /** Null: not read; cause says why. */
  folder: string | null; cause: string | null;
  hits: Hit[]; hits_total: number; hits_more: boolean; owners: string[]; needs: string[];
}
/** The signs a model proposes for a sentence; [] when no model answers. */
export async function signsFor(_text: string, _ask: Ask): Promise<Sign[]> { throw new Error("not built"); }
/** Every code source the reader may read, the unread ones too. For the owner of the machine a source whose folder is gone is listed as unread; for a
 *  signed-in person a source they may not read is absent and never named. */
export function readSources(_k: Knowledge, _who: Reader, _signs: readonly Sign[], _only: readonly string[] | null): SourceRead[] { throw new Error("not built"); }
/** Places every source. A model's "in" counts only with a hit it cites by file and line. No model answer: a source with a hit is "unsure". */
export async function placeItems(_text: string, _signs: readonly Sign[], _sources: readonly SourceRead[], _ask: Ask): Promise<WideItem[]> { throw new Error("not built"); }
/** The whole scope of a record: rec.signs when it has any, else signsFor; then readSources and placeItems. What WideDeps.scope calls. */
export async function readScope(_k: Knowledge, _who: Reader, _rec: WideRecord, _ask: Ask): Promise<ScopeRead> { throw new Error("not built"); }
