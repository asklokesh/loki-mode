// The moves of a wide change: what Loki does by itself (step) and what a person decides (act, undo). New file: plan/driver.ts moves one goal's parts and
// lands them on one branch; here every repository keeps its own pull request.
import type { ActAnswer, UndoLine, WideAct, WideDeps, WideRecord, Who } from "./types.ts";

/** One move. Changes rec in place, saves it and emits through deps. True: something changed, call again. False: nothing to do until time passes or a
 *  person decides. Never decides or renames a label. */
export async function step(_rec: WideRecord, _deps: WideDeps): Promise<boolean> { throw new Error("not built"); }
/** One person's decision, for the Hub's routes and the command alike. The caller has made sure that `by` is a person. repos: the repositories they are
 *  held to (lower case), null for no limit. An answer that is not ok changed nothing. */
export async function act(_rec: WideRecord, _a: WideAct, _by: Who, _deps: WideDeps, _repos: readonly string[] | null): Promise<ActAnswer> { throw new Error("not built"); }
/** What taking the change back does in each repository that has an ended run, newest wave first; with apply, does it through the run's own undo. When not one
 *  can be undone, nothing is applied and wide.undo.applied is not written. */
export async function undo(_rec: WideRecord, _o: { apply: boolean; only: readonly string[] | null }, _by: Who, _deps: WideDeps, _repos: readonly string[] | null): Promise<UndoLine[]> { throw new Error("not built"); }
