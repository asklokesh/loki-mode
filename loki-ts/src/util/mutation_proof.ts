// T2 mutation proof v1: after a VERIFIED verdict, re-run the recorded Wall tests on a temporary worktree of the base
// (pre-fix) tree. The Wall test files are applied, the fix's source changes are not. Data-only helper (D42, lives in util/ to stay out of the e10ext and features line caps): the test
// runner is injected by seal.ts, so this file imports nothing from stages/. proof_facts.ts passes the observed cases to label_gate.ts. With requireAssertion, only files in failed supply evidence.
import { startStep } from "./steps.ts";
import { checkCommand } from "../runner/container_check.ts";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { safeGit } from "./safe_git.ts";
import { readScopeText } from "./run_cap.ts";
import { type FailureClass, sameCode, sealedWallCopy, sealedWallDir } from "./check_result.ts";
import { NO_STUB_LANGUAGE, type Stub, stubLanguage, stubsFor } from "./base_stubs.ts";
import { langOf, maskCode, type Span, symbolSpans } from "./context_pack.ts";
import { escapeRegex } from "./regex_escape.ts";

export type MutationOutcome = "yes" | "no" | "inconclusive";
/** Why one of the change's tests failed on the base commit, and what it did there with stand-ins for the names the change adds (#890). `counted`: it is a
 *  fail-before: it failed on an assertion, also with every added name it calls in place. */
export interface FailBefore { test: string; class: FailureClass; with_stubs?: FailureClass | "passes" | "did not run" | typeof NO_STUB_LANGUAGE; counted: boolean }
/** What one test file printed on the base commit, and with the stand-ins in place, with the temporary worktree's path taken off. */
/** `there`: how the file did on the change's own code in that same worktree, with the base commit still checked out and without what the change made up (MutationInput.madeUp). */
export interface BaseRun { first: string; exactHead?: boolean; stubbed?: string; there?: "did not run" | { passed: boolean; said: string } }
export interface MutationProof { /** per file that was red on the base commit: util/proof_facts.ts reads the failing statements out of it */ runs?: Record<string, BaseRun>; /** per failed file, the cases that failed on the base commit (#873) */ ids?: Record<string, string[]>; fail_before?: FailBefore[]; outcome: MutationOutcome; line: string; failed?: string[]; before?: ProofBefore[]; } // before (AWE-2): each failed file's own base-run output lines, for the proof card; display only, never a verdict input
export interface ProofBefore { file: string; lines: string[]; } // failed: the files whose run failed on the base (serially confirmed), for a caller that must know WHICH test discriminates
export interface MutationTest { runner: string; path: string; }
/** Runs one command with the services its test needs; status null is no result (proof_rerun.ts servedLikeCheck). */
export type ServedRun = (c: { cmd: string; args: string[]; cwd: string; env: Record<string, string>; ms: number }) => Promise<{ status: number | null; output: string }>;
export interface MutationRunner { /** run() of one file, its command run by `by` */ runServed?(dir: string, file: MutationTest, by: ServedRun, ms: number): Promise<{ pass: number; fail: number; not_run?: number; assertFail?: number }>; lastIds?: Record<string, string[]>; lastOut?: Record<string, string>; lastClass?: Record<string, FailureClass>; lastFailLines?: Record<string, string[]>; run(dir: string, files: MutationTest[]): { pass: number; fail: number; not_run?: number; assertFail?: number }; withEnv?(env: Record<string, string>): MutationRunner; /* BASE-SEES-HEAD: the same runner with extra env (editableBaseEnv) */ runEach?(dir: string, files: MutationTest[], jobs: number, corroborate: boolean, remaining?: () => number): Promise<({ pass: number; fail: number; not_run?: number } | undefined)[]>; } // runEach: same per-file result, a few files at once
const envJobs = (raw: string | undefined): number => { const n = Number.parseInt(raw ?? "", 10); return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : 1; }; // LOKI_MUTATION_PROOF_JOBS: default 1 = serial (as LOKI_E10_BASE_JOBS / LOKI_E10_VERIFY_JOBS). Opt-in >1 is faster but can give a false "yes" on a Wall test with side effects outside the worktree. Above 1 the files run at once and every file that failed there is run again alone (#737), so the proof list matches the serial run's.
export interface AssertionProbe { source: string; text: string; marker: string }
const guardCode = /\b(?:if|else|return|switch|match|try|catch|except|for|while|break|continue|yield|and|or|forEach|map|every|some|filter|reduce)\b|&&|\|\||\?/;
const assertionSites = (py: boolean) => py ? /\b(?:self\.assert\w+\s*(?=\()|assert\b)/g : /(?<![\w$.])(?:assert(?:\.\w+)*|expect|strictEqual|deepStrictEqual|equal|ok)\s*(?=\()/g;
const goSites = () => /\b([A-Za-z_]\w*)\.(?:Errorf?|Fatalf?|Fail(?:Now)?)\s*\(/g;
/** An edited file has no recorded failure location. For conditional tests
 * require a separate observation of each supported original comparison.
 * No identifiable sites, ambiguous syntax or too many sites stays unknown. */
export function priorAssertionLines(runner: string, source: string): number[] | null {
  const py = runner === "pytest" || runner === "unittest", go = runner === "go", rust = runner === "cargo";
  const code = maskCode(source, py ? "py" : go ? "go" : rust ? "rs" : "ts");
  if (rust) return guardCode.test(code) || /\b(?:loop|break)\b/.test(code) ? null : [];
  if (go ? goAssertionProbe(source, 0) === "straight" : !guardCode.test(code)) return [];
  const lines: number[] = [];
  for (const [i, row] of code.split("\n").entries()) {
    if (!(go ? goSites() : assertionSites(py)).test(row)) continue;
    if (lines.length >= 8) return null;
    lines.push(i + 1);
  }
  return lines.length ? lines : null;
}
/** A Go comparison normally reports a failure inside an if. On the copy
 * only, invert that one condition and stop on the same line when the guard
 * evaluates to false. An earlier return or an empty loop cannot fire it. */
function goAssertionProbe(source: string, line: number): AssertionProbe | "straight" | null {
  const code = maskCode(source, "go");
  const other = /\b(?:return|switch|select|for|break|continue|goto|defer|go)\b/.test(code);
  if (!other && !/\bif\b/.test(code)) return "straight";
  const rows = code.split("\n"), row = rows[line - 1];
  if (!row || row.length > 4096) return null;
  const calls = [...row.matchAll(goSites())];
  if (calls.length !== 1) return null;
  const call = rows.slice(0, line - 1).reduce((n, s) => n + s.length + 1, 0) + calls[0]!.index!;
  const offset = Math.max(0, call - 4096), before = code.slice(offset, call), guard = /\bif\b[^{}\n]*\{\s*$/.exec(before);
  if (!guard) return null;
  const at = offset + Math.max(guard.index + 2, before.lastIndexOf(";") + 1), end = offset + before.lastIndexOf("{");
  // A false conjunction might not have evaluated its second operand.
  if (at >= end || code.slice(at, end).includes("&&")) return null;
  if (!other && !/\bif\b/.test(code.slice(0, offset + guard.index))) return "straight";
  const nonce = randomBytes(12).toString("hex");
  const text = source.slice(0, at) + " !(" + source.slice(at, end) + ") " + source.slice(end, call) +
    calls[0]![1] + '.Fatal("LOKI_CHECK_" + "' + nonce + '"); ' + source.slice(call);
  return { source, text, marker: "LOKI_CHECK_" + nonce };
}
/** A named pass may skip its old failing statement. A direct synchronous
 * assertion under control flow has to fire a second time in a disposable
 * copy. Throw only AFTER it returns. No complete marker occurs in the source,
 * so a traceback quoting the changed line cannot satisfy this control. */
export function assertionProbe(runner: string, source: string | null, line: number): AssertionProbe | "straight" | null {
  const py = runner === "pytest" || runner === "unittest";
  if (!py && runner !== "go" && !/^(?:node|jest|vitest|bun)$/.test(runner)) return "straight";
  if (!source || source.length > 1_000_000) return null;
  if (runner === "go") return goAssertionProbe(source, line);
  const code = maskCode(source, py ? "py" : "ts");
  if (!guardCode.test(code)) return "straight";
  const rows = code.split("\n"), row = rows[line - 1];
  if (!row || row.length > 4096) return null;
  const sites = [...row.matchAll(assertionSites(py))];
  if (sites.length !== 1) return null;
  const nonce = randomBytes(12).toString("hex"), marker = "LOKI_CHECK_" + nonce, message = '"LOKI_CHECK_" + "' + nonce + '"';
  const start = sites[0]!.index!, lines = source.split("\n"), raw = lines[line - 1]!;
  if (py && sites[0]![0] === "assert") {
    if (/[;#\\]/.test(raw) || /\b(?:if|else|and|or)\b/.test(row.slice(start))) return null;
    lines[line - 1] = raw + "; raise AssertionError(" + message + ")";
  } else {
    // Follow a wrapped call across a few lines without crossing an unclosed expression.
    const span = rows.slice(line - 1, line + 31).join("\n").slice(0, 4096);
    const endOfCall = (open: number) => {
      let depth = 0;
      for (let p = open; p < span.length; p++)
        if (span[p] === "(") depth++; else if (span[p] === ")" && --depth === 0) return p + 1;
      return -1;
    };
    let end = endOfCall(start + sites[0]![0].length);
    if (end < 0) return null;
    if (!py && sites[0]![0].trim() === "expect") {
      const matcher = /^(?:\.not)?\.to\w+\s*\(/.exec(span.slice(end));
      if (!matcher) return null;
      end = endOfCall(end + matcher[0].length - 1);
    }
    if (end < 0 || /\b(?:if|else|and|or)\b|&&|\|\||\?/.test(span.slice(start, end))) return null;
    const wrap = py ? "(lambda _: (_ for _ in ()).throw(AssertionError(" + message + ")))" : "void (()=>{throw new Error(" + message + ")})";
    const count = span.slice(0, end).split("\n").length;
    const block = lines.slice(line - 1, line - 1 + count).join("\n");
    lines.splice(line - 1, count, block.slice(0, start) + wrap + "(" + block.slice(start, end) + ")" + block.slice(end));
  }
  return { source, text: lines.join("\n"), marker };
}
export interface MutationInput {
  repoDir: string; baseSha: string; runDir: string;
  /** Files written over the commit the tests run on. */
  overlay?: readonly { path: string; text: string }[];
  /** A veto-only replay. Verify the detached head's exact test before replacing it. */
  probe?: AssertionProbe;
  wallFiles: { path: string }[]; // sealed Wall files as recorded by wall.ts (absolute or repo-relative)
  checks: { name: string }[]; // verify's recorded checks, named `<runner>:<repo-relative path>`
  runner: MutationRunner | ((remainingMs: number) => MutationRunner); env?: NodeJS.ProcessEnv; timeoutS?: number;
  /** No Wall ran: the "wall files" are the run's own agent-authored test files, read byte-exact from this commit (never the sealed Wall copy or the working tree). */
  headSha?: string;
  /** Record individual case results on the complete change, distinct from a stand-in or a stripped change. */
  headRunner?: (remainingMs: number) => MutationRunner;
  /** Shared deadline across all batches of existing tests. */
  remainingMs?: () => number;
  /** Files that exist at the base: their BASE version must itself pass on the base tree first, else a red file (pre-existing, unrelated) would read as "fails without the fix". Such a file is dropped from the proof. */
  baseMustPass?: string[];
  /** A file counts in `failed` only when its base failure was an assertion (runner reports assertFail), never an import, collection or attribute error. */
  requireAssertion?: boolean;
  /** PROOF-TEST-SIDE (off by default, LOKI_E10_PROOF_TEST_SIDE=1 opts in; headSha mode only): test-side paths the change added, modified or deleted that are not themselves run (data files, fixtures), and, when there is any, the
   *  change's other non-code files, and its code files in which the diff declares or modifies no symbol (seal.ts proofSupport). Each is written byte-exact from headSha, or removed when `deleted`, after the test overlay, so the base run differs from
   *  the head run only in the change's code (testSideSupport builds the list). */
  supportFiles?: SupportFile[];
  /** #890, headSha mode only: the base commit's source files with a stand-in for every name the change adds. A test that failed because such a name is missing, or
   *  that names one, runs once more with them: it counts only when it still fails, on an assertion. */
  stubs?: readonly Stub[];
  /** `stubs` make the base commit look like the change (base_stubs.ts lookAlikes), so every test that failed there on an assertion runs once more with them, and once
   *  on the change in this same worktree: a test that reads the text of the code, the folder it runs in or the last commit tells the two apart and shows no behaviour. */
  looks?: boolean;
  /** The changed files whose text differs without what the change made up beside itself (base_stubs.ts withoutMadeUp): the run on the change has these. */
  madeUp?: readonly { path: string; text: string }[];
  /** The services and variables a test file's own check ran with, for its run on the base; null for a file that needed none. */
  served?: (path: string) => ServedRun | null;
}
/** PROOF-TEST-SIDE: one test-side path of the change. `mode` is its git mode at the head (100644, 100755, 120000 for a symlink): the overlay keeps the exec bit and the link. */
export interface SupportFile {
  path: string;
  deleted: boolean;
  mode?: string;
}
/** PROOF-TEST-SIDE (LOKI_E10_PROOF_TEST_SIDE, off by default, =1/on/true/yes opts in): the fail-then-pass base worktree gets the change's whole test side, not only the test files that ran. */
export const proofTestSideOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_PROOF_TEST_SIDE"] ?? "").trim()) /* stays opt-in: with it on, a data file that git credits to a symbol stays at base while its result line is applied, and a test then fails on base for a reason that is not the change's code (review 2026-11-21, shapes G2, DFd, DFd2, O, C); no per-file rule closes the class */;
/** PROOF-TEST-SIDE: the support files of a fail-then-pass proof from a `git diff-tree -r -z --raw --no-renames` listing (status line, path, status line, path, ...): every path with
 *  status A, M, T or D that `isSide` calls test side and that is not one of the `run` test files, with its head mode (the second field of the status line). [] with the knob off
 *  (only the run test files are copied, as before). */
export function testSideSupport(rawDiff: readonly string[], run: readonly string[], isSide: (rel: string) => boolean, env: NodeJS.ProcessEnv = process.env): SupportFile[] {
  if (!proofTestSideOn(env)) return [];
  const out: SupportFile[] = [], ran = new Set(run);
  for (let k = 0; k + 1 < rawDiff.length; k += 2) {
    const f = rawDiff[k]!.trim().split(" "), st = f.pop() ?? "", path = rawDiff[k + 1]!;
    if ((st === "A" || st === "M" || st === "T" || st === "D") && !ran.has(path) && isSide(path) && !out.some((s) => s.path === path)) out.push({ path, deleted: st === "D", ...(f[1] ? { mode: f[1] } : {}) });
  }
  return out;
}
/** A repo-relative path that stays inside the worktree: no absolute path, no `..` segment, and no existing ancestor that is a symlink (a linked node_modules or .venv points into the real repo). */
function insideWorktree(wt: string, rel: string): boolean {
  if (isAbsolute(rel) || rel.split("/").some((p) => p === ".." || p === "")) return false;
  const parts = rel.split("/");
  for (let n = 1; n < parts.length; n++) { const p = join(wt, ...parts.slice(0, n)); try { if (lstatSync(p).isSymbolicLink()) return false; } catch { return true; } }
  return true;
}
/** The extra environment of every proof run in a base worktree. The base version of an edited test runs first and would leave a compiled cache; the head bytes written next can be the same length in the same second, and the interpreter then runs the stale cache in place of the new source. */
export const PROOF_RUN_ENV: Record<string, string> = { PYTHONDONTWRITEBYTECODE: "1" };
const LABEL = "test fails without the fix: ";
const np = (reason: string): MutationProof => ({ outcome: "inconclusive", line: `${LABEL}inconclusive (${reason})` });
/** What the line says when a test started and neither passed nor failed: its program did not build. */
export const NO_RESULT = "the Wall command did not execute to a result";
const MAX_TOTAL_S = 40; // B2: seal stage limit is 60s; the whole proof (worktree add, every test, removal) must fit well inside it
/** Only a positive finite number of seconds is accepted from the env; anything else (negative, zero, NaN, Infinity, junk) falls back to 30. */
const envTimeoutS = (raw: string | undefined): number => { const n = Number(raw ?? 30); return Number.isFinite(n) && n > 0 ? n : 30; };
export const DEP_DIRS = ["node_modules", ".venv", "venv"];
/** Links each dependency dir the repo has, at the root and above every one of `files`, into the worktree `wt`. Returns the virtual environments it linked. */
export function linkDeps(repoDir: string, wt: string, files: readonly string[]): string[] {
  const venvs: string[] = [];
  for (const rel of files) {
    const parts = rel.split("/").slice(0, -1);
    for (let n = 0; n <= parts.length; n++) {
      const anc = parts.slice(0, n).join("/");
      for (const d of DEP_DIRS) {
        const src = join(repoDir, anc, d);
        const dst = join(wt, anc, d);
        if (!existsSync(src) || existsSync(dst)) continue;
        try {
          symlinkSync(src, dst);
          if (d !== "node_modules") venvs.push(src);
        } catch { /* the run decides */ }
      }
    }
  }
  return venvs;
}
/** BASE-SEES-HEAD: a linked .venv whose editable install (a .pth path line, or a path in a setuptools __editable__ finder) points into the live repo
 *  makes the base worktree import the HEAD sources, so a test that fails on the real base passes there and reads "no". The worktree's own copy of each
 *  such source dir goes first on PYTHONPATH, so the base run imports base code. {} when no linked venv names the repo. */
export function editableBaseEnv(repoDir: string, wt: string, venvs: string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const roots = new Set<string>([repoDir]); try { roots.add(realpathSync(repoDir)); } catch { /* as given */ }
  for (const r of [...roots]) roots.add(r.startsWith("/private/") ? r.slice("/private".length) : `/private${r}`);
  const mapped: string[] = [], add = (p: string): void => { for (const r of roots) if (p === r || p.startsWith(`${r}/`)) { const m = join(wt, relative(r, p)); if (existsSync(m) && !mapped.includes(m)) mapped.push(m); return; } };
  for (const v of venvs) {
    let libs: string[] = []; try { libs = readdirSync(join(v, "lib")).filter((n) => n.startsWith("python")).map((n) => join(v, "lib", n, "site-packages")); } catch { /* Windows layout or none */ }
    for (const sp of [...libs, join(v, "Lib", "site-packages")]) {
      let names: string[] = []; try { names = readdirSync(sp); } catch { continue; }
      for (const n of names) {
        const pth = n.endsWith(".pth"), finder = /^__editable__.*\.py$/.test(n); if (!pth && !finder) continue;
        let text = ""; try { text = readFileSync(join(sp, n), "utf8"); } catch { continue; }
        if (pth) for (const l of text.split("\n")) { const t = l.trim(); if (isAbsolute(t)) add(t); }
        else for (const m of text.matchAll(/["']((?:\/|[A-Za-z]:\\)[^"'\n]+)["']/g)) add(dirname(m[1]!)); // MAPPING = {"pkg": "<repo>/src/pkg"}: the dir that holds the package
      }
    }
  }
  if (!mapped.length) return {};
  const prev = (env["PYTHONPATH"] ?? "").trim();
  return { PYTHONPATH: [...mapped, ...(prev ? [prev] : [])].join(delimiter) };
}
const git = (cwd: string, args: string[], timeout = 30_000): { status: number } => { try { safeGit(cwd, args, { timeout }); return { status: 0 }; } catch { return { status: 1 }; } };

/** PROOF-COMPILED-BUDGET (LOKI_E10_PROOF_COMPILED_BUDGET, default on, =0 opts out): a proof whose tests run on a compiled stack (go, cargo, maven, gradle, javac,
 *  dotnet) gets MAX_TOTAL_S (40 s) by default instead of 30 s, still inside seal's 60 s limit; for go, the base worktree's test packages are compiled once
 *  (`go test -run ^$ -count=1 ./<pkg>`, no test runs) inside that same deadline before the timed runs. It only grants time: what counts as proof is unchanged. */
export const compiledBudgetOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_PROOF_COMPILED_BUDGET"] ?? "").trim());
const COMPILED_RUNNERS = new Set(["go", "cargo", "maven", "gradle", "javac", "dotnet"]);
/** The proof's whole budget in seconds: the caller's timeoutS, else LOKI_MUTATION_PROOF_TIMEOUT_S, else 40 s for a compiled stack (knob on) or 30 s; never above MAX_TOTAL_S. */
export function proofBudgetS(tests: readonly { runner: string }[], env: NodeJS.ProcessEnv = process.env, timeoutS?: number): number {
  const explicit = timeoutS ?? (env["LOKI_MUTATION_PROOF_TIMEOUT_S"] !== undefined ? envTimeoutS(env["LOKI_MUTATION_PROOF_TIMEOUT_S"]) : undefined);
  return Math.min(explicit ?? (compiledBudgetOn(env) && tests.some((t) => COMPILED_RUNNERS.has(t.runner)) ? MAX_TOTAL_S : envTimeoutS(undefined)), MAX_TOTAL_S);
}
export function warmGoBuild(wt: string, tests: readonly { runner: string; path: string }[], remaining: () => number): number {
  const dirs = [...new Set(tests.filter((t) => t.runner === "go").map((t) => { const d = dirname(t.path); return d === "." ? "./" : `./${d}`; }))];
  let n = 0;
  const warmed = startStep("go test -run ^$, to build the test packages before the timed run", wt);
  for (const d of dirs) { const ms = remaining() - 10_000; if (ms < 2_000) break; try { const at = checkCommand("go", ["test", "-run", "^$", "-count=1", d], { cwd: wt, timeoutMs: ms }); spawnSync(at.cmd, at.args, { cwd: wt, ...(at.env ? { env: at.env } : {}), timeout: ms, stdio: "ignore" }); n++; } catch { /* warming is best effort; the timed run decides */ } }
  warmed();
  return n;
}
/** Runs the proof. Never throws; the temp worktree is removed on every path with `git worktree remove --force <exact path>`. */
export async function mutationProof(i: MutationInput): Promise<MutationProof> {
  const rels = i.wallFiles.map((f) => (isAbsolute(f.path) ? relative(i.repoDir, f.path) : f.path));
  if (rels.length === 0) return np("no Wall tests");
  const tests = rels.flatMap((rel) => { const c = i.checks.find((k) => k.name.endsWith(`:${rel}`)); const idx = c ? c.name.indexOf(":") : -1; return c && idx > 0 ? [{ runner: c.name.slice(0, idx), path: rel }] : []; });
  if (tests.length === 0) return np("no recorded Wall test command");
  if (tests.length !== rels.length) return np("a Wall file has no recorded test command"); // N1
  const env0 = i.env ?? process.env, compiled = compiledBudgetOn(env0) && tests.some((t) => COMPILED_RUNNERS.has(t.runner));
  const budgetS = proofBudgetS(tests, env0, i.timeoutS); // PROOF-COMPILED-BUDGET: a compiled stack gets the whole cap by default (a cold go build of the base worktree took 32 s of a 30 s budget on go-chi/chi); an explicit budget still wins
  let deadline = Date.now() + budgetS * 1000; const remaining = (): number => Math.min(deadline - Date.now(), i.remainingMs?.() ?? Infinity);
  let parent: string | null = null, wt: string | null = null, added = false;
  try {
    parent = mkdtempSync(join(tmpdir(), "loki-mutproof-")); wt = join(parent, "wt");
    const add = git(i.repoDir, ["worktree", "add", "--detach", wt, i.baseSha], Math.max(1000, Math.min(30_000, remaining())));
    added = existsSync(wt) || add.status === 0;
    if (add.status !== 0) return np("could not create the base worktree");
    const srcs: [string, string | Buffer][] = [], reset = (): boolean => { // clean base tree for a confirming re-run: the concurrent run may have left files in the shared worktree; linked dependency dirs stay
      if (git(wt as string, ["reset", "-q", "--hard", i.baseSha]).status !== 0 || git(wt as string, ["clean", "-fdxq", ...DEP_DIRS.flatMap((d) => ["-e", d])]).status !== 0) return false;
      for (const [rel, src] of srcs) { mkdirSync(dirname(join(wt as string, rel)), { recursive: true }); writeFileSync(join(wt as string, rel), typeof src === "string" ? readFileSync(src) : src); }
      applySide(); return true; }; // PROOF-TEST-SIDE: the hard reset put the base data back (and restored deleted files), so the confirming re-run gets the test side again
    for (const f of i.overlay ?? []) { mkdirSync(dirname(join(wt, f.path)), { recursive: true }); writeFileSync(join(wt, f.path), f.text); }
    const side: { rel: string; buf: Buffer | null; mode: string }[] = [], applySide = (): void => { // buf null: the change deletes the path. Deletions first, then writes, each as a fresh entry (never through a leaf symlink)
      for (const e of side) if (e.buf === null) rmSync(join(wt as string, e.rel), { force: true });
      for (const e of side) if (e.buf !== null) {
        const dst = join(wt as string, e.rel); mkdirSync(dirname(dst), { recursive: true }); rmSync(dst, { force: true });
        if (e.mode === "120000") symlinkSync(e.buf.toString("utf8"), dst); else { writeFileSync(dst, e.buf); if (e.mode === "100755") chmodSync(dst, 0o755); } // a symlink's blob is its target; the exec bit as at the head
      } };
    // B1: the bare worktree has no installed dependencies; link each one that exists in the repo (root and every test file ancestor) so a missing package is never read as a failing test.
    const venvs = linkDeps(i.repoDir, wt, rels);
    const baseEnv = editableBaseEnv(i.repoDir, wt, venvs, i.env ?? process.env), envd = (r: MutationRunner): MutationRunner => (r.withEnv && Object.keys(baseEnv).length ? r.withEnv(baseEnv) : r); // BASE-SEES-HEAD
    if (compiled) warmGoBuild(wt, tests, remaining); // PROOF-COMPILED-BUDGET: compile the base worktree's go packages once, inside the same deadline, so the timed per-file runs reuse the build cache
    const runIn = async (r: MutationRunner, t: MutationTest): Promise<ReturnType<MutationRunner["run"]>> => { const by = i.served?.(t.path); return by && r.runServed ? r.runServed(wt as string, t, by, remaining()) : r.run(wt as string, [t]); };
    let active = tests; // the base version of an edited file runs on the pristine base before any overlay
    const bmp = new Set(i.baseMustPass ?? []);
    if (bmp.size > 0) {
      const pre = active.filter((t) => bmp.has(t.path)); if (pre.length > 0) { if (remaining() <= 0) return np("timeout"); const pr: (ReturnType<MutationRunner["run"]> | null)[] = []; for (const t of pre) pr.push(remaining() <= 0 ? null : await runIn(envd(typeof i.runner === "function" ? i.runner(remaining()) : i.runner), t)); if (pr.some((r) => !r)) return np("timeout"); const red = new Set(pre.filter((_, k) => !(pr[k]!.pass > 0 && pr[k]!.fail === 0 && (pr[k]!.not_run ?? 0) === 0)).map((t) => t.path)); active = active.filter((t) => !red.has(t.path)); if (active.length === 0) return np("the base version of each edited test file is not green on the base"); }
    }
    for (const rel of rels) { // sealed copy first (byte-exact what the run sealed), else the file in the working tree; headSha: the committed bytes
      if (i.probe) {
        const file = join(wt, rel), st = lstatSync(file);
        if (rels.length !== 1 || i.baseSha !== i.headSha || !st.isFile() || st.nlink !== 1 || rel !== relative(wt, file) ||
            realpathSync(file) !== join(realpathSync(wt), rel) || !readFileSync(file).equals(Buffer.from(i.probe.source))) return np("the test to observe changed");
        rmSync(file);
        writeFileSync(file, i.probe.text, { flag: "wx", mode: st.mode & 0o777 });
        continue;
      }
      if (i.headSha) { try { const buf = execFileSync("git", ["-C", i.repoDir, "show", `${i.headSha}:${rel}`], { maxBuffer: 16 << 20, timeout: 20_000 }); mkdirSync(dirname(join(wt, rel)), { recursive: true }); writeFileSync(join(wt, rel), buf); srcs.push([rel, buf]); continue; } catch { return np(`could not read ${rel} at the head commit`); } }
      const sealed = sealedWallCopy(i.runDir, rel);
      if (!existsSync(sealed) && existsSync(sealedWallDir(i.runDir))) return np(`sealed Wall copy missing: ${rel}`); // never substitute the working-tree file for a deleted sealed copy
      const src = existsSync(sealed) ? sealed : join(i.repoDir, rel);
      if (!existsSync(src)) return np(`Wall file missing: ${rel}`);
      mkdirSync(dirname(join(wt, rel)), { recursive: true }); writeFileSync(join(wt, rel), readFileSync(src)); srcs.push([rel, src]);
    }
    if (i.headSha) { // PROOF-TEST-SIDE: the rest of the change's test side (data files, fixtures, deletions), byte-exact from the head, so base and head differ only in non-test code
      for (const s of i.supportFiles ?? []) {
        if (remaining() <= 0) return np("timeout"); // one git show per path, and the widened list (seal.ts) can be long
        if (!insideWorktree(wt, s.path)) return np(`support path outside the base worktree: ${s.path}`);
        if (s.mode === "160000") return np(`support path is a submodule: ${s.path}`); // a gitlink has no bytes to copy; never half-apply the test side
        if (s.deleted) { side.push({ rel: s.path, buf: null, mode: "" }); continue; }
        try { side.push({ rel: s.path, mode: s.mode ?? "100644", buf: execFileSync("git", ["-C", i.repoDir, "show", `${i.headSha}:${s.path}`], { maxBuffer: 16 << 20, timeout: 20_000 }) }); } catch { return np(`could not read ${s.path} at the head commit`); }
      }
      applySide();
    }
    const began = Date.now(); let pass = 0, fail = 0, notRun = 0; const roots = [...new Set([realpathSync(wt), wt])].sort((a, b) => b.length - a.length);
    if (remaining() <= 0) return np("timeout");
    const mk = (): MutationRunner => envd(typeof i.runner === "function" ? i.runner(remaining()) : i.runner), jobs = envJobs((i.env ?? process.env)["LOKI_MUTATION_PROOF_JOBS"]), first = mk();
    const par = jobs > 1 && active.length > 1 && first.runEach !== undefined && !active.some((t) => i.served?.(t.path));
    const lines: Record<string, string[]> = {}, classes: Record<string, FailureClass> = {}, idsOf: Record<string, string[]> = {}, runs: Record<string, BaseRun> = {}, runOne = async (t: MutationTest, stubbed = false): Promise<ReturnType<MutationRunner["run"]>> => { const r = mk(), x = await runIn(r, t); const l = r.lastFailLines?.[t.path], cl = r.lastClass?.[t.path]; if (cl) classes[t.path] = cl; const said = r.lastOut?.[t.path]; if (said !== undefined) { const text = roots.reduce((x, d) => x.split(`${d}/`).join(""), said); if (stubbed) runs[t.path] = { first: "", ...runs[t.path], stubbed: text }; else runs[t.path] = { first: text }; } if (r.lastIds?.[t.path]) idsOf[t.path] = r.lastIds[t.path]!; if (x.fail > 0 && l?.length) lines[t.path] = l; return x; }; // AWE-2: a serial run's failing output lines
    const rs: ({ pass: number; fail: number; not_run?: number } | null | undefined)[] = par ? await first.runEach!(wt, active, jobs, false, remaining) : []; if (!par) for (const t of active) rs.push(remaining() <= 0 ? null : await runOne(t));
    if (rs.some((r) => !r)) return np("timeout");
    if (par && remaining() <= 0) return np("timeout"); // concurrent path: a passed deadline is a timeout before any verdict
    // A concurrent fail is not authoritative (children share the temp worktree): it counts only if it reproduces serially. #737: EVERY concurrent failure is
    // confirmed, so the proof list (failed, before, cases) is the serial path's list whatever LOKI_MUTATION_PROOF_JOBS is; stopping at the first confirmed
    // file left one file where the serial path left three, and seal.ts's relevance filter could then drop that one (a false hold behind the opt-in knob).
    // When the deadline passes or the reset fails after at least one failure is confirmed, confirming stops there and what is confirmed is kept.
    const names = [...new Set((i.stubs ?? []).flatMap((s) => s.names.map((n) => n.slice(n.lastIndexOf(".") + 1))))];
    const asksFor = (rel: string): boolean => {
      let src = "";
      try { src = readFileSync(join(wt as string, rel), "utf8"); } catch { return false; }
      return names.some((n) => new RegExp(`(?<![\\w$])${escapeRegex(n)}(?![\\w$])`).test(src));
    };
    /** #890: the class of every base failure, and one more run with stand-ins for a test that names what the change adds. Changes `rs` for the files it decides. */
    const stubRuns = async (): Promise<FailBefore[]> => {
      const out: FailBefore[] = [];
      const stubs = (i.stubs ?? []).filter((s) => !rels.includes(s.path) && !side.some((x) => x.rel === s.path)); // a file already here as the change leaves it needs no stand-in
      const todo: number[] = [];
      for (const [k, t] of active.entries()) {
        const cls = classes[t.path];
        const r = rs[k]!;
        if (!cls || (r.fail === 0 && cls !== "missing name")) continue;
        const asserted = ((r as { assertFail?: number }).assertFail ?? 0) > 0;
        out.push({ test: t.path, class: cls, counted: asserted });
        const asks = asksFor(t.path);
        if ((!i.headSha && !i.stubs) || (cls !== "missing name" && !(asserted && (asks || i.looks)))) continue;
        if (stubLanguage(t.path) === null && (cls === "missing name" || asks)) out[out.length - 1]!.with_stubs = NO_STUB_LANGUAGE;
        else if (stubs.length > 0) todo.push(k);
      }
      for (const k of todo) {
        const t = active[k]!;
        const f = out.find((x) => x.test === t.path)!;
        const ready = remaining() > 0 && reset();
        if (ready) for (const s of stubs) {
          mkdirSync(dirname(join(wt as string, s.path)), { recursive: true });
          writeFileSync(join(wt as string, s.path), s.text);
        }
        delete classes[t.path];
        const x = ready ? await runOne(t, true) : null;
        f.with_stubs = !x ? "did not run" : x.pass > 0 && x.fail === 0 ? "passes" : classes[t.path] ?? "did not run";
        if (f.class === "assertion") f.counted = f.with_stubs !== "passes" && f.with_stubs !== "did not run"; // it already failed on an assertion of its own
        else f.counted = (x?.assertFail ?? 0) > 0;
        if (f.class !== "assertion" && f.counted) rs[k] = x;
        else if (!f.counted) rs[k] = { ...rs[k]!, assertFail: 0 } as (typeof rs)[number];
      }
      return out;
    };
    /** The change's own code in this worktree, for each file that still counts. A file that was given a new, empty service has a second reason to fail without the change
     *  (its check on the change may have run on a service somebody filled first), so one that does not pass here is no result at all. */
    let unfilled = false;
    const sameRuns = async (): Promise<void> => {
      const todo = active.flatMap((t, k) => (rs[k]!.fail > 0 && (i.looks || i.headRunner || i.served?.(t.path)) ? [k] : [])); if (!i.headSha || todo.length === 0) return;
      const restore = (args: string[]) => remaining() > 0 && git(wt as string, args, Math.min(30_000, Math.max(1, remaining()))).status === 0;
      const at = wt as string, restoreHead = () => restore(["reset", "-q", "--hard", i.baseSha]) && restore(["clean", "-fdxq", ...DEP_DIRS.flatMap((d) => ["-e", d])]) && restore(["restore", `--source=${i.headSha}`, "--staged", "--worktree", "--", ":/"]);
      const laidOnce = !i.headRunner && restoreHead();
      for (const k of todo) {
        const t = active[k]!, record = runs[t.path];
        // Capture the exact head on a fresh copy per file. The normal same-folder
        // replay suffices unless it will replace code to test what a check reads.
        const exact = !i.madeUp?.length && i.headRunner;
        if (i.headRunner && !exact && record) {
          const x = restoreHead() && remaining() > 0 ? await runIn(envd(i.headRunner(remaining())), t) : null;
          record.exactHead = !!x && x.pass > 0 && !x.fail && !x.not_run && remaining() > 0;
        }
        const laid = i.headRunner ? restoreHead() : laidOnce;
        const r = exact && laid && remaining() > 0 ? envd(exact(remaining())) : mk();
        if (laid) for (const s of i.madeUp ?? []) writeFileSync(join(at, s.path), s.text);
        const x = laid && remaining() > 0 ? await runIn(r, t) : null, passed = !!x && x.pass > 0 && x.fail === 0 && (x.not_run ?? 0) === 0;
        if (exact && record) record.exactHead = passed && remaining() > 0;
        if (i.looks && runs[t.path]) runs[t.path]!.there = !x || (!passed && x.fail === 0) ? "did not run" : { passed, said: roots.reduce((y, d) => y.split(`${d}/`).join(""), r.lastOut?.[t.path] ?? "") };
        if (!passed && i.served?.(t.path)) { rs[k] = { pass: 0, fail: 0, not_run: 1 }; unfilled = true; }
      }
    };
    let sure = rs.length, confirmed = 0; // results at index >= sure are concurrent and not confirmed
    if (par) for (let k = 0; k < rs.length; k++) if (rs[k]!.fail > 0) { if (remaining() <= 0) { if (confirmed > 0) { sure = k; break; } return np("timeout"); } if (!reset()) { if (confirmed > 0) { sure = k; break; } return np("could not reset the base worktree"); } rs[k] = await runOne(active[k]!); if (rs[k]!.fail > 0) confirmed++; }
    if (i.looks) deadline = Math.max(deadline, Date.now() + 2 * (Date.now() - began) + 3_000); // the two runs that tell what a test looks at get as long as the first one took: a slow suite is not held for its time
    const failBefore = await stubRuns();
    await sameRuns();
    for (const r of rs) { pass += r!.pass; fail += r!.fail; notRun += r!.not_run ?? 0; }
    const shown = { runs, ...(failBefore.length ? { fail_before: failBefore } : {}) };
    const onlyNames = !!i.headSha && failBefore.length > 0 && failBefore.every((f) => f.with_stubs === "passes") && !active.some((t, k) => rs[k]!.fail > 0 && !failBefore.some((f) => f.test === t.path));
    if (onlyNames) return { ...shown, outcome: "no", line: `${LABEL}no (${i.looks && !failBefore.some((f) => f.class === "missing name" || asksFor(f.test)) ? "its tests pass on the old code once that looks like the change: they show how the change looks, not what it does" : "with a stand-in for each name the change adds, its tests pass on the old code: they show that a name is new, not what it does"})` };
    if (unfilled && fail === 0) return np("with a new, empty service the test does not pass on the change either, so failing without it shows nothing");
    if (remaining() <= 0 && fail === 0) return np("timeout");
    const failed = active.filter((_, k) => k < sure && rs[k]!.fail > 0 && (!i.requireAssertion || ((rs[k] as { assertFail?: number }).assertFail ?? 0) > 0)).map((t) => t.path);
    const before = failed.map((file) => ({ file, lines: lines[file] ?? [] })); // [] lines: the card says "not recorded", never a paraphrase
    if (fail > 0) return { ...shown, ids: Object.fromEntries(failed.map((f) => [f, idsOf[f] ?? []])), outcome: "yes", line: `${LABEL}yes`, failed, ...(before.length ? { before } : {}) };
    if (pass > 0 && notRun === 0) return { outcome: "no", line: `${LABEL}no (warning: the Wall tests also pass on the old code)` };
    return { ...np(NO_RESULT), ...shown };
  } catch (e) {
    return np(`error: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 120)}`);
  } finally {
    if (wt && added) git(i.repoDir, ["worktree", "remove", "--force", wt]);
    if (parent) rmSync(parent, { recursive: true, force: true });
  }
}

// ---- the diff-scoped revert (#936): one changed symbol at a time goes back to the base commit's code ------------------------------------------------
/** One changed file outside the tests, as both commits have it; null where a commit has no such file. */
export interface FileChange {
  path: string;
  base: string | null;
  head: string | null;
  hunks: RevertHunk[];
}
/** Lines of the base commit (`was`) that `count` lines of the change, from line `at` (0-based), took the place of. */
export interface RevertHunk {
  at: number;
  count: number;
  was: string[];
}
/** The change with the hunks of one symbol taken back: the whole new text of the file, null when the base commit has no such file. */
export interface RevertGroup {
  path: string;
  symbol: string;
  size: number;
  text: string | null;
}
export interface RevertPlan {
  groups: RevertGroup[];
  /** Every hunk that is behaviour taken back at once, in every file. */
  all: { path: string; text: string | null }[];
  /** Hunks a parser shows are not behaviour, and files that cannot be taken back by lines. */
  skipped: { path: string; symbol: string; why: string }[];
  /** Groups beyond the limit: taken back only together with all the others. */
  beyond: number;
}
/** At most this many groups a change are taken back one at a time; the largest come first. */
export const MAX_REVERT_GROUPS = 10;
const TOP_LEVEL = "(top of the file)";

/** The hunks of one file's `git diff -U0`. `was` is read from the base text, so a missing last newline changes nothing. */
export function revertHunks(diffU0: string, base: string | null): RevertHunk[] {
  const before = (base ?? "").split("\n");
  return [...diffU0.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
    const wasCount = m[2] === undefined ? 1 : Number(m[2]);
    const count = m[4] === undefined ? 1 : Number(m[4]);
    const wasAt = wasCount === 0 ? Number(m[1]) : Number(m[1]) - 1;
    return { at: count === 0 ? Number(m[3]) : Number(m[3]) - 1, count, was: before.slice(wasAt, wasAt + wasCount) };
  });
}
/** What the change does to every file outside the tests (`isSide`), read from the two commits. Submodules, symlinks and binary files are left out: none has lines to take back. */
export function fileChanges(repoDir: string, baseSha: string, headSha: string, isSide: (rel: string) => boolean): FileChange[] {
  const show = (rev: string, path: string): string | null => {
    try { return safeGit(repoDir, ["show", `${rev}:${path}`], { maxBuffer: 16 << 20 }); } catch { return null; }
  };
  const raw = safeGit(repoDir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", baseSha, headSha], { maxBuffer: 64 << 20 }).split("\0");
  const out: FileChange[] = [];
  for (let k = 0; k + 1 < raw.length; k += 2) {
    const path = raw[k + 1]!;
    if (isSide(path) || /\b(?:160000|120000)\b/.test(raw[k]!)) continue;
    const base = show(baseSha, path);
    const head = show(headSha, path);
    if ((base ?? "").includes("\0") || (head ?? "").includes("\0") || (base === null && head === null)) continue;
    const diff = safeGit(repoDir, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", baseSha, headSha, "--", `:(literal)${path}`], { maxBuffer: 64 << 20 });
    out.push({ path, base, head, hunks: revertHunks(diff, base) });
  }
  return out;
}
const symbolAt = (spans: readonly Span[], line: number): string => {
  const around = spans.filter((s) => s.start <= line + 1 && line + 1 <= s.end);
  if (around.length === 0) return TOP_LEVEL;
  return around.reduce((a, b) => (b.end - b.start < a.end - a.start ? b : a)).name;
};
/** A hunk that only adds lines is split where one symbol ends and the next begins, so a new file is taken back symbol by symbol. */
function piecesOf(h: RevertHunk, spans: readonly Span[]): { symbol: string; hunk: RevertHunk }[] {
  if (h.count === 0 || h.was.length > 0) return [{ symbol: symbolAt(spans, h.at), hunk: h }];
  const out: { symbol: string; hunk: RevertHunk }[] = [];
  for (let line = h.at; line < h.at + h.count; line++) {
    const symbol = symbolAt(spans, line);
    const last = out.at(-1);
    if (last?.symbol === symbol) last.hunk.count++;
    else out.push({ symbol, hunk: { at: line, count: 1, was: [] } });
  }
  return out;
}
const takeBack = (head: string, hunks: readonly RevertHunk[]): string => {
  const lines = head.split("\n");
  for (const h of [...hunks].sort((a, b) => b.at - a.at)) lines.splice(h.at, h.count, ...h.was);
  return lines.join("\n");
};
/** True when a parser reads both texts as the same program: only comments, blank lines or, in TypeScript, types differ. */
function sameProgram(head: string, without: string, path: string): boolean {
  if (sameCode(head, without, path)) return true;
  if (!/\.[cm]?tsx?$/.test(path)) return false;
  try {
    const emit = (src: string): string => new Bun.Transpiler({ loader: path.endsWith("x") ? "tsx" : "ts" }).transformSync(src);
    return emit(head) === emit(without);
  } catch {
    return false;
  }
}
/** A name the taken-back text no longer has gets a stand-in (util/base_stubs.ts), so a test that calls it can fail on what it asserts and not on the name. */
function withStandIns(path: string, text: string | null, head: string | null): string | null {
  if (head === null) return text;
  return stubsFor([{ path, base: text, head }])[0]?.text ?? text;
}
/** The change taken back one symbol at a time, code files first and the largest first, and all of it at once. Pure. */
export function revertPlan(changes: readonly FileChange[], max = MAX_REVERT_GROUPS): RevertPlan {
  const plan: RevertPlan = { groups: [], all: [], skipped: [], beyond: 0 };
  for (const c of changes) {
    if (c.head === null) {
      plan.groups.push({ path: c.path, symbol: "(the removed file)", size: c.base!.split("\n").length, text: c.base });
      plan.all.push({ path: c.path, text: c.base });
      continue;
    }
    const head = c.head;
    const bySymbol = new Map<string, RevertHunk[]>();
    for (const p of c.hunks.flatMap((h) => piecesOf(h, symbolSpans(c.path, head)))) bySymbol.set(p.symbol, [...(bySymbol.get(p.symbol) ?? []), p.hunk]);
    const behaviour: RevertHunk[] = [];
    for (const [symbol, hunks] of bySymbol) {
      const without = takeBack(head, hunks);
      if (sameProgram(head, without, c.path)) {
        plan.skipped.push({ path: c.path, symbol, why: "only comments, blank lines or types differ" });
        continue;
      }
      behaviour.push(...hunks);
      plan.groups.push({ path: c.path, symbol, size: hunks.reduce((n, h) => n + h.count + h.was.length, 0), text: withStandIns(c.path, without, head) });
    }
    if (behaviour.length === 0) continue;
    const whole = takeBack(head, behaviour);
    plan.all.push({ path: c.path, text: withStandIns(c.path, c.base === null && whole.trim() === "" ? null : whole, head) });
  }
  const isCode = (g: RevertGroup): number => (langOf(g.path) === null ? 1 : 0);
  plan.groups.sort((a, b) => isCode(a) - isCode(b) || b.size - a.size || (a.path + a.symbol < b.path + b.symbol ? -1 : 1));
  plan.beyond = Math.max(0, plan.groups.length - max);
  plan.groups = plan.groups.slice(0, max);
  return plan;
}

/** T3 intent: the plan brief line asking the model to declare whether the task changes observable behavior (asked for on every plan). */
export const behaviorChangeInstruction = (scopePath: string): string => `In the same JSON object (${scopePath}) also add "behavior_change": true if this task changes observable behavior (a fix or a feature a new test can distinguish from the old code), false for a refactor, rename, docs or config-only change.`;
/** The model-declared flag from plan-scope.json as plan output data; {} unless a real boolean (undeclared never downgrades). */
export function readBehaviorChange(runDir: string): { behavior_change?: boolean } {
  const rd = readScopeText(runDir); if (rd.status !== "ok") return {};
  try { const bc = (JSON.parse(rd.text) as { behavior_change?: unknown }).behavior_change; return typeof bc === "boolean" ? { behavior_change: bc } : {}; } catch { return {}; }
}
