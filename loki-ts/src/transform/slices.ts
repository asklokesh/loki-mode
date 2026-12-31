// transform/slices.ts: cuts the inventory into slices, each small enough to move and prove by itself.
// A slice is a unit Loki can drive from outside: the public functions of its Python files, or a program it can run.
// Whatever has neither is listed with the reason (Plan.left) and stays as it is.
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { type Inventory, languageOf } from "./inventory.ts";
import type { Plan } from "./record.ts";

export interface Slice {
  id: string;
  /** call: its functions are called. command: its program is run. */
  kind: "call" | "command";
  /** The old files this slice replaces. A command's first file is the program. */
  files: string[];
  /** The files that become a switch between old and new: every file of a call slice, the program of a command slice. */
  switched: string[];
  /** call: "path/file.py:function" for each public function. */
  entries: string[];
  /** command: the program that runs the first file. */
  runner: string | null;
  /** call: the file that is also run as a program, when there is one. */
  program?: string;
  /** command: another program has the same name with another extension, so this one's new file keeps its extension in the name. */
  twin?: true;
  lines: number;
  /** Slices this one uses. They come earlier in the plan. */
  uses: string[];
}

/** The environment variable that picks the side: "new" runs the new code, anything else (or unset) the old code. */
export const switchVariable = (slice: Pick<Slice, "id">): string => `SLICE_${slice.id.toUpperCase()}`;
const withoutExt = (f: string): string => f.slice(0, f.length - extname(f).length);
export const oldPath = (f: string): string => `${withoutExt(f)}__old${extname(f)}`;
/** A call slice's new file is Python; a command's new program is any executable file. */
export const newPath = (slice: Pick<Slice, "kind" | "twin">, f: string): string => `${withoutExt(f)}${slice.twin ? extname(f).replace(".", "_") : ""}__new${slice.kind === "call" ? ".py" : ""}`;
/** The files whose absence shows the new code stands alone: the slice's old code under its name after the switch. */
export const oldFiles = (slice: Slice): string[] => slice.files.map((f) => (slice.switched.includes(f) ? oldPath(f) : f));

const text = (root: string, rel: string): string => {
  try {
    return readFileSync(join(root, rel), "utf8");
  } catch {
    return "";
  }
};
const publicFunctions = (src: string): string[] => [...new Set([...src.matchAll(/^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]!))];

const RUNNERS: Readonly<Record<string, string>> = { Python: "python", Perl: "perl", Ruby: "ruby", JavaScript: "node", Shell: "sh" };

export const programRunner = (file: string, text: string): string | null =>
  /^#!.*\bbash\b/.test(text) ? "bash" : RUNNERS[languageOf(file, () => text) ?? ""] ?? null;

function sliceId(file: string, taken: ReadonlySet<string>): string {
  const base = withoutExt(file).replace(/[^A-Za-z0-9]+/g, "_").replace(/^[_\d]+|_+$/g, "").toLowerCase().slice(0, 48) || "slice";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  return id;
}

/** `root` is a checkout of the inventory's commit. Slices come out in the order they can be moved: one after what it uses. */
export function cutSlices(root: string, inv: Inventory): Plan {
  const src = new Map(inv.units.flatMap((u) => u.files).map((f) => [f, text(root, f)]));
  const languageOfFile = (f: string): string | null => languageOf(f, () => src.get(f)!);
  const programs = new Set(inv.entry_points.map((e) => e.path));
  const functions = inv.units.map((u) => u.files.flatMap((f) => (languageOfFile(f) === "Python" && extname(f) === ".py" ? publicFunctions(src.get(f)!).map((n) => `${f}:${n}`) : [])));
  const program = inv.units.map((u, i) => (functions[i]!.length === 0 ? u.files.find((f) => programs.has(f)) ?? null : null));
  const runners = program.map((f) => (f === null ? null : programRunner(f, src.get(f)!)));
  // A file only one program reaches, and no function slice, moves with that program.
  const reachedBy = inv.units.map(() => new Set<number>());
  inv.units.forEach((_, start) => {
    if (functions[start]!.length === 0 && runners[start] === null) return;
    const todo = [...inv.units[start]!.uses];
    for (const i of todo) {
      if (functions[i]!.length > 0 || program[i] !== null || reachedBy[i]!.has(start)) continue;
      reachedBy[i]!.add(start);
      todo.push(...inv.units[i]!.uses);
    }
  });
  const slices: Slice[] = [];
  const left: Plan["left"] = [];
  const idOf = new Map<number, string>();
  inv.units.forEach((u, i) => {
    if (u.lines === 0) return;
    const taken = new Set(idOf.values());
    const calls = functions[i]!;
    const main = program[i];
    if (calls.length > 0) {
      const id = sliceId(u.files.find((f) => calls.some((c) => c.startsWith(`${f}:`)))!, taken);
      const run = u.files.find((f) => programs.has(f));
      slices.push({ id, kind: "call", files: u.files, switched: u.files, entries: calls, runner: null, ...(run ? { program: run } : {}), lines: u.lines, uses: u.uses.flatMap((x) => idOf.get(x) ?? []) });
      idOf.set(i, id);
      return;
    }
    if (main) {
      const runner = runners[i]!;
      if (runner === null) {
        left.push({ files: u.files, why: `Loki has no way yet to switch a ${languageOfFile(main)} program between its old and new code. A service of it with an HTTP edge can be recorded and replayed: ${EDGE_HOW}` });
        return;
      }
      const helpers = inv.units.filter((_, x) => reachedBy[x]!.size === 1 && reachedBy[x]!.has(i)).flatMap((x) => x.files);
      const files = [main, ...u.files.filter((f) => f !== main), ...helpers];
      const id = sliceId(main, taken);
      const twin = program.some((f, x) => x !== i && f !== null && runners[x] !== null && withoutExt(f) === withoutExt(main));
      slices.push({ id, kind: "command", files, switched: [main], entries: [], runner, ...(twin ? { twin: true as const } : {}), lines: files.reduce((n, f) => n + src.get(f)!.split("\n").filter((l) => l.trim() !== "").length, 0), uses: u.uses.flatMap((x) => idOf.get(x) ?? []) });
      idOf.set(i, id);
      return;
    }
    const users = [...reachedBy[i]!];
    if (users.length === 1 && runners[users[0]!] !== null) return; // moves with its program
    left.push({ files: u.files, why: users.length > 1 ? "used by more than one slice: move it once they are moved" : "no public function to call and no program to run" });
  });
  return { slices, left };
}

const EDGE_HOW = "loki modernize edge record --old <address> --port N, then loki modernize edge replay --new <address>";

export function planText(plan: Plan): string {
  const lines = [`Slices: ${plan.slices.length}`];
  if (plan.slices.length === 0 && plan.left.length === 0) lines.push("  No file here is in a language Loki moves (Python, Perl, Ruby, JavaScript, shell), so there is nothing to cut.");
  for (const s of plan.slices) {
    const how = s.kind === "call" ? `${s.entries.length} function(s)${s.program ? `, ${s.program} is also run as a program` : ""}` : `run with ${s.runner}`;
    lines.push(`  ${s.id}: ${s.files.join(", ")} (${s.lines} lines, ${how}${s.uses.length ? `, uses ${s.uses.join(", ")}` : ""})`);
  }
  // units in a language Loki reads and does not move are told by the assessment (assess.ts), not listed one by one here
  const rest = plan.left.filter((l) => !l.why.startsWith("Loki has no way yet to switch"));
  const unmoved = plan.left.length - rest.length;
  if (unmoved > 0) lines.push(`${unmoved} unit(s) are in a language Loki cannot move unit by unit. A service of them with an HTTP edge can be recorded and replayed: ${EDGE_HOW}`);
  if (rest.length > 0) lines.push(`Left as it is: ${rest.length} unit(s)`);
  for (const l of rest.slice(0, 20)) lines.push(`  ${l.files.join(", ")}: ${l.why}`);
  if (rest.length > 20) lines.push(`  and ${rest.length - 20} more (plan.json)`);
  return lines.join("\n");
}
