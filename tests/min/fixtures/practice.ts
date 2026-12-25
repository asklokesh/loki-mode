// Guard rows of `loki practice` (loki-ts/src/commands/practice.ts). Fake deps: no docker, no gh, no model. Prints "PASS: <leg>" or "FAIL: <leg>: <why>",
// then "PRACTICE-DONE". New file: fixtures/verify-pr.ts drives the judge; this drives the job that builds. Usage: bun practice.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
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
  expect("P1 no finished run reads not measured, never 0", price.usd === null && price.basis.includes("not measured"), price.basis);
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
  w.run("1", "--yes");
  await w.job();
  const other = { ...JSON.parse(readFileSync(join(w.dir, "job.json"), "utf8")), started_at: "2030-01-01T00:00:00.000Z", ended_at: null, pid: 0 };
  w.deps.confirm = () => {
    writeFileSync(join(w.dir, "job.json"), JSON.stringify(other));
    return true;
  };
  const code = w.run("1");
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
  const none = world([bare(2), change(1, ["src/a.ts"])]);
  expect("P24 nothing usable starts nothing, charges nothing and says why", none.run("5", "--yes") === 1 && none.seen.started === 0 && !existsSync(join(none.dir, "job.json")) && none.seen.out.includes("nothing was charged. " + why), none.seen.out);
}
for (const [leg, merged] of [["P25 a merged change whose tests cannot run here", { verdict: "NOT PROVEN", blocked: true, reasons: ["no container image for this stack"] }], ["P26 a merged change the check does not pass", { verdict: "NOT PROVEN", blocked: false, reasons: ["the tests also pass on the base commit"] }]] as const) {
  const w = world([change(1)]);
  const passes = w.deps.judge;
  w.deps.judge = (ref, tree) => (tree === null ? { ...passes(ref, tree), ...merged, reasons: [...merged.reasons] } : passes(ref, tree));
  w.run("1", "--yes");
  await w.job();
  const s = p.practiceSummary(w.dir), row = w.row(1);
  w.seen.out = "";
  w.run("status");
  expect(`${leg} is not built, costs 0 and keeps the reason`, w.seen.built.length === 0 && row.result === "no_judge" && row.usd === 0 && s.not_built === 0 && s.usd === 0 && row.reason.includes(merged.reasons[0]) && w.seen.out.includes("Nothing was built, so nothing was charged.") && w.seen.out.includes(`#1: ${row.reason}`), `${JSON.stringify(row)} ${w.seen.out}`);
}
{
  const w = world([change(1)]);
  w.deps.issueText = () => null;
  w.run("1", "--yes");
  await w.job();
  const s = p.practiceSummary(w.dir);
  expect("P27 a linked issue that cannot be read is counted as itself", s.issue_unread === 1 && s.no_judge === 0 && p.practiceLines(s).includes("1 had a linked issue that could not be read."), p.practiceLines(s).join("|"));
}
{
  const s = { repo: "o/r", wanted: 3, asked: 3, done: 3, built: 2, not_built: 0, no_judge: 1, blocked: 0, unreviewed: { asked: 0, built: 0 }, not_reviewed: 0, usd: 1.5, minutes: 4, running: false, stopped: false, price: { usd: null, minutes: null, runs: 0, basis: "" }, rows: [] };
  const built = "Built: 2 of 3 reviewed past changes of o/r.|", head = `${built}1 could not be judged.|`;
  const is = (leg: string, over: object, want: string) => expect(leg, p.practiceLines({ ...s, ...over }).join("|") === want, p.practiceLines({ ...s, ...over }).join("|"));
  is("P11 ended", {}, `${head}Cost: $1.50. Time: 4 min.`);
  is("P11 not measured, some passed over", { usd: null, not_reviewed: 2 }, `${built}Passed over: 2 that nobody but the author reviewed.|1 could not be judged.|Cost: not measured.`);
  is("P11 too few reviewed, the others counted apart", { wanted: 9, asked: 5, unreviewed: { asked: 2, built: 1 } }, `${built}Built: 1 of 2 past changes of o/r that nobody but the author reviewed, counted apart.|You asked for 9; 5 of the last 5 merged changes could be practised on.|1 could not be judged.|Cost: $1.50. Time: 4 min.`);
  is("P11 running", { running: true, done: 1 }, `${head}Cost: $1.50. Time: 4 min.|Practising: 1 of 3 done.`);
  is("P11 stopped", { stopped: true, done: 1 }, `${head}Cost: $1.50. Time: 4 min.|Stopped at 1 of 3. What the unfinished change cost is not counted.`);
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
  const home = join(TMP!, "person"), build = join(TMP!, "build-home");
  for (const d of [".claude", "Library/Keychains", ".aws", ".loki/memory", ".ssh"]) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(build);
  p.linkSignIn("claude", { HOME: home }, { HOME: build }, "darwin");
  expect("P23 the build's HOME links the sign-in and nothing Loki keeps", readlinkSync(join(build, ".claude")) === join(home, ".claude") && readlinkSync(join(build, "Library/Keychains")) === join(home, "Library/Keychains") && readdirSync(build).sort().join() === ".claude,Library", readdirSync(build).join());
}
console.log("PRACTICE-DONE");
