// Label definition version 2 (#935 to #939), measured beside version 1 and gating nothing. New file: seal.ts decides version 1 inside a run; this runs after a
// run has ended, on its two commits, and writes its own statement. Nothing here is loaded by a run that did not ask for it, so a default run's label, receipt
// and output are what they were. LABEL_DEFINITION_VERSION (types.ts) stays 1 until gate C2 has passed (benchmarks/sets/custody.py check holds that).
//   loki verify [run] --label-version 2 [--writers 2] [--fresh] [--json]     a finished run
//   LOKI_E10_WALL=blind (or blind2) loki start ...                           each run, right after it ended
// A line is shown when a test its author did not write fails three times before the change on the same assertion, passes three times after it in fixed and in
// shuffled order, and fails on an assertion again when the change is taken back. The statement and the tests are kept in ~/.loki/blind, never in the checkout:
// no build session may read them.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { capMeter, resolveCap } from "../e10ext/budget_cap.ts";
import { isProofSidePath } from "../features/runner_config.ts";
import { loadProjectApi } from "../project_model/resolve.ts";
import { UNMETERED } from "../providers/provider_cost.ts";
import { MODEL_POLICY_ENV, resolveModelPolicy } from "../runner/router/policy.ts";
import { resolveRunProvider } from "../runner/state.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { NO_STUB_LANGUAGE, type Stub, stubLanguage, stubsFor } from "../util/base_stubs.ts";
import { type FailureClass, failureLines, proofExcerpt } from "../util/check_result.ts";
import { fullSpecText } from "../util/spec_file.ts";
import { acceptanceLines, issueAcceptanceOf, readPromise } from "../util/intent_card.ts";
import { editableBaseEnv, fileChanges, linkDeps, PROOF_RUN_ENV, type RevertPlan, revertPlan } from "../util/mutation_proof.ts";
import { lokiDir } from "../util/paths.ts";
import { signReceipt } from "../util/receipt_signer.ts";
import { redactSecrets } from "../util/redact.ts";
import { escapeRegex } from "../util/regex_escape.ts";
import { blindDirOf, repoRecord } from "../util/repo_record.ts";
import { lastCheckOf, loadRunOutputs, policyRootDir, resultOfRun } from "../util/run_outputs.ts";
import { safeGit } from "../util/safe_git.ts";
import { guessRunner, isTestFile, isTestSidePath } from "../util/test_file_text.ts";
import { BLIND_REPORT, saveWorkRecord, type TestHistory, workRefOfRun } from "../util/work_record.ts";
import { latestRunId } from "../commands/run_status.ts";
import { readEvents } from "./events.ts";
import { errorsById } from "./failures.ts";
import { readReceiptJson } from "./hold_labels.ts";
import { createSessionRunner, type EmitFn, resolveModel } from "./session.ts";
import { type BlindFile, blindModel, type BlindWritten, changedSurface, keepBlind, requestOnly, writeBlind, type Writer } from "./stages/blind.ts";
import { RealBaseTestRunner } from "./stages/wall.ts";
import { harnessRunners, RealTestMapProvider } from "./testmap.ts";
import { currentLabel, type RunnerName, type SessionRunner, type TestRef } from "./types.ts";

export const LABEL_V2 = 2;
export const LABEL_V2_SCHEMA = "loki.label-v2/1";
/** How often a test runs on each side before it may count. */
export const RUNS = 3;

// ---------- one run of one test ----------
export type RunWord = "pass" | "fail" | "not run";
export interface OneRun {
  word: RunWord;
  class: FailureClass | null;
  /** What the test asserted when it failed, with times, addresses and paths taken out. */
  message: string;
  seconds: number;
  why: string;
}
export type RunTest = (dir: string, ref: TestRef, limitMs: number) => OneRun;

/** What go's tests reported, read from its event stream: "x_test.go:7: Half(4) = 4, want 2". */
const goReports = (output: string): string[] => output.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => {
  try {
    const text = String((JSON.parse(l) as { Output?: unknown }).Output ?? "").trim();
    return /^\S+_test\.go:\d+: /.test(text) ? [text] : [];
  } catch {
    return [];
  }
});
/** The assertion of a failed run, the same text for two runs that fail the same way. */
export function assertionMessage(output: string, roots: readonly string[]): string {
  const byTest = [...errorsById(output)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, errors]) => `${id}: ${errors.join(" | ")}`);
  const reported = byTest.length > 0 ? byTest : goReports(output);
  const lines = reported.length > 0 ? reported : proofExcerpt(output, [...roots], 12);
  let text = failureLines(lines.join("\n")).join("\n");
  for (const r of roots) text = text.split(r).join("<tree>");
  return redactSecrets(text).slice(0, 2000);
}
const words = (r: readonly OneRun[]): RunWord[] => r.map((x) => x.word);
const all = (r: readonly OneRun[], w: RunWord): boolean => r.length > 0 && r.every((x) => x.word === w);
export interface Reading {
  /** Why the test does not show its line; null when it does. */
  why: string | null;
  ran: boolean;
  flaky: boolean;
}
/** What the runs of one blind test say. `before`: on the base commit, `after`: on the change. Exit codes and the assertion decide; no model. Pure. */
export function readRuns(before: readonly OneRun[], after: readonly OneRun[]): Reading {
  const stopped = [...before, ...after].find((r) => r.word === "not run");
  if (stopped) return { why: stopped.why || "the test did not run to a result", ran: false, flaky: false };
  const mixed = [before, after].some((r) => new Set(words(r)).size > 1);
  if (mixed) return { why: `flaky: before the change it gave ${words(before).join(", ")} and after it ${words(after).join(", ")}`, ran: true, flaky: true };
  if (all(after, "fail")) return { why: "the blind test fails on the change: either the change does not do it, or the test asks for more than the line says", ran: true, flaky: false };
  if (all(before, "pass")) return { why: "the blind test also passes on the code before the change", ran: true, flaky: false };
  const other = before.find((r) => r.class !== "assertion");
  if (other) return { why: `before the change the blind test ends in a ${other.class ?? "crash"}, not on what it asserts`, ran: true, flaky: false };
  if (before.some((r) => r.message === "")) return { why: "what the blind test asserts before the change could not be read, so its runs cannot be compared", ran: true, flaky: false };
  if (new Set(before.map((r) => r.message)).size > 1) return { why: "flaky: before the change it fails with a different message from run to run", ran: true, flaky: true };
  if (before.length < RUNS || after.length < RUNS) return { why: `it ran fewer than ${RUNS} times`, ran: false, flaky: false };
  return { why: null, ran: true, flaky: false };
}

// ---------- the label ----------
export interface TestResult {
  writer: Writer;
  line: number;
  test: string;
  sha256: string;
  before: RunWord[];
  after: RunWord[];
  /** The assertion it failed on before the change; empty when it did not. */
  message: string;
  why: string | null;
  ran: boolean;
  flaky: boolean;
  /** The changed symbol whose return to the old code makes the test fail on an assertion; null when none does. */
  broken_by: string | null;
}
export interface LineState {
  n: number;
  line: string;
  state: "shown" | "not shown" | "not run";
  why: string;
}
export const STILL_PASSES = "the blind test still passes with the change taken back, so it does not depend on it";
/** The state of every line for one way of counting: how many writers have to agree, and whether the revert has to break the test. Pure. */
export function lineStates(lines: readonly string[], tests: readonly TestResult[], o: { writers: Writer; revert: boolean; missing?: (writer: Writer, line: number) => string }): LineState[] {
  return lines.map((line, k) => {
    const n = k + 1;
    const need: Writer[] = o.writers === 2 ? [1, 2] : [1];
    const readings = need.map((writer): { state: LineState["state"]; why: string } => {
      const lead = o.writers === 2 ? `writer ${writer}: ` : "";
      const t = tests.find((x) => x.writer === writer && x.line === n);
      if (!t) return { state: "not run", why: `${lead}${o.missing?.(writer, n) ?? "no blind test was written for this line"}` };
      if (t.why !== null) return { state: t.ran ? "not shown" : "not run", why: `${lead}${t.why}` };
      if (o.revert && t.broken_by === null) return { state: "not shown", why: `${lead}${STILL_PASSES}` };
      return { state: "shown", why: "" };
    });
    const bad = readings.filter((r) => r.state !== "shown");
    if (bad.length === 0) return { n, line, state: "shown", why: "" };
    return { n, line, state: bad.some((r) => r.state === "not shown") ? "not shown" : "not run", why: bad.map((r) => r.why).join("; ") };
  });
}
/** Holds of version 1 that only say who wrote the proof. A blind test answers them; every other hold keeps version 2 where version 1 is. */
export const WHO_PROVED: ReadonlySet<string> = new Set(["no agent-independent proof", "only agent-authored tests", "no fail-then-pass test"]);
export type LabelWord = "VERIFIED" | "TESTED" | "NOT_PROVEN" | "FAILED";
/** Holds found after the receipt was sealed (hold_labels.ts: the pull request, the merge, the last check, the scan before the push). They are only in result.json. */
const LATE_HOLDS: ReadonlySet<string> = new Set(["pull request scope", "branch does not merge", "check fails", "check not compared", "secret match", "secret file name", "security scan"]);
/** What holds version 1: the receipt's held_by and the late holds of the run's result. */
export function v1Held(receipt: Record<string, unknown>, left: readonly { kind: string }[]): string[] {
  const sealed = Array.isArray(receipt["held_by"]) ? (receipt["held_by"] as { kind?: unknown }[]).map((h) => String(h?.kind ?? "")) : [];
  return [...sealed, ...left.map((i) => i.kind).filter((k) => LATE_HOLDS.has(k))];
}
/** Version 2's label. A line that is not shown gives TESTED at best and never FAILED: FAILED stays what version 1 measured. Pure. */
export function labelV2(v1: { label: string; held: readonly string[] }, states: readonly LineState[]): LabelWord {
  const was = currentLabel(v1.label).replace("NOT PROVEN", "NOT_PROVEN");
  if (was === "FAILED") return "FAILED";
  const shown = states.length > 0 && states.every((s) => s.state === "shown");
  const onlyWho = v1.held.length > 0 && v1.held.every((k) => WHO_PROVED.has(k));
  if (was === "VERIFIED") return shown ? "VERIFIED" : "TESTED";
  if (was === "TESTED") return shown && onlyWho ? "VERIFIED" : "TESTED";
  return was === "NOT_PROVEN" && shown && onlyWho ? "VERIFIED" : "NOT_PROVEN";
}
/** The three ways of counting that gate C2 compares, from one measurement. Null: that writer did not run. */
export interface Combinations {
  one_writer: LabelWord;
  one_writer_revert: LabelWord;
  two_writers_revert: LabelWord | null;
}

// ---------- the measurement ----------
/** A fixed order from a seed, so a run can be repeated. */
export function shuffled<T>(xs: readonly T[], seed: string): T[] {
  const key = (k: number): string => createHash("sha256").update(`${seed}\0${k}`).digest("hex");
  return xs.map((x, k) => ({ x, k: key(k) })).sort((a, b) => (a.k < b.k ? -1 : 1)).map((e) => e.x);
}
/** Runs `f` with these files written into a tree and puts the tree back. text null: the file is removed. A file keeps its mode both ways: a script that lost its
 *  execute bit would fail whatever its text is, and a test would then seem to depend on the change. */
export function withFiles<T>(dir: string, files: readonly { path: string; text: string | null }[], f: () => T): T {
  const was = files.map((x) => {
    const at = join(dir, x.path);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return { at, link: readlinkSync(at), bytes: null, mode: null };
    return { at, link: null, bytes: st ? readFileSync(at) : null, mode: st ? st.mode & 0o777 : null };
  });
  try {
    for (const [k, x] of files.entries()) {
      const at = join(dir, x.path);
      rmSync(at, { force: true });
      if (x.text === null) continue;
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, x.text);
      const mode = was[k]!.mode;
      if (mode !== null) chmodSync(at, mode);
    }
    return f();
  } finally {
    for (const w of was) {
      rmSync(w.at, { force: true });
      if (w.link !== null) symlinkSync(w.link, w.at);
      if (w.bytes === null) continue;
      writeFileSync(w.at, w.bytes);
      chmodSync(w.at, w.mode!);
    }
  }
}
/** The time a test gets after its first run on the base commit: five times what it took there, and never under a minute, because code that is missing ends fast. */
export const limitFrom = (baseSeconds: number): number => Math.max(60, Math.ceil(baseSeconds * 5));

export interface MeasureInput {
  repoDir: string;
  baseSha: string;
  headSha: string;
  lines: readonly string[];
  tests: readonly BlindFile[];
  runners: readonly RunnerName[];
  signal?: AbortSignal;
  /** Tests replace it; default: the repository's own runner. */
  run?: RunTest;
}
export interface AuthorTest {
  test: string;
  broken_by: string | null;
  why: string | null;
}
export interface Measured {
  tests: TestResult[];
  revert: { groups: string[]; beyond: number; skipped: RevertPlan["skipped"] };
  /** The change's own tests under the same revert: reported, never counted. */
  author_tests: AuthorTest[];
  shuffle_seed: string;
}
const isSide = (f: string): boolean => isTestSidePath(f) || isProofSidePath(f);
const mentions = (text: string, names: readonly string[]): boolean => names.some((n) => new RegExp(`(?<![\\w$])${escapeRegex(n)}(?![\\w$])`).test(text));

function realRun(repoDir: string, envOf: (dir: string) => Record<string, string>): RunTest {
  const api = loadProjectApi(repoDir);
  return (dir, ref, limitMs) => {
    const r = new RealBaseTestRunner(api, limitMs, { ...PROOF_RUN_ENV, ...envOf(dir) }, true);
    const t0 = Date.now();
    const x = r.run(dir, [ref]);
    const seconds = (Date.now() - t0) / 1000;
    const cls = r.lastClass[ref.path] ?? null;
    if (cls === "timeout") return { word: "not run", class: cls, message: "", seconds, why: Number.isFinite(limitMs) ? `it did not finish in ${Math.round(limitMs / 1000)} seconds, the limit taken from its run before the change` : "it did not finish before the change" };
    if (x.pass > 0) return { word: "pass", class: null, message: "", seconds, why: "" };
    if (x.fail > 0 || cls !== null) return { word: "fail", class: cls, message: assertionMessage(r.lastOut[ref.path] ?? "", [dir]), seconds, why: "" };
    return { word: "not run", class: null, message: "", seconds, why: r.lastNotRunFiles[0]?.reason ?? "the test runner gave no result" };
  };
}

/** Runs the blind tests on the two commits and takes the change back. Works in its own checkouts of both, which are removed on every path. */
export async function measureBlind(o: MeasureInput): Promise<Measured> {
  const parent = mkdtempSync(join(tmpdir(), "loki-label2-"));
  const trees = { base: join(parent, "base"), head: join(parent, "head") };
  /** Before each run of a test: each one blocks this process, so a stop the person asked for is only seen here. */
  const goOn = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
    if (o.signal?.aborted) throw new Error("stopped");
  };
  try {
    safeGit(o.repoDir, ["worktree", "add", "--detach", trees.base, o.baseSha]);
    safeGit(o.repoDir, ["worktree", "add", "--detach", trees.head, o.headSha]);
    const changed = safeGit(o.repoDir, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", o.baseSha, o.headSha]).split("\0").filter(Boolean);
    const authors = changed.filter(isTestFile);
    const envs = new Map<string, Record<string, string>>();
    for (const dir of [trees.base, trees.head]) envs.set(dir, editableBaseEnv(o.repoDir, dir, linkDeps(o.repoDir, dir, [...o.tests.map((t) => t.path), ...authors])));
    const run = o.run ?? realRun(o.repoDir, (dir) => envs.get(dir) ?? {});
    const changes = fileChanges(o.repoDir, o.baseSha, o.headSha, isSide);
    const stubs: Stub[] = stubsFor(changes.flatMap((c) => (c.head === null || stubLanguage(c.path) === null ? [] : [{ path: c.path, base: c.base, head: c.head }])));
    const added = [...new Set(stubs.flatMap((s) => s.names.map((n) => n.slice(n.lastIndexOf(".") + 1))))];
    const refOf = (path: string): TestRef | null => {
      const runner = guessRunner(basename(path), [...o.runners], path);
      return runner === null ? null : { runner, path };
    };
    const once = async (dir: string, t: BlindFile, ref: TestRef, limitMs: number, extra: readonly { path: string; text: string | null }[] = []): Promise<OneRun> => {
      await goOn();
      return withFiles(dir, [...extra, { path: t.path, text: t.text }], () => run(dir, ref, limitMs));
    };

    interface Held { t: BlindFile; ref: TestRef | null; before: OneRun[]; after: OneRun[]; limitMs: number }
    const held: Held[] = [];
    for (const t of o.tests) {
      const ref = refOf(t.path);
      if (ref === null) {
        held.push({ t, ref, before: [], after: [], limitMs: 0 });
        continue;
      }
      const standIns = mentions(t.text, added) ? stubs : [];
      const first = await once(trees.base, t, ref, Infinity, standIns);
      const limitMs = limitFrom(first.seconds) * 1000;
      const before = [first];
      while (before.length < RUNS && first.word !== "not run") before.push(await once(trees.base, t, ref, limitMs, standIns));
      held.push({ t, ref, before, after: [], limitMs });
    }
    const seed = `${o.headSha.slice(0, 12)}`;
    const running = held.filter((h) => h.ref !== null && !h.before.some((r) => r.word === "not run"));
    for (let round = 0; round < RUNS; round++) for (const h of running) h.after.push(await once(trees.head, h.t, h.ref!, h.limitMs));
    const passing = running.filter((h) => all(h.after, "pass"));
    if (running.length > 1) for (let round = 0; round < RUNS; round++) for (const h of shuffled(passing, `${seed}/${round}`)) h.after.push(await once(trees.head, h.t, h.ref!, h.limitMs));

    const plan = revertPlan(changes);
    const name = (g: { path: string; symbol: string }): string => `${g.symbol} in ${g.path}`;
    const breaks = (r: OneRun): boolean => r.word === "fail" && r.class === "assertion";
    /** The first changed symbol whose old code makes the test fail on an assertion. */
    const brokenBy = async (test: (files: { path: string; text: string | null }[]) => Promise<OneRun>): Promise<string | null> => {
      for (const g of plan.groups) if (breaks(await test([{ path: g.path, text: g.text }]))) return name(g);
      return plan.all.length > 0 && breaks(await test(plan.all)) ? "the whole change" : null;
    };
    const tests: TestResult[] = [];
    for (const h of held) {
      const id = { writer: h.t.writer, line: h.t.line, test: h.t.path, sha256: h.t.sha256 };
      if (h.ref === null) {
        tests.push({ ...id, before: [], after: [], message: "", why: "no test runner of this repository runs this file", ran: false, flaky: false, broken_by: null });
        continue;
      }
      const read = readRuns(h.before, h.after);
      const noStub = read.why !== null && h.before[0]!.class !== "assertion" && !stubLanguage(h.t.path) ? `; ${NO_STUB_LANGUAGE} for this language` : "";
      tests.push({ ...id, before: words(h.before), after: words(h.after), message: h.before.find((r) => r.message !== "")?.message ?? "", why: read.why === null ? null : `${read.why}${noStub}`, ran: read.ran, flaky: read.flaky,
        broken_by: read.why === null ? await brokenBy((files) => once(trees.head, h.t, h.ref!, h.limitMs, files)) : null });
    }
    const author_tests: AuthorTest[] = [];
    for (const test of authors) {
      const ref = refOf(test);
      if (ref === null) continue;
      await goOn();
      const now = run(trees.head, ref, Infinity);
      if (now.word !== "pass") {
        author_tests.push({ test, broken_by: null, why: now.word === "fail" ? "it fails on the change" : now.why });
        continue;
      }
      const by = await brokenBy(async (files) => {
        await goOn();
        return withFiles(trees.head, files, () => run(trees.head, ref, limitFrom(now.seconds) * 1000));
      });
      author_tests.push({ test, broken_by: by, why: by === null ? "it still passes with the change taken back" : null });
    }
    return { tests, revert: { groups: plan.groups.map(name), beyond: plan.beyond, skipped: plan.skipped }, author_tests, shuffle_seed: seed };
  } finally {
    for (const dir of [trees.base, trees.head]) try { safeGit(o.repoDir, ["worktree", "remove", "--force", dir], { stdio: "ignore" }); } catch { /* it was never added */ }
    rmSync(parent, { recursive: true, force: true });
  }
}

// ---------- the statement ----------
export interface LabelV2Statement {
  schema: typeof LABEL_V2_SCHEMA;
  label_definition_version: typeof LABEL_V2;
  /** Gate C2 has not passed: this statement gates nothing and the run's label is version 1's. */
  report_only: true;
  run_id: string;
  at: string;
  base_sha: string;
  head_sha: string;
  receipt_sha256: string | null;
  label: LabelWord;
  version_1_label: string;
  writers: Writer;
  writer_model: string;
  writer_model_source: string;
  provider: string;
  lines_sha256: string;
  lines: LineState[];
  tests: TestResult[];
  dropped: { writer: Writer; path: string; line: number | null; why: string }[];
  combinations: Combinations;
  revert: Measured["revert"];
  author_tests: AuthorTest[];
  shuffle_seed: string;
  cost_usd: number | null;
  seconds: number;
}
export interface StatementInput {
  runId: string;
  repoDir: string;
  baseSha: string;
  headSha: string;
  receiptSha256: string | null;
  v1: { label: string; held: readonly string[] };
  request: string;
  lines: readonly string[];
  writers: Writer;
  provider: string;
  sessions: SessionRunner;
  signal: AbortSignal;
  spent: () => number | null;
  /** Where the tests are kept, outside the checkout. */
  dir: string;
  run?: RunTest;
}
/** Writes the tests, runs them and reads the three ways of counting from the one measurement. */
export async function labelV2Statement(o: StatementInput): Promise<LabelV2Statement> {
  const t0 = Date.now();
  const map = await new RealTestMapProvider().detect(o.repoDir);
  const changes = fileChanges(o.repoDir, o.baseSha, o.headSha, isSide);
  const runners = harnessRunners(map.runners, changes.map((c) => c.path), process.env, o.repoDir, changes.map((c) => c.path));
  const surface = changedSurface(changes);
  const written = new Map<Writer, BlindWritten>();
  for (const writer of (o.writers === 2 ? [1, 2] : [1]) as Writer[]) {
    if (o.signal.aborted) throw new Error("stopped");
    written.set(writer, await writeBlind({ repoDir: o.repoDir, baseSha: o.baseSha, id: o.runId, writer, request: requestOnly(o.request), lines: o.lines, surface, runners, provider: o.provider, sessions: o.sessions, signal: o.signal }));
  }
  const files = [...written.values()].flatMap((w) => w.files);
  keepBlind(o.dir, files);
  const m = await measureBlind({ repoDir: o.repoDir, baseSha: o.baseSha, headSha: o.headSha, lines: o.lines, tests: files, runners, signal: o.signal, ...(o.run ? { run: o.run } : {}) });
  const missing = (writer: Writer, line: number): string => {
    const w = written.get(writer);
    const dropped = w?.dropped.find((d) => d.line === line);
    if (dropped) return `the blind test was not run: ${dropped.why}`;
    return w?.failed ? `no blind test: ${w.failed}` : "no blind test was written for this line";
  };
  const by = (writers: Writer, revert: boolean): LineState[] => lineStates(o.lines, m.tests, { writers, revert, missing });
  const pick = blindModel(o.provider);
  const lines = by(o.writers, true);
  return {
    schema: LABEL_V2_SCHEMA,
    label_definition_version: LABEL_V2,
    report_only: true,
    run_id: o.runId,
    at: new Date().toISOString(),
    base_sha: o.baseSha,
    head_sha: o.headSha,
    receipt_sha256: o.receiptSha256,
    label: labelV2(o.v1, lines),
    version_1_label: o.v1.label,
    writers: o.writers,
    writer_model: written.get(1)!.model,
    writer_model_source: pick.source,
    provider: o.provider,
    lines_sha256: createHash("sha256").update(o.lines.join("\n")).digest("hex"),
    lines,
    tests: m.tests,
    dropped: [...written].flatMap(([writer, w]) => w.dropped.map((d) => ({ writer, ...d }))),
    combinations: { one_writer: labelV2(o.v1, by(1, false)), one_writer_revert: labelV2(o.v1, by(1, true)), two_writers_revert: o.writers === 2 ? labelV2(o.v1, by(2, true)) : null },
    revert: m.revert,
    author_tests: m.author_tests,
    shuffle_seed: m.shuffle_seed,
    cost_usd: o.spent(),
    seconds: Math.round((Date.now() - t0) / 1000),
  };
}
/** The statement with its hash and this machine's signature over it, as a composite has them (verify_cmd.ts sealCompositeCmd). */
export function sealStatement(s: LabelV2Statement): Record<string, unknown> {
  const statement_sha256 = createHash("sha256").update(JSON.stringify(s)).digest("hex");
  return { ...s, statement_sha256, verification: signReceipt(s.run_id, statement_sha256) };
}

const plain = (label: string): string => label.replace("NOT_PROVEN", "NOT PROVEN");
/** What a person reads. The first line says whose label counts. */
export function statementLines(s: LabelV2Statement, history: readonly TestHistory[] = []): string[] {
  const shown = s.lines.filter((l) => l.state === "shown").length;
  const often = history.filter((h) => h.runs.length > 0).map((h) => `  ${h.test}: ${h.flaky === 0 ? "steady" : `flaky in ${h.flaky}`} of ${h.runs.length} measurement${h.runs.length === 1 ? "" : "s"}${h.flaky === 0 ? "" : ` (${h.runs.map((r) => `${r.before} then ${r.after}`).join("; ")})`}`);
  return [
    `label definition version 2: ${plain(s.label)} (report only: this run's label is version 1's, ${plain(s.version_1_label)}, and nothing here changes it)`,
    `blind test writers: ${s.writers}, model ${s.writer_model} (${s.writer_model_source})`,
    `acceptance lines shown: ${shown} of ${s.lines.length}`,
    ...s.lines.map((l) => `  ${l.n}. ${l.state}: ${l.line.slice(0, 160)}${l.why ? ` (${l.why})` : ""}`),
    `change taken back: ${s.revert.groups.length} part${s.revert.groups.length === 1 ? "" : "s"} one at a time${s.revert.beyond ? `, ${s.revert.beyond} more only with all the others` : ""}${s.revert.skipped.length ? `, ${s.revert.skipped.length} not behaviour` : ""}`,
    ...(s.author_tests.length > 0 ? [`the change's own tests, reported and not counted: ${s.author_tests.filter((t) => t.broken_by !== null).length} of ${s.author_tests.length} fail when the change is taken back`] : []),
    ...(often.length > 0 ? ["how steady each test was, over this work's measurements:", ...often] : []),
    `cost: ${s.cost_usd === null ? "not measured" : `$${s.cost_usd.toFixed(2)}`}, ${s.seconds} seconds`,
  ];
}

// ---------- the command ----------
export const LABEL_V2_USAGE = `Usage: loki verify [run-id] --label-version 2 [--writers 1|2] [--fresh] [--json]
Measures a finished run by label definition version 2 and changes nothing: the run's label stays version 1's (docs/PROOF-PASSPORT.md).
It starts one model session for each writer, which never sees the change, and runs their tests on this machine before and after the change.
  --writers 2   a second writer with another brief has to agree (default 1)
  --fresh       write new tests; without it an earlier measurement of the run is shown again, at no cost
Exit: 0 measured (whatever the label), 2 usage, 3 nothing to measure, 66 no such run.
`;
interface Asked { runId: string | null; writers: Writer; fresh: boolean; json: boolean }
export function parseLabelV2(args: readonly string[]): Asked | { error: string } {
  const out: Asked = { runId: null, writers: 1, fresh: false, json: false };
  const rest = args.flatMap((a) => (/^--(?:label-version|writers)=/.test(a) ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a]));
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (a === "--fresh") out.fresh = true;
    else if (a === "--json") out.json = true;
    else if (a === "--label-version") {
      if (rest[++k] !== "2") return { error: "--label-version takes 2; version 1 is the label the receipt carries" };
    } else if (a === "--writers") {
      const n = rest[++k];
      if (n !== "1" && n !== "2") return { error: "--writers takes 1 or 2" };
      out.writers = n === "2" ? 2 : 1;
    } else if (a.startsWith("-") || out.runId !== null) return { error: `not understood: ${a}` };
    else out.runId = a;
  }
  return out;
}
/** The frozen acceptance lines of a run: the request's own list, else the lines the run promised before it was built, else the request itself.
 *  A promised line marked as one nothing can check stays: left out, "every line is shown" would not be true of it. */
export function linesOfRun(runDir: string, out: Partial<Record<string, Record<string, unknown>>>, request: string): string[] {
  const own = issueAcceptanceOf(out["intake"]);
  if (own.length > 0) return own;
  const promised = (readPromise(runDir)?.lines ?? []).map((l) => l.line);
  if (promised.length > 0) return promised;
  const card = acceptanceLines(out["plan"]);
  if (card.length > 0) return card;
  const first = request.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return first ? [first.replace(/^#+\s*/, "").slice(0, 500)] : [];
}
/** Measures one finished run and keeps the statement in ~/.loki/blind. `sessions` and `run` are given by tests only. */
export async function labelV2Cmd(args: readonly string[], inject: { sessions?: SessionRunner; run?: RunTest } = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return (process.stdout.write(LABEL_V2_USAGE), 0);
  const asked = parseLabelV2(args);
  const no = (why: string, code: number): number => (process.stderr.write(`loki verify: ${why}\n`), code);
  if ("error" in asked) return no(asked.error, 2);
  const runsRoot = join(lokiDir(), "runs");
  const runId = asked.runId ?? latestRunId(runsRoot);
  if (!runId || !/^[A-Za-z0-9][\w.-]*$/.test(runId)) return no("no such run", 66);
  const runDir = join(runsRoot, runId);
  const receipt = readReceiptJson(join(runDir, "receipt.json"));
  if (receipt === null) return no(`run ${runId} has no receipt in ${runsRoot}`, 66);
  const beside = dirname(lokiDir());
  const repoDir = existsSync(join(beside, ".git")) ? beside : process.cwd(); // a run whose worktree is gone is read from the repository's record, and its commits from the checkout
  const baseSha = String(receipt["base_sha"] ?? "");
  const headSha = String(receipt["head_sha"] ?? "");
  const has = (sha: string): boolean => { try { return /^[0-9a-f]{40,64}$/.test(sha) && safeGit(repoDir, ["cat-file", "-t", sha]).trim() === "commit"; } catch { return false; } };
  if (!has(baseSha) || !has(headSha)) return no(`the commits of run ${runId} are not in this repository`, 3);
  if (baseSha === headSha) return no(`run ${runId} changed nothing, so there is nothing to measure`, 3);
  const { verifyReceipt } = await import("./verify_cmd.ts");
  const intact = await verifyReceipt(join(runDir, "receipt.json"));
  if (intact.verdict === "TAMPERED") return no(`the receipt of run ${runId} was changed after it was signed: ${intact.reasons[0] ?? ""}`, 3);

  const events = readEvents(join(runDir, "events.jsonl"));
  const out = loadRunOutputs(runDir, events) as Partial<Record<string, Record<string, unknown>>>;
  const task = fullSpecText(String(out["intake"]?.["task"] ?? ""));
  const lines = linesOfRun(runDir, out, requestOnly(task));
  if (lines.length === 0) return no(`run ${runId} recorded no request, so there is no line to check`, 3);
  const record = repoRecord(repoDir).dir;
  const dir = join(blindDirOf(record), runId);
  const file = join(dir, BLIND_REPORT);
  const history = (): readonly TestHistory[] => {
    const ref = workRefOfRun(events);
    return ref ? saveWorkRecord(record, ref, (w) => w).tests ?? [] : [];
  };
  const show = (s: LabelV2Statement): number => {
    if (asked.json) process.stdout.write(`${JSON.stringify(s, null, 2)}\n`);
    else process.stdout.write(`run: ${runId}\n${statementLines(s, history()).join("\n")}\nstatement: ${file}\n`);
    return 0;
  };
  // Version 1 as it stands now: the last check can fail after an earlier statement, and while it runs nothing has compared it yet.
  const result = resultOfRun(runDir, runId), checking = lastCheckOf(runDir, runId) === "running" ? ["check not compared"] : [];
  const v1 = { label: result?.label ?? currentLabel(String(receipt["verdict"] ?? "")), held: [...v1Held(receipt, result?.left ?? []), ...checking] };
  const earlier = asked.fresh ? null : (readReceiptJson(file) as unknown as LabelV2Statement | null);
  if (earlier?.schema === LABEL_V2_SCHEMA && earlier.head_sha === headSha && earlier.writers >= asked.writers) {
    // The measurement stands. Only what version 1 holds can have moved, so it is read again from the stored lines, with no session.
    const label = labelV2(v1, earlier.lines), best = labelV2(v1, earlier.lines.map((l) => ({ ...l, state: "shown" as const })));
    const was = earlier.combinations, kept = <T extends LabelWord | null>(c: T): T | LabelWord => (c === "VERIFIED" && best !== "VERIFIED" ? best : c);
    const combinations: Combinations = { one_writer: kept(was.one_writer), one_writer_revert: kept(was.one_writer_revert), two_writers_revert: kept(was.two_writers_revert) };
    if (label === earlier.label && v1.label === earlier.version_1_label && JSON.stringify(combinations) === JSON.stringify(was)) return show(earlier);
    const { statement_sha256: _hash, verification: _signed, ...rest } = earlier as LabelV2Statement & Record<string, unknown>;
    const again: LabelV2Statement = { ...rest, label, version_1_label: v1.label, combinations };
    if (!checking.length) atomicWriteJson(file, sealStatement(again)); // a check still running is not written down as its answer
    return show(again);
  }

  const rp = resolveRunProvider(undefined, process.env, repoDir);
  if (rp.refusal) return no(rp.refusal.trim(), 2);
  const yaml = join(policyRootDir(repoDir), "loki.yaml"); // the person's own file, when the run worked in a worktree
  const policy = resolveModelPolicy({ env: process.env, adapter: rp.provider, runModel: resolveModel(rp.provider), repoDir, ...(existsSync(yaml) ? { file: yaml } : {}) });
  if ("error" in policy) return no(policy.error, 2);
  process.env[MODEL_POLICY_ENV] = JSON.stringify(policy); // the blind writer's model comes from it
  const cap = resolveCap(null, repoDir);
  if ("error" in cap) return no(cap.error, 2);
  if (cap.usd > 0) process.env["LOKI_E10_MAX_COST_USD"] = String(cap.usd);
  let usd: number | null = null;
  let unpriced = false;
  const count: EmitFn = (type, _stage, data) => {
    if (type !== "cost") return;
    if (typeof data["usd"] === "number" && data["source"] !== UNMETERED) usd = (usd ?? 0) + data["usd"];
    else unpriced = true; // one session without a price: the sum would read as the whole cost
  };
  const meter = capMeter(count, process.env);
  const sessions = inject.sessions ?? createSessionRunner({ provider: rp.provider, model: resolveModel(rp.provider), emit: meter.emit, remaining: meter.remaining, lokiRoot: lokiDir() });
  const stop = new AbortController();
  (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] = true; // cli.ts leaves the stop to this command, so its two checkouts are removed
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
  process.stderr.write(`loki: measuring run ${runId} by label definition version 2: ${asked.writers} blind test writer${asked.writers === 1 ? "" : "s"}, ${lines.length} line${lines.length === 1 ? "" : "s"}. Its label does not change.\n`);
  let statement: LabelV2Statement;
  try {
    statement = await labelV2Statement({ runId, repoDir, baseSha, headSha, receiptSha256: typeof receipt["receipt_sha256"] === "string" ? receipt["receipt_sha256"] : null, v1, request: task, lines, writers: asked.writers, provider: rp.provider, sessions, signal: stop.signal, spent: () => (unpriced ? null : usd), dir, ...(inject.run ? { run: inject.run } : {}) });
  } catch (e) {
    if (stop.signal.aborted) return no("stopped; nothing was measured", 130);
    throw e;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteJson(file, sealStatement(statement));
  return show(statement);
}
/** What names this run in the environment. The writer's session gets none of it: each would lead it to the change. */
const RUN_NAMES = ["LOKI_E10_RUN_ID", "LOKI_E10_RUN_DIR", "LOKI_E10_REPO_DIR", "LOKI_E10_BASE_SHA", "LOKI_E10_TASK_TEXT", "LOKI_E10_ISSUE_JSON", "LOKI_E10_SPEC_PATH", "LOKI_E10_SEAL_EXISTING_PATCH", "LOKI_E10_WALL"];
/** The environment of that process. The run's cost limit covers both: the writers get what the run left of it. A session model Loki chose for the run is not
 *  carried over, because the checker's model does not follow the builder's; one the person set is. */
export function afterRunEnv(from: NodeJS.ProcessEnv, money: { capUsd: number; spentUsd: number }): NodeJS.ProcessEnv {
  const loki = from["LOKI_SESSION_MODEL_SOURCE"] === "default" ? ["LOKI_SESSION_MODEL", "LOKI_SESSION_MODEL_SOURCE"] : [];
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(from).filter(([k]) => !RUN_NAMES.includes(k) && !loki.includes(k)));
  if (money.capUsd > 0) {
    env["LOKI_BUDGET_LIMIT"] = String(money.capUsd);
    env["LOKI_E10_SPENT_USD"] = String(money.spentUsd);
  }
  return env;
}
/** The measurement right after a run (LOKI_E10_WALL=blind or blind2), as a process of its own. Its result never changes how the run ended. */
export function measureAfterRun(repoDir: string, runId: string, writers: Writer, json: boolean, money: { capUsd: number; spentUsd: number }): void {
  if (money.capUsd > 0 && money.spentUsd >= money.capUsd) {
    process.stderr.write(`loki: label definition version 2 was not measured: the run used its cost limit of $${money.capUsd.toFixed(2)}\n`);
    return;
  }
  const env = afterRunEnv(process.env, money);
  const args = [...SAFE_BUN_FLAGS, resolve(process.argv[1]!), "engine10", "verify", runId, "--label-version", "2", "--writers", String(writers)];
  spawnSync(process.execPath, args, { cwd: repoDir, env, stdio: ["ignore", json ? 2 : 1, 2] });
}
