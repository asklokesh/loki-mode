// transform/replay.ts: runs recorded cases against one checkout and says what each one did, and whether two results are the same.
// The old system and the new code go through the same function, so nothing but the code differs between the two sides.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import { repoCodeEnv } from "../util/credential_env.ts";
import type { Side } from "./record.ts";
import { type Slice, switchVariable } from "./slices.ts";

/** The program that calls Python functions (it runs on Python 2.7 and 3). */
export const PY_CALLS = join(REPO_ROOT, "autonomy", "lib", "transform", "py_calls.py");
const COMMAND_TIMEOUT_MS = 60_000;

/** A value with its type, as autonomy/lib/transform/py_calls.py writes it. */
export interface Tagged { t: string; v?: unknown; type?: string; base?: Tagged }
/** One input: a function with its arguments, or (no entry) a program with its arguments, standard input and files in its folder. */
export interface CaseInput {
  case: string;
  entry?: string;
  args?: Tagged[] | string[];
  kwargs?: Record<string, Tagged>;
  stdin?: string;
  files?: Record<string, string>;
}
export type Outcome = Record<string, unknown>;
export interface CaseResult { case: string; got?: Outcome; error?: string; unsupported?: string[]; took?: string[] }
export interface Replay { runtime: string; branches: string[]; results: CaseResult[] }

export interface ReplayOptions {
  /** The checkout the cases run against. */
  tree: string;
  slice: Slice;
  cases: readonly CaseInput[];
  /** Which side each slice's switch picks. Empty: the system before any switch. */
  sides: Readonly<Record<string, Side>>;
  /** The Python that runs the code. */
  python: string;
  /** Count the branches of the slice's files. */
  branches?: boolean;
}

function textOrBytes(data: Buffer): Tagged {
  const text = data.toString("utf8");
  return Buffer.from(text, "utf8").equals(data) ? { t: "text", v: text } : { t: "bytes", v: data.toString("base64") };
}

function filesIn(folder: string): Record<string, Tagged> {
  const out: Record<string, Tagged> = {};
  for (const rel of readdirSync(folder, { recursive: true, encoding: "utf8" }).sort()) {
    const full = join(folder, rel);
    if (statSync(full, { throwIfNoEntry: false })?.isFile()) out[rel] = textOrBytes(readFileSync(full));
  }
  return out;
}

function runCommand(o: ReplayOptions, c: CaseInput, env: NodeJS.ProcessEnv): CaseResult {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "loki-run-")));
  try {
    for (const [rel, body] of Object.entries(c.files ?? {})) {
      const path = join(folder, rel);
      if (relative(folder, path).startsWith("..")) return { case: c.case, error: `the input file ${rel} is outside the case's folder` };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
    const runner = o.slice.kind === "call" || o.slice.runner === "python" ? o.python : o.slice.runner!;
    const r = spawnSync(runner, [join(o.tree, o.slice.program ?? o.slice.files[0]!), ...((c.args ?? []) as string[])], {
      cwd: folder, env, input: c.stdin ?? "", timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error) return { case: c.case, error: (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `no result after ${COMMAND_TIMEOUT_MS / 1000} seconds` : `${runner}: ${r.error.message}` };
    if (r.status === null) return { case: c.case, error: `the program was stopped by ${r.signal}` };
    const got = canonicalJson({ exit: r.status, stdout: textOrBytes(r.stdout), files: filesIn(folder) });
    return { case: c.case, got: JSON.parse(got.replaceAll(o.tree, "{tree}").replaceAll(folder, "{cwd}")) as Outcome, unsupported: [], took: [] };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const versionOf = (program: string): string => {
  const r = spawnSync(program, ["--version"], { encoding: "utf8", env: repoCodeEnv(), timeout: 10_000 });
  const first = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").find((l) => /\d/.test(l));
  return first?.trim() ?? program;
};

/** The environment both sides run in: no credentials (the new side was written by a session), a fixed zone, locale and hash order, and the switches. */
function replayEnv(sides: ReplayOptions["sides"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...repoCodeEnv(), TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", PYTHONHASHSEED: "0", PYTHONDONTWRITEBYTECODE: "1" };
  for (const [id, side] of Object.entries(sides)) env[switchVariable({ id })] = side;
  return env;
}

/** Runs every case and returns one result per case, in order. A case with no result carries the reason; this never throws for one. */
export function replay(given: ReplayOptions): Replay {
  const o = { ...given, tree: realpathSync(given.tree) };
  const env = replayEnv(o.sides);
  if (o.slice.kind === "command") {
    const runner = o.slice.runner === "python" ? o.python : o.slice.runner!;
    return { runtime: versionOf(runner), branches: [], results: o.cases.map((c) => runCommand(o, c, env)) };
  }
  const dir = mkdtempSync(join(tmpdir(), "loki-calls-"));
  try {
    const input = join(dir, "cases.jsonl");
    const output = join(dir, "out.jsonl");
    writeFileSync(input, o.cases.filter((c) => c.entry !== undefined).map((c) => `${JSON.stringify(c)}\n`).join(""));
    const files = o.branches ? ["--files", o.slice.files.join(",")] : [];
    const r = spawnSync(o.python, [PY_CALLS, "--root", o.tree, "--cases", input, "--out", output, ...files], { cwd: dir, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const lines = existsSync(output) ? readFileSync(output, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as CaseResult & Partial<Replay> & { took?: string[] }) : [];
    const head = lines.shift();
    const why = r.error?.message ?? String(r.stderr ?? "").trim().split("\n").at(-1) ?? "";
    const byId = new Map(lines.map((l) => [l.case, l]));
    const results = o.cases.map((c) => (c.entry === undefined ? runCommand(o, c, env) : byId.get(c.case)) ?? { case: c.case, error: `not run: ${why || "the caller ended early"}` });
    return { runtime: head?.runtime ?? versionOf(o.python), branches: head?.branches ?? [], results };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Python 2 wrote text as bytes, so a slice captured there compares strings by their content. */
function byContent(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(byContent);
  if (v === null || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (o["t"] === "bytes") return textOrBytes(Buffer.from(String(o["v"]), "base64"));
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, byContent(x)]));
}

const short = (v: unknown): string => {
  const s = v === undefined ? "nothing" : canonicalJson(v);
  return s.length > 200 ? `${s.slice(0, 200)}...` : s;
};

/** Null when the result is exactly the recorded one, else the first thing that differs. A result that is missing or cannot be compared is a difference. */
export function difference(want: Outcome, r: CaseResult, python2 = false): string | null {
  if (!r.got) return r.error ?? "no result";
  if (r.unsupported?.length) return `gives a ${r.unsupported.join(", ")}, which cannot be compared`;
  const shape = python2 ? byContent : (v: unknown): unknown => v;
  for (const part of [...new Set([...Object.keys(want), ...Object.keys(r.got)])].sort()) {
    const a = shape(want[part]);
    const b = shape(r.got[part]);
    if ((part in want) !== (part in r.got) || canonicalJson(a) !== canonicalJson(b)) return `${part}: the old system gave ${short(want[part])}, this gives ${short(r.got[part])}`;
  }
  return null;
}
