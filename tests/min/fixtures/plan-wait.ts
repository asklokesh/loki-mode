import "./home-guard.ts";
// Driver for the plan that waits without a terminal (LOKI_PLAN_WAIT, plan/driver.ts showPlan) and its two Hub routes (GET and POST /v1/programs/:id/plan).
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: six lanes write legs at once and no fixture owns the plan step; join it to a suite with one line in
// tests/min/decompose-and-intake.sh. No model, no network: the planner and the part runner are stubs, git and the program record are real. LOKI_PLAN_WAIT is 3s or 30s.
// Usage: bun plan-wait.ts <repo root> <temp dir>   (run it with a throwaway HOME)
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), LK = join(ROOT, "loki-ts/src"), CP = join(ROOT, "packages/control-plane/src");
process.env.HOME = join(T, "home"); mkdirSync(join(T, "home", ".loki", "dashboard"), { recursive: true });
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json"); process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; process.env.LOKI_CONTROL = "0";
for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR", "LOKI_QUEUE", "LOKI_PLAN_WAIT", "LOKI_CONFIRM", "LOKI_GOAL_ID", "LOKI_CHANGE_ID", "LOKI_HUB_GOAL_REQUEST"]) delete process.env[k];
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
const start = (R: string, goal: string, plan: any, run: any, env: NodeJS.ProcessEnv, waits?: number[], askPerson: ((text: string) => Promise<string>) | null = null,
  opts: { fresh?: boolean; noPr?: boolean; out?: (text: string) => void; assignmentCurrent?: (request: unknown) => boolean;
    retainAssignedOutput?: (request: unknown) => Promise<boolean>;
    runCheck?: (cwd: string, cmd: string, argv?: string[]) => Promise<{exitCode: number; stdout: string; stderr: string}> } = {}) => dr.startProgram({ repoDir: R, fresh: opts.fresh, noPr: opts.noPr ?? true, provider: "claude", goal, explicit: true, env: { ...process.env, LOKI_E10_NO_PROGRESS_ROUNDS: "2", ...env },
  inject: { plan, runner: run, assignmentCurrent: opts.assignmentCurrent, retainAssignedOutput: opts.retainAssignedOutput,
    sleep: (ms: number) => { waits?.push(ms); return sleep(ms); }, out: opts.out ?? (() => {}), askPerson, landDeps: async () => [], verifyReceipt: async () => ({ verdict: "VERIFIED", reasons: [] }), runTests: () => 1, reprove, runCheck: opts.runCheck ?? (goal.includes("Customer examples:") ? undefined : async () => ({ exitCode: 0 })), read: async (o: any) => ({ lines: o.goal.split("\n").filter((l: string) => l.startsWith("- ")).map((l: string) => l.slice(2)), reading: { source: "goal", job: null, assumptions: [] }, questions: [] }) } });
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

await leg("Pi program parts bind their model and endpoint across resume and remote work", async () => {
  const { preparePart } = await import(join(LK, "commands/queue.ts"));
  const source = repo(), dir = join(T, "pi-worker"), origin = join(T, "pi-origin.git");
  const model = "openai/coder:free", driver = { LOKI_PI_MODEL: model, OPENAI_BASE_URL: "https://models.example.invalid/v1" };
  ok(dr.programModelHash(driver) !== dr.programModelHash({ ...driver, LOKI_PI_MODEL: "openai/other" }), "model pin lost on resume");
  const pin = dr.piPartPin(model, driver);
  eq(pin.model, model, "the requested Pi model");
  ok(!JSON.stringify(pin).includes("example.invalid"), "the endpoint stays on each machine");
  const request = { origin, run_id: "e10-20261230T000000Z-00e1", provider: "pi", slice: "do it", issue: { title: "One", body: "Do one" }, ...pin };
  const worker = { ...process.env, ...driver, LOKI_PI_MODEL: "openai/other" };
  const prepare = (change = {}, env = worker) => preparePart({ id: "pi", ref: "part:0123456789abcdef:one:a1", request: { ...request, ...change } }, dir, env);
  for (const change of [{ model: undefined }, { model: "a\nb" }, { model: "openai/other" }, { pi_target_sha256: undefined }])
    ok((await prepare(change)).fail?.includes("Pi"), "bad pin refused before cloning");
  ok((await prepare({}, { ...worker, OPENAI_BASE_URL: "https://different.example.invalid/v1" })).fail?.includes("Pi"), "custom endpoint mismatch refused");
  ok(!existsSync(dir), "refusals leave no worker checkout");
  g(source, "init", "-q", "--bare", origin);
  g(source, "push", "-q", origin, "HEAD:refs/heads/loki/p-0123456789abcdef/one/a1");
  const clone = join(dir, "parts", createHash("sha256").update(origin).digest("hex").slice(0, 16));
  mkdirSync(dirname(clone), { recursive: true });
  g(source, "clone", "-q", "--no-checkout", origin, clone);
  g(clone, "config", "user.name", "Fixture");
  g(clone, "config", "user.email", "fixture@example.invalid");
  const part = await prepare();
  eq([part.env?.LOKI_PROVIDER, part.env?.LOKI_PI_MODEL], ["pi", model], part.fail ?? "remote part keeps the driver's Pi model");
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
    if (prompt.includes("this agreement")) return "";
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

await leg("W0w delegated writers require the original complete ordered roster and live authority", async () => {
  const R = repo(), peer = repo(), host = "github.enterprise.test";
  const env = { ...process.env, GH_HOST: host, LOKI_WORKSPACES: "1" };
  g(R, "remote", "add", "origin", `https://${host}/shop/orders.git`);
  g(peer, "remote", "add", "origin", `https://${host}/shop/returns.git`);
  for (const dir of [R, peer]) {
    writeFileSync(join(dir, ".gitignore"), ".loki/\n");
    g(dir, "add", ".gitignore"); g(dir, "commit", "-qm", "ignore local runtime data");
  }
  writeFileSync(join(R, "loki.yaml"), `workspaces:
  orders:
    repos: [{repo: shop/orders, path: .}, {repo: shop/returns, path: "${peer}"}]
    integration: {proof: {script: examples.sh, assertion: order}}
`);
  writeFileSync(join(R, "examples.sh"), "exit 1\n");
  g(R, "add", "loki.yaml", "examples.sh"); g(R, "commit", "-qm", "pinned proof");
  const members = rg.prospectiveWorkspaceWriters(R, env);
  ok(members, "clean declared writer roster");
  eq(members.map((m: { alias: string; repo: string; base_sha: string }) => [m.alias, m.repo, m.base_sha]), [
    [".", "shop/orders", g(R, "rev-parse", "HEAD")], ["returns", "shop/returns", g(peer, "rev-parse", "HEAD")],
  ], "ordered current checkout bases");
  const pin = rg.workspaceWriterDigest(members);
  ok(pin, "writer pin");
  eq(rg.workspaceWriterDigest([...members].reverse()), null, "noncanonical order");
  eq(rg.workspaceWriterDigest(members.slice(0, 1)), null, "missing writer");
  eq(rg.workspaceWriterDigest([members[0], { ...members[1], repo: "shop/orders" }]), null, "duplicate repository");
  const seal = await import(join(LK, "util/composite_seal.ts"));
  const approval = { revision: "d".repeat(64), members };
  const rows = members.map((m: { alias: string; repo: string; base_sha: string }, i: number) =>
    ({ key: m.alias, id: m.repo, base: m.base_sha, head: String(i + 4).repeat(40) }));
  const proof = { script_sha256: "e".repeat(64), assertion: "order", essential: ["shop/orders", "shop/returns"] };
  const evidence = { name: "orders", revision: approval.revision, pull_requests: false, members: rows, proof, observations: [] };
  const steps = rows.map((m: { key: string; id: string; head: string }) =>
    ({ name: m.key, origin: m.id, base: "main", head: m.head, proofs: [{ phase: null }] }));
  const heads = seal.workspaceWriterHeadsDigest(pin, approval, evidence, steps);
  ok(heads, "head vector matches the approved writer set");
  eq(seal.workspaceWriterHeadsDigest(pin, approval, { ...evidence, members: [...rows].reverse() }, [...steps].reverse()),
    heads, "head digest uses roster order");
  eq(seal.workspaceWriterHeadsDigest(pin, approval, evidence, steps.slice(0, 1)), null, "partial results do not qualify");
  eq(seal.workspaceWriterHeadsDigest(pin, approval, { ...evidence, proof: { ...proof, essential: ["shop/orders"] } }, steps),
    null, "both writers must be independently essential to the joint proof");
  eq(seal.workspaceWriterHeadsDigest(pin, approval, { ...evidence, members: [rows[0], { ...rows[1], base: "f".repeat(40) }] }, steps),
    null, "observed base must be the original approved commit");
  const invocation = randomUUID(), goal_sha256 = rg.programKey(GOAL);
  const request = { request_ref: invocation, owner: "owner", goal_sha256,
    checkout_sha256: createHash("sha256").update(realpathSync(R)).digest("hex"),
    assignment: { owner: "operator", request_ref: "req-" + invocation, expectation_sha256: "a".repeat(64),
      assignment_sha256: "b".repeat(64), workspace_sha256: pin } };
  eq(rg.hubGoalRequest(request, R, GOAL), request, "writer pin retained");
  eq(rg.hubGoalRequest({ ...request, assignment: { ...request.assignment, receiver_sha256: "c".repeat(64) } }, R, GOAL), null,
    "receiver cannot be promoted to a writer");
  const plan = planner([round(["L1", "L2"])]), run = runner();
  const asked = { ...env, LOKI_HUB_GOAL_REQUEST: JSON.stringify(request) };
  await start(R, GOAL, plan, run, asked);
  eq(plan.briefs, [], "writer roster is no evidence of a live grant");
  writeFileSync(join(peer, "README.md"), "dirty peer\n");
  eq(rg.prospectiveWorkspaceWriters(R, env), null, "dirty peer cannot be admitted");
  await start(R, GOAL, plan, run, asked, undefined, null, { assignmentCurrent: () => true });
  eq(plan.briefs, [], "live authority cannot replace a pinned checkout");
  eq(run.calls, [], "refused starts dispatch no worker");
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

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const ownerRequest = (R: string) => ({ request_ref: randomUUID(), owner: "owner", goal_sha256: rg.programKey(GOAL), checkout_sha256: hash(realpathSync(R)) });
const expected = (request: ReturnType<typeof ownerRequest>) => ({
  goal_sha256: request.goal_sha256, request_ref: request.request_ref, owner: request.owner, metric: "errors",
  baseline: 3, direction: "decrease", target: 0, window_seconds: 60,
});

await leg("W5b linked local plan survives a timeout and resumes once after losing the pinned Go reply", async () => {
  const R = repo(), request = ownerRequest(R), target = expected(request), outcome = rg.outcomeId(target);
  const planned = planner([round(["L1", "L2"]), DONE]), built = runner(), waits: number[] = [], output: string[] = [];
  const run = async (text: string, opts: any) => {
    eq([opts.pr, opts.env.LOKI_HUB_GOAL_REQUEST, rg.hubPlanConsent(rec(R), outcome)], [false, undefined, "approved"], "only approved work reaches the runner");
    return built(text, opts);
  };
  const plan = (o: any) => {
    eq(o.env.LOKI_HUB_GOAL_REQUEST, undefined, "the transport binding cannot reach the planner");
    return planned(o);
  };
  const launch = (env: NodeJS.ProcessEnv) => start(R, GOAL, plan, run, env, waits, null, { noPr: false, out: s => output.push(s) });
  eq(await launch({ LOKI_HUB_GOAL_REQUEST: JSON.stringify(request), LOKI_PLAN_WAIT: "1s" }), ir.EXIT_WAIT, "elapsed wait holds");
  ok(waits.length && waits[0]! <= 1000, "the linked driver polled before holding");
  const q = rec(R);
  eq([q.plan.shown.until, q.asks.at(-1).answered, q.wanted, q.publish, built.calls], [null, null, "held", undefined, []], "the owner can still decide");
  ok(output.some(line => /Pull request publication is off/.test(line)), "the local-only choice is disclosed");
  for (const text of ["go", "yes", "build it"]) ok(typeof await ba.recordProgramAnswer(R, text, "loki answer") === "string", "plain text cannot approve");
  const p = rg.readProgram(R, GOAL), ledger = await import(join(LK, "plan/ledger.ts"));
  p.rec.answers.push({ wave: 2, at: rg.nowIso(), source: ".loki/HUMAN_INPUT.md", text: "go" });
  eq([ledger.applyAnswers(p).go, rec(R).asks.at(-1).answered], [false, null], "steering cannot close the pending plan");
  eq(await launch({ LOKI_PLAN_WAIT: "0" }), ir.EXIT_WAIT, "a bare restart is not consent");
  eq(built.calls, [], "still no dispatch");
  const pin = hash(JSON.stringify(rec(R).plan));
  const decide = (revision: string, current = true) => rg.recordPlanAnswer(p.path, request.goal_sha256, revision, "go",
    "the owner in the Loki Hub", (record: any) => current ? hash(JSON.stringify(record.plan)) : null, { outcome: target });
  eq([decide(hash("old plan")), decide(pin, false), rg.programOutcomePresent(p)], ["changed", "changed", false], "stale or withdrawn revision cannot attach");
  const expired = rg.readProgram(R, GOAL);
  const shown = expired.rec.plan.shown;
  expired.rec.plan.shown = { ...shown, until: new Date(0).toISOString() };
  rg.writeProgram(p.path, expired.rec);
  eq(decide(hash(JSON.stringify(expired.rec.plan))), "changed", "expired display cannot authorize execution");
  expired.rec.plan.shown = shown;
  rg.writeProgram(p.path, expired.rec);
  eq([decide(pin), decide(pin), rg.hubPlanConsent(rec(R), outcome)], ["ok", "same", "recorded"], "reply loss retains one unconsumed Go");
  eq(rec(R).answers.filter((a: any) => a.plan_revision).length, 1, "one decision");
  ok(rg.bindExecutionOutcome(rg.readProgram(R, GOAL)) !== null, "pending approval cannot dispatch");
  eq(await launch({}), 0, "the resumed driver completes under the original request");
  const done = rec(R);
  eq([done.hub_request, done.outcome_boundary, rg.hubPlanConsent(done, outcome), built.calls, done.publish], [request, outcome, "approved", ["a"], undefined], "the applied decision permits one local build");
  const context = { opened_at: done.first_opened, plan_sha256: done.plan.sha256, frozen_sha256: done.frozen.sha256,
    ...rg.hubApproval(done, outcome) };
  const signedGoal = { goal_sha256: done.spec_sha256, expectation_sha256: outcome, goal_context: context };
  ok(rg.matchesHubApproval(done, signedGoal), "the original scope and decision agree");
  for (const changed of [undefined, hash("other decision")])
    ok(!rg.matchesHubApproval(done, { ...signedGoal, goal_context: { ...context, hub_plan_sha256: changed } }),
      "missing or changed signed consent cannot become a legacy goal");
  ok(!rg.matchesHubApproval({ ...done, hub_request: undefined, answers: [] }, signedGoal), "removed local owner and answers cannot unlock delivery");
  ok(rg.matchesHubApproval({ answers: [] }, { goal_sha256: done.spec_sha256 }), "unlinked legacy goal has no Hub decision");
  for (const change of [(r: any) => r.frozen.revision++, (r: any) => r.waves[0].parts.a.slice += " changed",
      (r: any) => r.plan.technical.structure = "other", (r: any) => r.answers.at(-1).plan_revision = hash("another")]) {
    const altered = structuredClone(done);
    change(altered);
    eq(rg.hubPlanConsent(altered, outcome), "awaiting", "edited evidence cannot inherit the reviewed decision");
  }
});

const assignedGoal = (R: string) => {
  const root = ownerRequest(R), target = { ...expected(root), owner: "orders-operator", request_ref: "req-" + root.request_ref,
    observer: { public_key: "a".repeat(64), max_age_s: 120, min_samples: 2, target: "orders", environment: "staging" } };
  const id = rg.outcomeId(target), assignment = { owner: target.owner, request_ref: target.request_ref, expectation_sha256: id, assignment_sha256: hash("lease, grant and claim") };
  const request = { ...root, assignment };
  const live = (seen: unknown) => JSON.stringify(seen) === JSON.stringify(request);
  return { root, target, id, assignment, request, live };
};

await leg("W5c the owner cannot substitute a different operator assignment, metric or observer", async () => {
  const R = repo(), { root, target, id, assignment, request, live } = assignedGoal(R);
  const plan = planner([round(["L1", "L2"])]), run = runner();
  const launch = (link?: unknown, assignmentCurrent?: (request: unknown) => boolean) =>
    start(R, GOAL, plan, run, { LOKI_HUB_GOAL_REQUEST: JSON.stringify(link), LOKI_PLAN_WAIT: "go" }, undefined, null, { assignmentCurrent });
  eq(await launch(request), 2, "the request cannot authorize its own lease");
  eq([!!rg.readProgram(R, GOAL), plan.briefs, run.calls], [false, [], []], "no program, planning or work before the live lease check");
  eq(await launch(request, live), ir.EXIT_WAIT, "a delegated request also waits for an explicit decision");
  const p = rg.readProgram(R, GOAL), pin = hash(JSON.stringify(p.rec.plan));
  eq([p.rec.constraints.provider, p.rec.constraints.no_pr], ["claude", true], "original local provider recorded");
  eq(await start(R, GOAL, plan, run, { LOKI_MODEL_OVERRIDE: "changed-model" }, undefined, null, { assignmentCurrent: live }),
    2, "a model change cannot inherit the assigned run");
  for (const patch of [{ owner: "owner" }, { request_ref: root.request_ref }, { assignment_sha256: "0".repeat(64) },
      { assignment_sha256: hash("another lease") }, { expectation_sha256: hash("another expectation") }, { extra: true }])
    eq(await launch({ ...root, assignment: { ...assignment, ...patch } }, () => true), 2, "changed assignment refused");
  eq(await launch(root), 2, "the original operator assignment cannot be removed");
  const decide = (outcome: unknown) => rg.recordPlanAnswer(p.path, root.goal_sha256, pin, "go", "the owner in the Loki Hub", () => pin, { outcome });
  const file = join(R, "expected.json");
  for (const patch of [{ owner: root.owner }, { request_ref: root.request_ref }, { window_seconds: 10 },
      { observer: { ...target.observer, public_key: "b".repeat(64) } }]) {
    const wrong = { ...target, ...patch };
    eq(decide(wrong), "outcome_changed", "the Go must match the entire delegated metric");
    writeFileSync(file, JSON.stringify(wrong), { mode: 0o600 });
    const error = await rg.attachProgramOutcome(R, file).then(() => "", (e: Error) => e.message);
    ok(/original local Hub request/.test(error), "CLI attachment must enforce the same binding");
  }
  eq([rg.programOutcomePresent(p), rec(R).answers.length, run.calls], [false, 0, []], "no inferred approval or dispatch");
  eq(decide(target), "ok", "the operator remains accountable for the matching metric");
  const stored = await rg.programOutcome(rg.readProgram(R, GOAL));
  ok(stored?.id === id && rg.hubGoalMatches(request, stored), "the stored projection verifies against the original assignment");
  const replaced = rec(R);
  replaced.hub_request.assignment.assignment_sha256 = hash("replaced");
  eq([rg.hubPlanConsent(rec(R), id), rg.hubPlanConsent(replaced, id), run.calls], ["recorded", "awaiting", []], "a changed lease cannot inherit the pending Go");
  eq(await launch(), 2, "a bare resume cannot apply the pending Go without the worker");
  eq(await start(R, GOAL, plan, run, {}, undefined, null, { fresh: true }), 2, "a fresh restart cannot discard the active assignment");
  eq(await launch(request, () => false), 2, "an expired lease cannot resume");
  eq(await launch(undefined, () => { throw new Error("worker grant is gone"); }), 2, "an unavailable grant cannot resume");
  eq(rg.hubPlanConsent(rec(R), id), "recorded", "denied resumes leave the pending decision alone");
  eq(await launch(undefined, seen => live(seen) && rg.hubPlanConsent(rec(R), id) !== "approved"), ir.EXIT_WAIT, "revocation between Go and dispatch holds");
  eq([rg.hubPlanConsent(rec(R), id), run.calls], ["approved", []], "consent cannot replace a current worker assignment");
  eq(await launch(), 2, "bare resume with applied Go cannot dispatch");
  const tip = g(R, "rev-parse", rec(R).branch);
  eq(await launch(undefined, seen => live(seen) && !run.calls.length), ir.EXIT_WAIT, "revocation after the isolated run blocks its merge");
  eq([run.calls, g(R, "rev-parse", rec(R).branch), !!rec(R).complete], [["a"], tip, false], "the revoked worker did no integration and did not finish");
});

await leg("W5d delegated work stays in one checkout and each new set of orders needs its own Go", async () => {
  const R = repo(), { request, target, id, live } = assignedGoal(R), run = runner(), lines = ["L1", "L2"];
  const host = "github.enterprise.test:8443";
  g(R, "remote", "add", "origin", "https://" + host + "/shop/orders.git");
  const plan = planner([{ ...round(lines), orders: [{ ...ORD("outside", lines), repo: "web" }] },
    round(lines), { orders: [ORD("b", lines)] }, DONE]);
  const launch = () => start(R, GOAL, plan, run, { GH_HOST: host, LOKI_HUB_GOAL_REQUEST: JSON.stringify(request), LOKI_PLAN_WAIT: "go" },
    undefined, null, { noPr: false, assignmentCurrent: live });
  eq(await launch(), ir.EXIT_WAIT, "a sibling checkout cannot join the assignment");
  ok(/original checkout/.test(rec(R).stop_reason) && !rec(R).waves.length && !run.calls.length, "held before an outside order could be approved");
  eq(await launch(), ir.EXIT_WAIT, "the first local proposal waits");
  const revision = (r: any) => hash(JSON.stringify([r.plan, r.asks.at(-1).id]));
  const decide = (pin: string, choice: object) => rg.recordPlanAnswer(rg.programRecordPath(R, GOAL), request.goal_sha256,
    pin, "go", "the owner in the Loki Hub", revision, choice);
  const first = revision(rec(R));
  eq(decide(first, { outcome: target }), "ok", "initial approval");
  eq(await launch(), ir.EXIT_WAIT, "same product plan and an additional order still need a new Go");
  eq([run.calls, rg.hubPlanConsent(rec(R), id)], [["a"], "awaiting"], "no automatic dispatch of later work");
  eq(decide(first, { outcome: target }), "changed", "a lost reply cannot reapply the first approval to order b");
  eq(decide(revision(rec(R)), { outcome_id: id }), "ok", "the new orders keep the original agreement");
  eq(await launch(), 0, "closing checks alone do not request a third approval");
  eq([run.calls, rec(R).answers.length, rec(R).complete, rec(R).publish], [["a", "b"], 2, true, undefined], "only the two reviewed orders ran");
  const done = rec(R), dir = rg.programRecordPath(R, GOAL).replace(/\.json$/, ".composite");
  const statement = JSON.parse(readFileSync(join(dir, "composite.json"), "utf8")), [step] = statement.steps;
  ok(statement.verification?.jwt && rg.matchesHubApproval(done, statement), "the signed composite retains owner consent");
  eq([statement.steps.length, step.origin, step.branch, step.base, step.head, done.label_on.base, done.label_on.tree],
    [1, "shop/orders", done.branch, "main", g(R, "rev-parse", done.branch), g(R, "rev-parse", "main"), step.head],
    "the invocation's exact enterprise host, target and tested program commit survive sealing");
  const parts = done.waves.flatMap((wave: any) => Object.values(wave.parts));
  for (const proof of step.proofs) {
    const bytes = readFileSync(join(dir, proof.receipt));
    const own = parts.find((part: any) => part.id === proof.part);
    ok(bytes.equals(readFileSync(resolve(R, own.result.receipt))) && hash(bytes.toString("utf8")) === proof.receipt_sha256,
      "the composite copies the original part receipt unchanged");
  }
});

await leg("W5e a new commit with the same tree cannot replace the single repository tested at close", async () => {
  const R = repo(), { request, target, live } = assignedGoal(R), run = runner(), plan = planner([round(["L1", "L2"]), DONE]);
  const host = "github.enterprise.test", file = rg.programRecordPath(R, GOAL);
  g(R, "remote", "add", "origin", "https://" + host + "/shop/orders.git");
  let changed = false;
  const launch = () => start(R, GOAL, plan, run, { GH_HOST: host, LOKI_HUB_GOAL_REQUEST: JSON.stringify(request), LOKI_PLAN_WAIT: "go" },
    undefined, null, { assignmentCurrent: seen => {
      if (!live(seen)) return false;
      const state = existsSync(file) && rec(R);
      if (!changed && state && state.waves.some((wave: any) => Object.values(wave.parts).some((part: any) => part.closing))) {
        const ref = "refs/heads/" + state.branch, tip = g(R, "rev-parse", ref);
        const other = g(R, "commit-tree", g(R, "rev-parse", tip + "^{tree}"), "-p", tip, "-m", "unreviewed commit");
        g(R, "update-ref", ref, other, tip);
        changed = true;
      }
      return true;
    } });
  eq(await launch(), ir.EXIT_WAIT, "approval required");
  const revision = (r: any) => hash(JSON.stringify([r.plan, r.asks.at(-1).id]));
  eq(rg.recordPlanAnswer(file, request.goal_sha256, revision(rec(R)), "go", "the owner in the Loki Hub", revision, { outcome: target }),
    "ok", "one reviewed order");
  eq(await launch(), ir.EXIT_WAIT, "moved program ref holds even with the same file bytes");
  eq([changed, run.calls, !!rec(R).complete, !!rec(R).label_on, existsSync(file.replace(/\.json$/, ".composite/composite.json"))],
    [true, ["a"], false, false, false], "the later ref acquires neither a label nor a signed seal");
});

// ---- the Hub routes ----
await leg("W5writers delegated build needs both approved writer trees before a signed local result", async () => {
  const host = "github.enterprise.test";
  const env = { ...process.env, GH_HOST: host, LOKI_WORKSPACES: "1", LOKI_PLAN_WAIT: "go" };
  const seal = await import(join(LK, "util/composite_seal.ts"));
  const localCheck = async (cwd: string, cmd: string, argv?: string[]) => {
    const child = argv ? spawnSync(argv[0]!, argv.slice(1), { cwd, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" })
      : spawnSync("/bin/sh", ["-c", cmd], { cwd, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    return { exitCode: child.status ?? 127, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
  };
  const setup = (receiver = false, order = {}) => {
    const R = repo(), peer = repo();
    for (const [dir, slug] of [[R, "shop/orders"], [peer, "shop/returns"]] as const) {
      g(dir, "remote", "add", "origin", `https://${host}/${slug}.git`);
      writeFileSync(join(dir, ".gitignore"), ".loki/\n");
      g(dir, "add", ".gitignore"); g(dir, "commit", "-qm", "local runtime stays untracked");
    }
    if (receiver) {
      writeFileSync(join(peer, "b.txt"), "read-only contract\n");
      g(peer, "add", "b.txt"); g(peer, "commit", "-qm", "pinned receiver contract");
    }
    writeFileSync(join(R, "loki.yaml"), `workspaces:
  orders:
    repos: [{repo: shop/orders, path: .}, {repo: shop/returns, path: "${peer}", after: [shop/orders]}]
    integration: {proof: {script: joint.sh, assertion: both amounts are handled}}
`);
    writeFileSync(join(R, "joint.sh"), `if [ -f a.txt ] && [ -f "$LOKI_WS_DIR_SHOP_RETURNS/b.txt" ]; then
  printf '%s\\n' 'PASS both amounts are handled'
else
  printf '%s\\n' 'FAIL both amounts are handled'
  exit 1
fi
`);
    g(R, "add", "loki.yaml", "joint.sh"); g(R, "commit", "-qm", "approved side-by-side assertion");
    const members = rg.prospectiveWorkspaceWriters(R, env), shared = members?.[1];
    const pin = receiver && shared ? rg.receiverDigest(shared.host, shared.repo, shared.base_ref, shared.start_sha) :
      members && rg.workspaceWriterDigest(members);
    ok(pin && shared, "the exact paired checkouts are pinned");
    const { request: base, target, id } = assignedGoal(R);
    const request = { ...base, assignment: { ...base.assignment, ...(receiver ? { receiver_sha256: pin } : { workspace_sha256: pin }) } };
    const built = runner();
    const plan = planner([receiver ? { ...round(["L1", "L2"]), orders: [{ ...ORD("a", ["L1", "L2"]), ...order }] } : { ...round(["L1", "L2"]), technical: { ...TECH,
      interfaces: [{ name: "orders", between: [".", "returns"], contract: "both amounts are handled" }] },
      orders: [ORD("a", ["L1"]), { ...ORD("b", ["L2"]), repo: "returns", depends_on: ["a"], inputs: [{ from: "a", what: "the amounts", interface: "orders" }] }] }, DONE]);
    const live = (value: unknown) => JSON.stringify(value) === JSON.stringify(request);
    const progress: string[] = [], inputs: unknown[] = [];
    const confined = (opts: any) => {
      eq([opts.env.LOKI_WORKSPACES, opts.env.LOKI_KNOWLEDGE, opts.env.LOKI_WS_DIR_SHOP_RETURNS,
        opts.env.LOKI_WORKSPACE_DIRS, opts.env.LOKI_HUB_GOAL_RECEIVER], ["0", "0", undefined, undefined, undefined],
        "the verifier alone receives workspace configuration");
    };
    const planning = (opts: any) => {
      if (receiver) {
        confined(opts);
        eq([opts.program.recordPath, opts.program.repos, opts.program.order], [null, undefined, undefined],
          "paired planning cannot introduce the private record, checkouts or order hints");
        inputs.push(opts.program);
      }
      return plan(opts);
    };
    const attempt = (task: string, opts: any) => {
      if (receiver) {
        confined(opts);
        const issue = JSON.parse(readFileSync(opts.env.LOKI_E10_ISSUE_JSON, "utf8"));
        eq(issue.order_context, undefined, "no map of workspace configuration in the primary task");
        inputs.push(task, issue);
      }
      return built(task, opts);
    };
    const launch = (link: unknown, authority = live, noPr = true, retainAssignedOutput?: (request: unknown) => Promise<boolean>) =>
      start(R, GOAL, planning, attempt, { ...env, LOKI_HUB_GOAL_REQUEST: JSON.stringify(link),
        ...(receiver ? { LOKI_WS_DIR_SHOP_RETURNS: peer, LOKI_WORKSPACE_DIRS: JSON.stringify({ "shop/returns": peer }),
          LOKI_HUB_GOAL_RECEIVER: "shop/returns" } : {}) }, undefined, null,
        { noPr, assignmentCurrent: authority, runCheck: localCheck, retainAssignedOutput, out: text => progress.push(text) });
    const file = rg.programRecordPath(R, GOAL).replace(/\.json$/, ".composite/composite.json");
    const revision = (r: any) => hash(JSON.stringify([r.plan, r.asks.at(-1)?.id, r.workspace_approval]));
    const decide = () => rg.recordPlanAnswer(rg.programRecordPath(R, GOAL), request.goal_sha256, revision(rec(R)), "go",
      "the owner in the Loki Hub", revision, { outcome: target }, env);
    return { R, peer, members, request, live, id, launch, built, file, decide, peerHead: shared!.start_sha,
      briefs: plan.briefs as string[], progress, inputs };
  };
  const good = setup();
  eq(await good.launch(good.request), ir.EXIT_WAIT, "initial owner start waits for agreement and Go");
  eq(rec(good.R).workspace_approval.members, good.members, "displayed writer roster is exact");
  eq(good.built.calls, [], "no writes before approval");
  eq(good.decide(), "ok", "the owner approves both reviewed orders and exact agreement");
  eq(good.decide(), "same", "a lost Go response reopens the original decision");
  const { workspace_sha256: _omitted, ...missing } = good.request.assignment;
  for (const assignment of [missing, { ...good.request.assignment, workspace_sha256: hash("another grant") }])
    eq(await good.launch({ ...good.request, assignment }, () => true), 2, "replacing or removing the roster cannot inherit Go");
  eq(good.built.calls, [], "altered writer identity did not dispatch");
  let retained = 0;
  eq(await good.launch(good.request, good.live, true, async request => {
    const record = rec(good.R), statement = JSON.parse(readFileSync(good.file, "utf8"));
    eq([request, record.complete, statement.verdict], [good.request, true, "VERIFIED"], "handoff receives the exact finished goal and signed result");
    ok(statement.verification?.jwt && rg.matchesHubApproval(record, statement), "the retained seal corroborates the displayed Go");
    retained++;
    return true;
  }), 0, "the real local driver closes the two-writer goal after retention");
  eq(retained, 1, "the engine offers the sealed output once");
  eq(good.built.calls, ["a", "b"], "both reviewed repositories receive exactly one work order");
  ok(good.briefs[0]?.includes(good.peer), "the second approved writer remains in the planner's scope");
  const complete = rec(good.R), signed = JSON.parse(readFileSync(good.file, "utf8"));
  eq([complete.complete, complete.outcome_boundary, complete.answers.length, complete.publish],
    [true, good.id, 1, undefined], "stable agreement, one Go and no publication");
  eq(signed.goal_context.workspace_sha256, good.request.assignment.workspace_sha256, "signed writer roster");
  eq(signed.verdict, "VERIFIED", "joint verified statement");
  ok(signed.verification?.jwt && rg.matchesHubApproval(complete, signed), "retained signed statement pins the applied Go");
  eq(signed.workspace.observations.map((r: any) => [r.phase, r.without ?? null, r.result]),
    [["base", null, "assertion"], ["final", null, "pass"], ["without", "shop/orders", "assertion"], ["without", "shop/returns", "assertion"]],
    "real shell assertion on baseline, both changed heads and each removal");
  ok(seal.workspaceWriterHeadsDigest(good.request.assignment.workspace_sha256, complete.workspace_approval, signed.workspace, signed.steps),
    "both changed heads belong to the original roster");
  for (const [dir, key] of [[good.R, "."], [good.peer, "returns"]] as const) {
    const member = signed.workspace.members.find((m: any) => m.key === key);
    eq([g(dir, "rev-parse", complete.branch), g(dir, "rev-parse", "main")], [member.head, member.base],
      "local program ref is the checked change and base stays untouched");
  }

  const interrupted = setup();
  eq(await interrupted.launch(interrupted.request), ir.EXIT_WAIT, "second independent plan awaits Go");
  eq(interrupted.decide(), "ok", "approve before simulating a lost grant");
  const main = g(interrupted.R, "rev-parse", "main"), branch = rec(interrupted.R).branch;
  await interrupted.launch(interrupted.request, value => interrupted.live(value) &&
    g(interrupted.R, "rev-parse", branch) === main);
  ok(g(interrupted.R, "rev-parse", branch) !== main, "grant is lost after first writer ref changes");
  eq(interrupted.built.calls, ["a"], "the second writer cannot start after revocation");
  eq([rec(interrupted.R).complete, existsSync(interrupted.file)], [false, false], "the partial effect cannot produce a signed result");
  eq(await interrupted.launch(interrupted.request), 2, "restart needs explicit reconciliation of partial effects");
  eq(interrupted.built.calls, ["a"], "reopening does not dispatch a duplicate");

  const paired = setup(true);
  eq(await paired.launch(paired.request, paired.live, false), 2, "receiver assignment cannot authorize publication");
  eq(await paired.launch(paired.request), ir.EXIT_WAIT, "one writer and a read-only peer wait for the original Go");
  eq(paired.decide(), "ok", "approve the exact writable checkout and peer reference");
  g(paired.peer, "commit", "--allow-empty", "-qm", "same receiver tree at a different commit");
  eq(await paired.launch(paired.request), 2, "a different peer commit cannot inherit the decision");
  eq([paired.built.calls, existsSync(paired.file)], [[], false], "no dispatch or seal on changed scope");
  g(paired.peer, "reset", "--hard", paired.peerHead);
  eq(await paired.launch(paired.request), 0, "the unchanged read-only peer admits the original joint proof");
  const receiverRecord = rec(paired.R), receiverSeal = JSON.parse(readFileSync(paired.file, "utf8"));
  eq([paired.built.calls, receiverRecord.complete, receiverSeal.verdict, receiverSeal.workspace.pull_requests,
    receiverSeal.goal_context.receiver_sha256, receiverSeal.steps.map((s: { name: string; origin: string }) => [s.name,s.origin])],
    [["a"], true, "VERIFIED", false, paired.request.assignment.receiver_sha256, [[".", "shop/orders"]]],
    "only the authorized primary receives work, with the actual enterprise origin preserved");
  eq(receiverSeal.workspace.members.find((m: { id: string }) => m.id === "shop/returns"),
    { id: "shop/returns", key: "returns", base: paired.peerHead, head: paired.peerHead }, "no changed or expanded receiver step");
  eq([paired.briefs.length, paired.inputs.length], [2, 4], "both rounds and the primary runner were observed");
  const supplied = JSON.stringify([paired.briefs, paired.inputs, paired.progress]);
  ok(paired.briefs.every(text => text.includes("Work only in the current repository")) &&
    ![paired.peer, "shop/returns", "LOKI_WS_DIR_SHOP_RETURNS", "the others are", "workspace_approval",
      rg.programRecordPath(paired.R, GOAL)].some(text => supplied.includes(text)), "no receiver coordinates or raw goal record in model inputs or progress");
  ok(!existsSync(rg.programRecordPath(paired.R, GOAL).replace(/\.json$/, ".pr-body.md")),
    "no unpublished draft containing the private verification roster");
  for (const outside of [{ repo: "shop/returns" }, { needs: ["returns"] }, { files: ["../other/b.txt"] }, { files: [] }]) {
    const blocked = setup(true, outside);
    eq(await blocked.launch(blocked.request), ir.EXIT_WAIT, "outside or unspecified primary scope held");
    eq([blocked.built.calls, rec(blocked.R).waves.length, existsSync(blocked.file)], [[], 0, false],
      "no writable peer order, runner or seal");
  }
  const excess = setup(true, { files: ["reviewed.txt"] });
  eq(await excess.launch(excess.request), ir.EXIT_WAIT, "only the displayed primary path is approved");
  eq(excess.decide(), "ok", "approve a bounded primary order");
  eq(await excess.launch(excess.request), ir.EXIT_WAIT, "unreviewed a.txt cannot land");
  eq(await excess.launch(excess.request), ir.EXIT_WAIT, "the same approval cannot retry an expanded scope");
  eq([excess.built.calls, rec(excess.R).waves[0].parts.a.write_scope, existsSync(excess.file),
    g(excess.R, "rev-parse", rec(excess.R).branch), g(excess.peer, "rev-parse", "HEAD")],
    [["a"], ["reviewed.txt"], false, g(excess.R, "rev-parse", "main"), excess.peerHead], "both refs stay unchanged after one rejected attempt");
  const partial = setup(true);
  eq(await partial.launch(partial.request), ir.EXIT_WAIT, "independent original plan waits for Go");
  eq(partial.decide(), "ok", "retain the exact approval before discovering a partial result");
  mkdirSync(dirname(partial.file), { recursive: true });
  writeFileSync(join(dirname(partial.file), "retained"), "previous partial evidence");
  eq(await partial.launch(partial.request), 2, "partial seal requires reconciliation before any dispatch");
  eq([partial.built.calls, readFileSync(join(dirname(partial.file), "retained"), "utf8")], [[], "previous partial evidence"],
    "reopening does not erase the original evidence");
  const unconfirmed = setup(true);
  let rejected = 0;
  const refuseRetention = async (request: unknown) => {
    eq([request, rec(unconfirmed.R).complete, existsSync(unconfirmed.file)], [unconfirmed.request, true, true],
      "the withheld acknowledgement follows sealing of the same assigned work");
    rejected++;
    return false;
  };
  eq(await unconfirmed.launch(unconfirmed.request, unconfirmed.live, true, refuseRetention), ir.EXIT_WAIT, "planning does not offer output");
  eq(rejected, 0, "there is no signed output before Go");
  eq(unconfirmed.decide(), "ok", "approve the original assignment");
  eq(await unconfirmed.launch(unconfirmed.request, unconfirmed.live, true, refuseRetention), ir.EXIT_WAIT,
    "unconfirmed output retention holds instead of returning success");
  eq([rejected, unconfirmed.built.calls, rec(unconfirmed.R).complete, existsSync(unconfirmed.file)], [1, ["a"], true, true],
    "the unconfirmed handoff leaves the exact seal for review and makes no second attempt");
});

const BIN = join(T, "loki-stub"); writeFileSync(BIN, `#!/bin/sh\n[ "$1" = status ] && exec "${process.execPath}" "${join(LK, "cli.ts")}" "$@"\nexit 0\n`); chmodSync(BIN, 0o755);
let n = 0;
const mk = () => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); execFileSync("git", ["init", "-q", join(dir, "repo")]); return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, startBin: BIN } as never); };
const call = async (t: ReturnType<typeof mk>, method: string, path: string, body?: unknown) => { const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }), { requestIP: () => ({ address: "127.0.0.1" }) }); const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, json, text }; };

const HUB = "A goal only the Hub route legs know\n\nAcceptance criteria:\n- one\n- two"; // another text: the same goal in two folders is two goals
await leg("W6 plan decisions pin the visible revision, replay exactly and refuse stale edits or approvals", async () => {
  const R = repo(); const p: any = rg.openProgram(R, HUB); rg.addAcceptance(p, 0, [{ text: "one" }, { text: "two" }]); const until = new Date(Date.now() + 600_000).toISOString();
  p.rec.plan = { at: rg.nowIso(), depth: { level: "light", reason: "r", by: "rule" }, product: pack(["L1", "L2"]), technical: TECH, sha256: "x", shown: { at: rg.nowIso(), on: "record", waits: true, until } };
  rg.addProgramWave(p, [{ id: "p1", title: "A", slice: "A" }]); p.rec.wanted = "running"; rg.writeProgram(p.path, p.rec); writeFileSync(join(T, "home", ".loki", "dashboard", "projects.json"), JSON.stringify({ projects: { p0: { path: R } } }));
  const id = p.rec.spec_sha256.slice(0, 16), t = mk(), g1 = await call(t, "GET", `/v1/programs/${id}/plan`);
  eq(g1.status, 200, g1.text.slice(0, 200)); eq([g1.json.waiting, g1.json.shown.until, g1.json.shown.waits, g1.json.lines.map((l: any) => l.id)], [true, until, true, ["L1", "L2"]], "GET"); ok(g1.json.how.includes("go"), "how names go");
  eq((await call(t, "GET", "/v1/programs/0123456789abcdef/plan")).status, 404, "unknown goal");
  const bad = await call(t, "POST", `/v1/programs/${id}/plan`, { change: "make it nicer" }); eq([bad.status, bad.json.code], [400, "not_a_change"], "words that are no change");
  const revision = g1.json.revision, path = `/v1/programs/${id}/plan`;
  ok(typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision), "GET pins the displayed plan");
  const unpinned = await call(t, "POST", path, { go: true });
  eq([unpinned.status, unpinned.json.code], [409, "plan_revision_required"], "unread approval refused");
  const edit = { change: "change L1: one and more", revision };
  const good = await call(t, "POST", path, edit); eq(good.status, 200, good.text.slice(0, 200)); ok(typeof good.json.applies === "string", "applies");
  eq(rg.readProgram(R, HUB)!.rec.answers.map((a: any) => [a.source, a.text]), [["the owner in the Loki Hub", "change L1: one and more"]], "written as an answer from a person, who is the one a dropped line was agreed by");
  const replay = await call(t, "POST", path, edit);
  eq([replay.status, replay.json.deduped, rg.readProgram(R, HUB)!.rec.answers.length], [200, true, 1], "lost edit reply resolves without another row");
  const stale = await call(t, "POST", path, { go: true, revision });
  eq([stale.status, stale.json.code], [409, "plan_changed"], "approval from another browser cannot cross the edit");
  const ledger = await import(join(LK, "plan/ledger.ts")), rebuilt = rg.readProgram(R, HUB)!;
  ok(ledger.applyAnswers(rebuilt).changed, "driver applies the exact pending edit");
  rebuilt.rec.plan!.shown!.at = new Date(Date.parse(rebuilt.rec.plan!.shown!.at) + 1000).toISOString();
  rg.writeProgram(rebuilt.path, rebuilt.rec);
  const second = await call(t, "GET", path), fresh = second.json.revision;
  ok(second.json.waiting && typeof fresh === "string" && fresh !== revision, "newly displayed plan has a new approval pin");
  // the waiting plan is one thing that waits for a person, everywhere it is counted
  // The list names a folder it has not finished reading under "skipped" and shows its goal on a later read, so read again while one is unread.
  const row = async (): Promise<any> => {
    for (let n = 0; ; n++) {
      const list = (await call(t, "GET", "/v1/programs")).json, found = list.programs.find((x: any) => x.program_id === id);
      if (found || n === 100 || !list.skipped?.length) return found;
      await sleep(200);
    }
  };
  const { needsOfGoal } = await import(join(ROOT, "packages/control-plane/src/server/routes/needs.ts")), { goalBucket } = await import(join(ROOT, "packages/control-plane/src/server/routes/programs.ts"));
  const seen = async (): Promise<unknown[]> => { const g = await row(); return [g.plan_waits, goalBucket(g), goalBucket(g) === "needs" ? needsOfGoal({ ...g, bucket: "needs" }, () => null).map((n: any) => [n.kind, n.actions[0].label]) : []]; };
  eq(await seen(), [true, "needs", [["hold", "Look at the plan"]]], "it is counted once in Needs you");
  const key = "a".repeat(64), outcome = { goal_sha256: second.json.goal_sha256, request_ref: "order-8", owner: "orders",
    metric: "order_errors", baseline: 1, target: 0, direction: "decrease" as const, window_seconds: 1,
    observer: { public_key: key, target: "orders", environment: "staging" as const, min_samples: 2, max_age_s: 60 } };
  eq([second.json.goal_sha256, second.json.outcome_state], [p.rec.spec_sha256, "absent"], "current goal and absence of an agreement are explicit");
  const wrong = await call(t, "POST", path, { go: true, revision: fresh, outcome: { ...outcome, goal_sha256: "b".repeat(64) } });
  eq([wrong.status, wrong.json.code], [400, "bad_plan_outcome"], "cannot attach another goal's success agreement");
  const goBody = { go: true, revision: fresh, outcome }, outcomeId = rg.outcomeId(rg.outcomeInput(outcome, p.rec.spec_sha256));
  const go = await call(t, "POST", path, goBody);
  eq([go.status, go.json.outcome_id], [200, outcomeId], "go binds the visible success agreement");
  const publicPlan = (await call(t, "GET", path)).json;
  eq([publicPlan.outcome_state, publicPlan.outcome.id, publicPlan.outcome.observer.target, publicPlan.outcome.observer.public_key],
    ["confirmed", outcomeId, "orders", undefined], "confirmed agreement redacts the observer key");
  const again = await call(t, "POST", path, goBody);
  eq([again.status, again.json.deduped, rg.readProgram(R, HUB)!.rec.answers.at(-1)?.outcome_id], [200, true, outcomeId], "go recovery is idempotent");
  const without = await call(t, "POST", path, { go: true, revision: fresh });
  eq([without.status, without.json.code], [409, "plan_outcome_changed"], "retry cannot erase the approved outcome");
  const bound = rg.outcomePath(p), bytes = readFileSync(bound, "utf8");
  try {
    writeFileSync(bound, JSON.stringify({ id: "c".repeat(64), expectation: outcome }));
    eq((await call(t, "GET", path)).json.outcome_state, "invalid", "changed agreement is visible as invalid");
    eq((await call(t, "POST", path, goBody)).json.code, "plan_outcome_changed", "retry reopens the immutable agreement");
  } finally { writeFileSync(bound, bytes); }
  unlinkSync(bound);
  try {
    const missing = rg.readProgram(R, HUB)!;
    const replay = ledger.applyAnswers(missing);
    ok(replay.agreement_hold && !replay.go && !missing.rec.answers.at(-1)?.applied, "missing approved agreement cannot be consumed as go");
    ok(rg.bindExecutionOutcome(missing) !== null, "missing agreement blocks resumed dispatch");
  } finally { writeFileSync(bound, bytes); }
  const resumed = rg.readProgram(R, HUB)!;
  eq(ledger.applyAnswers(resumed).go, true, "restoring the exact agreement allows consuming the approved go");
  eq(rg.bindExecutionOutcome(resumed), null, "first dispatch pins the approved agreement");
  eq(rg.readProgram(R, HUB)!.rec.outcome_boundary, outcomeId, "execution binding survives a reopen");
  const replacement = rg.outcomeInput({ ...outcome, target: -1 }, p.rec.spec_sha256);
  try {
    writeFileSync(bound, JSON.stringify({ id: rg.outcomeId(replacement), expectation: replacement }));
    ok(rg.bindExecutionOutcome(rg.readProgram(R, HUB)!) !== null, "different canonical agreement cannot reopen the same execution");
  } finally { writeFileSync(bound, bytes); }
  { const g: any = rg.readProgram(R, HUB); g.rec.asks = [{ id: "Q1", at: rg.nowIso(), kind: "plan", text: "Look at the plan", answered: { by: "a person", at: rg.nowIso(), text: "go" } }]; rg.writeProgram(g.path, g.rec); }
  eq((await seen()).slice(0, 2), [false, "running"], "once the go was read its plan waits no more, before a part has started");
  const q: any = rg.readProgram(R, HUB); rg.startPart(q, "p1", { run_id: "e10-a1", worktree: null }); rg.writeProgram(q.path, q.rec);
  const late = await call(t, "POST", `/v1/programs/${id}/plan`, { change: "change L1: late", revision: fresh }); eq([late.status, late.json.code], [409, "plan_changed"], "after the build started");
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

// Plant: the driver reads the goal without planHold (heldJudging), or never settles it.
await leg("reading a goal asks the Hub first: a reached cap holds the goal before any model call, and what the reading cost is counted", async () => {
  const caps = await import(join(CP, "db/caps.ts")), ten = await import(join(CP, "db/tenancy.ts")), dir = join(T, "goal-cap"); mkdirSync(join(dir, "repo"), { recursive: true });
  const t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: false, token: "cap-owner", tenancy: true, owner: "ana" } as never);
  const org = ten.ownerOrg(t.db)!, at = new Date().toISOString(), e = (seq: number, type: string, data: unknown) => ({ v: 1, seq, ts: at, run: "spent", type, stage: null, data });
  const put = await t.app.fetch(new Request("http://hub/v1/ingest", { method: "POST", headers: { authorization: "Bearer cap-owner", "content-type": "application/json" }, body: JSON.stringify({ source: "s1", run_id: "spent", events: [e(0, "run.started", { provider: "claude", actor: "mia" }), e(1, "cost", { usd: 10, input_tokens: 1, output_tokens: 1 }), e(2, "run.completed", { verdict: "PARTIAL", cost_usd: 10 })] }) }));
  eq(put.status, 200, "the earlier spend arrives");
  caps.setCap(t.db, org, { scope: "person", subject: "mia", usd: 10 }, "ana");
  const R = repo(), goal = "Count what reading this goal costs"; let calls = 0;
  const read = async (o: any) => { calls++; mkdirSync(o.runDir, { recursive: true }); writeFileSync(join(o.runDir, "judgments.jsonl"), `${JSON.stringify({ key: "understand", model: "m", outcome: "ok", usd: 1.5, tokens: null, used: "model" })}\n`);
    return { lines: ["one"], reading: { source: "model", job: null, assumptions: [] }, questions: [{ question: "which", choices: ["a", "b"], default: "a" }] }; }; // the open question holds the goal before anything else is asked of a model
  const run = () => dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal, env: { HOME: process.env.HOME, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: "cap-owner" },
    inject: { read, out: () => {}, askPerson: null } });
  const real = globalThis.fetch;
  globalThis.fetch = ((u: string, i?: RequestInit) => t.app.fetch(new Request(u, i))) as unknown as typeof fetch;
  try {
    await run();
    eq(calls, 0, "no model call under a reached cap");
    ok(/mia has spent/.test(String(rg.readProgram(R, goal)?.rec.stop_reason)), `held with the Hub's sentence: ${rg.readProgram(R, goal)?.rec.stop_reason}`);
    caps.setCap(t.db, org, { scope: "person", subject: "mia", usd: 100 }, "ana");
    await run();
    eq([calls, caps.listCaps(t.db, org).reserved.map((h: { usd: number }) => h.usd)], [1, [1.5]], "read once, and its cost counts in the Hub");
    // how deep to plan is a model call of its own, the second caller of heldJudging. A goal with a limit of its own asks no model here, so the Hub cap is all.
    const oc = await import(join(LK, "features/opus_consult.ts"));
    oc.__setJudgeCallForTests(async () => ({ text: JSON.stringify({ depth: "light", reason: "small" }), usd: 0.25, outcome: "ok" }));
    try {
      await dr.startProgram({ repoDir: R, noPr: true, provider: "claude", goal: "Count what judging the depth costs", env: { HOME: process.env.HOME, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: "cap-owner" },
        inject: { read: async () => ({ lines: ["one"], reading: { source: "model", job: null, assumptions: [] }, questions: [] }), plan: async () => ({ kind: "not_now", wave: 1, cause: "no_reply", line: "stop here", resets: null }), out: () => {}, askPerson: null } });
    } finally { oc.__setJudgeCallForTests(null); }
    eq(caps.listCaps(t.db, org).reserved.map((h: { usd: number }) => h.usd).sort(), [0.25, 1.5], "the depth call counts in the Hub too");
  } finally { globalThis.fetch = real; t.close(); }
});

process.stdout.write(`${out.join("\n")}\n`);
