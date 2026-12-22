// EXP-0010 attempt-selection rule (docs/v10/DECISIONS.md D42 (1)). Pure function: it reads what core already computed for each attempt (Loki's normal verify run on that attempt's tree in
// the primary, plus the session outcome and the diff), and returns a choice only. It never runs a test, never decides pass/fail for Seal, and never touches stages/ at runtime (D42 (1);
// the import-graph guard lives in tests/engine10/budget.test.ts next to the modernize cap). Seal runs on whichever tree this picks. Every rank key is a signal a real user has: no hidden test.
import type { TestRef } from "../engine10/types.ts"; import { changedSince } from "../util/check_result.ts";
// D42 (1): seal.ts/verify.ts/wall.ts/verify_cmd.ts may be referenced only as `import type`.
import type { VerifyCheck } from "../engine10/stages/verify.ts";

/** verify.ts's VerifyCheck plus S41-08's exit_code (features/tournament.ts scores candidates with it). */
export type AttemptCheck = VerifyCheck & { exit_code?: number };

/** What a real user can read off one attempt before seal: verify red, a spec conflict, and the NOT PROVEN lines verify and the fix rounds wrote (features/attempts.ts attemptSignal). */
export interface AttemptSignal { red: boolean; conflict: boolean; notProven: string[] }

export interface AttemptCandidate {
  /** 0 is the incumbent (the first attempt, already in the primary tree), 1.. the extra attempts; also the final tie-break. */
  index: number;
  /** Session was killed or ended in error. */
  killedOrErrored: boolean;
  /** Unified diff of this attempt against baseSha, used for the empty-diff disqualifier and the tie review. */
  diff: string;
  /** The same diff with the text of new files, shown to the tie review; absent: `diff`. */
  reviewDiff?: string;
  /** LOKI_ALREADY_DONE evidence: an empty diff is disqualified unless this is set. */
  alreadyDoneEvidence: boolean;
  /** seal.ts's weakened-test rule (an existing test function or a Wall file was edited or deleted): computed upstream, since select.ts may not import seal.ts at runtime. */
  weakensTest: boolean;
  /** EXP-0010: edited existing (not new) files the task and plan do not name (e10ext/scope.ts outsideScope); recorded, not ranked. */
  outsideFiles?: number;
  /** The attempt's verify outcome; absent when it was never verified (a disqualified attempt). */
  signal?: AttemptSignal;
}

export interface SelectResult {
  index: number;
  reason: string;
}
export interface RankResult extends SelectResult {
  /** Qualified attempts tied with the winner on every rank key, lowest index first (length 1 when the rank decided). */
  tied: number[];
}

function refName(t: TestRef): string {
  return `${t.runner}:${t.path}`;
}

export function isDisqualified(a: AttemptCandidate): boolean {
  if (a.killedOrErrored) return true;
  if (a.diff.trim() === "" && !a.alreadyDoneEvidence) return true;
  if (a.weakensTest) return true;
  return !a.signal;
}

/** Lower is better: verify green first, then no spec conflict, then fewer NOT PROVEN lines. */
const rankKey = (s: AttemptSignal): number[] => [s.red ? 1 : 0, s.conflict ? 1 : 0, s.notProven.length];
const RANK_LABELS = ["verify green", "no spec conflict", "fewer NOT PROVEN lines"];

/** Ranks the attempts on the user-visible verify outcome. A disqualified attempt (killed, errored, empty diff without already-done evidence, a weakened test, never verified) never wins
 *  unless every attempt is, when the lowest index (the incumbent) is kept. `tied` lists the attempts equal to the winner on every key; the caller breaks that tie (attempts.ts reviewTie). */
export function rankAttempts(attempts: AttemptCandidate[]): RankResult {
  if (attempts.length === 0) throw new Error("rankAttempts: no attempts given");
  const byIndex = [...attempts].sort((x, y) => x.index - y.index);
  const qualified = byIndex.filter((a) => !isDisqualified(a));
  if (qualified.length === 0) return { index: byIndex[0]!.index, tied: [byIndex[0]!.index], reason: `fallback: every attempt disqualified, keeping the lowest-index attempt (index ${byIndex[0]!.index})` };
  const scored = qualified.map((a) => ({ a, key: rankKey(a.signal!) }));
  const cmp = (x: number[], y: number[]): number => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; };
  scored.sort((x, y) => cmp(x.key, y.key) || x.a.index - y.a.index);
  const best = scored[0]!, tied = scored.filter((s) => cmp(s.key, best.key) === 0).map((s) => s.a.index);
  if (tied.length > 1) return { index: best.a.index, tied, reason: `tie on verify outcome and NOT PROVEN count (${best.key[2]}) between attempts ${tied.join(", ")}` };
  const next = scored[1];
  const at = next ? best.key.findIndex((v, i) => v !== next.key[i]) : -1;
  return { index: best.a.index, tied, reason: next ? `rank: ${RANK_LABELS[at]}${at === 2 ? ` (${best.key[2]} < ${next.key[2]})` : ""}` : "rank: the only qualified attempt" };
}

/** TEN-SPEED-07: a fix round's verify runs the tests that failed last round first, so a still-red file is reported early and the
 *  rest keep their order (stable partition). Order only: every test still runs and no runner flag changes. `prior` is the previous verify output's checks. */
export function failedFirst<T extends TestRef>(tests: T[], prior: ReadonlyArray<{ name?: unknown; result?: unknown }> | undefined): T[] {
  const red = new Set((prior ?? []).filter((c) => c.result === "fail" && typeof c.name === "string").map((c) => c.name as string));
  if (red.size === 0) return tests;
  return [...tests.filter((t) => red.has(refName(t))), ...tests.filter((t) => !red.has(refName(t)))];
}

/** What a round verify may leave out. A round (a verify after a fix round, a commit hook round or a closure round) runs only: the checks that failed or could
 *  not run in the last verify, the Wall and the task's own tests (`keep`), and what the change since that verify affects (`affected`). It runs no `rest`: the one
 *  complete verify before the label (machine.ts) measures everything again on the final commit, so a break in a test called unaffected is found there. */
export function roundTests<T extends TestRef>(tests: T[], keep: ReadonlySet<string>, aff: ReadonlyArray<TestRef>): T[] {
  const want = new Set([...keep, ...aff.map(refName)]);
  return tests.filter((t) => want.has(refName(t)));
}

/** The code graph as `affected` reads it: every test, what the files reach, and the tests that import those files. `builtFor` is the tree the map was built on. */
export interface AffectMap {
  tests: ReadonlyArray<TestRef>;
  builtFor?: string;
  impacted(files: string[]): TestRef[];
  dependents(files: string[]): { tests: TestRef[]; dropped: number; truncated: boolean };
}
export interface AffectOpts {
  /** A manifest, lockfile, runner or build config, env file or CI file (verify.ts reuseCfg, plus the CI and env files named here). */
  configLike(f: string): boolean;
  /** The tree the files are in now; with `map.builtFor` a mismatch means the map is for another tree. */
  tree?: string;
  /** A dependency file changed (verify.ts depsFresh), or a dependency folder did. */
  depsChanged?: boolean;
  /** Every selected test with the command line it runs: a test whose command names a changed file is affected. */
  commands?: ReadonlyArray<{ test: TestRef; line: string }>;
  /** Why the answer is "all", for the event record. */
  onAll?(why: string): void;
}
export type Affected = "all" | { since: string[]; tests: TestRef[] };
const DEP_DIR = /(?:^|\/)(?:node_modules|\.venv|venv|vendor|site-packages|\.tox|\.yarn)(?:\/|$)/;
const CI_OR_ENV = /(?:^|\/)(?:\.github\/|\.gitlab-ci|\.circleci\/|Jenkinsfile|azure-pipelines|\.travis|\.env(?:\.|$)|Dockerfile|docker-compose|Makefile$)/;
/** A source the map and the reverse-dependent scan can read: JS, TS and Python (features/dependents.ts reads no other language). Not a fixture, migration, snapshot or generated file. */
const KNOWN_SOURCE = /\.(?:[cm]?[jt]sx?|py)$/;
const NOT_KNOWN = /(?:^|\/)(?:migrations?|fixtures?|__snapshots__|snapshots?|generated|__generated__|dist|build)(?:\/|$)|\.(?:generated|gen|min|snap)\.|\.snap$|\.d\.ts$/;
/** The checks a round runs besides the ones that failed or could not run: "all" whenever Loki cannot tell what a change reaches. Pure.
 *  `all` when: the last verify has no file hashes (or none of this run); a changed file is not a source the map knows (not code, a migration, a fixture, a generated
 *  file, a language the dependency scan does not read); a manifest, lockfile, runner or build config, env file or CI file changed; a file was deleted, renamed or left
 *  the diff; a dependency folder or file changed; the map was built for another tree; the dependency scan was cut short. Suites, lint, typecheck and build are not
 *  tests: verify.ts treats them as affected by any code change. Otherwise the tests the map reaches from the files changed since that verify, the changed test
 *  files, their reverse dependents, and every test whose command names a changed file. */
export function affected(prev: Record<string, unknown> | undefined, now: Record<string, string>, map: AffectMap, o: AffectOpts): Affected {
  const all = (why: string): "all" => { o.onAll?.(why); return "all"; }, hashes = prev?.file_hashes;
  if (!hashes || typeof hashes !== "object") return all("the last verify has no file hashes");
  const before = hashes as Record<string, string>, since = changedSince(before, now);
  if (o.depsChanged) return all("a dependency file or folder changed");
  if (o.tree !== undefined && map.builtFor !== undefined && map.builtFor !== o.tree) return all("the test map was built for another tree");
  const gone = since.find((f) => now[f] === "-" || (before[f] !== undefined && now[f] === undefined));
  if (gone) return all(`a file was deleted, renamed or left the change: ${gone}`);
  const dep = since.find((f) => DEP_DIR.test(f)); if (dep) return all(`a dependency folder changed: ${dep}`);
  const cfg = since.find((f) => o.configLike(f) || CI_OR_ENV.test(f)); if (cfg) return all(`a manifest, config, env or CI file changed: ${cfg}`);
  const isTest = new Set(map.tests.map((t) => t.path)), odd = since.find((f) => !isTest.has(f) && (!KNOWN_SOURCE.test(f) || NOT_KNOWN.test(f)));
  if (odd) return all(`a changed file the test map does not know: ${odd}`);
  const reach = map.impacted(since), dependents = map.dependents(since);
  if (dependents.truncated || dependents.dropped > 0) return all("the reverse-dependent scan did not finish");
  const named = (o.commands ?? []).filter((c) => since.some((f) => c.line.includes(f))).map((c) => c.test), own = map.tests.filter((t) => since.includes(t.path));
  const seen = new Set<string>(), tests = [...reach, ...own, ...dependents.tests, ...named].filter((t) => { const k = refName(t); if (seen.has(k)) return false; seen.add(k); return true; });
  return { since, tests };
}

/** REUSE IN A COMPLETE RUN: the check a record of this run lets a complete verify skip, or null. The record (util/check_result.ts findCheck, found by tree, cwd, command and variable names) must have been written
 *  by verify, for this check, under the same environment card and install record (`env`), with a result of pass that the check it carries agrees with; a fail (the record keeps no ids or output a fix brief needs),
 *  a not_run, a flaky check and a record of the proof or the seal are never reused. */
export function reusedFrom<C extends { name: string; result?: unknown }>(rec: { by?: unknown; result?: unknown; name?: unknown; env?: unknown; check?: C; tree?: unknown; cwd?: unknown; command?: unknown } | null | undefined, want: { name: string; env: string }): (C & { reused: true; reused_key: string }) | null {
  if (!rec || rec.by !== "verify" || rec.result !== "pass" || rec.name !== want.name || rec.env !== want.env || !rec.check || rec.check.name !== want.name || rec.check.result !== "pass") return null;
  return { ...rec.check, reused: true, reused_key: `${String(rec.tree)}|${String(rec.cwd)}|${String(rec.command)}` };
}

export const QUICK_ONLY_NOTE = "quick re-verify only: the complete verify did not run after the last fix round";
/** QUICK-PRE-RED-REUSE (FireLater#101 run e10-20261209T005638Z-3114 on 11.206.0). A verify records in
 *  `pre_red_measured` each untouched test check its own base rerun showed red by every failing id with the same error lines (name: failing id count). A later
 *  verify of the same run that sees such a check fail again but cannot read its test ids (a per-file run keeps the last 64 KiB of output; on the run's fixture
 *  in tests/min/scope-and-fix.sh, 24 failures printing a DOM dump fill more than that, so the first FAIL lines are gone and failIds returns none) reuses that measurement instead of calling the
 *  check new: only when the check's test file is unchanged against base and since that verify, no test the repo maps to a file changed since then is this
 *  check (`covered`: the tests impacted by those files), no file changed since lies in the check's package (a single-package repo: no file changed at all),
 *  no manifest or runner config changed since, and the failed count it prints now is above 0 and no higher than the ids measured then. Any other no-id failure
 *  keeps today's strict path (the no-id base comparison, then FAILED unless excused there). verify.ts asks once a round runs its tests (the first pass; a round runs no rest, so a check
 *  excused earlier runs only when a later complete verify reaches it) and carries a measurement of a check it did not rerun under the same guards. Not guarded: a dependency dir changed between verifies
 *  with no manifest change. Returns the reused check names. */
export const QUICK_PRE_RED_LINE = "pre-existing as this run's earlier verify measured it on base (every failing id, same errors); its output now was too long to read test ids from, and neither the test nor a file it covers changed since";
export function quickPreRedReuse(prev: Record<string, unknown> | undefined, since: readonly string[], cands: ReadonlyArray<{ name: string; path: string; pkgRoot: string; failed: number | null }>, covered: ReadonlySet<string>, configLike: (f: string) => boolean): string[] {
  const m = prev?.pre_red_measured;
  if (!m || typeof m !== "object" || since.some(configLike)) return [];
  const measured = m as Record<string, unknown>, inPkg = (f: string, root: string): boolean => root === "." || root === "" || f === root || f.startsWith(`${root}/`);
  return cands.filter((c) => { const n = measured[c.name]; return typeof n === "number" && n > 0 && c.failed !== null && c.failed > 0 && c.failed <= n && !covered.has(c.name) && !since.includes(c.path) && !since.some((f) => inPkg(f, c.pkgRoot)); }).map((c) => c.name);
}
/** L025: a verify after a fix round runs on the round scope: the previous verify's blocking check names, the checks it could not run, and the paths changed since it
 *  (fileHashes). Null on a first verify or an output without hashes (a stopped verify), which both run the complete selection. */
export function roundScope(o: Record<string, Record<string, unknown> | undefined>, now: Record<string, string>): { blocking: Set<string>; since: string[]; prev: Record<string, unknown> } | null {
  const prev = o.verify, hashes = prev?.file_hashes, blocking = prev?.blocking_checks;
  if (!prev || typeof o.fix?.round !== "number" || !hashes || typeof hashes !== "object" || !Array.isArray(blocking)) return null;
  const notRun = Array.isArray(prev.checks) ? (prev.checks as { name?: unknown; result?: unknown }[]).filter((c) => c && c.result === "not_run" && typeof c.name === "string").map((c) => c.name as string) : [];
  return { blocking: new Set([...(blocking as string[]), ...notRun]), since: changedSince(hashes as Record<string, string>, now), prev };
}
/** CARRY-FAILURES (#761, the run-safety delpkg fixture on 11.208.0). A failure a verify recorded stays in
 *  force until a verify that reran that check shows it passing. A quick re-verify after a fix round, and a verify stopped at its limit, rerun only part of the
 *  selection, so every check the previous verify recorded as fail, or as not_run, that `now` has no pass, fail or flaky result for is carried into the new
 *  result as it was recorded (ids, first error, base-red status, exogenous attribution), marked `carried`. Before it, a full-suite failure the complete verify
 *  saw vanished when the quick verify after the fix round excused its own reds, and the run was delivered NOT PROVEN in place of FAILED. `now` is in the
 *  published form (a held-out check named "holdout"). Pre-red judgment is never redone: a carried check is base-red exactly when the earlier verify said so. */
export const CARRIED_FROM_COMPLETE = "carried from the complete verify", CARRIED_FROM_EARLIER = "carried from an earlier quick verify that ran it";
export type CarriedCheck = VerifyCheck & { carried?: string };
export function carriedChecks(prev: Record<string, unknown> | undefined, now: ReadonlyArray<{ name: string; result?: unknown }>): { checks: CarriedCheck[]; preRed: string[]; preRedIds: string[]; exo: Record<string, unknown>; indep: string[] } {
  const out = { checks: [] as CarriedCheck[], preRed: [] as string[], preRedIds: [] as string[], exo: {} as Record<string, unknown>, indep: [] as string[] };
  if (!prev || !Array.isArray(prev.checks)) return out;
  const strs = (x: unknown): Set<string> => new Set(Array.isArray(x) ? x.map(String) : []), seen = new Set(now.map((c) => c.name)), ran = new Set(now.filter((c) => c.result === "pass" || c.result === "fail" || c.result === "flaky").map((c) => c.name));
  const pre = strs(prev.pre_red_checks), preIds = strs(prev.pre_red), reds = strs(prev.independent_reds), exo = (prev.exogenous_attribution && typeof prev.exogenous_attribution === "object" ? prev.exogenous_attribution : {}) as Record<string, unknown>;
  for (const c of prev.checks as CarriedCheck[]) {
    if (!c || typeof c.name !== "string" || ran.has(c.name) || !(c.result === "fail" || (c.result === "not_run" && !seen.has(c.name)))) continue;
    out.checks.push({ ...c, carried: typeof c.carried === "string" ? c.carried : prev.verify_scope === "complete" ? CARRIED_FROM_COMPLETE : CARRIED_FROM_EARLIER });
    if (pre.has(c.name)) { out.preRed.push(c.name); out.preRedIds.push(...(c.ids ?? []).filter((i) => preIds.has(i))); }
    if (exo[c.name] !== undefined) out.exo[c.name] = exo[c.name];
    if (c.result === "fail" && reds.has(c.name) && !pre.has(c.name)) out.indep.push(c.name);
  }
  return out;
}
