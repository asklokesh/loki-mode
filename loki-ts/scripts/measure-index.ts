// Measures the index service (#1027) against the bars written before the run (benchmarks/predictions/knowledge-index-1000.json for a set, knowledge-index-200.json for up to 500 made-up repositories): how long a question over
// every repository takes, how long after a push the new commit is answered from, and whether a planted stale fact is ever served as current.
//   bun loki-ts/scripts/measure-index.ts --set <file: one address a line> | --made <n>   [--pushes N] [--queries N] [--out FILE] [--dir FOLDER]
// --set clones each repository once into a folder that plays the code host, so a push can be made without touching anybody's repository. --made builds
// small repositories instead: it shows that the service works at that count, and is never the measurement.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { addCodeFact } from "../src/knowledge/facts.ts";
import { INDEXERS } from "../src/knowledge/code_index.ts";
import { SEARCH_INDEX } from "../src/knowledge/text_search.ts";
import { plantedCounts } from "../src/knowledge/planted.ts";
import { FIND, openLayer } from "../src/knowledge/knowledge.ts";
import { readPush, recordPush, type Push } from "../src/knowledge/pushes.ts";
import { queryTimes, type SourceRow } from "../src/knowledge/store.ts";
import { REPO_ROOT } from "../src/util/paths.ts";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const setFile = arg("--set");
const made = Number(arg("--made") ?? 0);
const pushes = Number(arg("--pushes") ?? 20);
const queries = Number(arg("--queries") ?? 50);
if (!setFile === !(made > 0)) {
  process.stderr.write("usage: measure-index.ts --set <file> | --made <n> [--pushes N] [--queries N] [--out FILE] [--dir FOLDER]\n");
  process.exit(2);
}
const given = arg("--dir");
const dir = given ?? mkdtempSync(join(tmpdir(), "loki-measure-index."));
const git = (at: string, ...a: string[]): string => execFileSync("git", ["-C", at, "-c", "user.name=loki", "-c", "user.email=loki@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 }).trim();
const at = (xs: readonly number[], q: number): number | null => (xs.length === 0 ? null : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!);
const s3 = (x: number | null): number | null => (x === null ? null : Math.round(x * 1000) / 1000);

// ---- the made-up repositories: seven languages, each with a file or two and the mark an indexer looks for ----
const next = (i: number, n: number): number => (i * 7 + 1) % n;
const LANGUAGES: { name: string; indexer: string | null; files: (i: number, n: number) => Record<string, string> }[] = [
  { name: "TypeScript", indexer: "scip-typescript", files: (i, n) => ({ "package.json": JSON.stringify({ name: `@made/r${i}`, dependencies: { [`@made/r${next(i, n)}`]: "1" } }, null, 2), "src/index.ts": `import { entry${next(i, n)} } from "@made/r${next(i, n)}";\nexport function entry${i}() {\n  return ${i};\n}\n` }) },
  { name: "Python", indexer: "scip-python", files: (i) => ({ "pyproject.toml": `[project]\nname = "made-r${i}"\n`, "src/main.py": `def entry${i}():\n    return ${i}\n` }) },
  { name: "Go", indexer: "scip-go", files: (i) => ({ "go.mod": `module made/r${i}\n\ngo 1.21\n`, "main.go": `package main\n\nfunc Entry${i}() int {\n\treturn ${i}\n}\n` }) },
  { name: "Java", indexer: null, files: (i) => ({ "pom.xml": `<project><artifactId>made-r${i}</artifactId></project>\n`, "src/Main.java": `public class Main${i} {\n  public static int entry${i}() {\n    return ${i};\n  }\n}\n` }) },
  { name: "C++", indexer: null, files: (i) => ({ "CMakeLists.txt": `project(made_r${i})\n`, "src/main.cpp": `int entry${i}() {\n  return ${i};\n}\n` }) },
  { name: "Ruby", indexer: null, files: (i) => ({ "Gemfile": `source "https://rubygems.org"\n`, "lib/main.rb": `def entry${i}\n  ${i}\nend\n` }) },
  { name: "C#", indexer: null, files: (i) => ({ "made.csproj": `<Project Sdk="Microsoft.NET.Sdk"></Project>\n`, "Main.cs": `public class Main${i} {\n  public static int Entry${i}() {\n    return ${i};\n  }\n}\n` }) },
];

// ---- the folder that plays the code host ----
const host = join(dir, "host");
mkdirSync(host, { recursive: true });
const folders: string[] = [];
if (made > 0) {
  for (let i = 0; i < made; i++) {
    const d = join(host, "made", `r${i}`);
    folders.push(d);
    if (existsSync(d)) continue;
    mkdirSync(join(d, "src"), { recursive: true });
    git(d, "init", "-q", "-b", "main");
    const lang = LANGUAGES[i % LANGUAGES.length]!;
    for (const [file, body] of Object.entries(lang.files(i, made))) {
      mkdirSync(dirname(join(d, file)), { recursive: true });
      writeFileSync(join(d, file), body);
    }
    git(d, "add", "-A");
    git(d, "commit", "-q", "-m", "first");
  }
} else {
  for (const address of readFileSync(setFile!, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"))) {
    const [owner, name] = address.replace(/\.git$/, "").split("/").slice(-2) as [string, string];
    const d = join(host, owner, name);
    if (!existsSync(d)) execFileSync("git", ["clone", "-q", "--", address, d], { stdio: "inherit" });
    folders.push(d);
  }
}

const env = { ...process.env, HOME: join(dir, "home"), LOKI_CONTROL_DB: join(dir, "home", "control.db") };
mkdirSync(env.HOME, { recursive: true });
const layer = (await openLayer(env, { create: true }))!;
const { k } = layer;
const started = Date.now();
const sources: SourceRow[] = [];
const failed: string[] = [];
const byLanguage: Record<string, number[]> = {};
for (const [n, f] of folders.entries()) {
  try {
    const one = performance.now();
    const s = k.connect(`file://${f}`);
    const r = await k.sync(s, { drift: false });
    if (!r.ok) throw new Error(r.note ?? "not read");
    if (made > 0) (byLanguage[LANGUAGES[n % LANGUAGES.length]!.name] ??= []).push((performance.now() - one) / 1000);
    sources.push(r.source);
  } catch (e) {
    failed.push(`${f}: ${(e as Error).message}`);
  }
}
const indexS = (Date.now() - started) / 1000;

// ---- questions ----
const words = ["TODO", "function", "import", "return", "error", "config", "version", "test"];
const took: Record<string, number[]> = {};
const asking = new Date().toISOString();
for (let i = 0; i < queries; i++) {
  const what = FIND[i % FIND.length]!;
  const t = performance.now();
  k.find(what, words[i % words.length]!, undefined, { limit: 30 });
  (took[what] ??= []).push((performance.now() - t) / 1000);
}

// ---- pushes, each with a fact that the push makes wrong ----
const fresh: number[] = [];
let staleServed = 0;
let planted = 0;
for (let i = 0; i < Math.min(pushes, sources.length); i++) {
  const s = k.store.source(sources[Math.floor((i * sources.length) / Math.min(pushes, sources.length))]!.id)!;
  const from = folders.find((f) => s.location.endsWith(f.split("/").slice(-2).join("/")))!;
  const word = `planted${i}rule`;
  const file = "loki-measure.ts";
  const change = (value: number): string => {
    writeFileSync(join(from, file), `export function ${word}() {\n  return ${value};\n}\n`);
    git(from, "add", file);
    git(from, "commit", "-q", "-m", `measure ${value}`);
    return git(from, "rev-parse", "HEAD");
  };
  const tell = async (commit: string): Promise<number> => {
    const t = performance.now();
    const p = readPush({ repo: s.name, commit, ref: `refs/heads/${String(s.config.branch)}` }) as Push;
    recordPush(k.store, p);
    if (value === 2 && current()) staleServed++;
    await k.readPushes();
    return (performance.now() - t) / 1000;
  };
  const current = (): boolean => k.find("facts", word).facts.some((f) => f.state === "current");
  let value = 1;
  await tell(change(value));
  addCodeFact(k.store, k.store.source(s.id)!, { text: `${word} returns 1`, path: file, symbol: word });
  planted++;
  value = 2;
  fresh.push(await tell(change(value)));
  if (current()) staleServed++;
  if (!k.find("text", `return ${value}`, undefined, { source: s.id, limit: 200 }).code.some((h) => h.path === file)) failed.push(`${s.name}: the pushed commit is not answered from`);
}
const audited = queryTimes(k.store, asking);
const auditedBy = Object.fromEntries(FIND.map((w) => [w, queryTimes(k.store, asking, w).p95_ms]));
const leaks = (await plantedCounts()).leaks;
layer.close();

const barsFile = made > 0 && made <= 500 ? "knowledge-index-200.json" : "knowledge-index-1000.json";
const bars = JSON.parse(readFileSync(join(REPO_ROOT, "benchmarks/predictions", barsFile), "utf8")) as { bars: { query_p95_s: number; fresh_after_push_p95_s: number; stale_served_as_fresh: number; leaked_to_second_asker?: number } };
const all = Object.values(took).flat();
const engines = [SEARCH_INDEX.query, ...INDEXERS.map((x) => x.bin)].filter((b) => Bun.which(b) !== null);
const notHere = "not installed here: not measured";
const languages = Object.fromEntries(LANGUAGES.filter((l) => byLanguage[l.name]).map((l) => {
  const xs = byLanguage[l.name]!;
  const indexer = l.indexer === null ? "run in the project's own build: not measured" : Bun.which(l.indexer) !== null ? l.indexer : notHere;
  return [l.name, { repositories: xs.length, index_s_mean: s3(xs.reduce((a, b) => a + b, 0) / xs.length), index_s_p95: s3(at(xs, 0.95)), symbol_indexer: indexer }];
}));
const times = (ms: number | null): number | null => (ms === null ? null : s3(ms / 1000));
const result = {
  at: new Date().toISOString(),
  set: made > 0 ? `${made} made-up repositories: a stand-in, not the public measurement` : basename(setFile!),
  note: made > 0 ? "made-up repositories on this machine: a stand-in, not the public measurement" : undefined,
  set_sha256: made > 0 ? null : createHash("sha256").update(readFileSync(setFile!)).digest("hex"),
  machine: `${cpus()[0]?.model ?? "unknown"}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`,
  engines,
  text_search: Bun.which(SEARCH_INDEX.query) !== null ? "zoekt" : "built-in (SQLite FTS5 trigram)",
  repositories: sources.length,
  not_read: failed,
  index_total_s: s3(indexS),
  ...(made > 0 ? { index_by_language: languages } : {}),
  query_s: { n: all.length, p50: s3(at(all, 0.5)), p95: s3(at(all, 0.95)), max: s3(at(all, 1)), by_kind_p95: Object.fromEntries(Object.entries(took).map(([w, xs]) => [w, s3(at(xs, 0.95))])) },
  query_time_audit: audited.n === 0 ? "not measured" : { n: audited.n, p50_s: times(audited.p50_ms), p95_s: times(audited.p95_ms), by_kind_p95_s: Object.fromEntries(Object.entries(auditedBy).map(([w, ms]) => [w, times(ms)])) },
  fresh_after_push_s: { n: fresh.length, p50: s3(at(fresh, 0.5)), p95: s3(at(fresh, 0.95)), max: s3(at(fresh, 1)) },
  stale: { planted, served_as_fresh: staleServed },
  leaks: { cases: leaks.cases, served_to_second_asker: leaks.served },
  bars: bars.bars,
  met: { query: (at(all, 0.95) ?? Infinity) <= bars.bars.query_p95_s, fresh: (at(fresh, 0.95) ?? Infinity) <= bars.bars.fresh_after_push_p95_s, stale: staleServed <= bars.bars.stale_served_as_fresh, leaks: leaks.served <= (bars.bars.leaked_to_second_asker ?? 0) },
};
const said = `${JSON.stringify(result, null, 2)}\n`;
process.stdout.write(said);
const out = arg("--out");
// one run is written as it is printed; a second one into the same file makes it a list, so the file stays JSON and no run is lost
if (out) writeFileSync(out, existsSync(out) ? `[${readFileSync(out, "utf8").trim().replace(/^\[|\]$/g, "")},\n${said.trim()}]\n` : said);
if (!given) rmSync(dir, { recursive: true, force: true });
process.exit(staleServed > 0 || leaks.served > 0 ? 1 : 0);
