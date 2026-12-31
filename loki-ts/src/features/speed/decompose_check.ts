// D61 slice 9: decomposability check over the deterministic DAG. This module makes no provider call.
import { sizeTask } from "../../engine10/sizing.ts";
import type { RepoMap } from "../../engine10/repomap.ts";
import type { Dag, Unit } from "../decompose.ts";

export const MAX_OVERLAP_RATIO = 0.2;

export interface CheckOpts {
  map: RepoMap | null;
}
const unitFiles = (u: Unit): string[] => [...u.writeSet, ...u.serialized];
/** Share of distinct files that appear in more than one unit (write set or serialized shared file). */
export function overlapRatio(dag: Dag): number {
  const seen = new Map<string, number>();
  for (const u of dag.units) for (const f of new Set(unitFiles(u))) seen.set(f, (seen.get(f) ?? 0) + 1);
  if (!seen.size) return 0;
  return [...seen.values()].filter((n) => n > 1).length / seen.size;
}
/** First "reader unit names a symbol another unit's write set exports" pair, or null. */
function crossSymbol(dag: Dag, map: RepoMap | null): string | null {
  if (!map) return null;
  const sym = new Map<string, string[]>();
  for (const e of map.entries) if (e.symbols.length) sym.set(e.path, e.symbols);
  for (const reader of dag.units) {
    const words = new Set(reader.items.join(" ").split(/[^A-Za-z0-9_$]+/).filter((w) => w.length >= 3));
    for (const owner of dag.units) {
      if (owner.id === reader.id) continue;
      for (const f of owner.writeSet) for (const s of sym.get(f) ?? []) if (words.has(s)) return `${reader.id} reads ${s} created by ${owner.id}`;
    }
  }
  return null;
}
export function checkDag(dag: Dag, o: CheckOpts): { mode: "parallel" | "sequential"; reason: string } {
  if (dag.units.length < 2) return { mode: "sequential", reason: `${dag.units.length} unit(s), need at least 2` };
  const ratio = overlapRatio(dag);
  if (ratio >= MAX_OVERLAP_RATIO) return { mode: "sequential", reason: `write-set overlap ${ratio.toFixed(2)} >= ${MAX_OVERLAP_RATIO}` };
  const dep = crossSymbol(dag, o.map);
  if (dep) return { mode: "sequential", reason: `cross-unit symbol dependency: ${dep}` };
  for (const u of dag.units) {
    const s = sizeTask(u.items.join("\n"), o.map).size;
    if (s !== "small" && s !== "normal") return { mode: "sequential", reason: `${u.id} sizes ${s}, needs small or normal` };
  }
  return { mode: "parallel", reason: `${dag.units.length} units, overlap ${ratio.toFixed(2)}, no cross-unit symbol reads` };
}
