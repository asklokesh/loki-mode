// transform/assess.ts: the reading a budget owner gets before modernizing. New file: inventory.ts owns reading the units; nothing owns this reading of them.
// Pure, from takeInventory's result only: nothing is run, no model. Cost and time come from measures/expected.ts, by size, with the assumptions named.
import { basename, dirname, extname } from "node:path";
import { type Expected, expectedOf, sumExpected } from "../measures/expected.ts";
import { type Inventory, languageOf } from "./inventory.ts";

export interface Assessment {
  commit: string;
  at: string;
  languages: { name: string; files: number; lines: number; movable: boolean }[];
  parts: { name: string; files: number; lines: number; language: string; expected: Expected }[];
  total: Expected;
  in_the_way: string[];
  order: { part: string; why: string }[];
  not_read: string[];
  /** One line for each system a reader found whose source modernize cannot move or size. Absent when there is none. */
  systems?: string[];
}

/** What `loki modernize` can switch between old and new code today (slices.ts). */
const MOVABLE: ReadonlySet<string> = new Set(["Python", "Perl", "Ruby", "JavaScript", "Shell"]);
export const ORDER_IS_ROUGH = "The order is rough: it only counts how many other parts each part uses.";

type Sized = Omit<Assessment["parts"][number], "expected">;

/** Every part with what moving it is expected to cost, and the total. Also reads an assessment kept before it carried a figure. */
export function withExpected(a: Omit<Assessment, "parts" | "total"> & { parts: readonly Sized[] }): Assessment {
  const cannot = (language: string): string => `This figure is rough, because Loki cannot move ${language} yet.`;
  const parts = a.parts.map((p) => {
    const movable = MOVABLE.has(p.language);
    const e = expectedOf({ here: [], org: [], size: { files: p.files, lines: p.lines, askChars: 0, movable }, model: null });
    return { ...p, expected: movable ? e : { ...e, text: `${e.text} ${cannot(p.language)}` } };
  });
  const sum = sumExpected(parts.map((p) => p.expected));
  const stuck = [...new Set(parts.filter((p) => !MOVABLE.has(p.language)).map((p) => p.language))];
  return { ...a, parts, total: stuck.length ? { ...sum, text: `${sum.text} ${cannot(stuck.join(", "))}` } : sum };
}

const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

export function assess(inv: Inventory): Assessment {
  const how = new Map(inv.entry_points.map((e) => [e.path, e.how]));
  // A file with no extension is known by the first line its entry point recorded.
  const languageOfFile = (f: string): string => languageOf(f, () => `#!${(how.get(f) ?? "").replace(/^script: /, "")}`) ?? "other";
  const units = inv.units.filter((u) => u.lines > 0);
  const nameOf = (files: readonly string[]): string => (files.length === 1 ? files[0]! : `${files[0]} and ${files.length - 1} more`);
  const parts = units.map((u) => ({ name: nameOf(u.files), files: u.files.length, lines: u.lines, language: languageOfFile(u.files[0]!) }));
  const lines = new Map<string, number>();
  for (const p of parts) lines.set(p.language, (lines.get(p.language) ?? 0) + p.lines);
  const languages = Object.entries(inv.languages)
    .map(([name, files]) => ({ name, files, lines: lines.get(name) ?? 0, movable: MOVABLE.has(name) }))
    .sort((a, b) => b.lines - a.lines || b.files - a.files || a.name.localeCompare(b.name));

  const tested = (path: string): boolean => {
    const stem = basename(path, extname(path)).toLowerCase();
    const dir = dirname(path);
    return inv.tests.some((t) => basename(t).toLowerCase().includes(stem) || (dir !== "." && t.startsWith(`${dir}/`)));
  };
  const untested = [...new Set(inv.entry_points.map((e) => e.path).filter((p) => languageOfFile(p) !== "other" && !tested(p)))];
  const ecosystems = new Map<string, number>();
  for (const d of inv.dependencies) ecosystems.set(d.ecosystem, (ecosystems.get(d.ecosystem) ?? 0) + 1);
  const in_the_way = [
    ...inv.data_stores.map((s) => `${s.kind} is used in ${many(s.places, "place")}, for example ${s.seen_at[0]}`),
    ...untested.map((p) => `${p} is an entry point with no test near it`),
    ...(inv.dependencies.length > 0 ? [`${many(inv.dependencies.length, "dependency", "dependencies")} to find again in the new form (${[...ecosystems].map(([e, n]) => `${e} ${n}`).join(", ")})`] : []),
    ...inv.not_read.map((n) => `Not read: ${n}`),
  ];

  const order = inv.units
    .map((u) => ({ u, used: u.uses.length }))
    .filter(({ u }) => u.lines > 0)
    .sort((a, b) => a.used - b.used || a.u.lines - b.u.lines)
    .map(({ u, used }) => ({ part: nameOf(u.files), why: used === 0 ? "it uses no other part" : `it uses ${many(used, "other part")}` }));

  // COBOL programs are parts above, with a rough figure; a COBOL system with none (JCL only) has nothing that sizes it
  const systems = (inv.systems ?? [])
    .filter((s) => !(s.kind === "cobol" && parts.some((p) => p.language === "COBOL")))
    .map((s) => `${s.kind}: ${s.units === null ? "not read, so how many units is unknown" : `${s.units} units read`}; modernize cannot move or size them; change with loki start`);

  return withExpected({ commit: inv.commit, at: inv.at, languages, parts, in_the_way, order, not_read: inv.not_read, ...(systems.length ? { systems } : {}) });
}

/** The rows the inventory's own text does not have. */
export function assessmentText(a: Assessment): string {
  const some = (items: readonly string[], n = 20): string[] => [...items.slice(0, n).map((x) => `  ${x}`), ...(items.length > n ? [`  and ${items.length - n} more (--json)`] : [])];
  const systems = a.systems ?? [];
  const unsized = systems.length > 0 && a.parts.length === 0; // nothing was sized: say unknown, never a count of 0
  return [
    ...(systems.length ? ["Systems:", ...some(systems)] : []),
    ...(unsized && !a.languages.length ? [] : ["Languages by size:", ...some(a.languages.map((l) => `${l.name}: ${many(l.files, "file")}, ${many(l.lines, "line")}${l.movable ? "" : ", loki modernize cannot move it yet"}`))]),
    ...(unsized ? ["Expected: not known"] : [`Expected for each part (${a.parts.length}):`, ...some(a.parts.map((p) => `${p.name}: ${p.expected.text}`)), `In total: ${a.total.text}`]),
    `In the way: ${a.in_the_way.length}`,
    ...some(a.in_the_way),
    ...(unsized ? [] : [`Order to move them in (${a.order.length} parts). ${ORDER_IS_ROUGH}`, ...some(a.order.map((o, i) => `${i + 1}. ${o.part}: ${o.why}`))]),
  ].join("\n");
}
