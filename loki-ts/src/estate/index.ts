// estate/index.ts: the one entry to the system readers in this folder (contract: types.ts). Reading only: nothing is run.
import { statSync } from "node:fs";
import { join } from "node:path";
import { reader as abap } from "./abap.ts";
import { reader as cobol } from "./cobol.ts";
import { reader as salesforce } from "./salesforce.ts";
import { reader as sql } from "./sql.ts";
import { type EstateFacts, type EstateLink, type EstateReader, type EstateUnit, MAX_BYTES } from "./types.ts";

const READERS: readonly EstateReader[] = [abap, cobol, salesforce, sql];

export interface Estate { systems: { kind: string; facts: EstateFacts }[] }

/** What every reader that knows these files says about them. A reader that stops is named, with no facts of its own. */
export function readEstate(root: string, files: readonly string[]): Estate {
  const systems: Estate["systems"] = [];
  const big = new Set(files.filter((f) => {
    try { return statSync(join(root, f)).size > MAX_BYTES; } catch { return false; }
  }));
  for (const r of READERS) {
    try {
      if (!r.detects(files, root)) continue;
      const facts = r.read(root, files.filter((f) => !big.has(f)));
      for (const file of big) if (r.claims(file)) facts.unread.push({ file, line: null, why: "larger than 2 MB: not read" });
      systems.push({ kind: r.kind, facts });
    } catch (e) {
      const why = `the ${r.kind} reader stopped: ${String(e instanceof Error ? e.message : e).split("\n")[0]}`;
      systems.push({ kind: r.kind, facts: { units: [], links: [], fields: [], unread: [{ file: ".", line: null, why }] } });
    }
  }
  return { systems };
}

/** Whether a reader of one of the systems in `e` would open this file. */
export const claimedIn = (e: Estate, file: string): boolean => READERS.some((r) => e.systems.some((s) => s.kind === r.kind) && r.claims(file));

/** A Salesforce component is more than the file its unit is read from: its -meta.xml and every file of its lwc or aura bundle are it too. */
export function unitsIn(e: Estate, files: readonly string[]): EstateUnit[] {
  const wanted = new Set(files.flatMap((f) => [f, f.replace(/\.(cls|trigger|page|component)-meta\.xml$/, ".$1")]));
  const bundles = files.flatMap((f) => /^(?:.*\/)?(?:lwc|aura)\/[^/]+\//.exec(f)?.[0] ?? []);
  return e.systems.flatMap((s) => s.facts.units.filter((u) => wanted.has(u.file) || (s.kind === "salesforce" && bundles.some((b) => u.file.startsWith(b)))));
}

export interface Use { id: string; unit: EstateUnit | null; via: EstateLink["kind"]; of: string; file: string; line: number; certain: boolean }
/** Unit kinds of the SQL reader that the SQL inside a COBOL program names as `table:<name>`. */
const TABLES = /^(?:table|view|materialized-view|synonym)$/;
const lastName = (name: string): string => name.slice(name.lastIndexOf(".") + 1);
const add = <T>(map: Map<string, T[]>, key: string, value: T): void => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

/** The links of `e`, indexed once: what links straight to one of the ids, or to a part of it (`<id>.<part>`), by file and line. A table also has what
 *  the SQL in a COBOL program names it by; that match is certain only when both name the same schema. */
export function linksTo(e: Estate): (ids: readonly string[]) => Use[] {
  // An id is one system's own name: a system that has it answers for it. An id no system has as a unit is looked for in all of them.
  const held = e.systems.map((s) => new Map(s.facts.units.map((u) => [u.id, u])));
  const into = e.systems.map(() => new Map<string, EstateLink[]>()), tables = new Map<string, { i: number; link: EstateLink }[]>();
  e.systems.forEach((s, i) => {
    for (const l of s.facts.links) {
      for (let end = l.to.length; end > 0; end = l.to.lastIndexOf(".", end - 1)) add(into[i]!, l.to.slice(0, end), l);
      if (s.kind === "cobol" && l.to.startsWith("table:")) add(tables, lastName(l.to.slice(6)), { i, link: l });
    }
  });
  return (ids) => {
    const found = new Map<EstateLink, Use>();
    const put = (i: number, l: EstateLink, of: string, certain: boolean): void =>
      void found.set(l, { id: l.from, unit: held[i]!.get(l.from) ?? null, via: l.kind, of, file: l.file, line: l.line, certain });
    for (const id of ids) {
      const anywhere = held.some((units) => units.has(id));
      e.systems.forEach((_, i) => {
        if (held[i]!.has(id) || !anywhere) for (const l of into[i]!.get(id) ?? []) put(i, l, l.to, l.certain);
      });
      const isTable = anywhere ? e.systems.some((s, i) => s.kind === "sql" && TABLES.test(held[i]!.get(id)?.kind ?? "")) : !id.includes(":");
      if (isTable) for (const { i, link } of tables.get(lastName(id)) ?? []) put(i, link, id, link.certain && id.includes(".") && link.to === `table:${id}`);
    }
    return [...found.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  };
}

export const dependentsOf = (e: Estate, ids: readonly string[]): Use[] => linksTo(e)(ids);

/** What was not read in `files`, and every row about the whole tree ("."). */
export function unreadIn(e: Estate, files: readonly string[]): (EstateFacts["unread"][number] & { kind: string })[] {
  const wanted = new Set(files);
  return e.systems.flatMap((s) => s.facts.unread.filter((u) => u.file === "." || wanted.has(u.file)).map((u) => ({ kind: s.kind, ...u })));
}
