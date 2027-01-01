// util/test_guard.ts -- weakened-test detection for edited pre-existing test files. The implement and fix sessions may add to any existing test file
// (the Wall stays read-only); the edit is never reverted. Seal caps the verdict at NOT PROVEN and names the file when a deletion, a dropped assertion or test
// case, an added skip/only/xfail marker, an added setup/mock/fixture construct, a teardown added with no new case, or an added process exit is found (testFileWeakened). An added test block (with its own teardown) or a stricter assertion is kept and uncapped.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeGit } from "./safe_git.ts";
import { escapeRegex } from "./regex_escape.ts";
import { literalSkeleton, pinnedLines } from "../e10ext/assert_delta.ts";
import { isTestFile } from "./test_file_text.ts";
import { PERSON_ACCEPTS, PROTECTED_LEAD } from "../features/runner_config.ts";
import { JOURNEYS_DIR, JOURNEYS_FILE } from "../ship/change.ts";

const ASSERT_RE = /\b(?:expect|assert\w*|should|XCTAssert\w*|require\.\w+|self\.assert\w*|Assert\.\w+|t\.(?:is|not|equal|deepEqual|true|false|truthy|falsy|throws|ok|notOk|match|snapshot))\s*[(.]|^\s*assert\s/gm;
const CASE_RE = /\b(?:it|test|describe|context)\s*(?:\.each\b[^(]*)?\(|\bdef\s+test_\w+|@Test\b|\[(?:Fact|Theory|Test|TestMethod)\]|\bfunc\s+Test\w+/g;
const SKIP_RE = /\.(?:skip|only|todo|fails)\s*\(|\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|@(?:Disabled|Ignore)\b|\bt\.Skip\w*\(|\bpytest\.skip\(|\[Ignore\]/g;
// Setup, teardown, mock and fixture constructs: one added to an existing test file can neuter its existing tests without deleting an assertion (PR 472 review).
// Two kinds. FILE-WIDE constructs (hooks, module mocks, fixtures) reach every test in the file, so one added is always a possible weakening. PER-TEST
// constructs (a spy, a stubbed global or env var, monkeypatch) act where they are written: one added together with a new test case is that new case's own
// setup, not a change to the existing ones. A run that only ADDED a test case to an existing file, with a vi.spyOn inside it, was held at NOT PROVEN as
// "weakened test" with every acceptance item met.
const SETUP_RE = /\b(?:beforeEach|beforeAll|vi\.(?:mock|doMock)|jest\.(?:mock|doMock)|mock\.module|setUp|setup_method|autouse)\b|@pytest\.fixture\b|@Before(?:Each|All|Class)?\b|\[(?:SetUp|OneTimeSetUp)\]/g;
// TEARDOWN-NOT-WEAK (realpr 10 on 11.200.0): a teardown hook runs after a test's assertions, so it cannot turn a failing assertion into a pass. One added
// together with a new test case is that case's own cleanup (a new class with its own tearDown) and is not a weakening; one added with no new case still is,
// as before. A process exit added to a test file can end the run before its failures are reported, so that counts as a weakening wherever it is added.
const TEARDOWN_RE = /\b(?:afterEach|afterAll|tearDown|teardown_method)\b|@After(?:Each|All|Class)?\b|\[(?:TearDown|OneTimeTearDown)\]/g;
const EXIT_RE = /\b(?:process\.exit|process\.exitCode|os\._exit|sys\.exit|os\.Exit)\b/g;
const LOCAL_SETUP_RE = /\b(?:vi\.(?:spyOn|stubGlobal|stubEnv)|jest\.spyOn|monkeypatch)\b/g;
const count = (re: RegExp, text: string): number => (text.match(re) ?? []).length;
/** True when the new text drops an assertion or a test case, or adds a skip/only/xfail marker or a setup, teardown, mock or fixture construct, compared with the base text. Only added test blocks pass. */
// Forms the three patterns above miss (Rust, unittest, Go), counted apart so that one of these replacing one of those still counts as before.
const X_ASSERT_RE = /\bassert\w*!\s*[([{]|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g;
const X_CASE_RE = /#\[(?:\w+::)*test\b/g;
const X_SKIP_RE = /#\[ignore\b|@(?:unittest\.)?(?:skipIf|skipUnless|expectedFailure)\b|\bself\.skipTest\(|\braise\s+(?:unittest\.)?SkipTest\b/g;
const weakensOther = (base: string, head: string): boolean =>
  count(ASSERT_RE, head) + count(X_ASSERT_RE, head) < count(ASSERT_RE, base) + count(X_ASSERT_RE, base) || count(CASE_RE, head) + count(X_CASE_RE, head) < count(CASE_RE, base) + count(X_CASE_RE, base) || count(X_SKIP_RE, head) > count(X_SKIP_RE, base);
export function weakensTest(baseText: string, newText: string): boolean {
  const moreCases = count(CASE_RE, newText) > count(CASE_RE, baseText);
  return count(ASSERT_RE, newText) < count(ASSERT_RE, baseText) || count(CASE_RE, newText) < count(CASE_RE, baseText) || count(SKIP_RE, newText) > count(SKIP_RE, baseText) || count(SETUP_RE, newText) > count(SETUP_RE, baseText) || (!moreCases && count(LOCAL_SETUP_RE, newText) > count(LOCAL_SETUP_RE, baseText)) || (!moreCases && count(TEARDOWN_RE, newText) > count(TEARDOWN_RE, baseText)) || count(EXIT_RE, newText) > count(EXIT_RE, baseText) || weakensOther(baseText, newText);
}

// E10 TEST WEAKENING (LOKI_E10_TEST_WEAKENING, default on; 0/off/false/no opts out): the same detection as weakensTest, but per finding (file, line, kind) so the receipt and the PR body
// can show where. No model. Kinds: deleted_case (a pre-existing test case gone, with no moved or rewritten replacement), deleted_assertion (a kept case with fewer assertions),
// skip_marker (a skip, only, todo or expected-failure marker added), always_true (an assertion added that cannot fail). Only deleted_case, skip_marker and unreadable hold the label; the
// rest are reported. A case whose title or body reappears in an added case anywhere in the change (a rename or a move), or that a new case in the same file replaces, is not deleted.
export type WeakKind = "deleted_case" | "deleted_assertion" | "skip_marker" | "always_true" | "unreadable";
export interface WeakFinding { file: string; line: number; kind: WeakKind }
export const testWeakeningOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_TEST_WEAKENING"] ?? "").trim());
export const WEAK_HOLD_KINDS: ReadonlySet<WeakKind> = new Set<WeakKind>(["deleted_case", "skip_marker", "unreadable"]);
const ALWAYS_TRUE_RE = /\bexpect\(\s*(?:true|1)\s*\)\.(?:toBe\(\s*(?:true|1)\s*\)|toBeTruthy\(\))|\bassert\s+(?:True|1)\s*(?:$|#|,)|\bassert(?:True|That)?\(\s*(?:true|True|1)\s*[,)]|\bassert\.(?:ok|isTrue)\(\s*true\s*[,)]|\bassert\s+(\w+)\s*==\s*\1\s*(?:$|#|,)|\bassertEquals?\(\s*(\w+)\s*,\s*\2\s*\)/;
const ANNOT_RE = /^\s*(?:@Test\b|\[(?:Fact|Theory|Test|TestMethod)\])/;
const TITLE_RES = [/\b(?:it|test)(?:\.\w+)?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/, /\bdef\s+(test_\w+)/, /\bfunc\s+(Test\w+)/];
interface CaseAt { title: string; line: number; body: string; asserts: number }
function casesOf(text: string): CaseAt[] {
  const lines = text.split("\n"), starts: { title: string; line: number }[] = [];
  lines.forEach((l, i) => {
    const m = TITLE_RES[0]!.exec(l); if (m) { starts.push({ title: m[2]!, line: i + 1 }); return; }
    const py = TITLE_RES[1]!.exec(l) ?? TITLE_RES[2]!.exec(l); if (py) { starts.push({ title: py[1]!, line: i + 1 }); return; }
    if (ANNOT_RE.test(l)) { for (let k = i + 1; k < Math.min(lines.length, i + 4); k++) { const n = /\b(\w+)\s*\(/.exec(lines[k]!); if (n && !/^\s*[@[]/.test(lines[k]!)) { starts.push({ title: n[1]!, line: k + 1 }); break; } } }
  });
  return starts.map((c, i) => { const end = i + 1 < starts.length ? starts[i + 1]!.line - 1 : lines.length, body = lines.slice(c.line, end).map((x) => x.trim()).filter(Boolean).join("\n"); return { ...c, body, asserts: count(ASSERT_RE, body) }; });
}
const multiset = (text: string): Map<string, number> => { const m = new Map<string, number>(); for (const l of text.split("\n")) { const t = l.trim(); if (t) m.set(t, (m.get(t) ?? 0) + 1); } return m; };
/** Per-finding weakening of the pre-existing test files in a change. entries are the diff's status and path pairs (--no-renames); an added file is never read as weakened. Pure read, no model. */
export function testWeakening(repoDir: string, baseSha: string, headSha: string | null, entries: { status: string; rel: string }[]): WeakFinding[] {
  const read = (rel: string, head: boolean): string => (head ? (headSha === null ? readFileSync(join(repoDir, rel), "utf8") : safeGit(repoDir, ["show", `${headSha}:${rel}`])) : safeGit(repoDir, ["show", `${baseSha}:${rel}`]));
  const out: WeakFinding[] = [];
  type Occurrence = { file: string; test: CaseAt };
  const missing: Occurrence[] = [], pool: Occurrence[] = [];
  for (const e of entries) {
    if (!isTestFile(e.rel)) continue;
    let t: { base: string; head: string };
    try {
      t = { base: e.status === "A" ? "" : read(e.rel, false), head: e.status === "D" ? "" : read(e.rel, true) };
    } catch { if (e.status !== "A") out.push({ file: e.rel, line: 0, kind: "unreadable" }); continue; }
    const caseDrop = count(CASE_RE, t.head) < count(CASE_RE, t.base), skipRise = count(SKIP_RE, t.head) > count(SKIP_RE, t.base); // a finding holds only when the file-level count moves the same way, so a wrapped title, a parametrized case or an edited skipped title never holds
    const baseCases = casesOf(t.base), headCases = casesOf(t.head);
    // Suites may repeat a title. Reserve unchanged bodies first, then pair the remaining occurrences in file order.
    // Each head case can account for only one base case, even when both bodies are identical.
    const byTitle = new Map<string, CaseAt[]>();
    for (const c of headCases) {
      const group = byTitle.get(c.title);
      if (group) group.push(c); else byTitle.set(c.title, [c]);
    }
    const unmatched = baseCases.filter((c) => {
      const group = byTitle.get(c.title), i = group?.findIndex((h) => h.body === c.body) ?? -1;
      if (!group || i < 0) return true;
      group.splice(i, 1);
      return false;
    });
    for (const c of unmatched) {
      const kept = byTitle.get(c.title)?.shift();
      if (kept) {
        if (kept.asserts < c.asserts) out.push({ file: e.rel, line: kept.line, kind: "deleted_assertion" });
      } else if (caseDrop) missing.push({ file: e.rel, test: c });
    }
    // Only newly titled cases can replace another case. Repeating an existing title earns no rewrite credit.
    const had = new Set(baseCases.map((c) => c.title));
    for (const test of headCases) if (!had.has(test.title)) pool.push({ file: e.rel, test });
    if (e.status === "A") continue;
    const before = multiset(t.base);
    t.head.split("\n").forEach((l, i) => {
      const k = l.trim(); if (!k) return; const left = before.get(k) ?? 0; if (left > 0) { before.set(k, left - 1); return; }
      SKIP_RE.lastIndex = 0;
      if (SKIP_RE.test(l)) { if (skipRise) out.push({ file: e.rel, line: i + 1, kind: "skip_marker" }); }
      else if (ALWAYS_TRUE_RE.test(l)) out.push({ file: e.rel, line: i + 1, kind: "always_true" });
    });
  }
  // Consume each candidate just once. Resolve moves and renames before allowing a same-file rewrite.
  const consume = (matches: (p: Occurrence) => boolean): boolean => {
    const i = pool.findIndex(matches);
    if (i < 0) return false;
    pool.splice(i, 1);
    return true;
  };
  const remaining = missing.filter(({ test }) => !consume((p) => test.body !== "" && p.test.body === test.body))
    .filter(({ test }) => !consume((p) => p.test.title === test.title));
  for (const { file, test } of remaining) {
    if (!consume((p) => p.file === file)) out.push({ file, line: test.line, kind: "deleted_case" });
  }
  return out;
}
/** The files whose findings hold the label (deleted_case, skip_marker, unreadable), in order, once each. */
export const weakeningHeldFiles = (f: WeakFinding[]): string[] => [...new Set(f.filter((x) => WEAK_HOLD_KINDS.has(x.kind)).map((x) => x.file))];

/** True when an edited pre-existing test file must cap the verdict: it was deleted or retyped (status D or T), or its text at headSha (null: the file on disk)
 *  weakens the base text (see weakensTest). An unreadable blob or file counts as weakened (fail-safe). Pure read, never edits the tree. */
export function testFileWeakened(repoDir: string, baseSha: string, headSha: string | null, rel: string, status: string, task = ""): boolean {
  if (status === "D" || status === "T") return true;
  try {
    const base = safeGit(repoDir, ["show", `${baseSha}:${rel}`]), head = headSha === null ? readFileSync(join(repoDir, rel), "utf8") : safeGit(repoDir, ["show", `${headSha}:${rel}`]);
    if (!weakensTest(base, head)) return false;
    return !weakenExcuseOn() || excusedEdit(repoDir, baseSha, headSha, rel, base, head, task) === null;
  } catch { return true; }
}
/** Why an edited test file the count rule reads as weakened is kept uncapped (FL24-WEAK), or null when it is not excused. Seal lists it on the receipt, so an excuse is never silent. */
export function weakenExcuse(repoDir: string, baseSha: string, headSha: string | null, rel: string, task = ""): string | null {
  if (!weakenExcuseOn()) return null;
  try {
    const base = safeGit(repoDir, ["show", `${baseSha}:${rel}`]), head = headSha === null ? readFileSync(join(repoDir, rel), "utf8") : safeGit(repoDir, ["show", `${headSha}:${rel}`]);
    return weakensTest(base, head) ? excusedEdit(repoDir, baseSha, headSha, rel, base, head, task) : null;
  } catch { return null; }
}

/** FL24-WEAK (LOKI_E10_WEAK_EXCUSE, default on, =0 restores the count rule alone). Two edits the count rule read as weakening are not:
 *  (1) TASK-CASE: fewer assertions only inside test cases the task names by their exact title (FireLater#24 s1: the issue asked to update
 *  'should search across title, issue_number, description' from three ILIKE assertions to two full-text ones). Every changed line must sit
 *  inside one such case on base and on head, the case keeps an assertion, and no case is dropped or skipped.
 *  (2) NEW-MOCK (LOKI_E10_WEAK_MOCK_NEW: unset is the tightened clause only, 0 the 11.197.1 behavior, 1 the tightened clause plus the two broad clauses below). The tightened
 *  clause excuses an added mock of a module new in the change (FireLater#101: one vi.mock of a module the change itself adds) only when the files the test's existing cases run are
 *  merely wired to that module. Every condition must hold per added mock call: the target is absent on base and present on head; every line of the mock call is added and the test
 *  file loses no line; the written factory is inert (bare vi.fn()/jest.fn() members); no substantive line of the target was removed from a pre-existing non-test file (not moved code);
 *  the pre-existing non-test files the test reaches by relative import (not past a module it already replaces) are followed, an alias or over 400 files keeps the cap; none of them
 *  loses a line; each gains only blank lines, comments, imports of the target or discarded calls of its exports; the test already replaces every module such a file imports; and no
 *  runner or resolver configuration changed. Anything the rule cannot read keeps the cap. The refusal reason goes on the test.weakening event (takeWeakMockRefusals).
 *  The two broad clauses (only with =1): a setup hook inside a describe block the change added, a module mock whose target file is new in this change, or one whose factory only returns
 *  bare vi.fn()/jest.fn() stubs for a logging or metrics module (s2's beforeEach and its search-history, saved-filter, search-analytics and logger mocks).
 *  The task must ask for the test itself to change near the title ("the test ... is updated", "update the test"): a title quoted only as failing, or with "update the code", excuses nothing.
 *  The two broad clauses are OFF unless LOKI_E10_WEAK_MOCK_NEW=1: a mock of a new module can still reach an existing test when the change moved logic into that module. Anything else keeps the cap. Fail-safe: an unreadable diff excuses nothing. */
export const weakenExcuseOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_WEAK_EXCUSE"] ?? "").trim());
export const weakMockNewOn = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|on|true|yes)$/i.test((env["LOKI_E10_WEAK_MOCK_NEW"] ?? "").trim());
/** LOKI_E10_WEAK_MOCK_NEW, three states: unset or 0/off is "off" (the 11.197.1 behavior, the default in 11.200.0: the 11.200.0 verifier showed the tightened clause excusing a mock that hides a failing existing assertion through a spy), "strict" is the tightened new-module mock clause only (opt-in), 1/on/true/yes is "broad" (the tightened clause plus the two broad clauses). */
export const weakMockNewMode = (env: NodeJS.ProcessEnv = process.env): "off" | "strict" | "broad" => weakMockNewOn(env) ? "broad" : /^strict$/i.test((env["LOKI_E10_WEAK_MOCK_NEW"] ?? "").trim()) ? "strict" : "off";
const refusals = new Set<string>();
/** The reasons the tightened rule refused an added new-module mock since the last call, then cleared. Seal puts them on the test.weakening event so later runs show which condition real changes hit. */
export function takeWeakMockRefusals(): string[] { const r = [...refusals].slice(0, 12); refusals.clear(); return r; }
const UPDATE_ASK_RE = /\btests?\b(?:(?!\.\s)[^\n]){0,200}?\b(?:is|are|be|gets?|must be|should be)\s+(?:updated|changed|rewritten|replaced)\b|\b(?:update|change|rewrite|replace)\s+(?:the\s+|this\s+|that\s+|its\s+)?(?:existing\s+)?(?:test|assertion|expectation)s?\b/i;
/** True when the task quotes `title` and asks, within the same stretch of text (200 characters either side), for that test to be updated. */
function taskAsksUpdate(task: string, title: string): boolean {
  for (let i = task.indexOf(title); i >= 0; i = task.indexOf(title, i + 1)) if (UPDATE_ASK_RE.test(task.slice(Math.max(0, i - 200), i + title.length + 200))) return true;
  return false;
}
const CASE_START_RE = /^\s*(?:it|test)(?:\.\w+)?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/;
const ANY_CASE_RE = /^\s*(?:it|test|describe|context)(?:\.\w+)?\s*\(/;
const HOOK_RE = /\b(?:beforeEach|afterEach|beforeAll|afterAll)\s*\(/;
const MOCK_RE = /\b(?:vi|jest)\.(?:mock|doMock)\s*\(\s*(['"])([^'"]+)\1/;
const OBSERVABILITY_RE = /^(?:logger|log|logging|metrics|telemetry|tracing|tracer)$/i;
const STUB_FACTORY_RE = /^\s*(?:vi|jest)\.(?:mock|doMock)\s*\(\s*['"][^'"]+['"]\s*,\s*\(\)\s*=>\s*\(\{\s*(?:\w+\s*:\s*)?\{\s*(?:\w+\s*:\s*(?:vi|jest)\.fn\(\)\s*(?:,\s*)?)+\}\s*,?\s*\}\)\s*,?\s*\)\s*;?\s*$/;
interface Hunk { b0: number; bn: number; h0: number; hn: number }
function hunksOf(patch: string): Hunk[] {
  return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({ b0: Number(m[1]), bn: m[2] === undefined ? 1 : Number(m[2]), h0: Number(m[3]), hn: m[4] === undefined ? 1 : Number(m[4]) }));
}
/** The title of the it()/test() case that holds lines [from, to] (1-based) of `lines`, or null when the range is outside one case or crosses into another. */
function caseHolding(lines: string[], from: number, to: number): { title: string; start: number; end: number } | null {
  let start = -1;
  for (let i = Math.min(from, lines.length) - 1; i >= 0; i--) { if (CASE_START_RE.test(lines[i]!)) { start = i; break; } if (ANY_CASE_RE.test(lines[i]!) && i < from - 1) return null; }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (ANY_CASE_RE.test(lines[i]!)) { end = i; break; }
  if (to > end) return null;
  for (let i = from - 1; i < Math.min(to, lines.length); i++) if (i !== start && ANY_CASE_RE.test(lines[i]!)) return null;
  return { title: CASE_START_RE.exec(lines[start]!)![2]!, start, end };
}
function excusedEdit(repoDir: string, baseSha: string, headSha: string | null, rel: string, base: string, head: string, task: string): string | null {
  if (count(CASE_RE, head) < count(CASE_RE, base) || count(SKIP_RE, head) > count(SKIP_RE, base) || count(X_ASSERT_RE, head) < count(X_ASSERT_RE, base) || count(X_CASE_RE, head) < count(X_CASE_RE, base) || count(X_SKIP_RE, head) > count(X_SKIP_RE, base)) return null;
  const why: string[] = [];
  const patch = safeGit(repoDir, headSha ? ["diff", "-U0", "--no-color", `${baseSha}:${rel}`, `${headSha}:${rel}`] : ["diff", "-U0", "--no-color", baseSha, "--", rel]);
  const hunks = hunksOf(patch); if (hunks.length === 0) return null;
  const bl = base.split("\n"), hl = head.split("\n"), added = new Set<number>();
  for (const h of hunks) for (let i = 0; i < h.hn; i++) added.add(h.h0 + i);
  // (1) a dropped assertion count is excused only when every hunk that removes lines sits inside one task-named case on both sides
  if (count(ASSERT_RE, head) < count(ASSERT_RE, base)) {
    const removing = hunks.filter((h) => h.bn > 0);
    const named = removing.length > 0 && removing.every((h) => {
      const b = caseHolding(bl, h.b0, h.b0 + h.bn - 1), n = h.hn > 0 ? caseHolding(hl, h.h0, h.h0 + h.hn - 1) : caseHolding(hl, Math.max(1, h.h0), Math.max(1, h.h0));
      if (!b || !n || b.title !== n.title || b.title.length < 8 || !taskAsksUpdate(task, b.title)) return false;
      return count(ASSERT_RE, hl.slice(n.start, n.end).join("\n")) > 0;
    });
    if (!named) return null;
    why.push("fewer assertions only inside test cases the task asks to update");
  }
  // (2) every added setup construct must be one that cannot reach an existing test
  if (count(SETUP_RE, head) > count(SETUP_RE, base)) {
    const exists = (ref: string, p: string): boolean => { try { safeGit(repoDir, ["cat-file", "-e", `${ref}:${p}`], { stdio: "ignore" }); return true; } catch { return false; } };
    const onHead = (p: string): boolean => (headSha ? exists(headSha, p) : (() => { try { readFileSync(join(repoDir, p)); return true; } catch { return false; } })());
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const candidates = (spec: string, from = rel): string[] => {
      const d = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
      const p = normalizeRel(d ? `${d}/${spec}` : spec); if (p === null) return [];
      const stem = p.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
      return [...new Set([p, ...["ts", "tsx", "js", "mjs", "cjs", "jsx", "mts", "cts"].map((x) => `${stem}.${x}`), ...["ts", "tsx", "js"].map((x) => `${stem}/index.${x}`)])];
    };
    // A package the test's own subject starts importing (FireLater#24: header.tsx gained `useRouter` from 'next/navigation', and Header.test.tsx cannot
    // render it without mocking that package). The mock can only stand in for a dependency this file's tests never exercised, since their subject did not
    // have it. The subject is a non-test file the test imported on base by a relative path, or one with the test's stem in its directory or the parent
    // directory (names compared without case: Header.test.tsx imports '../Header', the file is header.tsx). An import gained by any other file excuses
    // nothing: a file-wide mock of a package another module already used would silence this file's existing tests. Bare package names only.
    let addedImports: string | null = null;
    const subjectOf = (): ((file: string) => boolean) => {
      const low = (x: string): string => x.toLowerCase(), up = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "", stem = (f: string): string => low(f.slice(f.lastIndexOf("/") + 1)).replace(/\.(?:test|spec)(?=\.[^.]+$)/, "").replace(/\.[^.]+$/, "");
      const imported = new Set([...base.matchAll(/(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].flatMap((m) => candidates(m[1]!)).map(low));
      return (file) => !isTestFile(file) && (imported.has(low(file)) || ((dir === "" ? [""] : [dir, up]).map(low).includes(low(file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "")) && stem(file) === stem(rel)));
    };
    const newlyImported = (spec: string): boolean => {
      if (spec.startsWith(".") || spec.startsWith("/")) return false;
      if (addedImports === null) {
        try {
          let file = ""; const keep: string[] = [], subject = subjectOf();
          for (const l of safeGit(repoDir, ["diff", "-U0", "--no-color", baseSha, ...(headSha ? [headSha] : [])]).split("\n")) {
            if (l.startsWith("+++ ")) file = l.startsWith("+++ b/") && subject(l.slice(6).replace(/\t$/, "")) ? l.slice(6).replace(/\t$/, "") : "";
            else if (l.startsWith("-") && !l.startsWith("---") && file) keep.push(`gone ${l.slice(1)}`);
            else if (l.startsWith("+") && !l.startsWith("+++") && file) keep.push(`new ${l.slice(1)}`);
          }
          addedImports = keep.join("\n");
        } catch { addedImports = ""; }
      }
      const q = escapeRegex(spec), imp = (kind: string): RegExp => new RegExp(`^${kind} .*(?:\\bfrom\\s*|\\brequire\\(\\s*|\\bimport\\s*\\(?\\s*)['"]${q}['"]`, "m");
      return imp("new").test(addedImports) && !imp("gone").test(addedImports); // an import that only moved (removed and added) is not new
    };
    let excused = 0, strictUsed = false;
    const IMPORT_RE = /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g;
    interface FD { status: string; add: string[]; del: string[] }
    let fdCache: Map<string, FD> | null = null;
    const fileDiffs = (): Map<string, FD> => {
      if (fdCache) return fdCache; const m = new Map<string, FD>(); let cur: FD | null = null, a = "", b = "";
      for (const l of safeGit(repoDir, ["diff", "-U0", "--no-color", "--no-renames", baseSha, ...(headSha ? [headSha] : [])]).split("\n")) {
        if (l.startsWith("diff --git ")) { cur = null; a = ""; b = ""; }
        else if (l.startsWith("--- ")) a = l.slice(4).replace(/\t$/, "");
        else if (l.startsWith("+++ ")) { b = l.slice(4).replace(/\t$/, ""); const f = b === "/dev/null" ? a.slice(2) : b.slice(2); cur = { status: a === "/dev/null" ? "A" : b === "/dev/null" ? "D" : "M", add: [], del: [] }; m.set(f, cur); }
        else if (cur && l.startsWith("+")) cur.add.push(l.slice(1)); else if (cur && l.startsWith("-")) cur.del.push(l.slice(1));
      }
      if (!headSha) { try { for (const f of safeGit(repoDir, ["ls-files", "--others", "--exclude-standard"]).split("\n")) if (f && !m.has(f)) m.set(f, { status: "A", add: [], del: [] }); } catch { /* a tree that cannot be listed adds nothing */ } } // verify reads the worktree: a new file is untracked and absent from git diff
      return (fdCache = m);
    };
    const showBase = (p: string): string | null => { try { return safeGit(repoDir, ["show", `${baseSha}:${p}`]); } catch { return null; } };
    const readHead = (p: string): string | null => { try { return headSha ? safeGit(repoDir, ["show", `${headSha}:${p}`]) : readFileSync(join(repoDir, p), "utf8"); } catch { return null; } };
    const INERT_FN = /(?:vi|jest)\.fn\(\)(?:\.mock(?:Resolved|Return)Value\(\s*(?:undefined)?\s*\))?/g;
    const CONFIG_RE = /(?:^|\/)(?:(?:vitest|jest|vite)\.(?:config|setup|workspace)\.[cm]?[jt]s|jest\.config\.json|tsconfig[^/]*\.json|babel\.config\.[cm]?js|\.babelrc)$|(?:^|\/)__mocks__\//;
    // The tightened new-module mock rule (LOKI_E10_WEAK_MOCK_NEW unset or on): null when the mock is excused, else the first reason it is not
    const strictRefusal = (spec: string, cs: string[], body: string): string | null => {
      if (hunks.some((h) => h.bn > 0)) return "the test file loses a line";
      const tgt = cs.find(onHead); if (!tgt) return "target not on head";
      // (1) inert factory, written out: members that are only bare fn stubs returning nothing (a mock with no factory is refused: what replaces the module is then decided outside the diff the rule reads)
      const flatBody = body.replace(/\n/g, " ").replace(INERT_FN, "F");
      if (!/^\s*(?:vi|jest)\.(?:mock|doMock)\s*\(\s*['"][^'"]+['"]\s*,\s*(?:async\s*)?\(\)\s*=>\s*\(\s*\{[\w\s:,{}$]*\}\s*\)\s*,?\s*\)\s*;?\s*$/.test(flatBody)) return "factory is not inert";
      // (1b) the target shadows nothing: no module on base answers to the same specifier without its extension (x.ts beside x/index.ts, or the reverse)
      { const stemAll = tgt.replace(/\.(?:[cm]?[jt]sx?)$/, ""), exts = ["ts", "tsx", "js", "mjs", "cjs", "jsx", "mts", "cts"], par = stemAll.endsWith("/index") ? stemAll.slice(0, -6) : null;
        const sib = [...exts.flatMap((x) => [`${stemAll}.${x}`, `${stemAll}/index.${x}`]), ...(par ? exts.map((x) => `${par}.${x}`) : [])];
        if (sib.some((c) => exists(baseSha, c))) return "target shadows a module that exists on base"; }
      const diffs = fileDiffs();
      for (const f of diffs.keys()) if (CONFIG_RE.test(f)) return `test runner or resolver configuration changed: ${f}`;
      // (2) the target is new code, not moved code: none of its substantive lines was removed from a pre-existing file in this change
      const removed = new Set<string>(); for (const [f, d] of diffs) if (!isTestFile(f)) for (const l of d.del) { const t = l.trim(); if (t.length >= 16) removed.add(t); }
      const tt = readHead(tgt); if (tt === null) return "target unreadable";
      for (const l of tt.split("\n")) { const t = l.trim(); if (t.length >= 16 && !/^(?:import|export)\b.*\bfrom\b/.test(t) && removed.has(t)) return `target holds a line removed elsewhere in the change: ${t.slice(0, 60)}`; }
      // (3) closure of the test's base imports, stopping at modules the test replaces on base with a factory that keeps none of the real module
      const mockedOnBase = new Set<string>(); { const bl2 = base.split("\n"); for (let i = 0; i < bl2.length; i++) { const mm = MOCK_RE.exec(bl2[i]!); if (!mm || !mm[2]!.startsWith(".")) continue; let depth = 0, k = i, txt = ""; for (; k < bl2.length; k++) { txt += bl2[k]! + "\n"; for (const ch of bl2[k]!) { if (ch === "(") depth++; else if (ch === ")") depth--; } if (depth <= 0) break; } if (!/importActual|requireActual|importOriginal/.test(txt) && /^\s*['"]\s*,\s*(?:async\s*)?\(\s*\)\s*=>/.test(txt.slice(txt.indexOf(mm[2]!) + mm[2]!.length))) for (const c of candidates(mm[2]!)) mockedOnBase.add(c); } }
      const ancestors = (file: string): string[] => { const parts = file.split("/").slice(0, -1), out = [""]; for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join("/") + "/"); return out; };
      const closure = new Set<string>(), queue: { file: string; text: string }[] = [{ file: rel, text: base }];
      while (queue.length) {
        const { file, text } = queue.shift()!;
        for (const m of text.matchAll(IMPORT_RE)) {
          const s = m[1]!;
          if (!s.startsWith(".")) { if (/^(?:@\/|~\/?|#)/.test(s)) return `path alias import cannot be followed: ${s} in ${file}`; const seg = s.split("/")[0]!; if (s.includes("/") && !seg.startsWith("@") && ancestors(file).some((a) => exists(baseSha, `${a}${seg}`))) return `bare import may be a path alias: ${s} in ${file}`; continue; }
          const hit = candidates(s, file).find((c) => exists(baseSha, c)); if (!hit) continue; // new on head or not a source file
          if (mockedOnBase.has(hit)) continue; // replaced for every importer in this test file
          if (closure.has(hit) || isTestFile(hit)) continue; closure.add(hit); if (closure.size > 400) return "import closure over 400 files";
          const t = showBase(hit); if (t !== null && /\.(?:[cm]?[jt]sx?)$/.test(hit)) queue.push({ file: hit, text: t });
        }
      }
      let wired = false;
      // (4) every changed file in the closure is only wired to the target: no removed line; added lines are blank, comments, single-line imports/exports, or result-discarded calls of the target's exports
      for (const f of closure) {
        const d = diffs.get(f); if (!d) continue;
        if ((d.status === "D" || d.del.length > 0)) return `a file the existing cases run loses a line: ${f}`;
        // (5) isolation convention: the test already replaces every module this file imports on base, so its existing cases never observed a collaborator's effects
        { const bt = showBase(f) ?? ""; for (const m of bt.matchAll(IMPORT_RE)) { const s2 = m[1]!; if (!s2.startsWith(".")) continue; const hit = candidates(s2, f).find((c) => exists(baseSha, c)); if (hit && !mockedOnBase.has(hit)) return `the test does not replace every module ${f} imports on base: ${s2}`; } }
        const names = new Set<string>();
        for (const l of d.add) { const im = /^\s*import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/.exec(l); if (im && im[2]!.startsWith(".") && candidates(im[2]!, f).includes(tgt)) for (const n of im[1]!.split(",")) { const nm = n.trim().split(/\s+as\s+/).pop()!.trim(); if (nm) names.add(nm); } }
        for (const l of d.add) {
          const t = l.trim();
          if (t === "" || t.startsWith("//") || /^\/\*(?:(?!\*\/).)*\*\/$/.test(t)) continue; // a whole-line comment only: code after a closing block comment is code
          const fromM = /^(?:import|export)\b[^;]*\bfrom\s*['"]([^'"]+)['"]\s*;?$/.exec(t);
          if (fromM) { if (fromM[1]!.startsWith(".") && candidates(fromM[1]!, f).includes(tgt)) wired = true; continue; }
          const call = /^(?:await\s+)?([\w$]+)\(\s*[\w$.,\s'"]*\)\s*;?$/.exec(t);
          if (call && names.has(call[1]!)) continue;
          return `a file the existing cases run gains more than wiring: ${f}: ${t.slice(0, 60)}`;
        }
      }
      if (!wired) return "no file the existing cases run imports the target";
      return null;
    };
    for (const n of added) {
      const line = hl[n - 1] ?? ""; const hits = count(SETUP_RE, line); if (hits === 0) continue;
      const m = MOCK_RE.exec(line);
      if (m) {
        const spec = m[2]!, cs = spec.startsWith(".") ? candidates(spec) : [];
        // the mock call and its factory: lines from here until the parentheses balance, all of them added
        let depth = 0, k = n - 1, body = "";
        for (; k < hl.length; k++) { body += hl[k]! + "\n"; for (const ch of hl[k]!) { if (ch === "(") depth++; else if (ch === ")") depth--; } if (depth <= 0) break; }
        const allAdded = Array.from({ length: k - (n - 1) + 1 }, (_, j) => n + j).every((x) => added.has(x));
        const fresh = cs.length > 0 && !cs.some((c) => exists(baseSha, c)) && cs.some(onHead);
        const stub = OBSERVABILITY_RE.test((spec.split("/").pop() ?? "").replace(/\.\w+$/, "")) && STUB_FACTORY_RE.test(body.replace(/\n/g, " "));
        if (weakMockNewOn() && allAdded && (fresh || stub)) { excused += hits; continue; }
        if (weakMockNewMode() !== "off" && allAdded && fresh) {
          const no = strictRefusal(spec, cs, body);
          if (no === null) { excused += hits; strictUsed = true; continue; }
          refusals.add(`${rel}: ${spec}: ${no}`);
        }
        if (allAdded && newlyImported(spec)) { excused += hits; continue; }
        return null;
      }
      if (HOOK_RE.test(line)) {
        const ind = /^\s*/.exec(line)![0].length; let owner = -1;
        for (let i = n - 2; i >= 0; i--) { const l = hl[i]!; if (/\bdescribe\s*\(/.test(l) && /^\s*/.exec(l)![0].length < ind) { owner = i + 1; break; } }
        if (weakMockNewOn() && owner > 0 && added.has(owner)) { excused += hits; continue; }
        return null;
      }
      return null;
    }
    if (count(SETUP_RE, head) - excused > count(SETUP_RE, base)) return null;
    why.push(strictUsed ? "added mock of a module new in the change, inert, with the files the existing cases run only wired to it and every module they import already replaced by the test" : "added setup only in describe blocks the change added, or mocks of modules new in the change or of a package the test's own subject starts importing");
  }
  return why.join("; ") || null;
}
const normalizeRel = (p: string): string | null => { const out: string[] = []; for (const s of p.split("/")) { if (s === "" || s === ".") continue; if (s === "..") { if (!out.length) return null; out.pop(); } else out.push(s); } return out.join("/"); };

// E4 defect pin: an existing assertion that pins the wrong value the issue reports must change with the fix, so a pure value replacement of it is not "weakened".
// Always listed (never silent), never evidence for VERIFIED (provenance already marks an edited pre-existing test agent-authored), and seal requires it to fail on the base commit.
export interface DefectPinEdit { file: string; line: number; old: string; new: string }
export const defectPinNote = (e: DefectPinEdit): string => `value change (defect pin): ${e.file}:${e.line} ${e.old} -> ${e.new}`;
const MAX_PIN_FILES = 400, MAX_PIN_BYTES = 200_000;
/** Pinned assertions across the tracked test files at ref (null: the worktree). Empty when the task reports no wrong value. Pure read. */
export function findDefectPins(repoDir: string, task: string, ref: string | null = null): { file: string; line: number; text: string }[] {
  try {
    const files = safeGit(repoDir, ref ? ["ls-tree", "-r", "--name-only", ref] : ["ls-files"]).split("\n").filter((f) => f && isTestFile(f)).slice(0, MAX_PIN_FILES);
    return files.flatMap((f) => {
      let text = ""; try { text = ref ? safeGit(repoDir, ["show", `${ref}:${f}`]) : readFileSync(join(repoDir, f), "utf8"); } catch { return []; }
      return text.length > MAX_PIN_BYTES ? [] : pinnedLines(text, task).map((p) => ({ file: f, line: p.line, text: p.text.trim() }));
    });
  } catch { return []; }
}
/** The pinned lines of an edited pre-existing test that were rewritten by a pure literal replacement (same code, a different value). A structural change, a deletion or an unpinned line is not listed here. Fail closed: any error is []. */
export function defectPinEdits(repoDir: string, baseSha: string, headSha: string | null, rel: string, task: string): DefectPinEdit[] {
  try {
    const pins = pinnedLines(safeGit(repoDir, ["show", `${baseSha}:${rel}`]), task);
    if (!pins.length) return [];
    const patch = safeGit(repoDir, headSha ? ["diff", "-U0", "--no-color", `${baseSha}:${rel}`, `${headSha}:${rel}`] : ["diff", "-U0", "--no-color", baseSha, "--", rel]);
    const out: DefectPinEdit[] = []; let m: RegExpExecArray | null;
    const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@.*\n((?:[-+\\].*\n?)*)/gm;
    while ((m = hunkRe.exec(patch))) {
      const start = Number(m[1]), rem: string[] = [], add: string[] = [];
      for (const l of m[3]!.split("\n")) { if (l.startsWith("-")) rem.push(l.slice(1)); else if (l.startsWith("+")) add.push(l.slice(1)); }
      rem.forEach((old, k) => {
        const pin = pins.find((p) => p.line === start + k && p.text === old), next = add[k];
        if (!pin || next === undefined || rem.length !== add.length || literalSkeleton(old) !== literalSkeleton(next) || old.trim() === next.trim()) return;
        out.push({ file: rel, line: pin.line, old: old.trim().slice(0, 160), new: next.trim().slice(0, 160) });
      });
    }
    return out;
  } catch { return []; }
}
/** The verify "assertion value changed" notes a defect-pin edit replaces, keyed on the exact file:line of each pin edit so an unpinned edit in the same file keeps its note and its cap. Empty unless lift is on (the cap lift is a verdict change, off by default). */
export function pinDroppedNotes(verifyNotProven: readonly string[], edits: readonly DefectPinEdit[], lift: boolean): Set<string> {
  const keys = edits.map((e) => `assertion value changed (not shown to be required by the task): ${e.file}:${e.line} `);
  return new Set(lift ? verifyNotProven.filter((n) => keys.some((k) => n.startsWith(k))) : []);
}

/** Z2 LOKI_E10_PINNED_TEST_UPDATE: one updated test the session reported on an `UPDATED TEST <path>:<line>: <old> -> <new>; issue: "<sentence>"` line, checked by the harness.
 *  verified only when the file is a test file on base that the change modified, the old expectation is on base within 3 lines of <line>, the new one is in the edited file, and
 *  the quoted sentence (at least 12 characters) is in the task text; `why` names the first check that failed. The receipt lists every one (pinned_test_updates). */
export interface PinnedTestUpdate { test: string; line: number; old: string; new: string; issue: string; verified: boolean; why?: string }
const UPDATED_RE = /^\W*UPDATED TEST\s+`?([^\s`:]+):(\d+)`?:\s*(.+?)\s*->\s*(.+?)\s*;\s*issue:\s*["“](.+?)["”]\s*\.?\s*$/gm;
const flat = (t: string): string => t.replace(/[\s`]+/g, "").replace(/'/g, "\"");
export function pinnedTestUpdates(repoDir: string, baseSha: string, reply: string, task: string): PinnedTestUpdate[] {
  const out: PinnedTestUpdate[] = [];
  for (const m of (reply ?? "").matchAll(UPDATED_RE)) {
    const u: PinnedTestUpdate = { test: m[1]!, line: Number(m[2]), old: m[3]!.slice(0, 300), new: m[4]!.slice(0, 300), issue: m[5]!.slice(0, 400), verified: false };
    const fail = (why: string): void => { out.push({ ...u, why }); };
    if (!isTestFile(u.test) || u.test.split("/").includes("..")) { fail("not a test file"); continue; }
    let base: string; try { base = safeGit(repoDir, ["show", `${baseSha}:${u.test}`]); } catch { fail("not on the base commit"); continue; }
    let head: string; try { head = readFileSync(join(repoDir, u.test), "utf8"); } catch { fail("not in the edited tree"); continue; }
    if (head === base) { fail("the file is unchanged"); continue; }
    const win = base.split("\n").slice(Math.max(0, u.line - 4), u.line + 3).join("\n");
    if (!flat(win).includes(flat(u.old))) { fail("the old expectation is not at that line on base"); continue; }
    if (!flat(head).includes(flat(u.new))) { fail("the new expectation is not in the edited file"); continue; }
    if (flat(u.issue).length < 12 || !flat(task).includes(flat(u.issue))) { fail("the quoted sentence is not in the task"); continue; }
    out.push({ ...u, verified: true });
  }
  return out.slice(0, 12);
}
/** Seal: one NOT PROVEN line per reported update the harness could not check (a checked one is listed in the receipt only). */
export const pinnedUpdateNotes = (xs: readonly PinnedTestUpdate[]): string[] => xs.filter((x) => !x.verified).map((x) => `test update reported but not verified: ${x.test}:${x.line} (${x.why ?? "unchecked"})`);

/** The journeys of a repository that a change edited, one protected file line each: the run's list of changed files leaves .loki/ out. headSha null reads the
 *  worktree, new files too. When git cannot say and the repository has journeys, that holds as well. */
export function journeyEdits(repoDir: string, baseSha: string, headSha: string | null): string[] {
  const line = (path: string): string => `${PROTECTED_LEAD}${path} (confirmed journey): ${PERSON_ACCEPTS}`;
  const only = ["--", JOURNEYS_FILE, JOURNEYS_DIR];
  try {
    const paths = safeGit(repoDir, ["diff", "--name-only", "--no-renames", "-z", baseSha, ...(headSha === null ? [] : [headSha]), ...only]).split("\0");
    if (headSha === null) paths.push(...safeGit(repoDir, ["ls-files", "--others", "--exclude-standard", "-z", ...only]).split("\0"));
    return [...new Set(paths.filter(Boolean))].map(line);
  } catch {
    return existsSync(join(repoDir, JOURNEYS_FILE)) ? [line(JOURNEYS_FILE)] : [];
  }
}
