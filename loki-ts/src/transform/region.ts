// transform/region.ts: compares recorded cases on the old and the new code in a test region Loki cannot run itself (replay.ts runs cases on this
// machine only). A RegionRunner does the running; Loki refuses one that does not say the region is not production. Only a stand-in exists here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson } from "../util/receipt_signer.ts";
import { type CaseInput, type CaseResult, difference } from "./replay.ts";

export interface RegionRunner {
  name: string;
  /** True when no real region is called. */
  stand_in: boolean;
  /** production is null when the runner does not know. commit is the full id of the commit the new side runs, null when the runner does not know. */
  region(): Promise<{ name: string; production: boolean | null; commit: string | null }>;
  /** The wrong versions of the changed unit loaded in the region, by name. [] when none. */
  planted(): Promise<string[]>;
  run(side: RegionSide, cases: readonly CaseInput[]): Promise<CaseResult[]>;
}

export type RegionSide = "old" | "new" | `planted:${string}`;

export interface RegionComparison { equal: boolean; region: string; compared: number; differ: string[]; not_run: string[]; reasons: string[] }

const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);

/** A full commit id, or null. */
const commitId = (v: unknown): string | null => (typeof v === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(v) ? v : null);

/** Why nothing may be run in this region, or null. Only an explicit "not production" lets a run through. */
async function regionOf(runner: RegionRunner): Promise<{ name: string; commit: string | null; refusal: string | null; said?: { name?: unknown; production?: unknown } }> {
  try {
    const r = await runner.region();
    const name = typeof r?.name === "string" && r.name.trim() !== "" ? r.name : "unknown";
    const production: unknown = r?.production;
    const commit = commitId(r?.commit);
    if (production === false) return { name, commit, refusal: null, said: { name: r.name, production } };
    return { name, commit, said: { name: r?.name, production }, refusal: production === true ? "the region is production, so nothing was run in it" : "it is unknown whether the region is production, so nothing was run in it" };
  } catch (e) {
    return { name: "unknown", commit: null, refusal: `the region could not be read, so nothing was run in it: ${said(e)}` };
  }
}

/** One side's results by case id. A case answered more than once is null: neither answer is taken. */
function byCase(results: readonly CaseResult[]): Map<string, CaseResult | null> {
  const out = new Map<string, CaseResult | null>();
  for (const r of results) out.set(r.case, out.has(r.case) ? null : structuredClone(r)); // a copy: the next run must not change this side
  return out;
}

/** Why this side has no result for a case, or null. */
function missing(r: CaseResult | null | undefined): string | null {
  if (r === null) return "answered more than once";
  if (!r) return "no result";
  if (r.error !== undefined || !r.got) return r.error ? "the side returned an error" : "no result"; // never its text: it may hold data
  // A result of another shape has no parts for difference() to compare, so it would pass as equal.
  const parts = typeof r.got === "object" && !Array.isArray(r.got) ? Object.keys(r.got).length : 0;
  return parts === 0 || (r.unsupported !== undefined && !Array.isArray(r.unsupported)) ? "the result cannot be read" : null;
}

/** Runs old, then new, each case once. Equal only when every case ran on both sides, could be compared and none differs. */
export async function compareInRegion(runner: RegionRunner, cases: readonly CaseInput[]): Promise<RegionComparison> {
  return (await compare(runner, cases)).comparison;
}

/** The comparison, and what the old side gave (null when it did not run), so a proof runs it only once. */
async function compare(runner: RegionRunner, cases: readonly CaseInput[]): Promise<{ comparison: RegionComparison; old: CaseResult[] | null; commit: string | null }> {
  const region = await regionOf(runner);
  const out: RegionComparison = { equal: false, region: region.name, compared: 0, differ: [], not_run: [], reasons: [] };
  const stop = (why: string, ran: CaseResult[] | null = null): { comparison: RegionComparison; old: CaseResult[] | null; commit: string | null } => {
    out.not_run = cases.map((c) => c.case);
    out.reasons.push(why);
    return { comparison: out, old: ran, commit: region.commit };
  };
  if (region.refusal !== null) return stop(region.refusal);
  if (cases.length === 0) return stop("there is no case to compare");
  if (new Set(cases.map((c) => c.case)).size !== cases.length) return stop("two cases have the same id, so nothing was run");
  const sides: Map<string, CaseResult | null>[] = [];
  for (const side of ["old", "new"] as const) {
    try {
      sides.push(byCase(await runner.run(side, [...cases])));
    } catch (e) {
      return stop(`the ${side} side did not run: ${said(e)}`, sides[0] ? answered(sides[0]) : null);
    }
  }
  const [old, next] = sides as [Map<string, CaseResult | null>, Map<string, CaseResult | null>];
  for (const { case: id } of cases) {
    const a = old.get(id);
    const b = next.get(id);
    const noOld = missing(a);
    const why = noOld ?? missing(b);
    if (why !== null) {
      out.not_run.push(id);
      out.reasons.push(`${id}: not run on the ${noOld !== null ? "old" : "new"} side: ${why}`);
      continue;
    }
    const unsupported = [...(a!.unsupported ?? []), ...(b!.unsupported ?? [])];
    if (unsupported.length) {
      out.reasons.push(`${id}: gives a ${[...new Set(unsupported)].join(", ")}, which cannot be compared`);
      continue;
    }
    out.compared++;
    const diff = difference(a!.got!, b!);
    if (diff !== null) {
      out.differ.push(id);
      out.reasons.push(`${id}: ${diff.split(":")[0]} differs`); // the part only, never the recorded values
    }
  }
  out.equal = out.compared === cases.length && out.differ.length === 0;
  return { comparison: out, old: answered(old), commit: region.commit };
}

/** One result per case id again; a case answered more than once stays without one. */
function answered(side: ReadonlyMap<string, CaseResult | null>): CaseResult[] {
  return [...side.values()].filter((r): r is CaseResult => r !== null);
}

/** caught null: it is not known whether the cases notice this version. by: the cases that differ. */
export interface PlantedResult { name: string; caught: boolean | null; by: string[] }

async function plantedNames(runner: RegionRunner): Promise<string[]> {
  const names: unknown = await runner.planted();
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && n !== "")) throw new Error("planted() did not answer with a list of names");
  return [...new Set(names as string[])].sort();
}

/** Runs each planted wrong version once and says whether a case differs from what the old code gave. Throws, running nothing, in a region that does
 * not say it is not production. */
export async function plantedInRegion(runner: RegionRunner, cases: readonly CaseInput[], old: readonly CaseResult[]): Promise<PlantedResult[]> {
  const region = await regionOf(runner);
  if (region.refusal !== null) throw new Error(region.refusal);
  const before = byCase(old);
  const out: PlantedResult[] = [];
  for (const name of await plantedNames(runner)) {
    let after = new Map<string, CaseResult | null>();
    try {
      after = byCase(await runner.run(`planted:${name}`, [...cases]));
    } catch {
      // no result for any case, so caught stays null
    }
    const by: string[] = [];
    let compared = 0;
    for (const { case: id } of cases) {
      const a = before.get(id);
      const b = after.get(id);
      if (missing(a) !== null || missing(b) !== null || a!.unsupported?.length || b!.unsupported?.length) continue;
      compared++;
      if (difference(a!.got!, b!) !== null) by.push(id);
    }
    out.push({ name, caught: by.length > 0 ? true : cases.length > 0 && compared === cases.length ? false : null, by });
  }
  return out;
}

export interface RegionProof {
  schema: "loki.region_proof/1";
  /** What the region said its new side runs, never what was asked for. */
  commit: string | null;
  /** sha256 of the cases as read, in canonical JSON. */
  cases_sha256: string;
  region: string;
  stand_in: boolean;
  comparison: RegionComparison;
  planted: PlantedResult[];
  unchanged: boolean;
  reasons: string[];
}

/** The comparison, and whether its cases notice each planted wrong version. unchanged needs both, and a region that says its new side runs `commit`. */
export async function regionProof(runner: RegionRunner, cases: readonly CaseInput[], commit: string): Promise<RegionProof> {
  const { comparison, old, commit: ran } = await compare(runner, cases);
  const reasons = [...comparison.reasons];
  let planted: PlantedResult[] = [];
  if (old === null) reasons.push("no planted version was run");
  else {
    try {
      planted = await plantedInRegion(runner, cases, old);
      if (planted.length === 0) reasons.push("no wrong version was planted, so nothing shows these cases would notice one");
      for (const p of planted) {
        if (p.caught === false) reasons.push(`planted version ${p.name} was not caught: no case differs`);
        if (p.caught === null) reasons.push(`planted version ${p.name}: unknown whether it is caught, because a case did not run or could not be compared`);
      }
    } catch (e) {
      reasons.push(`the planted versions were not run: ${said(e)}`);
    }
  }
  if (ran === null) reasons.push(`the region does not say which commit its new side runs, so nothing shows it ran ${commit}`);
  else if (ran !== commit) reasons.push(`the region's new side runs ${ran}, not ${commit}`);
  const unchanged = ran === commit && comparison.equal && planted.length > 0 && planted.every((p) => p.caught === true);
  const cases_sha256 = createHash("sha256").update(canonicalJson(cases)).digest("hex");
  return { schema: "loki.region_proof/1", commit: ran, cases_sha256, region: comparison.region, stand_in: runner.stand_in, comparison, planted, unchanged, reasons };
}

const PROBES: readonly CaseInput[] = [{ case: "conformance-1" }, { case: "conformance-2" }];

/** What every region runner must do, as sentences, the way ship/adapters/conformance.ts says them. [] means it conforms. It runs `cases` twice on each
 * side and each planted version, and nothing at all unless the region says it is not production. */
export async function regionConformance(runner: RegionRunner, cases: readonly CaseInput[] = PROBES): Promise<string[]> {
  const out: string[] = [];
  if (!runner.name || typeof runner.stand_in !== "boolean") out.push("the runner has no name, or does not say whether it is a stand-in");
  const region = await regionOf(runner);
  if (region.said) {
    if (typeof region.said.name !== "string" || region.said.name.trim() === "") out.push("the runner names no region");
    if (typeof region.said.production !== "boolean") out.push("the runner does not say whether the region is production");
  }
  if (region.refusal !== null) return [...out, region.refusal];
  const asked = cases.map((c) => c.case).sort();
  const lists: string[][] = [];
  for (let time = 0; time < 2; time++) {
    try {
      lists.push(await plantedNames(runner));
    } catch (e) {
      out.push(`the planted versions could not be listed: ${said(e)}`);
    }
  }
  if (lists.length === 2 && canonicalJson(lists[0]) !== canonicalJson(lists[1])) out.push("the planted versions were listed differently the second time");
  for (const side of ["old", "new", ...(lists[0] ?? []).map((n) => `planted:${n}` as const)] as RegionSide[]) {
    const answers: string[] = [];
    for (let time = 0; time < 2; time++) {
      try {
        const got = [...(await runner.run(side, [...cases]))].sort((a, b) => (a.case < b.case ? -1 : a.case > b.case ? 1 : 0));
        if (canonicalJson(got.map((r) => r.case)) !== canonicalJson(asked)) out.push(`the ${side} side does not give one result for each case, with the same ids and no others`);
        answers.push(canonicalJson(got));
      } catch (e) {
        out.push(`the ${side} side threw instead of answering: ${said(e)}`);
      }
    }
    if (answers.length === 2 && answers[0] !== answers[1]) out.push(`the ${side} side gave a different answer the second time`);
  }
  return [...new Set(out)];
}

/** The JSON objects of a file, one per line, each with a case id. Throws when the file cannot be read as that. */
export function caseLines<T extends { case: string }>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line, i) => {
    if (line.trim() === "") return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`${path} line ${i + 1} is not JSON`);
    }
    if (typeof (value as { case?: unknown } | null)?.case !== "string") throw new Error(`${path} line ${i + 1} names no case`);
    return [value as T];
  });
}

/** The .jsonl files of the stand-in's planted folder; [] only when there is no folder. */
function plantedFiles(folder: string): string[] {
  try {
    return readdirSync(folder).filter((f) => f.endsWith(".jsonl")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** A region made of files: <dir>/region.json { name, production, commit } and one CaseResult per line in <dir>/old.jsonl, <dir>/new.jsonl and, for each
 * planted wrong version, <dir>/planted/<name>.jsonl. A file that cannot be read throws. */
export function standInRegion(dir: string): RegionRunner {
  const about = JSON.parse(readFileSync(join(dir, "region.json"), "utf8")) as { name?: unknown; production?: unknown; commit?: unknown } | null;
  if (typeof about?.name !== "string" || about.name.trim() === "") throw new Error(`${join(dir, "region.json")} names no region`);
  const name = about.name;
  const production = typeof about.production === "boolean" ? about.production : null;
  const sides = { old: caseLines<CaseResult>(join(dir, "old.jsonl")), new: caseLines<CaseResult>(join(dir, "new.jsonl")) };
  const wrong = new Map(plantedFiles(join(dir, "planted")).map((f) => [f.slice(0, -".jsonl".length), caseLines<CaseResult>(join(dir, "planted", f))]));
  return {
    name: "stand-in",
    stand_in: true,
    region: async () => ({ name, production, commit: commitId(about.commit) }),
    planted: async () => [...wrong.keys()],
    run: async (side, cases) => cases.flatMap((c) => {
      const all = side === "old" || side === "new" ? sides[side] : wrong.get(side.slice("planted:".length)) ?? [];
      const lines = all.filter((r) => r.case === c.case);
      return lines.length ? lines : [{ case: c.case, error: "not run" }];
    }),
  };
}
