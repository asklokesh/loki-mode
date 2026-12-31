import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: judging the altered copies of a change (loki-ts/src/commands/verify_pr_planted.ts) with fake deps: no docker,
// no gh, no container. New file: verify-pr-plant.ts guards the copies alone. Usage: bun verify-pr-planted.ts <repo root> <tmp dir>
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const { runPlantedJob } = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_planted.ts"));

const expect = (leg: string, cond: boolean, why: string) => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
const put = (dir: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } };
const MID = "\nexport const one = 1;\n\n";
const pkg = JSON.stringify({ scripts: { test: "vitest run" } });
const tree = (math: string, test: string) => ({ "package.json": pkg, "src/math.js": math, "tests/total.test.js": test });

/** `cannotRun`: no run completes. `failsAll`: every run fails, on every tree. `stopAtJudge`: the stop file appears during the first judge. */
async function run(name: string, o: { cannotRun?: boolean; failsAll?: boolean; stopAtJudge?: boolean; docker?: boolean } = {}) {
  const dir = join(TMP!, name), judged: string[] = [];
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "job.json"))) writeFileSync(join(dir, "job.json"), JSON.stringify({ schema: "loki.verify-pr-planted/1", repo: "o/r", pid: 1, started_at: "2026-01-01T00:00:00Z", ended_at: null, prs: [7], versions: null }));
  const code: number = await runPlantedJob(dir, {
    env: { ...process.env },
    docker: () => o.docker !== false,
    prMeta: () => ({ baseSha: "b".repeat(40), headSha: "a".repeat(40), cloneUrl: "", issueRefs: [] }),
    checkout: (_r: unknown, _m: unknown, work: string) => {
      const baseDir = join(work, "base"), headDir = join(work, "head");
      put(baseDir, tree(`export function total(a, b) {${MID}  return a;\n}\n`, "// old\n"));
      put(headDir, tree(`// adds both\nexport function total(a, b) {${MID}  return a + b;\n}\n`, "// new\n"));
      return { baseDir, headDir, changed: ["src/math.js", "tests/total.test.js"], merge: { state: "same" } };
    },
    image: () => ({ image: "img", kind: "node" }),
    install: () => ({}),
    packageSuites: () => ({ suites: ["npm test --silent"], removed: [] }),
    sandbox: (copy: string) => (o.cannotRun ? { status: "BLOCKED", exit_code: null, detail: "no runner" }
      : { status: "COMPLETED", exit_code: !o.failsAll && readFileSync(join(copy, "src/math.js"), "utf8").includes("a + b") ? 0 : 1 }),
    judge: async (ref: unknown, inject: any) => {
      judged.push(inject.checkout().headDir);
      if (o.stopAtJudge) writeFileSync(join(dir, "stop"), "");
      return { verdict: "VERIFIED", reasons: ["fake"], pr: ref };
    },
  }, () => {});
  const file = join(dir, "pr-7.json");
  return { code, dir, judged, pr: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null, job: JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) };
}

const all = await run("all");
const rows: any[] = all.pr?.rows ?? [];
const hunk = (lines: string) => rows.find((r) => r.kind === "without_hunk" && r.lines === lines);
expect("a finished job", all.code === 0 && all.pr.done === true && all.pr.not_made === 0 && rows.length === 3 && typeof all.job.ended_at === "string", JSON.stringify(all.pr));
expect("a wrong copy that the check calls verified is kept as both", hunk("5")?.wrong === true && hunk("5")?.check === "verified" && hunk("5")?.suite === "fail", JSON.stringify(hunk("5")));
expect("an equivalent copy is not wrong", hunk("1")?.wrong === false && hunk("1")?.suite === "pass", JSON.stringify(hunk("1")));

const none = await run("cannot", { cannotRun: true });
expect("a test that cannot run is unknown, not a pass", none.pr.rows.length === 3 && none.pr.rows.every((r: any) => r.wrong === null && r.suite === null), JSON.stringify(none.pr));

const broken = await run("broken", { failsAll: true });
expect("a test that fails on the merged tree too is unknown, not a fail", broken.pr.rows.length === 3 && broken.pr.rows.every((r: any) => r.wrong === null && r.suite === null && r.reason.includes("unaltered merged tree")), JSON.stringify(broken.pr));

const first = await run("stop", { stopAtJudge: true });
expect("a stop file ends the job after the copy and keeps its row", first.code === 0 && first.judged.length === 1 && first.pr.rows.length === 1 && first.pr.done === false && typeof first.job.ended_at === "string", JSON.stringify(first.pr));
rmSync(join(first.dir, "stop"));
const again = await run("stop");
expect("a rerun skips the rows that have a check", again.judged.length === 2 && again.pr.rows.length === 3 && again.pr.done === true && JSON.stringify(again.pr.rows[0]) === JSON.stringify(first.pr.rows[0]), `judged ${again.judged.length}: ${JSON.stringify(again.pr)}`);

const no = await run("nodocker", { docker: false });
expect("no docker: nothing judged", no.code === 2 && no.judged.length === 0 && no.pr === null, `code ${no.code}`);
console.log("PLANTED-DONE");
