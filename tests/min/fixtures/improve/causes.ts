import "../home-guard.ts";
// Driver for the loki improve TRIAGE checks (B1 to B4, B6), run by tests/min/outcome-metrics.sh. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no driver owns the causes view (the CORE driver owns blame per run). No model, no network; every run folder is written under the temp
// dir given, and the control plane is in memory, in this process. Usage: bun causes.ts <temp dir>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, RunBuilder, fixtureRuns, receipt, runIdOf, writeRun, type Ev } from "./runs.ts";

const TMP = process.argv[2]!;
const src = (p: string) => join(ROOT, "loki-ts/src", p);
const causes = await import(src("metrics/improve_causes.ts"));
const imp = await import(src("metrics/improve.ts"));
const cmd = await import(src("commands/improve.ts"));
const { processStartTime } = await import(src("util/run_pid.ts"));
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

// ---- the fixture repository: 21 run folders, worked out by hand below
const task = (i: number): string => createHash("sha256").update(`triage task ${i}`).digest("hex");
const check = (name: string, result: string, extra: Record<string, unknown> = {}) => ({ name, cmd: "test", result, duration_s: 1, ...extra });
const failing = (name: string) => check(name, "fail", { first_error: "expected 12, got 7" });
const X = "bun:x.test.ts", Y = "bun:y.test.ts";
interface Run { id: string; events: Ev[]; receipt: Record<string, unknown> | null; files?: Record<string, string>; eventsRaw?: string; receiptRaw?: string; pid?: boolean }
const RUNS: Run[] = [];
let n = 0;
const mk = (build: (b: RunBuilder, id: string) => Record<string, unknown> | null, o: Partial<Run> = {}, started: Record<string, unknown> = {}): string => {
  n += 1;
  const id = runIdOf(n, "tr00"), b = new RunBuilder(id, { start: new Date(Date.parse("2026-12-02T00:00:00Z") + n * 3600_000).toISOString(), started });
  const rc = build(b, id);
  RUNS.push({ id, events: b.events, receipt: rc, ...o });
  return id;
};
const introduced = (name: string) => ({ introduced_checks: [name] });
// model | a check fails: 4 runs on 3 tasks; X on 3 tasks; cost 0.50 + 0.25 + 0.25 over 3 priced runs (a3 has no cost event)
mk((b) => { b.started().intake(task(1)).cost(0.5).stage("implement").verify([failing(X)], introduced(X)).completed("FAILED"); return null; });
mk((b) => { b.started().intake(task(2)).cost(0.25).stage("implement").verify([failing(X)], introduced(X)).completed("FAILED"); return null; });
mk((b) => { b.started().intake(task(3)).stage("implement").verify([failing(X)], introduced(X)).completed("FAILED"); return null; });
mk((b, id) => { b.started().intake(task(1)).cost(0.25).stage("implement").completed("FAILED"); return receipt(id, { verdict: "FAILED", task: { source: "text", sha256: task(1) }, checks: [check(Y, "fail")], held_by: [{ kind: "check fails", detail: Y }], failure_classes: { introduced: [Y], pre_existing: [], unknown: [] } }); });
// harness | verify reached its time limit: 2 runs on 1 task, $3.00 over 2
mk((b) => { b.started().intake(task(4)).cost(2).stage("implement").failed("verify", "limit").completed("NOT_PROVEN"); return null; });
mk((b) => { b.started().intake(task(4)).cost(1).stage("implement").failed("verify", "limit").completed("NOT_PROVEN"); return null; });
// environment | dirty_tracked_tree: 2 runs, no task hash (each its own task), no cost; the second has a corrupt receipt.json
const intakeDirty = (b: RunBuilder) => { b.started(); b.failed("intake", "dirty tracked tree: M calc.ts", { blocker: "dirty_tracked_tree" }); b.add("escalated", null, { stop: "intake failed" }); b.completed("FAILED"); return null; };
mk(intakeDirty);
mk(intakeDirty, { receiptRaw: "{corrupt" });
// tool | a check did not run: 1 run, every cost unmetered
mk((b) => { b.started().intake(task(5)).cost(0, "claude-sonnet-5-5", "implement", "cli-invoker-unmetered").stage("implement").verify([check("bun:z.test.ts", "not_run", { reason: "no tests executed" })]).completed("NOT_PROVEN"); return null; });
// task | needs a decision: 1 run, $0.10
mk((b) => { b.started().intake(task(6)).cost(0.1).stage("implement", { spec_conflict_reason: "calc.test.ts:7 expects multiply(3, 4) to be 12" }).completed("SPEC_CONFLICT"); return null; });
// environment | provider usage limit: 1 run, no cost
mk((b) => { b.started().intake(task(7)); b.add("stage.started", "implement", {}); b.add("escalated", null, { stop: "usage_limit", usage_limit: { stage: "implement", line: "You have hit your usage limit", resets: "3pm" } }); b.completed("FAILED", { cancelled: true, paused: "usage_limit" }); return null; });
// unknown | no record says why: 2 runs (no run.completed, no live owner); unknown | lines no rule knows: 1 run
mk((b) => { b.started().intake(task(8)); b.add("stage.started", "implement", {}); return null; });
mk((b) => { b.started().intake(task(9)); b.add("stage.started", "implement", {}); return null; });
mk((b) => { const lines = Array.from({ length: 30 }, (_, i) => `council ${i + 1}: a line no rule knows`); b.started().intake(task(10)).stage("implement").sealed(lines, "NOT_PROVEN").completed("NOT_PROVEN"); return null; });
// ok and skipped: VERIFIED; cancelled; refused; discarded; running (a live run.pid: this process); no event log; unreadable
mk((b, id) => { b.started().intake(task(11)).cost(0.4).stage("implement").verify([check(X, "pass")]).completed("VERIFIED"); return receipt(id, { verdict: "VERIFIED", checks: [check(X, "pass")] }); });
const CANCELLED = mk((b) => { b.started().intake(task(12)).cost(0.3).stage("implement").verify([failing(X)], introduced(X)); b.completed("FAILED", { cancelled: true, signal: "SIGTERM", outcome: "CANCELLED" }); return null; });
const REFUSED = mk((b) => { b.started({ refused: true }); b.completed("FAILED"); return null; });
const DISCARDED = mk((b) => { b.started().intake(task(13)).verify([failing(X)], introduced(X)).completed("FAILED"); return null; }, { files: { discarded: "" } });
const RUNNING = mk((b) => { b.started().intake(task(14)); b.add("stage.started", "implement", {}); return null; }, { pid: true });
const NO_LOG = mk(() => null, { files: { "preflight.json": "{}" } });
const UNREADABLE = mk(() => null, { eventsRaw: "{not json\n" });
const SKIPPED = [CANCELLED, REFUSED, DISCARDED, RUNNING, NO_LOG, UNREADABLE];

const REPO = join(TMP, "triage-repo");
mkdirSync(REPO, { recursive: true });
const RUNS_DIR = join(REPO, ".loki", "runs");
for (const r of RUNS) {
  const dir = writeRun(RUNS_DIR, r.id, { events: r.events.length ? r.events : undefined, receipt: r.receipt, files: r.files, eventsRaw: r.eventsRaw, receiptRaw: r.receiptRaw });
  if (r.pid) writeFileSync(join(dir, "run.pid"), JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), run_id: r.id, argv: [] }));
}

/** The hand table: key, count, tasks, usd, priced, fix, in rank order. */
const HAND = [
  ["model|a check fails", 4, 3, 1, 3, "brief_or_lesson"],
  ["harness|verify reached its time limit", 2, 1, 3, 2, "loki_bug"],
  ["environment|dirty_tracked_tree", 2, 2, null, 0, "tool_or_setup"],
  ["task|needs a decision", 1, 1, 0.1, 1, "users_task"],
  ["environment|provider usage limit", 1, 1, null, 0, "tool_or_setup"],
  ["tool|a check did not run", 1, 1, null, 0, "tool_or_setup"],
  ["unknown|no record says why", 2, 2, null, 0, "not_known"],
  ["unknown|lines no rule knows", 1, 1, null, 0, "not_known"],
];
type Group = { key: string; layer: string; cause: string; plain: string; count: number; tasks: number; cost: { usd: number | null; priced: number }; runs: string[]; subjects: { subject: string; count: number; tasks: number }[]; note: string | null; fix: string; fix_plain: string; next_step: string };
type Report = { schema: string; window: { runs_read: number; ok: number; blamed: number; skipped: Record<string, number> }; groups: Group[] };
const table = (rep: Report) => rep.groups.map((g) => [g.key, g.count, g.tasks, g.cost.usd, g.cost.priced, g.fix]);

/** Runs `loki improve` in-process in `repo` (its cwd) and returns its exit code and output. */
async function improve(argv: string[], repo: string): Promise<{ rc: number; stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  const ow = process.stdout.write.bind(process.stdout), ew = process.stderr.write.bind(process.stderr), cwd = process.cwd(), dir = process.env.LOKI_DIR;
  process.stdout.write = ((s: string | Uint8Array) => { stdout += String(s); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { stderr += String(s); return true; }) as typeof process.stderr.write;
  process.chdir(repo); delete process.env.LOKI_DIR;
  try { const rc = await cmd.runImprove(argv, repo, process.env); return { rc, stdout, stderr }; }
  finally { process.stdout.write = ow; process.stderr.write = ew; process.chdir(cwd); if (dir !== undefined) process.env.LOKI_DIR = dir; }
}

const cli = await improve(["--json"], REPO);
let CLI: Report = { schema: "", window: { runs_read: 0, ok: 0, blamed: 0, skipped: {} }, groups: [] };
try { CLI = JSON.parse(cli.stdout) as Report; } catch { /* the legs below report it */ }

// ---- B1 groups and rank
await leg("B1 loki improve --json exits 0 with the causes schema", () => { eq(cli.rc, 0, "exit"); eq(CLI.schema, "loki.improve.causes/1", "schema"); });
await leg("B1 counts, distinct tasks, cost with its priced count and the order equal the hand table", () => eq(table(CLI), HAND, "groups"));
await leg("B1 a tie on count breaks by measured cost, then by key", () => {
  const keys = CLI.groups.map((g) => g.key);
  ok(keys.indexOf("harness|verify reached its time limit") < keys.indexOf("environment|dirty_tracked_tree"), "the priced group of count 2 is not first");
  ok(keys.indexOf("task|needs a decision") < keys.indexOf("environment|provider usage limit"), "the priced group of count 1 is not first");
  ok(keys.indexOf("environment|provider usage limit") < keys.indexOf("tool|a check did not run"), "two unpriced groups of count 1 are not in key order");
});
await leg("B1 rankGroups on its own: count, then cost, then key", () => {
  const g = (key: string, count: number, usd: number | null) => ({ key, layer: "model", count, cost: { usd, priced: usd === null ? 0 : 1 } });
  const sorted = [g("b", 1, null), g("a", 1, null), g("c", 1, 5), g("d", 2, null), g("e", 1, 9)].sort(causes.rankGroups).map((x) => x.key);
  eq(sorted, ["d", "e", "c", "a", "b"], "order");
});

// ---- B2 cost
await leg("B2 a group with no priced run reads not measured and its usd is null, never 0", () => {
  const g = CLI.groups.find((x) => x.key === "environment|dirty_tracked_tree")!;
  eq(g.cost, { usd: null, priced: 0 }, "cost"); eq(causes.costText(g), "Cost: not measured.", "text");
  const t = CLI.groups.find((x) => x.key === "tool|a check did not run")!;
  eq(t.cost, { usd: null, priced: 0 }, "every cost unmetered");
});
await leg("B2 a mixed group sums its priced runs and says how many were not measured", () => {
  const g = CLI.groups.find((x) => x.key === "model|a check fails")!;
  eq(g.cost, { usd: 1, priced: 3 }, "cost"); eq(causes.costText(g), "Cost: $1.00 over 3 runs with a measured price (1 not measured).", "text");
});

// ---- B3 fix place, subjects, note
await leg("B3 each group shows the place fixPlaceOf returns, its plain sentence and a next step", () => {
  for (const g of CLI.groups) {
    eq(g.fix_plain, causes.FIX_PLAIN[g.fix], `${g.key} fix_plain`);
    eq(g.next_step, causes.nextStepOf(g.cause, g.fix), `${g.key} next_step`);
    ok(g.plain && !/[{}]/.test(g.plain), `${g.key} plain: ${g.plain}`);
  }
  eq(CLI.groups[1]!.next_step, "Run it again with more time, or report it to Loki.", "the time-limit cause names its own step");
  eq(causes.nextStepOf("the run's time or cost cap was reached", "tool_or_setup"), "Raise the run's time or cost cap (loki start --max-duration or --budget), or split the task.", "the cap cause");
});
await leg("B3 subjects with counts and task counts; a subject on 3 tasks sets the note, and the note changes no layer and no fix place", () => {
  const g = CLI.groups[0]!;
  eq(g.subjects, [{ subject: X, count: 3, tasks: 3 }, { subject: Y, count: 1, tasks: 1 }], "subjects");
  ok(g.note !== null && g.note.startsWith("The same check failed on 3 different tasks."), `note: ${g.note}`);
  eq([g.layer, g.fix], ["model", "brief_or_lesson"], "layer and fix with the note");
  ok(CLI.groups.slice(1).every((x) => x.note === null), "a note on another group");
});
/** A blamed record with a model primary on `subject`, for the pure legs. */
const rec = (id: string, t: string | null, subject: string | null, model: string | null, layer = "model", cause = "a check fails") => ({
  v: 1, run_id: id, at: `2026-12-03T00:00:${id.padStart(2, "0")}.000Z`, status: "blamed", skip: null, verdict: "FAILED", finished: true, sealed: false, run_kind: "user", task_source: "text", task_sha256: t, provider: "claude", model,
  loki_version: null, base_sha: null, head_sha: null, cost_usd: null, wall_s: null, sessions: 1, fix_rounds: 0, hold_kinds: [], findings: [], applied: [], events_sha256: null, receipt_sha256: null,
  blame: { rules_v: 1, steps: [], primary: { step: "verify", stage: "verify", seq: 1, layer, cause, subject, rule: "B07", confidence: layer === "unknown" ? null : "recorded", plain: `The check ${subject} fails with the change.`, evidence: [] } },
});
await leg("B3 a subject on 3 runs of one task sets no note; at most 5 subjects are listed", () => {
  const one = causes.causesOf([rec("01", "t1", "bun:z", "claude-sonnet-5-5"), rec("02", "t1", "bun:z", "claude-sonnet-5-5"), rec("03", "t1", "bun:z", "claude-sonnet-5-5")], { topRank: 2, hasRunLesson: () => false });
  eq([one.groups[0].count, one.groups[0].tasks, one.groups[0].note], [3, 1, null], "three runs of one task");
  const many = causes.causesOf(["a", "b", "c", "d", "e", "f"].map((s, i) => rec(String(i + 1), `t${i}`, `bun:${s}`, "claude-sonnet-5-5")), { topRank: 2, hasRunLesson: () => false });
  eq(many.groups[0].subjects.length, 5, "subjects listed");
});
await leg("B3 fix place: top model is training data, a weaker model with no lesson is the route, a label never counts as a model", () => {
  const fx = (models: (string | null)[], lesson: boolean) => causes.causesOf(models.map((m, i) => rec(String(i + 1), `t${i}`, "bun:q", m)), { topRank: 2, hasRunLesson: () => lesson }).groups[0].fix;
  eq(fx(["claude-opus-5-5", "claude-fable-5-2"], false), "training_data", "every run on the top model");
  eq(fx(["claude-sonnet-5-5"], false), "route", "weaker model, no lesson");
  eq(fx(["claude-sonnet-5-5"], true), "brief_or_lesson", "weaker model, a lesson");
  eq(fx(["claude (provider default)"], false), "route", "a label");
});

await leg("B3 over CORE's shared fixture runs: counts sum to the blamed runs, and no group sentence names one run's subject unless the cause key does", () => {
  const recs = fixtureRuns().map((r) => imp.recordOf({ run_id: r.id, events: r.events, receipt: r.receipt, applied: [], alive: !!r.alive, discarded: "discarded" in (r.files ?? {}) }));
  const rep = causes.causesOf(recs, { topRank: 2, hasRunLesson: () => false }) as Report;
  eq(rep.groups.reduce((s, g) => s + g.count, 0), rep.window.blamed, "sum of counts");
  ok(rep.groups.length >= 15, `only ${rep.groups.length} causes`);
  const byId = new Map(recs.map((r: { run_id: string }) => [r.run_id, r]));
  for (const g of rep.groups) for (const id of g.runs) {
    const s = (byId.get(id) as { blame: { primary: { subject: string | null } } }).blame.primary.subject;
    if (s && !g.cause.includes(s)) ok(!g.plain.includes(s), `${g.key}: the group sentence names ${s}: ${g.plain}`);
  }
});

await leg("B3 a group lists every run it counts, more than 20 included", () => {
  const rep = causes.causesOf(Array.from({ length: 25 }, (_, i) => rec(String(i + 1), `t${i}`, "bun:q", null)), { topRank: 2, hasRunLesson: () => false }) as Report;
  eq([rep.groups[0]!.count, rep.groups[0]!.runs.length], [25, 25], "count and ids");
});
await leg("B3 runs older than the window are counted apart and said", async () => {
  process.env.LOKI_IMPROVE_WINDOW = "5";
  try {
    const j = JSON.parse((await improve(["--json"], REPO)).stdout) as Report & { window: { older_not_read?: number } };
    eq([j.window.runs_read, j.window.older_not_read], [5, 16], "read and older");
    const s = JSON.parse((await improve(["--json", "--since", "2026-01-01"], REPO)).stdout) as Report & { window: { older_not_read?: number } };
    eq([s.window.runs_read, s.window.older_not_read], [5, 16], "a period that fills the window says what was left out");
    ok(/16 runs older than the newest 5 were not read/.test((await improve([], REPO)).stdout), "the plain text does not say so");
  } finally { delete process.env.LOKI_IMPROVE_WINDOW; }
});

// ---- B4 scope
await leg("B4 skipped runs are in no group, and the group counts sum to the blamed runs", () => {
  eq(CLI.window, { runs_read: 21, ok: 1, blamed: 14, skipped: { no_event_log: 1, running: 1, cancelled: 1, refused: 1, discarded: 1, unreadable: 1 } }, "window");
  eq(CLI.groups.reduce((s, g) => s + g.count, 0), CLI.window.blamed, "sum of counts");
  const inGroups = new Set(CLI.groups.flatMap((g) => g.runs));
  eq(SKIPPED.filter((id) => inGroups.has(id)), [], "skipped runs in a group");
});
await leg("B4 the unknown groups are last and never merged into another", () => {
  const layers = CLI.groups.map((g) => g.layer), firstUnknown = layers.indexOf("unknown");
  ok(firstUnknown > 0 && layers.slice(firstUnknown).every((l) => l === "unknown"), `layers: ${layers.join(" ")}`);
  ok(CLI.groups.filter((g) => g.layer === "unknown").every((g) => g.plain.startsWith("Loki's records do not say why")), "unknown plain");
  eq(CLI.groups.filter((g) => g.layer === "unknown").reduce((s, g) => s + g.count, 0), 3, "unknown runs");
});

// ---- B6 broken input, plain text
await leg("B6 a corrupt events file and a corrupt receipt among good runs: exit 0, the rest reported", () => {
  ok(CLI.groups.find((g) => g.key === "environment|dirty_tracked_tree")?.count === 2, "the run with a corrupt receipt is blamed from its events");
  eq(CLI.window.skipped.unreadable, 1, "the corrupt events file is skipped as unreadable");
});
await leg("B6 the plain text: sentences first, no rule id, layer key or brace; --detail adds them; the last line names loki improve loop", async () => {
  const plain = await improve([], REPO), detail = await improve(["causes", "--detail"], REPO);
  eq([plain.rc, detail.rc], [0, 0], "exit");
  ok(plain.stdout.startsWith("Why runs here end below VERIFIED: 21 runs read, 14 below VERIFIED"), `head: ${plain.stdout.split("\n")[0]}`);
  ok(!/\bB\d\d\b|\blayer\b|[{}]|model\|/.test(plain.stdout), "a rule id, layer key or brace in the plain text");
  ok(/not measured/.test(plain.stdout) && /Where it is fixed: /.test(plain.stdout) && /Next: /.test(plain.stdout), "cost, fix place or next step missing");
  ok(/loki improve loop$/.test(plain.stdout.trimEnd()), "the last line does not name loki improve loop");
  const blocks = plain.stdout.split(/\n(?=\d+\. )/).slice(1);
  eq(blocks.length, CLI.groups.length, "one block per group");
  CLI.groups.forEach((g, i) => { ok(blocks[i]!.includes(`Where it is fixed: ${g.fix_plain}.`) && blocks[i]!.includes(`Next: ${g.next_step}`), `block ${i + 1} does not print its own fix place and next step`); });
  ok(/layer model, cause "a check fails", rules B07/.test(detail.stdout), "detail lacks the layer or rule");
  CLI.groups.forEach((g, i) => ok(blocks[i]!.includes(`Runs: ${g.runs.join(" ")}\n`), `block ${i + 1} does not list the run ids behind its count`));
  ok(!/dirty_tracked_tree|Most often: (verify|implement)\b/.test(plain.stdout), "a stop code or a stage name in the plain text");
  ok(plain.stdout.includes(`Most often: ${X} (3 runs, 3 tasks)`), "the check names of a check cause are missing from the plain text");
  ok(/subjects: dirty_tracked_tree \(2 runs, 2 tasks\)/.test(detail.stdout), "--detail lacks the stop-code subject");
});
await leg("B6 usage errors exit 2; --since in the future reads no runs and exits 0", async () => {
  eq((await improve(["--bogus"], REPO)).rc, 2, "unknown flag");
  eq((await improve(["--since", "yesterday"], REPO)).rc, 2, "bad --since");
  const f = await improve(["--json", "--since", "2030-01-01"], REPO);
  eq(f.rc, 0, "exit"); eq((JSON.parse(f.stdout) as Report).groups.length, 0, "groups after 2030");
  // a repository whose runs all started before --since is not a repository with no runs
  const dated = join(TMP, "dated-repo"), did = runIdOf(99, "tr99"), db = new RunBuilder(did, { start: "2026-12-02T00:00:00.000Z" });
  db.started().intake(task(1)).stage("implement").verify([failing(X)], introduced(X)).completed("FAILED");
  writeRun(join(dated, ".loki", "runs"), did, { events: db.events });
  ok(/Why runs here end below VERIFIED: 1 run read, 1 below VERIFIED/.test((await improve([], dated)).stdout), "the dated repository reads its one run");
  const t = await improve(["--since", "2030-01-01"], dated);
  eq(t.rc, 0, "plain exit"); ok(/^No run here started after 2030-01-01/.test(t.stdout) && !/No runs in this repository yet/.test(t.stdout), `a window --since emptied reads as an empty repository: ${t.stdout}`);
  const empty = join(TMP, "empty-repo"); mkdirSync(empty, { recursive: true });
  const e = await improve([], empty); eq(e.rc, 0, "no runs exit"); ok(/^No runs in this repository yet\./.test(e.stdout), e.stdout);
});
await leg("B6 improve_causes.ts makes no network call and starts no process", () => {
  const text = readFileSync(src("metrics/improve_causes.ts"), "utf8");
  ok(!/fetch\(|\bspawn|child_process|Bun\.spawn|node:net|node:http/.test(text), "a network or process call");
});

// ---- the dashboard no longer asks for causes on their own: its page is Montrics
const { app, close } = createApp({ dbPath: ":memory:" });
await leg("GET /v1/improve/causes answers 404", async () => eq((await app.request("/v1/improve/causes")).status, 404, "status"));
close();

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
