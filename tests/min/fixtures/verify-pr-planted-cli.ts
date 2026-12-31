import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: start, status and stop of a planted run (loki-ts/src/commands/verify_pr_history.ts), with fake deps: no docker,
// no gh, no background process. New file: the other verify-pr fixtures are owned elsewhere. Usage: bun verify-pr-planted-cli.ts <repo root> <tmp dir>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const vh = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_history.ts"));

const expect = (leg: string, cond: boolean, why: string) => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
mkdirSync(TMP!, { recursive: true });

let starts = 0, docker = true, text = "";
const deps = {
  list: () => [1, 2].map((number) => ({ number, title: "t", body: "", mergedAt: `2026-01-0${number}T00:00:00Z`, others: 1 })),
  start: () => { starts++; return process.pid; },
  docker: () => docker,
};
const run = (...args: string[]) => { text = ""; return vh.runHistory(["--history", "planted", ...args], TMP!, "github.com", deps, (s: string) => (text += s), (s: string) => (text += s)); };
const status = () => { run("status", "o/r", "--json"); return JSON.parse(text); };
const dir = vh.historyDir(TMP!, "o/r", "planted");

docker = false;
expect("no docker: exit 2, nothing written", run("2", "o/r") === 2 && !existsSync(dir) && starts === 0, text);
docker = true;
expect("no run yet", status().state === "none" && status().per_version_s === null, text);

expect("starts", run("2", "o/r") === 0 && starts === 1 && text.includes("not measured"), text);
const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
expect("job file", job.schema === "loki.verify-pr-planted/1" && job.versions === null && vh.isHistoryDir(dir), JSON.stringify(job));
expect("no second start", run("2", "o/r") === 0 && starts === 1 && text.includes("no second one"), text);
run("stop", "o/r");
expect("stop writes the file", existsSync(join(dir, "stop")) && status().state === "stopping", text);

const row = (pr: number, id: string, wrong: boolean | null, suite: string | null, check: string | null) => ({ pr, id, kind: "without_hunk", file: "a.js", lines: "1", wrong, suite, check, reason: "", seconds: 10 });
const put = (pr: number, rows: unknown[]) => writeFileSync(join(dir, `pr-${pr}.json`), JSON.stringify({ pr, done: true, not_made: 1, rows }));
put(1, [row(1, "a", false, "pass", "verified"), row(1, "b", null, "pass", "verified")]);
run("status", "o/r");
expect("no wrong version, no count", text.startsWith("No planted version is known to be wrong.\n") && !text.includes("let through") && !text.includes("Wrong versions"), text);
expect("no wrong version still shows progress, the rows apart and not made", ["1 of 2 pull requests done", "not known to be wrong", "unknown whether wrong", "versions not made: unknown"].every((s) => text.includes(s)), text);

put(1, [{ ...row(1, "a", true, "pass", "verified"), file: null, lines: null }]);
run("status", "o/r");
expect("a copy over several files names no file or line", text.includes("#1 a without_hunk several files, tests pass") && !text.includes("null"), text);

put(1, [row(1, "a", true, "pass", "verified"), row(1, "b", true, "pass", "failed"), row(1, "c", false, "pass", "verified")]);
put(2, [row(2, "d", true, "fail", "blocked"), row(2, "e", true, null, null), row(2, "f", null, "pass", "verified")]);
run("status", "o/r");
expect("counts equal rows", text.startsWith("Of 4 wrong versions from 2 pull requests, the repository's tests let through 2 (no test result for 1 more), the Loki check let through 1 and did not judge 2.\n"), text);
expect("a partly unknown suite count says so", text.includes("let through 2 (no test result for 1 more)"), text);
const listed = (title: string) => (text.split(`  ${title}:\n`)[1] ?? "").split("\n").findIndex((l) => !l.startsWith("    "));
expect("each count lists its rows", [listed("Wrong versions"), listed("Let through by the repository's tests"), listed("Let through by the Loki check"), listed("Not judged by the Loki check")].join() === "4,2,1,2", text);
expect("not made is unknown until every pull request has a file", (writeFileSync(join(dir, "job.json"), JSON.stringify({ ...job, prs: [2, 1, 3] })), status().not_made === null), text);
writeFileSync(join(dir, "job.json"), JSON.stringify(job));
const json = status();
expect("json", json.prs === 2 && json.prs_done === 2 && json.not_made === 2 && json.rows.length === 6 && json.per_version_s === 10, text);

put(1, [row(1, "a", true, null, null)]);
put(2, []);
run("status", "o/r");
expect("unknown never 0", text.includes("tests let through an unknown number, the Loki check let through an unknown number"), text);

writeFileSync(join(dir, "job.json"), JSON.stringify({ ...job, ended_at: "2026-01-03T00:00:00Z" }));
expect("done", status().state === "done", text);
expect("start removes the stop file", run("2", "o/r") === 0 && starts === 2 && !existsSync(join(dir, "stop")) && text.includes("about 10 seconds"), text);
// a job whose process number now belongs to another process is over, so a new one starts
writeFileSync(join(dir, "job.json"), JSON.stringify({ ...job, pid: process.pid, pid_start: "Thu Jan 1 00:00:00 1970" }));
expect("a reused process number is not the job", status().state !== "running" && run("2", "o/r") === 0 && starts === 3, text);
console.log("PLANTED-CLI-DONE");
