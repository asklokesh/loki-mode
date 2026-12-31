import "./home-guard.ts";
// KNOWLEDGE SPEED probe (join it to tests/min/context-pack.sh): prints one "name=true" or "name=false <what was seen>" line per cell. argv: loki-ts src dir,
// scratch dir. No model, no network, no zoekt needed: a run without zoekt names that leg as skipped.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [src, tmp] = process.argv.slice(2) as [string, string];
const at = (p: string): Promise<any> => import(join(src, p));
const { CodeIndex } = await at("knowledge/code_index.ts");
const { builtInSearch, zoektSearch, textSearchConformance } = await at("knowledge/text_search.ts");
const { plantedCounts } = await at("knowledge/planted.ts");

const cell = (name: string, ok: boolean, saw?: unknown): void => console.log(ok ? `${name}=true` : `${name}=false ${JSON.stringify(saw)?.slice(0, 600)}`);
const git = (d: string, ...a: string[]): string => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const repo = (name: string, files: Record<string, string>): string => {
  const d = join(tmp, name);
  mkdirSync(d, { recursive: true });
  git(d, "init", "-q", "-b", "main");
  for (const [p, t] of Object.entries(files)) writeFileSync(join(d, p), t);
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "first");
  return d;
};
const env = { ...process.env, PATH: "/usr/bin:/bin" };

// the contract, on the built-in index and on zoekt when it is here
{
  const d = repo("conform", { "a.txt": "alpha\n" });
  const index = new CodeIndex(":memory:", env);
  const bad = textSearchConformance(() => builtInSearch(index.db), d);
  cell("textSearchConformance-built-in", bad.length === 0, bad);
  const z = zoektSearch(join(tmp, "zoekt-home"), process.env);
  if (z.available()) cell("textSearchConformance-zoekt", textSearchConformance(() => z, d).length === 0);
  else console.log("textSearchConformance-zoekt=skipped zoekt is not installed here");
  index.close();
}

// zoekt that has not read a repository does not answer for it, so the built-in index does; stand-ins on the PATH, so this runs without zoekt
{
  const bin = join(tmp, "stand-in-zoekt"), home = join(tmp, "partial-zoekt");
  mkdirSync(bin, { recursive: true }); mkdirSync(join(home, "zoekt", "all"), { recursive: true });
  for (const name of ["zoekt", "zoekt-git-index"]) { writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, name), 0o755); }
  writeFileSync(join(home, "zoekt", "all", "read_v16.00000.zoekt"), "");
  writeFileSync(join(home, "zoekt", "all", "unread_v16.00000.zoekt.123.tmp"), "");
  const z = zoektSearch(home, { PATH: bin });
  cell("zoekt_answers_only_for_repositories_it_has_read", z.available() && z.search(["read"], "x", 5)?.length === 0 && z.search(["read", "unread"], "x", 5) === null);
}

// a push reads only the changed files into the text index
{
  const d = repo("push", { "keep.ts": "export const keepword = 1;\n", "move.ts": "export const oldword = 1;\n", "gone.ts": "export const goneword = 1;\n" });
  const index = new CodeIndex(":memory:", env);
  const s = builtInSearch(index.db);
  s.index("p", d, null);
  const rowOf = (path: string): number | null => (index.db.query("select row from text_rows where source_id = 'p' and path = ?").get(path) as { row: number } | null)?.row ?? null;
  const keep = rowOf("keep.ts");
  writeFileSync(join(d, "move.ts"), "export const newword = 2;\n");
  rmSync(join(d, "gone.ts"));
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "second");
  s.index("p", d, ["move.ts", "gone.ts"]);
  const found = (w: string): number => (s.search(["p"], w, 10) ?? []).length;
  cell("push-reads-only-changed-files", rowOf("keep.ts") === keep && found("newword") === 1 && found("oldword") === 0 && found("goneword") === 0 && found("keepword") === 1, { keep, now: rowOf("keep.ts"), newword: found("newword"), oldword: found("oldword"), goneword: found("goneword") });
  index.close();
}

// a removed repository leaves no row; binary and large files are not read
{
  const d = repo("remove", { "a.txt": "needleword\n" });
  writeFileSync(join(d, "bin.dat"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x00, 0x01]));
  writeFileSync(join(d, "big.txt"), "bigneedle ".repeat(80_000));
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "more");
  const index = new CodeIndex(":memory:", env);
  index.builtIn.index("r", d, null);
  const held = (index.db.query("select path from text_rows where source_id = 'r' order by path").all() as { path: string }[]).map((r) => r.path);
  cell("binary-and-large-files-skipped", held.join(",") === "a.txt", held);
  index.remove("r");
  const rows = (index.db.query("select (select count(*) from text_rows) + (select count(*) from text_files) n").get() as { n: number }).n;
  cell("removed-repository-leaves-no-row", rows === 0, rows);
  index.close();
}

// one question over 200 made-up repositories is under a second on this machine
{
  const d = repo("many", { "a.ts": "export function entry() {\n  return 1;\n}\n", "b.ts": "import { entry } from './a';\n" });
  const index = new CodeIndex(":memory:", env);
  const ids = Array.from({ length: 200 }, (_, i) => `r${i}`);
  for (const id of ids) index.builtIn.index(id, d, null);
  index.builtIn.search(ids, "entry", 30);
  const t = performance.now();
  const hits = index.builtIn.search(ids, "return", 30) ?? [];
  const took = (performance.now() - t) / 1000;
  cell("question-over-200-repositories-under-1s", took < 1 && hits.length === 30, { took, hits: hits.length });
  index.close();
}

// a planted stale fact is not served as current
{
  const counts = await plantedCounts();
  cell("planted-stale-fact-not-served-as-current", counts.stale.cases > 0 && counts.stale.served === 0, counts.stale);
}
