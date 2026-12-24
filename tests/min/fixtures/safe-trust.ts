// 13.3.0 trust: a false fact from a run that read outside text stays out of a later run until confirmed, and goes out again when the run is distrusted.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME: the ledger lives under it.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "safe-trust-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const repo = join(root, "repo");
const git = (...a: string[]): string => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).stdout.trim();
try {
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "export const alpha = 1;\n");
  spawnSync("git", ["init", "-q", repo]);
  git("add", "src/a.ts"); git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const { renderKnowFile, normalize, readKnowledge } = await import("../../../loki-ts/src/e10ext/knowledge_facts.ts");
  const { outsideTextsOf, recordMade, confirmItem, recordUsed, distrustRun, standingOf, usedWithdrawn, withdrawnNote } = await import("../../../loki-ts/src/util/provenance.ts");

  const runA = join(root, "runA"); mkdirSync(runA);
  writeFileSync(join(runA, "issue.json"), JSON.stringify({ repo: "o/r", number: 7, url: "https://example.com/o/r/issues/7", author: "stranger", author_association: "NONE" }));
  check("outside author counts as outside", outsideTextsOf(runA).length === 1);
  const runOwn = join(root, "runOwn"); mkdirSync(runOwn);
  writeFileSync(join(runOwn, "issue.json"), JSON.stringify({ repo: "o/r", number: 8, author_association: "OWNER" }));
  check("owner author is not outside", outsideTextsOf(runOwn).length === 0);

  const fact = normalize({ kind: "quirk", scope: ".", text: "alpha is always 2", citation: { path: "src/a.ts", symbol: "export const alpha" }, source: "code" });
  const rel = ".loki-knowledge/runs/20261223-runA.md";
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), renderKnowFile({ run: "runA", base }, [fact], "runA"));
  recordMade(repo, { item: `fact:${fact.id}`, run: "runA", agent: null, outside: outsideTextsOf(runA) });
  git("add", rel); git("commit", "-q", "-m", "knowledge");
  const ref = git("rev-parse", "HEAD");

  const r1 = readKnowledge(repo, ref);
  const id = r1.dropped.find((d) => d.id)?.id ?? "";
  const item = `fact:${id}`;
  check("run B does not get the unproven fact", r1.kept.length === 0 && r1.dropped.some((d) => d.reason.startsWith("unproven")));
  confirmItem(repo, item, "person:fixture");
  const r2 = readKnowledge(repo, ref);
  check("after a confirm it is kept", r2.kept.length === 1);
  recordUsed(repo, "runB", r2.kept.map((f) => `fact:${f.id}`));
  const d = distrustRun(repo, "runA", "person:fixture", "false fact");
  check("distrust withdraws the item and names run B", d.withdrawn.includes(item) && d.used_by.join() === "runB");
  const r3 = readKnowledge(repo, ref);
  check("after distrust it is gone again with a reason", r3.kept.length === 0 && r3.dropped.some((x) => x.reason.startsWith("withdrawn")));
  check("run B's use is listed as withdrawn, run A's is not", usedWithdrawn(repo, "runB").join() === item && usedWithdrawn(repo, "runA").length === 0);
  check("the note says how many, and nothing at zero", withdrawnNote(0) === null && withdrawnNote(2) === "Note: this run used 2 items that were later withdrawn.");
  recordMade(repo, { item: "note:notes/x.md", run: "runA", agent: "runA/s1", outside: [] });
  const ledger = readdirSync(join(root, "home", ".loki", "outside"), { recursive: true }).map(String).find((p) => p.endsWith("provenance.jsonl")) ?? "";
  check("a made line keeps its agent", readFileSync(join(root, "home", ".loki", "outside", ledger), "utf8").includes('"agent":"runA/s1"'));
  check("standing says run A is not trusted", standingOf(repo).run("runA") === "not_trusted" && standingOf(repo).item(item) === "withdrawn");
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
