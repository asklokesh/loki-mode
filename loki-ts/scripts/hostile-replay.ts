// The measurement #689 asks for before a hostile-input table may decide a label: how many stored changes add or rewrite code that refuses or rewrites
// hostile input. It reads diffs only; whether a run input would have found something is judged by running each hit's table, which this does not do.
// Usage: bun loki-ts/scripts/hostile-replay.ts <file.patch | folder of runs>...      every *.patch and diff.patch below a folder
//        bun loki-ts/scripts/hostile-replay.ts --commits N [repository]              the last N commits of a repository that are not merges
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { hostileFilesOf } from "../src/features/hostile_input.ts";

const args = process.argv.slice(2);
const found: { name: string; diff: string }[] = [];
const walk = (path: string): void => {
  if (statSync(path).isFile()) { found.push({ name: path, diff: readFileSync(path, "utf8") }); return; }
  for (const e of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, e.name);
    if (e.isDirectory() && !e.isSymbolicLink() && !["node_modules", ".git"].includes(e.name)) walk(p);
    else if (e.isFile() && e.name.endsWith(".patch")) found.push({ name: p, diff: readFileSync(p, "utf8") });
  }
};
if (args[0] === "--commits") {
  const repo = args[2] ?? ".", git = (...a: string[]): string => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  for (const sha of git("log", "--no-merges", "--format=%H", "-n", String(Number(args[1]) || 100)).split("\n").filter(Boolean)) found.push({ name: sha.slice(0, 12), diff: git("show", "--format=", "--no-color", "--no-ext-diff", "-U0", sha) });
} else for (const a of args) walk(a);
if (!found.length) {
  process.stderr.write("usage: hostile-replay.ts <file.patch | folder>... | --commits N [repository]\n");
  process.exit(64);
}
const hits = found.map((f) => ({ name: f.name, files: hostileFilesOf(f.diff) })).filter((f) => f.files.length);
for (const h of hits) process.stdout.write(`${h.name}: ${h.files.slice(0, 5).join(", ")}${h.files.length > 5 ? ` and ${h.files.length - 5} more` : ""}\n`);
process.stdout.write(`${hits.length} of ${found.length} changes add or rewrite code that refuses or rewrites hostile input\n`);
