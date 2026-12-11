// loki-ts/src/engine10/modernize/oracle/java.ts -- M-11: Java 8 to 21 oracle capture
// (docs/v10/MODERNIZE.md sections 3.2, 7; resolves each unit file's package via the M-04 graph in
// ../lang/java.ts). Every verdict is a pure function over the raw files autonomy/lib/modernize/
// java_capture.sh writes (status.json, jacoco.xml, replay1.jsonl, replay2.jsonl): the script only
// runs tools, this module decides what is proven. Output paths follow types.ts's oracleDir.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PACKAGE_RE, buildJavaGraph } from "../lang/java.ts";

/** Fully-qualified class names for a unit's files, reusing M-04's .java filtering (graph.nodes). */
export function unitClassesFromGraph(repoDir: string, files: readonly string[]): string[] {
  const { graph } = buildJavaGraph(repoDir, files);
  return graph.nodes.map((n) => {
    const src = readFileSync(join(repoDir, n.id), "utf8");
    const pkg = PACKAGE_RE.exec(src)?.[1];
    const cls = basename(n.id, ".java");
    return pkg ? `${pkg}.${cls}` : cls;
  });
}

/** found:false means the script binary is missing, distinct from the script reporting no JDK 8
 *  (a normal outcome). Mirrors codemod.ts's CommandRunner so tests inject it the same way. */
export interface CommandResult {
  found: boolean;
  code: number | null;
}
export type CommandRunner = (cmd: string, args: string[], cwd: string) => CommandResult;

export const realCommandRunner: CommandRunner = (cmd, args, cwd) => {
  // env explicit, never inherited bare (tests/runner/spawn_env_guard.test.ts, BACKLOG 149).
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: process.env });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") return { found: false, code: null };
  return { found: true, code: r.status };
};

export interface JavaCase {
  method: string;
  args: unknown[];
  return: unknown;
  exc: { type: string } | null;
  stdout: string;
  not_proven: string[];
}

export interface CoverageResult {
  unit: string;
  entries: string[];
  cases: number;
  branches_total: number;
  branches_taken: number;
  branch_pct: number | null; // null = not measured (section 3.2); never rounds up to 100
  missing: never[]; // ponytail: report-level counters only; parse <line> elements once a real JaCoCo run exists
}

export interface JavaCaptureResult {
  proven: boolean; // false whenever notProven is non-empty (section 3.2 honest-verdict rule)
  notProven: string[];
  caseCount: number;
  nondeterministicCount: number;
  coverage: CoverageResult;
  casesPath: string;
  coveragePath: string;
}

export interface JavaCaptureOpts {
  repoDir: string;
  outDir: string; // oracleDir(repoDir, mid, unit) from types.ts, caller's job to build
  unitDir: string; // directory of the unit's .java sources, passed to java_capture.sh
  unitFiles: readonly string[]; // the unit's repo-relative .java paths (cluster.ts Unit.nodes);
  // fully-qualified class names are derived via unitClassesFromGraph (M-04), never re-typed
  testClasspath?: string;
  runner?: CommandRunner;
}

