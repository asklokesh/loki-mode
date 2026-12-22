// THE rounds record: what every review round and every closure round left, measured one way, in one file (<run folder>/rounds.json, read as JSON by lanes asked and hub).
// Why a file of its own: review rounds live in stages/implement.ts and closure rounds in machine.ts (closure.ts keeps a log for verified mode only); no file owned one
// definition of a round's facts or of "size". Size is measured against the commit the run started from, by the same git diff the stage records use (util/safe_git.ts).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeGit, treeDiffStat, treeSnapshot } from "../util/safe_git.ts";

export interface ChangeSize { files: number; added: number; removed: number }
export interface RoundFact { loop: "review" | "closure"; n: number; raised: number; closed: number | null; declined: number; paths: string[]; again: string[]; size: ChangeSize | null; kept: boolean }
export interface RoundsRecord { v: 1; base: string; built: ChangeSize | null; now: ChangeSize | null; rounds: RoundFact[]; totals: { rounds: number; review: number; closure: number; raised: number; closed: number; declined: number; again: number }; line: string }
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
  const again = t.again === 0 ? "no file was changed again" : `${plural(t.again, "file was", "files were")} changed again`;
  const built = r.built ? sizeWords(r.built) : "not measured", now = r.now ? sizeWords(r.now) : "not measured";
  return `Work went back to the builder ${plural(t.rounds, "time", "times")} (${parts.join(", ")}): ${plural(t.raised, "finding", "findings")} raised, ${t.closed} closed, ${t.declined} declined; ${again}. ` +
    `The change was ${built} after the build and is ${now} now, against the commit it started from.`;
}

const fileOf = (runDir: string): string => join(runDir, ROUNDS_FILE);
function write(runDir: string, rec: Omit<RoundsRecord, "line">): void {
  try {
    const tmp = `${fileOf(runDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...rec, line: roundsLine(rec) }, null, 1));
    renameSync(tmp, fileOf(runDir));
  } catch { /* a record that cannot be written changes nothing in the run */ }
}
function load(runDir: string): Omit<RoundsRecord, "line"> | null {
  try {
    const j = JSON.parse(readFileSync(fileOf(runDir), "utf8")) as RoundsRecord;
    if (j?.v !== 1 || !Array.isArray(j.rounds)) return null;
    const { line: _line, ...rest } = j;
    return rest;
  } catch { return null; }
}
const totalsOf = (rounds: RoundFact[]): RoundsRecord["totals"] => ({
  rounds: rounds.length, review: rounds.filter((x) => x.loop === "review").length, closure: rounds.filter((x) => x.loop === "closure").length,
  raised: rounds.reduce((n, x) => n + x.raised, 0), closed: rounds.reduce((n, x) => n + (x.closed ?? 0), 0), declined: rounds.reduce((n, x) => n + x.declined, 0),
  again: new Set(rounds.flatMap((x) => x.again)).size,
});

/** The size after the build, before the first round. The first call wins. */
export function noteBuilt(runDir: string, repoDir: string, baseSha: string): void {
  if (existsSync(fileOf(runDir))) return;
  const built = sizeAgainstBase(repoDir, baseSha);
  write(runDir, { v: 1, base: baseSha, built, now: built, rounds: [], totals: totalsOf([]) });
}

export function recordRound(runDir: string, repoDir: string, baseSha: string, r: { loop: "review" | "closure"; raised: number; closed: number | null; declined: number; paths: string[]; kept: boolean }): RoundFact {
  if (!existsSync(fileOf(runDir))) noteBuilt(runDir, repoDir, baseSha); // a round with no build noted: the tree before it is not known, so built is the size now
  const rec = load(runDir) ?? { v: 1 as const, base: baseSha, built: null, now: null, rounds: [], totals: totalsOf([]) };
  const paths = [...new Set(r.paths)].slice(0, MAX_PATHS), earlier = new Set(rec.rounds.flatMap((x) => x.paths));
  const fact: RoundFact = { loop: r.loop, n: rec.rounds.filter((x) => x.loop === r.loop).length + 1, raised: r.raised, closed: r.closed, declined: r.declined, paths, again: paths.filter((p) => earlier.has(p)), size: sizeAgainstBase(repoDir, baseSha), kept: r.kept };
  const rounds = [...rec.rounds, fact];
  write(runDir, { ...rec, rounds, now: fact.size, totals: totalsOf(rounds) });
  return fact;
}

/** null: no round ran, or the file cannot be read. */
export function readRounds(runDir: string): RoundsRecord | null {
  try {
    const j = JSON.parse(readFileSync(fileOf(runDir), "utf8")) as RoundsRecord;
    return j?.v === 1 && Array.isArray(j.rounds) && j.rounds.length > 0 && typeof j.line === "string" ? j : null;
  } catch { return null; }
}

/** The one line the what-next judge gets; null unless a round ran and both sizes were measured. */
export function growthFact(runDir: string): string | null {
  const r = readRounds(runDir);
  if (!r || !r.built || !r.now) return null;
  const again = [...new Set(r.rounds.flatMap((x) => x.again))];
  return `Size against the base commit: after the build ${sizeWords(r.built)}; now ${sizeWords(r.now)}. Paths changed again in later rounds: ${again.length ? again.join(", ") : "none"}.`;
}
