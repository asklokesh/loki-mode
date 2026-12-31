// transform/capture.ts: records what the old code of a slice does, before any new code for it exists.
// The inputs come from a person's case file or from a session that sees the old code and writes no code. The results always come
// from running the old system. The recorded cases are the slice's tests: hashed, kept, and read back only if the hash still holds.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { NO_PROGRESS_ROUNDS } from "../engine10/types.ts";
import { holdoutSplit } from "../util/holdout.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import { redactDeep } from "../util/redact.ts";
import { tokenFreeEnv } from "../util/safe_git.ts";
import { type Captured, casesPath, readStatus, sha256, type TransformLog } from "./record.ts";
import { type CaseInput, type CaseResult, difference, type Outcome, replay, type Tagged } from "./replay.ts";
import { newPath, oldPath, type Slice } from "./slices.ts";

/** A slice needs at least this many cases, and this share of its branches, before its tests count as a proof. A program's branches are not counted, so it needs more cases. */
export const MIN_CASES = { call: 3, command: 5 } as const;
export const BRANCH_FLOOR_PCT = 80;
const HELD_OUT_SHARE = 0.2;
/** What py_calls.py writes for a name that is a class. */
const A_CLASS = canonicalJson({ t: "text", v: "a class" });

export interface CapturedCase extends CaseInput { want: Outcome; python2?: true }
export type Runtime = Pick<Captured, "python" | "python2">;

// ---- the program that runs the old code ----

const onPath = (program: string): boolean => !spawnSync(program, ["--version"], { env: tokenFreeEnv(), timeout: 10_000 }).error;
const COMPILES = "import sys\nfor f in sys.argv[1:]: compile(open(f, 'rb').read(), f, 'exec')\n";

/** LOKI_MOD_OLD_RUNTIME when set. Else the project's own environment, else Python 2 when a file does not read as Python 3 or asks for Python 2,
 *  else python3. Never a guess: with no usable Python it returns the reason. */
export function oldRuntime(repoDir: string, tree: string, files: readonly string[], env: NodeJS.ProcessEnv = process.env): Runtime | { why: string } {
  const isTwo = (python: string): boolean => {
    const r = spawnSync(python, ["-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8", env: tokenFreeEnv(), timeout: 10_000 });
    return r.stdout?.trim() === "2";
  };
  const set = env["LOKI_MOD_OLD_RUNTIME"]?.trim();
  if (set) return onPath(set) ? { python: set, python2: isTwo(set) } : { why: `LOKI_MOD_OLD_RUNTIME names ${set}, which does not run` };
  for (const venv of [".venv", "venv"]) {
    const own = join(repoDir, venv, "bin", "python");
    if (existsSync(own)) return { python: own, python2: isTwo(own) };
  }
  const python = files.filter((f) => f.endsWith(".py")).map((f) => join(tree, f));
  const asksForTwo = python.some((f) => /^#!.*python2/.test(readFileSync(f, "utf8")));
  const reads = spawnSync("python3", ["-c", COMPILES, ...python], { env: tokenFreeEnv(), timeout: 60_000 });
  if (!asksForTwo && reads.status === 0) return { python: "python3", python2: false };
  for (const two of ["python2.7", "python2"]) if (onPath(two)) return { python: two, python2: true };
  if (!asksForTwo && spawnSync("python3", ["-c", ""], { env: tokenFreeEnv(), timeout: 10_000 }).status !== 0) return { why: "python3 does not run on this machine, so the old code was not read: install it, or set LOKI_MOD_OLD_RUNTIME to the Python the old code runs on" };
  return { why: "the old code is Python 2 and no Python 2 is on this machine: install python2.7, or set LOKI_MOD_OLD_RUNTIME to one" };
}

// ---- inputs ----

const CONTAINERS = new Set(["list", "tuple", "set", "frozenset"]);
const KINDS = new Set([...CONTAINERS, "none", "bool", "int", "float", "text", "str", "bytes", "bytearray", "decimal", "datetime", "date", "time", "dict"]);
class NumberText { constructor(readonly text: string) {} }
/** JSON.parse that keeps 10.0 apart from 10: to old code a float and an int are different inputs. */
const parseLine = (line: string): unknown =>
  JSON.parse(line, ((_k: string, v: unknown, c?: { source?: string }) => (typeof v === "number" ? new NumberText(c?.source ?? String(v)) : v)) as Parameters<typeof JSON.parse>[1]);
const plain = (v: unknown): string => (v instanceof NumberText ? v.text : String(v));

/** A plain JSON value, or one already written with its type, as the tagged value the caller sends. */
export function tagInput(v: unknown): Tagged {
  if (v === null) return { t: "none" };
  if (typeof v === "boolean") return { t: "bool", v };
  if (v instanceof NumberText) return /^-?\d+$/.test(v.text) ? { t: "int", v: v.text } : { t: "float", v: v.text };
  if (typeof v === "string") return { t: "str", v };
  if (Array.isArray(v)) return { t: "list", v: v.map(tagInput) };
  const o = v as Record<string, unknown>;
  const kind = o["t"];
  if (typeof kind === "string" && KINDS.has(kind)) {
    if (CONTAINERS.has(kind)) return { t: kind, v: (o["v"] as unknown[]).map(tagInput) };
    if (kind === "dict") return { t: kind, v: (o["v"] as unknown[][]).map((pair) => pair.map(tagInput)) };
    if (kind === "none") return { t: kind };
    return { t: kind, v: kind === "bool" ? o["v"] === true : plain(o["v"]) };
  }
  return { t: "dict", v: Object.entries(o).map(([k, x]) => [{ t: "str", v: k }, tagInput(x)]) };
}

/** Reads one JSON object per line. A line that is not an input for this slice is dropped: a proposal is only a suggestion.
 *  In a person's file (`shared`) the lines of every slice are together, so a program's line has to name its slice. */
export function readInputs(slice: Slice, text: string, shared = false): CaseInput[] {
  const out: CaseInput[] = [];
  for (const line of text.split("\n")) {
    let o: Record<string, unknown>;
    try {
      o = parseLine(line) as Record<string, unknown>;
      if (o === null || typeof o !== "object") continue;
      if (typeof o["slice"] === "string" && o["slice"] !== slice.id) continue;
      if (slice.kind === "call" && (o["entry"] !== undefined || !slice.program)) {
        if (!slice.entries.includes(String(o["entry"]))) continue;
        const input = { entry: String(o["entry"]), args: ((o["args"] ?? []) as unknown[]).map(tagInput), kwargs: Object.fromEntries(Object.entries((o["kwargs"] ?? {}) as object).map(([k, v]) => [k, tagInput(v)])) };
        out.push({ case: sha256(canonicalJson(input)).slice(0, 16), ...input });
      } else {
        if (o["entry"] !== undefined || (shared && o["slice"] === undefined) || (!Array.isArray(o["args"]) && typeof o["stdin"] !== "string")) continue;
        const input = { args: ((o["args"] ?? []) as unknown[]).map(plain), stdin: String(o["stdin"] ?? ""), files: Object.fromEntries(Object.entries((o["files"] ?? {}) as object).map(([k, v]) => [k, plain(v)])) };
        out.push({ case: sha256(canonicalJson(input)).slice(0, 16), ...input });
      }
    } catch {
      continue; // not JSON, or not in this shape
    }
  }
  return out;
}

// ---- the search ----

export interface Ask { round: number; branches_missed: string[]; functions_without: string[]; program_runs_missing: boolean; dropped: { input: string; why: string }[] }
/** Suggests inputs. An empty answer counts as a round with no gain. */
export type Propose = (ask: Ask) => Promise<CaseInput[]>;

/** The test of a file's public names (py_calls.py): a name the new file lacks breaks its callers, though every function test passes. */
export const isNamesCase = (c: CaseInput): boolean => c.entry?.endsWith(":*") === true;
const listOf = (names: readonly string[]): Tagged => ({ t: "list", v: names.map((v) => ({ t: "text", v })) });
const namesCase = (file: string, args: Tagged[]): CaseInput => {
  const input = { entry: `${file}:*`, args, kwargs: {} };
  return { case: sha256(canonicalJson(input)).slice(0, 16), ...input };
};
const pairsOf = (got: Outcome | undefined): [string, string][] => (((got?.["return"] as Tagged | undefined)?.v ?? []) as [Tagged, unknown][]).map(([k, v]) => [String(k.v), canonicalJson(v)]);

/** One input per file: its public names, and those to compare by value. A value that changes from run to run, or looks like a secret, is compared by its name only. */
function namesInputs(slice: Slice, run: (cases: readonly CaseInput[]) => CaseResult[]): CaseInput[] {
  if (slice.kind !== "call") return [];
  return slice.files.flatMap((file) => {
    const found = run([namesCase(file, [])])[0]!.got?.["return"] as Tagged | undefined;
    const names = ((found?.v ?? []) as Tagged[]).map((n) => String(n.v));
    if (names.length === 0) return [];
    const all = namesCase(file, [listOf(names), listOf(names)]);
    const again = new Map(pairsOf(run([all])[0]!.got));
    const steady = pairsOf(run([all])[0]!.got).filter(([name, v]) => again.get(name) === v && canonicalJson(redactDeep(JSON.parse(v))) === v).map(([name]) => name);
    return [namesCase(file, [listOf(names), listOf(steady)])];
  });
}

/** Whether a program's run made, changed or removed a file: the input files put in its folder are not something it did. */
const wrote = (c: CapturedCase): boolean => {
  const given = new Map(Object.entries(c.files ?? {}).map(([k, v]) => [posix.normalize(k).replace(/^\/+/, ""), v]));
  const now = Object.entries((c.want["files"] ?? {}) as Record<string, Tagged>);
  return now.length !== given.size || now.some(([k, v]) => v.t !== "text" || given.get(k) !== v.v);
};

const visible = (c: CapturedCase): boolean => {
  const got = c.want;
  const returned = got["return"] as Tagged | undefined;
  const printed = got["stdout"] as Tagged | undefined;
  return got["exc"] !== undefined || (returned !== undefined && returned.t !== "none") || got["changed"] !== undefined
    || (printed?.v ?? "") !== "" || wrote(c) || (typeof got["exit"] === "number" && got["exit"] !== 0);
};

export interface Recording {
  cases: CapturedCase[];
  dropped: { input: string; why: string }[];
  branch_pct: number | null;
  runtime: string;
  /** Why these cases are not enough to be a proof; empty when they are. */
  short_of: string[];
}

/** Runs suggested inputs on the old system and keeps each one that gives the same, comparable result twice. Rounds go on until every branch is
 *  reached, the floor is met and a round adds nothing, or two rounds in a row add nothing. */
export async function recordBehaviour(o: { tree: string; slice: Slice; runtime: Runtime; given: readonly CaseInput[]; propose: Propose | null }): Promise<Recording> {
  const { slice, runtime } = o;
  const floor = MIN_CASES[slice.kind];
  const kept = new Map<string, CapturedCase>();
  const dropped: Recording["dropped"] = [];
  const took = new Set<string>();
  let branches: string[] = [];
  let version = "";
  const run = (cases: readonly CaseInput[], count: boolean): CaseResult[] => {
    const r = replay({ tree: o.tree, slice, cases, sides: {}, python: runtime.python, branches: count });
    version = r.runtime;
    if (count) branches = r.branches;
    return r.results;
  };
  const add = (inputs: readonly CaseInput[]): void => {
    const fresh = [...new Map(inputs.filter((c) => !kept.has(c.case)).map((c) => [c.case, c])).values()];
    const first = run(fresh, slice.kind === "call");
    const again = run(fresh, false);
    fresh.forEach((c, i) => {
      const a = first[i]!;
      const why = !a.got ? a.error ?? "no result" : difference(a.got, a) ?? (difference(a.got, again[i]!) !== null ? "does not give the same result twice" : null);
      if (why !== null) {
        dropped.push({ input: `${c.entry ?? ""}${JSON.stringify(c.args)}`.slice(0, 200), why });
        return;
      }
      kept.set(c.case, { ...c, want: a.got!, ...(runtime.python2 ? { python2: true as const } : {}) });
      for (const b of a.took ?? []) took.add(b);
    });
  };
  const pct = (): number | null => (slice.kind === "command" ? null : branches.length === 0 ? 100 : Math.floor((1000 * branches.filter((b) => took.has(b)).length) / branches.length) / 10);
  const without = (): string[] => slice.entries.filter((e) => ![...kept.values()].some((c) => c.entry === e));
  const behaviours = (): number => [...kept.values()].filter((c) => !isNamesCase(c)).length;
  const programRuns = (): number => [...kept.values()].filter((c) => c.entry === undefined).length;
  // Asked for, never required: a program that waits for the network gives no result here. The statement and the question before a cut-over say how many there are.
  const wantsRuns = (): boolean => slice.program !== undefined && programRuns() < MIN_CASES.command;
  const shortOf = (): string[] => {
    const why: string[] = [];
    if (behaviours() < floor) why.push(`${behaviours()} test(s) recorded, ${floor} needed`);
    if (without().length > 0) why.push(`no test for ${without().join(", ")}`);
    const silent = (slice.kind === "call" ? slice.entries : [undefined]).filter((e) => {
      const own = [...kept.values()].filter((c) => c.entry === e);
      return own.length > 0 && !own.some(visible);
    });
    if (silent.length > 0) why.push(`the tests see nothing happen in ${silent.map((e) => e ?? slice.files[0]).join(", ")}, so they would pass on empty code`);
    // The same failure every time, with nothing printed or written, is a program that did not start (a missing module, say).
    const runs = slice.kind === "command" ? [...kept.values()] : [];
    const code = runs[0]?.want["exit"];
    if (code !== undefined && code !== 0 && runs.every((c) => c.want["exit"] === code && (c.want["stdout"] as Tagged).v === "" && !wrote(c)))
      why.push(`every run of ${slice.files[0]} ends with code ${String(code)}, prints nothing and writes nothing, so it was not seen to work`);
    const p = pct();
    if (p !== null && p < BRANCH_FLOOR_PCT) why.push(`the tests reach ${p}% of the old code's branches, ${BRANCH_FLOOR_PCT}% needed`);
    return why;
  };
  const progress = (): string => [took.size, without().length, Math.min(behaviours(), floor), Math.min(programRuns(), MIN_CASES.command)].join();
  add([...namesInputs(slice, (cases) => run(cases, false)), ...o.given]);
  let still = 0;
  for (let round = 1; o.propose; round++) {
    const missed = branches.filter((b) => !took.has(b));
    if (shortOf().length === 0 && ((missed.length === 0 && !wantsRuns()) || still > 0)) break;
    if (still >= NO_PROGRESS_ROUNDS) break;
    const before = progress();
    add(await o.propose({ round, branches_missed: missed, functions_without: without(), program_runs_missing: wantsRuns(), dropped: dropped.slice(-20) }));
    still = progress() === before ? still + 1 : 0;
  }
  return { cases: [...kept.values()], dropped, branch_pct: pct(), runtime: version, short_of: shortOf() };
}

// ---- the seal ----

/** Writes the recorded cases once and logs their hash. Refused when this slice was captured before, or when its new code already exists. */
export function sealTests(o: { repoDir: string; id: string; slice: Slice; log: TransformLog; tree: string; oldCommit: string; recording: Recording; runtime: Runtime; inputsFrom: string }): Captured {
  const { repoDir, id, slice, recording } = o;
  const had = readStatus(repoDir, id)?.slices.find((s) => s.slice === slice.id)?.captured;
  if (had) throw new Error(`the tests of ${slice.id} were already recorded and are never replaced`);
  const early = slice.switched.flatMap((f) => [newPath(slice, f), oldPath(f)]).find((f) => existsSync(join(o.tree, f)));
  if (early) throw new Error(`${early} exists already: the tests have to be recorded before the new code`);
  const text = recording.cases.map((c) => `${canonicalJson(c)}\n`).join("");
  const path = casesPath(id, slice.id, sha256(text));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) writeFileSync(path, text, { flag: "wx", mode: 0o400 });
  const captured = {
    slice: slice.id, tests: recording.cases.length, held_out: holdoutSplit(slice.id, recording.cases.filter((c) => !isNamesCase(c)).map((c) => c.case), { ratio: HELD_OUT_SHARE, min: MIN_CASES.call }),
    sha256: sha256(text), old_commit: o.oldCommit, runtime: recording.runtime, python: o.runtime.python, python2: o.runtime.python2, branch_pct: recording.branch_pct, inputs_from: o.inputsFrom, dropped: recording.dropped.length,
    program_runs: slice.program === undefined ? null : recording.cases.filter((c) => c.entry === undefined).length,
    classes: recording.cases.filter(isNamesCase).flatMap((c) => pairsOf(c.want)).filter(([name, v]) => v === A_CLASS && !name.includes(".")).map(([name]) => name),
  };
  const e = o.log.append("slice.captured", captured);
  return { ...captured, at: e.ts };
}

/** The slice's tests as they were sealed. Throws when the file is not the one the log records. */
export function sealedTests(id: string, captured: Captured): CapturedCase[] {
  const path = casesPath(id, captured.slice, captured.sha256);
  if (!existsSync(path)) throw new Error(`the recorded tests of ${captured.slice} are not on this machine (${path}): go on where they were recorded, or start again`);
  const text = readFileSync(path, "utf8");
  if (sha256(text) !== captured.sha256) throw new Error(`the recorded tests of ${captured.slice} were changed after they were sealed`);
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as CapturedCase);
}
