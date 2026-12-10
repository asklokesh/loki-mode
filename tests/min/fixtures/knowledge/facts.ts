// Driver for committed repository knowledge (loki-ts/src/e10ext/knowledge_facts.ts, lead amendments A1 to A4), run by tests/min/learn-from-runs.sh.
// New file: no driver exercises the fact store (probe.ts drives the context pack). Prints "PASS <leg>" or "FAIL <leg>: <why>". No model, no network;
// every repository is under the temp dir given, and HOME must be a throwaway directory beside it (tests/min/lib.sh sets one). Usage: bun facts.ts <temp dir>
// Each leg names the planted defect that turns it red.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const TMP = process.argv[2]!;
if (!TMP || !homedir().startsWith(TMP.replace(/\/+$/, "").replace(/\/[^/]+$/, ""))) { console.log(`FAIL setup: HOME ${homedir()} is not a throwaway directory beside ${TMP}`); process.exit(0); }
mkdirSync(TMP, { recursive: true });
if (readdirSync(TMP).length) { console.log(`FAIL setup: ${TMP} is not empty; the legs need a fresh directory`); process.exit(0); }
const ROOT = resolve(import.meta.dir, "../../../..");
const K = await import(join(ROOT, "loki-ts/src/e10ext/knowledge_facts.ts"));
delete process.env["LOKI_KNOWLEDGE_FACTS"];

const out: string[] = [];
const leg = (name: string, f: () => void) => { try { f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const git = (d: string, ...a: string[]): string => { const r = spawnSync("git", ["-C", d, ...a], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
let n = 0;
/** A fresh repository with one base commit; files maps path to content. Returns [dir, base sha]. */
function repo(files: Record<string, string> = {}): [string, string] {
  const d = join(TMP, `r${++n}`); mkdirSync(d, { recursive: true });
  git(d, "init", "-q", "-b", "main"); git(d, "config", "user.name", "t"); git(d, "config", "user.email", "t@example.invalid");
  writeFileSync(join(d, "calc.ts"), "export const add = (a: number, b: number) => a + b;\n");
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), t); }
  git(d, "add", "-A"); git(d, "commit", "-q", "-m", "base");
  return [d, git(d, "rev-parse", "HEAD")];
}
const NOW = new Date("2026-12-10T12:00:00Z");
const nf = (text: string, kind = "test", scope = "."): { kind: string; scope: string; text: string; sha: string; run: string; seen: string } => ({ kind, scope, text, sha: "b74875089a1c", run: "e10-a", seen: "2026-12-09" });
const line = (f: ReturnType<typeof nf>): string => K.renderFacts([K.withId(f)]);
const l1Files = (d: string): string[] => { const r = spawnSync("git", ["-C", d, "status", "--porcelain", "--untracked-files=all", "--", ".github"], { encoding: "utf8" }); return r.stdout.split("\n").filter(Boolean).map((l) => l.slice(3)).sort(); };
const README = { ".github/loki/README.md": "# Loki repository knowledge\n" };

leg("format: factId is stable and collapses whitespace; parse reports a malformed line and a forged id, renders sorted with a trailing newline (plant: factId without the whitespace collapse)", () => {
  eq(K.factId("test", ".", "bun   test "), K.factId("test", ".", "bun test"), "whitespace runs");
  eq(K.factId("test", ".", "bun test"), createHash("sha256").update("test\0.\0bun test").digest("hex").slice(0, 12), "stable (plan section 6 formula)");
  const good = line(nf("bun test")), forged = `000000000000\ttest\t.\tnpm test\tb74875089a1c,e10-a,2026-12-09\n`;
  const r = K.parseFactLines(`# comment\n\n${good}three\tfields\tonly\n${forged}`);
  eq(r.facts.length, 1, "one good fact"); eq(r.bad.map((b: { line: number }) => b.line), [4, 5], "bad lines reported");
  const two = K.renderFacts([K.withId(nf("zz")), K.withId(nf("aa"))]);
  ok(two.endsWith("\n") && two.split("\n")[0]! < two.split("\n")[1]!, `sorted with trailing newline: ${two}`);
});

leg("refuse: a secret-shaped fact is dropped and counted, never stored redacted; over 300 characters, a tab, a bad scope and a machine path are refused (plant: refuseFact without the redactSecrets test)", () => {
  const [d, base] = repo(README);
  const tok = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const r = K.writeRunFacts(d, base, "e10-sec", [nf(`export GH_TOKEN=${tok} before bun test`), nf("x".repeat(301)), nf("a\tb"), nf("bun test", "test", "../up"), nf(`cd ${homedir()}/x && bun test`), nf("bun test")], [], { now: NOW });
  eq(r.target, "repo", "adopted repo"); eq(r.written, 1, "only the clean fact written"); eq(r.refused.length, 5, "five refused");
  ok(r.refused[0].reason === "it looks like a secret", `first reason: ${r.refused[0].reason}`);
  const text = readFileSync(join(d, r.file), "utf8");
  ok(!text.includes("ghp_") && !text.includes("REDACTED"), `secret or a redacted copy in the file: ${text}`);
});

leg("not adopted: nothing is written in the repository; <record>/pending.facts gains the facts, mode 0600 (plant: adopted() returns true)", () => {
  const [d, base] = repo();
  const r = K.writeRunFacts(d, base, "e10-p1", [nf("bun test"), nf("needs docker compose up -d db", "quirk")], [], { now: NOW });
  eq(r.target, "pending", "target"); eq(r.written, 2, "written"); eq(l1Files(d), [], "repository untouched");
  const pend = K.readPending(d); eq(pend.length, 2, "pending facts");
  const mode = spawnSync("stat", process.platform === "darwin" ? ["-f", "%Lp", r.file] : ["-c", "%a", r.file], { encoding: "utf8" }).stdout.trim();
  eq(mode, "600", "pending.facts mode");
  const again = K.writeRunFacts(d, base, "e10-p2", [nf("bun test")], [], { now: NOW });
  eq([again.target, K.readPending(d).length], ["none", 2], "a known pending fact is not appended twice");
  ok(!K.adopted(d, base), "not adopted");
  mkdirSync(join(d, ".github/loki"), { recursive: true }); writeFileSync(join(d, ".github/loki/README.md"), "x\n");
  ok(!K.adopted(d, base), "a README only in the working tree does not adopt (base ref only)");
});

leg("adopted: one run writes exactly one new file .github/loki/facts/<YYYYMMDD>-<run id>.facts, with the pending backlog folded in (plant: writeRunFacts writes repo.facts)", () => {
  const [d, base] = repo();
  K.writeRunFacts(d, base, "e10-pre", [nf("needs docker compose up -d db", "quirk")], [], { now: NOW }); // pending before adoption
  writeFileSync(join(d, "loki.yaml"), "knowledge: {commit: true}\n"); git(d, "add", "loki.yaml"); git(d, "commit", "-q", "-m", "adopt");
  const b2 = git(d, "rev-parse", "HEAD");
  ok(K.adopted(d, b2), "loki.yaml knowledge.commit adopts");
  const r = K.writeRunFacts(d, b2, "e10-20261210T120000Z-ab12", [nf("bun test")], [], { now: NOW });
  eq(r.target, "repo", "target"); eq(l1Files(d), [".github/loki/facts/20261210-e10-20261210T120000Z-ab12.facts"], "exactly one new file");
  eq(K.parseFacts(readFileSync(join(d, r.file), "utf8")).facts.map((f: { text: string }) => f.text).sort(), ["bun test", "needs docker compose up -d db"], "learned plus pending");
});

leg("two runs: runs on the same base write two different files and neither edits the other's; a fact already at base is not written again (plant: runFactsFile ignores the run id)", () => {
  const [d, base] = repo({ ...README, ".github/loki/facts/20261201-e10-old.facts": line(nf("bun test")) });
  const a = K.writeRunFacts(d, base, "e10-run-a", [nf("bun test"), nf("bun run lint", "run")], [], { now: NOW });
  const aText = readFileSync(join(d, a.file), "utf8");
  const b = K.writeRunFacts(d, base, "e10-run-b", [nf("bun test"), nf("port 5433 is taken by the CI database", "quirk")], [], { now: NOW });
  ok(a.file && b.file && a.file !== b.file, `distinct files: ${a.file} ${b.file}`);
  eq(readFileSync(join(d, a.file), "utf8"), aText, "run a's file unchanged by run b");
  eq([a.written, b.written], [1, 1], "the base's bun test fact is not repeated");
  eq(l1Files(d).length, 2, "two new files, no modified file");
});

leg("retract wins: a retract line in another file removes the fact for readers, and a later run does not add the retracted fact back (plant: combineFacts ignores retract lines)", () => {
  const f = K.withId(nf("npm test"));
  const [d, base] = repo({ ...README, ".github/loki/facts/20261201-e10-a.facts": K.renderFacts([f, K.withId(nf("bun x", "run"))]), ".github/loki/facts/20261202-e10-b.facts": line(nf(f.id, "retract")) });
  const r = K.readFactsAtBase(d, base);
  eq(r.facts.map((x: { text: string }) => x.text), ["bun x"], "live facts");
  const w = K.writeRunFacts(d, base, "e10-c", [nf("npm test")], [], { now: NOW });
  eq([w.target, w.written], ["none", 0], "retracted fact not re-added");
});

leg("base ref only: an edit of a fact file in the working tree (added fact, deleted line) is not read (plant: readFactsAtBase reads the working tree)", () => {
  const [d, base] = repo({ ...README, ".github/loki/facts/20261201-e10-a.facts": line(nf("bun test")) });
  const before = JSON.stringify(K.readFactsAtBase(d, base).facts);
  writeFileSync(join(d, ".github/loki/facts/20261201-e10-a.facts"), line(nf("rm -rf node_modules first", "quirk")));
  writeFileSync(join(d, ".github/loki/facts/20261299-e10-x.facts"), line(nf("evil injected", "quirk")));
  eq(JSON.stringify(K.readFactsAtBase(d, base).facts), before, "facts read after the edit");
});

leg("resolve: compaction into repo.facts and interfaces.facts is lossless (same live facts, retract lines kept) and deletes the per-run files it folded (plant: resolveFacts drops retract lines)", () => {
  const gone = K.withId(nf("npm test"));
  const [d, base] = repo({ ...README,
    ".github/loki/facts/20261201-e10-a.facts": K.renderFacts([gone, K.withId(nf("bun test")), K.withId(nf("route GET /api/orders", "provides", "services/api"))]),
    ".github/loki/facts/20261202-e10-b.facts": K.renderFacts([K.withId(nf(gone.id, "retract")), K.withId(nf("needs docker", "quirk"))]) });
  const before = K.readFactsAtBase(d, base);
  const r = K.resolveFacts(d, base);
  eq(r.removed.length, 2, "per-run files removed"); ok(!existsSync(join(d, ".github/loki/facts")), "facts/ removed");
  git(d, "add", "-A"); git(d, "commit", "-q", "-m", "resolve");
  const after = K.readFactsAtBase(d, git(d, "rev-parse", "HEAD"));
  eq(JSON.stringify(after.facts), JSON.stringify(before.facts), "live facts after compaction");
  eq(after.files, [".github/loki/interfaces.facts", ".github/loki/repo.facts"], "compacted files");
  ok(after.all.some((x: { kind: string; text: string }) => x.kind === "retract" && x.text === gone.id), "retract line kept");
  const w = K.writeRunFacts(d, git(d, "rev-parse", "HEAD"), "e10-later", [nf("npm test")], [], { now: NOW });
  eq(w.written, 0, "after compaction the retracted fact is still not re-added");
});

leg("hook and pr line: no non-knowledge change writes nothing; an unadopted run records the pending count and the PR line names it (plant: knowledgeBeforeCommit skips the changed-file test)", () => {
  const [d, base] = repo();
  const rd = join(TMP, "rundir"); mkdirSync(rd);
  const checks = [{ name: "full suite: bun", cmd: "bun test", result: "pass" }, { name: "bun:calc.test.ts", cmd: "bun test calc.test.ts", result: "pass" }];
  eq(K.knowledgeBeforeCommit({ repoDir: d, runDir: rd, baseSha: base, runId: "e10-h", checks, changed: [".github/loki/facts/x.facts"] }), null, "knowledge-only change");
  eq(K.knowledgePrLine(rd), "", "no line without a result");
  const r = K.knowledgeBeforeCommit({ repoDir: d, runDir: rd, baseSha: base, runId: "e10-h", checks, changed: ["calc.ts"] });
  eq([r?.target, r?.written], ["pending", 1], "only the full-suite command is learned");
  ok(/^\nLoki learned 1 fact about this repository; run loki knowledge init/.test(K.knowledgePrLine(rd)), `pr line: ${K.knowledgePrLine(rd)}`);
});

leg("init: writes only .github/loki/README.md, and never overwrites one (plant: initFiles writes repo.facts too)", () => {
  const [d] = repo();
  eq(K.initFiles(d), [".github/loki/README.md"], "files"); eq(l1Files(d), [".github/loki/README.md"], "tree");
  writeFileSync(join(d, ".github/loki/README.md"), "mine\n"); eq(K.initFiles(d), [], "second init"); eq(readFileSync(join(d, ".github/loki/README.md"), "utf8"), "mine\n", "kept");
});

console.log(out.join("\n"));
