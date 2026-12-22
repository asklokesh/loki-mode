// Whether the code reaches a package that has a hole, measured from the files. New file: nothing in Loki answers that. Declarations only so far: every
// function throws.
import type { Pkg } from "./lock_read.ts";
import type { Hole } from "./scanner.ts";

/** "cannot tell" sorts as reached. */
export type Reach = "called" | "imported" | "not imported" | "tests only" | "cannot tell";
/** at: up to five file:line. */
export function reachOf(repoDir: string, hole: Hole, pkg: Pkg): { reach: Reach; at: string[] } { throw new Error("not built"); }
