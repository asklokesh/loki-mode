import "./home-guard.ts";
// Driver for tests/min/verify-pr.sh: the altered copies of a change (loki-ts/src/commands/verify_pr_plant.ts). New file: verify-pr.ts is the
// fixture of the verify-pr rules and is owned elsewhere. Usage: bun verify-pr-plant.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const { withPlantCopies } = await import(join(ROOT!, "loki-ts/src/commands/verify_pr_plant.ts"));

const expect = (leg: string, cond: boolean, why: string) => console.log(cond ? `  PASS: ${leg}` : `  FAIL: ${leg}: ${why}`);
const gitEnv = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...a], { env: gitEnv, encoding: "utf8" });
const put = (dir: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } };
const repoState = (dir: string) => git(dir, "status", "--porcelain") + git(dir, "for-each-ref") + git(dir, "worktree", "list") + git(dir, "ls-files", "-s");

/** A repository holding the change, and the tree before it beside it. */
function fixture(name: string, was: Record<string, string>, now: Record<string, string>) {
  const after = join(TMP!, name, "after"), before = join(TMP!, name, "before");
  put(after, was);
  git(after, "init", "-q"); git(after, "add", "-A"); git(after, "commit", "-q", "-m", "before");
  cpSync(after, before, { recursive: true });
  put(after, now);
  git(after, "add", "-A"); git(after, "commit", "-q", "-m", "after");
  return { before, after, changed: git(after, "diff", "--name-only", "--no-renames", "HEAD~1", "HEAD").split("\n").filter(Boolean) };
}
/** Stands in for a test run: every changed test passes when the copy's total() adds both numbers. */
const passing = async (dir: string, tests: readonly string[]) => ((await import(join(dir, "src/math.js"))).total(2, 3) === 5 ? tests : []);

const WRONG = "export function total(a, b) {\n  return a;\n}\n", RIGHT = "export function total(a, b) {\n  return a + b;\n}\n";
const TEST = { "test/math.test.js": "// total(2, 3) is 5\n" };
// expected: copies made, how many of them keep the test, how many hunks each leaves out
const CASES = [
  { name: "correct", fx: fixture("correct", { "src/math.js": WRONG }, { "src/math.js": RIGHT, ...TEST }), copies: 1, kept: 0, out: [1] },
  { name: "no-fix", fx: fixture("no-fix", { "src/math.js": WRONG }, { "src/log.js": "export const log = () => {};\n", ...TEST }), copies: 1, kept: 0, out: [1] },
  { name: "idle-hunk", fx: fixture("idle-hunk", { "src/math.js": `// sum\n\n${WRONG}` }, { "src/math.js": `// total of two\n\n${RIGHT}`, ...TEST }), copies: 3, kept: 1, out: [2, 1, 1] },
];

for (const c of CASES) {
  const input = { ...c.fx, max: 10, passing }, source = repoState(c.fx.after);
  const run = () => withPlantCopies(input, (r: any) => ({
    dirs: r.copies.map((x: any) => x.dir as string),
    rows: r.copies.map((x: any) => ({ id: x.id, kind: x.kind, out: x.leftOut.length, kept: x.keptTests.length, test: existsSync(join(x.dir, "test/math.test.js")), math: readFileSync(join(x.dir, "src/math.js"), "utf8") })),
    notMade: r.notMade,
  }));
  const a = await run(), b = await run();
  expect(`plant ${c.name}: ${c.copies} copies`, a.rows.length === c.copies && a.notMade === 0, JSON.stringify(a.rows));
  expect(`plant ${c.name}: left out per copy`, a.rows.map((r: any) => r.out).join() === c.out.join(), JSON.stringify(a.rows));
  expect(`plant ${c.name}: ${c.kept} copies keep the test`, a.rows.filter((r: any) => r.kept === 1).length === c.kept && a.rows.every((r: any) => r.test === (r.kept === 1)), JSON.stringify(a.rows));
  expect(`plant ${c.name}: the same twice`, JSON.stringify(a.rows) === JSON.stringify(b.rows), JSON.stringify(b.rows));
  expect(`plant ${c.name}: temp folder gone, repository untouched`, a.dirs.every((d: string) => !existsSync(dirname(d))) && repoState(c.fx.after) === source, "left behind or changed");
}

const idle = CASES[2]!.fx;
const one = await withPlantCopies({ ...idle, max: 1, passing }, (r: any) => ({ n: r.copies.length, notMade: r.notMade, kind: r.copies[0]?.kind }));
expect("plant: max 1 counts the other two", one.n === 1 && one.notMade === 2 && one.kind === "without_change", JSON.stringify(one));

let held = "";
try { await withPlantCopies({ ...idle, max: 3, passing: (dir: string) => { held = dirname(dir); throw new Error("boom"); } }, () => {}); } catch { /* wanted */ }
expect("plant: temp folder gone after an error", held !== "" && !existsSync(held), held);

// an added link that leaves the tree through another link: a lexical reading keeps it inside
const links = fixture("links", { "src/math.js": WRONG }, { "src/math.js": RIGHT });
rmSync(join(links.after, "s"), { force: true });
symlinkSync(".", join(links.after, "s"));
symlinkSync("s/..", join(links.after, "out"));
const seen = await withPlantCopies({ ...links, changed: [...links.changed, "out", "s"], max: 10, passing }, (r: any) => ({
  out: r.copies.some((x: any) => existsSync(join(x.dir, "out"))), removed: r.linksRemoved.join(),
}));
expect("plant: no link leads outside a copy", !seen.out && seen.removed === "out", JSON.stringify(seen));
// a folder became a file: taking back only the file under it would also remove the new file, so there is one copy, not two
const swap = { before: join(TMP!, "swap/before"), after: join(TMP!, "swap/after") };
put(swap.before, { "config/a.js": "export default 1;\n" });
put(swap.after, { config: "1\n" });
const swapped = await withPlantCopies({ ...swap, changed: ["config", "config/a.js"], max: 10, passing }, (r: any) => r.copies.map((x: any) => `${x.kind}:${x.leftOut.length}`).join());
expect("plant: a folder turned into a file is restored together only", swapped === "without_change:2", swapped);
// a test file the change edited keeps its earlier cases where its new ones fail
const OLD_TEST = "// total(0, 0) is 0\n";
const edited = fixture("edited-test", { "src/math.js": WRONG, "test/math.test.js": OLD_TEST }, { "src/math.js": RIGHT, ...TEST });
const onlyOld = async (dir: string, tests: readonly string[]) => (readFileSync(join(dir, "test/math.test.js"), "utf8") === OLD_TEST ? tests : []);
const back = await withPlantCopies({ ...edited, max: 10, passing: onlyOld }, (r: any) => r.copies.map((x: any) => existsSync(join(x.dir, "test/math.test.js")) && readFileSync(join(x.dir, "test/math.test.js"), "utf8") === OLD_TEST));
expect("plant: an edited test file goes back as it was, not away", back.length === 1 && back[0] === true, JSON.stringify(back));
console.log("PLANT-DONE");
