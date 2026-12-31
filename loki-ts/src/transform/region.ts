// transform/region.ts: compares recorded cases on the old and the new code in a test region Loki cannot run itself (replay.ts runs cases on this
// machine only). A RegionRunner does the running; Loki refuses one that does not say the region is not production. Only a stand-in exists here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../util/receipt_signer.ts";
import { type CaseInput, type CaseResult, difference } from "./replay.ts";

export interface RegionRunner {
  name: string;
  /** True when no real region is called. */
  stand_in: boolean;
  /** production is null when the runner does not know. */
  region(): Promise<{ name: string; production: boolean | null }>;
  run(side: "old" | "new", cases: readonly CaseInput[]): Promise<CaseResult[]>;
}

export interface RegionComparison { equal: boolean; region: string; compared: number; differ: string[]; not_run: string[]; reasons: string[] }

const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);

/** Why nothing may be run in this region, or null. Only an explicit "not production" lets a run through. */
async function regionOf(runner: RegionRunner): Promise<{ name: string; refusal: string | null; said?: { name?: unknown; production?: unknown } }> {
  try {
    const r = await runner.region();
    const name = typeof r?.name === "string" && r.name.trim() !== "" ? r.name : "unknown";
    const production: unknown = r?.production;
    if (production === false) return { name, refusal: null, said: { name: r.name, production } };
    return { name, said: { name: r?.name, production }, refusal: production === true ? "the region is production, so nothing was run in it" : "it is unknown whether the region is production, so nothing was run in it" };
  } catch (e) {
    return { name: "unknown", refusal: `the region could not be read, so nothing was run in it: ${said(e)}` };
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
  const region = await regionOf(runner);
  const out: RegionComparison = { equal: false, region: region.name, compared: 0, differ: [], not_run: [], reasons: [] };
  const stop = (why: string): RegionComparison => {
    out.not_run = cases.map((c) => c.case);
    out.reasons.push(why);
    return out;
  };
  if (region.refusal !== null) return stop(region.refusal);
  if (cases.length === 0) return stop("there is no case to compare");
  if (new Set(cases.map((c) => c.case)).size !== cases.length) return stop("two cases have the same id, so nothing was run");
  const sides: Map<string, CaseResult | null>[] = [];
  for (const side of ["old", "new"] as const) {
    try {
      sides.push(byCase(await runner.run(side, [...cases])));
    } catch (e) {
      return stop(`the ${side} side did not run: ${said(e)}`);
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
  return out;
}

const PROBES: readonly CaseInput[] = [{ case: "conformance-1" }, { case: "conformance-2" }];

/** What every region runner must do, as sentences, the way ship/adapters/conformance.ts says them. [] means it conforms. It runs `cases` twice on each
 * side, and nothing at all unless the region says it is not production. */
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
  for (const side of ["old", "new"] as const) {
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

/** A region made of files: <dir>/region.json { name, production } and one CaseResult per line in <dir>/old.jsonl and <dir>/new.jsonl. */
export function standInRegion(dir: string): RegionRunner {
  const about = JSON.parse(readFileSync(join(dir, "region.json"), "utf8")) as { name?: unknown; production?: unknown } | null;
  if (typeof about?.name !== "string" || about.name.trim() === "") throw new Error(`${join(dir, "region.json")} names no region`);
  const name = about.name;
  const production = typeof about.production === "boolean" ? about.production : null;
  const sides = { old: caseLines<CaseResult>(join(dir, "old.jsonl")), new: caseLines<CaseResult>(join(dir, "new.jsonl")) };
  return {
    name: "stand-in",
    stand_in: true,
    region: async () => ({ name, production }),
    run: async (side, cases) => cases.flatMap((c) => {
      const lines = sides[side].filter((r) => r.case === c.case);
      return lines.length ? lines : [{ case: c.case, error: "not run" }];
    }),
  };
}
