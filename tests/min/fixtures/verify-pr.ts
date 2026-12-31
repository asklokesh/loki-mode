import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: the verify-pr rules (loki-ts/src/commands/verify_pr.ts, contrib/verify_pr_f2p.ts) through judgePr with a fake
// sandbox, plus the pure helpers (image pick, install plan, own test groups, check run text, result file reading). No docker, no network, no gh.
// Prints "PASS: <leg>" or "FAIL: <leg>: <why>", then "VPR-DONE". Usage: bun verify-pr.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const vp = await import(join(ROOT!, "loki-ts/src/commands/verify_pr.ts"));
const f2p = await import(join(ROOT!, "loki-ts/src/contrib/verify_pr_f2p.ts"));
const vs = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_services.ts"));
const rcfg = await import(join(ROOT!, "loki-ts/src/features/runner_config.ts"));
type SR = import("../../../loki-ts/src/contrib/verify_pr_f2p.ts").SandboxResult;
type Deps = import("../../../loki-ts/src/commands/verify_pr.ts").VerifyPrDeps;

const pass = (leg: string) => console.log(`  PASS: ${leg}`);
const fail = (leg: string, why: string) => {
  process.exitCode = 1;
  console.log(`  FAIL: ${leg}: ${why}`);
};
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

const suitePass = () => done(0, junit([{ name: "package smoke" }]));
const PKG = JSON.stringify({ name: "calc", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } });
const BASE = { "package.json": PKG, "package-lock.json": "{}", "src/calc.ts": "export function double(x: number) { return x * 2 }\n", "tests/calc.test.ts": "old test\n" };

/** One version of an issue's or a comment's text: by the issue's author, the day before the change's first commit, unless said otherwise. */
const wrote = (text: string, author = "o", at = "2026-01-01T00:00:00Z", bot = false) => ({ at, author, bot, text });
/** judgePr with a fake sandbox: `answer(dir, cmd, opts)` decides each run; image and install are stubs unless given. Records every sandbox call. */
function fixture(t: ReturnType<typeof trees>, answer: (side: string, cmd: string, dir: string, deps?: string) => SR, over: Partial<Deps> & { issueRefs?: string[]; issueBody?: string; assoc?: string; files?: string[]; author?: string; sideBase?: string | null; entersAll?: false } = {}) {
  const calls: { side: string; cmd: string; deps?: string; network?: string }[] = [];
  const side = (dir: string): string => (dir === t.headDir ? "head" : dir === t.baseDir ? "base" : basename(dir));
  const deps: Deps = {
    prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: over.issueRefs ?? [], files: "files" in over ? over.files : t.changed, author: over.author, sideBase: over.sideBase, change: { logins: [over.author ?? "dev"], firstCommitAt: "2026-01-02T00:00:00Z" } }),
    issue: (r: string) => ({ body: over.issueBody ?? "", versions: [wrote(over.issueBody ?? "")], repo: r.split("#")[0], author: "o", authorAssociation: over.assoc ?? "OWNER" }),
    checkout: () => ({ baseDir: t.baseDir, headDir: t.headDir, changed: t.changed, merge: { state: "same" as const } }),
    current: () => ({ head: "b".repeat(40), target: "a".repeat(40) }),
    sandbox: (dir: string, cmd: string, opts?: { deps?: string; network?: string }) => { calls.push({ side: side(dir), cmd, deps: opts?.deps, network: opts?.network }); const tag = /printf '\\n([0-9a-f]{32})\\n'/.exec(cmd)?.[1], r = answer(tag && side(dir) === "marked" ? "head" : side(dir), cmd, dir, opts?.deps); return tag && over.entersAll !== false && r.report !== undefined && !r.report.includes(tag) ? { ...r, report: `${r.report}\n${tag}\n${Array.from({ length: 50 }, (_, i) => i + 1).join("\n")}\n` } : r; }, // no code runs here: the run with the marks (verify_pr.ts gapsOf) enters each one, unless a row says which
    packageSuites: vp.defaultPackageSuites,
    image: () => ({ image: "img", kind: "node" as const }),
    install: (_d: string, s: "base" | "head") => ({ deps: `/deps-${s}`, note: `installed ${s}` }),
    outDir: TMP!, env: {}, out: () => {}, err: () => {},
    ...over,
  };
  return { deps, calls };
}
async function run(...args: Parameters<typeof fixture>) {
  const { deps, calls } = fixture(...args);
  const res = await vp.judgePr({ repo: "o/r", number: 1 }, deps, join(TMP!, `w${n++}`));
  return { res, calls, code: vp.exitCodeFor(res) };
}
const isSuite = (cmd: string) => /^(?:cd .+ && )?npm test/.test(cmd);
const headChange = { "src/calc.ts": "export function double(x: number) { return x + x }\n", "tests/calc.test.ts": "new test\n" };

// T1: TESTED. No linked issue; the PR's test fails on base (an assertion) and passes on head; the suite passes.
{
  const t = trees(BASE, headChange);
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }, { name: "keeps" }])) : done(0, junit([{ name: "doubles" }, { name: "keeps" }]))));
  expect("T1 own tests red on base, green on head, suite green: TESTED, exit 5, the not-independent sentence, source pr-tests", r.res.verdict === "TESTED" && r.code === 5 && r.res.reasons.includes(vp.TESTED_TEXT) && r.res.source === "pr-tests" && r.res.reasons[0].startsWith("no trusted issue check: no linked issue"), JSON.stringify(r.res));
  expect("T1b the base run uses the base dependencies and the head run the head ones; the overlay has the head test file", r.calls.some((c) => c.side === "overlay" && c.deps === "/deps-base") && r.calls.some((c) => c.side === "head" && c.deps === "/deps-head" && !isSuite(c.cmd)), JSON.stringify(r.calls));
  expect("T1c the own-test command runs vitest from the package's node_modules/.bin with the junit report flags", /PATH="\$PWD\/node_modules\/\.bin:\$PATH" vitest --reporter=junit --outputFile=__LOKI_REPORT__ run 'tests\/calc\.test\.ts'/.test(r.calls.find((c) => c.side === "head")!.cmd), r.calls.find((c) => c.side === "head")!.cmd);
  expect("T1d the suggested Check line names npx vitest and the test file", r.res.suggestedCheck === "npx vitest run tests/calc.test.ts", String(r.res.suggestedCheck));
}
// T1e-T1g: Loki's own review of the pull request left a finding open: no VERIFIED and no TESTED over it, by the same rule as every other road.
{
  const answer = (s: string, cmd: string): SR => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const open = [{ id: "D-0123456789ab", text: "DEFECT: src/calc.ts double: wrong for 0.1", kind: "DEFECT" as const, by: "claude", tree: "c".repeat(40), place: null, expect: null, handed: false, closed: null, runId: "e10-1", unchecked: false }];
  const nokey = await run(trees(BASE, headChange), answer, { findings: () => ({ runId: "e10-2", open: open.map((d) => ({ ...d, unchecked: true })) }) });
  const held = await run(trees(BASE, headChange), answer, { findings: () => ({ runId: "e10-1", open }) }), clear = await run(trees(BASE, headChange), answer, { findings: () => ({ runId: "e10-1", open: [] }) }), unread = await run(trees(BASE, headChange), answer, { findings: () => { throw new Error("HTTP 502"); } });
  expect("T1e a finding Loki's own review left open on the pull request: NOT PROVEN, exit 4, the finding first", held.res.verdict === "NOT PROVEN" && held.code === 4 && held.res.reasons[0].startsWith("a reviewer's finding is open: ") && held.res.reasons[0].includes("wrong for 0.1"), JSON.stringify(held.res.reasons));
  expect("T1e2 a finding whose fix has a receipt that cannot be checked here: NOT PROVEN, and what to add", nokey.res.verdict === "NOT PROVEN" && nokey.res.reasons[0].includes("could not be checked here: add the key of the machine that made it") && !nokey.res.reasons[0].includes("run loki start"), JSON.stringify(nokey.res.reasons));
  expect("T1f a receipt with nothing open changes nothing: TESTED (control)", clear.res.verdict === "TESTED" && clear.code === 5, JSON.stringify(clear.res.reasons));
  expect("T1g comments that cannot be read: NOT PROVEN, and why", unread.res.verdict === "NOT PROVEN" && /could not be read/.test(unread.res.reasons[0]), JSON.stringify(unread.res.reasons));
  expect("T1h review access, an open finding and same-author tests need different follow-ups",
    [unread, held, clear].map(r => vp.prDecision(r.res).follow_up).join() === "restore_review_access,resolve_review_findings,seek_independent_check", "review routing");
}
// HIST8b: the pages `gh api --paginate` prints are joined without touching review text. The count alone cannot show that, so the parsed rows are read.
{
  const h = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_history.ts")), bin = join(TMP!, "gh-pages"), said = "see a][b";
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s' '[{"user":{"login":"a"},"body":"${said}"}][{"user":{"login":"b"},"body":""}]'\n`); chmodSync(join(bin, "gh"), 0o755);
  const parse = JSON.parse, bodies: string[] = [];
  JSON.parse = ((t: string, r?: any) => { const v = parse(t, r); if (Array.isArray(v)) bodies.push(...v.map((x) => x?.body)); return v; }) as typeof JSON.parse;
  let n: number | null = null;
  try { n = h.reviewsByOthers("o/r", 1, { author: { login: "dev" }, reviews: [{ author: { login: "a" }, body: said }] }, { PATH: `${bin}:${process.env["PATH"]}`, HOME: TMP! }, "github.com"); } finally { JSON.parse = parse; }
  expect("HIST8b two pages of reviews are both counted and `][` inside a review stays as written", n === 2 && bodies.includes(said), JSON.stringify([n, bodies]));
}
// HIST1-HIST6 (#917): the replay of merged pull requests. Three made-up ones go through the real rules: #11 its test proves it (TESTED), #12 a person merged and a
// test of the package that passes on base fails on it (FAILED, a wrong hold), #13 has no test (NOT PROVEN, nothing to run).
{
  const h = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_history.ts")), dir = join(TMP!, "history");
  const merged = [["#11", 11, "2026-03-03"], ["#12", 12, "2026-03-02"], ["#13", 13, "2026-03-01"], ["old", 9, "2026-02-01"]].map(([title, number, day]) => ({ number: number as number, title: String(title), body: number === 11 ? "Reverts o/r#9 and mentions reverts x/y#12" : "", mergedAt: `${day}T00:00:00Z`, others: 1 }));
  const picked = h.pickMerged([merged[2]!, merged[0]!, merged[3]!, merged[1]!], 3, "o/r");
  expect("HIST1 the last N by merge date, and only a revert of this repository's own pull request counts as one", picked.prs.join() === "11,12,13" && picked.reverted.length === 0 && h.pickMerged(merged, 4, "o/r").reverted.join() === "9", JSON.stringify(picked));
  const prs: Record<number, () => Promise<any>> = {
    11: async () => (await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))))).res,
    12: async () => (await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "db", fail: "x", cls: "tests/db.test.ts" }])) : done(0, junit([{ name: "db", cls: "tests/db.test.ts" }]))) : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))))).res,
    13: async () => (await run(trees(BASE, { "src/calc.ts": headChange["src/calc.ts"] }), () => done(0))).res,
  };
  const ten = Array.from({ length: 10 }, (_, i) => ({ number: 50 - i, title: "t", body: "", mergedAt: `2026-04-${10 + i}T00:00:00Z`, others: i < 3 ? 1 : i < 6 ? 0 : null }));
  const seven = h.pickMerged(ten, 10, "o/r"), counted = h.summaryLines(h.summarize("o/r", 10, [], [11, 12, 13].map((number) => ({ number, label: "TESTED" })), seven.not_judged), false);
  expect("HIST7 of ten merges only the three somebody else reviewed are judged, and the seven others are counted", seven.prs.length === 3 && seven.not_judged.length === 7 && counted.includes("  3 judged, 7 with no review by somebody else that could be read, not judged."), JSON.stringify([seven, counted])); // plant: judge a merge with no review
  let calls = 0, clock = 0;
  const job = { schema: "loki.verify-pr-history/1", repo: "o/r", pid: 1, started_at: "t", ended_at: null, prs: picked.prs, reverted: picked.reverted, not_judged: [], expected_s: 1 };
  const sum = await h.replay(dir, job, (ref: { number: number }) => { calls++; return prs[ref.number]!(); }, () => {}, () => (clock += 30_000));
  const files = [11, 12, 13].map((k) => JSON.parse(readFileSync(join(dir, `pr-${k}.json`), "utf8")).label);
  expect("HIST2 one result file per pull request, with its label", files.join() === "TESTED,FAILED,NOT PROVEN", files.join());
  expect("HIST3 the summary counts the wrong hold among the merged ones and the NOT PROVEN one, with counts", JSON.stringify([sum.wrong_holds, sum.not_proven]) === JSON.stringify([{ count: 1, of: 3, prs: [12] }, { count: 1, of: 3, nothing_to_run: 1 }]), JSON.stringify(sum));
  const text = h.summaryLines(sum, false).join("\n");
  const byRunner = h.summarize("o/r", 5, [], [
    { number: 1, label: "TESTED", result: { runner: "node", verdict: "TESTED" } },
    { number: 2, label: "BLOCKED", result: { runner: "python", blocked: true, obstacle: "dependencies" } },
    { number: 3, label: "NOT PROVEN", no_proof: true, result: { runner: "private-path", noProof: true } },
  ], [4]);
  const empty = h.summaryLines(h.summarize("o/r", 1, [], [], [1]), false).join("\n");
  expect("HIST3b runner, setup and proof gaps reconcile without guessing a stack or treating unjudged work as a pass",
    sum.by_runner.some((g: any) => g.runner === "node" && g.by_basis.author_tests_only === 1) &&
    byRunner.by_runner[0].by_basis.author_tests_only === 1 && byRunner.by_runner[1].by_basis.dependencies === 1 &&
    byRunner.by_runner[2].runner === "unknown" && byRunner.by_runner[2].no_proof === 1 &&
    byRunner.judged + byRunner.blocked + byRunner.pending + byRunner.not_judged.count === byRunner.asked &&
    byRunner.pending === 1 && !JSON.stringify(byRunner).includes("private-path") && empty.includes("unknown") && !empty.includes("%"),
    JSON.stringify([byRunner, empty]));
  const unavailable = { verdict: "NOT PROVEN", blocked: false, merge: { state: "unknown" } };
  const gaps = h.summarize("o/r", 4, [], [
    { number: 1, label: "NOT PROVEN", result: unavailable },
    { number: 2, label: "NOT PROVEN", result: { verdict: "NOT PROVEN", obstacle: "timeout" } },
    { number: 3, label: "BLOCKED" },
    { number: 4, label: "FAILED" },
  ]);
  expect("HIST3c unavailable merges, stalled runs and older blocked rows stay out of both rates",
    h.labelOfResult(unavailable) === "BLOCKED" && gaps.blocked === 3 && gaps.counts.BLOCKED === 3 &&
    gaps.by_runner[0].blocked === 3 && gaps.by_runner[0].by_basis.merge_unavailable === 1 &&
    gaps.judged === 1 && gaps.wrong_holds.of === 1 && gaps.not_proven.of === 1 && gaps.not_proven.count === 0,
    JSON.stringify(gaps));
  expect("HIST4 historical proxy is distinguished from ground truth and has no wrong approval rate", /Historical wrong-hold proxy: 1 of 3 \(33%\): #12\./.test(text) && /do not establish correctness/.test(text) && /NOT PROVEN: 1 of 3 \(33%\), 1 of them/.test(text) && !/false.verified/i.test(text) && !/wrong change[^.]*\d/.test(text) && /no number is given/.test(text), text);
  await h.replay(dir, job, () => { calls++; return prs[11]!(); }, () => {});
  expect("HIST5 a second run keeps what is done", calls === 3 && h.secondsPerPr(dir).seconds === 30 && h.defaultN(30) === 120, `${calls} ${JSON.stringify(h.secondsPerPr(dir))}`);
  const skew = join(TMP!, "history-skew");
  mkdirSync(skew, { recursive: true });
  writeFileSync(join(skew, "job.json"), JSON.stringify({ ...job, prs: [1, 2, 3, 4] }));
  [60, 60, 120, 5400].forEach((seconds, i) => writeFileSync(join(skew, `pr-${i + 1}.json`), JSON.stringify({ number: i + 1, label: "TESTED", seconds })));
  expect("HIST5b the time of a replayed repository is the mean, so a few long ones are in the total, and the range is named", h.secondsPerPr(skew).seconds === 1410 && /from 60 seconds to 1\.5 hours$/.test(h.secondsPerPr(skew).basis), JSON.stringify(h.secondsPerPr(skew)));
  const said: string[] = [], started: string[] = [], say = (x: string) => void said.push(x);
  const go = (args: string[]) => h.runHistory(args, join(TMP!, "hist-cwd"), "github.com", { list: () => merged, start: (d: string) => { started.push(d); return process.pid; } }, say, say);
  const r1 = go(["--history", "3", "o/r"]), text1 = said.join(""), r2 = go(["--history", "3", "o/r"]), r3 = go(["--history", "0", "o/r"]), r4 = go(["--history", "status", "x/none"]);
  expect("HIST6 the expected time is printed before the start; a second start while one runs starts nothing; bad input exits 2, no replay 1", [r1, r2, r3, r4].join() === "0,0,2,1" && started.length === 1 && text1.indexOf("Expected time: about 33 minutes (11 minutes each on average: the mean of") > 0 && text1.includes("from under two minutes to over an hour") && text1.indexOf("Expected time") < text1.indexOf("It runs in the background") && h.defaultN(h.SECONDS_PER_PR.seconds) === 5, `${[r1, r2, r3, r4]} ${text1}`);

  const scoreInput = {
    schema: "loki.verify-pr-cases/1", source: "public_synthetic",
    label_definition_version: JSON.parse(readFileSync(join(dir, "pr-11.json"), "utf8")).label_definition_version,
    cases: [
      { id: "one", risk: "high", expected: "hold", outcome: "verified", seconds: 1, cost_usd: 0.25 },
      { id: "two", risk: "high", expected: "hold", outcome: "failed", seconds: 2, cost_usd: null },
      { id: "three", risk: "high", expected: "approve", outcome: "failed", seconds: 3, cost_usd: 0 },
      { id: "four", risk: "low", expected: "approve", outcome: "verified", seconds: 4, cost_usd: 0 },
      { id: "five", risk: "low", expected: null, outcome: "failed", seconds: 5, cost_usd: 0 },
      { id: "six", risk: "medium", outcome: "verified", seconds: 6 },
      ...["blocked", "stale", "stalled", "unproven"].map((outcome) => ({ id: outcome, risk: "high", expected: "hold", outcome, seconds: 1, cost_usd: 0.125 })),
    ],
  };
  const offline = () => { throw new Error("scoring must never request a replay"); };
  const score = (input: unknown, raw = JSON.stringify(input)) => {
    writeFileSync(join(dir, "synthetic.json"), raw);
    let json = "", error = "";
    const code = h.runHistory(["--history", "score", "synthetic.json"], dir, "github.com", { list: offline, start: offline },
      (x: string) => { json += x; }, (x: string) => { error += x; });
    return { code, json, error };
  };
  const scored = score(scoreInput), report = JSON.parse(scored.json), all = report.overall, [low, medium, high] = report.by_risk;
  expect("HIST8 only labeled decisions count for either error, using the expected class as denominator",
    scored.code === 0 && !scored.error && report.schema === "loki.verify-pr-score/1" && report.source === "public_synthetic" &&
    report.label_definition_version === scoreInput.label_definition_version && all.attempted === 10 && all.approvals === 3 && all.holds === 3 &&
    all.undecided === 4 && all.unlabeled === 2 && all.labeled_decided === 4 && all.labeled_undecided === 4 &&
    all.wrong_approvals.count === 1 && all.wrong_approvals.of === 2 && all.wrong_holds.count === 1 && all.wrong_holds.of === 2 &&
    all.expected_approvals.of === 2 && all.expected_approvals.not_approved === 1 && all.expected_approvals.undecided === 0 &&
    all.expected_holds.of === 6 && all.expected_holds.undecided === 4 &&
    high.risk === "high" && high.wrong_approvals.of === 2 && high.wrong_holds.of === 1 && low.wrong_holds.count === 0 &&
    high.expected_holds.of === 6 && high.expected_holds.undecided === 4 && low.expected_holds.of === 0 &&
    medium.labeled_decided === 0 && medium.wrong_approvals.of === 0 && medium.wrong_holds.of === 0, scored.json);
  expect("HIST9 runtime and measured cost include every attempt per risk, unknown price differs from zero",
    high.seconds === 10 && high.cost_usd.measured === 0.75 && high.cost_usd.missing === 1 && high.cost_usd.total === null &&
    low.seconds === 9 && low.cost_usd.total === 0 && medium.cost_usd.total === null && all.seconds === 25 &&
    all.cost_usd.measured === 0.75 && all.cost_usd.missing === 2 && all.cost_usd.total === null, scored.json);
  const missed = JSON.parse(score({ ...scoreInput, cases: Array.from({ length: 8 }, (_, i) =>
    ({ id: String(i), risk: "high", expected: "approve", outcome: "unproven", seconds: 1 })) }).json);
  expect("HIST9b eight good fixes all undecided show eight missed approvals and no decisions for the wrong hold rate",
    [missed.overall, missed.by_risk[0]].every((g) => g.expected_approvals.of === 8 && g.expected_approvals.not_approved === 8 &&
      g.expected_approvals.undecided === 8 && g.wrong_holds.count === 0 && g.wrong_holds.of === 0 && g.labeled_decided === 0),
    JSON.stringify(missed));
  const bad = [job, { ...scoreInput, source: "history" }, { ...scoreInput, label_definition_version: -1 },
    { ...scoreInput, cases: [scoreInput.cases[0], scoreInput.cases[0]] },
    ...[{ seconds: -1 }, { cost_usd: "0" }, { risk: "other" }, { expected: "merged" }, { outcome: "TESTED" }]
      .map((change) => ({ ...scoreInput, cases: [{ ...scoreInput.cases[0], ...change }] }))];
  expect("HIST10 reject historical, duplicate, incompatible and malformed observations without a partial report",
    bad.every((input) => { const result = score(input); return result.code === 2 && !result.json && result.error.includes("loki.verify-pr-cases/1"); }), "");
  const ambiguous = score(null, JSON.stringify(scoreInput).replace('"expected":"hold"', '"expected":"approve","expected":"hold"'));
  expect("HIST10b ambiguous truth labels cannot enter either denominator", ambiguous.code === 2 && !ambiguous.json, ambiguous.error);
  const revision = "a".repeat(40), scorer = "fixture-reviewer";
  const metricNames = ["wrong_approvals", "wrong_holds", "good_fixes_not_approved"];
  const byMetric = <T>(value: T) => Object.fromEntries(metricNames.map(name => [name, value]));
  const byRisk = <T>(value: T) => Object.fromEntries(["low", "medium", "high"].map(risk => [risk, value]));
  const calibration = { schema: "loki.verify-pr-calibration/1", source: "rehearsal", revision, scorer,
    label_definition_version: scoreInput.label_definition_version,
    limits: byRisk(byMetric({ minimum_cases: 50, maximum_upper_95: 0.1 })),
    aggregates: byRisk(byMetric({ count: 0, of: 50 })) };
  const assess = (input: unknown, pin = revision, evidence?: string | true, protocolPin?: string) => {
    const bytes = JSON.stringify(input);
    writeFileSync(join(dir, "calibration.json"), bytes);
    let json = "", error = "";
    const code = h.runHistory(["--history", "assess", "calibration.json", pin, ...(evidence
      ? ["--evidence-sha256", evidence === true ? createHash("sha256").update(bytes).digest("hex") : evidence] : []),
      ...(protocolPin ? ["--protocol", "protocol.json", "--protocol-sha256", protocolPin] : [])],
      dir, "github.com", { list: offline, start: offline },
      (x: string) => { json += x; }, (x: string) => { error += x; });
    return { code, json, error };
  };
  const assessed = assess(calibration), measured = JSON.parse(assessed.json);
  expect("CAL1 a pinned aggregate reports all confidence bounds without authorizing actions",
    assessed.code === 0 && measured.revision === revision && measured.scorer === scorer && measured.meets_all_limits &&
    measured.automatic_actions_authorized === false && measured.by_risk.length === 3 &&
    measured.by_risk.every(g => g.metrics.length === 3 && g.metrics.every(m => Math.abs(m.upper_95 - 0.05133) < 0.001)), assessed.json);
  const insufficient = assess({ ...calibration, aggregates: byRisk(byMetric({ count: 0, of: 0 })) });
  const missedGoodFix = assess({ ...calibration, aggregates: {
    ...calibration.aggregates, high: { labeled_incorrect: 53, wrong_approvals: { count: 0, of: 50 }, wrong_holds: { count: 0, of: 50 },
      good_fixes_not_approved: { count: 10, of: 60 } },
  } });
  expect("CAL2 insufficient decisions and undecided good fixes leave limits unmet",
    insufficient.code === 1 && JSON.parse(insufficient.json).by_risk[0].metrics[0].upper_95 === null &&
    missedGoodFix.code === 1 && JSON.parse(missedGoodFix.json).by_risk[2].metrics[2].meets_limit === false,
    insufficient.json + missedGoodFix.json);
  expect("CAL2b undecided cases are counted by truth class without changing either error denominator",
    measured.by_risk[2].labeled_undecided.incorrect === null &&
    JSON.stringify(JSON.parse(missedGoodFix.json).by_risk[2].labeled_undecided) === '{"correct":10,"incorrect":3}' &&
    JSON.parse(missedGoodFix.json).by_risk[2].metrics.slice(0, 2).every(m => m.of === 50) &&
    assess({ ...calibration, aggregates: { ...calibration.aggregates,
      high: { ...calibration.aggregates.high, labeled_incorrect: 49 } } }).code === 2, missedGoodFix.json);
  expect("CAL3 an aggregate from another candidate is rejected", assess(calibration, "b".repeat(40)).code === 2, "");
  const cohort = { screened: 132, excluded: 5, eligibility_unresolved: 2, unlabeled: 12 };
  const aggregates = { cohort, labeled_incorrect: 53, wrong_approvals: { count: 1, of: 50 },
    wrong_holds: { count: 2, of: 50 }, good_fixes_not_approved: { count: 12, of: 60 } };
  const pilot = { ...calibration, source: "independent_pilot", protocol_sha256: "c".repeat(64), aggregates: byRisk(aggregates) };
  const pinned = assess(pilot, revision, true);
  const bound = JSON.parse(pinned.json), boundHigh = bound.by_risk[2];
  expect("CAL4 a digest-bound supplied cohort accounts for both truth classes and exclusions without qualifying release",
    pinned.code === 1 && bound.evidence.binding === "matched_supplied_digest" &&
    bound.evidence.independence === "requires_external_attestation" && bound.evidence.protocol_sha256 === pilot.protocol_sha256 &&
    bound.scorer === undefined && bound.automatic_actions_authorized === false && boundHigh.cohort.screened === 132 &&
    boundHigh.cohort.eligible === 125 && boundHigh.cohort.labeled === 113 && boundHigh.cohort.labeled_decided === 100 &&
    boundHigh.cohort.labeled_undecided === 13 && boundHigh.cohort.undecided_approve === 10 && boundHigh.cohort.undecided_hold === 3 &&
    boundHigh.metrics[0].count === 1 && boundHigh.metrics[0].of === 50 && boundHigh.metrics[1].count === 2 && boundHigh.metrics[1].of === 50, pinned.json);
  const unbound = JSON.parse(assess(pilot).json);
  expect("CAL5 an unpinned claim cannot supply cohort evidence and inconsistent pinned cohorts are refused",
    unbound.evidence.binding === "unbound" && unbound.by_risk.every(g => !g.cohort) &&
    assess(pilot, revision, "d".repeat(64)).code === 2 &&
    assess({ ...pilot, source: "rehearsal" }, revision, true).code === 2 &&
    assess({ ...pilot, protocol_sha256: undefined }, revision, true).code === 2 &&
    assess({ ...pilot, aggregates: { ...pilot.aggregates, unknown_risk: aggregates } }, revision, true).code === 2 &&
    assess({ ...pilot, aggregates: byRisk({ ...aggregates, cohort: { ...cohort, unlabeled: 11 } }) }, revision, true).code === 2 &&
    assess({ ...pilot, aggregates: byRisk({ ...aggregates, labeled_incorrect: undefined }) }, revision, true).code === 2, "");
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const cases = { approve: 60, hold: 53, unlabeled: 12, excluded: 5, eligibility_unresolved: 2 };
  const protocol = { schema: "loki.verify-pr-protocol/1", revision, label_definition_version: pilot.label_definition_version,
    limits: pilot.limits, development_case_sha256s: [digest("development fixture")],
    screened_cases: ["low", "medium", "high"].flatMap(risk => Object.entries(cases).flatMap(([classification, count]) =>
      Array.from({ length: count }, (_, i) => ({ case_sha256: digest(JSON.stringify([risk,classification,i])), risk, classification })))) };
  const breakdown = { approve: { blocked: 1, stalled: 2, stale: 1, unproven: 2, unavailable: 4 },
    hold: { blocked: 1, stalled: 0, stale: 0, unproven: 1, unavailable: 1 } };
  const paired = (protocolInput: typeof protocol, changes: Record<string, unknown> = {}, supplied?: string) => {
    const bytes = JSON.stringify(protocolInput), pin = digest(bytes);
    writeFileSync(join(dir, "protocol.json"), bytes);
    return assess({ ...pilot, protocol_sha256: pin,
      aggregates: byRisk({ ...aggregates, undecided_breakdown: breakdown }), ...changes }, revision, true, supplied ?? pin);
  };
  const reconciled = paired(protocol), reconciledOutput = JSON.parse(reconciled.json);
  expect("CAL6 separately pinned declared cohorts reconcile both truth populations, expose unavailable and confer no qualification",
    reconciled.code === 1 && reconciledOutput.evidence.protocol_check === "declared_roster_and_limits_matched" &&
    reconciledOutput.evidence.qualification === "not_established" && reconciledOutput.evidence.independence === "requires_external_attestation" &&
    reconciledOutput.by_risk[2].undecided_breakdown.approve.unavailable === 4 &&
    reconciledOutput.by_risk[2].undecided_breakdown.hold.unavailable === 1 &&
    !reconciled.json.includes(protocol.screened_cases[0]!.case_sha256), reconciled.json);
  const swappedTruth = [...protocol.screened_cases];
  swappedTruth[0] = { ...swappedTruth[0]!, classification: "hold" };
  expect("CAL7 matching supplied hashes cannot hide repeated, overlapping, reclassified, unavailable or retuned population",
    [
      paired({ ...protocol, revision: "c".repeat(40) }),
      paired({ ...protocol, screened_cases: [...protocol.screened_cases, protocol.screened_cases[0]!] }),
      paired({ ...protocol, development_case_sha256s: [protocol.screened_cases[0]!.case_sha256] }),
      paired({ ...protocol, screened_cases: swappedTruth }),
      paired(protocol, { limits: byRisk(byMetric({ minimum_cases: 1, maximum_upper_95: 1 })) }),
      paired(protocol, { aggregates: byRisk({ ...aggregates, undecided_breakdown: { ...breakdown, hold: { ...breakdown.hold, unavailable: 0 } } }) }),
      paired(protocol, {}, "e".repeat(64)),
    ].every(result => result.code === 2 && !result.json), "");
  const authorProtocol = { ...protocol, schema: "loki.verify-pr-protocol/2",
    screened_cases: protocol.screened_cases.map(c => {
      const split = { approve: 30, hold: 27, unlabeled: 6, excluded: 2, eligibility_unresolved: 1 };
      return { ...c, authorship: Object.entries(split).some(([classification, n]) =>
        c.classification === classification && Array.from({ length: n }, (_, i) => digest(JSON.stringify([c.risk, classification, i])))
          .includes(c.case_sha256)) ? "human" :
        c.case_sha256 === digest(JSON.stringify([c.risk, "hold", 52])) ? "unknown" : "agent" };
    }) };
  const emptyBreakdown = { blocked: 0, stalled: 0, stale: 0, unproven: 0, unavailable: 0 };
  const authorCounts = {
    human: { cohort: { screened: 66, excluded: 2, eligibility_unresolved: 1, unlabeled: 6 },
      labeled_incorrect: 27, wrong_approvals: { count: 1, of: 25 }, wrong_holds: { count: 2, of: 25 },
      good_fixes_not_approved: { count: 7, of: 30 },
      undecided_breakdown: { approve: { ...breakdown.approve, unproven: 1, unavailable: 0 }, hold: { ...breakdown.hold, unavailable: 0 } } },
    agent: { cohort: { screened: 65, excluded: 3, eligibility_unresolved: 1, unlabeled: 6 },
      labeled_incorrect: 25, wrong_approvals: { count: 0, of: 25 }, wrong_holds: { count: 0, of: 25 },
      good_fixes_not_approved: { count: 5, of: 30 },
      undecided_breakdown: { approve: { ...emptyBreakdown, unproven: 1, unavailable: 4 }, hold: emptyBreakdown } },
    unknown: { cohort: { screened: 1, excluded: 0, eligibility_unresolved: 0, unlabeled: 0 },
      labeled_incorrect: 1, ...byMetric({ count: 0, of: 0 }),
      undecided_breakdown: { approve: emptyBreakdown, hold: { ...emptyBreakdown, unavailable: 1 } } },
  };
  const authorAggregate = { schema: "loki.verify-pr-calibration/2", authorship_aggregates: byRisk(authorCounts) };
  const compared = paired(authorProtocol, authorAggregate), comparedValue = JSON.parse(compared.json);
  const [human, agent, unknown] = comparedValue.by_risk[0].by_authorship;
  expect("CAL8 the same candidate and risk class retain distinct human, agent and unknown authored cases",
    compared.code === 1 && comparedValue.schema.endsWith("/2") && comparedValue.automatic_actions_authorized === false &&
    comparedValue.evidence.authorship === "predeclared_by_evaluator" && comparedValue.evidence.qualification === "not_established" &&
    human.authorship === "human" && human.metrics[0].count === 1 && human.metrics[0].of === 25 && human.cohort.undecided_hold === 2 &&
    agent.authorship === "agent" && agent.metrics[1].of === 25 && agent.undecided_breakdown.approve.unavailable === 4 &&
    unknown.authorship === "unknown" && unknown.cohort.labeled_undecided === 1 && unknown.metrics.every(m => m.upper_95 === null) &&
    !compared.json.includes(protocol.screened_cases[0]!.case_sha256), compared.json);
  const mislabeledAuthor = [...authorProtocol.screened_cases];
  mislabeledAuthor[0] = { ...mislabeledAuthor[0]!, authorship: "agent" };
  expect("CAL9 incomplete or changed authored cohort evidence cannot supply a comparison",
    [assess({ ...pilot, ...authorAggregate }, revision, true),
      paired(protocol, authorAggregate),
      paired(authorProtocol, { ...authorAggregate, authorship_aggregates: byRisk({ human: authorCounts.human, agent: authorCounts.agent }) }),
      paired({ ...authorProtocol, screened_cases: mislabeledAuthor }, authorAggregate),
      paired({ ...authorProtocol, screened_cases: [...authorProtocol.screened_cases, { ...authorProtocol.screened_cases[0]!, authorship: "agent" }] }, authorAggregate),
      paired(authorProtocol, { ...authorAggregate, authorship_aggregates: byRisk({ ...authorCounts,
        human: { ...authorCounts.human, wrong_approvals: { count: 0, of: 25 } } }) }),
    ].every(result => result.code === 2 && !result.json), "");
}
// T2: a base failure that only says a function the PR adds is missing does not count (same idea as #840).
{
  const t = trees(BASE, { "src/calc.ts": "export function double(x: number) { return x * 2 }\nexport function triple(x: number) { return x * 3 }\n", "tests/calc.test.ts": "new test\n" });
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "triples", fail: "TypeError: (0 , __vi_import_0__.triple) is not a function" }])) : done(0, junit([{ name: "triples" }]))));
  expect("T2 base fails only with 'triple is not a function' for a function the PR adds: NOT PROVEN, names triple", r.res.verdict === "NOT PROVEN" && /fail on the base commit only because `triple` is new there\. This shows the tests pass with the new code, not that they would catch it being wrong/.test(r.res.reasons.join(" ")) && r.code === 4, JSON.stringify(r.res.reasons));
}
// T3: a module the PR adds, missing on base, is not a base failure either; a missing name the PR does NOT add still counts.
{
  const t = trees(BASE, { "src/mul.ts": "export const mul = 1\n", "tests/calc.test.ts": "new test\n" });
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "mul", fail: "Error: Cannot find module '../src/mul' imported from tests/calc.test.ts" }])) : done(0, junit([{ name: "mul" }]))));
  expect("T3 base fails only because a module the PR adds cannot be found: NOT PROVEN", r.res.verdict === "NOT PROVEN" && /is new there/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
  const t2 = trees(BASE, headChange);
  const r2 = await run(t2, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "TypeError: halve is not a function" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("T3b a missing name the PR does not add counts as a real base failure: TESTED", r2.res.verdict === "TESTED", JSON.stringify(r2.res.reasons));
}
// T4: a base failure where the whole file could not load (vitest names the case after the file) is not a test failing.
{
  const t = trees(BASE, headChange);
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "tests/calc.test.ts", fail: "SyntaxError: Unexpected token" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("T4 base fails only at file load: NOT PROVEN (a load failure is not a test finding wrong behaviour)", r.res.verdict === "NOT PROVEN" && /could not load/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
}
// T5: tests that pass on base too prove nothing; tests red on head fail; a base failure without a report cannot be read.
{
  const t = trees(BASE, headChange);
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : done(0, junit([{ name: "doubles" }]))));
  expect("T5 own tests pass on base too: NOT PROVEN, exit 4", r.res.verdict === "NOT PROVEN" && r.code === 4 && /also pass on the base commit/.test(r.res.reasons.join(" ")), JSON.stringify(r.res.reasons));
  const r2 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1) : done(0, junit([{ name: "doubles" }]))));
  expect("T5b base red with no runner report: NOT PROVEN", r2.res.verdict === "NOT PROVEN" && /without a readable runner report/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1, junit([{ name: "doubles", fail: "x" }]))));
  expect("T5c own tests red on head: NOT PROVEN", r3.res.verdict === "NOT PROVEN" && /fail in Loki's container \(exit 1\).*no network beyond the services Loki started/.test(r3.res.reasons.join(" ")), JSON.stringify(r3.res.reasons));
}
// T6: suites. Red on head with every failing test already failing on base: TESTED with a note. A new failure, or no report, is NOT PROVEN.
{
  const own = (s: string) => (s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const old = junit([{ name: "db", fail: "bcrypt binding missing", cls: "tests/db.test.ts" }, { name: "doubles" }]);
  const r = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(1, old) : own(s)));
  expect("T6 suite red on head, its failing tests already fail on base: TESTED, the note names them", r.res.verdict === "TESTED" && r.res.notes.some((x: string) => /already fail on the base commit.*tests\/db\.test\.ts > db/.test(x)), JSON.stringify(r.res));
  expect("T6b the suite was asked for its junit report on both sides (npm test -- report flags)", r.calls.filter((c) => isSuite(c.cmd)).length === 2 && r.calls.filter((c) => isSuite(c.cmd)).every((c) => c.cmd.includes("-- --reporter=junit --outputFile=__LOKI_REPORT__")), JSON.stringify(r.calls));
  const r2 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "db", fail: "x", cls: "tests/db.test.ts" }, { name: "new", fail: "y", cls: "tests/db.test.ts" }])) : done(1, old)) : own(s)));
  expect("T6c a suite test failing on head and not on base: NOT PROVEN, named", r2.res.verdict === "NOT PROVEN" && /fail on the pull request and not on the base commit: `tests\/db\.test\.ts > new`/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(1) : own(s)));
  const title = (x: typeof r) => vp.checkRunFor(x.res).output.title as string, why3 = r3.res.reasons.join(" ");
  expect("T6d a suite that ends with the same code and no report on both commits: TESTED, and the title and the reason say other tests were not checked", r3.res.verdict === "TESTED" && r3.code === 5 && r3.res.suiteUnjudged === true && title(r3).endsWith("; the full suite could not be judged") && /other tests were not checked, so Loki does not know whether the change breaks one: the package suite exits 1 with no test report on the base commit and on the pull request alike/.test(why3) && title({ ...r3, res: vp.readResultFile(JSON.stringify(r3.res))! }) === title(r3), JSON.stringify(r3.res));
  const late: SR = { status: "TIMEOUT", exit_code: 137, detail: "check exceeded 900s", output: "" }, plainSuite = { packageSuites: () => ({ suites: ["npm test"], removed: [] }) };
  const suite = async (head: SR, base: SR, over = {}) => await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? head : base) : own(s)), over);
  const t1 = await suite(late, late), t2 = await suite(late, done(0)), t3 = await suite(done(1), done(0), plainSuite), t4 = await suite(done(1), done(2), plainSuite), t5 = await suite(late, done(1, old)), t6 = await suite(done(1, old), done(1));
  expect("T6e out of time on both commits is the same silence; a suite that passes on base, ends another way there, or has a report on one side never is", t1.res.suiteUnjudged === true && /does not finish in 900 seconds/.test(t1.res.reasons.join(" ")) && [t2, t3, t4, t5, t6].every((x) => x.res.verdict === "NOT PROVEN" && x.res.suiteUnjudged === undefined) && [t2, t3].every((x) => /passes on the base commit and does not pass on the pull request/.test(x.res.reasons.join(" ")) && x.res.failed === undefined), JSON.stringify([t1, t2, t3, t4, t5, t6].map((x) => x.res.reasons.at(-1))));
  const forIssue = await run(trees(BASE, { "src/calc.ts": headChange["src/calc.ts"] }), (s, cmd) => (isSuite(cmd) ? done(1) : own(s === "base" ? "overlay" : s)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  const noLoad = junit([{ name: "tests/a.test.ts", cls: "tests/a.test.ts", fail: "Cannot find module 'x'" }]), allDown = await run(trees(BASE, { "src/calc.ts": headChange["src/calc.ts"] }), (s, cmd) => (isSuite(cmd) ? done(1, noLoad) : own(s === "base" ? "overlay" : s)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" }), allDownOwn = await suite(done(1, noLoad), done(1, noLoad)), trivial = await run(trees(BASE, { "src/calc.ts": headChange["src/calc.ts"] }), (s, cmd) => (isSuite(cmd) ? done(1, s === "head" ? junit([{ name: "tests/a.test.ts", cls: "tests/a.test.ts", fail: "Cannot find module 'x'" }, { name: "new and empty" }]) : noLoad) : own(s === "base" ? "overlay" : s)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" }), onlyHead = await suite(done(1, noLoad), done(1, junit([{ name: "tests/a.test.ts", cls: "tests/a.test.ts", fail: "x" }, { name: "ok" }])));
  expect("T6f VERIFIED is refused when the suite could not be judged, also when no test of it passes on both commits (one new passing test changes nothing); TESTED says so, and a suite that still passed tests on base is never called silent", [forIssue, allDown, onlyHead, trivial].every((x) => x.res.verdict === "NOT PROVEN" && x.res.suiteUnjudged === undefined) && allDownOwn.res.verdict === "TESTED" && allDownOwn.res.suiteUnjudged === true, JSON.stringify([forIssue.res.verdict, allDown.res, allDownOwn.res.verdict, onlyHead.res.verdict]));
  const two = { packageSuites: () => ({ suites: ["npm test", "cd web && npm test"], removed: [], reported: { "cd web && npm test": "cd web && npm test -- --reporter=junit --outputFile=__LOKI_REPORT__" } }) };
  const behindQuiet = await run(trees(BASE, { "src/calc.ts": headChange["src/calc.ts"] }), (s, cmd) => (!isSuite(cmd) ? own(s === "base" ? "overlay" : s) : !cmd.startsWith("cd web") ? done(0) : done(s === "head" ? 1 : 0, junit([s === "head" ? { name: "web", fail: "x" } : { name: "web" }]))), { ...two, issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T6t a red package suite listed after one that leaves no report still fails the issue check", behindQuiet.res.failed === true && /did not pass on the pull request/.test(behindQuiet.res.reasons.join(" ")), JSON.stringify(behindQuiet.res));
  const quiet: (typeof r3)[] = [];
  for (const test of ["mocha", "node --test", "vitest run && eslint ."]) {
    const base = { ...BASE, "package.json": JSON.stringify({ name: "calc", scripts: { test }, devDependencies: { vitest: "^2" } }) };
    quiet.push(await run(trees(base, headChange), (s, cmd) => (isSuite(cmd) ? done(0) : own(s))));
    quiet.push(await run(trees(base, { "src/calc.ts": headChange["src/calc.ts"] }), (s, cmd) => (isSuite(cmd) ? done(0) : own(s === "base" ? "overlay" : s)), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" }));
  }
  expect("T6s a green suite run by mocha, node --test or a compound script leaves no report: NOT PROVEN for an issue check, TESTED with other tests not checked for the pull request's own tests", quiet.every((x, i) => x.res.verdict === (i % 2 ? "NOT PROVEN" : "TESTED") && x.res.suiteUnjudged === (i % 2 ? undefined : true) && /other tests were not checked, so Loki does not know whether the change breaks one: the package suite passes and leaves no test report/.test(x.res.reasons.join(" "))), JSON.stringify(quiet.map((x) => [x.res.verdict, x.res.reasons])));
  const newCode = await run(trees(BASE, { "src/mul.ts": "export const mul = 1\n", "tests/calc.test.ts": "new test\n" }), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "tests/calc.test.ts", fail: "Error: Cannot find module '../src/mul'" }])) : done(0, junit([{ name: "mul" }]))));
  expect("T6g tests that only miss the pull request's new code on base: NOT PROVEN, neutral, with a title that says there was nothing to compare with", newCode.res.verdict === "NOT PROVEN" && newCode.res.onlyNew === true && title(newCode) === "Not proven: the tests pass with the new code, and there was nothing on the base commit to compare with" && vp.checkRunFor(newCode.res).conclusion === "neutral", JSON.stringify(newCode.res));
}
// T7: VERIFIED is not easier. A trusted issue check that ran and failed stays NOT PROVEN (exit 4) even when the PR's own tests would pass.
// The check names a base test the pull request leaves alone (srcOnly); one suite rule for both paths (H2, T7b).
const srcOnly = { "src/calc.ts": "export function double(x: number) { return x + x }\n" };
{
  const t = trees(BASE, srcOnly);
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7 a trusted issue check that fails on head: NOT PROVEN, exit 4, source issue, never TESTED", r.res.verdict === "NOT PROVEN" && r.code === 4 && r.res.source === "issue", JSON.stringify(r.res));
  const old = junit([{ name: "db", fail: "bcrypt", cls: "tests/db.test.ts" }, { name: "keeps" }]);
  const r2 = await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? done(1, old) : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7b (H2) issue path: a suite red on head whose failing tests already fail on base is VERIFIED, and the note names them", r2.res.verdict === "VERIFIED" && r2.res.notes.some((x: string) => /already fail on the base commit.*tests\/db\.test\.ts > db/.test(x)), JSON.stringify(r2.res));
  const compare = async (packageReport: (where: string, dir: string) => SR) =>
    (await run(trees(BASE, srcOnly), (where, cmd, dir) => isSuite(cmd) ? packageReport(where, dir)
      : where === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])),
      { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" })).res;
  const broken = { name: "db", fail: "expected 2 to be 3" }, common = { name: "keeps" };
  const changedFile = await compare(where => done(1, junit([broken, common]).replace("<testcase ", '<testcase file="' + where + '.ts" ')));
  const moreFailures = await compare(where => done(1, junit([broken, common, where === "base" ? { name: "db" } : broken])));
  const missingPass = await compare(where => done(1, junit([broken, common, { name: where === "base" ? "existing" : "unrelated" }])));
  const sameFile = await compare((_, dir) => done(1, JSON.stringify({ testResults: [{ name: dir + "/db.test.ts",
    assertionResults: [{ fullName: "read", status: "passed" }, { fullName: "save", status: "failed", failureMessages: ["same"] }] }] })));
  const contradictory = await compare(() => done(0, junit([broken, common])));
  for (const [reason, result] of [["different file", changedFile], ["more duplicates fail", moreFailures], ["a passing test vanished", missingPass], ["green exit with a failed report", contradictory]] as const)
    expect("T7b3 no verified label when " + reason, result.verdict === "NOT PROVEN", JSON.stringify(result.reasons));
  expect("T7b4 a different checkout root alone does not turn a pre-existing Jest failure into a new regression",
    sameFile.verdict === "VERIFIED", JSON.stringify(sameFile.reasons));
  const absent = await compare(() => done(0));
  const falseBase = await compare(where => done(where === "base" ? 0 : 1, old));
  const partial = await compare(() => done(0, junit([common]).replace('tests="1"', 'tests="2"')));
  for (const [what, result] of [["no requested report", absent], ["base status contradicts its report", falseBase], ["incomplete suite", partial]] as const)
    expect("T7b5 a package cannot be verified with " + what, result.verdict === "NOT PROVEN" && !result.failed, JSON.stringify([result.verdict, result.reasons]));
  const shipping = { name: "shipping", cls: "tests/cart.test.ts" }, prior = junit([common, shipping]);
  const skipped = prior.replace('name="shipping">','name="shipping"><skipped/>');
  const against = (base: SR, head: SR) => compare(side => side === "base" ? base : head);
  for (const [why, base, head] of [
    ["missing", done(0,prior), done(0,junit([common]))],
    ["skipped", done(0,prior), done(0,skipped)],
    ["duplicate lost", done(0,junit([common,shipping,shipping])), done(0,prior)],
    ["replacement title", done(0,prior), done(0,junit([common,{...shipping,name:"other"}]))],
    ["base timeout", { status:"TIMEOUT", exit_code:null }, done(0,prior)],
    ["base unreadable", done(0), done(0,prior)],
    ["base has no results", done(0,junit([])), done(0,prior)],
    ["exit and report disagree", done(1,prior), done(0,prior)],
    ["base did not load", done(1,junit([{ ...shipping, name:shipping.cls, fail:"import error" }])), done(0,prior)],
  ] as const) {
    const result = await against(base,head);
    expect("T7b6 passing head suite needs base evidence: " + why, result.verdict === "NOT PROVEN" && !result.failed && !result.blocked,
      JSON.stringify([result.verdict,result.reasons]));
  }
  for (const [why, base, head] of [
    ["existing skip", skipped, skipped], ["new case", junit([common]), prior],
    ["order", prior, junit([shipping,common])], ["newly enabled", skipped, prior],
  ] as const) {
    const result = await against(done(0,base),done(0,head));
    expect("T7b7 unchanged executed cases stay verified: " + why, result.verdict === "VERIFIED", JSON.stringify(result.reasons));
  }
  const fixedAll = await against(done(1,junit([{...common,fail:"expected 3 to be 4"}])),done(0,prior));
  const unavailable = await against({status:"BLOCKED",exit_code:null},done(0,prior));
  expect("T7b8 fixing every previously failing case can pass, a blocked baseline stays blocked",
    fixedAll.verdict === "VERIFIED" && unavailable.blocked && !unavailable.failed, JSON.stringify([fixedAll.reasons,unavailable.verdict]));
  const focused = JSON.stringify({success:true,numFailedTests:0,numPassedTests:1,numPendingTests:1,numTotalTests:2,
    testResults:[{name:"cart.test.ts",status:"focused",assertionResults:[{fullName:"keeps",status:"passed"},{fullName:"shipping",status:"pending"}]}]});
  const sameSkip = await against(done(0,focused),done(0,focused));
  expect("T7b9 Jest focused with a pre-existing skip and a retained pass is valid, inconsistent focus is not",
    sameSkip.verdict === "VERIFIED" && !f2p.reportShowsPass(focused.replace('"pending"','"todo"').replace('"numPendingTests":1','"numPendingTests":0')),
    JSON.stringify(sameSkip.reasons));
  const r2b = await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "new", fail: "y", cls: "tests/db.test.ts" }])) : done(1, old)) : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7b2 (H2) issue path: a suite test failing on head and not on base stays NOT PROVEN, named", r2b.res.verdict === "NOT PROVEN" && /tests\/db\.test\.ts > new/.test(r2b.res.reasons.join(" ")), JSON.stringify(r2b.res.reasons));
  const r3 = await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  expect("T7c a trusted issue check red on base and green on head: VERIFIED, exit 0", r3.res.verdict === "VERIFIED" && r3.code === 0, JSON.stringify(r3.res));
  const IC = { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" }, green = done(0, junit([{ name: "doubles" }])), v1 = async (b: SR) => (await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? green : b), IC)).res;
  const crash = await v1(done(1)), other = await v1(done(1, junit([{ name: "something else", fail: "x" }]))), none = await v1(done(5, "<testsuites></testsuites>")), file = await v1(done(1, junit([{ name: "tests/calc.test.ts", cls: "tests/calc.test.ts", fail: "Cannot find module './new'" }])));
  expect("T7e VERIFIED needs a test that fails on base and passes on head: a base run that only crashed, ran nothing or failed another test is NOT PROVEN, and so is an issue's test file that cannot load there and passes on head (it shows that a file is new, not what it does)", [crash, other, none].every((x) => x.verdict === "NOT PROVEN") && (await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? done(0, junit([{ name: "doubles", cls: "tests/calc.test.ts" }])) : done(1, junit([{ name: "tests/calc.test.ts", cls: "tests/calc.test.ts", fail: "Cannot find module './new'" }]))), IC)).res.verdict === "NOT PROVEN" && file !== undefined, JSON.stringify([crash.reasons, other.reasons, none.reasons]));
  const asked: string[][] = [], PYT = { "backend/pyproject.toml": "", "backend/tests/test_a.py": "x\n", "backend/a.py": "x\n", "legacy/requirements.txt": "x\n" };
  await run(trees(PYT, { "backend/a.py": "y\n", "legacy/a.py": "new\n" }), () => done(1), { issueRefs: ["o/r#2"], issueBody: "Check: `cd backend && python -m pytest tests/test_a.py`", image: () => ({ image: "img", kind: "python" as const }), install: (_d: string, _s: string, files: readonly string[]) => { asked.push([...files]); return { deps: "/d" }; } } as never);
  expect("T7f the issue's check says which folder's dependencies are installed, not the files the pull request adds", asked.length === 2 && asked.every((a) => a.join() === "backend/tests/test_a.py"), JSON.stringify(asked));
  const { checkFiles } = await import(`${ROOT}/loki-ts/src/contrib/verify_pr_f2p.ts`);
  const ct = trees({ ...PYT, "python/x.txt": "x\n", "pyproject.toml": "" }, {}).baseDir, cfs = ["python -m pytest backend/tests/test_a.py::test_a", "cd backend && python -m pytest tests", "pytest backend/", "python -m pytest", "cd backend && python -m pytest -k add", "npx vitest run ./backend/a.py"].map((c) => checkFiles(c, ct).join());
  expect("T7h a check's test id, folder or file each lead to their own folder, and the runner's own words do not", cfs.join(" ") === "backend/tests/test_a.py backend/tests/x.py backend/x.py x.py backend/x.py backend/a.py", cfs.join(" "));
  const cls = (await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? done(0, junit([{ name: "test_a", cls: "tests.test_a.TestA" }])) : done(1, '<testsuites><testsuite errors="1"><testcase classname="" name="tests.test_a"><error message="ImportError">x</error></testcase></testsuite></testsuites>')), IC)).res;
  expect("T7i a test module that cannot load on base and whose tests sit in a class passes on head: read as that module's own failure, a load error, so NOT PROVEN", cls.verdict === "NOT PROVEN" && /tests\.test_a: without the change it does not fail on what it asserts/.test(cls.reasons.join(" ")), JSON.stringify(cls.reasons));
  const added = (await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : s === "head" ? green : done(1, junit([{ name: "keeps" }]))), IC)).res;
  expect("T7j a check that names a test only the pull request has falls to its own tests: TESTED, not VERIFIED", added.verdict === "TESTED", JSON.stringify(added.reasons));
  const webs: string[] = [], mixed = async (ch: Record<string, string>) => (await run(trees({ "package.json": PKG, "pyproject.toml": "", "a.py": "x\n", "tests/test_a.py": "x\n" }, ch), (s, cmd) => { if (isSuite(cmd)) webs.push(cmd); return s === "head" ? done(0, junit([{ name: "t", cls: "tests.test_a" }])) : done(1, junit([{ name: "t", cls: "tests.test_a", fail: "AssertionError: assert 3 == 4" }])); }, { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/test_a.py`", image: () => ({ image: "img", kind: "python" as const }) })).res, pyOnly = await mixed({ "a.py": "y\n" }), both = await mixed({ "a.py": "y\n", "web.ts": "y\n" });
  expect("T7g a Python fix in a repository with a web suite: the suite is not run in the Python container and the result says so; with web files changed too Loki says it cannot tell", webs.length === 0 && pyOnly.verdict === "VERIFIED" && /package suites not run/.test(pyOnly.notes.join(" ")) && (await mixed({ "a.py": "y\n", "pnpm-lock.yaml": "y\n" })).verdict === "NOT PROVEN" && both.verdict === "NOT PROVEN" && /cannot run beside python tests/.test(both.reasons.join(" ")), JSON.stringify([pyOnly, both.reasons]));
  const r4 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`", assoc: "NONE" });
  expect("T7d an untrusted issue's check is ignored; the PR's own tests give TESTED, never VERIFIED", r4.res.verdict === "TESTED" && /untrusted issue/.test(r4.res.reasons[0]), JSON.stringify(r4.res.reasons));
}
// T8: the pull request's own tests with changed runner config or deleted tests: TESTED at best, and the result names both; nothing runnable, install blocked.
{
  const ans = (s: string, cmd: string) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const ownEdit = (file: string, skip = false) => run(trees({ ...BASE, "tests/old.test.ts": "x\n" },
    { ...headChange, "tests/old.test.ts": null }), (side, cmd) => {
      if (!isSuite(cmd)) return ans(side,cmd);
      const old = junit([{ name:"control" }, { name:"previous", cls:file }]);
      return done(0, side === "base" ? old : skip ? old.replace('name="previous">','name="previous"><skipped/>') : junit([{name:"control"}]));
    });
  const deleted = await ownEdit("tests/old.test.ts"), edited = await ownEdit("tests/calc.test.ts");
  const hidden = await ownEdit("tests/other.test.ts"), disabled = await ownEdit("tests/calc.test.ts", true);
  expect("T8a explicit test edits and deletions get only disclosed TESTED, unrelated loss and new skips get no label",
    [deleted, edited].every(x => x.res.verdict === "TESTED" && x.res.suiteUnjudged && x.res.reasons.join(" ").includes("previous")) &&
    [hidden, disabled].every(x => x.res.verdict === "NOT PROVEN" && !x.res.failed),
    JSON.stringify([deleted,edited,hidden,disabled].map(x=>x.res.reasons)));
  const r = await run(trees({ ...BASE, "tests/old.test.ts": "x\n" }, { ...headChange, "vitest.config.ts": "export default {}\n", "tests/old.test.ts": null }), ans), why = r.res.reasons.join(" ");
  expect("T8 the PR also changes vitest.config.ts and deletes a test file: TESTED, never VERIFIED, and the result names both", r.code === 5 && r.res.verdict === "TESTED" && /decide how the tests run, so read them with the tests; a person must accept them: vitest\.config\.ts \(runner config\)/.test(why) && /deletes test files: tests\/old\.test\.ts/.test(why) && r.calls.some((c) => c.side === "overlay" && c.deps === "/deps-head"), JSON.stringify(r.res.reasons));
  const rf = await run(trees(BASE, { ...headChange, "vitest.config.ts": "export default {}\n" }), () => done(0, junit([{ name: "doubles" }])));
  expect("T8f changed config does not make a test that also passes on the base commit count", rf.res.verdict === "NOT PROVEN", JSON.stringify(rf.res.reasons));
  const r2 = await run(trees(BASE, { "src/calc.ts": "x\n", "tests/calc.test.ts": null }), () => done(0));
  expect("T8b the PR deletes its test file: NOT PROVEN", r2.res.verdict === "NOT PROVEN" && /deletes test files/.test(r2.res.reasons.join(" ")), JSON.stringify(r2.res.reasons));
  const r3 = await run(trees(BASE, { "src/calc.ts": "x\n" }), () => done(0));
  expect("T8c no test file changed and no issue check: no proof, exit 3, nothing ran", r3.code === 3 && r3.res.noProof === true && r3.calls.length === 0, JSON.stringify(r3.res));
  const r4 = await run(trees(BASE, headChange), () => done(0), { install: () => ({ blocked: "no lockfile for package.json" }) });
  expect("T8d an install that fails is BLOCKED (exit 2), never a verdict about the PR", r4.code === 2 && r4.res.blocked === true && /sandbox blocked: could not prepare dependencies on base: no lockfile/.test(r4.res.reasons.join(" ")) && r4.calls.length === 0, JSON.stringify(r4.res));
  const r5 = await run(trees(BASE, headChange), () => done(0), { image: () => ({ blocked: "docker not found (docker)" }) });
  expect("T8e no image is BLOCKED (exit 2)", r5.code === 2 && /docker not found/.test(r5.res.reasons.join(" ")), JSON.stringify(r5.res));
  expect("T8g missing proof, dependency and image problems are distinct",
    [r3, r4, r5].map(r => vp.prDecision(r.res).basis).join() === "no_runnable_proof,dependencies,image", "setup routing");
}
// T9: the pull request's own files come from GitHub's list (against the merge base). A test file the base branch added after the pull
// request branched reads as deleted in a two-dot diff; with the list it is not the pull request's and is neither run nor called deleted.
{
  const t = trees({ ...BASE, "tests/main.test.ts": "added on main later\n" }, { ...headChange, "tests/main.test.ts": null });
  const ans = (s: string, cmd: string) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const wide = await run(t, ans), narrow = await run(t, ans, { files: ["src/calc.ts", "tests/calc.test.ts"] });
  expect("T9 with GitHub's file list a test file only the base branch added is not taken as deleted by the pull request (without the list it is named)", narrow.res.verdict === "TESTED" && !/deletes test files/.test(narrow.res.reasons.join(" ")) && /deletes test files.*tests\/main\.test\.ts/.test(wide.res.reasons.join(" ")) && !narrow.calls.some((c) => c.cmd.includes("main.test")), JSON.stringify([narrow.res.reasons, wide.res.reasons]));
}
// T10: a symlink in either tree that points outside it is refused before any host-side copy or run.
{
  const t = trees(BASE, headChange);
  symlinkSync("../../../outside", join(t.baseDir, "tests/escape"));
  const r = await run(t, () => done(0));
  expect("T10 a base tree symlink pointing outside the tree: BLOCKED, named, nothing installed or run", r.code === 2 && /symlinks that point outside it.*tests\/escape/.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
}
// H: proof from different hands. A content-driven fake sandbox: each test file the command names passes when its rule holds in that tree
// ("expect:<text>" = src/calc.ts contains it; "expect-file:<path>:<text>" = that file contains it); a missing file is a load failure.
const sim = (cmd: string, dir: string): SR => {
  if (isSuite(cmd)) return suitePass();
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
  const a = await run(trees(HB, { "src/calc.ts": FIX, "tests/new.test.ts": "expect:x * 2\n" }), hs, check("tests/new.test.ts"));
  expect("H1a a trusted Check that runs a test file the PR adds is not VERIFIED (the PR's own test, so TESTED at best), and says why", a.res.verdict === "TESTED" && /tests\/new\.test\.ts/.test(a.res.reasons.join(" ")), JSON.stringify([a.res.verdict, a.res.reasons]));
  const b = await run(trees(HB, { "src/calc.ts": FIX, "tests/calc.test.ts": "expect:x * 2\n" }), hs, check("tests/calc.test.ts"));
  expect("H1b a trusted Check that runs a base test file the PR edits is not VERIFIED (TESTED at best)", b.res.verdict === "TESTED" && /tests\/calc\.test\.ts/.test(b.res.reasons.join(" ")), JSON.stringify([b.res.verdict, b.res.reasons]));
  const snapBase = { ...HB, "tests/snap.test.ts": "expect-file:src/__snapshots__/calc.test.ts.snap:GOOD\n", "src/__snapshots__/calc.test.ts.snap": "BAD\n" };
  const c = await run(trees(snapBase, { "src/__snapshots__/calc.test.ts.snap": "GOOD\n" }), hs, check("tests/snap.test.ts"));
  expect("H1c a trusted Check whose base test passes only through a snapshot the PR edits is not VERIFIED", c.res.verdict !== "VERIFIED" && /calc\.test\.ts\.snap/.test(c.res.reasons.join(" ")), JSON.stringify([c.res.verdict, c.res.reasons]));
  const fxBase = { ...HB, "tests/fx.test.ts": "expect-file:src/fixtures/expected.json:GOOD\n", "src/fixtures/expected.json": "BAD\n" };
  const d = await run(trees(fxBase, { "src/fixtures/expected.json": "GOOD\n" }), hs, check("tests/fx.test.ts"));
  expect("H1d ... or through a fixtures/ file at any depth the PR edits: not VERIFIED", d.res.verdict !== "VERIFIED" && /src\/fixtures\/expected\.json/.test(d.res.reasons.join(" ")), JSON.stringify([d.res.verdict, d.res.reasons]));
  const snBase = { ...HB, "tests/sn.test.ts": "expect-file:src/calc.snap:GOOD\n", "src/calc.snap": "BAD\n" };
  const e = await run(trees(snBase, { "src/calc.snap": "GOOD\n" }), hs, check("tests/sn.test.ts"));
  expect("H1e ... or through a *.snap file anywhere the PR edits: not VERIFIED", e.res.verdict !== "VERIFIED" && /src\/calc\.snap/.test(e.res.reasons.join(" ")), JSON.stringify([e.res.verdict, e.res.reasons]));
  const mkBase = { ...HB, "tests/mk.test.ts": "expect-file:src/setupTests.ts:GOOD\n", "src/setupTests.ts": "BAD\n" };
  const m = await run(trees(mkBase, { "src/setupTests.ts": "GOOD\n" }), hs, check("tests/mk.test.ts"));
  expect("H1f ... or through a test setup file (setupTests.*) the PR edits: not VERIFIED", m.res.verdict !== "VERIFIED", JSON.stringify([m.res.verdict, m.res.reasons]));
  const g = await run(trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n" }, { "src/calc.ts": FIX }), hs, check("tests/calc.test.ts"));
  expect("H1g control: a base test the PR leaves alone, red on base and green with the PR's source change: VERIFIED", g.res.verdict === "VERIFIED" && g.code === 0, JSON.stringify([g.res.verdict, g.res.reasons]));
}
// H1 h-q: the other ways a pull request can reach the test that proves it.
{
  const fixed = { ...HB, "tests/calc.test.ts": "expect:x * 2\n" };
  const a = await run(trees(fixed, { "tests/other.test.ts": "expect:x\n" }), hs, check("tests/calc.test.ts"));
  expect("H1h a trusted Check that fails on the pull request itself stays NOT PROVEN (exit 4) when the PR also adds a test file", a.res.verdict === "NOT PROVEN" && a.code === 4 && a.res.source === "issue" && /still fails on head/.test(a.res.reasons.join(" ")), JSON.stringify([a.code, a.res.reasons]));
  const b = await run(trees({ ...fixed, "tests/other.test.ts": "expect:x\n" }, { "src/calc.ts": FIX, "tests/other.test.ts": "expect:double\n" }), hs, check("tests/calc.test.ts"));
  expect("H1i control: a real fix that also edits another test is VERIFIED, the note names the file set back, and the check's head run is the tree with base tests", b.res.verdict === "VERIFIED" && b.res.notes.some((x: string) => /set back to the base commit: tests\/other\.test\.ts/.test(x)) && b.calls.some((c) => c.side === "head-base-tests" && c.cmd.includes("tests/calc.test.ts")), JSON.stringify([b.res.reasons, b.res.notes, b.calls]));
  const lockAns = (s: string, cmd: string, dir: string, deps?: string): SR => (isSuite(cmd) ? suitePass() : dir.endsWith("base") || deps !== "/deps-head" ? done(1, junit([{ name: "t1", fail: "x" }])) : done(0, junit([{ name: "t1" }])));
  const c = await run(trees(fixed, { "src/calc.ts": FIX, "package-lock.json": "{ }" }), lockAns, check("tests/calc.test.ts"));
  expect("H1j a check that passes only with dependencies the PR changes is not VERIFIED, and the reason names the lockfile", c.res.verdict === "NOT PROVEN" && /dependencies it changes \(package-lock\.json\)/.test(c.res.reasons.join(" ")), JSON.stringify(c.res.reasons));
  const d = await run(trees(fixed, { "src/calc.ts": FIX, "package.json": PKG.replace("vitest run", "true") }), hs, check("tests/calc.test.ts"));
  expect("H1k the PR rewrites the package's test script: not VERIFIED, named", d.res.verdict !== "VERIFIED" && /a person must accept them: package\.json \(package scripts\)/.test(d.res.reasons.join(" ")), JSON.stringify(d.res.reasons));
  const imp = (to: string) => JSON.stringify({ ...JSON.parse(PKG), imports: { "#assert": to } });
  const e = await run(trees({ ...fixed, "package.json": imp("./lib/a.js") }, { "src/calc.ts": FIX, "package.json": imp("./lib/b.js") }), hs, check("tests/calc.test.ts"));
  expect("H1l the PR points an existing imports entry elsewhere: not VERIFIED", e.res.verdict !== "VERIFIED" && /a person must accept them: package\.json \(runner config\)/.test(e.res.reasons.join(" ")), JSON.stringify(e.res.reasons));
  const tl = trees(fixed, { "src/calc.ts": FIX });
  symlinkSync("../src/calc.ts", join(tl.headDir, "tests/extra.ts")); tl.changed.push("tests/extra.ts");
  const f = await run(tl, hs, check("tests/calc.test.ts"));
  expect("H1m the PR adds a symlink: not VERIFIED, named", f.res.verdict !== "VERIFIED" && /symlinks.*tests\/extra\.ts/.test(f.res.reasons.join(" ")), JSON.stringify(f.res.reasons));
  const own = (s: string, cmd: string): SR => (isSuite(cmd) ? suitePass() : s === "base" ? done(1, junit([{ name: "t1", cls: "src/calc.check.ts", fail: "x" }])) : done(0, junit([{ name: "t1", cls: "src/calc.check.ts" }])));
  const g = await run(trees(fixed, { "src/calc.ts": FIX, "src/calc.check.ts": "x\n" }), own, { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run`" });
  expect("H1n the runner's report shows the check ran tests in a file the PR adds under a name no rule knows: not VERIFIED", g.res.verdict !== "VERIFIED" && /ran tests in files the pull request adds or changes \(src\/calc\.check\.ts\)/.test(g.res.reasons.join(" ")), JSON.stringify(g.res.reasons));
  for (const p of ["node_modules/vitest/index.js", "pkg/node_modules/.bin/jest", ".npmrc", ".env.test", "lib/__pycache__/calc.cpython-312.pyc"]) {
    const r = await run(trees(fixed, { "src/calc.ts": FIX, [p]: "x\n" }), hs, check("tests/calc.test.ts"));
    expect(`H1o the PR adds ${p}: never VERIFIED, named as deciding how the tests run, nothing runs`, r.res.verdict === "NOT PROVEN" && /decide how the tests run/.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
  }
  const side = ["Tests/calc.test.ts", "src/calc.TEST.ts", "src/test-utils/render.ts", "spec/helper.rb", "src/testHelpers.ts", "src/db.mock.ts", "e2e/login.ts", "pkg/conftest.py", "a/__Snapshots__/x.txt", "jest-setup.js", "src/globalSetup.ts"];
  const source = ["src/calc.ts", "src/latest.ts", "src/contest/view.ts", "setup.py", "src/setup.ts", "src/snapshot.ts", "src/attestation.ts"];
  expect("H1p test-side names count in any case and at any depth, and ordinary source does not", side.every(rcfg.isProofSidePath) && !source.some(rcfg.isProofSidePath), JSON.stringify([side.filter((x) => !rcfg.isProofSidePath(x)), source.filter(rcfg.isProofSidePath)]));
  const names = [["cd backend && npx vitest run ./qa/calc.ts:12", "backend/qa/calc.ts"], ["python -m pytest qa/check_calc.py::test_a", "qa/check_calc.py"], ["npx vitest run --config=build/v.ts", "build/v.ts"], ["npx jest 'QA/Calc.ts'", "qa/calc.ts"]] as const;
  expect("H1q a file the Check names is recognised after cd, with a node id, a line number, a flag or another case; an unrelated file is not", names.every(([c2, f2]) => f2p.checkNamesFile(c2, f2)) && !f2p.checkNamesFile("npx vitest run tests/calc.test.ts", "src/calc.ts"), JSON.stringify(names.filter(([c2, f2]) => !f2p.checkNamesFile(c2, f2))));
  const n1 = await run(trees(fixed, { "src/calc.ts": FIX }), hs, { ...check("tests/calc.test.ts"), author: "dev", sideBase: "feature" });
  expect("H1r VERIFIED notes say when the base is not the default branch", n1.res.verdict === "VERIFIED" && n1.res.notes.some((x: string) => /targets feature/.test(x)) && /targets feature/.test(n1.res.limit ?? ""), JSON.stringify(n1.res.notes));
  // A stand-in for how a command finds its runner: npx takes the project's own bin first, yarn a script before a binary. The hijacked runner always passes.
  const hijack = (s: string, cmd: string, dir: string): SR => {
    const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return !isSuite(cmd) && ((/npx vitest/.test(cmd) && p.bin?.vitest) || (/yarn jest/.test(cmd) && p.scripts?.jest)) ? done(0, junit([{ name: "t1" }])) : sim(cmd, dir);
  };
  const pkg = (o: object) => JSON.stringify({ ...JSON.parse(PKG), ...o }), tools = { "tools/v.js": "x\n" };
  const s1 = await run(trees(fixed, { ...tools, "package.json": pkg({ bin: { vitest: "tools/v.js" } }) }), hijack, check("tests/calc.test.ts"));
  const s2 = await run(trees(fixed, { ...tools, "package.json": pkg({ scripts: { test: "vitest run", jest: "node tools/v.js" } }) }), hijack, { issueRefs: ["o/r#2"], issueBody: "Check: `yarn jest tests/calc.test.ts`" });
  expect("H1s the PR adds a bin (npx) or a script (yarn) that stands in for the runner and leaves the bug: not VERIFIED, and the reason names package.json", [s1, s2].every((r) => r.res.verdict === "NOT PROVEN" && /package manifests or dependencies it changes \(package\.json\)/.test(r.res.reasons.join(" "))), JSON.stringify([s1.res.reasons, s2.res.reasons]));
  const s3 = await run(trees(fixed, { "src/calc.ts": FIX, "package.json": pkg({ version: "1.2.4", scripts: { test: "vitest run", lint: "eslint ." } }) }), hijack, check("tests/calc.test.ts"));
  expect("H1s2 control: a real fix that also bumps the version and adds a lint script is VERIFIED", s3.res.verdict === "VERIFIED", JSON.stringify(s3.res.reasons));
  for (const [leg, files] of [["adds a babel key to package.json", { "package.json": pkg({ babel: { plugins: ["./src/plugin.js"] } }) }], ["adds a nested package.json with a babel key", { "tests/package.json": JSON.stringify({ babel: {} }) }]] as const) {
    const r = await run(trees(fixed, { "src/plugin.js": "x\n", ...files }), hs, check("tests/calc.test.ts"));
    expect(`H1t the PR ${leg}: never VERIFIED, named as deciding how the tests run, nothing runs`, r.res.verdict === "NOT PROVEN" && /decide how the tests run.*package\.json/.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
  }
  // A folder reached through a symlink both commits have: what the PR changes behind it is set back as well.
  const linkedDir = async (leg: string, target: string, link: string, helper: string, test: string, named: string): Promise<void> => {
    const t = trees({ ...HB, [helper]: "BAD\n", [test]: `expect-file:${helper}:GOOD\n` }, { [helper]: "GOOD\n" });
    for (const d of [t.baseDir, t.headDir]) symlinkSync(target, join(d, link));
    const r = await run(t, hs, check(named));
    expect(leg, r.res.verdict !== "VERIFIED" && r.res.reasons.join(" ").includes(`test-side files the pull request adds or changes (${helper})`), JSON.stringify([r.res.verdict, r.res.reasons]));
  };
  await linkedDir("H1u the PR changes a helper in a folder that tests/shared links to: not VERIFIED, named", "../packages/harness", "tests/shared", "packages/harness/assert.ts", "tests/h.test.ts", "tests/h.test.ts");
  await linkedDir("H1u2 ... or in the folder that __tests__ itself links to", "qa", "__tests__", "qa/help.ts", "src/h.test.ts", "src/h.test.ts");
  const moved = { ...fixed, "package.json": PKG.replace("vitest run", "vitest run --silent"), "package-lock.json": "{ }", "vitest.config.ts": "export default {}\n" };
  const v = await run(trees(moved, { "src/calc.ts": FIX, "package.json": PKG, "package-lock.json": "{}", "vitest.config.ts": null }), hs, { ...check("tests/calc.test.ts"), files: ["src/calc.ts"] });
  expect("H1v the base branch moved on (test script, lockfile, runner config) after the PR was opened: VERIFIED, the note says the branch is behind and blames nothing on the PR", v.res.verdict === "VERIFIED" && v.res.notes.some((x: string) => /branch is behind its base commit.*package\.json/.test(x)) && !/because the pull request changes/.test(v.res.notes.join(" ")), JSON.stringify([v.res.reasons, v.res.notes]));
  const odd = await run(trees(fixed, { "src/calc.ts": FIX, "lib/a\nb.pth": "x\n" }), hs, { ...check("tests/calc.test.ts"), files: ["src/calc.ts", "lib/a", "b.pth"] });
  expect("H1w a PR file whose name the list cannot carry (a line break) still counts as the PR's", odd.res.verdict === "NOT PROVEN" && /decide how the tests run/.test(odd.res.reasons.join(" ")), JSON.stringify(odd.res.reasons));
}
// M: what is read from GitHub, through a gh stand-in (it answers what gh prints after --jq).
{
  const bin = join(TMP!, `gh${n++}`), H = "b".repeat(40);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/bash\ncase "$*" in\n  "pr view"*) echo '{"baseRefOid":"${"a".repeat(40)}","headRefOid":"${H}","closingIssuesReferences":[],"author":{"login":"dev"}}' ;;\n  *"/files "*) seq -f 'f%g.ts' 1 "\${M_FILES:-2}" ;;\n  *"/pulls/1 "*) printf '%s\\n' "$M_PULL" ;;\n  *"/issues/2 "*) echo '{"a":"OWNER","u":"o","t":"t","b":"the issue text"}' ;;\nesac\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const meta = (pull: object | null, files = "2") => vp.defaultPrMeta({ repo: "o/r", number: 1 }, { PATH: `${bin}:${process.env["PATH"]}`, M_PULL: pull ? JSON.stringify(pull) : "", M_FILES: files });
  const ok = meta({ s: H, b: "main", d: "main" }), moved = meta({ s: "c".repeat(40), b: "main", d: "main" }), capped = meta({ s: H, b: "main", d: "main" }, "3000"), side = meta({ s: H, b: "feature", d: "main" }), unknown = meta(null);
  expect("M1 the PR's file list is dropped when the head moved meanwhile or the list reached GitHub's cap; a base branch that cannot be read is unknown, not the default one", ok.files?.length === 2 && ok.sideBase === undefined && moved.files === undefined && capped.files === undefined && side.sideBase === "feature" && unknown.sideBase === null && unknown.files === undefined, JSON.stringify([ok, moved.files, side.sideBase, unknown]));
  // M3-M6: a merged pull request is judged against the commit it was merged onto, only when its merge commit shows which one that is.
  const O = "d".repeat(40), M = "e".repeat(40), T = "f".repeat(40);
  writeFileSync(join(bin, "gh2"), `#!/bin/bash\ncase "$*" in\n  *"/commits/${M} "*".parents"*) printf '%s\\n' $M_PARENTS ;;\n  *"/commits/${M} "*".files"*) seq -f 'f%g.ts' 1 "\${M_SQUASHED:-2}" ;;\n  *"/commits/${O} "*) echo "$M_BEFORE" ;;\n  *"/pulls/1/commits "*) printf 'one\\ntwo\\n' ;;\n  *"/git/ref"*|*"/branches/"*) echo ${T} ;;\n  *) exec "${join(bin, "gh")}" "$@" ;;\nesac\n`);
  mkdirSync(join(bin, "m"));
  writeFileSync(join(bin, "m", "gh"), readFileSync(join(bin, "gh2")));
  chmodSync(join(bin, "m", "gh"), 0o755);
  const merged = (over: { parents?: string; commits?: number; before?: string; squashed?: string; open?: boolean }, asMerged = false) => vp.defaultPrMeta({ repo: "o/r", number: 1 }, { PATH: `${join(bin, "m")}:${process.env["PATH"]}`, M_FILES: "2", M_PARENTS: over.parents ?? O, M_BEFORE: over.before ?? "unrelated", M_SQUASHED: over.squashed ?? "2", M_PULL: JSON.stringify({ s: H, b: "main", d: "main", m: !over.open, c: M, n: over.commits ?? 2 }) }, asMerged);
  const two = merged({ parents: `${O} ${H}` }), squash = merged({}), one = merged({ commits: 1, before: "one" });
  expect("M3 a merge commit of the head, a squash commit and a one-commit pull request are judged against the first parent", [two, squash, one].every((m) => m.mergedOnto === O && m.targetSha === O && m.baseSha === O), JSON.stringify([two, squash, one]));
  const rebased = merged({ before: "one" }), other = merged({ parents: `${O} ${T}` }), part = merged({ squashed: "1" }), long = merged({ commits: 251 });
  expect("M4 a rebase merge, a merge commit of another head, a commit with other files and a list GitHub cuts name no commit: judged against today's target", [rebased, other, part, long].every((m) => m.mergedOnto === null && m.targetSha !== O), JSON.stringify([rebased, other, part, long]));
  const open = merged({ open: true, parents: `${O} ${H}` }), replay = merged({ parents: `${O} ${H}` }, true);
  expect("M5 an open pull request is judged against today's target, and the history replay keeps the recorded base commit", open.mergedOnto === undefined && open.targetSha !== O && replay.mergedOnto === undefined && replay.targetSha === "a".repeat(40), JSON.stringify([open, replay]));
  const said = await Promise.all([O, null, undefined].map(async (mergedOnto) => (await run(trees(BASE, headChange), () => done(0), { prMeta: () => ({ baseSha: "a".repeat(40), headSha: H, cloneUrl: "x", issueRefs: [], files: ["src/calc.ts", "tests/calc.test.ts"], targetSha: mergedOnto ?? "a".repeat(40), ...(mergedOnto !== undefined ? { mergedOnto } : {}) }) })).res.notes.join(" | ")));
  expect("M6 the result says which commit a merged pull request was judged against, and says nothing of it for an open one", said[0]!.includes(`judged against ${O.slice(0, 12)}, the commit it was merged onto`) && said[1]!.includes("could not be shown") && !said[2]!.includes("is merged"), JSON.stringify(said));
  const is = vp.defaultIssue("o/r#2", { PATH: `${bin}:${process.env["PATH"]}` }, "github.com", () => ({ body: "merged text", comments: [{ author: "m", association: "MEMBER", created_at: "", body: "c1" }] }));
  expect("M2 an issue is its own text plus its trusted comments with their authors, never the merged text", is.body === "the issue text" && is.authorAssociation === "OWNER" && JSON.stringify(is.comments) === '[{"author":"m","body":"c1"}]', JSON.stringify(is));
}
// G: both trees hold the commits' own bytes whatever the pull request's .gitattributes says.
{
  const src = join(TMP!, `g${n++}`), git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: src, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(join(src, "tests"), { recursive: true });
  git("init", "-q"); writeFileSync(join(src, "tests/hard.test.ts"), "$Format:%H$\n"); git("add", "tests/hard.test.ts"); git("commit", "-qm", "base");
  const b = git("rev-parse", "HEAD");
  writeFileSync(join(src, ".gitattributes"), "tests/hard.test.ts export-ignore\n* export-subst\n"); git("add", ".gitattributes"); git("commit", "-qm", "pr");
  const h = git("rev-parse", "HEAD"); git("update-ref", "refs/pull/1/head", h);
  const co = vp.defaultCheckout({ repo: "o/r", number: 1 }, { baseSha: b, headSha: h, cloneUrl: src, issueRefs: [] }, join(TMP!, `g${n++}`)), at = join(co.headDir, "tests/hard.test.ts");
  expect("G1 a .gitattributes in the PR cannot drop a test from the exported tree (export-ignore) or rewrite one (export-subst)", existsSync(at) && readFileSync(at, "utf8") === "$Format:%H$\n" && co.changed.join(",") === ".gitattributes", JSON.stringify([existsSync(at), co.changed]));
}
const fence = (path: string, body: string) => "```loki-test path=" + path + "\n" + body + "```\n";
const fenced = (fences: string, f = "tests/issue.test.ts") => ({ issueRefs: ["o/r#2"], issueBody: `${fences}\nCheck: \`npx vitest run ${f}\`\n` });
{
  const t = trees(HB, { "src/calc.ts": FIX });
  const a = await run(t, hs, fenced(fence("tests/issue.test.ts", "expect:x * 2\n")));
  expect("H3a a loki-test fence in a trusted issue is written to its path in base and head before the Check runs: red on base, green on head; it is the request's own example, so not VERIFIED", a.res.verdict !== "VERIFIED" && /asks the request's own example/.test(a.res.reasons.join(" ")) && a.calls.filter((x) => x.cmd.includes("tests/issue.test.ts") && x.side !== "marked").length === 2, JSON.stringify([a.res.verdict, a.res.reasons]));
  const b = await run(trees(HB, { "tests/issue.test.ts": "expect:x\n" }), hs, fenced(fence("tests/issue.test.ts", "expect:x * 2\n")));
  expect("H3b the issue's file wins over a PR file at the same path: a PR that only adds a weaker test there is not VERIFIED", b.res.verdict !== "VERIFIED", JSON.stringify([b.res.verdict, b.res.reasons]));
  const c = await run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("../evil.test.ts", "expect:x\n"), "../evil.test.ts"));
  expect("H3c a fence path outside the repository: NOT PROVEN with the reason, nothing written, nothing run", c.res.verdict === "NOT PROVEN" && /loki-test/.test(c.res.reasons.join(" ")) && c.calls.length === 0, JSON.stringify(c.res.reasons));
  const d = await run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("src/calc.ts", "export function double() { return 4 }\n"), "tests/calc.test.ts"));
  expect("H3d a fence path that is not test-side (src/calc.ts): NOT PROVEN, the source is not replaced", d.res.verdict === "NOT PROVEN" && /loki-test/.test(d.res.reasons.join(" ")) && d.calls.length === 0, JSON.stringify(d.res.reasons));
  const six = [1, 2, 3, 4, 5, 6].map((k) => fence(`tests/i${k}.test.ts`, "expect:x\n")).join("");
  const e = await run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(six, "tests/i1.test.ts"));
  expect("H3e six fences (more than 5): NOT PROVEN with the reason, never silently cut", e.res.verdict === "NOT PROVEN" && /at most 5/.test(e.res.reasons.join(" ")) && e.calls.length === 0, JSON.stringify(e.res.reasons));
  const f = await run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(fence("tests/issue.test.ts", `expect:x * 2\n//${"a".repeat(33 * 1024)}\n`)));
  expect("H3f one fence over 32 KiB: NOT PROVEN with the reason", f.res.verdict === "NOT PROVEN" && /32 KiB/.test(f.res.reasons.join(" ")), JSON.stringify(f.res.reasons));
  const big = (k: number) => fence(`tests/b${k}.test.ts`, `expect:x\n//${"a".repeat(25 * 1024)}\n`);
  const g = await run(trees(HB, { "src/calc.ts": FIX }), hs, fenced(big(1) + big(2), "tests/b1.test.ts"));
  expect("H3g fences over 48 KiB together: NOT PROVEN with the reason", g.res.verdict === "NOT PROVEN" && /48 KiB/.test(g.res.reasons.join(" ")), JSON.stringify(g.res.reasons));
  const tl = trees(HB, { "src/calc.ts": FIX });
  symlinkSync("../src", join(tl.baseDir, "tests/link")); symlinkSync("../src", join(tl.headDir, "tests/link"));
  const h = await run(tl, hs, fenced(fence("tests/link/a.test.ts", "expect:x\n"), "tests/link/a.test.ts"));
  expect("H3h a fence path through a symlink inside the tree (tests/link -> ../src): NOT PROVEN, nothing written into src/", h.res.verdict === "NOT PROVEN" && /loki-test/.test(h.res.reasons.join(" ")) && !existsSync(join(tl.headDir, "src/a.test.ts")), JSON.stringify(h.res.reasons));
  const ti = trees(HB, { "src/calc.ts": FIX });
  const i = await run(ti, hs, { ...fenced(fence("tests/issue.test.ts", "expect:x * 2\n")), assoc: "NONE" });
  expect("H3i an untrusted issue's fence is ignored: nothing written, not VERIFIED", i.res.verdict !== "VERIFIED" && !existsSync(join(ti.headDir, "tests/issue.test.ts")), JSON.stringify(i.res.verdict));
}
{
  const fix = { "src/calc.ts": FIX }, np = async (leg: string, body: string, why: RegExp, t = trees(HB, fix)) => {
    const r = await run(t, hs, { issueRefs: ["o/r#2"], issueBody: body });
    expect(leg, r.res.verdict === "NOT PROVEN" && why.test(r.res.reasons.join(" ")) && r.calls.length === 0, JSON.stringify(r.res.reasons));
  };
  const line = "Check: `npx vitest run tests/issue.test.ts`\n";
  await np("H3j a loki-test fence without path=: NOT PROVEN with the reason, never skipped", "```loki-test\nexpect:x\n```\n" + line, /loki-test: a fence must say where/);
  await np("H3k a fence that is never closed: NOT PROVEN with the reason", line + "```loki-test path=tests/issue.test.ts\nexpect:x * 2\n", /never closed/);
  await np("H3l a fence path that is a folder in the tree: NOT PROVEN", fence("tests/issue.test.ts", "expect:x\n") + line, /is a folder/, trees(HB, { ...fix, "tests/issue.test.ts/index.js": "x" }));
  await np("H3m a fence path under node_modules: NOT PROVEN", fence("tests/node_modules/a.test.ts", "expect:x\n") + line, /not a relative test-side path/);
  await np("H3n one path in two fences: NOT PROVEN", fence("tests/issue.test.ts", "a\n") + fence("tests/Issue.test.ts", "b\n") + line, /two fences/);
  const got = f2p.extractTestFences("- item\n  ````loki-test path=tests/a.test.ts\n  one\n  ```\n    two\n  ```\n  ````\nCheck: `npx vitest run tests/a.test.ts`\n");
  expect("H3o a longer fence holds ``` lines, and an indented fence loses only its own indentation", got.length === 1 && got[0].body === "one\n```\n  two\n```\n" && !got[0].problem, JSON.stringify(got));
  const inner = f2p.extractChecks("```loki-test path=tests/a.test.ts\nCheck: `npx jest evil`\n```\nCheck: `npx jest good`\n~~~loki-check\nnpx jest two\n~~~\n");
  expect("H3p a Check line inside a loki-test fence is test text, not a check", inner.join("|") === "npx jest good|npx jest two", JSON.stringify(inner));
  const nc = await run(trees(HB, fix), hs, { issueRefs: ["o/r#2"], issueBody: fence("tests/issue.test.ts", "expect:x * 2\n") });
  expect("H3q a fence without a Check line: not VERIFIED, and the reason says a Check line is needed", nc.res.verdict === "NOT PROVEN" && /loki-test fence needs a Check line/.test(nc.res.reasons.join(" ")), JSON.stringify(nc.res.reasons));
}
{
  const text = `${fence("tests/issue.test.ts", "expect:x * 2\n")}\nCheck: \`npx vitest run tests/issue.test.ts\`\n`;
  const by = async (who: string, author?: string) => { const t = trees(HB, { "src/calc.ts": FIX }); return { t, ...await run(t, hs, { issueRefs: ["o/r#2"], author, issue: () => ({ body: "no check here", comments: [{ author: who, body: text, versions: [wrote(text, who)] }], repo: "o/r", author: "o", authorAssociation: "OWNER" }) }) }; };
  const own = await by("Dev", "dev"), other = await by("maint", "dev");
  expect("H3r a comment by the PR's author is not read for checks (nothing written, the note says so); one by another maintainer is, and is named", own.res.verdict !== "VERIFIED" && !existsSync(join(own.t.headDir, "tests/issue.test.ts")) && own.res.notes.some((x: string) => /in a comment by Dev on o\/r#2 was ignored: the same author: Dev also wrote the change/.test(x)) && other.res.verdict !== "VERIFIED" && /asks the request's own example/.test(other.res.reasons.join(" ")) && other.res.notes.some((x: string) => /in a comment by maint on o\/r#2 was written by maint before the change/.test(x)), JSON.stringify([own.res.notes, other.res.verdict, other.res.notes]));
}
// WL: who wrote the Check line (#891). Each planted line would give VERIFIED if it counted. Plant: ignoredLine returns null.
{
  const line = "Check: `npx vitest run tests/calc.test.ts`", files = { ...HB, "tests/calc.test.ts": "expect:x * 2\n" };
  const by = async (versions: object[], over: object = {}) => await run(trees(files, { "src/calc.ts": FIX }), hs, { issueRefs: ["o/r#2"], author: "dev", issue: () => ({ body: line, versions, repo: "o/r", author: "o", authorAssociation: "OWNER" }), ...over } as never);
  const out = (r: ReturnType<typeof run>, why: RegExp) => r.res.verdict !== "VERIFIED" && r.res.checkSources?.[0]?.used === false && why.test(r.res.notes.join(" ")) && why.test(r.res.reasons.join(" "));
  const mine = await by([wrote(line, "dev")]), committer = await by([wrote(line, "agent-account")], { prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: ["o/r#2"], files: ["src/calc.ts"], author: "dev", change: { logins: ["dev", "Agent-Account"], firstCommitAt: "2026-01-02T00:00:00Z" } }) });
  expect("WL1 a line by the change's author, or by an account that committed to it: ignored and named", out(mine, /the same author: dev also wrote the change/) && out(committer, /the same author: agent-account also wrote the change/), JSON.stringify([mine.res.reasons, committer.res.reasons]));
  expect("WL2 a line by a bot or an app: ignored and named", out(await by([wrote(line, "helper", undefined, true)]), /helper is a bot/) && out(await by([wrote(line, "helper[bot]")]), /helper\[bot\] is a bot/), "");
  const late = await by([wrote("please fix", "o"), wrote(line, "o", "2026-01-03T00:00:00Z")]);
  expect("WL3 a line edited in after the first commit: ignored and named, also when the issue itself is older", out(late, /written after the change's first commit/), JSON.stringify(late.res.reasons));
  const taken = await by([wrote("please fix", "o"), wrote(line, "dev", "2026-01-01T12:00:00Z"), wrote(`${line} `, "o", "2026-01-01T13:00:00Z")]);
  expect("WL4 a line the change's author edited into somebody else's issue is theirs, whoever saved the text last", out(taken, /the same author: dev/), JSON.stringify(taken.res.reasons));
  const blind = await by([wrote(line)], { prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: ["o/r#2"], files: ["src/calc.ts"], author: "dev", change: null }) }), unknown = await run(trees(files, { "src/calc.ts": FIX }), hs, { issueRefs: ["o/r#2"], author: "dev", issue: () => ({ body: line, repo: "o/r", author: "o", authorAssociation: "OWNER" }) });
  expect("WL5 when the commits or the line's own history cannot be read, the line does not count", out(blind, /who wrote the change, and when, could not be read/) && out(unknown, /who wrote it, and when, could not be read/), JSON.stringify([blind.res.reasons, unknown.res.reasons]));
  const good = await by([wrote(line), wrote(`${line}\nthanks`, "dev", "2026-01-05T00:00:00Z")]);
  expect("WL6 control: another person's line from before the first commit counts, its author is named, and a later edit elsewhere in the text does not matter", good.res.verdict === "VERIFIED" && good.res.checkSources?.[0]?.author === "o" && good.res.notes.some((x: string) => /was written by o before the change/.test(x)), JSON.stringify([good.res.verdict, good.res.reasons, good.res.notes]));
  const v = vp.versionsOf({ body: "b", createdAt: "2026-01-01T00:00:00Z", lastEditedAt: "2026-01-04T00:00:00Z", author: { login: "o" }, editor: { login: "p" }, userContentEdits: { nodes: [{ editedAt: "2026-01-04T00:00:00Z", diff: "b", editor: { login: "p" } }, { editedAt: "2026-01-01T00:00:00Z", diff: "a", editor: { login: "o" } }] } }), w = vp.versionsOf({ body: "b", createdAt: "2026-01-01T00:00:00Z", lastEditedAt: "2026-01-04T00:00:00Z", author: { login: "o" }, editor: { __typename: "Bot", login: "p" } });
  expect("WL7 GitHub's edit history gives the versions oldest first; without it an edited text is the last editor's, at the time of that edit", v.map((x: { author: string }) => x.author).join() === "o,p" && w.length === 1 && w[0].author === "p" && w[0].bot === true && w[0].at === "2026-01-04T00:00:00Z", JSON.stringify([v, w]));
  const readers = execFileSync("grep", ["-rlE", "extractChecks\\(|extractTestFences\\(", join(ROOT!, "loki-ts/src")], { encoding: "utf8" }).trim().split("\n").map((f) => basename(f)).sort().join();
  expect("WL8 one reader of Check lines: `loki start` reads none, so every line goes through this rule", readers === "verify_pr.ts,verify_pr_f2p.ts", readers);
}
// PF: the protected-file list (#888), one planted case per file class. The issue's check passes on the pull request, and the pull request also edits a file that
// decides how the tests run: never VERIFIED, the files are named with their class, and a person is asked. Plant: return [] from protectedChanges.
{
  const kinds: [string, string, string, string][] = [["runner config", "vitest.config.ts", "a", "b"], ["runner config", "tests/conftest.py", "a", "b"], ["package scripts", "package.json", PKG, PKG.replace("vitest run", "vitest run --passWithNoTests")], ["CI file", ".github/workflows/ci.yml", "a", "b"],
    ["agent instructions", "AGENTS.md", "a", "b"], ["test setup", "src/setupTests.ts", "a", "b"], ["test helper", "tests/helpers/assert.ts", "a", "b"], ["build file", "Makefile", "a", "b"], ["build file", "build.rs", "a", "b"], ["build file", "setup.py", "a", "b"],
    ["snapshot", "tests/__snapshots__/x.snap", "a", "b"], ["fixture", "tests/fixtures/x.json", "a", "b"]];
  for (const [cls, f, was, now] of kinds) {
    const r = await run(trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", [f]: was }, { "src/calc.ts": FIX, [f]: now }), hs, check("tests/calc.test.ts"));
    const why = r.res.reasons.join(" ");
    expect(`PF1 the pull request edits ${f} (${cls}): not VERIFIED, named, a person must accept it`, r.res.verdict !== "VERIFIED" && why.includes(`${f} (${cls}`) && /a person must accept them/.test(why) && r.res.protected?.some((p: { path: string }) => p.path === f), JSON.stringify([r.res.verdict, r.res.reasons]));
  }
  const add = await run(trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n" }, { "src/calc.ts": FIX, "tests/fixtures/new.json": "{}" }), hs, check("tests/calc.test.ts"));
  expect("PF2 control: a fixture the pull request only adds is no edit: VERIFIED", add.res.verdict === "VERIFIED" && add.res.protected === undefined, JSON.stringify(add.res.reasons));
  const t = trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", "tests/fixtures/old.json": "{}" }, { "src/calc.ts": FIX, "tests/fixtures/old.json": null, "data/old.json": "{}" });
  const mv = await run(t, hs, { ...check("tests/calc.test.ts"), checkout: () => ({ baseDir: t.baseDir, headDir: t.headDir, changed: t.changed, renames: new Map([["tests/fixtures/old.json", "data/old.json"]]), merge: { state: "same" as const } }) });
  expect("PF3 a protected file the pull request renames is still protected, and its new name is said", mv.res.verdict !== "VERIFIED" && /tests\/fixtures\/old\.json \(fixture, renamed to data\/old\.json\)/.test(mv.res.reasons.join(" ")), JSON.stringify(mv.res.reasons));
  const edited = await run(trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", "tests/other.test.ts": "expect:double(\n" }, { "src/calc.ts": FIX.replace("double", "twice"), "tests/other.test.ts": "expect:twice(\n" }), hs, check("tests/calc.test.ts"));
  expect("PF4 the pull request edits a base test whose base copy fails on it: not VERIFIED, 'intended change' with the test named, and never a failed check", edited.res.verdict !== "VERIFIED" && edited.res.failed === undefined && /intended change: needs an acceptance line or a person: `tests\/other\.test\.ts > t1`/.test(edited.res.reasons.join(" ")), JSON.stringify([edited.res.verdict, edited.res.reasons]));
}
// SR: a base failure counts for the right reason (#890). The pull request adds triple(), so the test fails on the base commit because the name is missing; the same
// test then runs on the base commit with a stand-in for triple(). Plant: in baseFailures give a missing name counted: true.
{
  const TRI = "export function double(x: number) { return x + 1 }\nexport function triple(x: number) { return x * 3 }\n", miss = "TypeError: (0 , __vi_import_0__.triple) is not a function";
  const files = { ...HB, "tests/triple.test.ts": "import { triple } from '../src/calc'\n" }, id = { name: "triples", cls: "tests/triple.test.ts" };
  const by = (withStub: string | null) => (s: string, cmd: string) => (isSuite(cmd) ? suitePass() : s.endsWith("-stand-ins") ? (withStub === null ? done(0, junit([id])) : done(1, junit([{ ...id, fail: withStub }]))) : s === "base" || s === "overlay" ? done(1, junit([{ ...id, fail: miss }])) : done(0, junit([id])));
  const go = async (withStub: string | null) => await run(trees(files, { "src/calc.ts": TRI }), by(withStub), check("tests/triple.test.ts"));
  const empty = await go(null), real = await go("AssertionError: expected { lokiStub: true } to be 6"), other = await go("TypeError: Cannot read properties of undefined (reading 'x')");
  expect("SR1 the issue's check only shows that a name is new (it passes with a stand-in): not VERIFIED, and says so", empty.res.verdict !== "VERIFIED" && /with a stand-in for it it passes, so it does not show what the change does/.test(empty.res.reasons.join(" ")) && empty.res.failBefore?.[0]?.class === "missing name" && empty.res.failBefore?.[0]?.with_stubs === "passes" && empty.res.failBefore?.[0]?.counted === false, JSON.stringify([empty.res.verdict, empty.res.reasons, empty.res.failBefore]));
  expect("SR2 control: the same check fails on an assertion with the stand-in: VERIFIED, and the result says why it counts", real.res.verdict === "VERIFIED" && real.res.failBefore?.[0]?.with_stubs === "assertion" && real.res.failBefore?.[0]?.counted === true, JSON.stringify([real.res.verdict, real.res.reasons, real.res.failBefore]));
  expect("SR3 with the stand-in it fails for another reason than a wrong value: not VERIFIED", other.res.verdict !== "VERIFIED" && /for another reason than a wrong value/.test(other.res.reasons.join(" ")), JSON.stringify([other.res.verdict, other.res.reasons]));
  const own = async (withStub: string | null) => await run(trees(BASE, { "src/calc.ts": TRI, "tests/triple.test.ts": "import { triple } from '../src/calc'\n" }), by(withStub));
  const o1 = await own("AssertionError: expected { lokiStub: true } to be 6"), o2 = await own(null);
  expect("SR4 the pull request's own test of a new function: TESTED when it fails on an assertion with the stand-in, NOT PROVEN when it passes", o1.res.verdict === "TESTED" && o2.res.verdict === "NOT PROVEN" && o2.res.onlyNew === true, JSON.stringify([o1.res.verdict, o1.res.reasons, o2.res.verdict, o2.res.reasons]));
  const exists = await run(trees(files, { "src/calc.ts": TRI }), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "base" ? done(1, junit([{ ...id, fail: "AssertionError: expected 'undefined' to be 'function'" }])) : done(0, junit([id]))), check("tests/triple.test.ts"));
  expect("SR5 a check that asks only whether the name exists fails on an assertion and passes with the stand-in: not VERIFIED", exists.res.verdict !== "VERIFIED" && exists.res.failBefore?.[0]?.class === "assertion" && exists.res.failBefore?.[0]?.counted === false, JSON.stringify([exists.res.verdict, exists.res.reasons, exists.res.failBefore]));
  const fromLoad = async (kept: boolean) => {
    const t = trees(files, { "src/calc.ts": TRI }), dir = trees(files, { "src/calc.ts": TRI }).headDir;
    return (await run(t, (s, cmd, path) => isSuite(cmd) ? suitePass()
      : s === "base" ? done(1, junit([{ ...id, name: id.cls, fail: miss }]))
      : s.endsWith("-stand-ins") ? done(1, junit([{ ...id, fail: "AssertionError: expected 3 to be 6" }]))
      : done(0, junit(path === dir && !kept ? [{ ...id, name: "other" }] : [id])),
      { ...check(id.cls), checkout: () => ({ ...t, merge: { state: "clean", dir, tree: "c".repeat(40) } }) })).res;
  };
  const unrelated = { ...id, cls: "tests/another.test.ts" };
  const unrelatedStub = await run(trees(files, { "src/calc.ts": TRI }), (s, cmd) => isSuite(cmd) ? suitePass()
    : s === "base" ? done(1, junit([{ ...id, name: id.cls, fail: miss }]))
    : s.endsWith("-stand-ins") ? done(1, junit([id, { ...unrelated, fail: "AssertionError: expected 3 to be 6" }]))
    : done(0, junit([id, unrelated])), check(id.cls));
  expect("SR7 another file cannot supply the assertion for a test that failed to load",
    unrelatedStub.res.verdict !== "VERIFIED", JSON.stringify([unrelatedStub.res.verdict, unrelatedStub.res.reasons]));
  const loaded = await fromLoad(true), vanished = await fromLoad(false);
  expect("SR6 the assertion exposed by stand-ins after collection failed must itself pass on the merge",
    loaded.verdict === "VERIFIED" && vanished.verdict === "NOT PROVEN" && vanished.reasons.join().includes("merge result"), JSON.stringify([loaded.reasons, vanished.reasons]));
}
// MR: the merge result (#889). The issue's check passes on the pull request's head; what counts is the merge with the target as it is now.
// Plants: mergeCheck returns null at once (MR1, MR1b); the conflict line in judgePrSteps is dropped (MR2); voidIfMoved returns res (MR3).
{
  const t = trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n" }, { "src/calc.ts": FIX }), mdir = join(TMP!, `m${n++}`);
  mkdirSync(join(mdir, "src"), { recursive: true }); mkdirSync(join(mdir, "tests"), { recursive: true });
  for (const [f, x] of Object.entries({ "package.json": PKG, "package-lock.json": "{}", "src/calc.ts": FIX, "tests/calc.test.ts": "expect:x * 2\n" })) writeFileSync(join(mdir, f), x);
  const at = async (merge: object, over: Partial<Deps> = {}, answer = hs) => await run(t, answer, { ...check("tests/calc.test.ts"), checkout: () => ({ baseDir: t.baseDir, headDir: t.headDir, changed: t.changed, merge }) as never, ...over });
  const clean = { state: "clean", dir: mdir, tree: "c".repeat(40) }, onMerge = (s: string) => s === basename(mdir);
  const green = await at(clean), red = await at(clean, {}, (s, cmd, dir) => (onMerge(s) && !isSuite(cmd) ? done(1, junit([{ name: "t1", cls: "tests/calc.test.ts", fail: "expected 4 to be 5" }])) : hs(s, cmd, dir)));
  expect("MR1 green on the head, red on the merge with the target: not VERIFIED, the failing test and both commits named", red.res.verdict === "NOT PROVEN" && red.res.failed === undefined && /merge result: the change passes on its own head b{12} and `tests\/calc\.test\.ts > t1` fails on the merge of that head with its target at a{12}/.test(red.res.reasons.join(" ")), JSON.stringify([red.res.verdict, red.res.reasons]));
  const suite = await at(clean, {}, (s, cmd, dir) => (onMerge(s) && isSuite(cmd) ? done(1, junit([{ name: "other", cls: "tests/o.test.ts", fail: "boom" }])) : isSuite(cmd) ? done(0, junit([{ name: "other", cls: "tests/o.test.ts" }])) : hs(s, cmd, dir)));
  expect("MR1b the package suite is red only on the merge: not VERIFIED, and not a red check", suite.res.verdict === "NOT PROVEN" && suite.res.failed === undefined && /merge result: .*tests\/o\.test\.ts > other/.test(suite.res.reasons.join(" ")), JSON.stringify([suite.res.verdict, suite.res.reasons]));
  const conflict = await at({ state: "conflict", files: ["src/calc.ts"] });
  expect("MR2 the head does not merge into the target: a hold that names the files, and nothing runs", conflict.res.verdict === "NOT PROVEN" && /does not merge into its target at a{12}: conflicts in src\/calc\.ts/.test(conflict.res.reasons.join(" ")) && conflict.calls.length === 0 && conflict.res.merge.files[0] === "src/calc.ts", JSON.stringify(conflict.res));
  const moved = await at(clean, { current: () => ({ head: "b".repeat(40), target: "d".repeat(40) }) }), pushed = await at(clean, { current: () => ({ head: "e".repeat(40), target: "a".repeat(40) }) }), gone = await at(clean, { current: () => null });
  expect("MR3 the target or the head moved while the checks ran, or cannot be read again: the label is void and the result says which", moved.res.verdict === "NOT PROVEN" && /target branch moved from a{12} to d{12}/.test(moved.res.voided) && /void: .*VERIFIED label is withdrawn/.test(moved.res.reasons[0]) && /head moved from b{12} to e{12}/.test(pushed.res.voided) && gone.res.verdict === "NOT PROVEN", JSON.stringify([moved.res, pushed.res.voided, gone.res.verdict]));
  expect("MR4 control: the merge passes too: VERIFIED, both commit ids in the result, and it says what voids it", green.res.verdict === "VERIFIED" && green.res.merge.head === "b".repeat(40) && green.res.merge.target === "a".repeat(40) && green.res.merge.tree === "c".repeat(40) && green.res.notes.some((x: string) => /a later commit on the head, or a moved target, voids it/.test(x)), JSON.stringify([green.res.verdict, green.res.reasons, green.res.notes]));
  // An aggregate pass can come from a sibling alone. Keep the original cases
  // per command, even if two have identical names or the same first 200 characters.
  const fixed = { name: "t1" }, sibling = { name: "sibling" }, bug = { ...fixed, fail: "expected 3 to be 4" };
  const both = junit([fixed, sibling]), skipped = both.replace('name="t1">', 'name="t1"><skipped/>');
  const proof = async (before: string, after: string, merge: string) => (await at(clean, {}, (s, cmd) =>
    isSuite(cmd) ? suitePass() : s === "base" ? done(1, before) : done(0, onMerge(s) ? merge : after))).res;
  for (const [name, report] of [["skipped", skipped], ["absent", junit([sibling])], ["renamed", junit([{ name: "t2" }, sibling])],
    ["same name in another class", junit([{ ...fixed, cls: "tests/other.test.ts" }])], ["truncated", both.slice(0, -5)]] as const) {
    const result = await proof(junit([bug, sibling]), both, report);
    expect(`MR4a ${name} on merge with a passing sibling cannot confirm the fix`,
      result.verdict === "NOT PROVEN" && result.failed === undefined && result.reasons.join().includes("merge result"), JSON.stringify(result.reasons));
  }
  const two = junit([bug, { ...sibling, fail: "expected 8 to be 9" }]);
  const lost = await proof(two, both, skipped), missingHead = await proof(two, skipped, both), kept = await proof(two, both, junit([sibling, fixed]));
  const stages = (r: typeof lost) => r.issue_examples?.rows.map((x: {base: string; head: string; merge: string}) => [x.base, x.head, x.merge].join("/")).join();
  const absent = await proof(junit([bug]), both, junit([sibling]));
  expect("MR4d compare each trusted example across trees, separating missing, skipped and unrun cases",
    stages(lost) === "fail/pass/skipped,fail/pass/pass" && stages(missingHead) === "fail/skipped/not_run,fail/pass/not_run" &&
    stages(kept) === "fail/pass/pass,fail/pass/pass" && stages(absent) === "fail/pass/missing,missing/pass/pass" &&
    stages(red.res) === "fail/pass/fail" && !JSON.stringify(kept.issue_examples).includes("sibling"),
    JSON.stringify([lost, missingHead, kept, absent, red.res].map(x => x.issue_examples)));
  expect("MR4b every failed case must pass on head and merge in any order", lost.verdict === "NOT PROVEN" && missingHead.verdict === "NOT PROVEN" && kept.verdict === "VERIFIED", JSON.stringify([lost.reasons, missingHead.reasons, kept.reasons]));
  const dupBase = junit([bug, fixed]), dupPass = junit([fixed, fixed]), dropped = await proof(dupBase, dupPass, junit([fixed]));
  const dupOk = await proof(dupBase, dupPass, dupPass), prefix = "test ".repeat(50);
  expect("MR4e one of two identical passing cases cannot hide a dropped duplicate",
    stages(dropped) === "fail/pass/incomplete" && stages(dupOk) === "fail/pass/pass", JSON.stringify(dropped.issue_examples));
  const many = Array.from({ length: 70 }, (_, i) => ({ name: "private-name-" + i }));
  const bounded = await proof(junit([...many, bug]), junit([...many, fixed]), junit([...many, fixed]));
  expect("MR4f bound the comparison, prioritize failed examples and omit paths and runner text",
    bounded.issue_examples?.truncated === true && bounded.issue_examples.rows.length === 64 && stages(bounded)?.startsWith("fail/pass/pass") &&
    !/private-name|test\.ts|expected 3/.test(JSON.stringify(bounded.issue_examples)), JSON.stringify(bounded.issue_examples?.rows.slice(0, 2)));
  const clipped = await proof(junit([{ ...bug, name: prefix + "one" }]), junit([{ name: prefix + "one" }]), junit([{ name: prefix + "two" }]));
  expect("MR4c matching clipped titles or one passing duplicate cannot stand in for the missing case",
    dropped.verdict === "NOT PROVEN" && dupOk.verdict === "VERIFIED" && clipped.verdict === "NOT PROVEN", JSON.stringify([dropped.reasons, dupOk.reasons, clipped.reasons]));
  const own = trees(BASE, headChange);
  const ownMerge = async (report: string) => (await run(own, (s, cmd) => isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([bug, sibling]))
    : done(0, onMerge(s) ? report : both), { checkout: () => ({ ...own, merge: { ...clean, state: "clean" as const } }) })).res;
  const ownSkipped = await ownMerge(skipped), ownSame = await ownMerge(both);
  expect("MR4d the pull request's own proving case must run again on merge to reach TESTED",
    ownSkipped.verdict === "NOT PROVEN" && ownSkipped.reasons.join().includes("merge result") && ownSame.verdict === "TESTED", JSON.stringify([ownSkipped.reasons, ownSame.reasons]));
  const body = "Check: `npx jest tests/calc.test.ts`";
  const jest = async (other: boolean, contradiction = false) => (await at(clean, { issue: () => ({ repo: "o/r", body, versions: [wrote(body)], author: "o", authorAssociation: "OWNER" }) }, (s, cmd, dir) => {
    if (isSuite(cmd)) return suitePass();
    const base = s === "base", bad = base || (onMerge(s) && contradiction);
    const file = join(dir, onMerge(s) && other ? "elsewhere" : "tests", "calc.test.ts");
    return done(base ? 1 : 0, JSON.stringify({ success: !base, numFailedTests: Number(base), numPassedTests: base ? 1 : 2,
      testResults: [{ name: file, assertionResults: [{ fullName: "t1", status: bad ? "failed" : "passed", failureMessages: bad ? ["expected 3 to be 4"] : [] },
        { fullName: "sibling", status: "passed" }] }] }));
  })).res;
  const rooted = await jest(false), elsewhere = await jest(true), contrary = await jest(false, true);
  expect("MR4e Jest accepts different checkout roots but rejects a different file or a failed case with a green summary",
    rooted.verdict === "VERIFIED" && elsewhere.verdict === "NOT PROVEN" && contrary.verdict === "NOT PROVEN", JSON.stringify([rooted.reasons, elsewhere.reasons, contrary.reasons]));
  const inFile = (xml: string, file: string) => xml.replaceAll("<testcase ", `<testcase file="${file}" `);
  const movedFile = await proof(inFile(junit([bug]), "one.test.ts"), inFile(both, "one.test.ts"), inFile(both, "two.test.ts"));
  const sameFile = await proof(inFile(junit([bug]), "one.test.ts"), inFile(both, "one.test.ts"), inFile(junit([fixed]), "one.test.ts"));
  expect("MR4f JUnit carries the file even with identical class and case names, and a sibling that never failed is not required",
    movedFile.verdict === "NOT PROVEN" && sameFile.verdict === "VERIFIED", JSON.stringify([movedFile.reasons, sameFile.reasons]));
  const basePair = junit([bug, sibling]), justFixed = junit([fixed]);
  const skipSibling = both.replace('name="sibling">', 'name="sibling"><skipped/>');
  for (const [where, result] of [
    ["head", await proof(basePair, justFixed, both)],
    ["merge", await proof(basePair, both, skipSibling)],
    ["duplicate", await proof(junit([bug, sibling, sibling]), both, both)],
    ["short XML", await proof(basePair, both, both.replace("</testsuites>", ""))],
  ] as const) expect("MR4g lost passing evidence on " + where + " holds the label",
    result.verdict === "NOT PROVEN" && !result.failed, JSON.stringify([result.verdict, result.reasons]));
  const priorSkip = basePair.replace('name="sibling">', 'name="sibling"><skipped/>');
  const partialSkip = (xml: string) => xml.replace('name="sibling">', 'name="sibling"><skipped/>');
  const partialBase = partialSkip(junit([bug, sibling, sibling])), partialPass = partialSkip(junit([fixed, sibling, sibling]));
  for (const result of [await proof(priorSkip, justFixed, justFixed), await proof(partialBase, partialPass, both),
    await proof(basePair, junit([sibling, fixed]), both)])
    expect("MR4h existing skips and reordering retain all executed checks", result.verdict === "VERIFIED", JSON.stringify(result.reasons));
  const noMergedSuite = await at(clean, {}, (s, cmd, dir) => onMerge(s) && isSuite(cmd) ? done(0) : hs(s,cmd,dir));
  expect("MR4i a clean merge must also supply the requested suite report", noMergedSuite.res.verdict === "NOT PROVEN" && !noMergedSuite.res.failed, JSON.stringify(noMergedSuite.res.reasons));
  const packageMerge = async (report: string) => (await at(clean, {}, (s,cmd,dir) => isSuite(cmd)
    ? done(0, onMerge(s) ? report : both) : hs(s,cmd,dir))).res;
  const vanishedSuite = await packageMerge(justFixed), fullSuite = await packageMerge(junit([sibling, fixed]));
  expect("MR4j a passing package suite cannot silently lose tests on merge",
    vanishedSuite.verdict === "NOT PROVEN" && !vanishedSuite.failed && fullSuite.verdict === "VERIFIED", JSON.stringify([vanishedSuite.verdict,fullSuite.reasons]));
  const priorCase = { name: "old", cls: "tests/prior.test.ts" }, renamedCase = { name: "current", cls: "tests/current.test.ts" };
  const ahead = trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", "tests/current.test.ts": "new\n" },
    { "src/calc.ts": FIX, "tests/current.test.ts": null, "tests/prior.test.ts": "old\n" });
  const target = trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", "tests/current.test.ts": "new\n" }, { "src/calc.ts": FIX }).headDir;
  const targetOnly = async (mergeCases: typeof priorCase[]) => (await run(ahead, (s, cmd, dir) => !isSuite(cmd) ? hs(s,cmd,dir)
    : done(0, junit([fixed, ...(dir === target ? mergeCases : [s === "head" ? priorCase : renamedCase])])),
    { ...check("tests/calc.test.ts"), files: ["src/calc.ts"], checkout: () => ({ ...ahead, merge: { ...clean, dir: target } }) as never })).res;
  const renamedByTarget = await targetOnly([renamedCase]), omittedByMerge = await targetOnly([]);
  expect("MR4k a target-only rename keeps the proof only when the replacement passes on merge",
    renamedByTarget.verdict === "VERIFIED" && omittedByMerge.verdict === "NOT PROVEN", JSON.stringify([renamedByTarget.reasons, omittedByMerge.verdict]));
  const later = trees({ ...HB, "tests/calc.test.ts": "expect:x * 2\n", "tests/current.test.ts": "new\n" },
    { "src/calc.ts": FIX, "tests/current.test.ts": null });
  const addedOnTarget = (keep: boolean) => run(later, (s,cmd,dir) => !isSuite(cmd) ? hs(s,cmd,dir)
    : done(0,junit([fixed,...(s === "base" || (dir === target && keep) ? [renamedCase] : [])])),
    { ...check("tests/calc.test.ts"), files:["src/calc.ts"], checkout: () => ({...later,merge:{...clean,dir:target}}) as never });
  const retained = await addedOnTarget(true), lostTarget = await addedOnTarget(false);
  const suiteCalls = retained.calls.filter(c=>isSuite(c.cmd));
  expect("MR4n an addition on the target is required on merge even when no head test vanished",
    retained.res.verdict === "VERIFIED" && lostTarget.res.verdict === "NOT PROVEN" && !lostTarget.res.failed,
    JSON.stringify([retained.res.reasons,lostTarget.res.verdict]));
  expect("MR4o head and merge share one base package run with its own dependencies",
    suiteCalls.length === 3 && suiteCalls.filter(c=>c.side==="base" && c.deps==="/deps-base").length===1, JSON.stringify(suiteCalls));
  const nested = trees(BASE, { ...headChange, "pkg/package.json":PKG });
  const pkg = await run(nested,(s,cmd) => isSuite(cmd) ? suitePass() : s === "overlay" ? done(1,junit([bug])) : done(0,justFixed));
  const planned = vp.defaultPackageSuites(nested.baseDir,nested.headDir,["pkg/package.json"]);
  expect("MR4p adding a nested package preserves the root suite, gives the new package no invented baseline",
    !planned.removed.length && planned.suites.length === 2 && pkg.calls.some(c=>c.cmd.startsWith("cd ") && isSuite(c.cmd)) &&
    !pkg.calls.some(c=>c.side==="base" && c.cmd.startsWith("cd ") && isSuite(c.cmd)), JSON.stringify([pkg.res.reasons,planned]));
  const subBase = { ...HB, "tests/calc.test.ts":"expect:x * 2\n", "pkg/package.json":PKG,
    "pkg/foo.ts":"old\n", "pkg/tests/current.test.ts":"new\n" };
  const subChanges = { "src/calc.ts":FIX, "pkg/foo.ts":"new\n" };
  const subHead = trees(subBase, { ...subChanges, "pkg/tests/current.test.ts":null, "pkg/tests/prior.test.ts":"old\n" });
  const subTarget = trees(subBase, subChanges).headDir;
  const subProof = async (red: boolean, keep: boolean, prefix: string) => (await run(subHead, (side, cmd, dir) => {
    if (!isSuite(cmd)) return hs(side,cmd,dir);
    if (!cmd.startsWith("cd ")) return suitePass();
    const changed = side === "head" && dir !== subTarget ? priorCase : renamedCase;
    return done(red ? 1 : 0, junit([fixed, ...(red ? [{name:"known", fail:"expected 2 to be 3"}] : []),
      ...(dir === subTarget && !keep ? [] : [{...changed, cls:prefix+changed.cls}])]));
  }, { ...check("tests/calc.test.ts"), files:Object.keys(subChanges), checkout: () =>
    ({ ...subHead, merge:{ ...clean, dir:subTarget } }) as never })).res;
  for (const red of [true,false]) for (const prefix of ["","/work/pkg/"]) {
    const kept = await subProof(red,true,prefix), dropped = await subProof(red,false,prefix);
    expect("MR4q nested target rename requires the new case on merge, known failure=" + red + ", root=" + prefix,
      kept.verdict === "VERIFIED" && dropped.verdict === "NOT PROVEN" && !dropped.failed,
      JSON.stringify([kept.reasons,dropped.reasons]));
  }
  const soft = await proof(junit([bug]).replace("</failure>", "</failure><failure>expected 2 to be 4</failure>"), justFixed, justFixed);
  expect("MR4l multiple assertion failures for a single case still represent one test", soft.verdict === "VERIFIED", JSON.stringify(soft.reasons));
  const viaSuite = (xml: string, file: string) => xml.replace('<testsuite name="t"', '<testsuite file="' + file + '"');
  const suiteMove = await proof(viaSuite(junit([bug]),"a.ts"),viaSuite(justFixed,"a.ts"),viaSuite(justFixed,"b.ts"));
  expect("MR4m a different suite file cannot supply a test with the same title and class",
    suiteMove.verdict === "NOT PROVEN", JSON.stringify(suiteMove.verdict));
  // The real merge, from a local repository: three commits, one deep each.
  const up = join(TMP!, "up-mr"), git = (...a: string[]) => execFileSync("git", ["-C", up, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  mkdirSync(up, { recursive: true }); git("init", "-q", "-b", "main"); git("config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (files: Record<string, string>, msg: string) => { for (const [f, x] of Object.entries(files)) writeFileSync(join(up, f), x); git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
  const base = commit({ "a.txt": "1\n2\n3\n4\n5\n6\n7\n" }, "base"); git("checkout", "-q", "-b", "pr"); const head = commit({ "a.txt": "1\n2\n3\n4\n5\n6\nseven\n" }, "pr"); git("checkout", "-q", "main");
  const far = commit({ "b.txt": "b\n" }, "elsewhere"), clash = commit({ "a.txt": "1\n2\n3\n4\n5\n6\nSEVEN\n" }, "same line");
  const co = (target: string, mergeBase?: string) => vp.defaultCheckout({ repo: "o/r", number: 1 }, { baseSha: base, headSha: head, cloneUrl: up, issueRefs: [], targetSha: target, ...(mergeBase ? { mergeBase } : {}) }, join(TMP!, `co${n++}`), { PATH: process.env["PATH"] });
  const c1 = co(far, base), c2 = co(clash, base), c3 = co(base, base), c4 = co(far);
  expect("MR5 the real merge: clean with both sides' files, conflict with its file, the head's own tree when the target did not move, and the same without GitHub's merge base", c1.merge.state === "clean" && readFileSync(join(c1.merge.dir, "a.txt"), "utf8").includes("seven") && existsSync(join(c1.merge.dir, "b.txt")) && c2.merge.state === "conflict" && c2.merge.files.join() === "a.txt" && c3.merge.state === "same" && c4.merge.state === "clean", JSON.stringify([c1.merge, c2.merge, c3.merge, c4.merge]));
}
// U: the upgrade path. A TESTED result suggests the PR's own test as a ready-to-paste loki-test fence plus the Check line, which after H1 is the
// only way that test can give VERIFIED.
{
  const t = trees(BASE, headChange);
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("U1 a TESTED result suggests the PR's test file with its head content (path and body) and the Check line naming it", r.res.suggestedTest?.path === "tests/calc.test.ts" && r.res.suggestedTest?.content === "new test\n" && r.res.suggestedCheck === "npx vitest run tests/calc.test.ts", JSON.stringify([r.res.suggestedTest, r.res.suggestedCheck]));
  const base = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: ["c"], criteria: 0, blocked: false, issues: [{ ref: "o/r#9", author: "o", association: "OWNER", updatedAt: null, trusted: true }], notes: [] };
  const cr = vp.checkRunFor({ ...base, verdict: "TESTED", source: "pr-tests", suggestedCheck: "npx vitest run t.test.ts", suggestedTest: { path: "t.test.ts", content: "it('x', () => {})\n" } });
  expect("U2 the check text gives the ready-to-paste fence with the test's body and then the Check line", cr.output.summary.includes("```loki-test path=t.test.ts\nit('x', () => {})\n```") && cr.output.summary.includes("Check: `npx vitest run t.test.ts`"), cr.output.summary);
  const back = vp.readResultFile(JSON.stringify({ ...base, verdict: "TESTED", suggestedTest: { path: "t.test.ts", content: "body\n" } }));
  expect("U3 a saved result carries the suggested test back (reseal --from)", back?.suggestedTest?.path === "t.test.ts" && back?.suggestedTest?.content === "body\n", JSON.stringify(back?.suggestedTest));
}
{
  const content = "it('x', () => { const a = `1`;\n```\n})\n", res = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: ["c"], criteria: 0, blocked: false, issues: [], notes: [], verdict: "TESTED", source: "pr-tests", suggestedCheck: "npx vitest run tests/t.test.ts", suggestedTest: { path: "tests/t.test.ts", content } };
  const sum = vp.checkRunFor(res).output.summary as string, block = /^`````text\n([\s\S]*?)\n`````$/m.exec(sum)?.[1] ?? "";
  const back = f2p.extractTestFences(block);
  expect("U4 the suggestion read back as an issue body gives the same test, byte for byte, and its check, also when the test holds ``` lines", back.length === 1 && back[0].path === "tests/t.test.ts" && back[0].body === content && f2p.extractChecks(block).join() === "npx vitest run tests/t.test.ts", sum);
  const t = trees(BASE, { ...headChange, "tests/calc.test.ts": "x".repeat(33 * 1024) });
  const r = await run(t, (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("U5 a test too large for a fence is not suggested, and no Check line names it", r.res.verdict === "TESTED" && r.res.suggestedTest === undefined && r.res.suggestedCheck === undefined, JSON.stringify(r.res.suggestedCheck));
  const bad = vp.readResultFile(JSON.stringify({ ...res, suggestedTest: { path: "a b`c", content: "x" } }));
  expect("U6 a saved result with a path that could break the check text drops the suggestion", bad !== null && bad.suggestedTest === undefined, JSON.stringify(bad?.suggestedTest));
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
  expect("P7 python: into /deps/.py, the pyproject dependencies and test extra, never the project itself; when the whole set fails each is tried alone and a missing one is named", pyp && "cmd" in pyp && /--prefer-binary --target \/deps\/\.py 'requests>=2' 'pytest>=8' \|\| \{/.test(pyp.cmd) && /'requests>=2' \|\| echo 'loki: not installed: requests>=2'/.test(pyp.cmd) && /\[ -d \/deps\/\.py\/pytest \]/.test(pyp.cmd) && !/ \.( |$)/.test(pyp.cmd), JSON.stringify(pyp));
  expect("P9 pnpm: the package manager and its shim stay in /deps/.corepack, so a test script that calls it runs with no network", pq && "cmd" in pq && /corepack enable --install-directory \/deps\/\.corepack\/bin pnpm/.test(pq.cmd) && /COREPACK_HOME=\/deps\/\.corepack /.test(pq.cmd) && !/COREPACK_HOME=\/tmp/.test(pq.cmd) && plan && "cmd" in plan && !/corepack/.test(plan.cmd), JSON.stringify(pq));
  const sub = trees({ "backend/pyproject.toml": "[project]\nname='x'\ndependencies=['requests>=2']\n", "backend/a.py": "x" }, { "backend/a.py": "y" });
  const ps = vp.installPlan(sub.headDir, sub.changed, "python");
  expect("P10 python: a subfolder with only pyproject.toml installs without entering that folder, which is not staged", ps && "cmd" in ps && ps.files.length === 0 && !/\bcd /.test(ps.cmd) && /'requests>=2'/.test(ps.cmd), JSON.stringify(ps));
  const subr = trees({ "backend/requirements.txt": "requests\n", "backend/a.py": "x" }, { "backend/a.py": "y" });
  const pr2 = vp.installPlan(subr.headDir, subr.changed, "python");
  expect("P11 python: a requirements file is read from its own folder", pr2 && "cmd" in pr2 && pr2.files.join() === "backend/requirements.txt" && /cd '\/repo\/backend'\n.* -r 'requirements\.txt'/.test(pr2.cmd), JSON.stringify(pr2));
  const img = (files: Record<string, string>, ch: Record<string, string>) => { const x = trees(files, ch), r = vp.pickImage(x.headDir, x.changed, {}); return `${r.kind} ${r.image.split("@")[0]}`; };
  const PJ = (node: string) => JSON.stringify({ engines: { node } });
  const im = [img({ "package.json": PJ(">=24 <26") }, { "a.ts": "x" }), img({ "package.json": "{}", ".nvmrc": "v20.11.1\n" }, { "a.ts": "x" }), img({ "package.json": PJ(">=18") }, { "a.ts": "x" }), img({ "package.json": PJ("26") }, { "a.ts": "x" }), img({ "package.json": PJ("^99") }, { "a.ts": "x" }),
    img({ "pyproject.toml": "[project]\nrequires-python = \">=3.13,<4\"\n" }, { "a.py": "x" }), img({ "pyproject.toml": "[project]\nrequires-python = \">=3.9,!=3.12.0\"\n" }, { "a.py": "x" }), img({ "pyproject.toml": "[project]\nrequires-python = \"==3.11.*\"\n" }, { "a.py": "x" }), img({ "setup.py": "", ".python-version": "3.10\n" }, { "a.py": "x" })];
  expect("P12 the image's version is one the repository accepts, the default when it accepts that or states none we have", im.join(", ") === "node node:24-bookworm, node node:20-bookworm, node node:22-bookworm, node node:26-bookworm, node node:22-bookworm, python python:3.13-bookworm, python python:3.12-bookworm, python python:3.11-bookworm, python python:3.10-bookworm", im.join(", "));
  expect("P13 the test files decide the language: one Python test among web files runs on Python", img({ "package.json": "{}", "api/pyproject.toml": "" }, { "a.ts": "1", "b.ts": "2", "c.ts": "3", "api/tests/test_a.py": "x" }).startsWith("python "));
  const pt = trees({ "package.json": PKG, "pnpm-lock.yaml": "", "patches/a@1.patch": "x" }, { "src/a.ts": "x" }), ptp = vp.installPlan(pt.headDir, pt.changed, "node");
  expect("P14 patch files are staged, and caches and temp files stay off the in-memory /tmp", ptp && "cmd" in ptp && ptp.files.includes("patches/a@1.patch") && !/ \/tmp\//.test(ptp.cmd) && /TMPDIR=\/deps\/\.cache\/tmp/.test(ptp.cmd) && /rm -rf \/deps\/\.cache$/.test(ptp.cmd), JSON.stringify(ptp));
  const dg = trees({ "pyproject.toml": "[project]\nname='x'\n[dependency-groups]\nlint=['ruff']\nshared=['attrs']\ntest=['pytest>=8', {include-group='shared'}]\n", "requirements/test.txt": "x\n", "requirements/docs.txt": "x\n" }, { "a.py": "y" }), dgp = vp.installPlan(dg.headDir, dg.changed, "python");
  expect("P15 python: included dependency groups and requirements/test.txt are installed, docs and lint are not", dgp && "cmd" in dgp && /'attrs'/.test(dgp.cmd) && /-r 'requirements\/test\.txt'/.test(dgp.cmd) && !/docs|ruff/.test(dgp.cmd), JSON.stringify(dgp));
  const cf = (test: string, more: Record<string, string> = {}) => { const x = trees({ "package.json": JSON.stringify({ scripts: { test, ...more }, devDependencies: { vitest: "1" } }), "vitest.unit.ts": "", "src/a.ts": "x" }, { "src/a.test.ts": "x" }); return vp.ownTestGroups(x.baseDir, x.headDir, x.changed).groups[0].cmd; };
  expect("P16 the runner starts with the config the test script names, and with none when the file is missing or outside", [cf("tsc && vitest run --config vitest.unit.ts"), cf("vitest run --config vitest.unit.ts", { "test:e2e": "vitest run --config e2e.ts" })].every((c) => / vitest run --config 'vitest\.unit\.ts' /.test(c)) && !/--config/.test(cf("vitest run --config nope.ts") + cf("vitest run -c ../x.ts") + cf("vitest run")), cf("tsc && vitest run --config vitest.unit.ts"));
  const one = (f: Record<string, string>) => img(f, { "a.py": "x" });
  const pv = [one({ "pyproject.toml": "[project]\nrequires-python = \"==3.11.5\"\n" }), one({ "pyproject.toml": "[project]\nrequires-python = \">=3.10,!=3.12.*\"\n" }), one({ "pyproject.toml": "[project]\nrequires-python = \"~=3.10\"\n" }), one({ "pyproject.toml": "[project]\nrequires-python = \"<3.12\"\n" }), img({ "package.json": "{}", ".nvmrc": "lts/iron\n" }, { "a.ts": "x" })].map((x) => x.split(/-(?:slim|bookworm)/)[0]);
  expect("P19 exact pins, exclusions and Node's release names are read by their own rules", pv.join() === "python python:3.11,python python:3.13,python python:3.12,python python:3.11,node node:20", pv.join());
  const mix = trees({ "package.json": PJ("22"), "pyproject.toml": "[project]\nrequires-python = \"==3.11.*\"\n" }, { "a.py": "1", "b.py": "2", "x.test.ts": "3", "pyproject.toml": "[project]\nrequires-python = \">=3.13\"\n" }), chk = (c: string) => { const r = vp.pickImage(mix.headDir, mix.changed, {}, { checks: [c], baseDir: mix.baseDir }); return `${r.kind} ${r.image.split(/-(?:slim|bookworm)/)[0]}`; };
  expect("P20 an issue's check runs in its own runner's language, in the version the base commit states", chk("python -m pytest tests/test_a.py") === "python python:3.11" && chk("npx vitest run x.test.ts") === "node node:22", `${chk("python -m pytest tests/test_a.py")} ${chk("npx vitest run x.test.ts")}`);
  const ins = (b: Record<string, string>, ch: Record<string, string>, kind: "python" | "node" = "python") => { const x = trees(b, ch), w = join(TMP!, `w${n++}`), seen: string[] = []; mkdirSync(w, { recursive: true }); const r = vp.defaultInstall(x.headDir, "head", x.changed, kind, "img", w, (_d: string, c: string) => { seen.push(c); return { status: "COMPLETED", exit_code: 0, detail: "ok", output: "" }; }, x.baseDir); return "blocked" in r ? `blocked ${r.blocked}` : /--only-binary=:all:/.test(seen[0] ?? "") ? "wheels only" : "may build"; };
  const RQ = { "requirements.txt": "requests\n", "a.py": "x" }, got = [ins(RQ, { "a.py": "y" }), ins(RQ, { "a.py": "y", "requirements.txt": "requests\nevil\n" }), ins(RQ, { "a.py": "y", "requirements.txt": "requests\nevil @ https://e.example/e.tar.gz\n" }), ins(RQ, { "a.py": "y", "requirements.txt": "--index-url https://e.example\nrequests\n" }), ins({ ...RQ, "requirements.txt": "git+https://a.example/b\n" }, { "a.py": "y" })];
  expect("P21 packages the base commit installs may build from source; what the pull request adds must be a wheel from the index, with no URL and no pip option", got[0] === "may build" && got[1] === "wheels only" && /^blocked .*evil @ https/.test(got[2]!) && /^blocked .*--index-url/.test(got[3]!) && got[4] === "may build", JSON.stringify(got));
  const more = [ins(RQ, { "a.py": "y", "requirements.txt": "requests==2.1 \\\n  --hash=sha256:aa\n-c constraints.txt\n" }), ins(RQ, { "a.py": "y", "requirements.txt": "requests\n-r https://e.example/r.txt\n" }), ins(RQ, { "a.py": "y", "requirements.txt": "requests\nevil @ HTTPS://e.example/e.tar.gz\n" })];
  expect("P23 hashes and a constraints file are ordinary; a requirements file or package from a URL is refused whatever its case", more[0] === "wheels only" && /^blocked/.test(more[1]!) && /^blocked/.test(more[2]!), JSON.stringify(more));
  const allow = (f: Record<string, string>) => JSON.stringify(vp.allowedBuilds(trees(f, {}).baseDir, "."));
  const npmLock = JSON.stringify({ lockfileVersion: 3, packages: { "": { hasInstallScript: true }, "node_modules/canvas": { hasInstallScript: true, version: "1", integrity: "i1" }, "node_modules/a/node_modules/@x/y": { hasInstallScript: true }, "node_modules/plain": {} } });
  const al = [allow({ "package.json": "{}", "package-lock.json": npmLock }), allow({ "package.json": "{}", "package-lock.json": npmLock, ".npmrc": "ignore-scripts=true\n" }), allow({ "package.json": "{}", "yarn.lock": "" }), allow({ "package.json": '{"packageManager":"pnpm@12.1.0"}', "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "allowBuilds:\n  bcrypt: true\n  '@p/q@1.2.3': true\n  evil: false\n" }), allow({ "package.json": '{"packageManager":"pnpm@12.1.0"}', "pnpm-lock.yaml": "" }), allow({ "package.json": '{"packageManager":"pnpm@9.1.0"}', "pnpm-lock.yaml": "" }), allow({ "package.json": '{"trustedDependencies":["sharp"]}', "bun.lock": "" })];
  expect("P24 only packages the repository itself lets run install scripts are allowed to", al.join(" ") === '["canvas","@x/y"] [] "*" ["bcrypt","@p/q"] [] "*" ["sharp"]', al.join(" "));
  // Two installs of one pull request that bumps a package: scripts run in base's container only, and head gets the built files of what did not change.
  const bt = trees({ "package.json": PKG, "package-lock.json": npmLock, "src/a.ts": "x" }, { "package.json": PKG.replace("calc", "calc2"), "package-lock.json": npmLock.replace('"": {', '"node_modules/new": {"hasInstallScript":true}, "": {') , "src/a.ts": "y" }), bw = join(TMP!, `w${n++}`), ran: string[] = [];
  mkdirSync(bw, { recursive: true });
  const fakeInstall = (side: "base" | "head", built: string) => vp.defaultInstall(side === "base" ? bt.baseDir : bt.headDir, side, bt.changed, "node", "img", bw, (_d: string, c: string, o: { deps: string }) => { ran.push(c); for (const [p, v] of [["canvas", "1"], ["moved", side === "base" ? "1" : "2"]]) { const d = join(o.deps, "node_modules", p!); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "package.json"), JSON.stringify({ name: p, version: v })); if (side === "base") writeFileSync(join(d, "x.node"), "built"); mkdirSync(join(d, "node_modules/in"), { recursive: true }); writeFileSync(join(d, "node_modules/in/v"), side); } if (built) writeFileSync(join(o.deps, ".built"), built); return { status: "COMPLETED", exit_code: 0, detail: "ok", output: "" }; }, bt.baseDir) as { deps: string; note: string };
  const row = (path: string, name: string) => `${JSON.stringify({ path, name, version: "1" })}\n`, bi = fakeInstall("base", row("node_modules/canvas", "canvas") + row("node_modules/moved", "moved") + row("../../etc", "up") + "not json\n"), hi = fakeInstall("head", row("node_modules/new", "new"));
  expect("P25 install scripts run for the base commit's packages only; head gets the built files of a package it has in the same version, and nothing else", /node \/repo\/\.loki-build\.cjs '\["canvas","@x\/y"\]'/.test(ran[0]!) && !ran[1]!.includes(".loki-build.cjs") && existsSync(join(hi.deps, "node_modules/canvas/x.node")) && readFileSync(join(hi.deps, "node_modules/canvas/node_modules/in/v"), "utf8") === "head" && !existsSync(join(hi.deps, "node_modules/moved/x.node")) && /already lets run them: canvas, moved$/.test(bi.note) && /copied from the base commit's install\): canvas$/.test(hi.note), `${bi.note} | ${hi.note} | ${ran[1]}`);
  // What a pull request may not bring to the container that has a network.
  const hp = (base: Record<string, string>, ch: Record<string, string>) => { const x = trees({ "package.json": PKG, "pnpm-lock.yaml": "a\n", "pnpm-workspace.yaml": "packages: ['a']\n", ...base }, ch); return vp.headSettingsProblem(x.headDir, ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"], x.baseDir) ?? "fine"; };
  const bad = [hp({}, { "package.json": '{"packageManager":"pnpm@https://e.example/p.tgz"}' }), hp({}, { "pnpm-workspace.yaml": "packages: ['a']\nconfigDependencies: { x: '1.0.0+sha512-a' }\n" }), hp({}, { "pnpm-lock.yaml": "packages:\n  v@1.0.0:\n    resolution: {commit: ab, repo: 'https://github.com/e/v.git', type: git}\n" })], good = [hp({}, { "package.json": '{"packageManager":"pnpm@12.1.0+sha512.ab"}' }), hp({}, { "pnpm-workspace.yaml": "packages: ['a', 'b']\ncatalog: { x: '2' }\n" }), hp({ "pnpm-lock.yaml": "packages:\n  v@1.0.0:\n    resolution: {commit: ab, repo: r, type: git}\n" }, { "pnpm-lock.yaml": "packages:\n  v@1.0.0:\n    resolution: {commit: ab, repo: r, type: git}\n  simple-git@3.2.0:\n    resolution: {integrity: s}\n" })];
  expect("P29 a package manager by address, a new pnpm setting and a new package from git are refused; a released version, new packages and what the base commit has are not", /not a released version/.test(bad[0]!) && /setting of pnpm \(configDependencies/.test(bad[1]!) && /adds a package from git or from an address/.test(bad[2]!) && good.every((g) => g === "fine"), JSON.stringify([bad, good]));
  const hq = (lock: string, ch: string, pkg = PKG) => { const x = trees({ "package.json": PKG, [lock]: lock.endsWith(".json") ? "{}" : "" }, { [lock]: ch, "package.json": pkg }); return vp.headSettingsProblem(x.headDir, ["package.json", lock], x.baseDir) === null ? "fine" : "refused"; };
  const L = (e: string) => `{"packages":{"node_modules/event-stream":{"version":"1.0.0","resolved":"https://registry.npmjs.org/event-stream/-/event-stream-1.0.0.tgz","dependencies":{"from":"~0"}},${e}}}`, dep = (v: string) => JSON.stringify({ ...JSON.parse(PKG), dependencies: { a: v } });
  const src = [hq("package-lock.json", L('"node_modules/a":{"version":"1","resolved":"\\u0067it+https://e.example/a"}')), hq("package-lock.json", L('"node_modules/a":{"version":"1","resolved":"https://github.com/e/a.tgz"}')), hq("package-lock.json", '{"dependencies":{"a":{"version":"git+ssh://git@e/a#1"}}}'), hq("yarn.lock", 'a@1:\n  version "1"\n  resolved "\\u0067it+https://e.example/a#1"\n'), hq("package-lock.json", "{}", dep("evil/repo")), hq("package-lock.json", "{}", dep("https://e.example/a.git")), hq("package-lock.json", L('"node_modules/a":{"version":"1","resolved":"https://gitlab.com/a/b/c/x.tgz"}')), hq("yarn.lock", '"a@git+https://e.example/a":\n  version "1"\n'),
    hq("package-lock.json", L('"node_modules/a":{"version":"1","resolved":"https://npm.example/a/-/a-1.tgz"},"packages/b":{"version":"1"},"node_modules/b":{"resolved":"packages/b","link":true}')), hq("yarn.lock", 'a@1:\n  version "1"\n  resolved "https://registry.yarnpkg.com/a/-/a-1.tgz#ab"\n'), hq("package-lock.json", "{}", dep("npm:@x/y@^1.2 || 3")), hq("package-lock.json", "{}", dep("workspace:*")), hq("package-lock.json", "{}", JSON.stringify({ ...JSON.parse(PKG), pnpm: { onlyBuiltDependencies: ["@swc/core"] } })), hq("yarn.lock", '"@x/a@^1.0.0", "@x/a@npm:@x/b@2":\n  version "1"\n  resolved "https://registry.yarnpkg.com/a/-/a-1.tgz#ab"\n')];
  expect("P32 a new package from git or an address is refused however it is written (escaped, short form, old lockfile); registry archives, links and aliases are not", src.join() === "refused,refused,refused,refused,refused,refused,refused,refused,fine,fine,fine,fine,fine,fine", src.join());
  const rl = (txt: string) => { const d = join(TMP!, `r${n++}.txt`); writeFileSync(d, txt); return vp.requirementLines(d).join("|"); }, pipTricks = [rl("# c \\\nevil @ https://e/x\n"), rl("# c\fevil @ https://e/x\n"), rl("a==1 \\\n  --hash=x # y\nb\n"), rl("# -*- coding: utf-7 -*-\na\n")];
  expect("P33 a requirements file is read as pip reads it: a comment never continues or hides the next line, and a file with its own encoding is refused", pipTricks[0] === "evil @ https://e/x" && pipTricks[1] === "evil @ https://e/x" && pipTricks[2] === "a==1   --hash=x|b" && /^-- /.test(pipTricks[3]!) && /^blocked/.test(ins({ "requirements.txt": "a\n", "a.py": "x" }, { "a.py": "y", "requirements.txt": "# -*- coding: utf-7 -*-\na\n" })), JSON.stringify(pipTricks));
  const local = [ins({ "requirements.txt": "a\n", "a.py": "x", "vendor/evil/b.py": "x" }, { "a.py": "y", "requirements.txt": "a\nwheel \\\n-r vendor/evil/b.py\nvendor/evil\n" }), ins({ "requirements.txt": "a\n", "a.py": "x" }, { "a.py": "y", "requirements.txt": "a\nb-1.0.zip\n" }), ins({ "requirements.txt": "a\n", "a.py": "x" }, { "a.py": "y", "requirements.txt": "a\nb[c]>=1.0,<2 ; python_version < '3.9' # see a/b\n" })], lf = vp.installPlan(trees({ "requirements.txt": "wheel \\\n-r vendor/b.py\n", "vendor/b.py": "x", "a.py": "x" }, {}).headDir, ["a.py"], "python") as { files: string[] };
  local.push(ins({ "pyproject.toml": "[project]\nname='x'\n", "a.py": "x" }, { "a.py": "y", "requirements/test.txt": "b\n" }), ins({ "api/pyproject.toml": "[project]\nname='x'\n", "api/a.py": "x" }, { "api/a.py": "y", "api/requirements.txt": "b\n", "requirements.txt": "c\n" }));
  const fake = (fails: number): { r: { ok?: true; blocked?: string }; pulls: number } => { const d = join(TMP!, `dk${n++}`); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "docker"), `#!/bin/bash\n[ "$1" = pull ] || exit 1\necho x >> "${d}/pulls"\n[ "$(wc -l < "${d}/pulls")" -gt ${fails} ] || { echo "registry went away" >&2; exit 1; }\n`, { mode: 0o755 }); const r = vp.ensureImage("img@sha256:a", true, { ...process.env, LOKI_VPR_DOCKER: join(d, "docker") }); return { r, pulls: readFileSync(join(d, "pulls"), "utf8").trim().split("\n").length }; };
  const p0 = fake(0), p1 = fake(1), p2 = fake(9);
  expect("P35 a dropped image download is tried once more, then the reason is the registry's", p0.r.ok === true && p0.pulls === 1 && p1.r.ok === true && p1.pulls === 2 && /registry went away/.test(p2.r.blocked ?? "") && p2.pulls === 2, JSON.stringify([p0, p1, p2]));
  expect("P34 a folder or an archive of the pull request is never installed, nor is a file staged that pip would not read; an ordinary new requirement is", /^blocked/.test(local[0]!) && /^blocked/.test(local[1]!) && local.slice(2).every((x) => x === "wheels only") && lf.files.join() === "requirements.txt", JSON.stringify([local, lf.files]));
  const cfgs = trees({ "package.json": PKG, "package-lock.json": "{}", ".npmrc": "save-exact=true\n", "src/a.ts": "x" }, { "package.json": PKG.replace("calc", "c2"), ".npmrc": "git=./evil\n", "src/a.ts": "y" }), cw = join(TMP!, `w${n++}`); let seenRc = "none"; mkdirSync(cw, { recursive: true });
  vp.defaultInstall(cfgs.headDir, "head", cfgs.changed, "node", "img", cw, (d: string) => { seenRc = existsSync(join(d, ".npmrc")) ? readFileSync(join(d, ".npmrc"), "utf8") : "none"; return { status: "COMPLETED", exit_code: 0, detail: "ok", output: "" }; }, cfgs.baseDir);
  const viaIn = ins({ "requirements.txt": "requests\n", "a.py": "x" }, { "a.py": "y", "requirements.txt": "requests\n-r extra.in\n", "extra.in": "evil @ https://e.example/e.tar.gz\n" });
  expect("P30 the pull request's package manager settings never reach the install, and a requirements file of any name is read for addresses", seenRc === "save-exact=true\n" && /^blocked .*evil @ https/.test(viaIn), `${seenRc} ${viaIn}`);
  const le = (files: Record<string, string>, path = "node_modules/a") => vp.lockEntry(trees(files, {}).baseDir, { path, name: "a", version: "1.0.0" });
  const entries = [le({ "package-lock.json": '{"packages":{"node_modules/a":{"version":"1.0.0","integrity":"s1"}}}' }), le({ "web/pnpm-lock.yaml": "packages:\n\n  a@1.0.0:\n    resolution: {integrity: s2}\n" }, "web/node_modules/.pnpm/a@1.0.0/node_modules/a"), le({ "yarn.lock": '# yarn lockfile v1\n\na@^1.0.0:\n  version "1.0.0"\n  resolved "u#h"\n  integrity s3\n' }), le({ "bun.lock": '    "a": ["a@1.0.0", "", {}, "s4"],\n' }), le({ "package-lock.json": '{"packages":{}}' }), le({})];
  expect("P31 a built package is only copied when both lockfiles say the same about it, read from each kind of lockfile", entries[0] === "1.0.0 s1" && entries[1] === "{integrity: s2}" && /s3$/.test(entries[2] ?? "") && /s4/.test(entries[3] ?? "") && entries[4] === null && entries[5] === null, JSON.stringify(entries));
  expect("P26 a package manager that fails ends the install as failed, also inside a list of commands", (() => { const c = (vp.installPlan(t.headDir, t.changed, "node") as { cmd: string }).cmd; return /\{ rm -rf .* && \{ npm ci .* \|\| \{ echo "loki: the install ended with exit \$\?, trying once more"; npm ci .*; \}; \} && cd \/deps\/\.src; \} \|\| exit 1\n: loki-build 'backend'\n\{ find .*; \} \|\| exit 1\n/.test(c); })(), JSON.stringify(plan));
  const mono = trees({ "requirements.txt": "attrs\n", "requirements-test.txt": "PyYAML\n-r tools/deep/requirements.txt\n", "requirements-docs.txt": "sphinx\n", "tools/deep/requirements.txt": "rich\n", "tools/ci/requirements-bump.txt": "x\n", "tools/ci/a.py": "x" }, { "tools/ci/a.py": "y" }), mp = vp.installPlan(mono.headDir, mono.changed, "python") as { cmd: string; files: string[] };
  expect("P27 python: the general and test requirements of the folders above are installed with the files they name; a folder with no manifest at all still gets pytest", mp.files.sort().join() === "requirements-test.txt,requirements.txt,tools/ci/requirements-bump.txt,tools/deep/requirements.txt" && /-r 'requirements-bump\.txt' -r '\/repo\/requirements-test\.txt' -r '\/repo\/requirements\.txt'/.test(mp.cmd) && /--target \/deps\/\.py 'pytest'/.test((vp.installPlan(trees({ "a.py": "x" }, {}).headDir, ["a.py"], "python") as { cmd: string }).cmd), JSON.stringify(mp));
  const two = trees({ "requirements.txt": "attrs\n", "docs/requirements.txt": "sphinx\n", "docs/build.py": "x", "lib/tests/test_a.py": "x" }, { "docs/build.py": "y", "lib/tests/test_a.py": "y" }), twp = vp.installPlan(two.headDir, two.changed, "python") as { cmd: string; files: string[] };
  expect("P27b python: the requirements come from the folder of the changed tests, not from that of a script changed beside them", two.changed[0] === "docs/build.py" && twp.files.join() === "requirements.txt" && !twp.cmd.includes("/repo/docs"), JSON.stringify([two.changed, twp]));
  const part = (txt: Record<string, string>): string => (vp.installPlan(trees({ ...txt, "a.py": "x" }, {}).headDir, ["a.py"], "python") as { cmd: string }).cmd;
  const each = part({ "requirements.txt": "numpy>=1\nhard # no wheel\n-r more.txt\n-c limits.txt\n", "more.txt": "tomli; python_version < '3.11'\n", "limits.txt": "numpy<3\n" });
  expect("P27c python: when a requirements file cannot be installed whole, each of its packages is tried with its constraints and the missing one is named; a file with a hash or an option stays whole", ["'numpy>=1'", "'hard'", `'tomli; python_version < "3.11"'`].every((x) => each.includes(`--target /deps/.py ${x} -c '/repo/limits.txt' || echo 'loki: not installed: ${x.slice(1, -1)}'`)) && !part({ "requirements.txt": "a==1 --hash=sha256:aa\nb==1 --hash=sha256:bb\n" }).includes(".py 'a==1") && !part({ "requirements.txt": "--index-url https://e.example\na\nb\n" }).includes(".py 'a'"), each);
  const ven = trees({ "package.json": PKG, "pnpm-lock.yaml": "tarball: file:vendor/a-1.tgz\n", "vendor/a-1.tgz": "x", "vendor/other.tgz": "x" }, { "src/a.ts": "x" }), vf = (vp.installPlan(ven.headDir, ven.changed, "node") as { files: string[] }).files;
  expect("P28 a package archive the lockfile names is staged, another one is not", vf.includes("vendor/a-1.tgz") && !vf.includes("vendor/other.tgz"), vf.join());
  const scan = trees({ "package.json": PKG, "bun.lock": "{}", "bunfig.toml": "[install.security]\nscanner = \"x\"\n" }, { "src/a.ts": "x" });
  expect("P22 a bunfig.toml that names a security scanner is blocked: it runs code during install", /security scanner/.test((vp.installPlan(scan.headDir, scan.changed, "node") as { blocked?: string }).blocked ?? ""));
  const bl = trees({ "package.json": JSON.stringify({ scripts: { test: "bun test" }, devDependencies: { "@types/jest": "1" } }), "bun.lock": "{}", "src/a.ts": "x" }, { "src/a.test.ts": "x" }), blp = vp.installPlan(bl.headDir, bl.changed, "node"), blg = vp.ownTestGroups(bl.baseDir, bl.headDir, bl.changed).groups[0];
  expect("P17 a bun lockfile installs with a bun from npm, scripts off; bun test is the runner, and @types/jest does not make it jest", blp && "cmd" in blp && blp.cmd.includes(`bun@${vp.BUN_VERSION} `) && /bun install --frozen-lockfile --ignore-scripts/.test(blp.cmd) && blg?.runner === "bun" && blg.cmd === "bun test './src/a.test.ts'", JSON.stringify([blp, blg]));
  mkdirSync(join(bl.headDir, "fixtures/package.json"), { recursive: true });
  const builtinBun = trees({ "package.json": '{"scripts":{"test":"bun test"}}', "bun.lock": "{}",
    "src/native.ts": "export const value = 1" }, { "src/native.ts": "export const value = 2" });
  const builtinPlan = vp.installPlan(builtinBun.baseDir, builtinBun.changed, "node");
  expect("P18a dependency-free Bun still stages the locked sandbox runner",
    !!builtinPlan && "cmd" in builtinPlan && builtinPlan.files.includes("bun.lock") &&
    builtinPlan.cmd.includes("/deps/.corepack/bin/bun") && builtinPlan.cmd.includes("--frozen-lockfile"), JSON.stringify(builtinPlan));
  expect("P18 a folder named package.json is not staged as a manifest", !(vp.installPlan(bl.headDir, bl.changed, "node") as { files: string[] }).files.some((f) => f.startsWith("fixtures/")));
  const g = vp.ownTestGroups(py.baseDir, py.headDir, py.changed);
  expect("P8 a Python test groups under pytest at the project folder", g.groups.length === 1 && g.groups[0].runner === "pytest" && g.groups[0].cmd === "python -m pytest 'tests/test_a.py'", JSON.stringify(g));
}
// F: red only when a test fails. res.failed is true only for a suite test that passed on base and fails on head, a trusted issue check that still
// fails on head, or a removed package test script; every other NOT PROVEN is neutral (checkRunFor). The verdict and exit code do not change.
{
  const conc = (r: { res: object }) => vp.checkRunFor(r.res).conclusion as string;
  const own = (s: string) => (s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const r1 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : done(0, junit([{ name: "doubles" }]))));
  expect("F1 own tests pass on both commits: NOT PROVEN, exit 4, a neutral check, not failed", r1.res.verdict === "NOT PROVEN" && r1.code === 4 && r1.res.failed === undefined && conc(r1) === "neutral" && vp.checkRunFor(r1.res).output.title === "Not proven: the tests that ran do not show that the change works", JSON.stringify(r1.res));
  const r2 = await run(trees(BASE, { "src/calc.ts": "export function double(x: number) { return x * 2 }\nexport function triple(x: number) { return x * 3 }\n", "tests/calc.test.ts": "new test\n" }), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "triples", fail: "TypeError: (0 , __vi_import_0__.triple) is not a function" }])) : done(0, junit([{ name: "triples" }]))));
  expect("F2 tests fail on base only for a name the PR adds: neutral, not failed", r2.res.verdict === "NOT PROVEN" && r2.res.failed === undefined && conc(r2) === "neutral", JSON.stringify(r2.res));
  const r3 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1, junit([{ name: "doubles", fail: "x" }]))));
  expect("F3 own tests fail on head: neutral with the container reason, not failed", r3.res.failed === undefined && conc(r3) === "neutral" && /fail in Loki's container \(exit 1\), which has no network beyond the services Loki started, so Loki cannot tell whether the change or the container is the cause/.test(r3.res.reasons.join(" ")), JSON.stringify(r3.res));
  const was = junit([{ name: "db", cls: "tests/db.test.ts" }, { name: "old", fail: "x", cls: "tests/db.test.ts" }]);
  const r4 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "db", fail: "now broken", cls: "tests/db.test.ts" }, { name: "old", fail: "x", cls: "tests/db.test.ts" }])) : done(1, was)) : own(s)));
  expect("F4 a suite test that passed on base fails on head: failed, a failure check, still exit 4", r4.res.verdict === "NOT PROVEN" && r4.res.failed === true && r4.code === 4 && conc(r4) === "failure" && vp.checkRunFor(r4.res).output.title === "Not proven: a test fails on this pull request", JSON.stringify(r4.res));
  expect("F4a a confirmed regression requests a repair, not a runner retry",
    vp.prDecision(r4.res).outcome === "failed" && vp.prDecision(r4.res).follow_up === "repair_and_recheck", JSON.stringify(r4.res));
  const r4b = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "db", fail: "x", cls: "tests/db.test.ts" }])) : done(1, junit([{ name: "db", fail: "x", cls: "tests/db.test.ts" }]))) : own(s)));
  expect("F4b a suite test failing on both commits is not a regression: TESTED, not failed", r4b.res.verdict === "TESTED" && r4b.res.failed === undefined, JSON.stringify(r4b.res));
  const r4c = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? (s === "head" ? done(1, junit([{ name: "new", fail: "y", cls: "tests/db.test.ts" }, { name: "old", fail: "x", cls: "tests/db.test.ts" }])) : done(1, was)) : own(s)));
  expect("F4c a new suite test that fails on head and has no result on base is not a regression: neutral, not failed", r4c.res.verdict === "NOT PROVEN" && r4c.res.failed === undefined && conc(r4c) === "neutral", JSON.stringify(r4c.res));
  const chk = { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" };
  const r5 = await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "head" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]))), chk);
  expect("F5 the trusted issue's check still fails on the pull request (it failed on base too): grey, its own title and first line, exit 4, never red", r5.res.failed === undefined && r5.code === 4 && conc(r5) === "neutral" && vp.checkRunFor(r5.res).output.title === "Not proven: the linked issue's check still fails on this pull request" && /fails on the base commit and on this pull request/.test(vp.checkRunFor(r5.res).output.summary), JSON.stringify(r5.res));
  const r5b = await run(trees(BASE, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : done(0, junit([{ name: "doubles" }]))), chk);
  expect("F5c an unchanged passing example is visible but cannot earn approval, and PR tests get no owner example",
    r5b.res.issue_examples?.rows[0]?.base === "pass" && r5b.res.issue_examples.rows[0].head === "pass" &&
    r5b.res.verdict === "NOT PROVEN" && !r4b.res.issue_examples, JSON.stringify(r5b.res.issue_examples));
  expect("F5b a trusted issue check that also passes on base does not discriminate: neutral, not failed", r5b.res.verdict === "NOT PROVEN" && r5b.res.failed === undefined && conc(r5b) === "neutral", JSON.stringify(r5b.res));
  const noScript = JSON.stringify({ name: "calc", devDependencies: { vitest: "^2" } });
  const r6 = await run(trees(BASE, { ...headChange, "package.json": noScript }), (s, cmd) => (isSuite(cmd) ? suitePass() : own(s)));
  expect("F6 the PR removes the package test script: failed, a failure check", r6.res.verdict === "NOT PROVEN" && r6.res.failed === true && /test script removed/.test(r6.res.reasons.join(" ")) && conc(r6) === "failure", JSON.stringify(r6.res));
  const r6b = await run(trees(BASE, { "src/calc.ts": "x\n", "tests/calc.test.ts": null }), () => done(0));
  expect("F6b the PR deletes a test file: neutral, not failed (the deletion is named in the reason)", r6b.res.failed === undefined && conc(r6b) === "neutral" && /deletes test files/.test(r6b.res.reasons.join(" ")), JSON.stringify(r6b.res));
  // Review fixes (2026-12-19): a behind branch, a deleted package, a file that cannot load, and the wording.
  const dbBase = junit([{ name: "db", cls: "tests/db.test.ts" }, { name: "old", fail: "x", cls: "tests/db.test.ts" }]), dbHead = junit([{ name: "db", fail: "now broken", cls: "tests/db.test.ts" }, { name: "old", fail: "x", cls: "tests/db.test.ts" }]);
  const suiteAns = (headRep: string, baseRep: string) => (s: string, cmd: string) => (isSuite(cmd) ? (s === "head" ? done(1, headRep) : done(1, baseRep)) : own(s));
  const g2 = await run(trees(BASE, { ...headChange, "tests/db.test.ts": "main changed this\n" }), suiteAns(dbHead, dbBase), { files: Object.keys(headChange) });
  expect("G2 a suite test that passed on base fails on head, but the branch is behind its base: grey, and it says to update the branch", g2.res.verdict === "NOT PROVEN" && g2.res.failed === undefined && conc(g2) === "neutral" && /update the branch, then Loki can tell/.test(g2.res.reasons.join(" ")), JSON.stringify(g2.res));
  const PK = JSON.stringify({ name: "p", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } });
  const g3a = await run(trees({ ...BASE, "pkg/package.json": PK, "pkg/src/x.ts": "a\n" }, { ...headChange, "pkg/package.json": null, "pkg/src/x.ts": null }), (s, cmd) => (isSuite(cmd) ? suitePass() : own(s)));
  expect("G3a the PR deletes a whole package: its test script is gone with it, grey, not red", g3a.res.verdict === "NOT PROVEN" && g3a.res.failed === undefined && conc(g3a) === "neutral", JSON.stringify(g3a.res));
  const g3b = await run(trees({ ...BASE, "pkg/package.json": PK, "pkg/src/x.ts": "a\n" }, { ...headChange, "pkg/package.json": JSON.stringify({ name: "p" }), "pkg/src/x.ts": "b\n", "package.json": PKG.replace("calc", "calc2") }), (s, cmd) => (isSuite(cmd) ? suitePass() : own(s)), { files: ["src/calc.ts", "tests/calc.test.ts", "pkg/src/x.ts", "package.json"] });
  expect("G3b another package.json is in the pull request, the package that lost its script is not: grey, not red", g3b.res.verdict === "NOT PROVEN" && g3b.res.failed === undefined && /does not have the package test script/.test(g3b.res.reasons.join(" ")), JSON.stringify(g3b.res));
  const g7 = await run(trees(BASE, headChange), suiteAns(junit([{ name: "tests/db.test.ts", cls: "tests/db.test.ts", fail: "SyntaxError: Unexpected token" }]), junit([{ name: "db", cls: "tests/db.test.ts" }])), { install: () => ({ deps: "/deps-same" }) });
  const g7d = await run(trees(BASE, headChange), suiteAns(junit([{ name: "tests/db.test.ts", cls: "tests/db.test.ts", fail: "Cannot find module 'better-sqlite3'" }]), junit([{ name: "db", cls: "tests/db.test.ts" }])));
  expect("G7d the same when the pull request also changes the dependencies: grey, a package missing here explains it too", g7d.res.verdict === "NOT PROVEN" && g7d.res.failed === undefined && conc(g7d) === "neutral", JSON.stringify(g7d.res));
  const g11 = await run(trees(BASE, headChange), suiteAns(junit([{ name: "db", cls: "tests/db.test.ts", fail: "boom" }]), junit([{ name: "db", cls: "tests/db.test.ts" }])), { files: undefined });
  expect("G11 without GitHub's file list a suite regression is grey: the branch may be behind", g11.res.verdict === "NOT PROVEN" && g11.res.failed === undefined, JSON.stringify(g11.res));
  const g12 = await run(trees(BASE, { ...headChange, "examples/a.txt": "x\n" }), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "ENOENT: no such file or directory, open '/work/examples/a.txt'" }])) : done(0, junit([{ name: "doubles" }]))));
  expect("G12 a base failure that only says a file the pull request adds is missing does not count", g12.res.verdict === "NOT PROVEN", JSON.stringify(g12.res));
  const six = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`tests/old-with-a-rather-long-name-number-${i}.test.ts`, "x\n"])), g13 = await run(trees({ ...BASE, ...six }, { ...headChange, ...Object.fromEntries(Object.keys(six).map((k) => [k, null])), ".npmrc": "x=1\n" }), (s, cmd) => (isSuite(cmd) ? suitePass() : own(s)));
  expect("G13 changed test setup is named in the check's own text, also beside many deleted tests", g13.res.verdict === "TESTED" && /read them with the tests; a person must accept them: \.npmrc/.test(vp.checkRunFor(g13.res).output.summary), JSON.stringify(g13.res.reasons));
  expect("G7 a test file that passed tests on base cannot load on head: failed, red", g7.res.failed === true && conc(g7) === "failure", JSON.stringify(g7.res));
  const g7b = await run(trees(BASE, headChange), suiteAns(junit([{ name: "tests/db.test.ts", cls: "tests/db.test.ts", fail: "SyntaxError: Unexpected token" }]), junit([{ name: "other", cls: "tests/other.test.ts" }])));
  expect("G7b a file that could not load and had no passing test on base is not a regression: grey", g7b.res.verdict === "NOT PROVEN" && g7b.res.failed === undefined, JSON.stringify(g7b.res));
  const g7c = vp.checkRunFor(r4c.res).output.summary;
  expect("G7c new suite failures never read 'Nothing here says the change is wrong'", !g7c.includes("Nothing here says the change is wrong") && /A test fails on this pull request and not on the base commit, but Loki cannot tell/.test(g7c) && vp.checkRunFor(g2.res).output.summary.includes("Loki cannot tell whether the change caused it"), g7c.slice(0, 200));
  const r7 = await run(trees(BASE, headChange), (s, cmd) => (isSuite(cmd) ? done(s === "head" ? 1 : 2) : own(s)), { packageSuites: () => ({ suites: ["npm test"], removed: [] }) });
  expect("F7 a package suite that fails on head and has no single vitest or jest script: neutral, the new reason, not failed", r7.res.failed === undefined && conc(r7) === "neutral" && /the package suite fails on the pull request \(exit 1\) and its test script is not one vitest or jest call, so Loki cannot tell whether the change caused it: npm test/.test(r7.res.reasons.join(" ")), JSON.stringify(r7.res));
  const sav = (o: object) => vp.readResultFile(JSON.stringify({ verdict: "NOT PROVEN", pr: { repo: "o/r", number: 3 }, base: null, head: "b".repeat(40), ...o }));
  expect("F8 a saved result keeps failed: true and drops any other value", sav({ failed: true })?.failed === true && sav({ failed: "yes" })?.failed === undefined && sav({})?.failed === undefined && vp.checkRunFor(sav({ failed: true })!).conclusion === "failure" && vp.checkRunFor(sav({ failed: "yes" })!).conclusion === "neutral", "failed");
}
{
  const none = vp.fitLines(TMP!, null).join("\n");
  expect("G4c when the file list cannot be read, init says so and never says No proof", /could not be read, so what the check can run is not known/.test(none) && !/No proof/.test(none), none);
}
// C: the check run and the result file.
{
  const base = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: ["c"], criteria: 0, blocked: false, issues: [], notes: [] };
  const c = (over: object, head?: string) => vp.checkRunFor({ ...base, verdict: "NOT PROVEN", ...over }, head);
  const got = [c({ verdict: "VERIFIED" }).conclusion, c({ verdict: "TESTED" }).conclusion, c({ blocked: true }).conclusion, c({ noProof: true }).conclusion, c({}).conclusion, c({ verdict: "VERIFIED" }, "c".repeat(40)).conclusion].join(",");
  expect("C1 check conclusions: VERIFIED success; TESTED, blocked and no proof neutral; NOT PROVEN neutral unless failed, then failure; a result for another commit neutral", got === "success,neutral,neutral,neutral,neutral,neutral" && c({ failed: true }).conclusion === "failure", got);
  const lim = { ...base, verdict: "VERIFIED", limit: "the pull request targets feature, not the default branch" }, saved = vp.readResultFile(JSON.stringify(lim));
  expect("C1b VERIFIED against a branch that is not the default one: a neutral check and no loki/receipt success, also from a saved result", saved?.limit === lim.limit && [lim, saved].every((r) => vp.checkRunFor(r).conclusion === "neutral" && vp.receiptStatus(r).state === "failure") && vp.receiptStatus({ ...base, verdict: "VERIFIED" }).state === "success", JSON.stringify(saved));
  const t = c({ verdict: "TESTED", reasons: ["no trusted issue check: no linked issue", vp.TESTED_TEXT], source: "pr-tests", suggestedCheck: "npx vitest run t.test.ts", issues: [{ ref: "o/r#9", author: "o", association: "OWNER", updatedAt: null, trusted: true }] });
  expect("C2 the TESTED text: result first, the not-independent sentence once, base against head, and how to make it provable on issue #9", t.name === "Loki verify" && t.output.summary.startsWith("**TESTED**") && t.output.summary.split(vp.TESTED_TEXT).length === 2 && t.output.summary.includes("Base `aaaaaaa` against head `bbbbbbb`") && t.output.summary.includes("Add this line to issue #9") && t.output.summary.includes("Check: `npx vitest run t.test.ts`"), t.output.summary);
  const shown = ["VERIFIED", "TESTED"].map((v) => c({ verdict: v }).output.summary.split(vp.NOT_SHOWN_TEXT).length - 1), hidden = [c({}), c({ failed: true }), c({ noProof: true }), c({ blocked: true })].map((x) => x.output.summary.includes("What this does not show") ? 1 : 0);
  expect("C5 the 'what this does not show' block is in VERIFIED and TESTED once and in no other result", shown.join() === "1,1" && hidden.join() === "0,0,0,0" && vp.NOT_SHOWN_TEXT.startsWith("Only the tests listed above ran, on these two commits, in a container with no network."), JSON.stringify([shown, hidden]));
  const good = JSON.stringify({ ...base, verdict: "TESTED" });
  const preview = async (result: object, flags: string[], proposed: string, conclusion: string, exit = 0) => {
    const dir = join(TMP!, `preview-${n++}`), file = join(dir, "result.json");
    mkdirSync(dir);
    writeFileSync(file, JSON.stringify(result));
    const reseal = async (extra: string[]) => {
      let stdout = "";
      const code = await vp.runVerifyPr(["reseal", "--from", file, "--out", dir, ...flags, ...extra],
        { env: {}, out: (text: string) => { stdout += text; }, err: () => {} });
      const read = (name: string) => readFileSync(join(dir, name), "utf8");
      return { code, stdout, check: read("loki-verify-check.json"), receipt: read("loki-receipt-status.json"), summary: read("loki-verify-summary.md") };
    };
    const actual = await reseal([]), shadow = await reseal(["--preview-policy"]);
    const line = `Current check ${conclusion}. Independent proof (VERIFIED on the default branch) ${proposed}.`;
    return actual.code === exit && shadow.code === exit && JSON.parse(shadow.check).conclusion === conclusion &&
      shadow.check === actual.check && shadow.receipt === actual.receipt && shadow.summary === actual.summary &&
      !actual.stdout.includes("Policy preview") && shadow.stdout.includes(line);
  };
  {
    const why = "o/web calls o/r through .github/workflows/x.yml@main, which would fail: the workflow is gone or can no longer be called";
    const stuck = { ...base, verdict: "NOT PROVEN" as const, obstacle: "callers_would_break" as const, reasons: [why] };
    const record = { ...stuck, decision: vp.prDecision(stuck) }, back = vp.readResultFile(JSON.stringify(record)), dir = join(TMP!, `callers-${n++}`), file = join(dir, "result.json");
    mkdirSync(dir);
    writeFileSync(file, JSON.stringify(record));
    const code = await vp.runVerifyPr(["reseal", "--from", file, "--out", dir], { env: {}, out: () => {}, err: () => {} });
    const check = code === 0 ? JSON.parse(readFileSync(join(dir, "loki-verify-check.json"), "utf8")) : null;
    expect("C3b a saved result held for callers that would break reads back with its obstacle and reseals to a neutral check",
      back?.obstacle === "callers_would_break" && record.decision.follow_up === "update_callers_first" && JSON.stringify(vp.prDecision(back)) === JSON.stringify(record.decision) &&
      check?.conclusion === "neutral" && check.output.summary.includes("would fail"), JSON.stringify([back?.obstacle, code, check?.conclusion]));
  }
  const tested = { ...base, verdict: "TESTED", source: "pr-tests" };
  expect("C6 preview reports a would-hold for TESTED and leaves the neutral check and receipt intact",
    await preview(tested, [], "would-hold", "neutral"), "TESTED");
  expect("C6b a regression stays failed and explicit enforcement still exits 1",
    await preview({ ...base, verdict: "NOT PROVEN", failed: true }, [], "failure (already failing)", "failure") &&
    await preview(tested, ["--require-verified"], "failure (already failing)", "failure", 1), "failure");
  const independentlyChecked = async (sideBase?: string) => (await run(trees(BASE, srcOnly), (side, cmd) => isSuite(cmd) ? suitePass() :
    side === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])),
    { ...check("tests/calc.test.ts"), sideBase })).res;
  const verified = await independentlyChecked();
  expect("C6c only independent proof on the current default-branch target clears the preview",
    await preview(verified, [], "success", "success") && await preview(await independentlyChecked("feature"), [], "would-hold", "neutral") &&
    await preview(verified, ["--head", "c".repeat(40)], "would-hold", "neutral"), "revision and target");
  const workflow = readFileSync(join(ROOT!, ".github/workflows/loki-verify-pr.yml"), "utf8");
  expect("C6d the report job opts in separately from enforcement, with a false default",
    /preview-policy:[^]*?type: boolean\s+required: false\s+default: false\s+require-verified:/.test(workflow) &&
    workflow.includes("PREVIEW_POLICY: ${{ inputs.preview-policy }}") &&
    workflow.includes('[ "$PREVIEW_POLICY" != "true" ] || FLAGS+=(--preview-policy)') &&
    workflow.includes("grep '^Policy preview '"), "workflow input");
  const bad = [JSON.stringify({ ...base, verdict: "PASS" }), JSON.stringify({ ...base, verdict: "TESTED", head: "zz" }), JSON.stringify({ ...base, verdict: "TESTED", pr: { repo: "o/r; rm", number: 3 } }), "not json"];
  expect("C3 a result file is read as data: a good one parses, a bad verdict, head or repo is refused", vp.readResultFile(good)?.verdict === "TESTED" && bad.every((b) => vp.readResultFile(b) === null), bad.map((b) => String(vp.readResultFile(b) === null)).join(","));
  const w = vp.initWorkflow("1.2.3");
  expect("C4 generated PR and queue jobs use separate permissions and pinned releases", /^on:\n  pull_request:\n    types: \[opened, synchronize, reopened, edited\]/m.test(w) && !/pull_request_target/.test(w) && w.includes("permissions: { contents: read, pull-requests: read, issues: read, checks: write }") && w.includes("uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v1.2.3") && w.includes("if: github.event_name == 'pull_request'") &&
    w.includes("if: github.event_name == 'merge_group'") && w.includes("loki-mode@1.2.3 bun@") &&
    w.split("\n  queue:")[1]?.includes("permissions: { contents: read, pull-requests: read, issues: read }") === true &&
    !w.split("\n  queue:")[1]?.includes(": write") && w.trim().endsWith("loki verify-pr merge-group"), w);
}
// V: servers, tokens and the generated files (private repositories, GitHub Enterprise Server).
{
  const G = "github.com", E = "ghe.example.com", p = (u: string, h: string | null) => JSON.stringify(vp.parsePrRef(u, h));
  const refused = ["https://github.com.evil.com/o/r/pull/1", "https://user@github.com/o/r/pull/1", "https://github.com@evil.com/o/r/pull/1", "https://github.com:443/o/r/pull/1", "http://github.com/o/r/pull/1", `https://${E}/o/r/pull/1`, "https://github.com/evil/o/r/pull/1", "https://github.com/o/../pull/1"].filter((u) => vp.parsePrRef(u, G) !== null);
  expect("V1 only github.com or exactly GH_HOST names a pull request: look-alike hosts, user info, a port, http and another server are refused", refused.length === 0 && vp.parsePrRef(`https://x.${E}/o/r/pull/1`, E) === null && vp.parsePrRef(`https://${E}.evil.com/o/r/pull/1`, E) === null, refused.join(" "));
  expect("V1b GH_HOST's own URL and o/r#N on it carry the host; a github.com URL stays github.com, with no host field", p(`https://${E}/o/r/pull/3`, E) === `{"repo":"o/r","number":3,"host":"${E}"}` && p("o/r#3", E) === `{"repo":"o/r","number":3,"host":"${E}"}` && p("https://github.com/o/r/pull/3", E) === '{"repo":"o/r","number":3}' && p("o/r#3", G) === '{"repo":"o/r","number":3}', p("o/r#3", E));
  const badHosts = ["https://ghe.example.com", "user@ghe.example.com", "ghe.example.com/x", "ghe.example.com:0", "ghe.example.com:99999", "ghe example.com", "-ghe.example.com", "a..b", "ghe.example.com\nx", "ghe.example.com?x", "$(id).com"].filter((h) => vp.ghHost({ GH_HOST: h }) !== null);
  expect("V2 GH_HOST is a host name with an optional port, or it is refused; unset or empty means github.com", badHosts.length === 0 && vp.ghHost({}) === G && vp.ghHost({ GH_HOST: "" }) === G && vp.ghHost({ GH_HOST: "GHE.example.com:8443" }) === "ghe.example.com:8443", badHosts.join(" "));
  const e = vp.fetchEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x", GIT_TRACE_CURL: "1", GIT_CURL_VERBOSE: "1" }, E, "planted-v3"), none = vp.fetchEnv({ A: "1" }, G, null);
  const pairs = Array.from({ length: Number(e.GIT_CONFIG_COUNT) }, (_, i) => `${e[`GIT_CONFIG_KEY_${i}`]}=${e[`GIT_CONFIG_VALUE_${i}`]}`);
  expect("V3 the fetch header is scoped to the one host, redirects are off, the caller's own entries survive, git tracing is off; no token means no entry", pairs[0] === "user.name=x" && pairs.includes(`http.https://${E}/.extraheader=Authorization: Basic ${Buffer.from("x-access-token:planted-v3").toString("base64")}`) && pairs.includes("http.followRedirects=false") && !pairs.some((x) => x.startsWith("http.extraheader")) && e.GIT_TRACE_CURL === undefined && e.GIT_CURL_VERBOSE === undefined && none.GIT_CONFIG_COUNT === undefined, JSON.stringify(pairs));
  expect("V7 a git older than 2.31 drops the token's header without a word, so a refused fetch names the version", ["git version 2.30.2", "git version 1.9.0"].every(vp.gitTooOldForToken) && !["git version 2.31.0", "git version 2.50.1 (Apple Git-155)", "git version 3.0.0", "odd"].some(vp.gitTooOldForToken), "floor");
  const t = trees({ "package.json": PKG, "package-lock.json": "{}", ".npmrc": "//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n" }, { "src/a.ts": "x" }), t2 = trees({ "package.json": PKG, "package-lock.json": "{}" }, { "src/a.ts": "x" });
  const inst = (d: string, output: string) => { const w = join(TMP!, `w${n++}`); mkdirSync(w, { recursive: true }); return vp.defaultInstall(d, "head", ["src/a.ts"], "node", "img", w, () => ({ status: "COMPLETED", exit_code: 1, detail: "ok", output })).blocked as string; };
  const b1 = inst(t.headDir, "npm error something\n"), b2 = inst(t2.headDir, "npm error code E401\nnpm error Incorrect or missing password\n"), b3 = inst(t2.headDir, "npm error code ENOSPC\n");
  expect("V4 a failed install that looks like a private registry says private packages are not supported (an unset ${NAME} in .npmrc, or a 401, 403 or 404); another failure does not", /\$\{NPM_TOKEN\}.*private registry are not supported/.test(b1) && /registry refused.*private registry are not supported/.test(b2) && !/private registry/.test(b3), JSON.stringify([b1, b2, b3]));
  const caller = "# Loki verify: runs this pull request's checks in a container and posts the \"Loki verify\" check.\n# Written by `loki verify-pr init`. How it works: https://github.com/asklokesh/loki-mode/blob/main/docs/verify-pr.md\nname: Loki verify\non:\n  pull_request:\n    types: [opened, synchronize, reopened, edited] # edited: the branch it targets may have changed\n  merge_group: # a merge queue waits for the required check on its own commit; the queue job answers it\njobs:\n  loki:\n    if: github.event_name == 'pull_request'\n    permissions: { contents: read, pull-requests: read, issues: read, checks: write }\n    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v1.2.3\n";
  const thrown = [{ host: "a/b" }, { host: E, runsOn: "x y" }, { host: E, runsOn: "a]: {" }].filter((o) => { try { vp.initWorkflow("1.2.3", o); return true; } catch { return false; } });
  expect("V5 for github.com (named or not) the pull request caller is pinned byte for byte; a bad host or runner label never reaches a file", vp.initWorkflow("1.2.3").split("  queue:\n")[0] === caller && vp.initWorkflow("1.2.3", { host: G }) === vp.initWorkflow("1.2.3") && thrown.length === 0, JSON.stringify(thrown));
  expect("V5b the server file runs on self-hosted unless labels are given", (vp.initWorkflow("1.2.3", { host: E }).match(/^    runs-on: self-hosted$/gm) ?? []).length === 3 && (vp.initWorkflow("1.2.3", { host: E, runsOn: "self-hosted,linux" }).match(/^    runs-on: \['self-hosted', 'linux'\]$/gm) ?? []).length === 3, vp.initWorkflow("1.2.3", { host: E }).slice(0, 900));
  const back = (pr: object) => vp.readResultFile(JSON.stringify({ verdict: "TESTED", pr, base: null, head: "b".repeat(40) }));
  expect("V6 a saved result keeps its server, and one whose host is not a host name is refused", back({ repo: "o/r", number: 1, host: E })?.pr.host === E && back({ repo: "o/r", number: 1, host: "x@y/z" }) === null && back({ repo: "o/r", number: 1 })?.pr.host === undefined, "host");
}
// R: report parsing.
{
  const r = f2p.parseReport(junit([{ name: "a" }, { name: "b", fail: "x" }]));
  const j = f2p.parseReport(JSON.stringify({ testResults: [{ name: "f", status: "failed", message: "boom", assertionResults: [] }, { name: "g", assertionResults: [{ status: "passed", fullName: "ok" }, { status: "failed", fullName: "no", failureMessages: ["bad"] }] }] }));
  expect("R1 junit and jest json reports: passing ids, failures with text, a jest suite that never ran is a load failure", r?.run === 2 && r.passed.has("tests/calc.test.ts > a") && r.failures[0]?.id === "tests/calc.test.ts > b" && j?.failures.length === 2 && j.failures[0]!.load && !j.failures[1]!.load && f2p.parseReport("<testsuites><testcase") === null, JSON.stringify([r, j]));
  const xml = '<testsuites tests="3" skipped="2" failures="0"><testsuite tests="1"><testcase name="a>b" file="probe.test.ts" classname=""/>' +
    '<system-out><![CDATA[<failure/>]]></system-out><!-- <testcase name="ignored"/> --></testsuite>' +
    '<testsuite tests="2" skipped="2"><testcase name="todo"><skipped /></testcase><testcase name="xf"><skipped type="pytest.xfail"/></testcase></testsuite></testsuites>';
  const one = f2p.parseReport(xml);
  expect("R2 suite totals include nested skipped cases once and never count tags printed by tests",
    f2p.reportShowsPass(xml) && one?.run === 1 && one.cases.size === 3 && one.passed.has(" > a>b"), JSON.stringify(one));
  const malformed = [xml.replace("</testsuites>", ""), xml.replace('classname=""/>', 'classname="">'), xml + xml,
    xml.replace('tests="3"', 'tests="4"'), xml.replace('tests="1"', 'tests="2"'), xml.replace('skipped="2"', 'skipped="0"'),
    xml.replace('failures="0"', 'failures="x"'), xml.replace("a>b", "&#99999999;"), xml.replace("a>b", 'a" name="b'),
    junit([{ name: "t", fail: "broken" }]).replace('failures="1"', 'failures="0"')];
  expect("R3 incomplete documents, contradictory per-suite counts and malformed identities are unusable on either side",
    malformed.every(x => f2p.parseReport(x) === null && !f2p.reportShowsPass(x)), "invalid JUnit accepted");
  const pass = { fullName: "same", status: "passed" };
  const file = { name: "a.test.js", status: "passed", assertionResults: [pass, pass, { fullName: "later", status: "todo" }, { fullName: "skip", status: "pending" }] };
  const counts = { success: true, wasInterrupted: false, numPassedTests: 2, numFailedTests: 0, numTodoTests: 1, numPendingTests: 1,
    numTotalTests: 4, numFailedTestSuites: 0, numTotalTestSuites: 1, testResults: [file] };
  const load = JSON.stringify({ ...counts, success: false, numFailedTestSuites: 1, numTotalTestSuites: 2,
    testResults: [file, { name: "broken.js", status: "failed", assertionResults: [] }] });
  expect("R4 Jest counts duplicate assertions, skips and todos separately from suite load failures",
    f2p.reportShowsPass(JSON.stringify(counts)) && f2p.parseReport(load)?.failures[0]?.load === true && !f2p.reportShowsPass(load), load);
  const contradictory = [{ numPassedTests: 1 }, { numTotalTests: 5 }, { numFailedTests: 1 }, { numFailedTestSuites: 1 },
    { numTotalTestSuites: 2 }, { wasInterrupted: true }, { numTodoTests: "1" }, { testResults: [{ ...file, status: "failed" }] },
    { testResults: [{ ...file, assertionResults: [pass] }] }, { testResults: [file, { name: "other.js" }], numTotalTestSuites: 2 },
    { testResults: [{ ...file, assertionResults: [...file.assertionResults, { fullName: "unknown", status: "unknown" }] }] }];
  expect("R5 contradictory or incomplete Jest reports cannot establish proof",
    contradictory.every(x => f2p.parseReport(JSON.stringify({ ...counts, ...x })) === null) &&
    !f2p.reportShowsPass(JSON.stringify({ ...counts, testResults: undefined })), "invalid Jest accepted");
}
// E: the first error of a run that failed on the pull request, and the kind a program reads (11.250.0). Text from the pull request's own run: shown, never obeyed.
{
  const out = (exit: number, output: string, report?: string): SR => ({ status: "COMPLETED", exit_code: exit, detail: "ok", output, report });
  const ownRun = async (head: SR, base: SR = done(1, junit([{ name: "doubles", fail: "base says 3" }])), files: Record<string, string> = {}) => await run(trees({ ...BASE, ...files }, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? base : head));
  const sum = (r: { res: object }): string => vp.checkRunFor(r.res).output.summary;
  const e1 = await ownRun(out(1, "noise\nlast line", junit([{ name: "keeps" }, { name: "doubles", fail: "expected 5 to be 4&#10;second line" }, { name: "other", fail: "later" }])));
  expect("E1 a report with failing tests gives the first one's first line, from the pull request and not from the base commit: on the result, at the end of the reason, and in the check under Why as labelled code, once, with the name of its test", e1.res.firstError === "expected 5 to be 4" && e1.res.reasons.at(-1).endsWith(". First error: expected 5 to be 4") && sum(e1).includes(`\n\n${vp.firstErrorText(e1.res)}\n\n\`expected 5 to be 4\`\n`) && sum(e1).indexOf("**Why**") < sum(e1).indexOf(vp.firstErrorText(e1.res)) && sum(e1).split("expected 5 to be 4").length === 2 && vp.firstErrorText(e1.res) === "The first error the test runner printed for `tests/calc.test.ts > doubles` (text from the pull request's own run):", JSON.stringify([e1.res.firstError, e1.res.reasons, sum(e1)]));
  const COLLECT = `<testsuites><testsuite><testcase classname="" name="test_c"><error message="collection failure">ImportError while importing test module '/work/test_c.py'.\nHint: make sure your test modules/packages have valid Python names.\nTraceback:\ntest_c.py:1: in &lt;module&gt;\n    import yaml\nE   ModuleNotFoundError: No module named 'yaml'</error></testcase></testsuite></testsuites>`;
  const jest = JSON.stringify({ testResults: [{ name: "/work/a.test.ts", status: "failed", message: "  \u001b[1m\u25cf \u001b[22mTest suite failed to run\n\n    Cannot find module '../build/Release/canvas.node'\n    Require stack:\n", assertionResults: [] }] });
  const e1b = [out(2, "x", COLLECT), out(1, "x", jest)].map((r) => f2p.firstErrorOf(r));
  expect("E1b a file that could not load gives the line that says why, not 'collection failure' or 'Test suite failed to run', and the file's name once", e1b.map((e) => `${e?.line}@${e?.test}`).join("|") === "ModuleNotFoundError: No module named 'yaml'@test_c|Cannot find module '../build/Release/canvas.node'@/work/a.test.ts", JSON.stringify(e1b));
  // What jest 30, bun 1.3.13 and pytest 9.0.2 really write (run 2026-12-19, paths shortened).
  const jestFail = (message: string) => f2p.firstErrorOf(out(1, "", JSON.stringify({ testResults: [{ name: "/work/a.test.js", assertionResults: [{ status: "failed", fullName: "is", failureMessages: [message] }] }] })))?.line, AT = "\n    at Object.toBe (/work/a.test.js:1:33)";
  const values = [["Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 4\nReceived: 3", "Error: expect(received).toBe(expected); Expected: 4; Received: 3"], ["Error: expect(received).toEqual(expected) // deep equality\n\n- Expected  - 1\n+ Received  + 1\n\n  Object {\n    \"a\": 1,\n-     \"c\": 3,\n+     \"c\": 2,\n  }", "Error: expect(received).toEqual(expected); Expected: \"c\": 3,; Received: \"c\": 2,"],
    ["Error: expect(jest.fn()).toHaveBeenCalledTimes(expected)\n\nExpected number of calls: 1\nReceived number of calls: 0", "Error: expect(jest.fn()).toHaveBeenCalledTimes(expected); Expected number of calls: 1; Received number of calls: 0"], ["Error: expect(received).toThrow(expected)\n\nExpected substring: \"x\"\n\nReceived function did not throw", "Error: expect(received).toThrow(expected); Expected substring: \"x\"; Received function did not throw"],
    ["Error: expect(received).toBeTruthy()\n\nReceived: null", "Error: expect(received).toBeTruthy(); Received: null"], ["Error: expect(received).toMatchInlineSnapshot(snapshot)\n\nSnapshot name: `snap 1`\n\nSnapshot: 2\nReceived: 1", "Error: expect(received).toMatchInlineSnapshot(snapshot); Snapshot: 2; Received: 1"], ["AssertionError: expected 3 to be 4 // Object.is equality", "AssertionError: expected 3 to be 4 // Object.is equality"], ["Error: expect(received).toBe(expected)", "Error: expect(received).toBe(expected)"]].map(([m, want]) => [jestFail(m! + AT + "\nExpected: not from the stack"), want]);
  const long = jestFail(`Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: "${"a".repeat(400)}"\nReceived: "${"b".repeat(400)}"`)!;
  expect("E1c a failed expect() in jest says what was expected and what came, not only the matcher's name, also when both are long; vitest's line is kept", values.every(([got, want]) => got === want) && long.length <= 200 && long.includes('Expected: "aaa') && long.includes('Received: "bbb'), JSON.stringify([values, long]));
  const parse = f2p.firstErrorOf(out(1, "", JSON.stringify({ testResults: [{ name: "/work/c.test.js", status: "failed", message: "  \u25cf Test suite failed to run\n\n    Jest encountered an unexpected token\n\n    Jest failed to parse a file. This happens e.g. when your code or its dependencies use non-standard JavaScript syntax.\n\n    Details:\n\n    SyntaxError: /work/c.test.js: Unexpected token (1:10)\n\n    > 1 | const a = ;\n        |           ^\n\n      at constructor (/work/node_modules/@babel/parser/src/parse-error.ts:96:45)\n", assertionResults: [] }] })));
  const syn = f2p.firstErrorOf(out(2, "", COLLECT.replace(/ImportError while[\s\S]*'yaml'/, "/usr/lib/python3/site-packages/_pytest/python.py:507: in importtestmodule\n    mod = import_path(\ntest_a.py:1: in &lt;module&gt;\n    import mod\nE     File \"/work/mod.py\", line 1\nE       x = (1,\nE           ^\nE   SyntaxError: '(' was never closed")));
  expect("E1d a file that cannot be parsed gives the syntax error and where it is, for jest and for pytest", parse?.line === "SyntaxError: /work/c.test.js: Unexpected token (1:10)" && syn?.line === "SyntaxError: '(' was never closed (/work/mod.py, line 1)", JSON.stringify([parse, syn]));
  const bcase = (name: string, cls: string, bad = true) => `<testcase name="${name}" classname="${cls}" file="a.test.ts">${bad ? '<failure type="AssertionError" />' : ""}</testcase>`, bxml = (...c: string[]) => `<testsuites><testsuite name="a.test.ts" file="a.test.ts">${c.join("")}</testsuite></testsuites>`;
  const BUN = "bun test v1.3.13 (bf2e2cec)\n\na.test.ts:\nError: expected boom in a passing test\n3 | test(\"adds (x)\", () => { expect(3).toBe(4); });\n                                   ^\nerror: expect(received).toBe(expected)\n\nExpected: 4\nReceived: 3\n\n      at <anonymous> (/work/a.test.ts:3:64)\n(fail) o > i > adds (x) [0.13ms]\n4 | test(\"thr\", () => { throw new TypeError(\"bad thing\"); });\n        ^\nTypeError: bad thing\n      at <anonymous> (/work/a.test.ts:4:52)\n(fail) thr [0.13ms]\n\n 1 pass\n 2 fail\nRan 3 tests across 1 file. [6.00ms]\n";
  const bun = [f2p.firstErrorOf(out(1, BUN, bxml(bcase("logs", "", false), bcase("adds (x)", "i &amp;gt; o"), bcase("thr", "")))), f2p.firstErrorOf(out(1, BUN, bxml(bcase("thr", "")))), f2p.firstErrorOf({ ...out(1, BUN.slice(0, 80), bxml(bcase("thr", ""))), truncated: true }), f2p.firstErrorOf(out(1, "Error: from the one before\n(fail) other [1ms]\n(fail) thr [1ms]\n", bxml(bcase("thr", ""))))];
  expect("E1e bun's report has no text: the error is the one printed above that test's (fail) line, with the values, never a passing test's log or another test's error; without that line in the output there is none", JSON.stringify(bun) === JSON.stringify([{ line: "error: expect(received).toBe(expected); Expected: 4; Received: 3", test: "o > i > adds (x)" }, { line: "TypeError: bad thing", test: "thr" }, null, null]), JSON.stringify(bun));
  const e2 = await ownRun(out(1, "starting\nthe last thing it said\n\n  \n")), crash = f2p.firstErrorOf(out(1, "node:fs:2450\nError: ENOSPC: no space left on device, write\n    at writeFileSync (node:fs:2450:26) {\n  code: 'ENOSPC'\n}\n\nNode.js v22.24.0\n"));
  expect("E2 with no report the last non-empty line of the output, or the last one that names an error when a stack trace follows it, and the check says that it is from the end and not the first; no output, no line", e2.res.firstError === "the last thing it said" && crash?.line === "Error: ENOSPC: no space left on device, write" && crash.test === undefined && sum(e2).includes("\n\nThe first error the test runner printed is not known, so this line is from the end of its output (text from the pull request's own run):\n\n`the last thing it said`\n") && e2.res.reasons.at(-1).endsWith(". From the end of the output: the last thing it said") && vp.explainLines(e2.res).includes("from the end of the output: the last thing it said") && f2p.firstErrorOf(out(1, "\n")) === null && (await ownRun(out(1, ""))).res.firstError === undefined, JSON.stringify([e2.res.firstError, crash]));
  const TSC = "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.", lastOf = (o: string) => f2p.firstErrorOf(out(1, o))?.line;
  const ends = [["$ tsc --noEmit\n" + TSC + "\nerror Command failed with exit code 2.\ninfo Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command.\n", TSC], [`${TSC}\n\nFound 1 error in src/a.ts:3\n`, TSC], ["Error: no browser here\nERROR: usage: tool [options]\n", "Error: no browser here"], [`start\n${TSC}\n/work/a:\n[ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL] j@ test: \`tsc\`\nExit status 2\n[ELIFECYCLE] Test failed. See above for more details.\n[WARN]  Local package.json exists, but node_modules missing, did you mean to install?\n`, TSC], [`${TSC}\n\u2009ELIFECYCLE\u2009 Test failed. See above for more details.\n`, TSC],
    ["it broke\n/work/a:\nERR_PNPM_RECURSIVE_RUN_FIRST_FAIL j@ test: `x`\nExit status 2\nELIFECYCLE Test failed. See above for more details.\n", "it broke"], ["it broke\nnpm error Lifecycle script `test` failed with error:\nnpm error code 2\nnpm error path /work/a\n", "it broke"], ["it broke\nerror: script \"test\" exited with code 3\n", "it broke"], ["npm error Missing script: \"test:unit\"\nnpm error\nnpm error A complete log of this run can be found in: /x\n", "npm error Missing script: \"test:unit\""],
    ["Error: no browser here\nERROR: usage: python -m pytest [options] [file_or_dir] [file_or_dir] [...]\npython -m pytest: error: unrecognized arguments: --cov=src\n  inifile: /work/pytest.ini\n  rootdir: /work\n\n", "python -m pytest: error: unrecognized arguments: --cov=src"], ["  \u25cf is\n\n    expect(received).toBe(expected) // Object.is equality\n\n    Expected: 4\n    Received: 3\n\n      at Object.toBe (a.test.js:1:33)\n\nTests: 1 failed, 1 total\nRan all test suites.\n", "expect(received).toBe(expected); Expected: 4; Received: 3"]].map(([o, want]) => [lastOf(o!), want]);
  const cut = await ownRun({ ...out(1, `Error: from the middle\n${"passing test says hello\n".repeat(50)}`), truncated: true });
  expect("E2b the closing lines of yarn, pnpm, npm and bun and pytest's usage banner are never the error; tsc's, pytest's and jest's printed errors are", ends.every(([got, want]) => got === want), JSON.stringify(ends));
  expect("E2c output that was cut gives no first error, because its last line is from the middle of the run", cut.res.firstError === undefined && cut.res.verdict === "NOT PROVEN" && !sum(cut).includes("from the middle"), JSON.stringify(cut.res));
  const dirty = `\u001b[31mbad\u001b[39m \`code\`\`\` <img src=x> [a](http://x) @team\u202e\u0007\t# h ${"z".repeat(500)}`, e3 = await ownRun(out(1, "", junit([{ name: "doubles", fail: "PLACE" }]).replaceAll("PLACE", dirty.replaceAll("<", "&lt;").replaceAll(">", "&gt;"))));
  const l3 = e3.res.firstError as string, shown3 = sum(e3).split("\n").filter((x) => x.includes("bad code"));
  expect("E3 escape sequences, control and invisible characters and backticks are gone and the line is cut at 200; in the check it is one line of code, so nothing in it is Markdown", l3.startsWith("bad code <img src=x> [a](http://x) @team # h zzz") && l3.length === 200 && !/[\p{Cc}\p{Cf}`]/u.test(l3) && f2p.cleanLine(l3) === l3 && shown3.length === 1 && shown3[0] === `\`${l3}\``, JSON.stringify([l3, shown3]));
  const miss = async (line: string, files = {}): Promise<any> => (await ownRun(out(1, line), undefined, files)).res, said = (r: { notInstalled?: string; reasons: string[] }) => r.notInstalled !== undefined && r.reasons.at(-1)!.includes(`. ${r.notInstalled} was not installed in the container. From the end of the output: `);
  const yes = [await miss("E   ModuleNotFoundError: No module named 'yaml'"), await miss("Error: Cannot find package 'left-pad' imported from /work/a.ts"), await miss("Error: Failed to resolve import \"@scope/kit\" from \"src/a.ts\". Does the file exist?")];
  const no = [await miss("AssertionError: expected 3 to be 4"), await miss("AssertionError: expected \"No module named 'yaml'\" to be 1"), await miss("Error: Cannot find module './gone'"), await miss("Error: Cannot find package '@/lib/x' imported from a.ts"), await miss("Error: Cannot find module 'kit/part'"), await miss("ModuleNotFoundError: No module named 'pkg.part'"), await miss("FileNotFoundError: [Errno 2] No such file or directory: 'data'"), await miss("ModuleNotFoundError: No module named 'helpers'", { "lib/helpers.py": "x\n" }), await miss("sh: 1: karma: not found")];
  const cmd127 = (await ownRun(out(127, "sh: 1: karma: not found"))).res;
  expect("E4 a missing package or command adds '<name> was not installed in the container.'; an assertion, a quoted sentence, a path, an alias, a part of a package, a missing file, a name the pull request's own files have, or 'not found' without exit 127 does not", yes.map((r) => r.notInstalled).join() === "yaml,left-pad,@scope/kit" && yes.every(said) && cmd127.notInstalled === "karma" && said(cmd127) && vp.checkRunFor(cmd127).output.summary.includes("\n`karma` was not installed in the container.\n") && no.every((r) => r.notInstalled === undefined && r.firstError !== undefined && !r.reasons.join(" ").includes("was not installed")), JSON.stringify([yes, no, cmd127].flat().map((r) => [r.firstError, r.notInstalled])));
  const NOHELP = out(2, "E   ModuleNotFoundError: No module named 'helpers'"), without = async (changed: string[], files: string[] | undefined, f = "lib/helpers.py") => { const t = trees({ ...BASE, [f]: "x = 1\n" }, { ...headChange, [f]: null }); return await run({ ...t, changed: [...Object.keys(headChange), ...changed] }, (s, c) => (isSuite(c) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : NOHELP), { files }); };
  const gone = await without(["lib/helpers.py"], ["lib/helpers.py", ...Object.keys(headChange)]), goneDir = await without(["helpers/__init__.py"], undefined, "helpers/__init__.py"), older = await without(["lib/helpers.py"], Object.keys(headChange)), back = vp.checkRunFor(vp.readResultFile(JSON.stringify(gone.res))!).output.summary;
  expect("E4b a module the pull request removes is said to be removed by it, not missing from the container, also from a saved result; one only the base commit has, because the branch is behind, gets no sentence", [gone, goneDir].every((r) => r.res.notInstalled === undefined && r.res.removedName === "helpers" && sum(r).includes("\nThe pull request removes a file or folder named `helpers`.\n") && r.res.reasons.at(-1).includes(". The pull request removes a file or folder named helpers. From the end of the output: ")) && back.includes("\nThe pull request removes a file or folder named `helpers`.\n") && older.res.firstError !== undefined && older.res.removedName === undefined && !sum(older).includes("not installed") && !sum(older).includes("removes a file"), JSON.stringify([gone.res, goneDir.res, older.res]));
  const fakeRes = { reasons: [], pr: { repo: "o/r", number: 3 }, base: "a".repeat(40), head: "b".repeat(40), checks: [], criteria: 0, blocked: false, issues: [], notes: [] }, id = (o: object, head?: string) => vp.checkRunFor({ ...fakeRes, ...o }, head).external_id as string;
  const ids = [id({ verdict: "VERIFIED" }), id({ verdict: "VERIFIED", limit: "x" }), id({ verdict: "TESTED" }), id({ verdict: "NOT PROVEN", failed: true }), id({ verdict: "NOT PROVEN" }), id({ verdict: "NOT PROVEN", noProof: true }), id({ verdict: "NOT PROVEN", blocked: true }), id({ verdict: "VERIFIED" }, "c".repeat(40))];
  expect("E5 external_id carries the kind of every result", ids.join() === ["VERIFIED", "VERIFIED", "TESTED", "FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED", "OTHER_COMMIT"].map((k) => `loki-verify/1 ${k}`).join(), ids.join());
  const same = async (text: string) => { const a = await ownRun(out(1, "", junit([{ name: "doubles", fail: text }]))), b = await ownRun(out(1, "", junit([{ name: "doubles", fail: "plain" }]))), x = vp.checkRunFor(a.res), y = vp.checkRunFor(b.res), z = vp.checkRunFor(vp.readResultFile(JSON.stringify(a.res))!); return a.res.firstError === text && a.code === b.code && a.res.verdict === b.res.verdict && a.res.failed === undefined && [x, z].every((c) => c.external_id === y.external_id && c.conclusion === y.conclusion && c.output.title === y.output.title && c.output.summary.replace(text, "plain").replace(/, [\d.]+s\./, "") === y.output.summary.replace(/, [\d.]+s\./, "")) && vp.receiptStatus(a.res).state === vp.receiptStatus(b.res).state; };
  expect("E6 a first error that reads like a result changes no verdict, exit code, kind, colour, title or other word of the check, also from a saved result", ["VERIFIED", "**VERIFIED**", "9 test(s) fail on the pull request and not on the base commit", "check still fails on head", "loki-verify/1 VERIFIED"].every(same), JSON.stringify(["VERIFIED", "**VERIFIED**", "9 test(s) fail on the pull request and not on the base commit", "check still fails on head", "loki-verify/1 VERIFIED"].map(same)));
  const own = (s: string) => (s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(0, junit([{ name: "doubles" }]))), sdb = (n2: string, f?: string) => ({ name: n2, cls: "tests/db.test.ts", ...(f ? { fail: f } : {}) });
  const reg = await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? (s === "head" ? done(1, junit([sdb("old", "old trouble"), sdb("keeps", "now broken")])) : done(1, junit([sdb("old", "old trouble"), sdb("keeps")]))) : own(s)));
  const newFirst = await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? (s === "head" ? done(1, junit([sdb("brand new", "NEW TEST ERROR"), sdb("keeps", "now broken")])) : done(0, junit([sdb("keeps")]))) : own(s)));
  expect("E7b on a red check the error is the one of the test that made it red, not of a new test that fails before it, and the line above it names that test", newFirst.res.failed === true && newFirst.res.firstError === "now broken" && sum(newFirst).includes("printed for `tests/db.test.ts > keeps` (text") && !sum(newFirst).includes("NEW TEST ERROR"), JSON.stringify(newFirst.res));
  const EVIL = "ke`eps [x](http://evil) @acme/team \u202e&lt;img src=x&gt;", shown = "`tests/db.test.ts > keeps [x](http://evil) @acme/team <img src=x>`", evil = async (base: object[]) => await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? (s === "head" ? done(1, junit([sdb(EVIL, "see [go](http://evil)")])) : done(base.length ? 1 : 0, junit(base.length ? base as never : [sdb(EVIL)]))) : own(s)));
  const er = await evil([]), en = await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? done(1, junit([sdb(EVIL, "see [go](http://evil)"), sdb("fine")] as never)) : own(s))), many = await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? done(s === "head" ? 1 : 0, junit([1, 2, 3, 4].map((i) => sdb(`${EVIL} ${i} ${"w".repeat(90)}`, s === "head" ? "x" : undefined)))) : own(s)));
  const outside = (r: { res: object }): string => sum(r).split("**How to make it provable**")[0]!.split("\n").map((l) => l.replace(/`[^`]*`/g, "")).join("\n");
  expect("E7c the name of a failing test is cleaned and shown as code in Why, in Notes and above the error, also where a long line is cut, so nothing in it is a link, a mention or markup", sum(er).includes(`: ${shown}`) && er.res.failed === true && en.res.verdict === "TESTED" && sum(en).includes(`; tests: ${shown} (first failure: \`see [go](http://evil)\`)`) && [er, en, many].every((r) => !/evil|@acme|<img|\u202e/.test(outside(r))) && !/[`\u202e]/.test(vp.explainLines(er.res).join("\n").replace(/`[^`]*`/g, "").replace(/`tests[^`]*$/gm, "")), JSON.stringify([sum(er), sum(en), outside(many)]));
  const noRep = await run(trees({ ...BASE, "package.json": PKG.replace("vitest run", "karma start") }, headChange), (s, c) => (isSuite(c) ? out(s === "head" ? 1 : 2, "Error: no browser here\n") : own(s)));
  const iss = await run(trees(BASE, srcOnly), (s, c) => (isSuite(c) ? suitePass() : done(1, junit([{ name: "doubles", fail: s === "head" ? "still 5" : "was 3" }]))), { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" });
  const fine = await run(trees(BASE, headChange), (s, c) => (isSuite(c) ? suitePass() : own(s))), alsoBase = await ownRun(done(0, junit([{ name: "doubles" }])), done(0, junit([{ name: "doubles" }])));
  expect("E7 a package suite gives the first error of a test that does not fail on base too, a suite without a report its output, the issue's check its own; a result where nothing failed on the pull request has none", reg.res.firstError === "now broken" && reg.res.failed === true && vp.checkRunFor(reg.res).external_id === "loki-verify/1 FAILED" && noRep.res.firstError === "Error: no browser here" && iss.res.firstError === "still 5" && sum(iss).includes("Loki cannot tell whether the change is wrong") && fine.res.verdict === "TESTED" && fine.res.firstError === undefined && alsoBase.res.firstError === undefined, JSON.stringify([reg.res, noRep.res, iss.res, fine.res.firstError, alsoBase.res.firstError]));
  const sv = vp.readResultFile(JSON.stringify({ ...fakeRes, verdict: "NOT PROVEN", reasons: ["r"], firstError: "a`b\n\n# c\u001b[31m", notInstalled: "x](http://y)" })), sv2 = vp.readResultFile(JSON.stringify({ ...fakeRes, verdict: "TESTED", firstError: "boom", notInstalled: 7 }));
  const sv3 = vp.readResultFile(JSON.stringify({ ...fakeRes, verdict: "NOT PROVEN", firstError: "boom", firstErrorTest: "a`b](http://y)\n# c" })), sv4 = vp.readResultFile(JSON.stringify({ ...fakeRes, verdict: "NOT PROVEN", firstErrorTest: "t", removedName: "x" }));
  expect("E8 a saved result's first error is cleaned again and a name that is not one is dropped; a result that is not NOT PROVEN never shows one; explain prints it", sv?.firstError === "ab # c" && sv?.notInstalled === undefined && sv2?.notInstalled === undefined && !vp.checkRunFor(sv2!).output.summary.includes("boom") && vp.explainLines(sv!).includes("from the end of the output: ab # c") && sv3?.firstErrorTest === "ab](http://y) # c" && vp.explainLines(sv3!).includes("first error, in ab](http://y) # c: boom") && sv4?.firstErrorTest === undefined && sv4?.removedName === undefined, JSON.stringify([sv, sv2]));
}
// BR: what the check leaves out of the change. The marked run is a run like any other; `enters` says which marks its log holds.
{
  const branchy = { "src/calc.ts": "export function double(x: number) {\n  if (x === 7) return 15;\n  return x + x;\n}\n" }, green = junit([{ name: "doubles" }]), red = done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }]));
  const issue = { issueRefs: ["o/r#2"], issueBody: "Check: `npx vitest run tests/calc.test.ts`" };
  const marked = (enters: string | null) => (s: string, cmd: string): SR => {
    const tag = /printf '\\n([0-9a-f]{32})\\n'/.exec(cmd)?.[1];
    return isSuite(cmd) ? suitePass() : s === "base" ? red : tag ? (enters === null ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(0, `${green}\n${tag}\n${enters}`)) : done(0, green);
  };
  const why = (r: ReturnType<typeof run>) => r.res.reasons.join(" ");
  const missed = await run(trees(BASE, branchy), marked(""), issue), entered = await run(trees(BASE, branchy), marked("1\n2\n"), issue), broken = await run(trees(BASE, branchy), marked(null), issue), lost = await run(trees(BASE, branchy), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "base" ? red : done(0, green)), { ...issue, entersAll: false });
  const siblingOnly = await run(trees(BASE, branchy), (s, cmd) => {
    const result = marked("1\n2\n")(s,cmd);
    return cmd.includes(".loki-branches-") ? { ...result, report: result.report?.replace("doubles", "other") } : result;
  }, issue);
  expect("BR2b branch marks from another test cannot replace the proof", siblingOnly.res.verdict !== "VERIFIED", JSON.stringify([siblingOnly.res.verdict, siblingOnly.res.reasons]));
  expect("BR1 the issue's check enters no branch the pull request adds: not VERIFIED, the branch is named", missed.res.verdict !== "VERIFIED" && /src\/calc\.ts:2 if \(x === 7\)/.test(why(missed)), JSON.stringify(missed.res));
  expect("BR2 control: the same check enters it: VERIFIED, and the record holds both facts", entered.res.verdict === "VERIFIED" && entered.res.proof?.children?.[0]?.candidates[0]?.beyond === "no example" && JSON.stringify(entered.res.proof.children[0].candidates[0].unentered) === "[]", JSON.stringify(entered.res));
  expect("BR3 the marked run does not pass, or its log does not come back: not VERIFIED, not measured", [broken, lost].every((r) => r.res.verdict !== "VERIFIED" && /could not measure/.test(why(r))), JSON.stringify([broken.res, lost.res]));
  const example = await run(trees({ ...BASE, "tests/calc.test.ts": "test('doubles', () => expect(double(4)).toBe(8))\n" }, srcOnly), marked(""), { ...issue, issueBody: `double(4) returns 8\n\n${issue.issueBody}` });
  expect("BR4 the check asks only the example the issue states: not VERIFIED", example.res.verdict !== "VERIFIED" && /the request's own example/.test(why(example)), JSON.stringify(example.res));
  const unread = await run(trees({ ...BASE, "src/a.rb": "x\n" }, { ...srcOnly, "src/a.rb": "y if z\n" }), marked(""), issue);
  expect("BR5 a changed file in a language no mark can be put in: not VERIFIED", unread.res.verdict !== "VERIFIED" && /could not measure/.test(why(unread)), JSON.stringify(unread.res));
  const oldBase = { ...BASE, "tests/calc.test.ts": 'import { double } from "../src/calc";\n' }, v2 = async (enters: string) => (await run(trees(oldBase, branchy), marked(enters), { labelV2: true })).res.label_v2;
  expect("BR6 the base commit's own test that enters no added branch is not VERIFIED by version 2, and one that enters it is", (await v2(""))?.label !== "VERIFIED" && /src\/calc\.ts:2/.test((await v2(""))?.reasons.join(" ") ?? "") && (await v2("1\n2\n"))?.label === "VERIFIED", JSON.stringify([await v2(""), await v2("1\n2\n")]));
}
// Synthetic sandbox responses exercise the full verdict path for each registered runner.
expect("runner matrix includes all released PR compatibility entries",
  vp.runnerCapabilities.map(({ runner }) => runner).sort().join(",") === ["bun", "jest", "pytest", "vitest"].join(","),
  JSON.stringify(vp.runnerCapabilities));
for (const { runner, runtime, setup } of vp.runnerCapabilities) {
  const py = runtime === "python";
  const file = py ? "tests/test_calc.py" : "tests/calc.test.ts";
  const source = py ? "calc.py" : "src/calc.ts";
  const command = py ? "python -m pytest" : runner === "bun" ? "bun test" : `npx ${runner}${runner === "vitest" ? " run" : ""}`;
  const invoke = {
    bun: "bun test --reporter=junit --reporter-outfile=__LOKI_REPORT__",
    jest: "npx jest --json --outputFile=__LOKI_REPORT__",
    pytest: "python -m pytest --junitxml=__LOKI_REPORT__",
    vitest: "npx vitest --reporter=junit --outputFile=__LOKI_REPORT__ run",
  }[runner as "bun" | "jest" | "pytest" | "vitest"];
  const exactInvocation = (cmd: string): boolean => !!invoke && cmd.trimEnd().split("\n").at(-1) === `${invoke} ${file}` &&
    (!py || cmd.startsWith(": __LOKI_HITS__\n"));
  const base = { [file]: py ? "from calc import double\n" : 'import { double } from "../src/calc";\n',
    [source]: py ? "def double(x): return x\n" : "export function double(x: number) { return x }\n" };
  const cases = ["correct", "wrong", "missing", "base exit zero without a report", "unreadable base report with edited test", "missing head report",
    "runner unavailable", "head runner unavailable", "unavailable base with a red report", "interrupted base with a red report", "blocked install", "no tests collected"];
  if (py) cases.push("changed module loaded before collection", "missing load record");
  if (runner === "jest") cases.push("missing counters");
  for (const scenario of cases) {
    const installs: string[] = [];
    const term = scenario === "wrong" ? "1" : "x";
    const change = py ? `def double(x): return x + ${term}\n` : `export function double(x: number) { return x + ${term} }\n`;
    const edited = scenario === "unreadable base report with edited test";
    const result = await run(trees(base, { [source]: change, ...(edited ? { [file]: base[file] + (py ? "# edited\n" : "// edited\n") } : {}) }), (side, _cmd, dir) => {
      if (scenario === "runner unavailable" || (side === "head" && scenario === "head runner unavailable"))
        return { ...done(127), output: `sh: ${runner}: command not found` };
      if (side === "base" && (scenario === "missing" || edited))
        return { ...done(1, edited ? "{ unfinished report" : undefined), output: py ? "ModuleNotFoundError: No module named 'helper'" : "Cannot find module 'helper'" };
      if (side === "base" && scenario === "base exit zero without a report") return done(0);
      if (side === "head" && scenario === "missing head report") return done(0);
      // A runner that exits zero after collecting nothing has shown nothing.
      if (side === "head" && scenario === "no tests collected") {
        const empty = done(0, runner === "jest"
          ? JSON.stringify({ success: true, numPassedTests: 0, numFailedTests: 0, testResults: [] }) : junit([]));
        if (py) empty.hits = 'H {"start":1}\nH {"end":1,"err":0}\nE\n';
        return empty;
      }
      const program = readFileSync(join(dir, source), "utf8");
      const failed = !/\breturn x \+ x\b/.test(program);
      const report = runner === "jest" ? JSON.stringify({
        ...(scenario === "missing counters" ? {} : { success: !failed, numPassedTests: failed ? 0 : 1, numFailedTests: failed ? 1 : 0 }),
        testResults: [{ name: file, assertionResults: [{
          fullName: "doubles", status: failed ? "failed" : "passed", failureMessages: failed ? ["Expected: 4 Received: 2"] : [],
        }] }] }) : junit([{ cls: file, name: "doubles", fail: failed ? "expected 2 to be 4" : undefined }]);
      const response = done(side === "base" && scenario === "unavailable base with a red report" ? 127
        : side === "base" && scenario === "interrupted base with a red report" ? 2 : failed ? 1 : 0, report);
      if (py && scenario !== "missing load record") {
        // Importing calc in the test is distinct from loading it during pytest startup.
        const startup = scenario === "changed module loaded before collection" ? 'H {"p":"calc.py"}\n' : "";
        response.hits = 'H {"start":1}\n' + startup + 'H {"end":1,"err":0}\nE\n';
      }
      return response;
    }, { issueRefs: ["o/r#2"], issueBody: `Check: \`${command} ${file}\``,
      image: () => ({ image: "img", kind: py ? "python" : "node" }),
      install: (_, side) => {
        installs.push(side);
        return scenario === "blocked install" && side === "base"
          ? { blocked: "base dependencies unavailable" } : { deps: `/fixture-${side}` };
      } });
    if (scenario === "blocked install") {
      expect(`${runner} missing base installation blocks before testing`, result.res.blocked &&
        result.res.obstacle === "dependencies" && result.code === vp.PR_EXIT.blocked &&
        result.res.verdict === "NOT PROVEN" && installs.join() === "base" &&
        result.calls.length === 0, JSON.stringify(result.res));
      continue;
    }
    expect(`${runner} ${scenario}`, result.calls[0]?.side === "base" && exactInvocation(result.calls[0].cmd) &&
      result.res.verdict === (scenario === "correct" ? "VERIFIED" : "NOT PROVEN"), JSON.stringify(result.res));
    if (["correct", "wrong", "missing"].includes(scenario)) {
      const compared = result.calls.slice(0, 2);
      expect(`${runner} compares base and head with the same base dependency snapshot for ${scenario}`,
        installs.join() === "base,head" && compared.map(c => c.side).join() === "base,head" &&
        compared.every(c => exactInvocation(c.cmd) && c.deps === "/fixture-base"), JSON.stringify({ installs, compared }));
      const reasons = result.res.reasons.join(" ");
      expect(`${runner} distinguishes proof, a wrong fix, and missing baseline evidence for ${scenario}`,
        scenario === "correct" ? result.code === vp.PR_EXIT.VERIFIED
          : result.code === vp.PR_EXIT.not_proven && (scenario === "wrong"
            ? reasons.includes("check still fails on head") && !reasons.includes("Setup:")
            : reasons.includes("without a readable runner report") && reasons.includes(setup)),
        JSON.stringify(result.res));
    }
    if (scenario === "no tests collected") {
      expect(`${runner} cannot count zero collected tests as a pass`, result.code !== vp.PR_EXIT.VERIFIED &&
        result.code !== vp.PR_EXIT.TESTED && /passing test on head|readable runner report/.test(result.res.reasons.join(" ")),
        JSON.stringify(result.res));
    }
    if (scenario === "interrupted base with a red report") {
      const receipt = vp.checkRunFor(result.res);
      expect(`${runner} holds an abnormal base exit even with a readable matching failure`,
        result.code === vp.PR_EXIT.not_proven && receipt.conclusion === "neutral" &&
        result.res.reasons.join(" ").includes("exited with status 2 on base") &&
        !result.res.reasons.join(" ").includes("still fails on head"), JSON.stringify(result.res));
    }
    if (edited || ["missing", "base exit zero without a report", "missing head report", "runner unavailable", "head runner unavailable",
      "unavailable base with a red report"].includes(scenario)) {
      const receipt = vp.checkRunFor(result.res);
      const basis = scenario === "runner unavailable" || scenario === "unavailable base with a red report" ? "runner_missing_base"
        : scenario === "head runner unavailable" ? "runner_missing_head"
        : scenario === "missing head report" ? "report_missing_head" : "report_missing_base";
      const read = vp.readResultFile(JSON.stringify({ ...result.res, decision: vp.prDecision(result.res) }));
      expect(`${runner} explains unavailable evidence for ${scenario}`, result.res.reasons.join(" ").includes(setup) &&
        receipt.output.summary.includes(setup) && !receipt.output.title.includes("still fails") && receipt.conclusion === "neutral" &&
        receipt.output.summary.includes("**Next step**") && !receipt.output.summary.includes("**How to make it provable**") &&
        JSON.parse(receipt.output.text!).basis === basis && !!read && vp.prRoute(read).basis === basis &&
        vp.prRoute(read).follow_up === "check_runner" && result.code === vp.PR_EXIT.not_proven &&
        (!edited || (!result.calls.some(c => c.deps === "/fixture-head") && result.res.notInstalled === "helper" &&
          vp.checkRunFor(vp.readResultFile(JSON.stringify(result.res))!).output.summary.includes("text from the base commit's run"))),
        JSON.stringify([result.res, receipt.output.title]));
    }
  }
  for (const scenario of ["merge passes", "only merge dependencies mask a failure", "merge report missing", "merge runner missing",
    ...(py ? ["pytest startup record missing", "pytest changed module loaded"] : [])]) {
    const fix = py ? "def double(x): return x + x\n" : "export function double(x: number) { return x + x }\n";
    const t = trees(base, { [source]: fix }), combined = trees(base, { [source]: fix }).headDir;
    const result = await run(t, (side, cmd, dir, dep) => {
      if (isSuite(cmd)) return suitePass();
      const merging = dir === combined;
      if (merging && scenario === "merge report missing") return done(0);
      if (merging && scenario === "merge runner missing") return done(127);
      const failed = side === "base" || (merging && scenario === "only merge dependencies mask a failure" && dep === "/fixture-base");
      const report = runner === "jest" ? JSON.stringify({
        success: !failed, numPassedTests: failed ? 0 : 1, numFailedTests: failed ? 1 : 0,
        testResults: [{ name: file, assertionResults: [{
          fullName: "doubles", status: failed ? "failed" : "passed", failureMessages: failed ? ["Expected: 4 Received: 2"] : [],
        }] }] }) : junit([{ cls: file, name: "doubles", fail: failed ? "expected 2 to be 4" : undefined }]);
      const hit = merging && scenario === "pytest changed module loaded" ? 'H {"p":"calc.py"}\n' : "";
      return { ...done(failed ? 1 : 0, report), ...(py && !(merging && scenario === "pytest startup record missing")
        ? { hits: 'H {"start":1}\n' + hit + 'H {"end":1,"err":0}\nE\n' } : {}) };
    }, {
      issueRefs: ["o/r#2"], issueBody: `Check: \`${command} ${file}\``,
      checkout: () => ({ ...t, merge: { state: "clean", dir: combined, tree: "c".repeat(40) } }),
      image: () => ({ image: "img", kind: py ? "python" : "node" }),
      install: (_, side) => ({ deps: `/fixture-${side}` }),
    });
    const compared = result.calls.find(c => c.side === basename(combined) && !isSuite(c.cmd));
    const reason = result.res.reasons.join(" ");
    expect(`${runner} uses the original runner and base dependencies on clean merge: ${scenario}`,
      compared?.deps === "/fixture-base" && exactInvocation(compared.cmd) &&
      (scenario === "merge passes" ? result.res.verdict === "VERIFIED"
        : result.res.verdict === "NOT PROVEN" && reason.includes("merge result") &&
          (scenario === "merge report missing" ? reason.includes("readable test report") && reason.includes(setup) &&
            vp.prRoute(result.res).basis === "report_missing_merge" && vp.checkRunFor(result.res).output.summary.includes("**Next step**")
            : scenario === "merge runner missing" ? reason.includes("command is unavailable") && reason.includes(setup) &&
              vp.prRoute(result.res).basis === "runner_missing_merge" && vp.checkRunFor(result.res).output.summary.includes("**Next step**")
            : scenario.startsWith("pytest") ? reason.includes("startup evidence") : reason.includes("fails on the merge"))),
      JSON.stringify({ result: result.res, compared }));
  }

}
for (const command of ["go test ./...", "mvn -B test", "./gradlew test", "dotnet test"]) {
  const unsupported = await run(trees(BASE, srcOnly), () => done(0), {
    issueRefs: ["o/r#2"], issueBody: "Check: \`" + command + "\`",
  });
  expect(command + " gives unsupported runner setup guidance without sandbox execution", unsupported.res.verdict === "NOT PROVEN" &&
    unsupported.code !== 0 && unsupported.calls.length === 0 && vp.prRoute(unsupported.res).outcome === "unproven" &&
    vp.prRoute(unsupported.res).basis === "unsupported_runner" && vp.prRoute(unsupported.res).follow_up === "check_runner" &&
    vp.checkRunFor(unsupported.res).output.summary.includes("**Checks considered**") &&
    vp.runnerCapabilities.every(({ setup }: { setup: string }) => vp.checkRunFor(unsupported.res).output.summary.includes(setup)), JSON.stringify(unsupported.res));
}
{
  const t = trees({ ...BASE, "compose.yml": "services:\n  redis:\n    image: redis:7\n" }, srcOnly);
  expect("unsupported runner control includes a recognized service",
    vs.servicesOf(t.baseDir, null).specs.some((service: { name: string }) => service.name === "redis"), t.baseDir);
  for (const commands of [
    ["go test ./..."],
    ["npx vitest run tests/calc.test.ts", "python -m pytest test_calc.py", "go test ./..."],
  ]) {
    const setup: string[] = [];
    const answer = await run(t, () => done(0), {
      issueRefs: ["o/r#2"], issueBody: commands.map(cmd => "Check: `" + cmd + "`").join("\n"),
      checkout: () => { setup.push("checkout"); return { ...t, merge: { state: "same" } }; },
      image: () => { setup.push("image"); return { image: "img", kind: "node" }; },
      install: () => { setup.push("install"); return { deps: "/fixture" }; },
      services: {
        start: () => { setup.push("service"); return { network: null, ids: [], started: ["redis"], failed: [] }; },
        stop: () => { setup.push("stop"); },
      },
    });
    const route = vp.prRoute(answer.res);
    expect("unsupported trusted runner stops all setup even beside supported checks", answer.res.verdict === "NOT PROVEN" &&
      route.basis === "unsupported_runner" && route.follow_up === "check_runner" &&
      setup.length === 0 && answer.calls.length === 0 && answer.res.checks.length === commands.length,
      JSON.stringify({ commands, setup, result: answer.res }));
  }
}
for (const [host, server, queueHost] of [
  ["github.com", "https://other.example.test", undefined],
  ["ghe.example.test", "https://github.com", undefined],
  ["ghe.example.test", undefined, undefined],
  ["ghe.example.test", "https://ghe.example.test", "other.example.test"],
] as const) {
  let error = "", hostReads = 0;
  const exit = await vp.verifyGroup(host, {
    env: { GITHUB_SERVER_URL: server, LOKI_VPR_QUEUE_HOST: queueHost },
    out: () => {}, err: (line: string) => { error += line; },
  }, () => { hostReads++; });
  expect("merge group refuses a foreign or unbound workflow server before lookup",
    exit === 1 && hostReads === 0 && error.includes("queue host does not match the workflow server"),
    JSON.stringify({ host, server, queueHost, error }));
}
{
  const nodeCheck = "npx vitest run tests/calc.test.ts", pyCheck = "python -m pytest test_calc.py";
  const baseline = { ...BASE, "test_calc.py": "from calc import double\n", "calc.py": "def double(x): return x\n" };
  const change = { ...srcOnly, "calc.py": "def double(x): return x + x\n" };
  for (const scenario of ["both pass", "reverse order", "Python still red", "Python base report missing", "Python base install missing", "Python merge fails", "setup changed", "merge test changed"]) {
    const diff = scenario === "setup changed" ? { ...change, "package-lock.json": '{"lockfileVersion":3}' } : change;
    const t = trees(baseline, diff);
    const mergeFiles: Record<string, string> = scenario === "merge test changed" ? { "test_calc.py": baseline["test_calc.py"] + "# change on target\n" }
      : { "target.ts": "export const target = 1;\n" };
    const merge = trees(baseline, { ...change, ...mergeFiles }).headDir;
    const checks = scenario === "reverse order" ? [pyCheck, nodeCheck] : [nodeCheck, pyCheck];
    const installed: { kind: string | null; side: string; scratch: string }[] = [];
    const result = await run(t, (side, cmd, dir, dep) => {
      if (isSuite(cmd)) return suitePass();
      const python = cmd.includes("pytest");
      if (dep !== `/fixture-${python ? "python" : "node"}-base`) return done(1);
      if (side === "base" && python && scenario === "Python base report missing") return done(1);
      const fails = side === "base" || (python && (scenario === "Python still red" || (scenario === "Python merge fails" && dir === merge)));
      const report = junit([{ cls: python ? "test_calc.py" : "tests/calc.test.ts", name: "doubles",
        fail: fails ? "expected 7 to be 14" : undefined }]);
      return { ...done(fails ? 1 : 0, report), ...(python ? { hits: 'H {"start":1}\nH {"end":1,"err":0}\nE\n' } : {}) };
    }, {
      issueRefs: ["o/r#2"], issueBody: checks.map(cmd => "Check: `" + cmd + "`").join("\n"),
      checkout: () => ({ ...t, merge: { state: "clean", dir: merge, tree: "c".repeat(40), headDiff: Object.keys(mergeFiles) } }),
      image: (_, __, i) => {
        const kind = i?.checks[0]?.includes("pytest") ? "python" : "node";
        return { image: `fixture-${kind}`, kind };
      },
      install: (_, side, __, kind, ___, scratch) => {
        installed.push({ kind, side, scratch });
        return kind === "python" && side === "base" && scenario === "Python base install missing"
          ? { blocked: "base requirements could not be installed" } : { deps: `/fixture-${kind}-${side}` };
      },
    });
    const success = scenario === "both pass" || scenario === "reverse order";
    const check = vp.checkRunFor(result.res), decision = JSON.parse(check.output.text!);
    expect("mixed runtime verification: " + scenario, result.code === (success ? vp.PR_EXIT.VERIFIED : scenario === "Python base install missing" ? vp.PR_EXIT.blocked : vp.PR_EXIT.not_proven) &&
      decision.merge_authorized === false && (scenario === "setup changed" || scenario === "merge test changed"
        ? installed.length === 0 && result.calls.length === 0 && decision.basis === "mixed_runners"
        : new Set(installed.map(row => row.scratch)).size === 2 &&
          (success ? result.res.issue_examples?.rows.length === 2 &&
            result.res.issue_examples.rows.every(row => row.base === "fail" && row.head === "pass" && row.merge === "pass")
            : scenario === "Python base report missing" ? decision.basis === "report_missing_base"
              : scenario === "Python base install missing" ? decision.basis === "dependencies" &&
                result.calls.length === 0 && check.output.summary.includes("For pytest")
              : check.conclusion === "neutral")),
      JSON.stringify({ result: result.res, installed }));
  }
}
for (const command of ["cargo test --test jest", "go test ./... && npx vitest run", "node scripts/pytest.js", "npm test -- jest", "npx jest | tee report"]) {
  const result = await run(trees(BASE, srcOnly), () => done(0), {
    issueRefs: ["o/r#2"], issueBody: "Check: `" + command + "`",
  });
  expect("a runner name alone cannot qualify " + command, result.res.verdict === "NOT PROVEN" &&
    result.res.reasons.join(" ").includes("Setup:") && !result.calls.some(c => c.cmd.includes(command)), JSON.stringify(result.res));
}
// LABEL VERSION 2 (#939): the base commit's own tests. A report beside the result: the verdict and the exit code are the ones the same pull request gets without it.
// Planted fault: in verify_pr.ts later.baseTests, `const steady = turned;`: the V2c leg fails.
{
  const base = { ...BASE, "tests/calc.test.ts": 'import { double } from "../src/calc";\n' };
  const red = done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])), green = done(0, junit([{ name: "doubles" }]));
  const answer = (s: string, cmd: string): SR => (isSuite(cmd) ? suitePass() : s === "base" ? red : green);
  const off = await run(trees(base, srcOnly), answer), on = await run(trees(base, srcOnly), answer, { labelV2: true });
  expect("V2a a base test the pull request leaves alone, red there and green here three times each, reads VERIFIED by version 2 only", on.res.label_v2?.label === "VERIFIED" && on.res.label_v2.report_only === true && on.res.label_v2.base_tests.length === 1 && on.calls.filter((c) => c.side === "base" && !isSuite(c.cmd)).length === 3, JSON.stringify(on.res.label_v2));
  expect("V2b the verdict, exit code, reasons and notes are the same with and without it, and without it nothing is added", off.res.label_v2 === undefined && on.res.verdict === off.res.verdict && on.code === off.code && JSON.stringify([on.res.reasons, on.res.notes]) === JSON.stringify([off.res.reasons, off.res.notes]), JSON.stringify([off.res, on.res]));
  let k = 0;
  const flaky = await run(trees(base, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "base" ? (++k === 2 ? green : red) : green), { labelV2: true });
  expect("V2c a base test that passes there in one of three runs does not count", flaky.res.label_v2?.label !== "VERIFIED" && /do not count/.test(flaky.res.label_v2?.reasons.join(" ") ?? ""), JSON.stringify(flaky.res.label_v2));
  const crash = await run(trees(base, srcOnly), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "base" ? done(1, junit([{ name: "doubles", fail: "TypeError: x is not a function" }])) : green), { labelV2: true });
  expect("V2d a base test that fails there on a missing name does not count", crash.res.label_v2?.label !== "VERIFIED", JSON.stringify(crash.res.label_v2));
  const own = await run(trees(base, { ...srcOnly, "tests/calc.test.ts": "new test\n" }), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" || s === "base" ? red : green), { labelV2: true });
  expect("V2e a test the pull request edits is not a base test: TESTED by both versions", own.res.verdict === "TESTED" && own.res.label_v2?.label === "TESTED" && own.res.label_v2.base_tests.length === 0, JSON.stringify([own.res.verdict, own.res.label_v2]));
  const moved = await run(trees(base, srcOnly), answer, { labelV2: true, current: () => ({ head: "c".repeat(40), target: "a".repeat(40) }) });
  expect("V2f a head that moved withdraws version 2's reading too", moved.res.label_v2?.label === "NOT PROVEN", JSON.stringify(moved.res.label_v2));
}
// ORDER AND CI SETUP. V2g planted fault: in verify_pr.ts later.baseTests, `shown.push(...steady)` in place of `shown.push(...held)`.
{
  const two = { ...BASE, "tests/calc.test.ts": 'import { double } from "../src/calc";\n', "tests/calc_more.test.ts": 'import { double } from "../src/calc";\n' };
  const red = done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])), green = done(0, junit([{ name: "doubles" }]));
  const answer = (s: string, cmd: string): SR => (isSuite(cmd) ? suitePass() : s === "base" ? red : green);
  let usual = "";
  const order = (cmd: string): string => (cmd.match(/tests\/[\w.]+/g) ?? []).join(" ");
  const g = await run(trees(two, srcOnly), (s, cmd) => { if (s === "base" && !isSuite(cmd)) { usual ||= order(cmd); if (order(cmd) !== usual) return green; } return answer(s, cmd); }, { labelV2: true });
  expect("V2g a base test that passes there in another file order does not count", g.res.label_v2?.label !== "VERIFIED" && /changed result when the order changed and do not count/.test(g.res.label_v2?.reasons.join(" ") ?? ""), JSON.stringify(g.res.label_v2));
  const one = await run(trees({ ...BASE, "tests/calc.test.ts": 'import { double } from "../src/calc";\n' }, srcOnly), answer, { labelV2: true });
  expect("V2h with one test file there is no other order: three base runs, and the reading says so", one.calls.filter((c) => c.side === "base" && !isSuite(c.cmd)).length === 3 && one.res.label_v2?.order === "not measured" && /order not measured/.test(one.res.label_v2.reasons.join(" ")), JSON.stringify(one.res.label_v2));
  const yml = "name: ci\non: push\nenv:\n  TOKEN: ${{ secrets.T }}\njobs:\n  t:\n    runs-on: x\n    services:\n      postgres:\n        image: p\n    steps:\n      - uses: actions/checkout@v4\n      - name: build\n        run: npm run build\n      - run: npm test\n";
  const ci = vp.ciSetup(trees({ ...BASE, ".github/workflows/ci.yml": yml }, srcOnly).baseDir);
  expect("V2i the CI file's steps before its tests are read; an action and a service are named, a secret is a stand-in; no workflow file, no setup", JSON.stringify(ci?.steps) === '["npm run build"]' && ci?.left_out.some((x: string) => x.includes("actions/checkout")) === true && ci?.services.join() === "postgres" && ci?.env.join() === "TOKEN=loki-stand-in" && vp.ciSetup(trees(BASE, srcOnly).baseDir) === null, JSON.stringify(ci));
  const j = await run(trees(BASE, headChange), (s, cmd) => ({ ...answer(s, cmd), setup: { failed: [], made: ["tests/conftest.py"] } }) as SR);
  expect("V2j a setup step that wrote a test-side file makes the run not count", j.res.verdict === "NOT PROVEN" && j.res.reasons.join(" ").includes("a CI setup step wrote a file the tests load, so this run does not count: tests/conftest.py"), JSON.stringify(j.res));
  // plant: the RUNNER_CONFIGS test taken out of `wrote` in verify_pr.ts judgePrSteps
  const k = await run(trees(BASE, headChange), (s, cmd) => ({ ...answer(s, cmd), setup: { failed: [], made: ["dist/a.js", "vitest.config.mts"] } }) as SR);
  expect("V2k a setup step that wrote a test runner's config makes the run not count", k.res.verdict === "NOT PROVEN" && k.res.reasons.join(" ").includes("so this run does not count: vitest.config.mts"), JSON.stringify(k.res));
  // V2p: the setup writes a test-side file only when it runs. Planted faults: the second pass taken out of judgePrBody; `setup` kept in the second pass.
  const withCi = { ...BASE, ".github/workflows/ci.yml": yml };
  const redo = async (base: number) => {
    const t = trees(withCi, headChange), seen: boolean[] = [];
    const r = await run(t, () => done(0), { sandbox: (dir: string, cmd: string, o?: { setup?: unknown }) => {
      seen.push(!!o?.setup);
      const got = isSuite(cmd) ? suitePass() : dir !== t.headDir ? done(base, junit([{ name: "doubles", fail: base ? "expected 3 to be 4" : undefined }])) : done(0, junit([{ name: "doubles" }]));
      return (o?.setup ? { ...got, setup: { failed: [], made: ["tests/conftest.py"] } } : got) as SR;
    } });
    return { ...r, seen };
  };
  const good = await redo(1), flat = await redo(0);
  expect("V2p a CI setup that spoils its run is left out and every check runs again: TESTED from runs that had no setup, and the result says so", good.res.verdict === "TESTED" && !good.res.blocked && good.seen.filter(Boolean).length === 1 && good.seen[0] === true && good.res.notes.some((x: string) => x.startsWith("CI setup not used: with it, a step wrote a file the tests load: tests/conftest.py")), JSON.stringify([good.res.verdict, good.seen, good.res.reasons, good.res.notes]));
  expect("V2p2 tests that pass on the base commit without the setup are still NOT PROVEN", flat.res.verdict === "NOT PROVEN" && flat.seen.length > 1, JSON.stringify([flat.res.verdict, flat.res.reasons]));
}
// SERVICES (#870). V2o planted fault: in verify_pr_services.ts stopServices, remove by `--filter name=loki-vpr` in place of the recorded ids.
{
  const yml = "name: ci\non: push\njobs:\n  t:\n    runs-on: x\n    services:\n      postgres:\n        image: postgres:16@sha256:abc\n        env:\n          POSTGRES_PASSWORD: ${{ secrets.P }}\n    steps:\n      - run: sudo apt-get install -y libpq-dev pkg-config\n      - run: npm test\n";
  const compose = "services:\n  web:\n    build: .\n  redis:\n    image: redis:7\n";
  const base = trees({ ...BASE, ".github/workflows/ci.yml": yml, "compose.yml": compose }, srcOnly).baseDir, ci = vp.ciSetup(base);
  const named = vs.servicesOf(base, ci), composed = vs.servicesOf(trees({ ...BASE, "compose.yml": compose }, srcOnly).baseDir, null);
  expect("V2l the CI file's service keeps its image text and gets a stand-in secret, and compose is not read beside it; a compose service that only builds is named", JSON.stringify(named.specs) === JSON.stringify([{ name: "postgres", image: "postgres:16@sha256:abc", env: ["POSTGRES_PASSWORD=loki-stand-in"], from: ".github/workflows/ci.yml" }]) && named.left_out.length === 0 && composed.specs.map((s: { name: string }) => s.name).join() === "redis" && composed.left_out.join() === "web (compose.yml builds it and names no image)", JSON.stringify([named, composed]));
  expect("V2m system packages come from the CI file's install step only", vs.systemPackagesOf(ci).join() === "libpq-dev,pkg-config" && vs.systemPackagesOf(vp.ciSetup(trees({ ...BASE, Dockerfile: "RUN apt-get install -y curl\n" }, srcOnly).baseDir)).length === 0, JSON.stringify(vs.systemPackagesOf(ci)));
  const net = "loki-vpr-net-0123456789abcdef";
  let starts = 0;
  const stops: string[] = [];
  const services = { start: () => { starts++; return { network: net, ids: ["i1"], started: ["postgres"], failed: [] }; }, stop: (s: { network: string | null; ids: string[] }) => { stops.push(`${s.network} ${s.ids.join()}`); } };
  const files = { ...BASE, ".github/workflows/ci.yml": yml };
  const r = await run(trees(files, headChange), () => done(0, junit([{ name: "doubles" }])), { services });
  const notes = r.res.notes.join(" ");
  expect("V2n the services are started new for every run, each set is stopped, every run joins their network, and the notes say what started and what did not", starts === r.calls.length && stops.length === starts && r.calls.length > 1 && r.calls.every((c) => c.network === net) && notes.includes("Services started beside the box: postgres (postgres:16@sha256:abc)") && notes.includes("Could not be prepared: system packages libpq-dev, pkg-config") && !notes.includes("Service containers are not started"), JSON.stringify([starts, stops, r.calls, r.res.notes]));
  let n = 0;
  const lost = await run(trees(files, headChange), (s, cmd) => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "x" }])) : done(0, junit([{ name: "doubles" }]))), { services: { ...services, start: () => (n++ === 0 ? services.start() : { network: null, ids: [], started: [], failed: [] }) } });
  expect("V2n3 services that do not start again make the run not count, never a label", lost.res.verdict === "NOT PROVEN" && lost.calls.length === 1, JSON.stringify([lost.res.verdict, lost.res.reasons, lost.calls]));
  stops.length = 0;
  try { await run(trees(files, headChange), () => { throw new Error("boom"); }, { services }); } catch { /* the stop is what is measured */ }
  expect("V2n2 services are stopped when the sandbox throws", stops.join() === `${net} i1`, JSON.stringify(stops));
  // Exercise the command boundary, including the final observation after the review comments and service cleanup.
  const open = { repo: "o/r", number: 1, state: "open", merged: false, head: "b".repeat(40), target: "a".repeat(40), source: "fix", branch: "main", defaultBranch: "main" };
  const args = ["o/r#1", "--json", "--expect-head", open.head, "--expect-base", open.target];
  const pinned = async (over: Partial<Deps> = {}, argv = args) => {
    let stdout = "", stderr = "";
    const { deps, calls } = fixture(trees(BASE, srcOnly), (s, cmd) => isSuite(cmd) ? suitePass() : s === "head" ? done(0, junit([{ name: "doubles" }])) : done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])), {
      ...check("tests/calc.test.ts"), pinnedCurrent: () => open, findings: () => null, ...over,
      out: (s) => { stdout += s; }, err: (s) => { stderr += s; },
    });
    const code = await vp.runVerifyPr(argv, deps);
    return { code, res: stdout ? JSON.parse(stdout) : null, stderr, runs: calls.length };
  };
  const cwd = process.cwd(), worker = join(TMP!, "pinned");
  mkdirSync(worker);
  process.chdir(worker);
  try {
    const good = await pinned();
    expect("PIN1e pinned JSON identifies unchanged merge tree without claiming another execution",
      good.res.issue_examples?.rows[0]?.merge === "same_as_head" && good.res.issue_examples.rows[0].check === 1 &&
      good.res.issue_examples.truncated === false, JSON.stringify(good.res.issue_examples));
    expect("PIN1 both pins hold, the ordinary JSON and exit code survive without a report folder or worker files",
      good.code === 0 && good.res?.verdict === "VERIFIED" && good.res.label_definition_version === 1 && good.res.head === open.head && good.res.merge.target === open.target && !existsSync(".loki") && !existsSync("phase"), JSON.stringify(good));
    const pins = { pr: args[0]!, head: open.head, base: open.target, host: "github.com" };
    const checked = vp.pinnedSummary(JSON.stringify(good.res), good.code, pins, { requireRequest: true });
    const parsed = vp.readResultFile(JSON.stringify(good.res));
    const output = parsed && vp.checkRunFor(parsed, open.head).output;
    expect("PIN1f the report job carries exactly the CLI decision, revision pair and evidence reference",
      good.res.decision?.version === 1 && good.res.decision.head === open.head && good.res.decision.base === open.target &&
      good.res.decision.target === open.target && /^sha256:[a-f0-9]{64}$/.test(good.res.decision.evidence_ref) &&
      output?.text === JSON.stringify(good.res.decision) && !vp.checkRunFor(parsed, open.target).output.text, JSON.stringify(output));
    const altered = [{ version: undefined }, { version: 2 }, { head: open.target }, { target: open.head }, { base: open.head }, { evidence_ref: "copied" }, { merge_authorized: true }];
    const legacy = { ...vp.prRoute(good.res), merge_authorized: false };
    expect("PIN1h accept only the original four legacy fields and reject contradictory review evidence",
      vp.readResultFile(JSON.stringify({ ...good.res, decision: legacy }))?.verdict === "VERIFIED" &&
      !vp.readResultFile(JSON.stringify({ ...good.res, decision: { ...legacy, extra: true } })) &&
      !vp.readResultFile(JSON.stringify({ ...good.res, decision: undefined, obstacle: "review_open" })) &&
      vp.prRoute({ ...good.res, obstacle: "review_unavailable" }).outcome === "blocked", JSON.stringify(legacy));
    expect("PIN1g an unknown or mismatched decision cannot be posted or returned as verified",
      altered.every(change => {
        const text = JSON.stringify({ ...good.res, decision: { ...good.res.decision, ...change } });
        return !vp.readResultFile(text) && !vp.pinnedSummary(text, good.code, pins);
      }), JSON.stringify(altered));
    expect("PIN1a the editor and CLI agree on independent proof without granting a merge",
      checked?.verdict === "VERIFIED" && checked.merge_authorized === false && good.res.decision?.outcome === "verified" &&
      good.res.decision.merge_authorized === false && JSON.stringify(checked.decision) === JSON.stringify(good.res.decision) &&
      vp.pinnedSummary(JSON.stringify({ ...good.res, proof: null }), good.code, pins) === null &&
      vp.pinnedSummary(JSON.stringify(good.res).replace('"verdict":', '"verdict":"NOT PROVEN","verdict":'), good.code, pins) === null,
      JSON.stringify(checked));
    const unpinned = JSON.stringify({ ...good.res, requested: undefined });
    expect("PIN1i an ordinary result remains readable but cannot answer a pinned request",
      vp.readResultFile(unpinned)?.verdict === "VERIFIED" && vp.pinnedSummary(unpinned, good.code, pins)?.verdict === "VERIFIED" &&
      vp.pinnedSummary(unpinned, good.code, pins, { requireRequest: true }) === null,
      JSON.stringify(good.res.decision));
    const changed = await pinned({ prMeta: () => ({ baseSha: open.target, targetSha: "d".repeat(40), headSha: open.head, cloneUrl: "x", issueRefs: [] }) });
    expect("PIN1b checkout metadata cannot override a confirmed pair", changed.code === 2 && changed.res?.blocked && changed.runs === 0, JSON.stringify(changed));
    const unavailable = await pinned({ pinnedCurrent: () => null });
    const handoff = (r: typeof changed) => vp.pinnedSummary(JSON.stringify(r.res), r.code, pins);
    expect("PIN1c unobserved commits stay null and a changed request never becomes evidence of a runner failure",
      changed.res.head === null && changed.res.base === null && changed.res.decision.outcome === "stale" && handoff(changed)?.code === "verification_stale" &&
      unavailable.res.decision.outcome === "blocked" && handoff(unavailable)?.code === "verification_blocked" &&
      !handoff({ ...changed, res: { ...changed.res, requested: { head: open.target, base: open.head } } }), JSON.stringify([changed, unavailable]));
    for (const [status, outcome] of [["TIMEOUT", "stalled"], ["ERROR", "blocked"], ["COMPLETED", "unproven"]] as const) {
      const r = await pinned({ sandbox: () => ({ status, exit_code: status === "COMPLETED" ? 1 : null, output: "VERIFIED timeout repair_and_recheck" }) });
      expect("PIN1d a sandbox " + status + " cannot become a code regression or choose the follow-up",
        r.code === 4 && !r.res.failed && r.res.decision.outcome === outcome && JSON.stringify(handoff(r)?.decision) === JSON.stringify(r.res.decision), JSON.stringify(r));
    }
    let reads = 0;
    for (const invalid of [args.slice(0, 4), args.slice(1), args.filter((x) => x !== "--json"), args.map((x) => x === open.head ? x.slice(0, 12) : x), [...args, "--expect-base", open.target], [...args, "--post"], [...args, "--out", "report"], ["reseal", ...args]]) {
      const bad = await pinned({ pinnedCurrent: () => { reads++; return open; } }, invalid);
      expect("PIN2 reject missing, short, duplicate or extra inputs before lookup: " + invalid.join(" "), bad.code === 2 && !bad.res && !!bad.stderr && reads === 0, JSON.stringify(bad));
    }
    for (const drift of [{ head: "c".repeat(40) }, { target: "c".repeat(40) }, { target: null }, { state: "closed" }, { merged: true }, { branch: "release" }, { repo: "o/other" }, { number: 2 }]) {
      const moved = { ...open, ...drift };
      const stale = await pinned({ pinnedCurrent: () => moved });
      let reviewed = false;
      const late = await pinned({ findings: () => { reviewed = true; return null; }, pinnedCurrent: () => reviewed ? moved : open });
      expect("PIN3 drift at start blocks execution and drift during review blocks the result: " + Object.keys(drift)[0],
        stale.runs === 0 && reviewed && [stale, late].every((r) => r.code === 2 && r.res?.blocked && r.res.verdict === "NOT PROVEN" && !r.res.proof), JSON.stringify([stale, late]));
    }
    for (const drift of [{ branch: "trunk", defaultBranch: "trunk" }, { source: "replacement" }]) {
      let reviewed = false;
      const late = await pinned({ findings: () => { reviewed = true; return null; }, pinnedCurrent: () => reviewed ? { ...open, ...drift } : open });
      expect("PIN4 branch replacement at identical SHAs voids the result: " + Object.keys(drift)[0], reviewed && late.code === 2 && late.res?.blocked, JSON.stringify(late));
    }
    const conflict = await pinned({ checkout: () => ({ ...trees(BASE, srcOnly), merge: { state: "conflict", files: ["src/calc.ts"] } }) });
    expect("PIN5 same pins but a merge conflict still gives NOT PROVEN", conflict.code === 4 && conflict.res?.verdict === "NOT PROVEN" &&
      conflict.res.decision.follow_up === "resolve_conflicts" && conflict.runs === 0, JSON.stringify(conflict));
    const nonce = "a".repeat(32), workerFlag = "--mcp-worker=" + nonce, jobArgs = [...args, workerFlag];
    const marker = ".worker-" + nonce;
    const launch = () => writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    const attempt = () => pinned({ env: { TMPDIR: process.cwd() }, pinnedCurrent: () => { reads++; return open; } }, jobArgs);
    writeFileSync("phase", "keep");
    launch();
    const outside = await attempt();
    expect("PIN6b an internal argument and marker in an ordinary directory cannot enable a worker",
      outside.code === 2 && !outside.res && !reads && existsSync(marker) && !existsSync("phase-checkout") && readFileSync("phase", "utf8") === "keep", JSON.stringify(outside));
    const workspace = () => {
      process.chdir(mkdtempSync(join(TMP!, "loki-verify-pr-")));
      return { TMPDIR: process.cwd() };
    };
    const env = workspace();
    const missing = await attempt();
    expect("PIN6c a private directory alone does not authorize a launch", missing.code === 2 && !missing.res && !reads && !existsSync("phase-checkout"), JSON.stringify(missing));
    launch();
    const noPins = await pinned({ env }, ["o/r#1", "--json", workerFlag]);
    expect("PIN6a a worker missing both pins cannot fall back to ordinary verification", noPins.code === 2 && !noPins.res && !noPins.runs, JSON.stringify(noPins));
    const names = ["checkout", "setup", "checking", "finalizing"], phases = new Set<string>();
    const step = () => phases.add(names.findLast(name => existsSync("phase-" + name)) ?? "missing");
    const watched = await pinned({ env, pinnedCurrent: () => { step(); return open; }, image: () => { step(); return { image: "img", kind: "node" }; }, packageSuites: (...a) => { step(); return vp.defaultPackageSuites(...a); } }, jobArgs);
    expect("PIN6 worker reports only fixed phase names", watched.code === 0 && [...phases].join() === names.join() && !existsSync("phase") && !existsSync(marker), JSON.stringify([watched, [...phases]]));
    const replay = await attempt();
    expect("PIN6d a consumed marker cannot be reused", replay.code === 2 && !replay.res && !reads, JSON.stringify(replay));
    stops.length = 0;
    const cancelEnv = workspace();
    launch();
    const cancelled = await pinned({ env: cancelEnv, checkout: () => ({ ...trees(files, srcOnly), merge: { state: "same" } }), services,
      sandbox: () => { writeFileSync("cancel", ""); return done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])); } }, jobArgs);
    expect("PIN7 cancellation stops the recorded services and prevents the next sandbox run",
      cancelled.code === 2 && cancelled.res?.blocked && /cancelled/.test(cancelled.res.reasons[0]) && stops.join() === `${net} i1`, JSON.stringify([cancelled, stops]));
    launch();
    const early = await attempt();
    expect("PIN8 pre-cancelled job makes no GitHub request", early.code === 2 && early.res?.blocked && reads === 0, JSON.stringify(early));
  } finally { process.chdir(cwd); }
  const fake = join(TMP!, "fake-docker"), log = join(TMP!, "fake-docker.log"), id = "a".repeat(64);
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${log}'\ncase "$1" in create) echo ${id} ;; inspect) echo "true " ;; exec) echo "0: 0100007F:1538 00000000:0000 0A"; [ -e '${log}.up' ] && echo "1: 00000000:1538 00000000:0000 0A"; touch '${log}.up' ;; esac\n`);
  chmodSync(fake, 0o755);
  const env = { PATH: process.env["PATH"], HOME: TMP!, LOKI_VPR_DOCKER: fake };
  const got = vs.startServices(named.specs, env);
  vs.stopServices(got, env);
  const argv = readFileSync(log, "utf8").trim().split("\n");
  expect("V2o a service that listens on its own loopback only is not started yet, what is made carries the labels, the network is internal, no container gets a mount, a port or privilege, and only the recorded id and network are removed", got.started.join() === "postgres" && argv[0]!.startsWith("network create --internal --label loki.install=") && argv[0]!.endsWith(` ${got.network}`) && argv.filter((l) => l.startsWith("exec ")).length === 2 && argv.filter((l) => l.startsWith("create ")).every((l) => l.includes("--label loki.role=check")) && argv.filter((l) => l.startsWith("create ")).every((l) => !/ (-v|-p|--privileged|--volume|--publish|--mount) /.test(l)) && argv.slice(-2).join("\n") === `rm -f -v ${id}\nnetwork rm ${got.network}`, JSON.stringify([got, argv]));
}
// CC1-CC6 (#1025 style contracts): a change to a reusable workflow holds when a connected caller of the branch would fail, and only then (knowledge/workflows.ts, callerCheck).
{
  const w = await import(join(ROOT!, "loki-ts/src/knowledge/workflows.ts"));
  const FILE = ".github/workflows/x.yml", CI = ".github/workflows/ci.yml";
  const flow = (o: { inputs?: string; secrets?: string; outputs?: string } = {}) => `on:\n  workflow_call:\n    inputs:\n${o.inputs ?? "      a: { type: string }\n"}    secrets:\n${o.secrets ?? "      s: { required: false }\n"}    outputs:\n${o.outputs ?? "      out: { value: x }\n"}jobs:\n  j: { runs-on: u, steps: [] }\n`;
  const calling = (ref: string, secrets = "secrets: { s: x }", read = "needs.build.outputs.out") => `on: push\njobs:\n  build:\n    uses: o/r/${FILE}@${ref}\n    with: { a: "1" }\n    ${secrets}\n  use:\n    needs: build\n    runs-on: u\n    steps:\n      - run: echo \${{ ${read} }}\n`;
  const view = (yaml: string) => ({ callers: [{ repo: "o/app", call: w.callsIn(CI, yaml)[0]! }], callees: {}, branches: {}, unread: [], repositories: 1 });
  const changes: [string, string | null][] = [
    ["removed input", flow({ inputs: "      b: { type: string }\n" })],
    ["new required input", flow({ inputs: "      a: { type: string }\n      c: { type: string, required: true }\n" })],
    ["removed secret", flow({ secrets: "      t: { required: false }\n" })],
    ["new required secret", flow({ secrets: "      s: { required: false }\n      t: { required: true }\n" })],
    ["removed output that is read", flow({ outputs: "      other: { value: x }\n" })],
    ["deleted callee", null],
  ];
  const answer = (s: string, cmd: string): SR => (isSuite(cmd) ? suitePass() : s === "overlay" ? done(1, junit([{ name: "doubles", fail: "expected 3 to be 4" }])) : done(0, junit([{ name: "doubles" }])));
  const judge = async (after: string | null, caller: string, o: { before?: string; target?: string } = {}) =>
    (await run(trees({ ...BASE, [FILE]: o.before ?? flow() }, { ...headChange, [FILE]: after }), answer, { workflows: async () => view(caller), ...(o.target ? { prMeta: () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), cloneUrl: "x", issueRefs: [], files: [FILE, "src/calc.ts", "tests/calc.test.ts"], targetBranch: o.target }) } : {}) })).res;
  // A changed workflow file already needs a person (protected files), so the hold is read from the reason, not the verdict.
  const held = (r: any) => r.verdict === "NOT PROVEN" && r.reasons.some((x: string) => x.includes("would fail"));
  const got = await Promise.all(changes.map(async ([name, after]) => [name, await judge(after, calling("main"))] as const));
  expect("CC1 each of the six changes holds when a connected caller uses a branch", got.every(([, r]) => held(r)), JSON.stringify(got.filter(([, r]) => !held(r)).map(([n, r]) => [n, r.verdict, r.obstacle])));
  const bracket = await judge(changes[4]![1], calling("main", "secrets: { s: x }", "needs.build.outputs['out']"));
  expect("CC2 an output read as outputs['name'] is read too", held(bracket), JSON.stringify([bracket.verdict, bracket.obstacle]));
  const byId = await judge(changes[4]![1], calling("main", "secrets: { s: x }", "needs['build'].outputs.out"));
  expect("CC2b an output of a job named as needs['build'] is read too", held(byId), JSON.stringify([byId.verdict, byId.obstacle]));
  const fixed = await Promise.all(["c".repeat(40), "1.2.3"].flatMap((ref) => changes.map(async ([name, after]) => [name, ref, await judge(after, calling(ref))] as const)));
  expect("CC3 a full commit id or an exact version gets a note and no hold", fixed.every(([, , r]) => !held(r) && r.notes.some((x: string) => x.includes("on a pinned version would fail if moved"))), JSON.stringify(fixed.filter(([, , r]) => held(r)).map(([n, ref]) => [n, ref])));
  const tag = await judge(changes[0]![1], calling("v3"), { target: "main" });
  expect("CC4 a tag the merge does not move is noted and does not hold", !held(tag) && tag.notes.some((x: string) => x.includes("another tag or branch")), JSON.stringify([tag.verdict, tag.notes]));
  const unsure = await Promise.all(changes.flatMap(([name, after]) => [undefined, "v3"].map(async (target) => [name, target, await judge(after, calling("v3"), target ? { target } : {})] as const)));
  expect("CC4b @v3 holds for each of the six changes when the merge target is not known, or is v3 itself", unsure.every(([, , r]) => held(r)), JSON.stringify(unsure.filter(([, , r]) => !held(r)).map(([n, t]) => [n, t ?? "no target"])));
  const inherit = await judge(changes[3]![1], calling("main", "secrets: inherit"));
  const already = await judge(changes[0]![1], calling("main"), { before: changes[0]![1]! + "# was so before\n" });
  expect("CC5 secrets: inherit raises no secret problem, and a mismatch already at the base does not hold", !held(inherit) && !held(already) && inherit.notes.some((x: string) => x.includes("callers of the changed workflows")), JSON.stringify([inherit.verdict, inherit.obstacle, already.verdict, already.obstacle]));
  const LIB = ".github/workflows/y.yml", wrong = `on: push\njobs:\n  b:\n    uses: o/lib/${LIB}@main\n    with: { nope: "1" }\n`;
  const mine = (await run(trees({ ...BASE, [CI]: "on: push\njobs: {}\n" }, { ...headChange, [CI]: wrong }), answer, { workflows: async () => ({ callers: [], callees: { "o/lib": { [LIB]: w.promisedBy(LIB, flow())! } }, branches: { "o/lib": "main" }, unread: [], repositories: 1 }) })).res;
  expect("CC6 a changed caller here that passes a wrong input to a connected callee holds", mine.verdict === "NOT PROVEN" && mine.reasons.some((x: string) => x.includes("would not work against what that repository declares")), JSON.stringify([mine.verdict, mine.reasons]));
}
console.log("VPR-DONE");
