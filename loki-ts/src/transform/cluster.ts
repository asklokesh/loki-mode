// transform/cluster.ts: groups files that import each other in a circle into one unit, and orders units so a unit comes after what it uses.

/** [from, to]: `from` uses (imports, includes, calls) `to`. */
export type Link = readonly [string, string];
export interface Unit {
  files: string[];
  /** Indexes of the units this one uses. */
  uses: number[];
}

/** Tarjan's strongly connected components, without recursion (a long chain of imports would overflow the call stack).
 *  A component is closed after everything it uses, so the result is already in "used first" order. */
export function unitsInOrder(files: readonly string[], links: readonly Link[]): Unit[] {
  const next = new Map<string, string[]>(files.map((f) => [f, []]));
  for (const [from, to] of links) if (next.has(to)) next.get(from)?.push(to);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const open: string[] = [];
  const isOpen = new Set<string>();
  const unitOf = new Map<string, number>();
  const units: Unit[] = [];
  const visit = (f: string): { f: string; i: number } => {
    index.set(f, index.size);
    low.set(f, index.get(f)!);
    open.push(f);
    isOpen.add(f);
    return { f, i: 0 };
  };
  for (const start of files) {
    if (index.has(start)) continue;
    const work = [visit(start)];
    while (work.length > 0) {
      const { f } = work.at(-1)!;
      const to = next.get(f)![work.at(-1)!.i++];
      if (to !== undefined) {
        if (!index.has(to)) work.push(visit(to));
        else if (isOpen.has(to)) low.set(f, Math.min(low.get(f)!, index.get(to)!));
        continue;
      }
      work.pop();
      const parent = work.at(-1);
      if (parent) low.set(parent.f, Math.min(low.get(parent.f)!, low.get(f)!));
      if (low.get(f) !== index.get(f)) continue;
      const members = open.splice(open.indexOf(f));
      for (const m of members) {
        isOpen.delete(m);
        unitOf.set(m, units.length);
      }
      const uses = new Set(members.flatMap((m) => next.get(m)!).map((m) => unitOf.get(m)!));
      uses.delete(units.length);
      units.push({ files: members.sort(), uses: [...uses].sort((a, b) => a - b) });
    }
  }
  return units;
}
