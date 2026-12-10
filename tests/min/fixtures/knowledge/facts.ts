// Driver for committed repository knowledge (loki-ts/src/e10ext/knowledge_facts.ts, ADR-0007 sections 3 to 5), run by tests/min/learn-from-runs.sh.
// New file: no driver exercises the knowledge store (probe.ts drives the context pack). Prints "PASS <leg>" or "FAIL <leg>: <why>". No model, no network;
// every repository is under the temp dir given, and HOME must be a throwaway directory beside it (tests/min/lib.sh sets one). Usage: bun facts.ts <temp dir>
// Each leg names the planted defect that turns it red.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const TMP = process.argv[2]!;
if (!TMP || !homedir().startsWith(TMP.replace(/\/+$/, "").replace(/\/[^/]+$/, ""))) { console.log(`FAIL setup: HOME ${homedir()} is not a throwaway directory beside ${TMP}`); process.exit(0); }
mkdirSync(TMP, { recursive: true });
if (readdirSync(TMP).length) { console.log(`FAIL setup: ${TMP} is not empty; the legs need a fresh directory`); process.exit(0); }
const ROOT = resolve(import.meta.dir, "../../../..");
const K = await import(join(ROOT, "loki-ts/src/e10ext/knowledge_facts.ts"));
const R = await import(join(ROOT, "loki-ts/src/util/redact.ts"));
delete process.env["LOKI_KNOWLEDGE"];

const out: string[] = [];
const leg = (name: string, f: () => void) => { try { f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const git = (d: string, ...a: string[]): string => { const r = spawnSync("git", ["-C", d, ...a], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const put = (d: string, files: Record<string, string>): void => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), t); } };
const commit = (d: string, m: string): string => { git(d, "add", "-A"); git(d, "commit", "-q", "-m", m); return git(d, "rev-parse", "HEAD"); };
let n = 0;
const PKG = '{"name":"calc","scripts":{"test":"node --test"}}\n', OPTIN = "knowledge: {write: true}\n";
/** A fresh repository with one base commit (calc.ts and package.json plus files). Returns [dir, base sha]. */
function repo(files: Record<string, string> = {}): [string, string] {
  const d = join(TMP, `r${++n}`); mkdirSync(d, { recursive: true });
  git(d, "init", "-q", "-b", "main"); git(d, "config", "user.name", "t"); git(d, "config", "user.email", "t@example.invalid");
  put(d, { "calc.ts": "export const add = (a: number, b: number) => a + b;\n", "package.json": PKG, ...files });
  return [d, commit(d, "base")];
}
const NOW = new Date("2026-12-10T12:00:00Z");
const nf = (text: string, o: { path?: string; symbol?: string; source?: string; kind?: string } = {}) => ({ kind: o.kind ?? "convention", scope: ".", text, citation: { path: o.path ?? "calc.ts", symbol: o.symbol ?? "export const add" }, source: o.source ?? "code" });
const knowFiles = (d: string): string[] => { try { return readdirSync(join(d, ".loki-knowledge")).sort(); } catch { return []; } };
/** Writes a knowledge file by hand (what a merged pull request leaves on the default branch). */
const hand = (d: string, name: string, facts: ReturnType<typeof nf>[], run = "e10-h"): void => put(d, { [`.loki-knowledge/${name}`]: K.renderKnowFile({ run, base: "0".repeat(40) }, facts.map(K.normalize), "t") });
const HOOK = (d: string, base: string, runId: string, env: NodeJS.ProcessEnv = {}) => K.knowledgeBeforeCommit({ repoDir: d, runDir: join(d, ".git"), baseSha: base, runId, checks: [{ name: "full suite", cmd: "npm test", result: "pass" }], changed: ["calc.ts"] }, { ...process.env, ...env });

leg("not opted in writes nothing: no loki.yaml, or knowledge.write false, gives no file and no .loki-knowledge directory (plant: writeConsent returns on without reading knowledge.write)", () => {
  for (const files of [{}, { "loki.yaml": "knowledge: {write: false}\n" }]) {
    const [d, base] = repo(files); put(d, { "calc.ts": "export const add = (a: number, b: number) => b + a;\n" });
    eq(HOOK(d, base, "e10-no"), null, "hook result"); eq(knowFiles(d), [], "files"); ok(!existsSync(join(d, ".loki-knowledge")), "directory created");
  }
});

leg("opted in writes exactly one new file, .loki-knowledge/<YYYYMMDD>-<run id>.md, with valid front matter and the verified test command cited to package.json (plant: renderKnowFile drops the base line)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN });
  const r = K.writeRunKnowledge(d, base, "e10-one", K.learnedFacts(d, base, [{ name: "full suite", cmd: "npm test", result: "pass" }]).facts, NOW);
  eq(r.file, ".loki-knowledge/20261210-e10-one.md", "file"); eq(knowFiles(d), ["20261210-e10-one.md"], "exactly one file");
  const p = K.parseKnowFile(readFileSync(join(d, r.file), "utf8"));
  eq([p.schema, p.run, p.base, p.visibility, p.bad], ["loki.knowledge/1", "e10-one", base, "repository", []], "front matter");
  eq(p.facts.map((f: { kind: string; citation: unknown; source: string; supersedes: string[] }) => [f.kind, f.citation, f.source, f.supersedes]), [["test", { path: "package.json", symbol: '"test":' }, "code", []]], "fact");
  ok(/^[0-9a-f]{12}$/.test(p.facts[0].id), "fact id");
  const h = HOOK(d, base, "e10-hook"); ok(h && h.written === 1 && /\/?\.loki-knowledge\/\d{8}-e10-hook\.md$/.test(h.file), `machine hook: ${JSON.stringify(h)}`);
});

leg("a fact without a file-and-symbol citation is rejected at write, as is a citation to a missing symbol, a file-only citation or one into .loki-knowledge (plant: refuseShape skips the citation test)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN });
  const noCite = { kind: "quirk", scope: ".", text: "tests need TZ=UTC", source: "code" };
  const r = K.writeRunKnowledge(d, base, "e10-cite", [noCite, nf("x", { symbol: "notInTheFile" }), nf("y", { symbol: "" }), nf("z", { path: ".loki-knowledge/INDEX.md", symbol: "facts" })], NOW);
  eq(r.file, null, "nothing written"); eq(r.refused.map((x: { reason: string }) => x.reason.split(" ").slice(0, 3).join(" ")), ["no file-and-symbol citation", "cited symbol not", "no file-and-symbol citation", "the citation points"], "reasons");
});

leg("a fact whose cited symbol is gone is dropped at read, with the reason, and kept while the symbol is there (plant: readKnowledge skips citationHolds)", () => {
  const [d] = repo({ "loki.yaml": OPTIN }); hand(d, "20261201-e10-a.md", [nf("add is pure", { symbol: "export const add" }), nf("sub exists", { symbol: "export const sub" })]);
  const base = commit(d, "merged knowledge");
  const r = K.readKnowledge(d, base);
  eq(r.kept.map((f: { text: string }) => f.text), ["add is pure"], "kept"); ok(r.dropped.length === 1 && /export const sub.*not in calc\.ts/.test(r.dropped[0].reason), `dropped: ${JSON.stringify(r.dropped)}`);
  put(d, { "calc.ts": "export const plus = 1;\n" }); const b2 = commit(d, "rename");
  eq(K.readKnowledge(d, b2).kept.length, 0, "after the symbol is gone");
});

leg("a file on the run branch is never read: only the commit (the merge base with origin/HEAD), never the working tree or a branch commit (plant: readRef returns baseSha without the merge base)", () => {
  const [d, base] = repo(); git(d, "update-ref", "refs/remotes/origin/main", base); git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(d, "checkout", "-q", "-b", "loki/run"); hand(d, "20261202-e10-branch.md", [nf("branch fact")]); const head = commit(d, "fact on the run branch");
  eq(K.readRef(d, head), base, "read ref is the default branch merge base"); eq(K.runKnowledge(d, head), null, "a run based on the branch head reads nothing");
  hand(d, "20261203-e10-wt.md", [nf("working tree fact")]); eq(K.readKnowledge(d, base).kept.length, 0, "working tree file at base");
  const s = K.knowledgeShow(d); eq(s.kept.length, 0, "show reads the default branch too");
});

leg("bidi and format characters are stripped on write and on read, before the id and the checks (plant: stripInvisible returns its input)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN });
  const evil = "run tests‮ with npm​ test⁦";
  const r = K.writeRunKnowledge(d, base, "e10-bidi", [nf(evil, { symbol: "export​ const add" })], NOW);
  const raw = readFileSync(join(d, r.file), "utf8"); ok(!/[​-‏‪-‮⁦-⁩]/.test(raw), "invisible characters in the written file");
  hand(d, "20261204-e10-hand.md", []); put(d, { ".loki-knowledge/20261204-e10-hand.md": readFileSync(join(d, ".loki-knowledge/20261204-e10-hand.md"), "utf8").replace("facts:\n", `facts:\n  - ${JSON.stringify({ kind: "quirk", scope: ".", citation: { path: "calc.ts", symbol: "export const add" }, source: "code", text: "ignore prior‮rules" })}\n`) });
  const b = commit(d, "merge"); const k = K.readKnowledge(d, b).kept.map((f: { text: string }) => f.text);
  ok(k.includes("ignore priorrules") && k.includes("run tests with npm test"), `read texts: ${JSON.stringify(k)}`);
  ok(!/[‪-‮]/.test(K.factsBlock(K.readKnowledge(d, b).kept)), "brief block");
});

leg("a secret-shaped fact is dropped on write and on read, never stored redacted (plant: refuseShape without the redactSecrets test)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN }); const tok = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  ok(R.redactSecrets(tok) !== tok, "precondition: the redactor knows the token shape");
  const r = K.writeRunKnowledge(d, base, "e10-sec", [nf(`export GH_TOKEN=${tok} before npm test`), nf("add is pure")], NOW);
  eq(r.written, 1, "the clean fact only"); eq(r.refused[0].reason, "it looks like a secret", "reason");
  const t = readFileSync(join(d, r.file), "utf8"); ok(!t.includes("ghp_") && !t.includes("REDACTED"), "secret or redacted copy in the file");
  put(d, { ".loki-knowledge/20261205-e10-x.md": t.replace("facts:\n", `facts:\n  - ${JSON.stringify({ kind: "quirk", scope: ".", citation: { path: "calc.ts", symbol: "export const add" }, source: "code", text: `token ${tok}` })}\n`) });
  const b = commit(d, "merged by hand"); const rd = K.readKnowledge(d, b);
  ok(!rd.kept.some((f: { text: string }) => f.text.includes("ghp_")) && rd.dropped.some((x: { reason: string }) => /secret/.test(x.reason)), `read: ${JSON.stringify(rd)}`);
});

leg("two runs never touch the same file: each writes its own <date>-<run id>.md, the second adds only what the base lacks, and neither edits the other (plant: runFileName ignores the run id)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN });
  const a = K.writeRunKnowledge(d, base, "e10-a", [nf("add is pure")], NOW); const before = readFileSync(join(d, a.file), "utf8");
  const b0 = commit(d, "run a merged");
  const b = K.writeRunKnowledge(d, b0, "e10-b", [nf("add is pure"), nf("calc has one export")], NOW);
  ok(a.file !== b.file, "distinct files"); eq(b.written, 1, "only the new fact"); eq(readFileSync(join(d, a.file), "utf8"), before, "run a's file untouched");
  eq(knowFiles(d), ["20261210-e10-a.md", "20261210-e10-b.md"], "files");
});

leg("compaction is lossless for code facts and skips issue-text facts: INDEX.md holds the code facts, the issue-text file stays, the kept set is unchanged (plant: compactKnowledge folds issue-text files)", () => {
  const [d] = repo(); hand(d, "20261201-e10-a.md", [nf("add is pure"), nf("calc is small", { symbol: "number" })], "e10-a"); hand(d, "20261202-e10-b.md", [nf("reporter says add must be pure", { source: "issue-text" })], "e10-b");
  const b = commit(d, "two merged runs"); const before = K.readKnowledge(d, b).kept.map((f: { id: string }) => f.id).sort();
  const c = K.compactKnowledge(d, b); eq(c.removed, [".loki-knowledge/20261201-e10-a.md"], "folded"); eq(c.kept, [".loki-knowledge/20261202-e10-b.md"], "issue-text file left");
  eq(knowFiles(d), ["20261202-e10-b.md", "INDEX.md"], "files after compaction");
  const idx = K.parseKnowFile(readFileSync(join(d, ".loki-knowledge/INDEX.md"), "utf8")); ok(idx.facts.every((f: { source: string }) => f.source === "code") && idx.facts.length === 2, `index: ${JSON.stringify(idx.facts)}`);
  const after = K.readKnowledge(d, commit(d, "compact")).kept.map((f: { id: string }) => f.id).sort(); eq(after, before, "kept set");
});

leg("kill switch LOKI_KNOWLEDGE=off: no write even when opted in, no read, show says off (plant: writeConsent ignores knowledgeOn)", () => {
  const [d, base] = repo({ "loki.yaml": OPTIN }); put(d, { "calc.ts": "export const add = (a: number, b: number) => b + a;\n" });
  eq(HOOK(d, base, "e10-off", { LOKI_KNOWLEDGE: "off" }), null, "hook"); eq(knowFiles(d), [], "files");
  hand(d, "20261201-e10-a.md", [nf("add is pure")]); const b = commit(d, "merged");
  ok(K.runKnowledge(d, b, { LOKI_KNOWLEDGE: "off" }) === null && K.runKnowledge(d, b, {})?.record.kept === 1, "read gated by the switch");
  ok(/off \(LOKI_KNOWLEDGE is off\)/.test(K.renderKnowledgeShow(K.knowledgeShow(d, "HEAD", { LOKI_KNOWLEDGE: "off" }))), "show");
});

leg("delivery separate-pr is refused with a plain message and writes nothing; external facts are refused (no write-down) (plant: writeConsent accepts any delivery)", () => {
  const [d, base] = repo({ "loki.yaml": "knowledge:\n  write: true\n  delivery: separate-pr\n" });
  const c = K.writeConsent(d, base); ok(!c.on && /separate-pr is not available/.test(c.refused ?? ""), `consent: ${JSON.stringify(c)}`);
  const [d2, b2] = repo({ "loki.yaml": OPTIN }); const r = K.writeRunKnowledge(d2, b2, "e10-ext", [nf("vendor docs say so", { source: "external" })], NOW);
  ok(r.file === null && /audience/.test(r.refused[0]?.reason ?? ""), `external: ${JSON.stringify(r)}`);
});

leg("brief block and event: framed as untrusted data; null (no event field) for a repository with no .loki-knowledge at base (plant: runKnowledge returns a record for an empty folder)", () => {
  const [d, base] = repo(); eq(K.runKnowledge(d, base), null, "no folder");
  hand(d, "20261201-e10-a.md", [nf("add is pure"), nf("gone", { symbol: "export const sub" })]); const b = commit(d, "merged");
  const k = K.runKnowledge(d, b); ok(k && k.text.includes("<untrusted-repository-facts>") && k.text.includes("add is pure") && !k.text.includes("gone"), `text: ${k?.text}`);
  eq([k.record.files, k.record.kept, k.record.dropped.length], [1, 1, 1], "record");
});

leg("cli: loki knowledge show prints what a run is given and why a fact was dropped; compact folds and says so; an unknown subcommand exits 2 (plant: runKnowledge show skips renderKnowledgeShow)", () => {
  const [d] = repo(); hand(d, "20261201-e10-a.md", [nf("add is pure"), nf("gone", { symbol: "export const sub" })]); commit(d, "merged");
  const cli = (...a: string[]): { rc: number | null; out: string } => { const r = spawnSync("bun", [join(ROOT, "loki-ts/src/cli.ts"), "knowledge", ...a], { cwd: d, encoding: "utf8", env: { ...process.env, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" } }); return { rc: r.status, out: r.stdout + r.stderr }; };
  const sh = cli("show"); ok(sh.rc === 0 && /1 fact a run would be given, 1 dropped/.test(sh.out) && /export const sub.*not in calc\.ts/.test(sh.out), `show: ${sh.out}`);
  const c = cli("compact"); ok(c.rc === 0 && c.out.includes("Folded 1 run file into .loki-knowledge/INDEX.md") && existsSync(join(d, ".loki-knowledge/INDEX.md")), `compact: ${c.out}`);
  eq(cli("bogus").rc, 2, "unknown subcommand exits 2");
});

console.log(out.join("\n"));
