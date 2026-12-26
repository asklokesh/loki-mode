// The change explained (loki-ts/src/engine10/explain.ts). No existing fixture reads a section of the pull request body.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Usage: HOME=<tmp>/home bun explain.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , root, tmp] = process.argv;
const src = join(root!, "loki-ts/src");
const { keptParts, explainChange, explainSection } = await import(join(src, "engine10/explain.ts"));
const { __setJudgeCallForTests } = await import(join(src, "features/opus_consult.ts"));
const { resultBody } = await import(join(src, "engine10/stages/pr.ts"));
const { runResultOf } = await import(join(src, "engine10/hold_labels.ts"));

const leg = (name: string, ok: boolean, why = ""): void => console.log(ok ? `PASS ${name}` : `FAIL ${name}: ${why}`);
const known = new Set(["a.ts", "npm test"]);
const part = (says: string, at = "a.ts") => ({ says, at });

const some = keptParts({ parts: [part("It adds a route.", "b.ts"), part("It is verified."), part("It adds a route.")] }, known);
leg("unknown_at_and_result_word_dropped", some.length === 1 && some[0].says === "It adds a route.", JSON.stringify(some));
leg("at_most_eight", keptParts({ parts: Array.from({ length: 9 }, (_, i) => part(`Part ${i} is new.`)) }, known).length === 8);

const repo = join(tmp!, "repo"), runDir = join(tmp!, "run");
mkdirSync(repo, { recursive: true });
const git = (...a: string[]): string => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
git("init", "-q");
writeFileSync(join(repo, "a.ts"), "1\n");
git("add", "a.ts");
git("commit", "-qm", "one");
const base = git("rev-parse", "HEAD");
writeFileSync(join(repo, "a.ts"), "2\n");
git("commit", "-qam", "two");

let calls = 0;
__setJudgeCallForTests(async () => { calls++; return { text: JSON.stringify({ parts: [part("It is verified.")] }), usd: 0, outcome: "ok" }; });
const ctx = { runDir, repoDir: repo, baseSha: base, head: "HEAD", emit: () => {} };
const ask = { asks: [], files: [{ path: "a.ts", added: 1, deleted: 1 }], checks: [{ name: "npm test", result: "pass" }] };
const off = await explainChange(ctx, ask, { LOKI_E10_EXPLAIN: "0" });
leg("off_makes_no_call", off === null && calls === 0, `calls ${calls}`);
const none = await explainChange(ctx, ask, {});
leg("answer_with_no_part_is_null", none === null && calls === 1, `calls ${calls}`);

const order = { name: "Read in this order", text: "1. a.ts (+1 -1): changed" };
const how = explainSection({ parts: [part("It adds a route.")], ran: [{ name: "npm test", result: "pass" }] }, order);
const fixed = ["They are not part of the proof", "**Commands Loki ran**", "**Read in this order**"];
leg("section_lines", fixed.every((l) => how.text.includes(l)) && !how.text.includes("VERIFIED"), how.text);
leg("order_alone_when_nothing_explained", explainSection(null, order) === order);
const body = resultBody({ runId: "r", verdict: "VERIFIED", result: runResultOf({ runId: "r", events: [], receipt: null }), receipt: null, outputs: {}, rest: [], assumed: "", lead: "", links: "", evidence: "", notes: [], sha: null, signed: null, route: null, template: null, marker: null, how, order } as never);
leg("order_is_no_section_of_its_own", body.includes("How this change fits together") && !body.includes("<summary>Read in this order</summary>"), body);
// Plant: a fixed list of types in either place that calls runPr, and the Hub never gets the explanation or the order.
const { PR_STAGE_EVENTS } = await import(join(src, "engine10/types.ts"));
const text = (p: string): string => readFileSync(join(src, p), "utf8");
const sends = (p: string): number => text(p).split("PR_STAGE_EVENTS.has(t)").length - 1;
leg("the_run_log_gets_the_explanation", ["judge", "reading.order", "pr.findings"].every((t) => PR_STAGE_EVENTS.has(t)) && sends("engine10/supervisor.ts") === 1 && sends("util/run_outputs.ts") === 2, `${sends("engine10/supervisor.ts")} ${sends("util/run_outputs.ts")}`);
leg("no_call_past_a_cap", text("engine10/stages/pr.ts").includes("baseOf && !capHit ? await explainChange("));

// ---- whether the change can be undone (engine10/pr_body.ts undoLine), read from the diff
// Plant: undoText without the per-file classifyRisk, publishedAs without the private test, or the "could not read" sentence left out.
const pb = await import(join(src, "engine10/pr_body.ts"));
const undoOf = (before: Record<string, string>, after: Record<string, string | Buffer | null>): string => {
  if (!pb.undoLine) return "no undoLine";
  const dir = join(tmp!, `undo-${Math.random().toString(36).slice(2)}`);
  const g = (...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  const put = (files: Record<string, string | Buffer | null>): void => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); if (text === null) g("rm", "-q", f); else writeFileSync(join(dir, f), text); } g("add", "-A"); g("commit", "-qm", "x", "--allow-empty"); };
  mkdirSync(dir, { recursive: true }); g("init", "-q"); put(before);
  const from = g("rev-parse", "HEAD"); put(after);
  return pb.undoLine(dir, from, "HEAD");
};
const pkg = (o: object): string => `${JSON.stringify({ name: "@acme/kit", version: "1.2.0", ...o }, null, 2)}\n`;
const says = (name: string, got: string, has: string[], not: string[] = []): void => leg(name, has.every((x) => got.includes(x)) && !not.some((x) => got.includes(x)), got);
says("undo_plain", undoOf({ "a.ts": "1\n", "old.ts": "x\n" }, { "a.ts": "2\n", "old.ts": null }), ["a plain revert brings back the code. Loki found no migration", "while it was live stays that way"], ["not everything", "safe"]);
says("undo_migration", undoOf({ "a.ts": "1\n" }, { "a.ts": "2\n", "db/migrations/002_add.sql": "-- why\nALTER TABLE orders ADD COLUMN note text;\n" }), ["not everything", "`db/migrations/002_add.sql` (line 2)", "from a backup"], ["`a.ts`"]);
says("undo_deleted_rows", undoOf({ "a.ts": "1\n" }, { "a.ts": "1\nawait db.query(\"DELETE FROM sessions WHERE old\");\n", "b.ts": "// DELETE FROM sessions\nconst t = \"Delete from cart\";\n", "tests/a.test.ts": "q(\"DELETE FROM t WHERE x\")\n" }), ["deletes stored data is added in `a.ts` (line 2)."], ["b.ts", "a.test.ts"]);
says("undo_version", undoOf({ "package.json": pkg({}) }, { "package.json": pkg({ version: "1.3.0" }) }), ["`package.json` sets version `1.3.0` (before: `1.2.0`)", "Once that is published"]);
says("undo_name_toml", undoOf({ "Cargo.toml": '[package]\nname = "kit"\nversion = "1.0.0"\n' }, { "Cargo.toml": '[package]\nname = "kit2"\nversion = "1.0.0"\n' }), ["names the package `kit2` (before: `kit`)"]);
says("undo_not_published", undoOf({ "package.json": pkg({ private: true }), "b/package.json": pkg({}) }, { "package.json": pkg({ private: true, version: "1.3.0" }), "b/package.json": pkg({ dependencies: { version: "2.0.0", left: "1.0.0" } }) }), ["Loki found no migration"], ["not everything", "could not read"]);
says("undo_not_read", undoOf({ "a.bin": Buffer.from([0, 1]), "pom.xml": "<version>1</version>\n" }, { "a.bin": Buffer.from([0, 2]), "pom.xml": "<version>2</version>\n" }), ["Loki could not read `a.bin`, `pom.xml` (its package name and version), so look there yourself."]);
says("undo_unknown", pb.undoLine?.(repo, base, "no-such-branch") ?? "", ["**Undo:** not known."]);
const withUndo = resultBody({ runId: "r", verdict: "VERIFIED", result: runResultOf({ runId: "r", events: [], receipt: null }), receipt: null, outputs: {}, rest: [], assumed: "", lead: "", links: "Closes #4", evidence: "", notes: [], sha: null, signed: null, route: null, template: null, marker: null, how, undo: "**Undo:** x" } as never);
leg("undo_is_shown_unfolded", withUndo.includes("Closes #4\n\n**Undo:** x\n\n<details>"), withUndo);
leg("undo_is_read_for_the_pushed_branch", text("engine10/stages/pr.ts").includes("undo: undoLine(ctx.repoDir, baseOf, `refs/heads/${ctx.branch}`)"));
