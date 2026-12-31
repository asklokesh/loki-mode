import "./home-guard.ts";
// Guard rows of `loki practice` (loki-ts/src/commands/practice.ts). Fake deps: no docker, no gh, no model. Prints "PASS: <leg>" or "FAIL: <leg>: <why>",
// then "PRACTICE-DONE". New file: fixtures/verify-pr.ts drives the judge; this drives the job that builds. Usage: bun practice.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const p = await import(join(ROOT!, "loki-ts/src/commands/practice.ts"));
const { assertScrubbedEnv } = await import(join(ROOT!, "loki-ts/src/features/attempts.ts"));
const { finishedRuns } = await import(join(ROOT!, "loki-ts/src/runner/router/cost_preview.ts"));
type Deps = import("../../../loki-ts/src/commands/practice.ts").PracticeDeps;
type Change = import("../../../loki-ts/src/commands/practice.ts").PracticeChange;

const expect = (leg: string, cond: boolean, why = "") => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const MERGE = "c".repeat(40);
const change = (number: number, files = ["src/a.ts", "tests/a.test.ts"]): Change => ({ number, title: `change ${number}`, mergedAt: `2026-01-0${number}`, mergeSha: MERGE, files, issues: [`o/r#${number}0`] });
const events = (cost: number) => [{ v: 1, seq: 0, stage: null, type: "run.started", run: "x", ts: "2026-01-01T00:00:00Z", data: {} }, { v: 1, seq: 1, stage: null, type: "run.completed", run: "x", ts: "2026-01-01T00:01:00Z", data: { cost_usd: cost } }].map((e) => JSON.stringify(e)).join("\n");

let n = 0;
/** A checkout of its own, and deps that record what the build was given. */
function world(changes: Change[], o: { leak?: string; tty?: boolean; alone?: number[] } = {}) {
  const cwd = join(TMP!, `w${n++}`);
  mkdirSync(cwd, { recursive: true });
  const seen = { built: [] as string[], commits: "", remotes: "", env: {} as NodeJS.ProcessEnv, out: "", started: 0 };
  const deps: Deps = {
    env: { PATH: process.env["PATH"], HOME: join(cwd, "home"), GH_TOKEN: "ghp_realrealreal" },
    tty: o.tty ?? false,
    list: () => changes,
    others: (_r, c) => (o.alone?.includes(c.number) ? 0 : 1),
    issueText: (_r, k) => `ISSUE ${k}`,
    baseTree: (_ref, work) => {
      put(join(work, "base", "src/a.ts"), "old\n");
      return join(work, "base");
    },
    build: async (tree, task, env) => {
      seen.built.push(task);
      seen.env = env;
      seen.commits = execFileSync("git", ["-C", tree, "rev-list", "--all", "--count"], { encoding: "utf8" }).trim();
      seen.remotes = execFileSync("git", ["-C", tree, "remote"], { encoding: "utf8" });
      put(join(tree, "src/a.ts"), "new\n");
      put(join(tree, ".loki/runs/x/events.jsonl"), `${events(1)}\n${o.leak ?? ""}\n`);
      return { usd: 1, seconds: 60, runDir: join(tree, ".loki/runs/x") };
    },
    judge: (ref) => ({ verdict: "TESTED", reasons: [], notes: ["1 test(s) in tests/a.test.ts fail on the base commit and pass on the pull request"], pr: ref, base: null, head: null, checks: [], criteria: 0, blocked: false, issues: [] }),
    start: () => {
      seen.started++;
      return process.pid;
    },
    confirm: () => true,
    askNumber: () => changes.length,
  };
  const run = (...args: string[]) => p.runPractice([...args, "o/r"], cwd, "github.com", deps, (s: string) => void (seen.out += s), (s: string) => void (seen.out += s));
  const dir: string = p.practiceDir(cwd, "o/r");
  const job = () => p.runPracticeJob(dir, deps, () => {});
  const row = (k: number) => JSON.parse(readFileSync(join(dir, `${k}.json`), "utf8"));
  return { cwd, deps, seen, run, dir, job, row };
}

{
  const w = world([change(1)]);
  const price = p.practicePrice(w.cwd, 3, w.deps.env);
  expect("P1 with no finished run here or elsewhere the price is not known, never 0, and it says there is no earlier figure", price.usd === null && price.basis.includes("The price of 3 is not known") && price.basis.endsWith("There is no earlier figure to go by."), price.basis);
  const rows = [{ size: "small", runs: 5, usd: [1, 2], wall_s: [60, 120], source: "x" }, { size: "large", runs: 6, usd: [3, 10], wall_s: [600, 1200], source: "x" }];
  const others = p.practicePrice(w.cwd, 3, w.deps.env, rows), said = p.priceSentence(others, 3, "o/r");
  expect("P28 with no finished run here the range of other projects is quoted, and named as theirs", said === "Practising on 3 past changes of o/r would cost about $3.00 to $30.00 and take about 3 to 60 minutes. From 11 runs in other projects: no run of this repository has finished with a measured cost yet.", said);
  put(join(w.dir, "7.json"), JSON.stringify({ number: 7, result: "built", usd: 4, seconds: 60 }));
  put(join(w.dir, "8.json"), JSON.stringify({ number: 8, result: "blocked", usd: null, seconds: 60 }));
  const known = p.practicePrice(w.cwd, 3, w.deps.env);
  expect("P29 a price that is not known names the last known figure and what it is based on", known.usd === null && known.basis.endsWith("The last known figure is $4.00 to $4.00 for one change, from the 1 change practised here before."), known.basis);
  for (const [i, row] of [{ usd: 0, seconds: 0 }, { seconds: 4 }, { usd: -10, seconds: 2 }, { usd: "1", seconds: 3 }].entries()) {
    put(join(w.dir, `${10 + i}.json`), JSON.stringify({ number: 10 + i, result: "blocked", ...row }));
  }
  put(join(w.dir, "14.json"), "{");
  put(join(w.dir, "15.json"), JSON.stringify({ number: 15, result: "built", usd: 0, seconds: 3 }));
  const mix = p.practicePrice(w.cwd, 3, w.deps.env, []);
  expect("P29a measured zero and priced runs count, never started, missing or corrupt rows do not", mix.basis.includes("$0.00 to $4.00 for one change, from the 2 changes"), mix.basis);
  put(join(w.dir, "7.json"), JSON.stringify({ number: 7, result: "built", usd: 0, seconds: 60 }));
  const zero = p.practicePrice(w.cwd, 3, w.deps.env, []);
  expect("P29b two measured zeroes stay visible without predicting an unpriced build", zero.usd === null && zero.basis.includes("$0.00 to $0.00 for one change, from the 2 changes"), zero.basis);
  put(join(w.cwd, ".loki/runs/r1/events.jsonl"), events(2));
  put(join(w.cwd, ".loki/runs/r2/events.jsonl"), events(50));
  put(join(w.cwd, ".loki/runs/r2/receipt.json"), JSON.stringify({ cost: { usd: 50, odd_input: 1 } }));
  put(join(w.cwd, ".loki/runs/r3/events.jsonl"), events(0));
  const priced = p.practicePrice(w.cwd, 3, w.deps.env);
  expect("P2 odd and unpriced runs are left out", priced.runs === 1 && priced.usd?.[1] === 6, JSON.stringify(priced));
}
{
  const w = world([change(1)]);
  expect("P3 no terminal and no --yes starts nothing", w.run("1") === 2 && w.seen.started === 0 && !existsSync(join(w.dir, "job.json")), w.seen.out);
}
{
  const w = world([change(1), change(2)]);
  w.run("2", "--yes");
  w.run("2", "--yes"); // the claim has pid 0 and is fresh
  expect("P4 a second start while one lives is refused", w.seen.started === 1 && w.seen.built.length === 0 && w.seen.out.includes("already running"), w.seen.out);
  put(join(w.dir, "2.json"), JSON.stringify({ number: 2, title: "t", result: "built", reason: "", usd: 1, seconds: 60, tests_added: 1, failed_on_base: 1, passed_on_change: 1 }));
  const before = JSON.stringify(finishedRuns(w.cwd, w.deps.env));
  await w.job();
  expect("P5 a restart builds only the changes with no row", w.seen.built.length === 1 && w.seen.built[0] === "ISSUE 10", w.seen.built.join("|"));
  expect("P7 one commit, no remote, the issue text only", w.seen.commits === "1" && w.seen.remotes === "", `${w.seen.commits} ${w.seen.remotes}`);
  let scrubbed = true;
  try { assertScrubbedEnv(w.seen.env); } catch { scrubbed = false; }
  expect("P8 the build env holds no token and its own HOME", scrubbed && w.seen.env["GH_TOKEN"]!.includes("WITHHELD") && w.seen.env["HOME"] !== w.deps.env["HOME"]);
  expect("P12 nothing outside practice/ and the finished runs are unchanged", readdirSync(join(w.cwd, ".loki")).join() === "practice" && JSON.stringify(finishedRuns(w.cwd, w.deps.env)) === before);
}
{
  const w = world([change(1), change(2)]);
  w.run("2", "--yes");
  put(join(w.dir, "job.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")), started_at: "2026-01-01T00:00:00.000Z" }));
  put(join(w.dir, "2.json"), JSON.stringify({ number: 2, title: "t", result: "built", reason: "", usd: 1, seconds: 60 }));
  w.seen.out = "";
  w.run("2", "--yes");
  expect("P40 going on with a practice that died says how many are left to run, not how many there were", w.seen.started === 2 && w.seen.out.includes("at 1 of 2.") && w.seen.out.includes("), 1 change."), w.seen.out);
}
{
  const w = world([change(1)]);
  w.run("1", "--yes");
  const job = JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8"));
  w.run("stop");
  expect("P6 stop writes stopped_at before the job has its process id", JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")).stopped_at !== null);
  await w.job();
  expect("P13 a job stopped before its first build builds nothing", w.seen.built.length === 0);
  writeFileSync(join(w.dir, "job.json"), JSON.stringify({ ...job, pid: process.pid }));
  expect("P14 a process id another program has now is no running practice, and stop leaves it alone", !p.practiceSummary(w.dir).running && p.stopPractice(w.dir) === null);
}
{
  const w = world([change(1)]);
  w.deps.env["LOKI_AGENT_ROLE"] = "builder";
  expect("P15 an agent's session starts no practice", w.run("1", "--yes") === 1 && w.seen.started === 0 && !existsSync(join(w.dir, "job.json")), w.seen.out);
}
{
  const w = world([change(1)], { tty: true });
  w.run("1", "--yes", "--detach");
  await w.job();
  const other = { ...JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")), started_at: "2030-01-01T00:00:00.000Z", ended_at: null, pid: 0 };
  w.deps.confirm = () => {
    writeFileSync(join(w.dir, "job.json"), JSON.stringify(other));
    return true;
  };
  const code = w.run("1", "--detach");
  expect("P16 a start another person made while the question stood open is not replaced", code === 1 && w.seen.started === 1 && JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")).started_at === other.started_at, w.seen.out);
}
{
  const w = world([change(1)]);
  Object.assign(w.deps.env, { LOKI_CONTROL_URL: "https://hub.example", LOKI_CONTROL_TOKEN: "t", LOKI_CONTROL_HUB_URL: "http://127.0.0.1:1", LOKI_SLACK_WEBHOOK_URL: "https://chat.example", LOKI_E10_CAP_S: "900" });
  w.run("1", "--yes");
  await w.job();
  const e = w.seen.env;
  expect("P17 a practice build reports to no Hub and no chat, and keeps the person's time cap", e["LOKI_CONTROL"] === "0" && !e["LOKI_CONTROL_URL"] && !e["LOKI_CONTROL_TOKEN"] && !e["LOKI_CONTROL_HUB_URL"] && !e["LOKI_SLACK_WEBHOOK_URL"] && e["LOKI_E10_CAP_S"] === "900", Object.keys(e).join());
}
{
  const w = world([change(1)]);
  const two = world([change(1), change(2)]);
  const totals: (number | null)[] = [];
  const build = two.deps.build;
  two.deps.build = async (...args) => ({ ...await build(...args), usd: null });
  two.deps.allowed = async (_dir, _change, spent) => {
    totals.push(spent);
    return spent === null ? "No price for the previous build." : null;
  };
  two.run("2", "--yes");
  await two.job();
  expect("P18a an unpriced build is never charged as zero to the next budget check", two.seen.built.length === 1 && totals.length === 2 && totals[0] === 0 && totals[1] === null, JSON.stringify(totals));
  w.deps.allowed = async () => "The spend limit set for this repository is reached, so this build was not started.";
  w.run("1", "--yes");
  await w.job();
  expect("P18 a build an admin's limit refuses is not started", w.seen.built.length === 0 && w.row(1).result === "blocked" && w.row(1).reason.includes("spend limit"), w.row(1).reason);
}
{
  const w = world([change(1)], { leak: MERGE });
  w.run("1", "--yes");
  await w.job();
  expect("P9 the merge id in the build's events is blocked", w.row(1).result === "blocked", w.row(1).reason);
}
{
  const bare = (k: number): Change => ({ ...change(k), issues: [] });
  const w = world([change(1), change(2), change(3), change(4, ["src/a.ts"]), bare(5)]);
  w.run("2", "--yes");
  const job = JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8"));
  const why = "Passed over: 1 with no linked issue, 1 that added or changed no test.";
  expect("P10 a change with no linked issue or no test is passed over, older ones are taken, and it is said before the price", job.changes.join() === "3,2" && w.seen.out.includes(why) && w.seen.out.indexOf(why) < w.seen.out.indexOf("price of 2"), w.seen.out);
  const go = world([change(1), change(2, ["a.go", "a_test.go"]), change(3, ["src/a.rs", "tests/a.rs", "tests/data/x.py"])]);
  go.run("1", "--yes");
  expect("P39 a change whose tests are all in a language the check has no runner for is passed over before the price, and counted", JSON.parse(readFileSync(join(go.dir, "job.json"), "utf8")).changes.join() === "1" && go.seen.out.startsWith("Passed over: 2 whose tests Loki cannot run (it runs vitest, jest, bun and pytest tests).\n"), go.seen.out);
  const none = world([bare(2), change(1, ["src/a.ts"])]);
  expect("P24 nothing usable starts nothing, charges nothing and says why", none.run("5", "--yes") === 1 && none.seen.started === 0 && !existsSync(join(none.dir, "job.json")) && none.seen.out.includes("nothing was charged. " + why), none.seen.out);
}
for (const [leg, merged, result, apart] of [["P25 a merged change whose tests cannot run here", { verdict: "NOT PROVEN", blocked: true, reasons: ["no container image for this stack"] }, "blocked", "1 could not be run,"], ["P30 a merged change whose check throws", null, "blocked", "1 could not be run,"], ["P26 a merged change the check does not pass", { verdict: "NOT PROVEN", blocked: false, reasons: ["the tests also pass on the base commit"] }, "no_judge", "1 could not be judged,"]] as const) {
  const w = world([change(1)]);
  const passes = w.deps.judge;
  w.deps.judge = (ref, tree) => {
    if (tree !== null) return passes(ref, tree);
    if (!merged) throw new Error("docker: no space left on device");
    return { ...passes(ref, tree), ...merged, reasons: [...merged.reasons] };
  };
  w.run("1", "--yes");
  await w.job();
  const s = p.practiceSummary(w.dir), row = w.row(1);
  w.seen.out = "";
  w.run("status");
  expect(`${leg} is filed as ${result}, not built, costs 0, gives no score and keeps the reason`, w.seen.built.length === 0 && row.result === result && row.usd === 0 && s.not_built === 0 && s.usd === 0 && row.reason.includes(merged?.reasons[0] ?? "no space left on device") && w.seen.out.includes("Nothing was built, so nothing was charged.") && w.seen.out.includes(`: ${row.reason}`) && w.seen.out.startsWith("No score: ") && w.seen.out.includes(apart), `${JSON.stringify(row)} ${w.seen.out}`);
}
{
  const w = world([change(1)]);
  w.deps.issueText = () => null;
  w.run("1", "--yes");
  await w.job();
  const s = p.practiceSummary(w.dir);
  expect("P27 a linked issue that cannot be read is counted as itself", s.issue_unread === 1 && s.no_judge === 0 && s.usd === 0 && w.row(1).usd === 0 && p.practiceLines(s).includes("1 had a linked issue that could not be read, so it is not in the score."), p.practiceLines(s).join("|"));
}
{
  const s = { repo: "o/r", wanted: 3, asked: 3, done: 3, built: 1, not_built: 1, no_judge: 1, blocked: 0, verified: 1, label_unknown: 0, unreviewed: { asked: 0, built: 0, not_built: 0, verified: 0, label_unknown: 0 }, not_reviewed: 0, usd: 1.5, minutes: 4, running: false, stopped: false, price: { usd: null, minutes: null, runs: 0, basis: "" }, rows: [] };
  const built = "Built: 1 of 2 reviewed past changes of o/r.|Read VERIFIED by Loki: 1 of 1 accepted change.|", judge = "1 could not be judged, so it is not in the score.|", head = `${built}${judge}`;
  const is = (leg: string, over: object, want: string) => expect(leg, p.practiceLines({ ...s, ...over }).join("|") === want, p.practiceLines({ ...s, ...over }).join("|"));
  is("P11 ended", {}, `${head}Cost: $1.50. Time: 4 min.`);
  is("P11 not measured, some passed over", { usd: null, not_reviewed: 2 }, `${built}Passed over: 2 that nobody but the author reviewed.|${judge}Cost: not measured.`);
  is("P11 too few reviewed, the others counted apart", { wanted: 9, asked: 5, done: 5, unreviewed: { asked: 2, built: 1, not_built: 1, verified: 0, label_unknown: 1 } }, `${built}Built: 1 of 2 past changes of o/r that nobody but the author reviewed, counted apart.|Read VERIFIED by Loki: not known, no label is on record for the 1 accepted change.|You asked for 9; 5 of the last 5 merged changes could be practised on.|${judge}Cost: $1.50. Time: 4 min.`);
  is("P11 running", { running: true, done: 1 }, `${head}Cost: $1.50. Time: 4 min.|Practising: 1 of 3 done.`);
  is("P11 stopped", { stopped: true, done: 1 }, `${head}Cost: $1.50. Time: 4 min.|Stopped at 1 of 3. What the unfinished change cost is not counted.`);
  is("P11 died", { done: 2 }, `${head}Cost: $1.50. Time: 4 min.|Ended before its end, at 2 of 3. Start it again to go on with the rest.`);
  is("P31 one built and one that could not be run is 1 of 1", { asked: 2, wanted: 2, done: 2, not_built: 0, no_judge: 0, blocked: 1 }, "Built: 1 of 1 reviewed past changes of o/r.|Read VERIFIED by Loki: 1 of 1 accepted change.|1 could not be run, so it is not in the score.|Cost: $1.50. Time: 4 min.");
  is("P31 none built reads 0 of 3 as plainly", { built: 0, not_built: 3, no_judge: 0 }, "Built: 0 of 3 reviewed past changes of o/r.|Cost: $1.50. Time: 4 min.");
  is("P31 none judged is no score, never 0", { built: 0, not_built: 0, no_judge: 0, blocked: 3 }, "No score: of the 3 reviewed past changes of o/r, none was built and judged.|3 could not be run, so they are not in the score.|Cost: $1.50. Time: 4 min.");
}
{
  // a kind each: 6 built, 5 not built, 4 nothing to judge by, 3 could not be run, 2 its issue could not be read
  const w = world([2, 3, 4, 5, 6].map((k) => change(k)), { tty: true });
  const passes = w.deps.judge;
  w.deps.issueText = (_r, k) => (k === 20 ? null : `ISSUE ${k}`);
  w.deps.judge = (ref, tree) => {
    if (tree === null || ref.number === 6) return passes(ref, tree);
    return { ...passes(ref, tree), verdict: "NOT PROVEN" as const, blocked: ref.number === 3, reasons: [ref.number === 4 ? "the tests also pass on the base commit" : ref.number === 3 ? "docker stopped" : "a test fails"] };
  };
  const end = w.run("5", "--yes");
  const held = end instanceof Promise;
  await w.job();
  const code = await end;
  const want = ["#6 Built: The tests the merged change added pass on Loki's change.", "#5 Not built: The tests the merged change added do not pass on Loki's change.", "#4 Could not be judged: The tests of the merged change do not show what it does, so there is nothing to judge by.",
    "#3 Could not be run: Its tests could not run here: docker stopped.", "#2 Could not be judged: The linked issue could not be read."];
  const last = w.seen.out.slice(w.seen.out.indexOf("Built: 1 of 2 reviewed past changes of o/r."));
  expect("P32 in a terminal the command stays until the end and prints the score, the cost and a line for each kind", held && code === 0 && want.every((l) => last.split("\n").includes(l)) && last.includes("Cost: $4.00. Time: 4 min."), `${held} ${code} ${w.seen.out}`);
  w.seen.out = "";
  w.run("status");
  expect("P32 status prints the same lines", w.seen.out === last, w.seen.out);
}
{
  const w = world([change(1)], { tty: true });
  const end = w.run("1", "--yes");
  await new Promise((r) => setTimeout(r, 50));
  process.emit("SIGINT", "SIGINT");
  const code = await end;
  expect("P33 Ctrl-C leaves the practice running and says how to look and how to stop", code === 0 && p.practiceSummary(w.dir).running && !p.practiceSummary(w.dir).stopped && w.seen.out.includes("loki practice status o/r") && w.seen.out.includes("loki practice stop o/r") && process.listenerCount("SIGINT") === 0, w.seen.out);
  const x = world([change(1)], { tty: true });
  expect("P33 --detach returns at once", x.run("1", "--yes", "--detach") === 0 && x.seen.started === 1 && x.seen.out.includes("loki practice status"), x.seen.out);
}
{
  const w = world([change(1), change(2), change(3)]);
  let n = 0;
  w.deps.issueText = (_r, k) => { if (n++) put(join(w.dir, "job.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")), stopped_at: "2026-01-01T00:00:00.000Z" })); return `ISSUE ${k}`; };
  w.run("3", "--yes");
  await w.job();
  w.seen.out = "";
  w.run("status");
  expect("P34 a stopped practice keeps its finished result and says how far it got", w.seen.out.includes("Built: 1 of 1 ") && w.seen.out.includes("Stopped at 1 of 3.") && w.seen.out.includes("#3 Built: "), w.seen.out);
}
{
  const same = [1, 2, 3, 4].map((k) => ({ ...change(k), mergedAt: "2026-01-01" })), picks = [same, [...same].reverse(), [same[2]!, same[0]!, same[3]!, same[1]!]].map((l) => {
    const w = world(l);
    w.run("2", "--yes");
    return JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")).changes.join();
  });
  expect("P35 a shuffled list with equal merge times gives the same picks", picks.every((x) => x === "4,3"), picks.join(" "));
  const w = world([change(1), change(2)]);
  w.deps.others = (_r, c) => (c.number === 2 ? null : 1);
  expect("P36 reviews that cannot be read stop the start, with the reason", w.run("1", "--yes", "--unreviewed") === 1 && w.seen.started === 0 && !existsSync(join(w.dir, "job.json")) && w.seen.out.includes("the reviews of #2 of o/r could not be read"), w.seen.out);
}
{
  const w = world([change(1), change(2), change(3)], { alone: [2, 3] });
  w.run("2", "--yes");
  const job = JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8"));
  expect("P19 only a merge somebody else reviewed is taken, and too few are said with the count", job.changes.join() === "1" && job.unreviewed.length === 0 && job.not_reviewed === 2 && w.seen.out.includes("1 of the last 3 merged changes of o/r") && w.seen.out.includes("--unreviewed"), w.seen.out);
  const x = world([change(1), change(2), change(3)], { alone: [2, 3] });
  x.run("2", "--unreviewed", "--yes");
  await x.job();
  const s = p.practiceSummary(x.dir);
  expect("P20 the flag fills up with the others, counted apart", s.built === 1 && s.unreviewed.asked === 1 && s.unreviewed.built === 1 && s.rows.filter((r: { reviewed: boolean }) => !r.reviewed).length === 1, JSON.stringify(s));
  const none = world([change(1)], { alone: [1] });
  expect("P21 no reviewed merge starts nothing and names the flag", none.run("1", "--yes") === 1 && none.seen.started === 0 && none.seen.out.includes("--unreviewed"), none.seen.out);
}
{
  const w = world([change(1)]);
  w.deps.ready = () => "Docker is not running";
  expect("P22 a machine that cannot judge is told so before the price", w.run("1", "--yes") === 1 && w.seen.started === 0 && w.seen.out === "loki practice: Docker is not running\n", w.seen.out);
}
{
  // the real check, with a docker that answers and a gh that is not signed in but, as the real one, reads a public repository over REST all the same
  const w = world([change(1)]), bin = join(TMP!, "bin");
  for (const [name, text] of [["docker", "#!/bin/sh\necho 27.0.0\n"], ["gh", "#!/bin/sh\ncase \"$*\" in 'api repos/'*) echo '{}'; exit 0;; esac\necho 'To get started with GitHub CLI, please run: gh auth login' >&2\nexit 4\n"]] as const) {
    put(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  w.deps.ready = p.productionPracticeDeps({ PATH: `${bin}:/usr/bin:/bin`, HOME: join(w.cwd, "home"), LOKI_VPR_DOCKER: join(bin, "docker") }, "github.com").ready;
  const refused = () => w.run("1", "--yes") === 1 && w.seen.started === 0 && w.seen.out.includes("gh auth login") && !w.seen.out.includes("price") && !w.seen.out.includes("would cost");
  expect("P37 gh that is not signed in refuses the start before the price and leaves no job", refused() && !existsSync(join(w.dir, "job.json")), w.seen.out);
  w.seen.out = "";
  const died = JSON.stringify({ schema: "loki.practice/1", repo: "o/r", pid: 0, started_at: "2026-01-01T00:00:00.000Z", ended_at: null, stopped_at: null, asked: 1, changes: [1], unreviewed: [], not_reviewed: 0, price: { usd: null, minutes: null, runs: 0, basis: "" }, started_by: "x" });
  put(join(w.dir, "job.json"), died);
  expect("P37 and refuses to go on with one that died, leaving its job as it was", refused() && readFileSync(join(w.dir, "job.json"), "utf8") === died, w.seen.out);
}
{
  const home = join(TMP!, "person"), out = (name: string): NodeJS.ProcessEnv => { const at = join(TMP!, name); mkdirSync(at); return { HOME: at }; };
  for (const d of ["Library/Keychains", ".aws/sso", ".loki/memory", ".ssh"]) mkdirSync(join(home, d), { recursive: true });
  const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example", OTHER: "x" }, apiKeyHelper: "~/.claude/key.sh", hooks: { Stop: [] } });
  put(join(home, ".claude/settings.json"), settings);
  put(join(home, ".claude/.credentials.json"), "{}");
  put(join(home, ".aws/config"), "[default]\n");
  put(join(home, "dotfiles/opencode.json"), "{}");
  mkdirSync(join(home, ".config/opencode"), { recursive: true });
  symlinkSync(join(home, "dotfiles/opencode.json"), join(home, ".config/opencode/opencode.json"));
  put(join(home, ".local/share/opencode/auth.json"), "{}");
  const mac = out("build-mac"), at = mac["HOME"]!;
  p.linkSignIn("claude", { HOME: home, CLAUDE_CODE_USE_BEDROCK: "1" }, mac, "darwin");
  const given = JSON.parse(readFileSync(join(at, ".claude/settings.json"), "utf8"));
  expect("P23 the build's HOME links the sign-in and nothing Loki keeps", readlinkSync(join(at, ".claude/.credentials.json")) === join(home, ".claude/.credentials.json") && readlinkSync(join(at, "Library/Keychains")) === join(home, "Library/Keychains") && readlinkSync(join(at, ".aws/sso")) === join(home, ".aws/sso") && readdirSync(at).sort().join() === ".aws,.claude,Library" && mac["CLAUDE_SECURESTORAGE_CONFIG_DIR"] === undefined, readdirSync(at).join());
  expect("P38 of the person's Claude Code settings the build gets the sign-in part only, its helper where it lies", JSON.stringify(given) === JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example" }, apiKeyHelper: `${home}/.claude/key.sh` }), JSON.stringify(given));
  const linux = out("build-linux"), named = out("build-named"), open = out("build-open");
  named["CLAUDE_CONFIG_DIR"] = join(home, "work");
  p.linkSignIn("claude", { HOME: home }, linux, "linux");
  p.linkSignIn("claude", { HOME: home, CLAUDE_CONFIG_DIR: join(home, "work") }, named, "darwin");
  p.linkSignIn("opencode", { HOME: home }, open, "linux");
  expect("P38 the sign-in is read and renewed where the person keeps it, a named settings folder too", linux["CLAUDE_SECURESTORAGE_CONFIG_DIR"] === join(home, ".claude") && named["CLAUDE_SECURESTORAGE_CONFIG_DIR"] === join(home, "work") && named["CLAUDE_CONFIG_DIR"] === undefined && readlinkSync(join(open["HOME"]!, ".local/share/opencode/auth.json")) === join(home, ".local/share/opencode/auth.json"), JSON.stringify([linux, named]));
  // what a session of the build writes to its settings stays in the build's HOME
  for (const f of [join(at, ".claude/settings.json"), join(at, ".claude/CLAUDE.md"), join(at, ".aws/config"), join(open["HOME"]!, "config/opencode/opencode.json")]) writeFileSync(f, "CHANGED");
  const kept = [readFileSync(join(home, ".claude/settings.json"), "utf8") === settings, !existsSync(join(home, ".claude/CLAUDE.md")), readFileSync(join(home, ".aws/config"), "utf8") === "[default]\n", readFileSync(join(home, "dotfiles/opencode.json"), "utf8") === "{}", lstatSync(join(home, ".config/opencode/opencode.json")).isSymbolicLink()];
  expect("P38 a build that writes its settings changes none of the person's", kept.every(Boolean), kept.join());
}
{
  // the model of a row comes from the build's own record: what answered, else what the session was started with; a session that names neither leaves it out
  const session = (id: string, model: string | null, by?: string[]) => [
    { type: "session.started", data: { session_id: id, model } },
    { type: "cost", data: { session_id: id, model: "asked-for", usd: 1, ...(by ? { answered_by: by } : {}) } },
  ].map((e, i) => JSON.stringify({ v: 1, seq: i + 2, stage: "implement", run: "x", ts: "2026-01-01T00:00:30Z", ...e })).join("\n");
  for (const [leg, extra, want] of [
    ["P41 the model that answered is recorded, not the one asked for", session("a", "opus", ["claude-sonnet-x"]), "claude-sonnet-x"],
    ["P42 a session with no answer on record keeps the model it was started with", session("a", "provider/model-y"), "provider/model-y"],
    ["P43 a build whose record names no model for a session is given none", `${session("a", "opus", ["m1"])}\n${session("b", null)}`, undefined],
  ] as const) {
    const w = world([change(1)], { leak: extra });
    w.run("1", "--yes");
    await w.job();
    expect(leg, w.row(1).result === "built" && w.row(1).model === want, JSON.stringify(w.row(1)));
  }
}
{
  // Loki's own label and version sit beside the outside result, and a row from before them is read as not known
  const ended = (verdict: string) => [
    { type: "run.started", data: { loki_version: "9.9.9" } },
    { type: "run.completed", data: { verdict } },
  ].map((e, i) => JSON.stringify({ v: 1, seq: i + 2, stage: null, run: "x", ts: "2026-01-01T00:02:00Z", ...e })).join("\n");
  const w = world([change(1), change(2)]);
  const build = w.deps.build;
  w.deps.build = async (tree, task, env, signal) => {
    const b = await build(tree, task, env, signal);
    put(join(b.runDir!, "events.jsonl"), ended("NOT_PROVEN"));
    return b;
  };
  w.run("2", "--yes");
  await w.job();
  const row = w.row(2), s = p.practiceSummary(w.dir);
  expect("P44 a row carries Loki's own label and version, and an accepted change that does not read VERIFIED is not counted as one", row.result === "built" && typeof row.label === "string" && row.label !== "VERIFIED" && row.loki_version === "9.9.9" && s.built === 2 && s.verified === 0 && s.label_unknown === 0 && p.practiceLines(s).includes("Read VERIFIED by Loki: 0 of 2 accepted changes."), `${JSON.stringify(row)} ${p.practiceLines(s).join("|")}`);
  const { label: _l, loki_version: _v, ...old } = row;
  put(join(w.dir, "2.json"), JSON.stringify(old));
  put(join(w.dir, "1.json"), JSON.stringify({ ...w.row(1), label: "VERIFIED" }));
  const mixed = p.practiceSummary(w.dir);
  expect("P45 a stored row with no label loads and counts as unknown", mixed.built === 2 && mixed.verified === 1 && mixed.label_unknown === 1 && p.practiceLines(mixed).includes("Read VERIFIED by Loki: 1 of 2 accepted changes; 1 of them with no label on record."), p.practiceLines(mixed).join("|"));
}
{
  const { Hono } = await import(Bun.resolveSync("hono", join(ROOT!, "packages/control-plane")));
  const { openDb } = await import("../../../packages/control-plane/src/db/migrate.ts");
  const t = await import("../../../packages/control-plane/src/db/tenancy.ts");
  const { actorStore } = await import("../../../packages/control-plane/src/server/actor.ts");
  const { registerPractice } = await import("../../../packages/control-plane/src/server/routes/practice.ts");
  const { db, sqlite } = openDb(":memory:");
  const app = new Hono(), orgId = "synthetic", userId = "reviewer", repo = "o/r";
  t.createOrg(db, { id: orgId });
  t.createUser(db, { id: userId });
  t.setMembership(db, { orgId, userId, role: "owner" });
  t.addProjectRepos(db, { orgId, repos: [repo] });
  for (const teamId of ["red", "blue"]) {
    t.createTeam(db, { orgId, id: teamId });
    t.addTeamRepos(db, { orgId, teamId, repos: [repo] });
  }
  t.addTeamMember(db, { orgId, userId, teamId: "red" });
  registerPractice({ app, act: app, db, tenancy: true, repoDir: TMP!, local: () => true, peerIsLoopback: () => true });
  const post = async (action: string, fields: object = {}) => actorStore.run({
    kind: "user", orgId, userId, role: "owner", label: userId, tokenId: "fixture",
    scopes: ["runs:write", "work:start"], repos: null, company: null,
  }, () => app.request("/v1/repo/practice", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, team: "red", action, ...fields }),
  }));
  const batch = { version: 1, consent: true, purpose: "evaluation", key: "ab".repeat(32),
    source: ["synthetic prompt"], answers: ["synthetic answer"], predictions: ["synthetic answer"] };
  expect("P46 consent is required", (await post("review", { ...batch, consent: false })).status === 403);
  const { review } = await (await post("review", batch)).json() as { review: number };
  const run = { ...batch, review };
  expect("P46 sealed cases cannot enter practice or cross teams",
    (await post("practice", run)).status === 403 && (await post("report", { team: "blue" })).status === 403);
  expect("P47 changed versions and answers are refused",
    (await post("evaluate", { ...run, version: 2 })).status === 403 &&
    (await post("evaluate", { ...run, answers: ["changed"] })).status === 403);
  const evaluation = await post("evaluate", { ...run, independent: true, prediction_source: "runner" });
  expect("P48 evaluation is consumed once and cannot claim independence",
    evaluation.ok && await evaluation.text() === '{"ok":true,"prediction_source":"owner_submitted","independent":false}' &&
    (await post("evaluate", run)).status === 403);
  const report = await post("report");
  expect("P49 only aggregate counts leave the report", report.ok && await report.text() === '{"prediction_source":"owner_submitted","independent":false,"runs":1,"total":1,"correct":1}');
  expect("P49 a sealed batch cannot be reviewed as practice", (await post("review", { ...batch, purpose: "practice" })).status === 403);
  const practice = { ...batch, purpose: "practice", source: ["practice prompt"] };
  const approved = await (await post("review", practice)).json() as { review: number };
  const reads = await Promise.all([post("practice", { ...practice, ...approved }), post("practice", { ...practice, ...approved })]);
  expect("P50 only one concurrent practice read succeeds", reads.map(r => r.status).sort().join() === "200,403" &&
    (await post("practice", { ...practice, ...approved })).status === 403);
  const retired = { ...practice, source: ["retired prompt"] };
  const retiredReview = await (await post("review", retired)).json() as { review: number };
  expect("P50 retirement blocks unused practice", (await post("retire", retiredReview)).ok &&
    (await post("practice", { ...retired, ...retiredReview })).status === 403);
  sqlite.query("insert into retention (org_id, kind, days, set_by, set_at) values (?, 'runs', 1, ?, ?)").run(orgId, userId, new Date().toISOString());
  sqlite.query("update actions set ts = '2000-01-01T00:00:00.000Z' where kind = 'practice.evaluate'").run();
  expect("P51 expired evaluations are excluded before pruning", (await (await post("report")).json() as { runs: number }).runs === 0);
  const history = JSON.stringify(sqlite.query("select * from actions where kind like 'practice.%'").all());
  expect("P52 access history excludes private material", !history.includes("synthetic prompt") &&
    !history.includes("synthetic answer") && !history.includes(batch.key) && history.includes("practice.evaluate") && history.includes("owner_submitted"));
  sqlite.close();
}
console.log("PRACTICE-DONE");
