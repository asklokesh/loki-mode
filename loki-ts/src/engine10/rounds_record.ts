// THE rounds record: what every review round and every closure round left, measured one way, in one file (<run folder>/rounds.json).
// Why a file of its own: review rounds live in stages/implement.ts and closure rounds in machine.ts (closure.ts keeps a log for verified mode only); no file owned one
// definition of a round's facts or of "size". Size is measured against the commit the run started from, by the same git diff the stage records use (util/safe_git.ts).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maskOutbound } from "../util/redact.ts";
import { safeGit, treeDiffStat, treeSnapshot } from "../util/safe_git.ts";

export interface ChangeSize { files: number; added: number; removed: number }
export interface RoundFact { loop: "review" | "closure"; n: number; raised: number; closed: number | null; declined: number; paths: string[]; again: string[]; size: ChangeSize | null; kept: boolean; /** each different finding of the round, by a short hash of its text, and the ones that were closed (null: not measured) */ ids: string[]; done: string[] | null }
export interface RoundsRecord { v: 1; base: string; built: ChangeSize | null; now: ChangeSize | null; rounds: RoundFact[]; totals: { rounds: number; review: number; closure: number; raised: number; closed: number; unmeasured: number; declined: number; again: number; undone: number }; line: string }
export const ROUNDS_FILE = "rounds.json";
const MAX_PATHS = 200;

/** THE one definition of size: the base commit against the tree as it stands (untracked files counted with their lines, .loki left out, a binary file counts 0 lines).
 *  null = not measured, never a zero; a tree equal to the base is {0,0,0}. */
export function sizeAgainstBase(repoDir: string, baseSha: string): ChangeSize | null {
  try {
    const snap = treeSnapshot(repoDir);
    if (!snap || !baseSha) return null;
    const s = treeDiffStat(repoDir, baseSha, snap);
    if (s) return { files: Number(s["files"]), added: Number(s["added"]), removed: Number(s["removed"]) };
    return safeGit(repoDir, ["rev-parse", `${baseSha}^{tree}`]).trim() === snap ? { files: 0, added: 0, removed: 0 } : null; // treeDiffStat says null for no change and for a failure: only an equal tree is a zero
  } catch { return null; }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const sizeWords = (s: ChangeSize): string => `${plural(s.files, "file", "files")}, +${s.added} -${s.removed} lines`;

export function roundsLine(r: Omit<RoundsRecord, "line">): string {
  const t = r.totals, parts = [t.review > 0 ? `${t.review} after review` : "", t.closure > 0 ? `${t.closure} to close open items` : ""].filter(Boolean);
  const closed = t.unmeasured === 0 ? `${t.closed} closed` : t.unmeasured === t.raised ? "closed not measured" : `${t.closed} closed, ${t.unmeasured} not measured`;
  const again = t.rounds < 2 ? "" : `; ${t.again === 0 ? "no file was" : plural(t.again, "file was", "files were")} changed in more than one of these rounds`;
  const built = r.built ? sizeWords(r.built) : "not measured", now = r.now ? sizeWords(r.now) : "not measured";
  return `After review and to close open items, work went back to the builder ${plural(t.rounds, "time", "times")} (${parts.join(", ")}): ${plural(t.raised, "finding", "findings")} raised, ${closed}, ${t.declined} declined` +
    `${t.undone ? `, ${plural(t.undone, "round", "rounds")} undone` : ""}${again}. The change was ${built} after the build and is ${now} now, against the commit it started from.`;
}

const fileOf = (runDir: string): string => join(runDir, ROUNDS_FILE);
function write(runDir: string, rec: Omit<RoundsRecord, "line">): void {
  try {
    const tmp = `${fileOf(runDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...rec, line: roundsLine(rec) }, null, 1));
    renameSync(tmp, fileOf(runDir));
  } catch { /* a record that cannot be written changes nothing in the run */ }
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const sizeOf = (v: unknown): ChangeSize | null => { const s = v as ChangeSize | null | undefined; return s && typeof s === "object" ? { files: count(s.files), added: count(s.added), removed: count(s.removed) } : null; };
const PATH_CUT = 200, pathsOf = (v: unknown): string[] => [...new Set(strs(v).map((p) => maskOutbound(p.replace(/[\x00-\x1f\x7f]+/g, " ")).slice(0, PATH_CUT)))].slice(0, MAX_PATHS);
const idOf = (text: string): string => createHash("sha256").update(text.slice(0, 300)).digest("hex").slice(0, 12); // 300 characters: what review_state keeps of a finding
const idsOf = (v: unknown): string[] => [...new Set(strs(v).filter((x) => /^[0-9a-f]{12}$/.test(x)))];
/** The record on disk is read field by field and every sum and sentence is made again from it: the folder is not Loki's alone, and what it says goes on a signed receipt. */
function load(runDir: string): Omit<RoundsRecord, "line"> | null {
  try {
    const j = JSON.parse(readFileSync(fileOf(runDir), "utf8")) as RoundsRecord;
    if (j?.v !== 1 || !Array.isArray(j.rounds)) return null;
    const rounds: RoundFact[] = [];
    for (const x of j.rounds) {
      const loop = x?.loop === "closure" ? "closure" : "review", ids = idsOf(x?.ids), done = Array.isArray(x?.done) ? idsOf(x.done).filter((d) => ids.includes(d)) : null;
      rounds.push({ loop, n: rounds.filter((r) => r.loop === loop).length + 1, raised: ids.length, closed: done?.length ?? null, declined: count(x?.declined), paths: pathsOf(x?.paths), again: pathsOf(x?.again), size: sizeOf(x?.size), kept: x?.kept !== false, ids, done });
    }
    return { v: 1, base: String(j.base ?? ""), built: sizeOf(j.built), now: sizeOf(j.now), rounds, totals: totalsOf(rounds) };
  } catch { return null; }
}
/** A finding that went back in more than one round is one finding, and the last round that had it says whether it was closed. */
function totalsOf(rounds: RoundFact[]): RoundsRecord["totals"] {
  const last = new Map<string, boolean | null>(), sum = (is: (v: boolean | null) => boolean): number => [...last.values()].filter(is).length;
  for (const r of rounds) for (const id of r.ids) last.set(id, r.done === null ? null : r.done.includes(id));
  return {
    rounds: rounds.length, review: rounds.filter((x) => x.loop === "review").length, closure: rounds.filter((x) => x.loop === "closure").length,
    raised: last.size, closed: sum((v) => v === true), unmeasured: sum((v) => v === null), declined: rounds.reduce((n, x) => n + x.declined, 0),
    again: new Set(rounds.flatMap((x) => x.again)).size, undone: rounds.filter((x) => !x.kept && x.paths.length > 0).length /* a round that changed no file had nothing to undo */,
  };
}

/** The build is over and no round has run: nothing an earlier attempt, or the build session itself, left in the folder counts. */
export function startRounds(runDir: string): void { rmSync(fileOf(runDir), { force: true }); }
/** The size after the build, before the first round. The first call wins. */
export function noteBuilt(runDir: string, repoDir: string, baseSha: string): void {
  if (existsSync(fileOf(runDir))) return;
  const built = sizeAgainstBase(repoDir, baseSha);
  write(runDir, { v: 1, base: baseSha, built, now: built, rounds: [], totals: totalsOf([]) });
}

/** raised and closed are the texts of the findings. A round that was undone closed nothing. */
export function recordRound(runDir: string, repoDir: string, baseSha: string, r: { loop: "review" | "closure"; raised: readonly string[]; closed: readonly string[] | null; declined: number; paths: readonly string[]; kept: boolean }): RoundFact {
  if (!existsSync(fileOf(runDir))) noteBuilt(runDir, repoDir, baseSha); // a round with no build noted: the tree before it is not known, so built is the size now
  const rec = load(runDir) ?? { v: 1 as const, base: baseSha, built: null, now: null, rounds: [], totals: totalsOf([]) };
  const paths = pathsOf(r.paths), earlier = new Set(rec.rounds.flatMap((x) => x.paths)), ids = [...new Set(r.raised.map(idOf))], done = !r.kept ? [] : r.closed === null ? null : [...new Set(r.closed.map(idOf))];
  const fact: RoundFact = { loop: r.loop, n: rec.rounds.filter((x) => x.loop === r.loop).length + 1, raised: ids.length, closed: done?.length ?? null, declined: r.declined, paths, again: paths.filter((p) => earlier.has(p)), size: sizeAgainstBase(repoDir, baseSha), kept: r.kept, ids, done };
  const rounds = [...rec.rounds, fact];
  write(runDir, { ...rec, rounds, now: fact.size, totals: totalsOf(rounds) });
  return fact;
}

export interface BuilderTurn { raised: readonly string[]; declined: number; paths: readonly string[]; kept: boolean; recorded?: (f: RoundFact) => void }
/** A builder turn after a review waits here until a later read says which of its findings it still names; a turn that no read followed is written as not measured. */
export function reviewRounds(runDir: string, repoDir: string, baseSha: string): { turn: (t: BuilderTurn) => void; read: (still: readonly string[] | null) => void } {
  let open: BuilderTurn | null = null;
  const read = (still: readonly string[] | null): void => {
    if (!open) return;
    const { recorded, ...t } = open, named = new Set((still ?? []).map(idOf)); open = null;
    const fact = recordRound(runDir, repoDir, baseSha, { loop: "review", ...t, closed: still === null ? null : t.raised.filter((f) => !named.has(idOf(f))) });
    recorded?.(fact);
  };
  return { read, turn: (t) => { read(null); open = t; } };
}

/** null: no round ran, or the file cannot be read. */
export function readRounds(runDir: string | null | undefined): RoundsRecord | null {
  const r = runDir ? load(runDir) : null;
  return r && r.rounds.length > 0 ? { ...r, line: roundsLine(r) } : null;
}

/** The one line the what-next judge gets; null unless a round ran and both sizes were measured. */
export function growthFact(runDir: string): string | null {
  const r = readRounds(runDir);
  if (!r || !r.built || !r.now) return null;
  const again = [...new Set(r.rounds.flatMap((x) => x.again))];
  return `Size against the base commit: after the build ${sizeWords(r.built)}; now ${sizeWords(r.now)}. Paths changed again in later rounds: ${again.length ? again.join(", ") : "none"}.`;
}
