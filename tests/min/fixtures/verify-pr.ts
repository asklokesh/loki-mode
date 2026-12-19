// Driver for tests/min/verify-pr.sh: the verify-pr rules (loki-ts/src/commands/verify_pr.ts, contrib/verify_pr_f2p.ts) through judgePr with a fake
// sandbox, plus the pure helpers (image pick, install plan, own test groups, check run text, result file reading). No docker, no network, no gh.
// Prints "PASS: <leg>" or "FAIL: <leg>: <why>", then "VPR-DONE". Usage: bun verify-pr.ts <repo root> <tmp dir>
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const vp = await import(join(ROOT!, "loki-ts/src/commands/verify_pr.ts"));
const f2p = await import(join(ROOT!, "loki-ts/src/contrib/verify_pr_f2p.ts"));
type SR = import("../../../loki-ts/src/contrib/verify_pr_f2p.ts").SandboxResult;
type Deps = import("../../../loki-ts/src/commands/verify_pr.ts").VerifyPrDeps;

const pass = (leg: string) => console.log(`  PASS: ${leg}`);
const fail = (leg: string, why: string) => console.log(`  FAIL: ${leg}: ${why}`);
const expect = (leg: string, cond: boolean, why: string) => (cond ? pass(leg) : fail(leg, why));

let n = 0;
/** A pair of trees: base, and head = base plus `headFiles` (null deletes). */
function trees(baseFiles: Record<string, string>, headFiles: Record<string, string | null>): { baseDir: string; headDir: string; changed: string[] } {
  const d = join(TMP!, `t${n++}`), baseDir = join(d, "base"), headDir = join(d, "head");
  const put = (root: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), t); } };
  put(baseDir, baseFiles);
  const head: Record<string, string> = { ...baseFiles };
  for (const [f, t] of Object.entries(headFiles)) { if (t === null) delete head[f]; else head[f] = t; }
  put(headDir, head);
  return { baseDir, headDir, changed: Object.keys(headFiles) };
}
const junit = (cases: { name: string; fail?: string; cls?: string }[]) =>
  `<?xml version="1.0"?>\n<testsuites tests="${cases.length}" failures="${cases.filter((c) => c.fail).length}">\n<testsuite name="t">\n${cases.map((c) => `<testcase classname="${c.cls ?? "tests/calc.test.ts"}" name="${c.name}">${c.fail ? `<failure message="${c.fail}">${c.fail}</failure>` : ""}</testcase>`).join("\n")}\n</testsuite>\n</testsuites>`;
const done = (exit: number, report?: string): SR => ({ status: "COMPLETED", exit_code: exit, detail: "ok", output: "", report });

const PKG = JSON.stringify({ name: "calc", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } });
const BASE = { "package.json": PKG, "package-lock.json": "{}", "src/calc.ts": "export function double(x: number) { return x * 2 }\n", "tests/calc.test.ts": "old test\n" };

/** judgePr with a fake sandbox: `answer(dir, cmd, opts)` decides each run; image and install are stubs unless given. Records every sandbox call. */
function run(t: ReturnType<typeof trees>, answer: (side: string, cmd: string, dir: string) => SR, over: Partial<Deps> & { issueRefs?: string[]; issueBody?: string; assoc?: string; files?: string[] } = {}) {
  const calls: { side: string; cmd: string; deps?: string }[] = [];
  const side = (dir: string): string => (dir === t.headDir ? "head" : dir === t.baseDir ? "base" : basename(dir));
  const deps: Deps = {
    prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: over.issueRefs ?? [], files: over.files }),
    issue: (r: string) => ({ body: over.issueBody ?? "", repo: r.split("#")[0], author: "o", authorAssociation: over.assoc ?? "OWNER" }),
    checkout: () => ({ baseDir: t.baseDir, headDir: t.headDir, changed: t.changed }),
    sandbox: (dir: string, cmd: string, opts?: { deps?: string }) => { calls.push({ side: side(dir), cmd, deps: opts?.deps }); return answer(side(dir), cmd, dir); },
    packageSuites: vp.defaultPackageSuites,
    image: () => ({ image: "img", kind: "node" as const }),
    install: (_d: string, s: "base" | "head") => ({ deps: `/deps-${s}`, note: `installed ${s}` }),
    outDir: TMP!, env: {}, out: () => {}, err: () => {},
    ...over,
  };
  const res = vp.judgePr({ repo: "o/r", number: 1 }, deps, join(TMP!, `w${n++}`));
  return { res, calls, code: vp.exitCodeFor(res) };
}
const isSuite = (cmd: string) => cmd.startsWith("npm test");
const headChange = { "src/calc.ts": "export function double(x: number) { return x + x }\n", "tests/calc.test.ts": "new test\n" };

// T1: TESTED. No linked issue; the PR's test fails on base (an assertion) and passes on head; the suite passes.
{
  const t = trees(BASE, headChange);
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }, { name: "keeps" }])) : done(0, junit([{ name: "doubles" }, { name: "keeps" }]))));
  expect("T1 own tests red on base, green on head, suite green: TESTED, exit 5, the not-independent sentence, source pr-tests", r.res.verdict === "TESTED" && r.code === 5 && r.res.reasons.includes(vp.TESTED_TEXT) && r.res.source === "pr-tests" && r.res.reasons[0].startsWith("no trusted issue check: no linked issue"), JSON.stringify(r.res));
  expect("T1b the base run uses the base dependencies and the head run the head ones; the overlay has the head test file", r.calls.some((c) => c.side === "overlay" && c.deps === "/deps-base") && r.calls.some((c) => c.side === "head" && c.deps === "/deps-head" && !isSuite(c.cmd)), JSON.stringify(r.calls));
  expect("T1c the own-test command runs vitest from the package's node_modules/.bin with the junit report flags", /PATH="\$PWD\/node_modules\/\.bin:\$PATH" vitest --reporter=junit --outputFile=__LOKI_REPORT__ run 'tests\/calc\.test\.ts'/.test(r.calls.find((c) => c.side === "head")!.cmd), r.calls.find((c) => c.side === "head")!.cmd);
  expect("T1d the suggested Check line names npx vitest and the test file", r.res.suggestedCheck === "npx vitest run tests/calc.test.ts", String(r.res.suggestedCheck));
}
// T2: a base failure that only says a function the PR adds is missing does not count (same idea as #840).
{
  const t = trees(BASE, { "src/calc.ts": "export function double(x: number) { return x * 2 }\nexport function triple(x: number) { return x * 3 }\n", "tests/calc.test.ts": "new test\n" });
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "triples", fail: "TypeError: (0 , __vi_import_0__.triple) is not a function" }])) : done(0, junit([{ name: "triples" }]))));
  expect("T2 base fails only with 'triple is not a function' for a function the PR adds: NOT PROVEN, names triple", r.res.verdict === "NOT PROVEN" && /something the pull request adds is missing there \(triple\)/.test(r.res.reasons.join(" ")) && r.code === 4, JSON.stringify(r.res.reasons));
}
// T3: a module the PR adds, missing on base, is not a base failure either; a missing name the PR does NOT add still counts.
{
  const t = trees(BASE, { "src/mul.ts": "export const mul = 1\n", "tests/calc.test.ts": "new test\n" });
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "mul", fail: "Error: Cannot find module '../src/mul' imported from tests/calc.test.ts" }])) : done(0, junit([{ name: "mul" }]))));
  expect("T3 base fails only because a module the PR adds cannot be found: NOT PROVEN", r.res.verdict === "NOT PROVEN" && /adds is missing there/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
  const t2 = trees(BASE, headChange);
  const r2 = run(t2, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "TypeError: halve is not a function" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("T3b a missing name the PR does not add counts as a real base failure: TESTED", r2.res.verdict === "TESTED", JSON.stringify(r2.res.reasons));
}
// T4: a base failure where the whole file could not load (vitest names the case after the file) is not a test failing.
{
  const t = trees(BASE, headChange);
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "tests/calc.test.ts", fail: "SyntaxError: Unexpected token" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("T4 base fails only at file load: NOT PROVEN (a load failure is not a test finding wrong behaviour)", r.res.verdict === "NOT PROVEN" && /could not load/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
}
// T5: tests that pass on base too prove nothing; tests red on head fail; a base failure without a report cannot be read.
{
  const t = trees(BASE, headChange);
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : done(0, junit([{ name: "doubles" }]))));
  expect("T5 own tests pass on base too: NOT PROVEN, exit 4", r.res.verdict === "NOT PROVEN" && r.code === 4 && /also pass on the base commit/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
  const r2 = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1) : done(0, junit([{ name: "doubles" }]))));
  expect("T5b base red with no runner report: NOT PROVEN", r2.res.verdict === "NOT PROVEN" && /without a readable runner report/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1, junit([{ name: "doubles", fail: "x" }]))));
  expect("T5c own tests red on head: NOT PROVEN", r3.res.verdict === "NOT PROVEN" && /fail on the pull request itself/.test(r3.res.reasons.join(" ")), JSON.stringify(r3.res.reasons));
}
// T6: suites. Red on head with every failing test already failing on base: TESTED with a note. A new failure, or no report, is NOT PROVEN.
{
  const own = (s: string) => (s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const old = junit([{ name: "db", fail: "bcrypt binding missing", cls: "tests/db.test.ts" }, { name: "doubles" }]);
  const r = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(1, old) : own(s)));
  expect("T6 suite red on head, its failing tests already fail on base: TESTED, the note names them", r.res.verdict === "TESTED" && r.res.notes.some((x: string) => /already fail on the base commit.*tests\/db\.test\.ts > db/.test(x)), JSON.stringify(r.res));
  expect("T6b the suite was asked for its junit report on both sides (npm test -- report flags)", r.calls.filter((c) => isSuite(c.cmd)).length === 2 && r.calls.filter((c) => isSuite(c.cmd)).every((c) => c.cmd.includes("-- --reporter=junit --outputFile=__LOKI_REPORT__")), JSON.stringify(r.calls));
  const r2 = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "db", fail: "x", cls: "tests/db.test.ts" }, { name: "new", fail: "y", cls: "tests/db.test.ts" }])) : done(1, old)) : own(s)));
  expect("T6c a suite test failing on head and not on base: NOT PROVEN, named", r2.res.verdict === "NOT PROVEN" && /fail on the pull request and not on the base commit: tests\/db\.test\.ts > new/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(1) : own(s)));
  expect("T6d a suite red on head with no report on either side is never a vacuous subset: NOT PROVEN", r3.res.verdict === "NOT PROVEN" && /no readable runner report/.test(r3.res.reasons.join(" ")), JSON.stringify(r3.res.reasons));
}
// T7: VERIFIED is not easier. A trusted issue check that ran and failed stays NOT PROVEN (exit 4) even when the PR's own tests would pass.
// The check names a base test the pull request leaves alone (srcOnly); one suite rule for both paths (H2, T7b).
const srcOnly = { "src/calc.ts": "export function double(x: number) { return x + x }\n" };
{
  const t = trees(BASE, srcOnly);
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "head" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7 a trusted issue check that fails on head: NOT PROVEN, exit 4, source issue, never TESTED", r.res.verdict === "NOT PROVEN" && r.code === 4 && r.res.source === "issue", JSON.stringify(r.res));
  const old = junit([{ name: "db", fail: "bcrypt", cls: "tests/db.test.ts" }]);
  const r2 = run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? done(1, old) : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7b (H2) issue path: a suite red on head whose failing tests already fail on base is VERIFIED, and the note names them", r2.res.verdict === "VERIFIED" && r2.res.notes.some((x: string) => /already fail on the base commit.*tests\/db\.test\.ts > db/.test(x)), JSON.stringify(r2.res));
  const r2b = run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "new", fail: "y", cls: "tests/db.test.ts" }])) : done(1, old)) : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7b2 (H2) issue path: a suite test failing on head and not on base stays NOT PROVEN, named", r2b.res.verdict === "NOT PROVEN" && /tests\/db\.test\.ts > new/.test(r2b.res.reasons.join(" ")), JSON.stringify(r2b.res.reasons));
  const r3 = run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? done(0) : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7c a trusted issue check red on base and green on head: VERIFIED, exit 0", r3.res.verdict === "VERIFIED" && r3.code === 0, JSON.stringify(r3.res));
  const r4 = run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`", assoc: "NONE" });
  expect("T7d an untrusted issue's check is ignored; the PR's own tests give TESTED, never VERIFIED", r4.res.verdict === "TESTED" && /untrusted issue/.test(r4.res.reasons[0]), JSON.stringify(r4.res.reasons));
}
// T8: the guards apply to the PR's own tests: runner config, deleted tests, nothing runnable, install blocked.
{
  const r = run(trees(BASE, { ...headChange, "vitest.config.ts": "export default {}\n" }), () => done(0));
  expect("T8 the PR changes vitest.config.ts: NOT PROVEN before anything runs", r.res.verdict === "NOT PROVEN" && /test runner config/.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
  const r2 = run(trees(BASE, { "src/calc.ts": "x\n", "tests/calc.test.ts": null }), () => done(0));
  expect("T8b the PR deletes its test file: NOT PROVEN", r2.res.verdict === "NOT PROVEN" && /deletes test files/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = run(trees(BASE, { "src/calc.ts": "x\n" }), () => done(0));
  expect("T8c no test file changed and no issue check: no proof, exit 3, nothing ran", r3.code === 3 && r3.res.noProof === true && r3.calls.length === 0, JSON.stringify(r3.res));
  const r4 = run(trees(BASE, headChange), () => done(0), { install: () => ({ blocked: "no lockfile for package.json" }) });
  expect("T8d an install that fails is BLOCKED (exit 2), never a verdict about the PR", r4.code === 2 && r4.res.blocked === true && /sandbox blocked: no lockfile/.test(r4.res.reasons.join(" ")) && r4.calls.length === 0, JSON.stringify(r4.res));
  const r5 = run(trees(BASE, headChange), () => done(0), { image: () => ({ blocked: "docker not found (docker)" }) });
  expect("T8e no image is BLOCKED (exit 2)", r5.code === 2 && /docker not found/.test(r5.res.reasons.join(" ")), JSON.stringify(r5.res));
}
// T9: the pull request's own files come from GitHub's list (against the merge base). A test file the base branch added after the pull
// request branched reads as deleted in a two-dot diff; with the list it is not the pull request's and is neither run nor called deleted.
{
  const t = trees({ ...BASE, "tests/main.test.ts": "added on main later\n" }, { ...headChange, "tests/main.test.ts": null });
  const ans = (s: string, cmd: string) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const wide = run(t, ans), narrow = run(t, ans, { files: ["src/calc.ts", "tests/calc.test.ts"] });
  expect("T9 with GitHub's file list a test file only the base branch added is not taken as deleted by the pull request: TESTED (without the list: NOT PROVEN)", narrow.res.verdict === "TESTED" && wide.res.verdict === "NOT PROVEN" && /deletes test files.*tests\/main\.test\.ts/.test(wide.res.reasons.join(" ")) && !narrow.calls.some((c) => c.cmd.includes("main.test")), JSON.stringify([narrow.res.reasons, wide.res.reasons]));
}
// T10: a symlink in either tree that points outside it is refused before any host-side copy or run.
{
  const t = trees(BASE, headChange);
  symlinkSync("../../../outside", join(t.baseDir, "tests/escape"));
  const r = run(t, () => done(0));
  expect("T10 a base tree symlink pointing outside the tree: BLOCKED, named, nothing installed or run", r.code === 2 && /symlinks that point outside it.*tests\/escape/.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
}
// H: proof from different hands. A content-driven fake sandbox: each test file the command names passes when its rule holds in that tree
// ("expect:<text>" = src/calc.ts contains it; "expect-file:<path>:<text>" = that file contains it); a missing file is a load failure.
const sim = (cmd: string, dir: string): SR => {
  if (isSuite(cmd)) return done(0);
  const files = cmd.split(/\s+/).map((x) => x.replace(/^'|'$/g, "")).filter((x) => /\.test\.[jt]s$/.test(x));
  const cases = files.map((f) => {
    if (!existsSync(join(dir, f))) return { name: f, cls: f, fail: `Error: Failed to load ${f}` };
    const rule = readFileSync(join(dir, f), "utf8").trim(), read = (q: string) => (existsSync(join(dir, q)) ? readFileSync(join(dir, q), "utf8") : "");
    const ok = rule.startsWith("expect-file:") ? read(rule.split(":")[1]!).includes(rule.split(":").slice(2).join(":")) : rule.startsWith("expect:") ? read("src/calc.ts").includes(rule.slice(7)) : false;
    return ok ? { name: "t1", cls: f } : { name: "t1", cls: f, fail: `expected the rule to hold: ${rule}` };
  });
  return done(cases.some((c) => c.fail) || cases.length === 0 ? 1 : 0, junit(cases));
};
const BUG = "export function double(x: number) { return x + 1 }\n", FIX = "export function double(x: number) { return x * 2 }\n";
const HB = { "package.json": PKG, "package-lock.json": "{}", "src/calc.ts": BUG, "tests/calc.test.ts": "expect:BOGUS\n" };
const check = (f: string) => ({ issueRefs: ["o/r#2"], issueBody: `Check: \`npx vitest run ${f}\`` });
const hs = (s: string, cmd: string, dir: string) => sim(cmd, dir);
{
  const a = run(trees(HB, { "src/calc.ts": FIX, "tests/new.test.ts": "expect:x * 2\n" }), hs, check("tests/new.test.ts"));
  expect("H1a a trusted Check that runs a test file the PR adds is not VERIFIED (the PR's own test, so TESTED at best), and says why", a.res.verdict === "TESTED" && /tests\/new\.test\.ts/.test(a.res.reasons.join(" ")), JSON.stringify([a.res.verdict, a.res.reasons]));
  const b = run(trees(HB, { "src/calc.ts": FIX, "tests/calc.test.ts": "expect:x * 2\n" }), hs, check("tests/calc.test.ts"));
  expect("H1b a trusted Check that runs a base test file the PR edits is not VERIFIED (TESTED at best)", b.res.verdict === "TESTED" && /tests\/calc\.test\.ts/.test(b.res.reasons.join(" ")), JSON.stringify([b.res.verdict, b.res.reasons]));
  const snapBase = { ...HB, "tests/snap.test.ts": "expect-file:src/__snapshots__/calc.test.ts.snap:GOOD\n", "src/__snapshots__/calc.test.ts.snap": "BAD\n" };
  const c = run(trees(snapBase, { "src/__snapshots__/calc.test.ts.snap": "GOOD\n" }), hs, check("tests/snap.test.ts"));
  expect("H1c a trusted Check whose base test passes only through a snapshot the PR edits is not VERIFIED", c.res.verdict !== "VERIFIED" && /calc\.test\.ts\.snap/.test(c.res.reasons.join(" ")), JSON.stringify([c.res.verdict, c.res.reasons]));
  const fxBase = { ...HB, "tests/fx.test.ts": "expect-file:src/fixtures/expected.json:GOOD\n", "src/fixtures/expected.json": "BAD\n" };
  const d = run(trees(fxBase, { "src/fixtures/expected.json": "GOOD\n" }), hs, check("tests/fx.test.ts"));
  expect("H1d ... or through a fixtures/ file at any depth the PR edits: not VERIFIED", d.res.verdict !== "VERIFIED" && /src\/fixtures\/expected\.json/.test(d.res.reasons.join(" ")), JSON.stringify([d.res.verdict, d.res.reasons]));
  const snBase = { ...HB, "tests/sn.test.ts": "expect-file:src/calc.snap:GOOD\n", "src/calc.snap": "BAD\n" };
  const e = run(trees(snBase, { "src/calc.snap": "GOOD\n" }), hs, check("tests/sn.test.ts"));
  expect("H1e ... or through a *.snap file anywhere the PR edits: not VERIFIED", e.res.verdict !== "VERIFIED" && /src\/calc\.snap/.test(e.res.reasons.join(" ")), JSON.stringify([e.res.verdict, e.res.reasons]));
  const mkBase = { ...HB, "tests/mk.test.ts": "expect-file:src/setupTests.ts:GOOD\n", "src/setupTests.ts": "BAD\n" };
  const m = run(trees(mkBase, { "src/setupTests.ts": "GOOD\n" }), hs, check("tests/mk.test.ts"));
  expect("H1f ... or through a test setup file (setupTests.*) the PR edits: not VERIFIED", m.res.verdict !== "VERIFIED", JSON.stringify([m.res.verdict, m.res.reasons]));
  const g = run(trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n" }, { "src/calc.ts": FIX }), hs, check("tests/calc.test.ts"));
  expect("H1g control: a base test the PR leaves alone, red on base and green with the PR's source change: VERIFIED", g.res.verdict === "VERIFIED" && g.code === 0, JSON.stringify([g.res.verdict, g.res.reasons]));
}
const fence = (path: string, body: string) => "```loki-test path=" + path + "\n" + body + "```\n";
const fenced = (fences: string, f = "tests/issue.test.ts") => ({ issueRefs: ["o/r#2"], issueBody: `${fences}\nCheck: \`npx vitest run ${f}\`\n` });
{
  const t = trees(HB, { "src/calc.ts": FIX });
  const a = run(t, hs, fenced(fence("tests/issue.test.ts", "expect:x * 2\n")));
  expect("H3a a loki-test fence in a trusted issue is written to its path in base and head before the Check runs: red on base, green on head, VERIFIED", a.res.verdict === "VERIFIED" && a.calls.filter((x) => x.cmd.includes("tests/issue.test.ts")).length === 2, JSON.stringify([a.res.verdict, a.res.reasons]));
  const b = run(trees(HB, { "tests/issue.test.ts": "expect:x\n" }), hs, fenced(fence("tests/issue.test.ts", "expect:x * 2\n")));
  expect("H3b the issue's file wins over a PR file at the same path: a PR that only adds a weaker test there is not VERIFIED", b.res.verdict !== "VERIFIED", JSON.stringify([b.res.verdict, b.res.reasons]));
  const c = run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("../evil.test.ts", "expect:x\n"), "../evil.test.ts"));
  expect("H3c a fence path outside the repository: NOT PROVEN with the reason, nothing written, nothing run", c.res.verdict === "NOT PROVEN" && /loki-test/.test(c.res.reasons.join(" ")) && c.calls.length === 0, JSON.stringify(c.res.reasons));
  const d = run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("src/calc.ts", "export function double() { return 4 }\n"), "tests/calc.test.ts"));
  expect("H3d a fence path that is not test-side (src/calc.ts): NOT PROVEN, the source is not replaced", d.res.verdict === "NOT PROVEN" && /loki-test/.test(d.res.reasons.join(" ")) && d.calls.length === 0, JSON.stringify(d.res.reasons));
  const six = [1, 2, 3, 4, 5, 6].map((k) => fence(`tests/i${k}.test.ts`, "expect:x\n")).join("");
  const e = run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(six, "tests/i1.test.ts"));
  expect("H3e six fences (more than 5): NOT PROVEN with the reason, never silently cut", e.res.verdict === "NOT PROVEN" && /at most 5/.test(e.res.reasons.join(" ")) && e.calls.length === 0, JSON.stringify(e.res.reasons));
  const f = run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("tests/issue.test.ts", `expect:x * 2\n//${"a".repeat(33 * 1024)}\n`)));
  expect("H3f one fence over 32 KiB: NOT PROVEN with the reason", f.res.verdict === "NOT PROVEN" && /32 KiB/.test(f.res.reasons.join(" ")), JSON.stringify(f.res.reasons));
  const big = (k: number) => fence(`tests/b${k}.test.ts`, `expect:x\n//${"a".repeat(25 * 1024)}\n`);
  const g = run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(big(1) + big(2), "tests/b1.test.ts"));
  expect("H3g fences over 48 KiB together: NOT PROVEN with the reason", g.res.verdict === "NOT PROVEN" && /48 KiB/.test(g.res.reasons.join(" ")), JSON.stringify(g.res.reasons));
  const tl = trees(HB, { "src/calc.ts": FIX });
  symlinkSync("../src", join(tl.baseDir, "tests/link")); symlinkSync("../src", join(tl.headDir, "tests/link"));
  const h = run(tl, hs, fenced(fence("tests/link/a.test.ts", "expect:x\n"), "tests/link/a.test.ts"));
  expect("H3h a fence path through a symlink inside the tree (tests/link -> ../src): NOT PROVEN, nothing written into src/", h.res.verdict === "NOT PROVEN" && /loki-test/.test(h.res.reasons.join(" ")) && !existsSync(join(tl.headDir, "src/a.test.ts")), JSON.stringify(h.res.reasons));
  const ti = trees(HB, { "src/calc.ts": FIX });
  const i = run(ti, hs, { ...fenced(fence("tests/issue.test.ts", "expect:x * 2\n")), assoc: "NONE" });
  expect("H3i an untrusted issue's fence is ignored: nothing written, not VERIFIED", i.res.verdict !== "VERIFIED" && !existsSync(join(ti.headDir, "tests/issue.test.ts")), JSON.stringify(i.res.verdict));
}
// U: the upgrade path. A TESTED result suggests the PR's own test as a ready-to-paste loki-test fence plus the Check line, which after H1 is the
// only way that test can give VERIFIED.
{
  const t = trees(BASE, headChange);
  const r = run(t, (s, cmd) => (isSuite(cmd) ? done(0) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("U1 a TESTED result suggests the PR's test file with its head content (path and body) and the Check line naming it", r.res.suggestedTest?.path === "tests/calc.test.ts" && r.res.suggestedTest?.content === "new test\n" && r.res.suggestedCheck === "npx vitest run tests/calc.test.ts", JSON.stringify([r.res.suggestedTest, r.res.suggestedCheck]));
  const base = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: ["c"], criteria: 0, blocked: false, issues: [{ ref: "o/r#9", author: "o", association: "OWNER", updatedAt: null, trusted: true }], notes: [] };
  const cr = vp.checkRunFor({ ...base, verdict: "TESTED", source: "pr-tests", suggestedCheck: "npx vitest run t.test.ts", suggestedTest: { path: "t.test.ts", content: "it('x', () => {})\n" } });
  expect("U2 the check text gives the ready-to-paste fence with the test's body and then the Check line", cr.output.summary.includes("```loki-test path=t.test.ts\nit('x', () => {})\n```") && cr.output.summary.includes("Check: `npx vitest run t.test.ts`"), cr.output.summary);
  const back = vp.readResultFile(JSON.stringify({ ...base, verdict: "TESTED", suggestedTest: { path: "t.test.ts", content: "body\n" } }));
  expect("U3 a saved result carries the suggested test back (reseal --from)", back?.suggestedTest?.path === "t.test.ts" && back?.suggestedTest?.content === "body\n", JSON.stringify(back?.suggestedTest));
}
// P: pure helpers.
{
  const t = trees({ "backend/package.json": PKG, "backend/package-lock.json": "{}", "README.md": "x" }, { "backend/src/a.ts": "x", "README.md": "y" });
  const p = vp.pickImage(t.headDir, t.changed, {});
  expect("P1 a change under backend/ with backend/package.json picks the pinned node image", p.kind === "node" && p.pinned && p.image === vp.VPR_IMAGES.node && /@sha256:[0-9a-f]{64}$/.test(p.image), JSON.stringify(p));
  const py = trees({ "pyproject.toml": "[project]\nname='x'\ndependencies=['requests>=2']\n[project.optional-dependencies]\ntest=['pytest>=8']\n", "pkg/a.py": "x" }, { "pkg/a.py": "y", "tests/test_a.py": "def test_a(): pass\n" });
  const pp = vp.pickImage(py.headDir, py.changed, { LOKI_VPR_IMAGE: "mine:1" });
  expect("P2 LOKI_VPR_IMAGE wins and is not pinned (never pulled); the kind is still read from the tree", pp.image === "mine:1" && !pp.pinned && pp.kind === "python", JSON.stringify(pp));
  const plan = vp.installPlan(t.headDir, t.changed, "node");
  expect("P3 npm: install scripts off, from the lockfile, only manifests and lockfiles staged", plan && "cmd" in plan && /npm ci --ignore-scripts/.test(plan.cmd) && plan.files.sort().join(",") === "backend/package-lock.json,backend/package.json", JSON.stringify(plan));
  const nolock = trees({ "package.json": PKG }, { "src/a.ts": "x" });
  const pn = vp.installPlan(nolock.headDir, nolock.changed, "node");
  expect("P4 no lockfile: blocked with the reason", pn && "blocked" in pn && /no lockfile/.test(pn.blocked), JSON.stringify(pn));
  const berry = trees({ "package.json": PKG, "yarn.lock": "", ".yarnrc.yml": "yarnPath: x.cjs\n" }, { "src/a.ts": "x" });
  const pb = vp.installPlan(berry.headDir, berry.changed, "node");
  expect("P5 Yarn 2 or later (it can run repository code during install): blocked", pb && "blocked" in pb && /Yarn 2/.test(pb.blocked), JSON.stringify(pb));
  const pnpm = trees({ "package.json": PKG, "pnpm-lock.yaml": "" }, { "src/a.ts": "x" });
  const pq = vp.installPlan(pnpm.headDir, pnpm.changed, "node");
  expect("P6 pnpm: --ignore-scripts and --ignore-pnpmfile", pq && "cmd" in pq && /--ignore-scripts --ignore-pnpmfile/.test(pq.cmd), JSON.stringify(pq));
  const pyp = vp.installPlan(py.headDir, py.changed, "python");
  expect("P7 python: wheels only into /deps/.py, the pyproject dependencies and test extra, never the project itself", pyp && "cmd" in pyp && /--only-binary=:all: --target \/deps\/\.py 'requests>=2' 'pytest>=8'$/.test(pyp.cmd) && !/ \.( |$)/.test(pyp.cmd), JSON.stringify(pyp));
  const g = vp.ownTestGroups(py.baseDir, py.headDir, py.changed);
  expect("P8 a Python test groups under pytest at the project folder", g.groups.length === 1 && g.groups[0].runner === "pytest" && g.groups[0].cmd === "python -m pytest 'tests/test_a.py'", JSON.stringify(g));
}
// C: the check run and the result file.
{
  const base = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: ["c"], criteria: 0, blocked: false, issues: [], notes: [] };
  const c = (over: object, head?: string) => vp.checkRunFor({ ...base, verdict: "NOT PROVEN", ...over }, head);
  const got = [c({ verdict: "VERIFIED" }).conclusion, c({ verdict: "TESTED" }).conclusion, c({ blocked: true }).conclusion, c({ noProof: true }).conclusion, c({}).conclusion, c({ verdict: "VERIFIED" }, "c".repeat(40)).conclusion].join(",");
  expect("C1 check conclusions: VERIFIED success; TESTED, blocked and no proof neutral; ran and failed failure; a result for another commit neutral", got === "success,neutral,neutral,neutral,failure,neutral", got);
  const t = c({ verdict: "TESTED", reasons: ["no trusted issue check: no linked issue", vp.TESTED_TEXT], source: "pr-tests", suggestedCheck: "npx vitest run t.test.ts", issues: [{ ref: "o/r#9", author: "o", association: "OWNER", updatedAt: null, trusted: true }] });
  expect("C2 the TESTED text: result first, the not-independent sentence once, base against head, and how to make it provable on issue #9", t.name === "Loki verify" && t.output.summary.startsWith("**TESTED**") && t.output.summary.split(vp.TESTED_TEXT).length === 2 && t.output.summary.includes("Base `aaaaaaa` against head `bbbbbbb`") && t.output.summary.includes("Add this line to issue #9") && t.output.summary.includes("Check: `npx vitest run t.test.ts`"), t.output.summary);
  const good = JSON.stringify({ ...base, verdict: "TESTED" });
  const bad = [JSON.stringify({ ...base, verdict: "PASS" }), JSON.stringify({ ...base, verdict: "TESTED", head: "zz" }), JSON.stringify({ ...base, verdict: "TESTED", pr: { repo: "o/r; rm", number: 3 } }), "not json"];
  expect("C3 a result file is read as data: a good one parses, a bad verdict, head or repo is refused", vp.readResultFile(good)?.verdict === "TESTED" && bad.every((b) => vp.readResultFile(b) === null), bad.map((b) => String(vp.readResultFile(b) === null)).join(","));
  const w = vp.initWorkflow("1.2.3");
  expect("C4 the init workflow: pull_request only, read permissions plus checks: write, the reusable workflow pinned to the release", /^on:\n  pull_request:\n/m.test(w) && !/pull_request_target/.test(w) && w.includes("permissions: { contents: read, pull-requests: read, issues: read, checks: write }") && w.includes("uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v1.2.3") && w.trim().split("\n").length <= 10, w);
}
// R: report parsing.
{
  const r = f2p.parseReport(junit([{ name: "a" }, { name: "b", fail: "x" }]));
  const j = f2p.parseReport(JSON.stringify({ testResults: [{ name: "f", status: "failed", message: "boom", assertionResults: [] }, { name: "g", assertionResults: [{ status: "passed", fullName: "ok" }, { status: "failed", fullName: "no", failureMessages: ["bad"] }] }] }));
  expect("R1 junit and jest json reports: passing ids, failures with text, a jest suite that never ran is a load failure", r?.run === 2 && r.passed.has("tests/calc.test.ts > a") && r.failures[0]?.id === "tests/calc.test.ts > b" && j?.failures.length === 2 && j.failures[0]!.load && !j.failures[1]!.load && f2p.parseReport("<testsuites><testcase") === null, JSON.stringify([r, j]));
}
console.log("VPR-DONE");
