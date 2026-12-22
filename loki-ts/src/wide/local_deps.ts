// What the machine needs from outside, on a machine with no Hub running. New file: the Hub's own set is packages/control-plane server/wide_deps.ts.
import type { WideDeps } from "./types.ts";

/** Starts `loki start` as a child in the item's folder and follows it by the run's own record. */
export function localDeps(_env?: NodeJS.ProcessEnv): WideDeps { throw new Error("not built"); }
/** One tool-less call to the judge's model, masked; null when no model answers. Both sets of deps use it. */
export async function askModel(_role: Parameters<WideDeps["ask"]>[0], _prompt: string, _env?: NodeJS.ProcessEnv): Promise<string | null> { throw new Error("not built"); }
