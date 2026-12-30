#!/usr/bin/env bash
# New file: no tests/min suite owns the model chooser (auto-route.sh checks only what choose_start.ts does with the Hub's answer).
# The floor: a cheaper model is picked only when its kept share is at least the usual model's in that scope (loki-ts/src/measures/choose.ts).
. "$(dirname "$0")/lib.sh"

OUT="$(cd "$ROOT/loki-ts" && bun -e '
const { chooseBuilder } = await import("./src/measures/choose.ts"), { resolveClaudeModel } = await import("./src/util/claude_model.ts");
const row = (model, kept, settled, usd) => ({ model, kind: "all changes", settled, kept, kept_text: `${kept} of ${settled} (${Math.round((kept / settled) * 100)}%)`, cost_per_kept: `$${usd}`, cost_per_kept_usd: settled >= 10 ? usd : null, enough: settled >= 10 });
const usual = "sonnet", id = resolveClaudeModel(usual), low = resolveClaudeModel("haiku");
const cohort = { version: 1, repo: "o/r", kind: "docs", observed_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-10T00:00:00Z" };
const observations = usd => Array.from({ length: 10 }, (_, n) => ({ task: String(n), revision: "a".repeat(64), coverage: "b".repeat(64), built: true, repaired: false, usd }));
const compare = (change, extra = {}) => {
  const report = { ...cohort, baseline: { model: usual, rows: observations(2) }, peer: { model: low, rows: observations(1) } };
  change(report);
  const c = chooseBuilder({ on: true, pinned: null, usual, runnable: [low, id], never: [], repoRows: [], orgRows: [], kind: "docs",
    cohort: { report, repo: "o/r", now: Date.parse("2026-01-05") }, ...extra });
  return c.model === low && c.chosen ? "cheap" : "usual";
};
console.log("cohort=" + [compare(() => {}), compare(c => c.peer.rows[0].repaired = true), compare(c => c.peer.rows[0].usd = null),
  compare(c => c.baseline.rows[0].usd = 0), compare(c => c.peer.rows[0].coverage = "c".repeat(64)),
  compare(c => c.peer.rows[0].revision = "c".repeat(64)), compare(c => c.peer.rows.pop()), compare(c => c.peer.rows[0].built = false),
  compare(c => c.expires_at = "2026-01-05"), compare(c => c.version = 2), compare(() => {}, { never: [low] }),
  compare(() => {}, { pinned: { model: usual, by: "person" } })].join(" "));
const ask = (repoRows, orgRows = [], u = usual) => { const c = chooseBuilder({ on: true, pinned: null, usual: u, runnable: [low, id], never: [], repoRows, orgRows }); return `${c.from} ${c.chosen} ${c.model === u || c.model === id ? "usual" : c.model === low ? "cheap" : c.model} | ${c.because}`; };
const cheap = (k, n = 10) => row(low, k, n, 0.1), dear = (k, n = 10) => row(id, k, n, 1);
console.log("worse=" + ask([cheap(1), dear(9)]));
console.log("equal=" + ask([cheap(9), dear(9)]));
console.log("few=" + ask([cheap(10), dear(3, 3)]));
console.log("org=" + ask([cheap(10), dear(3, 3)], [cheap(18, 20), dear(17, 20)]));
console.log("held=" + ask([cheap(1), dear(9)], [cheap(30, 30), dear(9)]));
console.log("nocost=" + ask([cheap(10), dear(10, 12)].map((r) => (r.model === id ? { ...r, cost_per_kept_usd: null } : r))));
console.log("none=" + ask([cheap(10), dear(0, 12)].map((r) => (r.model === id ? { ...r, cost_per_kept_usd: null } : r))));
console.log("table=" + ask([cheap(1), dear(9)], [], ""));
// by kind: the cheap model kept 10 of 10 on docs and 3 of 10 on all changes; code has no row of its own
const of = (kind, r) => ({ ...r, kind }), mixed = [cheap(3), dear(9), of("docs", cheap(10)), of("docs", dear(9))];
const kinded = (kind, agreement, rows = mixed, extra = {}) => chooseBuilder({ on: true, pinned: null, usual, runnable: [low, id], never: [], repoRows: rows, orgRows: [], kind, agreement, ...extra });
const who = (c) => (c.chosen && c.model === low ? "cheap" : "usual"), good = { matched: 8, of: 10 };
const docs = kinded("docs", good);
console.log(`docs=${who(docs)} ${docs.kind} | ${docs.because}`);
console.log("code=" + who(kinded("code", good)));
console.log("unproven=" + [kinded("docs", { matched: 7, of: 10 }), kinded("docs", { matched: 9, of: 9 }), kinded("docs", undefined)].map(who).join(" "));
console.log("nokind=" + (JSON.stringify(kinded(null, good)) === JSON.stringify(chooseBuilder({ on: true, pinned: null, usual, runnable: [low, id], never: [], repoRows: [cheap(3), dear(9)], orgRows: [] }))));
console.log("off=" + JSON.stringify(kinded("docs", good, mixed, { on: false })).includes("kind"));
console.log("moved=" + kinded("docs", good, mixed.map((r) => ({ ...r, moved_up: 2 }))).because);
const { kindMatch, routingOfRun } = await import("./src/measures/compute.ts");
const run = routingOfRun([{ type: "run.started", data: { model_policy: { chosen: { kind: "docs" } } } }, { type: "route.escalated", data: { from: low } }]);
console.log(`run=${run.predicted} ${run.moved?.[0] === low} ${JSON.stringify(routingOfRun([]))}`);
console.log("match=" + JSON.stringify(kindMatch([{ predicted: "docs", kind: "docs" }, { predicted: "docs", kind: "code" }, { kind: "code" }])));
' 2>&1)"

has() { if grep -qF -- "$1" <<< "$OUT"; then ok "$2"; else bad "$2: $OUT"; fi; }
has "cohort=cheap usual usual usual usual usual usual usual usual usual usual usual" "only a comparable complete current cohort can pass every floor"
has "worse=repository true usual |" "1 of 10 cheaper does not beat 9 of 10 usual"
has "equal=repository true cheap |" "an equal share at a lower cost is picked"
has "few=usual false usual | the usual model has fewer than 10 settled changes here to compare with" "too few usual changes: stay, and say so"
has "org=organization true cheap |" "too few in the repository: the organization compares"
has "held=repository true usual |" "a comparison in the repository is not overruled by the organization"
has "nocost=usual false usual | what the usual model costs per kept change is not known" "the usual model has no known cost: stay on it, and say why"
has "none=repository true cheap |" "a usual model that kept nothing has no cost per kept change and does not hold the choice"
has "table=repository true usual |" "the level table with no usual model does not pick the low share"
has "docs=cheap docs |" "the rows of the predicted kind are read first"
has "10 of 10 (100%) held up on docs changes in this repository" "the reason names the kind and n of N"
has "code=usual" "a kind with no rows of its own is decided on all changes"
has "unproven=usual usual usual" "a prediction that matched in under 8 of 10 stored runs, or in under 10 runs, is not used"
has "nokind=true" "with no predicted kind the answer is the same byte for byte"
has "off=false" "switched off, no kind is carried"
has "(2 of its runs on docs changes moved up to a stronger model)" "a move up is counted against the model in its kind"
has "run=docs true {}" "a run's predicted kind and the model it moved up from are read from its own events"
has 'match={"matched":1,"of":2}' "only runs with both kinds are compared"

# Practice on the same past changes (source "practice"), read only when pull requests could not compare. Plant: count a change only one model built again.
P="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const { chooseBuilder } = await import("./src/measures/choose.ts"), { resolveClaudeModel } = await import("./src/util/claude_model.ts");
const id = resolveClaudeModel("sonnet"), low = resolveClaudeModel("haiku");
const of = (model, built, n, usd, from = 1) => Array.from({ length: n }, (_, i) => ({ change: from + i, model, built: i < built, usd }));
const ask = (practice) => { const c = chooseBuilder({ on: true, pinned: null, usual: "sonnet", runnable: [low, id], never: [], repoRows: [], orgRows: [], practice }); return `${c.from} ${c.model === low ? "cheap" : "usual"} | ${c.because}`; };
console.log("same=" + ask([...of(low, 9, 10, 0.1), ...of(id, 9, 10, 1)]));
console.log("worse=" + ask([...of(low, 7, 10, 0.1), ...of(id, 9, 10, 1)]));
console.log("nine=" + ask([...of(low, 9, 9, 0.1), ...of(id, 9, 9, 1)]));
console.log("unpaired=" + (ask([...of(low, 10, 10, 0.1), ...of(id, 10, 10, 1, 100)]) === ask([])));
// one model alone in the pull requests compares nothing: practice is read; another one that was compared there is never overruled by practice
const line = (model, kept, settled, usd, kind = "all changes") => ({ model, kind, settled, kept, kept_text: `${kept} of ${settled}`, cost_per_kept: `$${usd}`, cost_per_kept_usd: kept ? usd : null, enough: settled >= 10 });
const both = [...of(low, 9, 10, 0.1), ...of(id, 9, 10, 1)], on = (repoRows, extra) => { const c = chooseBuilder({ on: true, pinned: null, usual: "sonnet", runnable: [low, id], never: [], repoRows, orgRows: [], ...extra }); return `${c.from} ${c.model === low ? "cheap" : "usual"}`; };
console.log("alone=" + [on([line(id, 12, 12, 1)], { practice: both }), on([line(id, 12, 12, 1), line(low, 0, 10, 0)], { practice: both }), on([line(id, 12, 12, 1)], {})].join(", "));
console.log("kindalone=" + on([line(id, 9, 10, 1), line(low, 10, 10, 0.1), line(id, 10, 10, 1, "docs")], { kind: "docs", agreement: { matched: 10, of: 10 } }));

// --models: the price and the yes still stand, an agent is refused, and each change is built once by each model
const fs = await import("node:fs"), p = await import("./src/commands/practice.ts"), { practiceBuilds } = await import("./src/measures/evidence.ts");
const cwd = `${process.env.T}/practice`, said = [], started = [], say = (x) => said.push(x);
fs.mkdirSync(cwd, { recursive: true });
const deps = (env, extra = {}) => ({ env, tty: false, confirm: () => false, askNumber: () => null, start: () => 4242, others: () => 1, issueText: () => "fix it",
  list: () => [{ number: 1, title: "t", mergedAt: "2026-01-01", mergeSha: "", files: ["a.test.ts"], issues: ["o/r#1"] }], ...extra });
const args = ["1", "o/r", "--models", "haiku,sonnet"];
const agent = await p.runPractice([...args, "--yes"], cwd, "github.com", deps({ ...process.env, LOKI_AGENT_ROLE: "builder" }), say, say);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|LOKI_)/.test(k)));
const noYes = await p.runPractice(args, cwd, "github.com", deps(env), say, say);
const one = await p.runPractice(["1", "o/r", "--models", "haiku", "--yes"], cwd, "github.com", deps(env), say, say);
console.log(`refused=${agent} ${noYes} ${one} ${fs.existsSync(p.practiceDir(cwd, "o/r"))}`);
await p.runPractice([...args, "--yes", "--detach"], cwd, "github.com", deps(env), say, say);
console.log("priced=" + said.join("").includes("built once by each of"));
await p.runPracticeJob(p.practiceDir(cwd, "o/r"), deps(env, {
  judge: () => ({ verdict: "VERIFIED", notes: [], reasons: [], blocked: false }),
  baseTree: (_, work) => { fs.mkdirSync(`${work}/base`, { recursive: true }); fs.writeFileSync(`${work}/base/a.txt`, "a"); return `${work}/base`; },
  build: async (tree, task, e) => { started.push(e.LOKI_SESSION_MODEL); const run = `${tree}-run`; fs.mkdirSync(run); fs.writeFileSync(`${run}/events.jsonl`, JSON.stringify({ v: 1, seq: 0, run: "x", ts: "2026-01-01T00:00:00Z", type: "session.started", stage: "implement", data: { session_id: "s", model: e.LOKI_SESSION_MODEL } }) + "\n"); return { usd: 0.5, seconds: 1, runDir: run }; },
}), () => {});
console.log(`built=${started.join() === [low, id].join()} ${practiceBuilds(cwd, "o/r").map((b) => b.model === low ? "cheap" : "usual").sort().join()}`);
const { execFileSync } = await import("node:child_process"), git = (...a) => execFileSync("git", ["-C", cwd, ...a], { stdio: "ignore" });
git("init", "-q");
const mine = practiceBuilds(cwd, "o/r").length;
git("add", "-f", ".loki/practice");
console.log(`planted=${mine} ${practiceBuilds(cwd, "o/r").length}`);
const jobFile = `${p.practiceDir(cwd, "o/r")}/job.json`, halted = JSON.parse(fs.readFileSync(jobFile, "utf8"));
console.log("lines=" + p.practiceLines(p.practiceSummary(p.practiceDir(cwd, "o/r"))).filter((l) => l.startsWith("Started on")).length);
fs.writeFileSync(jobFile, JSON.stringify({ ...halted, ended_at: null, pid: 0, started_at: "2026-01-01T00:00:00Z" }));
await p.runPractice(["1", "o/r", "--yes", "--detach"], cwd, "github.com", deps(env), say, say);
console.log(`plain=${JSON.parse(fs.readFileSync(jobFile, "utf8")).models === undefined}`);
console.log("unknown=" + await p.runPractice(["1", "o/r", "--models", "haiku,not-a-model", "--yes", "--detach"], `${cwd}/none`, "github.com", deps(env), say, say));
' 2>&1)"
hasp() { if grep -qF -- "$1" <<< "$P"; then ok "$2"; else bad "$2: $P"; fi; }
hasp "same=practice cheap |" "an equal count on ten paired changes picks the cheaper model, from practice"
hasp "9 of 10 built in practice" "the reason names practice and n of N"
hasp "worse=usual usual |" "7 built beside the usual model 9 stays on the usual model"
hasp "nine=usual usual | not enough yet (9 of 10)" "nine paired changes are not enough"
hasp "unpaired=true" "a change only one model built again never counts"
hasp "refused=1 2 2 false" "--models: an agent is refused, no yes starts nothing, one model is refused"
hasp "priced=true" "--models says how many builds are priced"
hasp "built=true cheap,usual" "each change is built once by each named model, and both rows are read back"
hasp "lines=2" "the report scores each model apart"
hasp "alone=practice cheap, repository usual, repository usual" "practice is read when the pull requests hold one model only, and never overrules a model they compared"
hasp "kindalone=repository cheap" "a kind with one model only compares nothing, so all changes are read"
hasp "planted=2 0" "practice results committed to the repository are not this person's record and count for nothing"
hasp "plain=true" "a start that names a number and no models never goes on with a halted --models practice"
hasp "unknown=2" "--models refuses a model Loki does not know before anything is priced or built"
finish
