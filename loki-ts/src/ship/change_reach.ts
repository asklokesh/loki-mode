// What a change reaches in the systems Loki reads (estate/index.ts): the units in the changed files, what uses them, what was not read, and what a
// person should agree to. It reports only: no label, hold or verdict reads it. New file: estate/ reads a tree and ship/change.ts a diff; neither joins them.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listRepoFiles } from "../engine10/repomap.ts";
import { claimedIn, dependentsOf, type Estate, readEstate, unitsIn, unreadIn } from "../estate/index.ts";
import type { EstateUnit } from "../estate/types.ts";
import { quoteSafe } from "../engine10/hold_labels.ts";
import type { PrBodySection } from "../engine10/pr_body.ts";
import { type ChangedFile, changeOf, isDocument } from "./change.ts";

export interface Dependent { id: string; via: string; file: string; line: number; certain: boolean }
export interface ReachUnit { system: string; id: string; kind: string; file: string; line: number; change: "added" | "modified" | "deleted"; dependents: Dependent[] }
export type Why = "shared" | "access" | "job" | "not_read" | "removed" | "other_language";
export interface Reach {
  /** [] : no system Loki reads; null: the tree could not be read, so what the change reaches is unknown */
  systems: string[] | null;
  units: ReachUnit[];
  unread: { kind: string; file: string; line: number | null; why: string }[];
  /** what was not read in files the change does not touch: a use in them is not shown */
  elsewhere: Reach["unread"];
  removed: string[];
  needs_yes: { why: Why; what: string; detail: string }[];
}

/** The unit kinds the readers emit that say who may do what. */
const ACCESS_KINDS: ReadonlySet<string> = new Set(["permission-set"]);
/** A line that starts a GRANT or REVOKE statement, in any file but a document. */
const GRANT_LINE = /^\s*(GRANT|REVOKE)\b/im;

/** A file that belongs to a Salesforce or SAP system by its name, read by a reader or not. */
const SYSTEM_PARTS: readonly (readonly [string, RegExp])[] = [["salesforce", /-meta\.xml$|(^|\/)(lwc|aura|staticresources|email)\//], ["abap", /\.(abap|asddls|asdcls|asddlxs|asbdef|srvdsrv)$/i]];

/** A reach nothing could be worked out for. */
export const unknownReach = (): Reach => ({ systems: null, units: [], unread: [], elsewhere: [], removed: [], needs_yes: [] });

/** `root` and `all` are the tree after the change; `was` is the estate of the base tree, for the units of deleted files (null when it was not read). */
export function reachOf(root: string, all: readonly string[], changed: readonly ChangedFile[], was: Estate | null): Reach {
  let now: Estate;
  try { now = readEstate(root, all); } catch { return unknownReach(); }
  const gone = changed.filter((f) => f.status === "deleted").map((f) => f.path), here = changed.filter((f) => f.status !== "deleted");
  const found: { unit: EstateUnit; system: string; change: ReachUnit["change"]; from: Estate }[] = [];
  const added = new Set(here.filter((f) => f.status === "added").map((f) => f.path));
  for (const s of now.systems) {
    for (const unit of unitsIn({ systems: [s] }, here.map((f) => f.path))) found.push({ unit, system: s.kind, change: added.has(unit.file) ? "added" : "modified", from: now });
  }
  // a unit of the tree before that no file holds now went with a deleted file, or out of a changed one
  const still = new Set(now.systems.flatMap((s) => s.facts.units.map((u) => `${s.kind} ${u.id}`)));
  const edited = here.filter((f) => f.status === "modified").map((f) => f.path);
  for (const s of was?.systems ?? []) {
    for (const unit of unitsIn({ systems: [s] }, gone)) if (!still.has(`${s.kind} ${unit.id}`)) found.push({ unit, system: s.kind, change: "deleted", from: was! });
    // a program or copybook that is only named by the file that uses it is not a unit that file held
    for (const unit of unitsIn({ systems: [s] }, edited)) if (!still.has(`${s.kind} ${unit.id}`) && !/^(missing-|supplied-)|^utility$/.test(unit.kind)) found.push({ unit, system: s.kind, change: "deleted", from: was! });
  }
  const systems = [...new Set([...now.systems.map((s) => s.kind), ...found.map((f) => f.system)])];
  if (systems.length === 0) return { systems: [], units: [], unread: [], elsewhere: [], removed: [], needs_yes: [] };

  // One pass over the links, then each is filed under the changed unit it names, or the one it names a part of.
  const byId = new Map<string, (Dependent & { of: string })[]>(found.map((f) => [f.unit.id, []]));
  for (const d of dependentsOf(now, [...byId.keys()])) {
    for (let at = d.of.length; at > 0; at = d.of.lastIndexOf(".", at - 1)) {
      const list = byId.get(d.of.slice(0, at));
      if (list && d.id !== d.of.slice(0, at)) list.push({ id: d.id, via: d.via, file: d.file, line: d.line, certain: d.certain, of: d.of });
    }
  }
  const runs = new Map<Estate, Set<string>>();
  const startsSomething = (e: Estate, id: string): boolean => {
    let from = runs.get(e);
    if (!from) runs.set(e, (from = new Set(e.systems.flatMap((s) => s.facts.links.filter((l) => l.kind === "runs").map((l) => l.from)))));
    return from.has(id);
  };

  const needs: Reach["needs_yes"] = [];
  const units = found.map(({ unit, system, change, from }): ReachUnit => {
    const deps = byId.get(unit.id) ?? [];
    // a unit's own parts are not others
    const shared = deps.filter((d) => d.id !== unit.id && !d.id.startsWith(`${unit.id}.`) && (d.via === "includes" || d.of !== unit.id));
    const guessed = shared.filter((d) => !d.certain).length, uses = `${shared.length} ${shared.length === 1 ? "use" : "uses"}`;
    if (shared.length) needs.push({ why: "shared", what: unit.id, detail: guessed === 0 ? uses : `${uses}, ${guessed === shared.length ? "" : `${guessed} `}not certain` });
    if (ACCESS_KINDS.has(unit.kind)) needs.push({ why: "access", what: unit.id, detail: `${unit.kind} in ${unit.file}` });
    if (startsSomething(from, unit.id)) needs.push({ why: "job", what: unit.id, detail: `${unit.kind} in ${unit.file}` });
    return { system, id: unit.id, kind: unit.kind, file: unit.file, line: unit.line, change, dependents: deps.map(({ of: _of, ...d }) => d) };
  });
  for (const f of changed) if (!isDocument(f.path) && (GRANT_LINE.test(f.added) || GRANT_LINE.test(f.removed))) needs.push({ why: "access", what: f.path, detail: "a GRANT or REVOKE line was added or removed" });
  const unread = unreadIn(now, here.map((f) => f.path)).map((u) => ({ kind: u.kind, file: u.file, line: u.line, why: u.why }));
  // a reader that stopped on the tree before leaves removed units unknown
  for (const s of was?.systems ?? []) for (const u of s.facts.unread) if (u.file === ".") unread.push({ kind: s.kind, file: u.file, line: u.line, why: `before the change: ${u.why}` });
  // a changed part of a system that no reader has a unit in or opens is not one that nothing depends on
  for (const f of here) {
    const kind = SYSTEM_PARTS.find(([k, re]) => systems.includes(k) && re.test(f.path))?.[0];
    if (!kind || /(^|\/)__tests__\//.test(f.path) || isDocument(f.path) || claimedIn(now, f.path) || unitsIn(now, [f.path]).length) continue;
    unread.push({ kind, file: f.path, line: null, why: "no reader reads this kind of file, so what depends on it is unknown" });
  }
  for (const u of unread) needs.push({ why: "not_read", what: u.file, detail: u.why });
  const removed = was === null && now.systems.length > 0 ? gone : [];
  for (const file of removed) needs.push({ why: "removed", what: file, detail: "the tree before the change was not read" });
  // the tree before the change was not read, so a unit these lines took out of a file is not seen
  if (was === null) {
    for (const f of here) {
      if (f.status !== "modified" || !f.removed || isDocument(f.path)) continue;
      for (const s of now.systems) if (claimedIn({ systems: [s] }, f.path)) unread.push({ kind: s.kind, file: f.path, line: null, why: "lines were removed and the tree before the change was not read, so users of a removed unit are unknown" });
    }
  }
  const touched = new Set(here.map((f) => f.path));
  const elsewhere = units.length || removed.length || unread.length
    ? now.systems.flatMap((s) => s.facts.unread.filter((u) => u.file !== "." && !touched.has(u.file)).map((u) => ({ kind: s.kind, file: u.file, line: u.line, why: u.why })))
    : [];
  if (units.some((u) => u.change === "deleted")) {
    const known = new Set(units.filter((u) => u.change !== "deleted").map((u) => u.file));
    for (const path of added) if (!known.has(path)) needs.push({ why: "other_language", what: path, detail: "no reader has a unit in this new file" });
  }
  return { systems, units, unread, elsewhere, removed, needs_yes: needs };
}

/** The reach of a run's change, from the whole file list. A list that could not be read is unknown, never "no system". So is a change whose only trace
 *  of a system is in the files it deleted: the tree before it is not read here. */
export function reachOfRun(root: string, listing: { files: readonly string[]; failed?: true }, changed: readonly ChangedFile[]): Reach {
  if (listing.failed) return unknownReach();
  const reach = reachOf(root, listing.files, changed, null);
  const gone = changed.filter((f) => f.status === "deleted").map((f) => f.path);
  if (reach.systems?.length !== 0 || gone.length === 0 || readEstate(root, gone).systems.length === 0) return reach;
  return { ...unknownReach(), removed: gone, needs_yes: gone.map((what) => ({ why: "removed", what, detail: "the tree before the change was not read" })) };
}

/** The run event "estate.reach": the reach with at most 40 dependents a unit, `more` saying how many are left out. Unknown counts are null. */
export function reachEvent(r: Reach): Record<string, unknown> {
  const known = r.systems !== null;
  return {
    systems: r.systems,
    counts: { units: known ? r.units.length : null, dependents: known ? r.units.reduce((n, u) => n + u.dependents.length, 0) : null, unread: known ? r.unread.length : null, elsewhere: known ? r.elsewhere.length : null },
    needs_yes: r.needs_yes, unread: r.unread, elsewhere: r.elsewhere.slice(0, 40), removed: r.removed,
    units: r.units.map((u) => ({ ...u, dependents: u.dependents.slice(0, 40), more: Math.max(0, u.dependents.length - 40) })),
  };
}

const WHY: Readonly<Record<Why, string>> = {
  shared: "Used by others", access: "Changes who may do what", job: "A job definition changed", not_read: "Not read, so what depends on it is unknown",
  removed: "Removed: what used it was not read", other_language: "Looks like a rewrite in another language",
};
const CHANGED = { added: "added", modified: "changed", deleted: "removed" } as const;

/** The pull request section; null when there is no system to speak of. A long list shows its first rows and how many more there are. */
export function reachSection(r: Reach): PrBodySection | null {
  if (r.systems !== null && r.systems.length === 0) return null;
  const name = "What this change reaches";
  const lost = "The files could not be read, so what this change reaches is unknown.";
  if (r.systems === null && !r.needs_yes.length) return { name, text: lost };
  const list = <T>(rows: readonly T[], max: number, line: (row: T) => string): string[] =>
    [...rows.slice(0, max).map(line), ...(rows.length > max ? [`- and ${rows.length - max} more`] : [])];
  const say = (t: string): string => quoteSafe(t.length > 200 ? `${t.slice(0, 200)}...` : t);
  const at = (file: string, line: number | null): string => say(line === null ? file : `${file}:${line}`);
  const out: string[] = r.systems === null ? [lost, ""] : [];
  // what was not read goes first here and ahead of the units below, so a cut never takes it before the rest
  const first = (why: Why): number => (why === "not_read" || why === "removed" ? 0 : 1);
  const needs = [...r.needs_yes].sort((a, b) => first(a.why) - first(b.why));
  if (needs.length) out.push("**Needs a person's yes**", ...list(needs, 30, (n) => `- ${WHY[n.why]}: ${say(n.what)} (${say(n.detail)})`), "");
  const unreadLine = (u: Reach["unread"][number]): string => `- ${at(u.file, u.line)}: ${say(u.why)}`;
  if (r.unread.length) out.push("**Not read**", ...list(r.unread, 20, unreadLine), "");
  if (r.elsewhere.length) out.push(`**Not read in unchanged files (${r.elsewhere.length})**`, "These were not read, so a use in them is not shown.", ...list(r.elsewhere, 10, unreadLine), "");
  if (r.units.length) {
    out.push(...list(r.units, 30, (u) => {
      const deps = u.dependents.slice(0, 10).map((d) => `  - used by ${say(d.id)} at ${at(d.file, d.line)}${d.certain ? "" : " (not certain)"}`);
      if (u.dependents.length > 10) deps.push(`  - and ${u.dependents.length - 10} more`);
      return [`- ${say(u.id)} (${say(u.system)} ${say(u.kind)}, ${CHANGED[u.change]}) at ${at(u.file, u.line)}`, ...deps].join("\n");
    }), "");
  } else if (r.systems !== null) out.push("No unit Loki reads is in the changed files.", "");
  // a pull request body has a size the host refuses past, so a very long section ends with how much it left out
  let size = 0, kept = 0;
  while (kept < out.length && (size += out[kept]!.length + 1) <= 15_000) kept++;
  const text = [...out.slice(0, kept), ...(kept < out.length ? [`(and ${out.length - kept} more entries)`] : [])].join("\n").trim();
  return { name, text };
}

/** The reach of the run's change from `base` to `head`: handed to `record` as the run event and kept as <run>/estate-reach.json. Display only: a failure
 *  is said and never stops the run. Null when there is no system to speak of. */
export function recordReach(repoDir: string, runDir: string, base: string, head: string, record: (data: Record<string, unknown>) => void): PrBodySection | null {
  const why = (e: unknown): void => { process.stderr.write(`loki: what this change reaches could not be worked out (${e instanceof Error ? e.message.split("\n")[0] : String(e)})\n`); };
  let r = unknownReach(); // stays unknown when anything below fails, so a failure never reads as "nothing reached"
  try { r = reachOfRun(repoDir, listRepoFiles(repoDir, Number.MAX_SAFE_INTEGER), changeOf(repoDir, base, head).files); } catch (e) { why(e); }
  rmSync(join(runDir, "estate-reach.json"), { force: true }); // an earlier attempt's reach is never read as this one's
  if (r.systems !== null && !r.systems.length) return null;
  let section: PrBodySection | null = null;
  try {
    section = reachSection(r);
    record(reachEvent(r));
    writeFileSync(join(runDir, "estate-reach.json"), `${JSON.stringify(r, null, 2)}\n`, "utf8");
  } catch (e) { why(e); }
  return section;
}
