import "./home-guard.ts";
// The change explained (loki-ts/src/engine10/explain.ts). No existing fixture reads a section of the pull request body.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". Usage: HOME=<tmp>/home bun explain.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , root, tmp] = process.argv;
const src = join(root!, "loki-ts/src");
const { keptShape, explainChange, explainSection } = await import(join(src, "engine10/explain.ts"));
const { __setJudgeCallForTests } = await import(join(src, "features/opus_consult.ts"));
const { resultBody } = await import(join(src, "engine10/stages/pr.ts"));
const { runResultOf } = await import(join(src, "engine10/hold_labels.ts"));

const leg = (name: string, ok: boolean, why = ""): void => console.log(ok ? `PASS ${name}` : `FAIL ${name}: ${why}`);
const kept = keptShape({ calls: [{ name: "route", at: "b.ts", depth: 0 }, { name: "route <img>", at: "a.ts", depth: 0 }, { name: "@kim", at: "a.ts" }, { name: "absent", at: "a.ts" }, { name: "Safe_to_merge:", at: "a.ts" }, { name: "Safe.to.merge.route", at: "a.ts", depth: 3 }, { name: "route()", at: "a.ts", depth: 9 }], files: ["a.ts", "b.ts", "a.ts", 1] }, new Set(["a.ts"]), "+function route() {}");
leg("only_changed_paths_and_code_names_kept", JSON.stringify(kept) === JSON.stringify({ calls: [{ name: "route", at: "a.ts", depth: 0 }, { name: "route()", at: "a.ts", depth: 1 }], files: ["a.ts"] }), JSON.stringify(kept));
leg("at_most_twenty_calls", keptShape({ calls: Array.from({ length: 25 }, () => ({ name: "route", at: "a.ts" })) }, new Set(["a.ts"]), "route").calls.length === 20);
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
__setJudgeCallForTests(async () => { calls++; return { text: JSON.stringify({ files: ["not/in/the/diff.ts"] }), usd: 0, outcome: "ok" }; });
const ctx = { runDir, repoDir: repo, baseSha: base, head: "HEAD", emit: () => {} };
const ask = { asks: [], files: [{ path: "a.ts", added: 1, deleted: 1 }], checks: [{ name: "npm test", result: "pass" }] };
const off = await explainChange(ctx, ask, { LOKI_E10_EXPLAIN: "0" });
leg("off_makes_no_call", off === null && calls === 0, `calls ${calls}`);
const none = await explainChange(ctx, ask, {});
leg("answer_with_nothing_to_draw_is_null", none === null && calls === 1, `calls ${calls}`);

const pb = await import(join(src, "engine10/pr_body.ts"));
const order = { name: "Read in this order", text: "1. a.ts (+1 -1): changed" };
const how = explainSection({ calls: [{ name: "route", at: "a.ts", depth: 0 }], files: [], ran: [{ name: "npm test", result: "pass" }] }, pb.changedRows(repo, base, "HEAD"), order);
const fixed = ["They are not part of the proof", "**Call tree**", "**File tree**", "**Commands Loki ran**", "**Read in this order**"];
leg("section_lines", fixed.every((l) => how.text.includes(l)) && !how.text.includes("VERIFIED") && !how.text.includes("Not explained"), how.text);
const bare = explainSection(null, pb.changedRows(repo, base, "HEAD"), order);
leg("file_list_without_a_model_answer", explainSection(null, null, order).text.includes("could not read the list of changed files") && explainSection(null, [], order) === order && bare.text.includes("**Changed files**") && bare.text.includes(" \ta.ts") && bare.text.includes(order.text), bare.text);
const body = resultBody({ runId: "r", verdict: "VERIFIED", result: runResultOf({ runId: "r", events: [], receipt: null }), receipt: null, outputs: {}, rest: [], assumed: "", lead: "", links: "", evidence: "", notes: [], sha: null, signed: null, route: null, template: null, marker: null, how, order } as never);
leg("order_is_no_section_of_its_own", body.includes("How this change fits together") && !body.includes("<summary>Read in this order</summary>"), body);

// GUARD: for any diff, each changed file is in the shape or in the not-explained list, never neither. Plant: changedRows without -M keeping the old name, the list
// cut at twelve rows, a fence of three backticks, or the model's files drawn without asking whether they changed.
const odd = join(tmp!, "odd");
mkdirSync(join(odd, "src"), { recursive: true });
const og = (...a: string[]): string => execFileSync("git", ["-C", odd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
const put = (f: string, t: string): void => writeFileSync(join(odd, f), t);
og("init", "-q");
put("src/gone.ts", "g\n"); put("src/old.ts", "a line that stays\n".repeat(9)); put("src/kept.ts", "1\n"); put("```", "g\n");
og("add", "-A"); og("commit", "-qm", "one");
const from = og("rev-parse", "HEAD");
og("rm", "-q", "src/gone.ts"); og("mv", "src/old.ts", "src/new name.ts");
const odds = ["src/kept.ts", "```", "  ```", "x\n```\n<img src=x>.ts", "@kim fixes #1.ts", "<!-- loki -->", " lead", "tail ", "- [x] box", "## Not proven", "tab\there", "back\\slash", ...Array.from({ length: 30 }, (_, i) => `many/f${i}.ts`)];
mkdirSync(join(odd, "many"), { recursive: true });
for (const f of odds) { mkdirSync(join(odd, f, ".."), { recursive: true }); put(f, `${f}\n`); }
og("add", "-A"); og("commit", "-qm", "two");
const rows = pb.changedRows(odd, from, "HEAD");
const written = (p: string): string => { const one = p.replace(/\\/g, "\\\\").replace(/\n/g, "\\u000a").replace(/\t/g, "\\u0009"); return /^\s|\s$/.test(one) ? `"${one}"` : one; };
/** The lines inside each fenced block, and the text outside every block. */
const blocks = (text: string): { inside: string[]; outside: string } => {
  const inside: string[] = [], outside: string[] = [];
  let fence = "";
  for (const l of text.split("\n")) {
    const m = /^ {0,3}(`{3,})/.exec(l);
    if (!fence && m) fence = m[1]!;
    else if (fence && m && m[1]!.length >= fence.length && l.trim() === m[1]) fence = "";
    else (fence ? inside : outside).push(l);
  }
  return { inside, outside: outside.join("\n") };
};
const shapes = [null, { calls: [], files: ["src/kept.ts", "src/new name.ts", "```", "no/such.ts"], ran: [] }, { calls: [{ name: "f", at: "many/f3.ts", depth: 0 }, { name: "g", at: "no/such.ts", depth: 1 }], files: ["src/gone.ts", "x\n```\n<img src=x>.ts"], ran: [] }, { calls: [], files: rows.map((r: { path: string }) => r.path), ran: [] }];
const missing: string[] = [];
for (const [k, x] of shapes.entries()) {
  const text = explainSection(x, rows, null).text, { inside, outside } = blocks(text);
  for (const r of rows) {
    const whole = written(r.path), last = written(r.path.split("/").pop()!);
    if (!inside.some((l) => l.endsWith(`\t${whole}`) || l.includes(`\t${whole} (was `) || l.replace(/^.\t */, "") === last || l.replace(/^.\t */, "").startsWith(`${last} (was `))) missing.push(`${k}:${JSON.stringify(r.path)}`);
  }
  if (/<img|<!--|@kim|\]\(|no\/such|## /.test(outside) || text.includes("no/such")) missing.push(`${k}:outside a block or not in the diff: ${outside}`);
  if (inside.some((l) => !/^[ +-]\t/.test(l))) missing.push(`${k}:a line with no mark`);
  // Plant: reviewer_brief.ts sections closing a block at any run of three marks, so a file named ``` ends it and the next section is lost in it.
  if (!/^## Risks\nkept/.test(pb.applyPrTemplate(`## How this change fits together\n${text}\n## Notes\nkept\n`, "## Risks\nx\n", {}))) missing.push(`${k}:the section after it is lost under a pull request template`);
}
leg("every_changed_file_is_in_the_shape_or_listed", rows.length === odds.length + 2 && missing.length === 0, `${rows.length} rows; ${missing.slice(0, 4).join(" | ")}`);
const wide = Array.from({ length: 3000 }, (_, i) => ({ path: `gen/part${i % 7}/a-long-generated-name-${i}.ts`, status: "added" as const, from: null }));
const folded = explainSection(null, wide, null).text;
leg("a_very_long_list_is_folded_by_folder", folded.length < 30_000 && Array.from({ length: 7 }, (_, i) => `gen/part${i}/ (`).every((d) => folded.includes(d)), `${folded.length}`);

// Plant: reviewer_brief.ts receiptProof counting any passing check as a test run, so lint alone ticks "all tests pass".
const { receiptProof } = await import(join(src, "util/reviewer_brief.ts"));
const testsTicked = (...names: string[]): boolean => receiptProof("VERIFIED", { verify: { checks: names.map((name) => ({ name, result: "pass" })) } }, "d").testsPassed;
leg("lint_alone_is_not_a_test_pass", !testsTicked("lint:eslint") && testsTicked("lint:eslint", "bun:calc.test.ts"), `${testsTicked("lint:eslint")} ${testsTicked("lint:eslint", "bun:calc.test.ts")}`);

// Plant: a fixed list of types in either place that calls runPr, and the Hub never gets the explanation or the order.
const { PR_STAGE_EVENTS } = await import(join(src, "engine10/types.ts"));
const text = (p: string): string => readFileSync(join(src, p), "utf8");
const sends = (p: string): number => text(p).split("PR_STAGE_EVENTS.has(t)").length - 1;
leg("the_run_log_gets_the_explanation", ["judge", "reading.order", "pr.findings"].every((t) => PR_STAGE_EVENTS.has(t)) && sends("engine10/supervisor.ts") === 1 && sends("util/run_outputs.ts") === 2, `${sends("engine10/supervisor.ts")} ${sends("util/run_outputs.ts")}`);
leg("no_call_past_a_cap", text("engine10/stages/pr.ts").includes("baseOf && !capHit ? await explainChange("));

// ---- whether the change can be undone (engine10/pr_body.ts undoLine), read from the diff
// Plant: undoText without the per-file classifyRisk, publishedAs without the private test, or the "could not read" sentence left out.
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
