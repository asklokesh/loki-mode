import "../home-guard.ts";
// Driver for the loki improve LOOP checks (C1 to C18), run by tests/min/learn-from-runs.sh. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no driver owns the improvement loop. No model, no network; every repository is written under the temp dir given, and HOME must be
// a throwaway directory under it (tests/min/lib.sh sets one). Usage: bun loop.ts <temp dir>
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, RunBuilder, runIdOf, writeRun, type Ev } from "./runs.ts";

const TMP = process.argv[2]!;
if (!TMP || !homedir().startsWith(TMP.replace(/\/+$/, "").replace(/\/[^/]+$/, ""))) { console.log(`FAIL setup: HOME ${homedir()} is not a throwaway directory beside ${TMP}`); process.exit(0); }
if (existsSync(TMP) && readdirSync(TMP).length) { console.log(`FAIL setup: ${TMP} is not empty; the legs need a fresh directory`); process.exit(0); }
const src = (p: string) => join(ROOT, "loki-ts/src", p);
const loop = await import(src("metrics/improve_loop.ts"));
const imp = await import(src("metrics/improve.ts"));
const pl = await import(src("util/pr_lessons.ts"));
const data = await import(src("metrics/improve_data.ts"));
const { blameKey } = await import(src("metrics/blame.ts"));
const { redactSecrets } = await import(src("util/redact.ts"));
const { cardDir } = await import(src("e10ext/repomemory.ts"));
for (const k of ["LOKI_PR_LESSONS", "LOKI_WORKED_EXAMPLE", "LOKI_NO_PR_LESSONS", "LOKI_IMPROVE_LOOP", "LOKI_RUN_LESSONS", "LOKI_DIR", "LOKI_IMPROVE_MIN_OBSERVE", "LOKI_IMPROVE_MIN_TRIAL", "LOKI_IMPROVE_MAX_OPEN", "LOKI_IMPROVE_WINDOW", "LOKI_E10_STAGE"]) delete process.env[k];

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

// ---- clock, counters and run builders
const T0 = Date.parse("2026-11-01T00:00:00Z");
let N = 0, clock = T0;
const hour = (n: number): string => new Date(T0 + n * 3600_000).toISOString();
loop.loopIo.now = () => new Date(clock);
let outcomes = new Map<string, unknown>(); // what became of the runs' pull requests, by run id (the repository record's outcomes.jsonl, stubbed)
loop.loopIo.outcomes = () => outcomes;
const tick = (): void => { clock = T0 + (N + 0.5) * 3600_000; }; // "now" is after every run written so far
const io0 = { ...loop.loopIo };
let reads: { exists: string[]; read: string[]; runs: string[] } = { exists: [], read: [], runs: [] };
loop.loopIo.exists = (p: string) => { reads.exists.push(p); return io0.exists(p); };
loop.loopIo.read = (p: string) => { reads.read.push(p); return io0.read(p); };
loop.loopIo.readRun = (d: string, id: string) => { reads.runs.push(id); return io0.readRun(d, id); };
const counting = (): void => { reads = { exists: [], read: [], runs: [] }; };
const taskOf = (i: number | string): string => createHash("sha256").update(`loop task ${i}`).digest("hex");
const lessonId = (check: string): string => `run-${createHash("sha256").update(`check-failed\0${check}`).digest("hex").slice(0, 12)}`;
type Applied = { id: string; kind?: string; mode: string };
interface RunO { task: number | string; checks?: string[]; err?: string; applied?: Applied[]; run_kind?: string; model?: string; verified?: boolean; notRun?: string; cascade?: boolean }
const runsDir = (repo: string): string => join(repo, ".loki", "runs");
/** One finished run folder, started one hour after the previous run. Returns its id. */
function addRun(repo: string, o: RunO): string {
  N += 1;
  const id = runIdOf(N, "lp00"), b = new RunBuilder(id, { start: hour(N), ...(o.run_kind ? { run_kind: o.run_kind } : {}), model: o.model ?? "claude-sonnet-5-5" });
  b.started().intake(taskOf(o.task)).stage("implement", o.cascade ? { cascade: true } : {});
  if (o.verified) { b.verify([{ name: "bun:calc.test.ts", result: "pass" }]).completed("VERIFIED"); }
  else if (o.notRun) { b.verify([{ name: o.notRun, result: "not_run", reason: "no tests executed" }]).completed("NOT_PROVEN"); }
  else { const cs = o.checks ?? ["bun:calc.test.ts"]; b.verify(cs.map((name) => ({ name, result: "fail", first_error: o.err ?? "expected 12, got 7" })), { introduced_checks: cs }).completed("FAILED"); }
  const files = o.applied ? { "lessons-injected.json": JSON.stringify({ ids: [], run_ids: [], bytes: 0, run_bytes: 0, worked: null, improve: o.applied }) + "\n" } : undefined;
  writeRun(runsDir(repo), id, { events: b.events, ...(files ? { files } : {}) });
  return id;
}
let R = 0;
const newRepo = (name: string): string => { const repo = join(TMP, `${name}-${++R}`); mkdirSync(runsDir(repo), { recursive: true }); return repo; };
const ledger = (repo: string) => JSON.parse(readFileSync(loop.ledgerPath(repo), "utf8"));
const cand = (repo: string, id: string) => ledger(repo).candidates.find((c: { id: string }) => c.id === id);
const step = (repo: string, env: Record<string, string> = {}, o: Record<string, unknown> = { wait: true }) => loop.stepLoop(repo, { ...process.env, ...env }, o);
const history = (repo: string) => (existsSync(loop.historyPath(repo)) ? readFileSync(loop.historyPath(repo), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)) : []);

/** Runs `loki improve loop ...` in `repo` (runLoop reads the working directory and the process environment). */
async function cli(repo: string, argv: string[], env: Record<string, string> = {}): Promise<{ rc: number; stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  const ow = process.stdout.write.bind(process.stdout), ew = process.stderr.write.bind(process.stderr), cwd = process.cwd(), saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  process.stdout.write = ((s: string | Uint8Array) => { stdout += String(s); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string | Uint8Array) => { stderr += String(s); return true; }) as typeof process.stderr.write;
  try { process.chdir(repo); const rc = await loop.runLoop(argv); return { rc, stdout, stderr }; }
  finally { process.stdout.write = ow; process.stderr.write = ew; process.chdir(cwd); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const brief = (repo: string, name: string, task = "add multiply to calc.ts") => { const rd = join(runsDir(repo), name); mkdirSync(rd, { recursive: true }); const text = pl.lessonsForBrief(repo, name, task, ["calc.ts"], rd); return { text, rec: JSON.parse(readFileSync(join(rd, "lessons-injected.json"), "utf8")) }; };
/** Seeds the lesson store the way a run end does (learnFromRun), with the loop off so the step does nothing. */
function seedLesson(repo: string, check: string, err = "expected 12, got 7", task = "add multiply to calc.ts"): void {
  const e = (type: string, stage: string | null, data: Record<string, unknown>) => ({ type, stage, data });
  process.env.LOKI_IMPROVE_LOOP = "off";
  try { pl.learnFromRun(repo, `seed-${createHash("sha256").update(check + task).digest("hex").slice(0, 8)}`, [e("stage.completed", "intake", { task }), e("stage.completed", "verify", { checks: [{ name: check, result: "fail", first_error: err }], changed_files: ["calc.ts"] })], "FAILED"); }
  finally { delete process.env.LOKI_IMPROVE_LOOP; }
}
const CHECK = "bun:calc.test.ts", TARGET = lessonId(CHECK);
const OBS = (mode = "observe", id = TARGET): Applied[] => [{ id, kind: "lesson", mode }];
/** Drives one lesson candidate to ready: two source runs on two tasks, then three later runs its brief matched (observe), two of them failing the same check. */
function toReady(repo: string, env: Record<string, string> = {}, thirdVerified = true): string {
  addRun(repo, { task: `${repo}-s1` }); addRun(repo, { task: `${repo}-s2` }); tick();
  step(repo, env);
  const c = ledger(repo).candidates.find((x: { kind: string }) => x.kind === "lesson");
  if (!c) throw new Error("no lesson candidate from two runs on two tasks");
  addRun(repo, { task: `${repo}-o1`, applied: OBS() }); addRun(repo, { task: `${repo}-o2`, applied: OBS() }); addRun(repo, thirdVerified ? { task: `${repo}-o3`, verified: true, applied: OBS() } : { task: `${repo}-o3`, checks: ["bun:other.test.ts"], applied: OBS() });
  step(repo, env);
  return c.id;
}
async function toTrial(repo: string, thirdVerified = true): Promise<string> {
  const id = toReady(repo, {}, thirdVerified);
  const r = await cli(repo, ["promote", id]);
  if (r.rc !== 0) throw new Error(`promote: ${r.rc} ${r.stderr}`);
  return id;
}

// ---- C1 propose
await leg("C1 two blamed runs on two tasks with one target create one candidate", () => {
  const repo = newRepo("c1a"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const cs = ledger(repo).candidates;
  eq(cs.length, 1, "candidates"); eq([cs[0].kind, cs[0].target, cs[0].state, cs[0].advise_only], ["lesson", TARGET, "observe", false], "the candidate");
});
await leg("C1 the same task five times creates none", () => {
  const repo = newRepo("c1b"); for (let i = 0; i < 5; i++) addRun(repo, { task: "same" }); tick(); step(repo);
  eq(ledger(repo).candidates.length, 0, "candidates");
});
await leg("C1 two runs with the same cause and different subjects create none; the same subject on two tasks creates one setup fact", () => {
  const a = newRepo("c1c"); addRun(a, { task: 1, notRun: "bun:a.test.ts" }); addRun(a, { task: 2, notRun: "bun:b.test.ts" }); tick(); step(a);
  eq(ledger(a).candidates.length, 0, "different subjects");
  const b = newRepo("c1c"); addRun(b, { task: 1, notRun: "bun:a.test.ts" }); addRun(b, { task: 2, notRun: "bun:a.test.ts" }); tick(); step(b);
  eq(ledger(b).candidates.map((c: { kind: string }) => c.kind), ["setup_fact"], "same subject");
});
await leg("C1 ten lesson ids with the same source runs are one candidate with nine in also", () => {
  const repo = newRepo("c1d"), checks = Array.from({ length: 10 }, (_, i) => `bun:t${i}.test.ts`);
  addRun(repo, { task: 1, checks }); addRun(repo, { task: 2, checks }); tick(); step(repo);
  const cs = ledger(repo).candidates;
  eq(cs.length, 1, "candidates"); eq(cs[0].also.length, 9, "also"); eq([cs[0].target, ...cs[0].also].sort(), checks.map(lessonId).sort(), "ids");
});
await leg("C1 eight qualifying targets: five open, three wait", async () => {
  const repo = newRepo("c1e");
  for (let k = 0; k < 8; k++) { addRun(repo, { task: `e${k}a`, checks: [`bun:q${k}.test.ts`] }); addRun(repo, { task: `e${k}b`, checks: [`bun:q${k}.test.ts`] }); }
  tick(); step(repo);
  const l = ledger(repo);
  eq(l.candidates.length, 5, "open"); eq(l.waiting, 3, "waiting");
  const r = await cli(repo, []);
  ok(/3 more causes qualify and wait/.test(r.stdout), `the text says three wait: ${r.stdout}`);
});
await leg("C1 an eval run and a run marked wrong are in no source and no count; a candidate left with one source run is retired", () => {
  const repo = newRepo("c1f");
  const a = addRun(repo, { task: 1 }); addRun(repo, { task: 2, run_kind: "eval" }); tick(); step(repo);
  eq(ledger(repo).candidates.length, 0, "an eval run taught a candidate");
  const c3 = addRun(repo, { task: 3 }); tick(); step(repo);
  const c = ledger(repo).candidates[0];
  eq(c?.source_runs, [a, c3], "sources");
  // a later run that is marked wrong is in no count
  const later = addRun(repo, { task: 4, applied: OBS() }), later2 = addRun(repo, { task: 5, applied: OBS() });
  const key = (id: string) => blameKey(imp.recordOf(imp.readRunDir(runsDir(repo), id)).blame);
  mkdirSync(imp.improveDir(repo), { recursive: true });
  writeFileSync(imp.marksPath(repo), JSON.stringify({ v: 1, at: hour(N), run_id: later, target: "blame", key: key(later), mark: "wrong", rules_v: 1, layer: "model", note: null }) + "\n");
  step(repo);
  eq(cand(repo, c.id).observe.runs, [later2], "observe tally runs");
  // a source marked wrong: one source left, retired
  writeFileSync(imp.marksPath(repo), JSON.stringify({ v: 1, at: hour(N), run_id: a, target: "blame", key: key(a), mark: "wrong", rules_v: 1, layer: "model", note: null }) + "\n", { flag: "a" });
  step(repo);
  const after = cand(repo, c.id);
  eq(after.state, "retired", "state"); ok(/marked wrong/.test(after.reason), `reason: ${after.reason}`);
  eq(cand(repo, c.id).observe.runs, [later2], "the earlier wrong mark still holds");
});

await leg("C1 a run whose blame is marked wrong before the first step teaches no candidate", () => {
  const repo = newRepo("c1g"), a = addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick();
  const key = blameKey(imp.recordOf(imp.readRunDir(runsDir(repo), a)).blame);
  mkdirSync(imp.improveDir(repo), { recursive: true });
  writeFileSync(imp.marksPath(repo), JSON.stringify({ v: 1, at: hour(N), run_id: a, target: "blame", key, mark: "wrong", rules_v: 1, layer: "model", note: null }) + "\n");
  step(repo);
  eq(ledger(repo).candidates.length, 0, "candidates");
});

await leg("C1 a blame marked wrong with loki improve mark (the DATA writer) is the mark the loop reads: that run teaches no candidate", () => {
  const repo = newRepo("c1h"), a = addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick();
  const r = data.markIn(repo, [a, "blame", "wrong"]);
  eq(r.code, 0, `mark exit (stderr: ${r.stderr})`); ok(/left out of the loop/.test(r.stdout), `mark text: ${r.stdout}`);
  step(repo);
  eq(ledger(repo).candidates.length, 0, "candidates");
});

// ---- C2 count and promote
await leg("C2 observe moves to ready at reach 3 with the target back in 2", () => {
  const repo = newRepo("c2a"), id = toReady(repo), c = cand(repo, id);
  eq([c.state, c.observe.n, c.observe.recurred, c.observe.verified], ["ready", 3, 2, 1], "state and tally");
});
await leg("C2 reach under 3 after 10 later runs: retired", () => {
  const repo = newRepo("c2b"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const id = ledger(repo).candidates[0].id;
  for (let i = 0; i < 9; i++) addRun(repo, { task: `l${i}`, verified: i % 2 === 0 });
  addRun(repo, { task: "reach1", applied: OBS() });
  step(repo);
  const c = cand(repo, id);
  eq([c.state, c.later, c.observe.n], ["retired", 10, 1], "state, later runs, reach"); ok(/reached only 1 of 10/.test(c.reason), `reason: ${c.reason}`);
});
await leg("C2 runs blamed on another layer are in no count", () => {
  const repo = newRepo("c2c"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const id = ledger(repo).candidates[0].id;
  addRun(repo, { task: 3, notRun: "bun:calc.test.ts", applied: OBS() }); addRun(repo, { task: 4, cascade: true, applied: OBS() });
  step(repo);
  const c = cand(repo, id);
  eq([c.later, c.observe.n], [0, 0], "tool and routing runs counted");
});
await leg("C2 a later run failing a different check in the same cause group does not count as came back", () => {
  const repo = newRepo("c2d"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const id = ledger(repo).candidates[0].id;
  addRun(repo, { task: 3, checks: ["bun:other.test.ts"], applied: OBS() });
  step(repo);
  const c = cand(repo, id);
  eq([c.observe.n, c.observe.recurred], [1, 0], "reach and came back");
});

// ---- C2b step cost
await leg("C2b with no loop.json, a brief opens nothing but one existence test; a run end writes the ledger; with the loop off it reads and writes nothing", () => {
  const repo = newRepo("c2b0"); seedLesson(repo, CHECK);
  const id = addRun(repo, { task: 1 });
  counting();
  mkdirSync(join(runsDir(repo), "brief-run"), { recursive: true });
  pl.lessonsForBrief(repo, "brief-run", "add multiply to calc.ts", ["calc.ts"], join(runsDir(repo), "brief-run"));
  eq([reads.exists.length, reads.read.length, reads.runs.length], [1, 0, 0], "brief reads");
  ok(reads.exists[0] === loop.ledgerPath(repo), "the one test is loop.json");
  const events = imp.readRunDir(runsDir(repo), id).events;
  process.env.LOKI_IMPROVE_LOOP = "off";
  try {
    counting(); pl.learnFromRun(repo, id, events, "FAILED");
    eq([reads.exists.length, reads.read.length, reads.runs.length], [0, 0, 0], "run end reads with the loop off");
    ok(!existsSync(loop.ledgerPath(repo)), "a ledger was written with the loop off");
  } finally { delete process.env.LOKI_IMPROVE_LOOP; }
  pl.learnFromRun(repo, id, events, "FAILED");
  ok(existsSync(loop.ledgerPath(repo)), "the run end made no ledger");
});
await leg("C2b after loki improve loop: a run end opens the new run's files only, and at most 5 folders however many are new", async () => {
  const repo = newRepo("c2b1"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick();
  eq((await cli(repo, [])).rc, 0, "loki improve loop");
  const one = addRun(repo, { task: 3 });
  counting(); loop.stepLoop(repo, process.env, { wait: false });
  eq(reads.runs, [one], "one new run");
  const seven = Array.from({ length: 7 }, (_, i) => addRun(repo, { task: `n${i}` }));
  counting(); loop.stepLoop(repo, process.env, { wait: false });
  eq(reads.runs, seven.slice(0, 5), "the five oldest new runs");
  counting(); loop.stepLoop(repo, process.env, { wait: false });
  eq(reads.runs, seven.slice(5), "the next step catches up");
});
await leg("C2b a held lock: the run-end step returns at once and changes nothing", () => {
  const repo = newRepo("c2b2"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  addRun(repo, { task: 3 });
  const before = readFileSync(loop.ledgerPath(repo), "utf8"), lock = `${loop.ledgerPath(repo)}.lock`;
  writeFileSync(lock, `${process.pid}\n`);
  try {
    counting(); const t = Date.now(), r = loop.stepLoop(repo, process.env, { wait: false }), ms = Date.now() - t;
    eq(r, null, "result"); ok(ms < 1000, `took ${ms} ms`); eq(reads.runs.length, 0, "run folders read");
    eq(readFileSync(loop.ledgerPath(repo), "utf8"), before, "ledger bytes");
  } finally { rmSync(lock, { force: true }); }
});
await leg("C2b mode off: the step opens nothing", () => {
  const repo = newRepo("c2b3"); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  addRun(repo, { task: 3 });
  counting(); const r = loop.stepLoop(repo, { ...process.env, LOKI_IMPROVE_LOOP: "off" }, { wait: false });
  eq([r, reads.exists.length, reads.read.length, reads.runs.length], [null, 0, 0, 0], "result and reads");
});

// ---- C3 modes
await leg("C3 observe: ready does not move by itself; promote moves it to trial; a second promote while one is in trial exits 2", async () => {
  const repo = newRepo("c3a"), id = toReady(repo);
  addRun(repo, { task: "x1" }); step(repo);
  eq(cand(repo, id).state, "ready", "moved by itself in observe");
  // a second ready candidate on another check
  addRun(repo, { task: "y1", checks: ["bun:y.test.ts"] }); addRun(repo, { task: "y2", checks: ["bun:y.test.ts"] }); tick(); step(repo);
  const y = ledger(repo).candidates.find((c: { target: string }) => c.target === lessonId("bun:y.test.ts"));
  for (const t of ["y3", "y4", "y5"]) addRun(repo, { task: t, checks: ["bun:y.test.ts"], applied: OBS("observe", y.target) });
  step(repo);
  eq(cand(repo, y.id).state, "ready", "second candidate ready");
  const p1 = await cli(repo, ["promote", id]);
  eq([p1.rc, cand(repo, id).state], [0, "trial"], "promote");
  const p2 = await cli(repo, ["promote", y.id]);
  eq([p2.rc, cand(repo, y.id).state], [2, "ready"], "second promote"); ok(p2.stderr.includes(id), `names the one on trial: ${p2.stderr}`);
});
await leg("C3 enforce: the oldest ready one moves by itself, one at a time", () => {
  const repo = newRepo("c3b"), first = toReady(repo);
  addRun(repo, { task: "y1", checks: ["bun:y.test.ts"] }); addRun(repo, { task: "y2", checks: ["bun:y.test.ts"] }); tick(); step(repo);
  const y = ledger(repo).candidates.find((c: { target: string }) => c.target === lessonId("bun:y.test.ts"));
  for (const t of ["y3", "y4", "y5"]) addRun(repo, { task: t, checks: ["bun:y.test.ts"], applied: OBS("observe", y.target) });
  step(repo);
  eq([cand(repo, first).state, cand(repo, y.id).state], ["ready", "ready"], "both ready in observe");
  step(repo, { LOKI_IMPROVE_LOOP: "enforce" });
  eq([cand(repo, first).state, cand(repo, y.id).state], ["trial", "ready"], "after one enforce step");
  step(repo, { LOKI_IMPROVE_LOOP: "enforce" });
  eq(ledger(repo).candidates.filter((c: { state: string }) => c.state === "trial").length, 1, "one in trial");
  eq(history(repo).filter((h: { to: string; by: string; mode: string }) => h.to === "trial")[0]?.by, "loop", "moved by the loop");
});
await leg("C3 off: the ledger bytes do not change, nothing is applied even for a kept candidate, no improve field is written", async () => {
  const repo = newRepo("c3c"); seedLesson(repo, CHECK);
  const id = await toTrial(repo);
  for (let i = 0; i < 5; i++) addRun(repo, { task: `k${i}`, verified: i < 3, checks: i === 4 ? [CHECK] : undefined, applied: OBS("applied") });
  step(repo);
  eq(cand(repo, id).state, "kept", "set up a kept candidate");
  const before = readFileSync(loop.ledgerPath(repo), "utf8");
  addRun(repo, { task: "off1" });
  const r = loop.stepLoop(repo, { ...process.env, LOKI_IMPROVE_LOOP: "off" }, { wait: true });
  eq([r, readFileSync(loop.ledgerPath(repo), "utf8") === before], [null, true], "step with off");
  process.env.LOKI_IMPROVE_LOOP = "off";
  try {
    const rd = join(runsDir(repo), "off-brief"); mkdirSync(rd, { recursive: true });
    const text = pl.lessonsForBrief(repo, "off-brief", "add multiply to calc.ts", ["calc.ts"], rd);
    const rec = JSON.parse(readFileSync(join(rd, "lessons-injected.json"), "utf8"));
    eq([text, "improve" in rec, readFileSync(loop.ledgerPath(repo), "utf8") === before], ["", false, true], "brief with off");
  } finally { delete process.env.LOKI_IMPROVE_LOOP; }
});

await leg("C3 the one switch: loki improve loop off stops a kept lesson and every step; observe brings it back", async () => {
  const repo = newRepo("c3d"); seedLesson(repo, CHECK);
  const id = await toTrial(repo);
  for (let i = 0; i < 5; i++) addRun(repo, { task: `ks${i}`, verified: i < 3, checks: i === 4 ? [CHECK] : undefined, applied: OBS("applied") });
  step(repo);
  eq(cand(repo, id).state, "kept", "set up a kept candidate");
  ok(!process.env.LOKI_IMPROVE_LOOP, "LOKI_IMPROVE_LOOP is unset for this leg");
  try {
    const off = await cli(repo, ["off"]);
    eq([off.rc, JSON.parse(readFileSync(imp.switchPath(), "utf8")).mode], [0, "off"], "switch written");
    const before = readFileSync(loop.ledgerPath(repo), "utf8");
    addRun(repo, { task: "sw1" });
    eq([loop.stepLoop(repo, process.env, { wait: false }), readFileSync(loop.ledgerPath(repo), "utf8") === before], [null, true], "run-end step with the switch off");
    const b = brief(repo, "c3d-off");
    eq([b.text, "improve" in b.rec], ["", false], "brief with the switch off");
    eq((await cli(repo, ["observe"])).rc, 0, "switch back to observe");
    const b2 = brief(repo, "c3d-on");
    eq(b2.rec.improve, [{ id: TARGET, kind: "lesson", mode: "applied" }], "applied again");
  } finally { rmSync(imp.switchPath(), { force: true }); }
});
await leg("C plain first: the default loop text has no brace, layer key or rule id; --json parses with its schema", async () => {
  const repo = newRepo("cpf"); seedLesson(repo, CHECK); toReady(repo); addRun(repo, { task: 1, notRun: "bun:a.test.ts" }); addRun(repo, { task: 2, notRun: "bun:a.test.ts" }); tick();
  const r = await cli(repo, []), j = await cli(repo, ["--json"]);
  ok(r.rc === 0 && !/[{}]/.test(r.stdout) && !/\b(layer|B\d\d|setup_fact|route_raise|brief_or_lesson)\b/.test(r.stdout), `plain text: ${r.stdout}`);
  const parsed = JSON.parse(j.stdout);
  eq([parsed.schema, Array.isArray(parsed.ledger.candidates)], ["loki.improve.loop/1", true], "json");
});
await leg("C a run folder that cannot be read is kept as skipped and never read again", () => {
  const repo = newRepo("cunr"); addRun(repo, { task: 1 }); tick(); step(repo);
  const bad = addRun(repo, { task: 2 });
  const rr = loop.loopIo.readRun; loop.loopIo.readRun = (d: string, id: string) => { reads.runs.push(id); if (id === bad) throw new Error("planted"); return rr(d, id); };
  try {
    counting(); loop.stepLoop(repo, process.env, { wait: false }); eq(reads.runs, [bad], "first step");
    counting(); loop.stepLoop(repo, process.env, { wait: false }); eq(reads.runs, [], "second step");
  } finally { loop.loopIo.readRun = rr; }
  eq(ledger(repo).recent.find((x: { run_id: string }) => x.run_id === bad)?.status, "skipped", "kept as skipped");
});

// ---- C4 keep and roll back
async function trialWith(repo: string, backs: boolean[], verified: boolean[], env: Record<string, string> = {}, thirdVerified = true): Promise<string> {
  const id = await toTrial(repo, thirdVerified);
  backs.forEach((b, i) => addRun(repo, { task: `t${N}-${i}`, verified: !b && verified[i], checks: b ? [CHECK] : verified[i] ? undefined : ["bun:other.test.ts"], applied: OBS("applied") }));
  step(repo, env);
  return id;
}
await leg("C4 five applied runs, came back less often and VERIFIED not lower: kept", async () => {
  const repo = newRepo("c4a"), id = await trialWith(repo, [true, false, false, false, false], [false, true, true, false, false]);
  const c = cand(repo, id);
  eq([c.state, c.trial.n, c.trial.recurred, c.trial.verified], ["kept", 5, 1, 2], "kept with the tally");
});
for (const mode of ["observe", "enforce"]) {
  await leg(`C4 came back as often, VERIFIED not lower: rolled back (${mode})`, async () => {
    // observed: back in 2 of 3, VERIFIED 0 of 3. With it: back in 4 of 5, VERIFIED 0 of 5. Not lower, and not less often either.
    const repo = newRepo("c4b"), id = await trialWith(repo, [true, true, true, true, false], [false, false, false, false, false], { LOKI_IMPROVE_LOOP: mode }, false);
    const c = cand(repo, id);
    eq([c.observe.recurred, c.observe.n, c.observe.verified, c.trial.recurred, c.trial.n, c.trial.verified], [2, 3, 0, 4, 5, 0], "tallies");
    eq(c.state, "rolled_back", "state");
  });
}
await leg("C4 came back less often but fewer runs VERIFIED: rolled back", async () => {
  const repo = newRepo("c4c"), id = await trialWith(repo, [false, false, false, false, false], [false, false, false, false, false]);
  eq(cand(repo, id).state, "rolled_back", "state");
});
await leg("C4 a kept candidate that regresses on its newest five applied runs is rolled back", async () => {
  const repo = newRepo("c4d"), id = await trialWith(repo, [true, false, false, false, false], [false, true, true, false, false]);
  eq(cand(repo, id).state, "kept", "kept first");
  for (let i = 0; i < 5; i++) addRun(repo, { task: `r${i}`, applied: OBS("applied") });
  step(repo);
  const c = cand(repo, id);
  eq(c.state, "rolled_back", "state"); ok(/newest 5/.test(c.reason), `reason: ${c.reason}`);
});
await leg("C4 a lesson the store demoted is rolled back at the next step", async () => {
  const repo = newRepo("c4e"); seedLesson(repo, CHECK);
  const id = await toTrial(repo), p = pl.lessonsPath(repo), j = JSON.parse(readFileSync(p, "utf8"));
  for (const l of j.lessons) if (l.id === TARGET) l.uses = [{ run_id: "u1", verdict: "FAILED", at: hour(N), recurred: true }, { run_id: "u2", verdict: "FAILED", at: hour(N), recurred: true }];
  writeFileSync(p, JSON.stringify(j));
  step(repo);
  const c = cand(repo, id);
  eq(c.state, "rolled_back", "state"); ok(/stopped using this lesson/.test(c.reason), `reason: ${c.reason}`);
});

// ---- C4b what the text claims
await leg("C4b the kept text holds both counts and 'it did not get worse', and never says fixed, caused, improved or because", async () => {
  const repo = newRepo("c4f"); seedLesson(repo, CHECK);
  await trialWith(repo, [true, false, false, false, false], [false, true, true, false, false]);
  const r = await cli(repo, []), d = await cli(repo, ["--detail"]);
  ok(r.stdout.includes("came back in 2 of 3") && r.stdout.includes("came back in 1 of 5"), `both counts: ${r.stdout}`);
  ok(r.stdout.includes("it did not get worse"), "the words 'it did not get worse'");
  for (const t of [r.stdout, d.stdout]) ok(!/\b(fixed|caused|improved|because)\b/i.test(t), `a forbidden word: ${t.match(/\b(fixed|caused|improved|because)\b/i)?.[0]}`);
});

// ---- C5 the brief
const lessonLines = (t: string): string[] => t.split("\n").filter((x) => x.startsWith("- "));
const memoryBrief = (repo: string, env: Record<string, string | undefined> = {}): string => {
  const e: Record<string, string> = {}; for (const [k, v] of Object.entries({ ...process.env, LOKI_CONTROL: "0", ...env })) if (v !== undefined) e[k] = v;
  const r = spawnSync("bun", [join(ROOT, "loki-ts/src/cli.ts"), "memory", "brief", "--task", "add multiply to calc.ts"], { cwd: repo, env: e, encoding: "utf8", timeout: 60_000 });
  return `${r.stdout ?? ""}`;
};
await leg("C5 a candidate on trial: the brief and loki memory brief show that one lesson line and no other; after rollback it is gone", async () => {
  const repo = newRepo("c5a"); seedLesson(repo, CHECK); seedLesson(repo, "bun:calc2.test.ts", "off by one");
  const id = await toTrial(repo), line = pl.runLessonLine({ ...pl.loadLessons(repo).find((l: { id: string }) => l.id === TARGET), hit: ["calc.ts"] }).trim();
  const b = brief(repo, "c5-trial");
  eq(lessonLines(b.text), [line], "brief lesson lines"); eq(b.rec.improve, [{ id: TARGET, kind: "lesson", mode: "applied" }], "applied record");
  ok(pl.loadLessons(repo).find((l: { id: string }) => l.id === TARGET).uses.some((u: { run_id: string }) => u.run_id === "c5-trial"), "recordUse for the applied lesson");
  eq(lessonLines(memoryBrief(repo)), [line], "loki memory brief");
  eq((await cli(repo, ["rollback", id])).rc, 0, "rollback");
  const g = brief(repo, "c5-gone");
  eq([g.text, "improve" in g.rec], ["", false], "after rollback"); eq(lessonLines(memoryBrief(repo)), [], "loki memory brief after rollback");
});
await leg("C5 in observe nothing is shown, the record says observe, and the store's uses are byte-identical", () => {
  const repo = newRepo("c5b"); seedLesson(repo, CHECK);
  addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const before = readFileSync(pl.lessonsPath(repo), "utf8"), b = brief(repo, "c5-observe");
  eq([b.text, b.rec.improve], ["", [{ id: TARGET, kind: "lesson", mode: "observe" }]], "brief and record");
  eq(readFileSync(pl.lessonsPath(repo), "utf8") === before, true, "store bytes unchanged");
});
await leg("C5 LOKI_NO_PR_LESSONS=1 blocks a candidate on trial", async () => {
  const repo = newRepo("c5c"); seedLesson(repo, CHECK); await toTrial(repo);
  process.env.LOKI_NO_PR_LESSONS = "1";
  try { const b = brief(repo, "c5-no"); eq([b.text, "improve" in b.rec], ["", false], "brief and record"); } finally { delete process.env.LOKI_NO_PR_LESSONS; }
});
await leg("C5 with LOKI_PR_LESSONS=1 the record says user and the step counts that run in no tally", async () => {
  const repo = newRepo("c5d"); seedLesson(repo, CHECK); const id = await toTrial(repo);
  process.env.LOKI_PR_LESSONS = "1";
  let b: ReturnType<typeof brief>;
  try { b = brief(repo, "c5-user"); } finally { delete process.env.LOKI_PR_LESSONS; }
  eq(b.rec.improve, [{ id: TARGET, kind: "lesson", mode: "user" }], "record");
  const before = cand(repo, id);
  addRun(repo, { task: "u1", applied: b.rec.improve });
  step(repo);
  const after = cand(repo, id);
  eq([after.trial, after.observe, after.later], [before.trial, before.observe, before.later], "tallies");
});
await leg("C5 with no loop.json, lessons-injected.json is byte-identical to the base commit's for the same input", () => {
  const repo = newRepo("c5e"); mkdirSync(join(repo, ".loki/runs/r1"), { recursive: true });
  const e = (type: string, stage: string | null, data: Record<string, unknown>) => ({ type, stage, data });
  pl.learnFromRun(repo, "r0", [e("stage.completed", "intake", { task: "add multiply to calc.ts" }), e("stage.completed", "verify", { checks: [{ name: "bun:calc.test.ts", result: "fail", first_error: "expected 12, got 7" }], changed_files: ["calc.ts"] })], "FAILED", () => new Date("2026-12-01T00:00:00Z"));
  const got: string[] = [];
  for (const v of ["", "1"]) {
    if (v) process.env.LOKI_PR_LESSONS = v; else delete process.env.LOKI_PR_LESSONS;
    try { pl.lessonsForBrief(repo, "r1", "add multiply to calc.ts", ["calc.ts"], join(repo, ".loki/runs/r1")); got.push(readFileSync(join(repo, ".loki/runs/r1/lessons-injected.json"), "utf8")); } finally { delete process.env.LOKI_PR_LESSONS; }
  }
  // captured from d4de2714f (the base) with the same input, before this lane edited pr_lessons.ts; `switch` came later, for loki runs --compare lessons
  eq(got, ['{"ids":[],"run_ids":[],"bytes":0,"run_bytes":0,"worked":null,"switch":"off"}\n', '{"ids":["run-0b0e9789819b"],"run_ids":["run-0b0e9789819b"],"bytes":287,"run_bytes":287,"worked":null,"switch":"on"}\n'], "lessons-injected.json");
});

// ---- C6 setup fact, C7 route raise
await leg("C6 a setup fact is advice only: counted and shown, never ready; promote exits 2 with a plain reason; the repo card is untouched", async () => {
  const repo = newRepo("c6"), card = cardDir(repo), cardBefore = existsSync(card);
  addRun(repo, { task: 1, notRun: "bun:a.test.ts" }); addRun(repo, { task: 2, notRun: "bun:a.test.ts" }); tick(); step(repo);
  const c = ledger(repo).candidates[0];
  eq([c.kind, c.advise_only], ["setup_fact", true], "kind");
  for (const t of [3, 4, 5]) addRun(repo, { task: t, notRun: "bun:a.test.ts" });
  step(repo, { LOKI_IMPROVE_LOOP: "enforce" });
  const after = cand(repo, c.id);
  eq([after.state, after.observe.n, after.observe.recurred], ["observe", 3, 3], "counted, not ready");
  const p = await cli(repo, ["promote", c.id]);
  eq(p.rc, 2, "promote"); ok(/advice only/.test(p.stderr), `reason: ${p.stderr}`);
  const show = await cli(repo, []);
  ok(show.stdout.includes("advice about your setup"), "shown");
  eq(existsSync(card), cardBefore, "repo card folder");
});
await leg("C7 a route raise is advice only; promote exits 2", async () => {
  const repo = newRepo("c7");
  addRun(repo, { task: 1, cascade: true }); addRun(repo, { task: 2, cascade: true }); tick(); step(repo);
  const c = ledger(repo).candidates.find((x: { kind: string }) => x.kind === "route_raise");
  ok(c && c.advise_only && c.target === "claude-sonnet-5-5", `candidate: ${JSON.stringify(c)}`);
  const p = await cli(repo, ["promote", c.id]);
  eq(p.rc, 2, "promote"); ok(/advice only/.test(p.stderr), `reason: ${p.stderr}`);
});

// ---- C8 history
await leg("C8 every transition is one history line with both tallies and who made it", async () => {
  const repo = newRepo("c8"), id = await trialWith(repo, [true, false, false, false, false], [false, true, true, false, false]);
  const h = history(repo).filter((x: { id: string }) => x.id === id);
  eq(h.map((x: { from: string | null; to: string; by: string }) => `${x.from ?? "new"}>${x.to}:${x.by}`), ["new>observe:loop", "observe>ready:loop", "ready>trial:person", "trial>kept:loop"], "history");
  ok(h.every((x: { observe: unknown; trial: unknown; reason: string; mode: string }) => x.observe && x.trial && x.reason && x.mode), "tallies, reason and mode on every line");
});

// ---- C9 never breaks a run
await leg("C9 a corrupt or missing ledger, a throwing step and a held lock leave the brief and the run end as with the loop off", async () => {
  const repo = newRepo("c9"); seedLesson(repo, CHECK); addRun(repo, { task: 1 }); addRun(repo, { task: 2 }); tick(); step(repo);
  const runEv = imp.readRunDir(runsDir(repo), runIdOf(N, "lp00")).events;
  const outcome = (name: string) => {
    process.env.LOKI_PR_LESSONS = "1";
    try { const b = brief(repo, name); return JSON.stringify([b.text, pl.learnFromRun(repo, runIdOf(N, "lp00"), runEv, "FAILED").map((m: { key: string }) => m.key)]); } finally { delete process.env.LOKI_PR_LESSONS; }
  };
  process.env.LOKI_IMPROVE_LOOP = "off"; outcome("c9-prime"); const want = outcome("c9-off"); delete process.env.LOKI_IMPROVE_LOOP; // the first run end learns from the run; every later one is a no-op
  ok(want.includes("make bun:calc.test.ts pass"), `the off brief has the lesson: ${want}`);
  const lp = loop.ledgerPath(repo), good = readFileSync(lp, "utf8");
  writeFileSync(lp, "{ not json"); eq(outcome("c9-corrupt"), want, "corrupt ledger"); writeFileSync(lp, good);
  rmSync(lp); eq(outcome("c9-missing"), want, "missing ledger"); writeFileSync(lp, good);
  const ex = loop.loopIo.exists, rr = loop.loopIo.readRun, rd = loop.loopIo.read;
  loop.loopIo.exists = () => { throw new Error("planted"); }; loop.loopIo.read = () => { throw new Error("planted"); }; loop.loopIo.readRun = () => { throw new Error("planted"); };
  try { eq(outcome("c9-throw"), want, "a throwing loop"); } finally { loop.loopIo.exists = ex; loop.loopIo.readRun = rr; loop.loopIo.read = rd; }
  const lock = `${lp}.lock`; writeFileSync(lock, `${process.pid}\n`);
  try { const t = Date.now(); eq(outcome("c9-lock"), want, "a held lock"); ok(Date.now() - t < 2000, "the held lock made the run end wait"); } finally { rmSync(lock, { force: true }); }
});

// ---- C19 a person refuses or accepts, and undoes
const setup = (name: string): { repo: string; id: string } => {
  const repo = newRepo(name); addRun(repo, { task: 1, notRun: "bun:a.test.ts" }); addRun(repo, { task: 2, notRun: "bun:a.test.ts" }); tick(); step(repo);
  return { repo, id: ledger(repo).candidates[0].id };
};
const later = (repo: string, task: number, back: boolean) => { addRun(repo, back ? { task, notRun: "bun:a.test.ts" } : { task, verified: true }); tick(); step(repo); };
const viewed = (repo: string, id: string) => loop.loopView(repo).candidates.find((c: { id: string }) => c.id === id);
await leg("C19 a refused proposal is closed, is not proposed again from new runs, and cannot be accepted or rolled back", async () => {
  const { repo, id } = setup("c19a");
  eq(viewed(repo, id).can, ["accept", "refuse"], "offered");
  eq((await cli(repo, ["refuse", id])).rc, 0, "refuse");
  later(repo, 3, true); later(repo, 4, true);
  eq(ledger(repo).candidates.map((c: { id: string; state: string }) => [c.id, c.state]), [[id, "rolled_back"]], "not proposed again");
  eq([viewed(repo, id).state_say, viewed(repo, id).can], ["Refused", []], "view");
  eq([(await cli(repo, ["accept", id])).rc, (await cli(repo, ["rollback", id])).rc, (await cli(repo, ["refuse", id])).rc], [2, 2, 2], "acts on a refused one");
});
await leg("C19 a ready lesson can be refused and then reaches no brief; one on trial cannot be refused", async () => {
  const repo = newRepo("c19b"), id = toReady(repo);
  eq((await cli(repo, ["refuse", id])).rc, 0, "refuse");
  eq(brief(repo, "after-refuse").text, "", "brief");
  const other = newRepo("c19c"), t = await toTrial(other);
  eq((await cli(other, ["refuse", t])).rc, 2, "refuse on trial");
});
await leg("C19 accepted advice counts only later runs, says too few runs to tell, then counts with no claim, and is never decided by the loop", async () => {
  const { repo, id } = setup("c19d");
  eq((await cli(repo, ["accept", id])).rc, 0, "accept");
  eq([viewed(repo, id).state_say, viewed(repo, id).can], ["Accepted", ["take_back"]], "view");
  ok(/No later run has been counted since you accepted it\. Too few runs to tell/.test(viewed(repo, id).evidence), viewed(repo, id).evidence);
  later(repo, 3, true); later(repo, 4, false);
  ok(/came back in 1 of 2 later runs\. Too few runs to tell: it takes 5\./.test(viewed(repo, id).evidence), viewed(repo, id).evidence);
  later(repo, 5, false); later(repo, 6, false); later(repo, 7, false);
  const e = viewed(repo, id).evidence;
  ok(/came back in 1 of 5 later runs/.test(e) && !/Too few|helped|improved|fixed/.test(e), e);
  eq(cand(repo, id).state, "kept", "state");
  eq((await cli(repo, ["rollback", id])).rc, 0, "undo");
  eq([viewed(repo, id).state_say, viewed(repo, id).can], ["Taken back", []], "after undo");
  later(repo, 8, true);
  eq([cand(repo, id).trial.n, ledger(repo).candidates.length], [5, 1], "counts frozen and not proposed again");
});
await leg("C19 a secret in a check name is masked in the proposal, and an agent session can neither accept nor refuse", () => {
  const repo = newRepo("c19e"), secret = `ghp_${"a1B2".repeat(9)}`;
  for (const task of [1, 2]) addRun(repo, { task, notRun: `bun:${secret}.test.ts` });
  tick(); step(repo);
  const c = ledger(repo).candidates[0];
  ok(c && !JSON.stringify(loop.loopView(repo)).includes(secret), "secret in the view");
  for (const what of ["accept", "refuse"]) eq(loop.decide(repo, c.id, what, "x", { ...process.env, LOKI_E10_STAGE: "implement" }).ok, false, what);
  eq(cand(repo, c.id).state, "observe", "unchanged");
});

// ---- C10 text
await leg("C10 a secret-shaped string in an evidence line is in no ledger and no brief", async () => {
  const secret = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
  ok(redactSecrets(secret) !== secret, "the planted string is one the redactor knows");
  const repo = newRepo("c10"); seedLesson(repo, CHECK, `token ${secret} rejected`);
  addRun(repo, { task: 1, err: `token ${secret} rejected` }); addRun(repo, { task: 2, err: `token ${secret} rejected` });
  addRun(repo, { task: 3, notRun: `bun:${secret}.test.ts` }); addRun(repo, { task: 4, notRun: `bun:${secret}.test.ts` });
  addRun(repo, { task: 5, cascade: true, model: `model-${secret}` }); addRun(repo, { task: 6, cascade: true, model: `model-${secret}` }); tick(); step(repo);
  eq(ledger(repo).candidates.map((c: { kind: string }) => c.kind).sort(), ["lesson", "route_raise", "setup_fact"], "a lesson, a setup fact and a route raise were proposed");
  for (const t of ["o1", "o2", "o3"]) addRun(repo, { task: t, err: `token ${secret} rejected`, applied: OBS() });
  step(repo);
  const id = ledger(repo).candidates.find((c: { kind: string }) => c.kind === "lesson").id;
  eq((await cli(repo, ["promote", id])).rc, 0, "promote");
  const b = brief(repo, "c10-brief"), shown = await cli(repo, ["--detail"]), js = await cli(repo, ["--json"]);
  ok(b.text.includes("make bun:calc.test.ts pass"), `the lesson reached the brief: ${b.text}`);
  for (const [w, t] of [["ledger", readFileSync(loop.ledgerPath(repo), "utf8")], ["history", readFileSync(loop.historyPath(repo), "utf8")], ["brief", b.text], ["text", shown.stdout], ["json", js.stdout]] as const) ok(!t.includes(secret), `the secret is in the ${w}`);
});

// ---- C11 to C18 (13.22.0): self start, results of pull requests, one view and one act
const merged = (extra: Record<string, unknown> = {}): unknown => ({ state: "merged", merged_at: "2026-09-01T00:00:00Z", read_at: "2026-10-30T00:00:00Z", reverted: false, edit: { kind: "as-delivered", commits: 0, base_merges: 0 }, review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: 60 }, later_fix: false, ...extra });
const reverted = (): unknown => merged({ reverted: { sha: "abc" } });
/** Gives every run of a candidate's tally its pull request result. */
const settle = (repo: string, id: string, tally: "observe" | "trial", of: (i: number) => unknown): void => { cand(repo, id)[tally].runs.forEach((run: string, i: number) => outcomes.set(run, of(i))); };
const GOOD: [boolean[], boolean[]] = [[true, false, false, false, false], [false, true, true, false, false]];

await leg("C11 a run end with no ledger makes one in observe and applies nothing", () => {
  const repo = newRepo("c11"); seedLesson(repo, CHECK);
  addRun(repo, { task: 1 }); const last = addRun(repo, { task: 2 }); tick();
  pl.learnFromRun(repo, last, imp.readRunDir(runsDir(repo), last).events, "FAILED");
  eq(ledger(repo).candidates.map((c: { state: string }) => c.state), ["observe"], "the candidate");
  const b = brief(repo, "c11-brief");
  eq([b.text, b.rec.improve], ["", [{ id: TARGET, kind: "lesson", mode: "observe" }]], "nothing applied");
});
await leg("C12 with settled results on both sides a note whose kept share is lower is taken back though labels are not lower", async () => {
  outcomes = new Map();
  const repo = newRepo("c12"), id = await toTrial(repo);
  GOOD[0].forEach((b, i) => addRun(repo, { task: `t${N}-${i}`, verified: !b && GOOD[1][i], checks: b ? [CHECK] : GOOD[1][i] ? undefined : ["bun:other.test.ts"], applied: OBS("applied") }));
  settle(repo, id, "observe", () => merged());
  tick();
  const ids = readdirSync(runsDir(repo)).sort().slice(-5);
  ids.forEach((run, i) => outcomes.set(run, i === 0 ? merged() : reverted()));
  step(repo);
  const c = cand(repo, id);
  eq([c.state, c.observe.settled, c.observe.kept, c.trial.settled, c.trial.kept, c.trial.taken_back], ["rolled_back", 3, 3, 5, 1, 4], "state and tallies");
  ok(c.reason.includes("1 of 5 settled pull requests of runs with it were reviewed or checked and stood, against 3 of 3 before"), `reason: ${c.reason}`);
  outcomes = new Map();
});
await leg("C13 with no settled result the note is kept on labels and the reason ends with the labels-only sentence", async () => {
  outcomes = new Map();
  const repo = newRepo("c13"), id = await trialWith(repo, ...GOOD);
  const c = cand(repo, id);
  eq(c.state, "kept", "state");
  ok(c.reason.endsWith("No pull request of a run with it has settled yet, so this rests on labels only"), `reason: ${c.reason}`);
});
await leg("C14 a kept note is taken back on a later step when results arrive and are worse", async () => {
  outcomes = new Map();
  const repo = newRepo("c14"), id = await trialWith(repo, ...GOOD);
  eq(cand(repo, id).state, "kept", "kept first");
  settle(repo, id, "observe", () => merged()); settle(repo, id, "trial", () => reverted());
  step(repo);
  const c = cand(repo, id);
  eq(c.state, "rolled_back", "state"); ok(/against 3 of 3 before/.test(c.reason), `reason: ${c.reason}`);
  outcomes = new Map();
});
await leg("C15 decide refuses in an agent session and for an advice-only candidate", () => {
  const repo = newRepo("c15"), id = toReady(repo);
  const a = loop.decide(repo, id, "try", "sam", { ...process.env, LOKI_E10_STAGE: "implement" });
  eq([a.ok, cand(repo, id).state], [false, "ready"], "agent session"); ok(/only a person/.test(a.say), `say: ${a.say}`);
  addRun(repo, { task: "a1", notRun: "bun:a.test.ts" }); addRun(repo, { task: "a2", notRun: "bun:a.test.ts" }); tick(); step(repo);
  const fact = ledger(repo).candidates.find((c: { kind: string }) => c.kind === "setup_fact");
  const b = loop.decide(repo, fact.id, "try", "sam", process.env);
  eq([b.ok, cand(repo, fact.id).state], [false, "observe"], "advice"); ok(/advice only/.test(b.say), `say: ${b.say}`);
  eq(loop.decide(repo, id, "try", "sam", process.env).ok, true, "a person");
  eq(history(repo).at(-1)?.who, "sam", "who is on the history line");
});
await leg("C16 loopView at cold start", () => {
  const v = loop.loopView(newRepo("c16"));
  eq([v.mode, v.runs_read, v.candidates, v.waiting, v.say], ["observe", 0, [], 0, "Loki has read no run here yet, so there is nothing to learn from."], "view");
});
await leg("C17 the command's text and loopView's sentences are the same strings", async () => {
  const repo = newRepo("c17"); toReady(repo);
  const v = loop.loopView(repo), r = await cli(repo, []);
  eq(v.candidates[0].can, ["try", "refuse"], "can");
  for (const t of [v.mode_say, v.say, v.note, ...v.candidates.flatMap((c: { state_say: string; kind_say: string; text: string; evidence: string }) => [c.state_say, c.kind_say, c.text, c.evidence])]) ok(r.stdout.includes(t), `missing: ${t}`);
});
await leg("C18 a run a person marked wrong is taken out of settled and kept too", async () => {
  outcomes = new Map();
  const repo = newRepo("c18"), id = toReady(repo);
  settle(repo, id, "observe", () => merged());
  step(repo);
  eq([cand(repo, id).observe.settled, cand(repo, id).observe.kept], [3, 3], "before the mark");
  const run = cand(repo, id).observe.runs[0];
  eq(data.markIn(repo, [run, "blame", "wrong"]).code, 0, "mark");
  step(repo);
  eq([cand(repo, id).observe.settled, cand(repo, id).observe.kept], [2, 2], "after the mark");
  outcomes = new Map();
});

// ---- local only
await leg("C local only: improve_loop.ts has no network call, no process spawn, no stub text", () => {
  const s = readFileSync(src("metrics/improve_loop.ts"), "utf8");
  for (const bad of ["fetch(", "child_process", "spawn", "this part is not in this build"]) ok(!s.includes(bad), `contains ${bad}`);
  ok(!/from\s+"\.\/improve_(causes|data)\.ts"/.test(s), "imports another lane's module");
});

await leg("C1 catch-up reads a run kept in the repository record, not in this checkout's .loki", async () => {
  const rr = await import(src("util/repo_record.ts")), repo = newRepo("catch-up"), id = addRun(repo, { task: 901 });
  const kept = join(rr.repoRecord(repo).dir, "runs");
  mkdirSync(kept, { recursive: true }); renameSync(join(runsDir(repo), id), join(kept, id));
  tick(); step(repo);
  eq(ledger(repo).recent.map((r: { run_id: string }) => r.run_id), [id], "rows");
});

process.stdout.write(out.join("\n") + "\n");
