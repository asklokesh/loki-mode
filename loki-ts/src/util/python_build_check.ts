// Python test invocation and build fact for the engine10 / TS gate path.
// Ported from the former autonomy/run.sh (S3, cost program; removed in
// v11.232.0): _loki_run_pytest_with_timeout (python3 -m pytest, unittest
// fallback on exit 5) and the enforce_build_check python3 -m compileall arm.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "./shell.ts";
import type { ShellOpts, ShellResult } from "./shell.ts";

export type PyExec = (argv: readonly string[], opts: ShellOpts) => Promise<ShellResult>;

export type PytestOutcome = {
  exitCode: number;
  output: string;
  runner: "pytest" | "unittest";
};

const SKIP_DIRS = new Set([".loki", ".git", "node_modules", ".venv", "venv", "__pycache__"]);
const ZERO_TESTS_MARKER = /^(Ran 0 tests|NO TESTS RAN$)/m;

/** True when output positively says zero tests ran (the former run.sh grep -qE '^(Ran 0 tests|NO TESTS RAN$)'). */
export function ranZeroTests(output: string): boolean {
  return ZERO_TESTS_MARKER.test(output);
}

function walk(dir: string, depth: number, pred: (name: string) => boolean): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isFile() && pred(e.name)) return true;
  }
  if (depth <= 0) return false;
  for (const e of entries) {
    if (e.isDirectory() && !SKIP_DIRS.has(e.name) && walk(join(dir, e.name), depth - 1, pred)) return true;
  }
  return false;
}

/** Any .py file within four levels, outside tooling dirs (the former run.sh build-check find -maxdepth 4). */
export function hasPythonSources(cwd: string): boolean {
  return walk(cwd, 3, (n) => n.endsWith(".py"));
}

/**
 * Pytest argv. Bare `pytest` does not put the cwd on sys.path, so root-level
 * modules imported from tests/ raise ModuleNotFoundError (a false RED);
 * `python3 -m pytest` adds cwd. Bare binary only when python3 cannot import pytest.
 */
export function pytestArgv(pytestImportable: boolean, args: readonly string[]): string[] {
  return pytestImportable ? ["python3", "-m", "pytest", ...args] : ["pytest", ...args];
}

/** Stdlib discovery args after the interpreter; check_result.ts reuses them for the unittest full suite. */
export const UNITTEST_DISCOVER_ARGS: readonly string[] = ["-m", "unittest", "discover", "-p", "test_*.py"];

export type PythonBuildFact = {
  status: "verified" | "failed" | "not_applicable";
  command: string;
  exitCode: number | null;
  durationSec?: number | null;
};

/**
 * Build fact for a manifest-less python tree: byte-compile every module
 * (syntax and import-time constants), pycache redirected out of the repo.
 * A tree with package.json or no python sources is not_applicable here; the
 * caller keeps its own honest not_run for other stacks.
 */
export async function pythonBuildCheck(
  tree: string,
  pycacheDir: string,
  opts: { exec?: PyExec; timeoutMs?: number } = {},
): Promise<PythonBuildFact> {
  const command = "python3 -m compileall -q .";
  if (existsSync(join(tree, "package.json")) || !hasPythonSources(tree)) {
    return { status: "not_applicable", command, exitCode: null };
  }
  const exec = opts.exec ?? run;
  const r = await exec(
    ["python3", "-m", "compileall", "-q", "-x", "(^|/)(\\.loki|\\.git|node_modules|\\.venv|venv)(/|$)", "."],
    { cwd: tree, timeoutMs: opts.timeoutMs ?? 120_000, env: { PYTHONPYCACHEPREFIX: pycacheDir } },
  );
  return { status: r.exitCode === 0 ? "verified" : "failed", command, exitCode: r.exitCode };
}

