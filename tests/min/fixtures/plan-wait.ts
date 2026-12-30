// Driver for the plan that waits without a terminal (LOKI_PLAN_WAIT, plan/driver.ts showPlan) and its two Hub routes (GET and POST /v1/programs/:id/plan).
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: six lanes write legs at once and no fixture owns the plan step; join it to a suite with one line in
// tests/min/decompose-and-intake.sh. No model, no network: the planner and the part runner are stubs, git and the program record are real. LOKI_PLAN_WAIT is 3s or 30s.
// Usage: bun plan-wait.ts <repo root> <temp dir>   (run it with a throwaway HOME)
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), LK = join(ROOT, "loki-ts/src"), CP = join(ROOT, "packages/control-plane/src");
process.env.HOME = join(T, "home"); mkdirSync(join(T, "home", ".loki", "dashboard"), { recursive: true });
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json"); process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; process.env.LOKI_CONTROL = "0";
for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR", "LOKI_QUEUE", "LOKI_PLAN_WAIT", "LOKI_CONFIRM", "LOKI_GOAL_ID", "LOKI_CHANGE_ID"]) delete process.env[k];
process.env.LOKI_JUDGE = "off";
const dr = await import(join(LK, "plan/driver.ts")), rg = await import(join(LK, "plan/record.ts")), pn = await import(join(LK, "plan/planner.ts")), ev = await import(join(LK, "engine10/events.ts"));
const ba = await import(join(LK, "features/blocked_answer.ts")), ir = await import(join(LK, "commands/issues_run.ts")), ctl = await import(join(LK, "commands/control.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, () => void>)[k] = () => {};
const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message.replace(/\n/g, " ").slice(0, 600)}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const g = (d: string, ...a: string[]) => execFileSync("git", ["-C", d, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let nrepo = 0;
const repo = (): string => { const R = join(T, "work", `r${++nrepo}`); mkdirSync(R, { recursive: true }); g(R, "init", "-q", "-b", "main"); g(R, "config", "user.name", "t"); g(R, "config", "user.email", "t@example.invalid"); writeFileSync(join(R, "README.md"), "r\n"); g(R, "add", "README.md"); g(R, "commit", "-q", "-m", "base"); return R; };
const TECH = { structure: "one service", interfaces: [{ name: "api", between: [".", "web"], contract: "GET /a returns {a:1}" }], data: "none", risks: [{ risk: "r", answer: "s" }] };
const pack = (lines: string[]) => ({ for_whom: "the billing team", parts: [{ name: "all", must_do: ["work"], lines }], not_included: [] });
const ORD = (id: string, lines: string[]) => ({ id, title: `order ${id}`, acceptance: [`own check of ${id}`], lines, depends_on: [], files: [`${id}.txt`], hands_over: [`${id}.txt`] });
// the planner's session is a stub that writes the next answer to the file its brief names; the checks around it are the real planRound
const planner = (answers: any[]) => { const fn: any = (o: any) => pn.planRound({ ...o, sessions: { run: async (q: any) => { fn.briefs.push(q.brief); writeFileSync(q.outputs[0], JSON.stringify(answers.shift() ?? {})); return { exit: 0, markers: { done: true, alreadyDone: null, specConflict: null }, durationS: 0, killed: false, stderrTail: "", summary: "" }; } }, clock: { now: () => 0, sleep: async () => {} } }); fn.briefs = []; return fn; };
const round = (lines: string[]) => ({ product: pack(lines), technical: TECH, orders: [ORD("a", lines)] }), DONE = { complete: true, orders: [], account: "all" };
const runner = (content?: string) => { const fn: any = async (_t: string, o: any) => {
  const runId = o.env.LOKI_E10_PRESET_RUN_ID, cwd = o.cwd, issue = JSON.parse(readFileSync(o.env.LOKI_E10_ISSUE_JSON, "utf8")), id = /^Part (\S+):/.exec(issue.title)![1]!;
  const tagged = issue.body.split("\n").filter((l: string) => /^- \[L\d+\] /.test(l)).map((l: string) => l.slice(2)); fn.calls.push(id);
  const dir = join(cwd, ".loki", "runs", runId); mkdirSync(dir, { recursive: true });
  new ev.EventLog(join(dir, "events.jsonl"), runId).append("run.completed", null, { verdict: "VERIFIED" });
  writeFileSync(join(cwd, `${id}.txt`), content ?? `${id}\n`); g(cwd, "add", `${id}.txt`); g(cwd, "commit", "-q", "--allow-empty", "-m", `part ${id}`);
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ verdict: "VERIFIED", head_sha: g(cwd, "rev-parse", "HEAD"), checks: [], proof: JSON.parse(process.env.SHOWN_PROOF!), issue_acceptance: tagged.map((l: string) => ({ line: l, status: "met" })) })); writeFileSync(join(dir, "loki-proof.sh"), "true\n");
  return { rc: 0, output: "", verdict: "VERIFIED", costUsd: 0.5, runId }; }; fn.calls = []; return fn; };
const reprove = async (_tree: string, runDir: string) => { let rows: any[] = []; try { rows = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")).issue_acceptance || []; } catch { return null; } const lines: Record<string, unknown> = {}; rows.forEach((_r, i) => { lines[String(i + 1)] = { proved: 1, failed: 0 }; }); return { exit: 0, seconds: 0, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines }; };
const start = (R: string, goal: string, plan: any, run: any, env: NodeJS.ProcessEnv, waits?: number[], askPerson: ((text: string) => Promise<string>) | null = null) => dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, explicit: true, env: { ...process.env, LOKI_E10_NO_PROGRESS_ROUNDS: "2", ...env },
  inject: { plan, runner: run, sleep: (ms: number) => { waits?.push(ms); return sleep(ms); }, out: () => {}, askPerson, landDeps: async () => [], verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), runTests: () => 1, reprove, runCheck: goal.includes("Customer examples:") ? undefined : async () => ({ exitCode: 0 }), read: async (o: any) => ({ lines: o.goal.split("\n").filter((l: string) => l.startsWith("- ")).map((l: string) => l.slice(2)), reading: { source: "goal", job: null, assumptions: [] }, questions: [] }) } });
const GOAL = "Two things\n\nAcceptance criteria:\n- one\n- two";
const rec = (R: string, goal = GOAL) => rg.readProgram(R, goal).rec;
const eventsOf = (R: string, goal = GOAL): { type: string; data: any }[] => ev.readEvents(join(rg.judgeDir(rg.programRecordPath(R, goal)), "events.jsonl")).filter((e: any) => /^plan\./.test(e.type));
/** Waits until the record says the plan was shown (the driver is then inside the wait). */
const shownIn = async (R: string): Promise<void> => { for (let i = 0; i < 200; i++) { if (rg.readProgram(R, GOAL)?.rec.plan?.shown) return; await sleep(50); } throw new Error("the plan was never shown"); };
const say = async (R: string, text: string) => { const r = await ba.recordProgramAnswer(R, text, "the test"); ok(typeof r !== "string", `the words were not written: ${String(r)}`); };
const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => { const t = Date.now(); const r = await f(); return [r, Date.now() - t]; };

// Send a real stop in the gap between creating a checkout and publishing a supervisor PID.
// The fixture process owns its signal. A delayed marker proves the driver waited for cleanup.
if (process.argv[4] === "SIGTERM" || process.argv[4] === "SIGINT") {
  const signal = process.argv[4], R = repo(), plan = planner([round(["L1", "L2"]), DONE]);
  await start(R, GOAL, plan, async (_: string, opts: { signal?: AbortSignal; cwd: string }) => {
    writeFileSync(join(T, "started"), opts.cwd, { flag: "wx" });
    const stopped = new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
    process.kill(process.pid, signal);
    await Promise.race([stopped, sleep(5000)]);
    await sleep(160);
    if (opts.signal?.aborted) writeFileSync(join(T, "drained"), "stopped");
    return { rc: 130, output: "", didWork: false };
  }, {});
  process.exit(90);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) await leg(`a ${signal} before the worker has a PID cancels the runner and waits for cleanup`, async () => {
  const dir = join(T, signal);
  mkdirSync(dir);
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", import.meta.path, ROOT, dir, signal],
    { cwd: dir, stdout: "ignore", stderr: "pipe" });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 25000);
  try {
    const [rc, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    eq(rc, signal === "SIGTERM" ? 143 : 130, `child exit (${err.slice(-150)})`);
    eq(readFileSync(join(dir, "drained"), "utf8"), "stopped", "runner cleanup");
    const state = rec(join(dir, "work", "r1"));
    eq(state.wanted, "stopped", "recorded stop");
    eq(Object.values<any>(state.waves[0].parts)[0].attempt, 1, "no second attempt");
    ok(!existsSync(readFileSync(join(dir, "started"), "utf8")), "empty checkout was left behind");
  } finally { clearTimeout(timeout); }
});

await leg("customer examples require separate review and lose approval on edit", async () => {
  const goal = "Orders\nCustomer examples:\n- normal order => accepted\n- returned order => refunded";
  const orders = () => {
    const R = repo(), returns = repo();
    writeFileSync(join(returns, "order.sh"), 'sh a.txt returned\n');
    g(returns, "add", "order.sh"); g(returns, "commit", "-qm", "returns service");
    writeFileSync(join(R, "loki.yaml"), `workspaces:\n  orders:\n    repos: [{repo: shop/orders, path: .}, {repo: shop/returns, path: "${returns}"}]\n    integration: {command: 'sh examples.sh'}\n`);
    writeFileSync(join(R, "examples.sh"), `set -eu
normal=$(sh a.txt normal)
returned=$(sh "$LOKI_WS_DIR_SHOP_RETURNS/order.sh")
printf '[["normal order","%s"],["returned order","%s"]]\\n' "$normal" "$returned"
`);
    g(R, "add", "loki.yaml", "examples.sh"); g(R, "commit", "-qm", "operator check");
    return R;
  };
  const R = orders(), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  await start(R, goal, plan, run, {});
  eq(rec(R, goal).examples.approved_sha256, null, "draft only");
  await start(R, goal, plan, run, {}, undefined, async () => "go");
  eq(run.calls, [], "go cannot approve checks");
  eq(plan.briefs, [], "review precedes planning");
  await start(R, goal, plan, run, {}, undefined, async (prompt) => {
    const approval = /approve [a-f0-9]{64}/.exec(prompt);
    if (approval) return approval[0];
    const p = rg.readProgram(R, goal)!;
    p.rec.examples.checks[1].expected = "accepted";
    rg.writeProgram(p.path, p.rec);
    return "";
  });
  eq(run.calls, [], "edited checks block dispatch");
  eq(rec(R, goal).examples.approved_sha256, null, "pin cleared");
  const controlled = orders(), headless = runner('echo accepted\n');
  const { exampleHash } = await import(join(LK, "plan/ledger.ts"));
  const autoPlan = planner([round(["L1", "L2"]), DONE]);
  await start(controlled, goal, autoPlan, headless, {});
  const frozen = rec(controlled, goal), approvedHash = exampleHash(frozen);
  for (const change of [{ goal: "another goal" }, { base_branch: "release" }, { examples: { ...frozen.examples, script_sha256: "0".repeat(64) } },
      { examples: { ...frozen.examples, checks: [...frozen.examples.checks].reverse() } }]) {
    await start(controlled, goal, autoPlan, headless, { LOKI_APPROVED_EXAMPLES_SHA256: exampleHash({ ...frozen, ...change }) });
    eq(headless.calls, [], "mismatched policy cannot start work");
  }
  const policy = { LOKI_APPROVED_EXAMPLES_SHA256: approvedHash };
  eq(dr.partRunEnv(policy, { progId: "id", key: "child", provider: "stub" }).LOKI_APPROVED_EXAMPLES_SHA256, undefined, "no child approval");
  await start(controlled, goal, autoPlan, headless, policy);
  eq(headless.calls, ["a"], "matching review starts a headless build");
  eq(rec(controlled, goal).examples.approval_source, "supervisor", "approval source recorded");
  eq(rec(controlled, goal).complete, false, "a supervisor pin never substitutes for a correct refund");
  for (const refund of ["accepted", "refunded"]) {
    const dir = orders(), approved = runner(`if [ "$1" = normal ]; then echo accepted; else echo ${refund}; fi\n`);
    await start(dir, goal, planner([round(["L1", "L2"]), DONE]), approved, {}, undefined,
      async prompt => /approve [a-f0-9]{64}/.exec(prompt)?.[0] ?? "");
    const actual = rec(dir, goal);
    eq(approved.calls, ["a"], "review permits work " + actual.stop_reason);
    const obs = actual.workspace_result?.observations.find((x: any) => x.phase === "command");
    eq(obs?.exit, 0, "operator check ran " + actual.stop_reason);
    eq(Object.keys(obs.commits).length, 2, "both repositories measured");
    eq(obs?.result, refund === "refunded" ? "pass" : "unknown", "exact output required");
    eq(actual.complete, refund === "refunded", "review alone never proves a refund " + actual.stop_reason);
  }
});

await leg("W1 LOKI_PLAN_WAIT=3s: the plan is shown, the build starts after the time, and the ask is answered as built as shown", async () => {
  const R = repo(), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  const waits: number[] = [];
  const [rc, ms] = await timed(() => start(R, GOAL, plan, run, { LOKI_PLAN_WAIT: "3s" }, waits)), q = rec(R), a = (q.asks ?? []).find((x: any) => x.kind === "plan");
  ok(waits.length > 0 && waits[0]! > 0 && waits[0]! <= 3000, "the timed plan really slept");
  eq(rc, 0, "the goal ended"); ok(ms >= 2800, `it built after ${ms} ms, before the time`); eq(run.calls.length, 1, "one part was built");
  eq(a?.answered?.text, "no change in the time given; built as shown", "the ask");
  ok(q.plan.shown.waits === true && typeof q.plan.shown.until === "string" && q.plan.shown.on === "record", `shown: ${JSON.stringify(q.plan.shown)}`);
  const e = eventsOf(R); eq(e.map((x) => x.type), ["plan.shown", "plan.wait.ended"], "events"); eq(e[1]!.data.how, "time", "how it ended"); eq(Object.keys(e[1]!.data.ids).sort(), ["goal", "run", "session", "work"], "ids");
});

await leg("W1b a queue worker's start of a program waits 10m for a change or a go, the wait a person set wins, and any other start is as before", async () => {
  const q = await import(join(LK, "commands/queue.ts")), wait = (o: Record<string, unknown>) => q.runnerEnv(o, "/x/.loki").LOKI_PLAN_WAIT;
  eq([wait({ env: {}, startFlags: ["--program"] }), wait({ env: {}, argv: ["start", "a/b#1", "--program"] }), wait({ env: { LOKI_PLAN_WAIT: "2h" }, startFlags: ["--program"] }), wait({ env: {}, startFlags: ["--no-pr"] })], ["10m", "10m", "2h", undefined], "the wait");
});

await leg("W2 a line changed during the wait: the plan is made again, the changed line is in the frozen lines, and the time starts once more", async () => {
  const R = repo(), run = runner(), plan = planner([round(["L1", "L2"]), round(["L1", "L2"]), DONE]);
  const p = timed(() => start(R, GOAL, plan, run, { LOKI_PLAN_WAIT: "3s" })); await shownIn(R); await say(R, "change L2: two and a half");
  const [rc, ms] = await p, q = rec(R);
  eq(rc, 0, "the goal ended"); ok(ms >= 5800, `the time did not start once more: ${ms} ms`); eq(plan.briefs.filter((b: string) => /Plan in depth|plan/i.test(b)).length >= 2, true, "planned again");
  eq(q.acceptance.find((l: any) => l.id === "L2").text, "two and a half", "the line"); ok(q.frozen.history.some((h: any) => /L2 changed/.test(h.change)), "frozen again with the change"); eq(run.calls.length, 1, "built once");
  eq(eventsOf(R).map((x) => x.type + ":" + (x.data.how ?? "")), ["plan.shown:", "plan.wait.ended:changed", "plan.shown:", "plan.wait.ended:time"], "events");
});

await leg("W3 go builds at once, before the time is out", async () => {
  const R = repo(), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  const p = timed(() => start(R, GOAL, plan, run, { LOKI_PLAN_WAIT: "30s" })); await shownIn(R); await say(R, "go");
  const [rc, ms] = await p, e = eventsOf(R);
  eq(rc, 0, "the goal ended"); ok(ms < 20_000, `go waited ${ms} ms`); eq(run.calls.length, 1, "built"); eq(e.at(-1)!.data.how, "go", "how it ended");
});

await leg("W4 stop ends before any build", async () => {
  const R = repo(), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  const p = start(R, GOAL, plan, run, { LOKI_PLAN_WAIT: "30s" }); await shownIn(R); const r = rec(R); ok(ctl.setProgramFields(rg.programRecordPath(R, GOAL), r.spec_sha256, { wanted: "stopped", stop_reason: "stopped by the test" }), "the stop was written");
  const rc = await p; eq(rc, ir.EXIT_WAIT, "the driver ends with the wait code"); eq(run.calls.length, 0, "nothing was built"); eq(eventsOf(R).at(-1)!.data.how, "stopped", "how it ended");
});

await leg("W5 LOKI_PLAN_WAIT unset builds at once, as before; LOKI_CONFIRM=1 holds like go", async () => {
  const R = repo(), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  // Measure the actual wait, not the duration of git operations in a loaded checkout.
  const waits: number[] = [];
  const rc = await start(R, GOAL, plan, run, {}, waits);
  eq(rc, 0, "ended"); eq(waits, [], "no poll before building"); eq(run.calls.length, 1, "built"); eq(eventsOf(R).map((x) => x.type), ["plan.shown"], "no wait ended");
  eq(rec(R).plan.shown.waits, false, "waits");
  for (const env of [{ LOKI_CONFIRM: "1" }, { LOKI_PLAN_WAIT: "go" }]) { const R2 = repo(), run2 = runner(), rc2 = await start(R2, GOAL, planner([round(["L1", "L2"]), DONE]), run2, env); eq([rc2, run2.calls.length, rec(R2).wanted], [ir.EXIT_WAIT, 0, "held"], `${JSON.stringify(env)} holds`); }
});

// ---- the Hub routes ----
const BIN = join(T, "loki-stub"); writeFileSync(BIN, `#!/bin/sh\n[ "$1" = status ] && exec "${process.execPath}" "${join(LK, "cli.ts")}" "$@"\nexit 0\n`); chmodSync(BIN, 0o755);
let n = 0;
const mk = () => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); execFileSync("git", ["init", "-q", join(dir, "repo")]); return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, startBin: BIN } as never); };
const call = async (t: ReturnType<typeof mk>, method: string, path: string, body?: unknown) => { const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }), { requestIP: () => ({ address: "127.0.0.1" }) }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, json, text }; };

const HUB = "A goal only the Hub route legs know\n\nAcceptance criteria:\n- one\n- two"; // another text: the same goal in two folders is two goals
await leg("W6 GET shows waiting and until; POST with no change is 400, a change or go is written, and after the build started it is 409", async () => {
  const R = repo(); const p: any = rg.openProgram(R, HUB); rg.addAcceptance(p, 0, [{ text: "one" }, { text: "two" }]); const until = new Date(Date.now() + 600_000).toISOString();
  p.rec.plan = { at: rg.nowIso(), depth: { level: "light", reason: "r", by: "rule" }, product: pack(["L1", "L2"]), technical: TECH, sha256: "x", shown: { at: rg.nowIso(), on: "record", waits: true, until } };
  rg.addProgramWave(p, [{ id: "p1", title: "A", slice: "A" }]); p.rec.wanted = "running"; rg.writeProgram(p.path, p.rec); writeFileSync(join(T, "home", ".loki", "dashboard", "projects.json"), JSON.stringify({ projects: { p0: { path: R } } }));
  const id = p.rec.spec_sha256.slice(0, 16), t = mk(), g1 = await call(t, "GET", `/v1/programs/${id}/plan`);
  eq(g1.status, 200, g1.text.slice(0, 200)); eq([g1.json.waiting, g1.json.shown.until, g1.json.shown.waits, g1.json.lines.map((l: any) => l.id)], [true, until, true, ["L1", "L2"]], "GET"); ok(g1.json.how.includes("go"), "how names go");
  eq((await call(t, "GET", "/v1/programs/0123456789abcdef/plan")).status, 404, "unknown goal");
  const bad = await call(t, "POST", `/v1/programs/${id}/plan`, { change: "make it nicer" }); eq([bad.status, bad.json.code], [400, "not_a_change"], "words that are no change");
  const good = await call(t, "POST", `/v1/programs/${id}/plan`, { change: "change L1: one and more" }); eq(good.status, 200, good.text.slice(0, 200)); ok(typeof good.json.applies === "string", "applies");
  eq(rg.readProgram(R, HUB)!.rec.answers.map((a: any) => [a.source, a.text]), [["the owner in the Loki Hub", "change L1: one and more"]], "written as an answer from a person, who is the one a dropped line was agreed by");
  // the waiting plan is one thing that waits for a person, everywhere it is counted
  const row = async (): Promise<any> => (await call(t, "GET", "/v1/programs")).json.programs.find((x: any) => x.program_id === id);
  const { needsOfGoal } = await import(join(ROOT, "packages/control-plane/src/server/routes/needs.ts")), { goalBucket } = await import(join(ROOT, "packages/control-plane/src/server/routes/programs.ts"));
  const seen = async (): Promise<unknown[]> => { const g = await row(); return [g.plan_waits, goalBucket(g), goalBucket(g) === "needs" ? needsOfGoal({ ...g, bucket: "needs" }, () => null).map((n: any) => [n.kind, n.actions[0].label]) : []]; };
  eq(await seen(), [true, "needs", [["hold", "Look at the plan"]]], "it is counted once in Needs you");
  const go = await call(t, "POST", `/v1/programs/${id}/plan`, { go: true }); eq(go.status, 200, "go");
  { const g: any = rg.readProgram(R, HUB); g.rec.asks = [{ id: "Q1", at: rg.nowIso(), kind: "plan", text: "Look at the plan", answered: { by: "a person", at: rg.nowIso(), text: "go" } }]; rg.writeProgram(g.path, g.rec); }
  eq((await seen()).slice(0, 2), [false, "running"], "once the go was read its plan waits no more, before a part has started");
  const q: any = rg.readProgram(R, HUB); rg.startPart(q, "p1", { run_id: "e10-a1", worktree: null }); rg.writeProgram(q.path, q.rec);
  const late = await call(t, "POST", `/v1/programs/${id}/plan`, { change: "change L1: late" }); eq([late.status, late.json.code], [409, "plan_not_waiting"], "after the build started");
  eq((await call(t, "GET", `/v1/programs/${id}/plan`)).json.waiting, false, "no longer waiting"); eq((await seen()).slice(0, 2), [false, "running"], "and nothing waits any more");
});

// ---- organisations off ----
// Plant: the answer command reading with one readAnswerFile(dir, id, own), which takes the first source's file.
await leg("answer with organisations off prefers this checkout", async () => {
  const R = repo(), dir = join(T, "answers-off"), run = "e10-off1", { sourceId } = await import(join(CP, "shipper/ship.ts"));
  mkdirSync(join(R, ".loki", "runs", run), { recursive: true });
  const log = new ev.EventLog(join(R, ".loki", "runs", run, "events.jsonl"), run); log.append("stage.completed", "intake", { task: "Add a page" }); log.append("run.completed", null, { verdict: "SPEC_CONFLICT" }); // a blocked run with no task cannot be answered
  const hold = (src: string, text: string) => { mkdirSync(join(dir, src), { recursive: true }); writeFileSync(join(dir, src, `${run}.answer.txt`), `${text}\n`); };
  const used = async (): Promise<string[]> => { const got: string[] = []; await ba.runAnswer([run], { repoDir: R, env: { LOKI_TENANCY: "0" }, answerDir: dir, resume: async (_id: string, a: string) => { got.push(a); return 2; }, out: () => {}, err: () => {} }); return got; };
  hold("0000000000000000", "another source"); eq(await used(), ["another source"], "with none of its own it reads the first");
  hold(sourceId(R), "this checkout"); eq(await used(), ["this checkout"], "its own wins");
});
// Plant: the tick reading issue answers only when the store has an owner organisation.
await leg("standing take with organisations off goes on", async () => {
  const fns: (() => void)[] = [], real = globalThis.setInterval, dir = join(T, "take-off"); mkdirSync(join(dir, "repo"), { recursive: true });
  const gh = async (args: string[]) => (args.some((x) => x.includes("/comments?")) ? { code: 0, stdout: JSON.stringify([{ id: 5, bot: false, url: "https://github.com/acme/api/issues/1#issuecomment-5", body: "east", by: "MEMBER", login: "mia", at: "2026-12-02T00:00:00Z" }]), stderr: "" } : { code: 1, stdout: "", stderr: "stub" });
  globalThis.setInterval = ((f: () => void, ms?: number) => { if (ms === 60_000) fns.push(f); return real(f, ms); }) as typeof setInterval;
  let t: ReturnType<typeof mk>;
  try { t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, tenancy: false, ghImpl: gh } as never); } finally { globalThis.setInterval = real; }
  const at = "2026-12-01T00:00:00.000Z", e = (seq: number, type: string, data: unknown) => ({ v: 1, seq, ts: at, run: "w-ask", type, stage: null, data });
  const put = await call(t, "POST", "/v1/ingest", { source: "s1", run_id: "w-ask", events: [e(0, "run.started", { provider: "claude", model: "haiku", task_source: "issue", origin_repo: "acme/api", issue_ref: "acme/api#1" }), e(1, "run.completed", { verdict: "SPEC_CONFLICT", not_proven: [] })] });
  eq(put.status, 200, put.text.slice(0, 200));
  const sql = t.db.$client;
  sql.query("insert into org_switches (org_id, name, state, by, at) values ('', 'backlog', 'on', 'owner', ?)").run(at);
  sql.query("insert into backlog_take (org_id, repo, per_day, groups, on_now, by, at, answer_comments) values ('', 'acme/api', 1, '[\"ready\"]', 1, 'owner', ?, 1)").run(at);
  for (const f of fns) f(); await sleep(500);
  eq(sql.query("select org_id, issue, by_login from issue_answers").all(), [{ org_id: "", issue: "acme/api#1", by_login: "mia" }], "the comment on the issue was read");
  t.close();
});

process.stdout.write(`${out.join("\n")}\n`);
