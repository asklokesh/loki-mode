import "./home-guard.ts";
// Drives scripts/local-ci.sh on a throwaway git repository with stub suites.
// Usage: bun tests/min/fixtures/local-ci-runner.ts <repo root> <work dir>
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const [rootArg, workArg] = process.argv.slice(2);
if (!rootArg || !workArg) {
  console.error("usage: local-ci-runner.ts <repo root> <work dir>");
  process.exit(2);
}
const root = realpathSync(resolve(rootArg));
mkdirSync(workArg, { recursive: true });
const work = realpathSync(resolve(workArg));
if ((work + sep).startsWith(root + sep)) {
  console.error("FAIL setup: the work dir must be outside the repo root");
  process.exit(1);
}

const repo = join(work, "repo");
const home = join(work, "home");
const results = join(work, "results");
const shards = join(work, "shards");
const ran = join(work, "ran");
const sync = join(work, "sync");
for (const d of ["scripts", "tests/min", "loki-ts/dist"]) mkdirSync(join(repo, d), { recursive: true });
for (const d of [home, sync, join(work, "tmp")]) mkdirSync(d, { recursive: true });

const names = ["red", "nocount", "green", "homea", "homeb"];
const script = readFileSync(join(root, "scripts/local-ci.sh"), "utf8");
const stubbed = script.replace(/^TESTS=\([\s\S]*?\)$/m, () => `TESTS=(${[...names, "delivery"].join(" ")})`);
if (stubbed === script) {
  console.error("FAIL setup: no TESTS=( ... ) block in scripts/local-ci.sh");
  process.exit(1);
}

const stub = (name: string, body: string): string => `echo ${name} >>"$CI_RAN"\n${body}\n`;
const passes = (name: string): string => `echo "${name}: 1 passed, 0 failed"`;
// Two suites write one file in HOME and wait for each other before reading it back.
const homeStub = (name: string, other: string): string =>
  stub(
    name,
    `if [ -n "\${CI_HOMES:-}" ]; then
    echo ${name} >"$HOME/shared"
    : >"$CI_SYNC/${name}"
    n=0
    while [ ! -f "$CI_SYNC/${other}" ] && [ "$n" -lt 200 ]; do sleep 0.1; n=$((n + 1)); done
    if [ ! -f "$CI_SYNC/${other}" ] || [ "$(cat "$HOME/shared")" != ${name} ]; then echo "${name}: 0 passed, 1 failed"; exit 1; fi
fi
${passes(name)}`,
  );

const files: Record<string, string> = {
  "scripts/local-ci.sh": stubbed,
  "loki-ts/dist/loki.js": "",
  "tests/min/lib.sh": "# present so a suite without a count is not run\n",
  "tests/min/red.sh": stub("red", `if [ -z "\${CI_FIXED:-}" ]; then echo "red: 0 passed, 1 failed"; exit 1; fi\n${passes("red")}`),
  "tests/min/nocount.sh": stub("nocount", `if [ -z "\${CI_FIXED:-}" ]; then exit 0; fi\n${passes("nocount")}`),
  "tests/min/green.sh": stub("green", passes("green")),
  "tests/min/homea.sh": homeStub("homea", "homeb"),
  "tests/min/homeb.sh": homeStub("homeb", "homea"),
  // The one suite local-ci.sh divides: it names seven legs and runs its part's share, less the one CI_DROP names.
  "tests/min/delivery.sh": stub(
    "delivery",
    `if [ -n "\${LOCAL_CI_LEGS:-}" ]; then
    for i in 1 2 3 4 5 6 7; do
        echo "all ship L$i" >>"$LOCAL_CI_LEGS"
        if [ $(((i - 1) % \${LOCAL_CI_PART#*/} + 1)) = "\${LOCAL_CI_PART%/*}" ] && [ "L$i" != "\${CI_DROP:-}" ]; then echo "ran ship L$i" >>"$LOCAL_CI_LEGS"; fi
    done
fi
${passes("delivery")}`,
  ),
};
for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined || /^(LOCAL_CI_|LOKI_|GIT_)/.test(k)) continue;
  if (["BASH_ENV", "SHIP_LEGS", "SHIP_PART", "RUNNER_LEGS", "SAY_LEGS", "OW_ONLY", "OW_LEG"].includes(k)) continue;
  env[k] = v;
}
Object.assign(env, { HOME: home, TMPDIR: join(work, "tmp"), LOCAL_CI_RESULTS: results, CI_RAN: ran, CI_SYNC: sync });

const git = (...args: string[]): void => {
  const r = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { env, encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`FAIL setup: git ${args[0]}: ${r.stderr}`);
    process.exit(1);
  }
};
git("init", "-q", "-b", "main");
git("add", "--", ...Object.keys(files));
git("commit", "-qm", "fixture");

function ci(args: string[], extra: Record<string, string> = {}): { code: number | null; out: string } {
  rmSync(ran, { force: true });
  const r = spawnSync("bash", [join(repo, "scripts/local-ci.sh"), ...args], { env: { ...env, ...extra }, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
const field = (suite: string, key: string): string => read(join(results, "last", `${suite}.result`)).match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? "";
const ranSuites = (): string => read(ran).split("\n").filter(Boolean).sort().join(" ");

let failed = 0;
function check(name: string, good: boolean, detail: string): void {
  if (good) console.log(`PASS ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}: ${detail.trim().slice(-600).replace(/\n/g, " | ")}`);
  }
}

const first = ci([]);
const redLog = field("red", "log");
check(
  "a red suite makes the round red, with status=fail and its log path",
  first.code === 1 && field("red", "status") === "fail" && redLog !== "" && existsSync(redLog) && first.out.includes(`log: ${redLog}`),
  `exit=${first.code} status=${field("red", "status")} log=${redLog} ${first.out}`,
);
check(
  "a suite that exits 0 with no count is not run, never passed",
  field("nocount", "status") === "not-run" && field("nocount", "exit") === "0" && /^NOT RUN {2}nocount /m.test(first.out) &&
    /^ {2}nocount +not run /m.test(first.out) && !/^PASS {2}nocount /m.test(first.out) && /FAILED:.*\bnocount\b/.test(first.out),
  `status=${field("nocount", "status")} ${first.out}`,
);

ci([], { CI_FIXED: "1", LOCAL_CI_ONLY: "red" });
const narrowed = ci(["--failed"], { CI_FIXED: "1", SHIP_LEGS: "J2" });
check(
  "--failed refuses an inner test filter and runs nothing",
  narrowed.code === 2 && narrowed.out.includes("SHIP_LEGS") && ranSuites() === "",
  `exit=${narrowed.code} ran=${ranSuites()} ${narrowed.out}`,
);

const again = ci(["--failed"], { CI_FIXED: "1" });
check(
  "--failed after a red round and a subset pass still runs every red and unrun suite",
  again.code === 0 && ranSuites() === "nocount red" && field("red", "status") === "pass" && field("nocount", "status") === "pass",
  `exit=${again.code} ran=${ranSuites()} ${again.out}`,
);

const round = { CI_FIXED: "1", LOCAL_CI_RUN_ID: "r1" };
const part = ci(["--shard", "1/2", shards], round);
const missing = ci(["--shard-list", "2/2"]).out.trim().split("\n");
const joined = ci(["--shard-check", "2", shards], round);
const line = joined.out.split("\n").find((l) => l.startsWith("FAIL  shard 2/2:")) ?? "";
check(
  "--shard-check with a missing shard fails and names its suites",
  part.code === 0 && joined.code === 1 && joined.out.includes("PASS  shard 1/2:") && line.includes("missing or empty") &&
    missing.length > 0 && line.endsWith(`: ${missing.join(" ")}`),
  `shard exit=${part.code} check exit=${joined.code} ${part.code === 0 ? joined.out : part.out}`,
);

const whole = (id: string, extra: Record<string, string> = {}): { code: number | null; out: string } => {
  const dir = join(work, id);
  for (const i of [1, 2]) ci(["--shard", `${i}/2`, dir], { CI_FIXED: "1", LOCAL_CI_RUN_ID: id, ...extra });
  return ci(["--shard-check", "2", dir], { CI_FIXED: "1", LOCAL_CI_RUN_ID: id });
};
const all = whole("r2");
check(
  "--shard-check counts the legs of a divided suite: all seven ran once over its six parts",
  all.code === 0 && all.out.includes("PASS  legs of delivery: 7 legs, each in one of 6 parts"),
  `exit=${all.code} ${all.out}`,
);
const lost = whole("r3", { CI_DROP: "L5" });
check(
  "--shard-check turns the round red when a leg was in no part, and names it",
  lost.code === 1 && lost.out.includes("not every leg ran exactly once") && lost.out.includes("< ship L5"),
  `exit=${lost.code} ${lost.out}`,
);

const homes = ci(["--jobs", "2"], { CI_HOMES: "1", LOCAL_CI_ONLY: "homea,homeb" });
check(
  "two suites that write one file in HOME under --jobs 2 do not see each other's",
  homes.code === 0 && ranSuites() === "homea homeb" && !existsSync(join(home, "shared")),
  `exit=${homes.code} ran=${ranSuites()} ${homes.out}`,
);

process.exit(failed ? 1 : 0);
