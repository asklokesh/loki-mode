import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Hub's goal routes (packages/control-plane/src/server/routes/programs.ts) and program: true on POST /v1/start.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: control-steer.ts owns a direction to one run and control-hub.ts the run starts; none owns a goal.
// In-process (P11 alone binds a free loopback port), no model, no network. `loki status` is a stand-in script, except in P8, P12 and P13, which ask the real one. Goal records are made by
// the program's own functions (plan/record.ts). Its HOME is <temp dir>/home. Usage: bun control-programs-routes.ts <repo root> <temp dir>
//
// Planted defects (each applied to one file after this driver was written, seen red, then restored; run 2026-12-19):
//   G1 programs.ts partRuns: the runs joined by the part's title instead of its run id: P3 red.
//   G2 programs.ts unheard: the finished check dropped: P4 "finished" red.  G3 unheard: the stopped check dropped: P4 "stopped" red.
//   G4 programs.ts steer: the single-run check dropped: P5 red.  G5 tellGoal: the direction addressed to no one (source hub): P5 "set aside" red.
//   G6 programs.ts refuse: the loopback rule dropped: P7 red.  G7 auth.ts: the stop route not declared: P7 red.
//   G8 programs.ts stop: resumes_without_progress written too: P6 red.  G9 statusReader: the limit at 99: P9 red.  G10 the kept answer dropped: P9 red.
//   G11 spawn.ts runFlags: --program not added: P10 red.  G12 start.ts: a long goal offered to the queue: P10 red.
//   G13 programs.ts GET /v1/programs: a folder that failed left out of skipped: P2 red.  G14 answer: source without the run id: P8 red.
// After the review (same way, run 2026-12-19):
//   R1 statusReader: no limit on the wait: P11 red.  R2 an earlier answer not given while a folder is slow: P9 red.
//   R3 damagedIn returns null: P12 list red.  R4 locate: a damaged record is "not on this machine": P12 red.
//   R5 askStatus: LOKI_TELEMETRY_DISABLED dropped: P1 red.  R6 reasonIn: the last line as it came: P2 red.
//   P13 is red until loki-ts/src/commands/status.ts programStatus names a stopped goal (seen red without that line and green with it).
//   To plant for P15 (night round; not run yet): statusReader reads every stamp as the same: "the record changed" red.  atRest always true: "a goal that runs is asked again" red.
//   R7 goalCheckouts: namesakes keep one name: P14 red.  R8 steer: always the inbox: P5 red.  R9 stop: one sentence for any number of parts: P6 red.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env.HOME = join(T, "home"); mkdirSync(join(T, "home", ".loki", "dashboard"), { recursive: true });
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json"); process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; process.env.LOKI_CONTROL = "0";
for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR", "LOKI_QUEUE"]) delete process.env[k];
const CP = join(ROOT, "packages/control-plane/src"), LK = join(ROOT, "loki-ts/src");
const P = await import(join(CP, "server/routes/programs.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const auth = await import(join(CP, "server/auth.ts"));
const spawnLib = await import(join(CP, "server/spawn.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const rg = await import(join(LK, "plan/record.ts"));
const steerLib = await import(join(LK, "util/steer.ts"));
const runPid = await import(join(LK, "util/run_pid.ts"));
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, () => void>)[k] = () => {};
process.stderr.write = (() => true) as typeof process.stderr.write;

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message.replace(/\n/g, " ").slice(0, 600)}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

// ---- stand-ins and records ----
const LOG = join(T, "asked.log"), BIN = join(T, "loki-stub");
// The stand-in prints <folder>/answer.txt; a folder's exit, wait and stderr come from files beside it. It logs "+" when it starts and "-" when it ends.
writeFileSync(BIN, `#!/bin/sh\necho "+ $PWD $*" >> "${LOG}"\necho "$LOKI_TELEMETRY_DISABLED" > usage-off\n[ -f wait ] && sleep "$(cat wait)"\n[ -f said ] && cat said >&2\n[ -f answer.txt ] && cat answer.txt\necho "- $PWD" >> "${LOG}"\n[ -f code ] && exit "$(cat code)"\nexit 0\n`); chmodSync(BIN, 0o755);
const REAL = join(T, "loki-real"); writeFileSync(REAL, `#!/bin/sh\nexec bun --no-env-file --config=/dev/null "${join(LK, "cli.ts")}" "$@"\n`); chmodSync(REAL, 0o755);
const asked = (): string[] => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean) : []);
const register = (dirs: string[], home = join(T, "home")) => writeFileSync(join(home, ".loki", "dashboard", "projects.json"), JSON.stringify({ projects: Object.fromEntries(dirs.map((d, i) => [`p${i}`, { path: d }])) }));
const folder = (path: string): string => { const d = join(T, "work", path); mkdirSync(d, { recursive: true }); execFileSync("git", ["init", "-q", d]); return d; };
const GOAL = "Give every list page a filter. Keep the choice after a reload.";
type Prog = { path: string; rec: any };
/** A goal of four parts: p1 done, p2 running, p3 held on a question, p4 not started. */
const goalIn = (dir: string, goal = GOAL): Prog & { id: string } => {
  const p = rg.openProgram(dir, goal) as Prog;
  rg.addAcceptance(p, 1, [{ text: "Each list page has a filter" }, { text: "The choice survives a reload" }]);
  rg.addProgramWave(p, ["Filter bar", "Saved choice", "Which pages count", "Docs"].map((title, i) => ({ id: `p${i + 1}`, title, slice: title })));
  for (const [id, run] of [["p1", "e10-a1"], ["p2", "e10-a2"], ["p3", "e10-a3"]] as const) rg.startPart(p, id, { run_id: run, worktree: null });
  Object.assign(rg.findPart(p.rec, "p1"), { state: "done", result: { verdict: "VERIFIED", rc: 0, head_sha: null, receipt: ".loki/runs/e10-a1/receipt.json" } });
  Object.assign(rg.findPart(p.rec, "p3"), { state: "held", result: { verdict: "SPEC_CONFLICT", rc: 3, head_sha: null, receipt: null } });
  p.rec.wanted = "running"; rg.writeProgram(p.path, p.rec);
  return { ...p, id: p.rec.spec_sha256.slice(0, 16) };
};
const onDisk = (p: Prog) => JSON.parse(readFileSync(p.path, "utf8"));
const edit = (p: Prog, f: Record<string, unknown>) => writeFileSync(p.path, JSON.stringify({ ...onDisk(p), ...f }));
/** What the stand-in answers for a goal: the ProgramStatus fields the route and the page read. */
const says = (dir: string, p: Prog & { id: string }, extra: Record<string, unknown> = {}) => {
  const parts = p.rec.waves.flatMap((w: any) => Object.values(w.parts)).map((x: any) => ({ id: x.id, wave: 1, title: x.title, state: x.state, run_id: x.run_id, receipt: x.result?.receipt ?? null, label: x.result?.verdict ?? null, note: null }));
  writeFileSync(join(dir, "answer.txt"), `a line printed first\n${JSON.stringify({ engine: "loki10", run_id: null, program: { program_id: p.id, goal: p.rec.goal, record: `.loki/milestones/${p.id}.json`, wave: 1, state: "running", waiting_for: null, parts, questions: [], pull_request: null, next: "Nothing to do.", ...extra } })}\n`);
};
let n = 0;
const spawned: { argv: string[]; cwd: string }[] = [], checked: string[][] = [];
const mk = (o: { bin?: string; token?: string; tenancy?: boolean; loopback?: boolean; queue?: boolean } = {}) => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); execFileSync("git", ["init", "-q", join(dir, "repo")]);
  return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: o.loopback ?? true, token: o.token, tenancy: o.tenancy, queue: o.queue, startBin: o.bin ?? BIN,
    spawnImpl: (async (argv: string[], cwd: string) => { spawned.push({ argv, cwd }); return { pid: 4_000_000 + spawned.length }; }) as never, checkImpl: (async (argv: string[]) => { checked.push(argv); return { exit: 0, output: "flags valid" }; }) as never });
};
type App = ReturnType<typeof mk>;
const call = async (t: App, method: string, path: string, o: { body?: unknown; peer?: string; tok?: string; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1", ...(method === "GET" ? {} : { "content-type": "application/json" }), ...(o.tok ? { authorization: `Bearer ${o.tok}` } : {}), ...(o.headers ?? {}) };
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: method === "GET" ? undefined : JSON.stringify(o.body ?? {}) }), { requestIP: () => ({ address: o.peer ?? "127.0.0.1" }) });
  const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json };
};
const inbox = (dir: string): string | null => { const f = join(dir, ".loki", "HUMAN_INPUT.md"); return existsSync(f) ? readFileSync(f, "utf8") : null; };
/** A live run in a folder: a sleep child of this driver, recorded in run.pid as a real run's process is. stop() ends exactly that child. */
const liveIn = (dir: string, run: string) => {
  const c = spawn("sleep", ["600"], { stdio: "ignore" }), d = join(dir, ".loki", "runs", run); mkdirSync(d, { recursive: true });
  runPid.writeRunPid(d, run, c.pid!);
  return { pid: c.pid!, alive: () => c.exitCode === null && c.signalCode === null, stop: () => { c.kill("SIGKILL"); rmSync(d, { recursive: true, force: true }); } };
};
const sq = (t: App) => (t.db as unknown as { $client: { query: (s: string) => { all: () => unknown[]; get: () => unknown } } }).$client;
const tables = (t: App): Record<string, number> => Object.fromEntries((sq(t).query("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name").all() as { name: string }[]).map((r) => [r.name, (sq(t).query(`select count(*) n from "${r.name}"`).get() as { n: number }).n]));

// ---- legs ----
await leg("P1 the list: one goal per folder, as `loki status` gives it, with the folder's name, the change id every part run is tagged with, and why it stopped", async () => {
  const d = folder("shop"), p = goalIn(d); says(d, p); register([d]);
  const t = mk(), r = await call(t, "GET", "/v1/programs");
  eq(r.status, 200, r.text.slice(0, 200)); eq(Object.keys(r.json).sort(), ["fresh", "programs", "read_at", "skipped"], "top keys"); ok(!Number.isNaN(Date.parse(r.json.read_at)), "read_at is a time");
  const g = r.json.programs[0]; eq([r.json.programs.length, r.json.skipped], [1, []], "one goal, nothing skipped");
  eq([g.program_id, g.goal, g.repo, g.change_id, g.state, g.parts.length, g.wanted, g.stop_reason], [p.id, GOAL, "shop", `program-${rg.programKey(GOAL).slice(0, 16)}`, "running", 4, "running", null], "the goal");
  eq(readFileSync(join(d, "usage-off"), "utf8").trim(), "true", "a page that reads is not a person running a command: no usage event");
  ok(asked().some((l) => l === `+ ${d} status --json`), `fixed argv in the goal's own folder: ${asked().join(" | ")}`);
  t.close();
});

await leg("P2 a folder with no goal is left out and not asked; one that fails is in skipped with a plain sentence; the others still show", async () => {
  const good = folder("two/good"), none = folder("two/none"), bare = folder("two/bare"), bad = folder("two/bad"), odd = folder("two/odd");
  says(good, goalIn(good)); for (const d of [bare, bad, odd]) mkdirSync(join(d, ".loki", "milestones"), { recursive: true });
  writeFileSync(join(bare, "answer.txt"), '{"engine":"loki10","run_id":null}\n'); writeFileSync(join(bad, "code"), "1"); writeFileSync(join(bad, "said"), "warning\n\u001b[31mloki: the record is unreadable\u001b[0m\n"); writeFileSync(join(odd, "answer.txt"), "hello\n");
  register([good, none, bare, bad, odd, join(T, "work", "gone")]);
  const t = mk(), r = await call(t, "GET", "/v1/programs");
  eq(r.json.programs.map((g: any) => g.repo), ["good"], "goals");
  eq(r.json.skipped, [{ repo: "bad", why: "Loki could not read that folder: loki: the record is unreadable" }, { repo: "odd", why: "Loki's answer there could not be read. Run loki status in that folder to see why." }], "skipped");
  const crash = async (said: string) => { writeFileSync(join(bad, "said"), said); return (await P.askStatus(BIN, bad)).why; };
  eq(await crash('1 | throw new Error("the disk is full")\n          ^\nerror: the disk is full\n      at /x/cli.ts:1:7\n\nBun v1.3.13 (macOS arm64)\n'), "Loki could not read that folder: the disk is full", "a crash is told by its error, not by Bun's banner");
  eq(await crash("Bun v1.3.13 (macOS arm64)\n"), "Loki could not read that folder. Run loki status there to see why.", "nothing useful said");
  ok(!asked().some((l) => l.includes(none)), "a folder that never held a goal is not asked");
  const t2 = mk({ bin: join(T, "no-such-loki") }), r2 = await call(t2, "GET", "/v1/programs");
  eq([r2.status, r2.json.programs.length, r2.json.skipped[0].why], [200, 0, "The loki command could not be run there."], "no loki command");
  writeFileSync(join(odd, "wait"), "5"); const at = Date.now(), slow = await P.askStatus(BIN, odd, 300);
  ok(Date.now() - at < 3000 && /did not answer there within/.test(slow.why), `a folder that never answers ends at the limit: ${JSON.stringify(slow)}`);
  t.close(); t2.close();
});

await leg("P3w workspace observations require this goal, current checkouts, signature and all child receipts", async () => {
  const { createHash } = await import("node:crypto");
  const { sealProgramComposite } = await import(join(LK, "util/composite_seal.ts"));
  const { workspaceOf } = await import(join(LK, "plan/orders.ts"));
  const d = folder("joint/api"), other = folder("joint/web"), p = goalIn(d, "Verify the API and web together.");
  // Reading a workspace records its checkout for later Hub sessions. Keep that registry private to this leg.
  const home = join(T, "workspace-home"), before = process.env.HOME!;
  mkdirSync(join(home, ".loki", "dashboard"), { recursive: true });
  register([d], home);
  process.env.HOME = home;
  let t: App | undefined;
  try {
    const hub = t = mk();
    const file = join(d, "loki.yml"), config = `workspaces:
  shop:
    repos:
      - {repo: acme/api, path: .}
      - {repo: acme/web, path: ../web}
    integration:
      proof:
        script: check.sh
        assertion: private assertion
        essential: [acme/api, acme/web]
`;
    const script = 'if [ -f api ] && [ -f "$LOKI_WS_DIR_ACME_WEB/web" ]; then echo "PASS private assertion"; else echo "FAIL private assertion"; exit 1; fi\n';
    writeFileSync(file, config); writeFileSync(join(d, "check.sh"), script);
    const member = (dir: string, key: string, name: string) => {
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
      if (key === ".") git("add", "loki.yml", "check.sh");
      git("commit", "-qm", "base", "--allow-empty");
      const base = git("rev-parse", "HEAD");
      git("branch", "-M", "main"); git("checkout", "-qb", "feature");
      writeFileSync(join(dir, name), "present"); git("add", name); git("commit", "-qm", "change");
      return { id: `acme/${name}`, key, base, head: git("rev-parse", "HEAD") };
    };
    const members = [member(d, ".", "api"), member(other, "web", "web")];
    const ws = workspaceOf(d, process.env, "shop"), { revision } = ws;
    const saved = { name: "shop", home: "acme/api", revision, members: { web: "acme/web" } };
    const recorded = ({ head, base }: typeof members[number]) => ({ branch: "feature", base_branch: "main", label_on: { base, tree: head } });
    const parts = Object.fromEntries(members.map(({ key, head }, i) => [`p${i + 1}`, {
      state: "done", repo: key, result: { verdict: "VERIFIED", head_sha: head },
    }]));
    edit(p, { ...recorded(members[0]!), workspace: saved, repos: { web: { path: other, ...recorded(members[1]!) } }, complete: true, waves: [{ parts }] });
    says(d, p, { workspace_checks: { checked: true, observations: ["unsigned"] } });
    const get = async () => {
      const r = await call(hub, "GET", `/v1/programs/${p.id}`);
      eq(r.status, 200, r.text.slice(0, 160));
      return r.json.workspace_checks;
    };
    const absent = async (why: string) => {
      const c = await get(); eq([c?.checked, !!c?.held, c?.observations], [false, true, undefined], why);
    };
    await absent("no statement or unsigned status");
    const root = join(d, ".loki", "milestones", `${p.id}.composite`), signed = join(root, "composite.json");
    mkdirSync(join(root, "receipts"), { recursive: true });
    const proof = { candidates: [{ id: "test.ts", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] };
    const steps = members.map(({ key, head }, i) => {
      const part = `p${i + 1}`, receipt = `receipts/${part}.json`, bytes = JSON.stringify({ verdict: "VERIFIED", head_sha: head, proof });
      writeFileSync(join(root, receipt), bytes);
      return { name: key, title: key, origin: null, branch: "feature", base: "main", head, label: "VERIFIED", owners: [], proofs: [{ part, phase: null, verdict: "VERIFIED", proof, receipt, receipt_sha256: createHash("sha256").update(bytes).digest("hex") }] };
    });
    // Use actual detached trees and command output. Old synthetic hashes cannot attest to an assertion.
    const { verifyWorkspace } = await import(join(LK, "plan/integrate.ts"));
    const checked = await verifyWorkspace(ws, members.map((m, i) => ({ ...m, dir: i === 0 ? d : other })),
      join(T, "check"), async (cwd: string, cmd: string) => {
        const r = Bun.spawnSync(["sh", "-c", cmd], { cwd });
        return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
      });
    eq(checked.check?.exitCode, 0, checked.evidence.held ?? "joint check");
    const workspace = { ...checked.evidence, pull_requests: false, goal_verdict: "VERIFIED" };
    const phases = workspace.observations;
    eq(phases.map((x: any) => x.phase), ["base", "final", "without", "without"], "all observations");
    edit(p, { workspace_result: workspace });
    const seal = (change: object = {}) => sealProgramComposite({ run_id: `prog-${p.id}`, goal_sha256: p.rec.spec_sha256, steps, rollback_order: ["web", "."], calls: [], interface_tests: [], workspace, ...change });
    const save = (statement: object) => writeFileSync(signed, JSON.stringify(statement));
    const valid = seal(); save(valid);
    const c = await get();
    eq([c?.checked, c?.held, c?.members?.length, c?.observations?.map((r: any) => r.commits)], [true, null, 2, phases.map((r: any) => r.commits)], `signed record ${JSON.stringify(c)}`);
    ok(!/private assertion|jwt|output_sha256|receipt|\.loki\//.test(JSON.stringify(c)), "no private evidence leaks");
    const sequence = P.workspaceObservations({ ...workspace, members: [{ ...members[0], expanded: "f".repeat(40) }, members[1]],
      observations: [undefined, ".", "web", "home~contract", "home~contract", "web", ".", "unknown"].map((step, i) =>
        ({ ...phases[1], phase: i < 4 ? "forward" : "reverse", step, output: "private" })) });
    eq(sequence.map((r: any) => [r.service, r.change]), [[null, null], ["acme/api", "expand"], ["acme/web", "update"], ["acme/api", "retire"],
      ["acme/api", "retire"], ["acme/web", "update"], ["acme/api", "expand"], [null, null]], "signed transition labels");
    ok(!/private|~contract|output|unknown/.test(JSON.stringify(sequence)), "only known service names and roles leave the Hub");
    const why = "the base did not fail the named assertion";
    const held = { ...workspace, held: why, goal_verdict: "NOT_PROVEN" };
    save(seal({ workspace: held }));
    await absent("signed hold does not match active record");
    edit(p, { workspace_result: held });
    eq((await get()).held, why, "signed hold");
    const { readProgramBuilds } = await import(join(LK, "ship/program_deploy.ts"));
    const heldWalk = await readProgramBuilds(d, { program: p.id }, process.env);
    ok(heldWalk.currentButHeld && heldWalk.refused.length > 0, "current held review cannot authorize delivery");
    const { startProgram } = await import(join(LK, "plan/driver.ts"));
    const rerun = async () => {
      let text = "";
      const forbid = () => { throw new Error("read-only account started work"); };
      const status = await startProgram({ repoDir: d, provider: "claude", noPr: false, goal: p.rec.goal,
        inject: { out: line => { text += line; }, plan: forbid, runner: forbid, verifyReceipt: forbid, runCheck: forbid } });
      return { status, text };
    };
    const snapshots = [p.path, signed].map(path => readFileSync(path, "utf8"));
    const shown = await rerun();
    eq(shown.status, 2, "completed hold exits nonzero");
    ok(shown.text.includes("HELD (exit 2)") && shown.text.includes(why) && shown.text.includes("start a fresh workspace goal"),
      "current signed account gives its reason and next action");
    eq([p.path, signed].map(path => readFileSync(path, "utf8")), snapshots, "held reread does not rewrite its record or signature");
    ok(!existsSync(p.path.replace(/\.json$/, ".pr-body.md")) && !shown.text.includes(other), "no publish body or unrelated local path");
    writeFileSync(file, config + "# changed after the hold\n");
    await absent("a stale hold is not a current diagnosis");
    const stale = await rerun();
    eq(stale.status, 2, "stale rerun still exits nonzero");
    ok(!stale.text.includes(why) && !stale.text.includes("Signed workspace account"), "stale rerun does not show old hold as current");
    writeFileSync(file, config);
    edit(p, { workspace_result: workspace });
    save({ ...valid, workspace: { ...workspace, observations: [] } }); await absent("changed bytes");
    save({ ...valid, verification: null }); await absent("unsigned");
    save(seal({ goal_sha256: "e".repeat(64) })); await absent("other goal");
    save(seal({ run_id: "prog-other" })); await absent("other run");
    save(valid); edit(p, { workspace: { ...saved, home: "acme/other" } }); await absent("different members");
    edit(p, { workspace: saved }); writeFileSync(file, config + "# edited\n"); await absent("changed configuration");
    writeFileSync(file, config); rmSync(join(root, "receipts/p1.json")); await absent("missing child receipt");
  } finally { process.env.HOME = before; t?.close(); }
});

await leg("P3 one goal: a part's run is the Hub's own row, found by the run's id, and null when the Hub has none", async () => {
  const d = folder("join"), p = goalIn(d); says(d, p); register([d]);
  const t = mk(), ev = (run: string, seq: number, type: string, data: Record<string, unknown>) => ({ v: 1, seq, ts: "2026-12-19T10:00:00.000Z", run, type, stage: null, data });
  const ingest = async (source: string, run: string, title: string, change: string, usd: number | null) => { const r = await call(t, "POST", "/v1/ingest", { body: { source, run_id: run, events: [ev(run, 0, "run.started", { title, task: title, change_id: change, provider: "claude" }), ...(usd === null ? [] : [ev(run, 1, "cost", { usd, session: "s1", stage: "implement" })]), ev(run, 2, "run.completed", { verdict: "NOT_PROVEN" })] } }); ok(r.status === 200, `ingest ${r.text}`); };
  await ingest("srcZ", "e10-a1", "Something else entirely", "other", null); await ingest("srcA", "e10-a1", "Something else entirely", `program-${p.id}`, null);
  await ingest("srcA", "e10-zz", "Saved choice", "other", null); // the second part's title on a run that is not its own
  const r = await call(t, "GET", `/v1/programs/${p.id}`); eq(r.status, 200, r.text.slice(0, 200));
  const by = Object.fromEntries(r.json.parts.map((x: any) => [x.id, x.run]));
  eq(Object.keys(by.p1).sort(), ["cost_usd", "label", "link", "lowered", "pr_url", "run_id", "source_id", "status"], "the row's keys");
  eq([by.p1.source_id, by.p1.run_id, by.p1.status, by.p1.cost_usd, by.p1.link], ["srcA", "e10-a1", "completed", null, "#run/srcA/e10-a1"], "p1's run: this goal's own row, its cost null because nothing priced it"); ok(typeof by.p1.label === "string", "a finished run has a label");
  eq([by.p2, by.p3, by.p4], [null, null, null], "no row: null, also when another run has the same title");
  eq((await call(t, "GET", "/v1/programs/0123456789abcdef")).status, 404, "an unknown goal"); eq((await call(t, "GET", "/v1/programs/..%2f..%2fetc")).status, 404, "not an id");
  t.close();
});

await leg("P4 a message to a goal is what `loki steer` writes, the driver reads every waiting one before its next round, and a goal nobody works on refuses it", async () => {
  const d = folder("steer"), p = goalIn(d); says(d, p); const cli = folder("steer-cli"); mkdirSync(join(cli, ".loki")); register([d]);
  const driver = liveIn(d, `prog-${p.id}`), t = mk(), a = await call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text: "Leave the admin pages out" } }); eq([a.status, a.json.ok, a.json.rev], [202, true, 1], a.text);
  execFileSync("bash", [join(ROOT, "autonomy/loki"), "steer", "Leave the admin pages out"], { cwd: cli, env: { ...process.env, LOKI_STEER_ACTOR: "me", LOKI_STEER_SOURCE: "cli" }, stdio: "pipe" });
  const form = (s: string) => s.split("\n")[0]!.replace(/\(.*?Z\)/, "(T)").replace(/actor=\S+ source=\S+/, "actor=A source=S"), mine = inbox(d)!, theirs = inbox(cli)!;
  eq([form(mine), mine.endsWith("\n\n")], [form(theirs), theirs.endsWith("\n\n")], "the same header and the same ending as the CLI's");
  const b = await call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text: "And keep the old links" } }); eq([b.status, b.json.rev], [202, 2], "a second message is added, not refused");
  const again = await call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text: "And keep the old links" } }); eq([again.status, again.json.deduped], [200, true], "the same words twice are one message");
  const live = rg.readProgram(d, GOAL), text = rg.takeSteer(d, live, 2, {}) as string;
  ok(text.includes("> Leave the admin pages out") && text.split("> And keep the old links").length === 2 && inbox(d) === null, `the goal's own reader takes both, once: ${text}`);
  for (const [bad, code] of [["", "text_empty"], ["x".repeat(2001), "text_too_long"], [5, "text_required"]] as const) eq((await call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text: bad } })).json.code, code, "a message that cannot be sent");
  const refused = async (why: string, code: string) => { const r = await call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text: "Too late" } }); eq([r.status, r.json.code, inbox(d)], [409, code, null], why); ok(/^[A-Z].*\.$/.test(r.json.error) && !/wanted|record|HUMAN_INPUT/.test(r.json.error), `a plain sentence: ${r.json.error}`); };
  edit(p, { wanted: "stopped", stop_reason: "x" }); await refused("stopped", "goal_stopped");
  edit(p, { wanted: "stopped", complete: true }); await refused("finished", "goal_finished");
  edit(p, { wanted: "running", complete: false }); await Bun.sleep(15); goalIn(d, "A newer goal in the same folder"); await refused("a newer goal would read it", "goal_not_current");
  driver.stop(); t.close();
});

await leg("P5 a message no single run can take: with nobody on the goal, or another run in its folder, it goes into the goal's record, and a later single run never sees it", async () => {
  const d = folder("busy"), p = goalIn(d); says(d, p); register([d]);
  const t = mk(), tell = (text: string) => call(t, "POST", `/v1/programs/${p.id}/steer`, { body: { text } }), kept = () => onDisk(p).answers.map((a: any) => [a.wave, a.source, a.text.split("\n").at(-1)]), before = onDisk(p);
  const idle = await tell("Use blue"); eq([idle.status, idle.json], [202, { ok: true, applies: "Nothing is working on this goal now. Continue the goal, and it reads your message before the next round of parts." }], "nobody works on it");
  eq([kept(), inbox(d)], [[[2, "the owner in the Loki Hub", "> Use blue"]], null], "in the record for the next round, and not in the inbox"); eq({ ...onDisk(p), answers: 0 }, { ...before, answers: 0 }, "nothing else in the record");
  eq([(await tell("Use blue")).json.deduped, kept().length], [true, 1], "a double click is one message");
  eq(steerLib.consumeSteer(d, {}, () => new Date(), [], undefined, { runId: "e10-later" }), null, "a single run started first finds nothing to take"); eq(kept().length, 1, "and the goal still has it");
  const single = liveIn(d, "e10-single"); try { eq([(await tell("Use green")).status, inbox(d), kept().length], [202, null, 2], "a single run is working there"); } finally { single.stop(); }
  const driver = liveIn(d, `prog-${p.id}`), part = liveIn(d, "e10-part");
  try { const r = await tell("Use red"); eq([r.status, r.json.applies, inbox(d), kept().length], [202, "Read before the next round of parts.", null, 3], "the goal is worked on and another run is in the folder"); part.stop();
    const q = await tell("Use grey"); eq([q.status, q.json.applies, inbox(d) !== null, kept().length], [202, "Read before the next round of parts.", true, 3], "its driver alone: the inbox `loki steer` uses"); } finally { part.stop(); driver.stop(); }
  ok(rg.readProgram(d, GOAL).rec.answers.length === 3, "the goal's own reader finds them in the record"); t.close();
});

await leg("P5b leave given to a goal, and a goal that waits, are named by the goal's own words and by when it asked, not by its id alone", async () => {
  const d = folder("named"), p = goalIn(d, "Let teams share one account. Owners invite people."), t = mk(); says(d, p); register([d]);
  eq((await call(t, "POST", "/v1/grants", { body: { goal: p.id, actions: ["pr.open"], repos: ["acme/shop"], until: new Date(Date.now() + 86_400_000).toISOString(), limit: 1 } })).status, 200, "given");
  const g = (await call(t, "GET", "/v1/grants")).json.grants; eq(g.map((x: any) => [x.goal, x.goal_words]), [[p.id, "Let teams share one account. Owners invite people."]], "its words beside its id");
  const asked = "2026-12-20T08:00:00.000Z"; edit(p, { asks: [{ id: "Q1", at: asked, kind: "question", text: "Which currency?", answered: null }] });
  const { goalWaits } = await import(join(CP, "server/routes/work.ts")), row = (await call(t, "GET", "/v1/programs")).json.programs.find((x: any) => x.program_id === p.id);
  eq([row.asked_at, goalWaits({ ...row, ledger: { lines: [], asks: { open: [{ id: "Q1", kind: "question", text: "Which currency?" }] } } }).map((w: any) => [w.asked, w.since])], [{ Q1: asked }, [["Which currency?", asked]]], "since when it waits"); t.close();
});

await leg("P6 stop marks the goal stopped and changes nothing else: every other field, the goal's process and the Hub's tables stay", async () => {
  const d = folder("stop"), p = goalIn(d); says(d, p); register([d]); edit(p, { resumes_without_progress: 2 });
  const t = mk(), before = onDisk(p), tab = tables(t), driver = liveIn(d, `prog-${p.id}`);
  try {
    const r = await call(t, "POST", `/v1/programs/${p.id}/stop`); eq([r.status, r.json], [200, { ok: true, effect: "No new part starts. A part that is running now finishes its own work first." }], r.text);
    const d2 = folder("stop-two"), p2 = goalIn(d2, "Two parts at once"); register([d, d2]); rg.startPart(p2, "p4", { run_id: "e10-a4", worktree: null }); const beside = liveIn(d2, `prog-${p2.id}`);
    try { eq((await call(t, "POST", `/v1/programs/${p2.id}/stop`)).json.effect, "No new part starts. The parts that are running may finish their work first, or be stopped before they do.", "side by side, a part may be ended in its work, and the sentence says so"); } finally { beside.stop(); }
    const after = onDisk(p); eq([after.wanted, after.stop_reason], ["stopped", "stopped by you in the Loki Hub"], "stopped, and by whom");
    eq({ ...after, wanted: 0, stop_reason: 0 }, { ...before, wanted: 0, stop_reason: 0 }, "nothing else in the record"); ok(driver.alive(), "no process was signalled");
    const now = tables(t); eq([Object.keys(now), Object.keys(now).filter((k) => now[k] !== tab[k])], [Object.keys(tab), ["actions"]], "no table was added, and only the audit was written"); ok(!Object.keys(tab).some((k) => /goal|program/i.test(k)), "no table for goals");
    writeFileSync(join(d, "answer.txt"), '{"engine":"loki10","run_id":null}\n'); const gone = await call(t, "GET", `/v1/programs/${p.id}`);
    eq([gone.status, gone.json.error], [409, "This goal is stopped (stopped by you in the Loki Hub). Reopen the current goal from its original checkout before continuing."], "a stopped goal `loki status` does not name is told as stopped, with the way back");
    edit(p, { stop_reason: "kept" }); eq((await call(t, "POST", `/v1/programs/${p.id}/stop`)).json.deduped, true, "stopping twice"); eq(onDisk(p).stop_reason, "kept", "the first reason stays");
    edit(p, { complete: true }); eq((await call(t, "POST", `/v1/programs/${p.id}/stop`)).json.code, "goal_finished", "a finished goal");
    eq((sq(t).query("select kind, result from actions order by id").all() as any[]).map((x) => `${x.kind} ${x.result}`), ["goal.stop ok", "goal.stop ok", "goal.stop deduped", "goal.stop refused"], "each is audited");
  } finally { driver.stop(); }
  t.close();
});

await leg("P7 only this machine's owner: every goal route refuses another machine, another site and an API token, and a Hub open to the network has none", async () => {
  const d = folder("far"), p = goalIn(d); says(d, p); register([d]);
  const t = mk(), declared = (auth.ROUTE_SCOPES as [string, string, string][]).filter(([, x]) => x.startsWith("/v1/programs"));
  const mounted = (app: App) => (app.app.routes as { method: string; path: string }[]).filter(x => x.path.startsWith("/v1/programs"))
    .map(x => `${x.method} ${x.path}`).sort();
  const writers = declared.filter(([, path]) => /\/(plan-delivery|rehearse|observation|local-correction|regression-example)$/.test(path));
  // production recovery is mounted with the writer routes; people with a sign-in decide it, so it is scoped and not the owner's alone
  const recovery = declared.filter(([, path]) => path.endsWith("/recovery"));
  eq(recovery.map(([m, , x]) => `${m} ${x}`), ["GET runs:read", "POST work:start"], "the recovery scopes");
  const regular = declared.filter(x => !writers.includes(x) && !recovery.includes(x)), routes = regular.filter(([, path]) => !path.startsWith("/v1/programs/assignments"));
  eq(mounted(t), regular.map(([m, x]) => `${m} ${x}`).sort(), "writer delivery is absent on an ordinary Hub");
  ok(routes.length === 9 && regular.length === 15 && writers.length === 5 && declared.every(x => recovery.includes(x) || x[2] === "machine"), "every current goal route is the owner's");
  const before = onDisk(p), far = asked().length;
  for (const [m, x] of routes) {
    const at = x.replace(":id", p.id), body = { text: "hello", run_id: "e10-a3" };
    const r = await call(t, m, at, { body, peer: "10.0.0.7" }); eq([r.status, r.json.error], [403, "Goals are read from the folders on the machine that serves the Hub, so open the Hub there."], `${m} ${x} from another machine`);
    eq((await call(t, m, at, { body, headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } })).status, 403, `${m} ${x} from another site`);
    if (m === "POST") eq((await call(t, m, at, { body, headers: { "content-type": "text/plain" } })).status, 403, `${m} ${x} as a form post`);
  }
  eq([onDisk(p), inbox(d), asked().length], [before, null, far], "nothing was read or written");
  const open = mk({ loopback: false, token: "owner-secret" }); for (const [m, x] of declared) eq((await call(open, m, x.replace(":id", p.id), { tok: "owner-secret", peer: "10.0.0.7" })).status, 404, `${m} ${x} on an open Hub`);
  const tn = mk({ tenancy: true, queue: true, token: "owner-secret" }); ten.createOrg(tn.db, { id: "acme", name: "Acme" }); ten.createUser(tn.db, { id: "ada" }); ten.setMembership(tn.db, { orgId: "acme", userId: "ada", role: "admin" });
  eq(mounted(tn), declared.map(([m, x]) => `${m} ${x}`).sort(), "every owner, assignment and writer route is declared");
  const tok = ten.createToken(tn.db, { orgId: "acme", name: "ada", userId: "ada" }).token; for (const [m, x] of declared) eq((await call(tn, m, x.replace(":id", p.id), { tok })).json.code, x.endsWith("/recovery") ? "production_recovery_unavailable" : "scope_missing", `${m} ${x} with an API token`);
  for (const [method, route] of declared.filter(x => !routes.includes(x))) {
    const path = route.replace(":id", p.id), owner = { tok: "owner-secret" };
    const denied = async (opts: Parameters<typeof call>[3]) => {
      const r = await call(tn, method, path, { ...owner, ...opts });
      ok([403, 409].includes(r.status) && !r.json.offers && !r.json.receipt, `refuse ${method} ${route} outside the local owner session`);
    };
    await denied({ peer: "10.0.0.7" });
    await denied({ headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } });
    if (method === "POST") await denied({ headers: { "content-type": "text/plain" } });
  }
  eq((await call(tn, "GET", "/v1/programs", { tok: "owner-secret" })).status, 200, "the owner passes");
  t.close(); open.close(); tn.close();
});

await leg("P7w local writer observation never accepts an unbound receipt, external trust, or a caller's verdict", async () => {
  const tok = "owner-secret", t = mk({ tenancy: true, queue: true, token: tok });
  try {
    const program = "a".repeat(16), route = "/v1/programs/" + program + "/observation";
    const receipt = { program, target: "orders", environment: "staging", rehearsed: true, move_id: "ship-20261230T000000Z-aaaaaa",
      review_sha256: "a".repeat(64), assignment_sha256: "b".repeat(64), workspace_sha256: "c".repeat(64),
      heads_sha256: "d".repeat(64), composite_sha256: "e".repeat(64), protected_sha256: "9".repeat(64) };
    const pins = { receipt, expectation_sha256: "f".repeat(64), boundary_sha256: "1".repeat(64) };
    const observer = { public_key: "4".repeat(64), max_age_s: 60, min_samples: 2, target: "orders", environment: "staging" };
    const agreement = rg.outcomeInput({ owner: "operator", request_ref: "req-owner", metric: "errors", baseline: 1, direction: "decrease",
      target: 0, goal_sha256: program.repeat(4), window_seconds: 1, observer }, program.repeat(4));
    const projected = P.goalOutcomeView({ ...agreement, id: rg.outcomeId(agreement), observation: "pending" }, program.repeat(4));
    eq(projected?.observer?.observer_sha256, createHash("sha256").update(JSON.stringify(observer)).digest("hex"), "public trust pin");
    ok(!JSON.stringify(projected).includes(observer.public_key), "the operator view never exposes the observer key");
    const report = { schema: "loki.outcome-window/1", boundary_sha256: pins.boundary_sha256, generation: 1,
      started_at: "2026-12-30T00:00:00.000Z", ended_at: "2026-12-30T00:00:01.000Z", observed_at: "2026-12-30T00:00:01.000Z",
      samples: 2, value: 1, complete: true, signature: "a".repeat(128) };
    const repair = { miss: "ship-20261230T000001Z-bbbbbb", reference: "order-fix-1" };
    const post = async (body: unknown, query = "") => (await call(t, "POST", route + query, { tok, body })).status;
    const before = [spawned.length, checked.length, asked().length];
    eq([await post({ ...pins, report }), await post({ ...pins, repair })], [409, 409], "no original assignment or signed local move");
    const { workspace_sha256, heads_sha256, ...base } = receipt;
    const single = { ...base, scope_kind: "single_repository", single_sha256: "6".repeat(64) };
    eq([await post({ ...pins, receipt: single, report }), await post({ ...pins, receipt: single, repair })],
      [409, 409], "a single repository receipt cannot supply a missing terminal assignment or owner decision");
    for (const body of [
      { ...pins, report, receipt: { ...base, scope_kind: single.scope_kind, workspace_sha256 } },
      { ...pins, report, receipt: { ...base, single_sha256: single.single_sha256, heads_sha256 } },
      { ...pins, report, receipt: { ...single, scope_kind: "workspace" } },
      { ...pins, report, repair }, { ...pins, report, expectation_sha256: undefined }, { ...pins, repair, boundary_sha256: undefined },
      { ...pins, report, receipt: { ...receipt, environment: "production" } },
      { ...pins, report, receipt: { ...receipt, heads_sha256: undefined } },
      { ...pins, report, receipt: { ...receipt, protected_sha256: undefined } },
      { ...pins, report: { ...report, public_key: "2".repeat(64) } }, { ...pins, report: { ...report, signature: undefined } },
      { ...pins, report: { ...report, state: "met" } }, { ...pins, report, path: "relative.json" },
      { ...pins, repair: { ...repair, by: "operator" } }, { ...pins, repair: { ...repair, reference: "../command" } },
      { ...pins, repair: { ...repair, command: "never" } },
    ]) eq(await post(body), 400, "reject a changed observation contract before looking up the receipt");
    eq(await post({ ...pins, report }, "?target=other"), 400, "no query overrides");
    eq([spawned.length, checked.length, asked().length], before, "rejected imports launch no work");
  } finally { t.close(); }
});

await leg("P6b a finished goal's last reading keeps the retained miss beside a recovery", () => {
  const observed_at = "2026-12-30T00:00:02.000Z", missed_at = "2026-12-30T00:00:01.000Z";
  const goal = (measurement: Record<string, unknown>) => ({ state: "finished", outcome_required: true, ledger: { outcome: { observation: "stale",
    metric: "errors", target: 0, direction: "decrease", measurement } } });
  const m = { scope: "deployment", environment: "production", sha256: "a".repeat(64), value: 0, expires_at: observed_at, observed_at,
    incident: { opened_at: missed_at, state: "target_restored" } };
  eq(P.goalOutcomeFinish(goal(m))?.last, { metric: "errors", value: 0, target: 0, direction: "decrease", observed_at, missed_at }, "recovery and miss");
  eq(P.goalOutcomeFinish(goal({ ...m, observed_at: "yesterday" }))?.last, undefined, "no reading without its time");
  eq(P.goalOutcomeFinish(goal({ ...m, sha256: "bad" }))?.last, undefined, "no reading from invalid evidence");
});

await leg("P6c an open signed miss keeps a finished goal waiting on a person when its reading is stale or gone", () => {
  const stale = { state: "finished", outcome_required: true, ledger: { outcome: { observation: "unavailable" } } };
  eq(P.goalBucket(stale), "history", "no retained miss");
  eq(P.goalBucket({ ...stale, outcome_breach: { miss: "ship-20261230T000001Z-bbbbbb", opened_at: "2026-12-30T00:00:01.000Z" } }), "needs", "retained miss");
});

await leg("P6e a miss is never read as past: an expired rehearsal, an unread history, a refused recovery file and the page's words all keep it open, and it proposes one repair", async () => {
  const work = await import(join(CP, "server/routes/work.ts")), { finishedGoalOutcome } = await import(join(CP, "../ui/src/lib/model.ts"));
  const past = new Date(Date.now() - 1000).toISOString();
  const rehearsal = { state: "finished", outcome_required: true, repo: "o/r", program_id: "f".repeat(16), ledger: { outcome: { observation: "stale",
    metric: "errors", target: 0, direction: "decrease", measurement: { scope: "rehearsal", environment: "staging", sha256: "a".repeat(64), value: 3, observed_at: past, expires_at: past } } } };
  eq([P.goalBucket(rehearsal), work.goalWaits(rehearsal).map((w: any) => w.kind)], ["needs", ["outcome"]], "an expired rehearsal miss still waits");
  const breach = { miss: "ship-20261230T000001Z-bbbbbb", opened_at: "2026-12-30T00:00:01.000Z", environment: "production" };
  const gone = { state: "finished", outcome_required: true, repo: "o/r", program_id: "e".repeat(16), ledger: { outcome: { observation: "unavailable" } } };
  ok(work.goalWaits({ ...gone, outcome_breach: { ...breach, miss: null, unread: true } })[0].why.includes("could not be read"), "an unread history says so");
  work.refusedReadings.set(`o/r/${gone.program_id}`, "the window starts before the repair");
  ok(work.goalWaits({ ...gone, outcome_breach: breach })[0].why.includes("The observer's last file was refused"), "a refused recovery file is on the miss card");
  work.refusedReadings.delete(`o/r/${gone.program_id}`);
  ok(finishedGoalOutcome({ state: "finished", outcome_required: true, outcome_breach: breach }).sentence.includes("Deploy the repaired change"), "the page says the next action");
  const { Database } = await import("bun:sqlite"), db = new Database(":memory:");
  db.run("create table proposals (id text primary key, org_id text, repo text, title text, why text, state text, at text, updated_at text)");
  db.run("create table signals (id text primary key, org_id text, source text, text text, count int, proposal_id text, stand_in int, at text, key text)");
  const made = [P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, breach), P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, breach),
    P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, { ...breach, unread: true })];
  eq([made, (db.query("select count(*) n from proposals").get() as { n: number }).n, (db.query("select text from signals").get() as { text: string }).text.includes(breach.miss)],
    [[true, true, false], 1, true], "one repair per miss, none from a history that cannot be read");
  const later = { ...breach, miss: "ship-20261230T010001Z-cccccc" }, count = () => (db.query("select count(*) n from proposals").get() as { n: number }).n;
  eq([P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, later), count()], [true, 1], "a later missed window of the same open miss adds no proposal");
  db.run("update proposals set state = 'rejected'");
  eq([P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, later), count(), P.repairWaiting(db, "org", "o/r", gone.program_id)], [false, 1, false], "a decided proposal is not offered again, and nothing waits");
  P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, undefined);
  eq([P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, later), count()], [false, 1], "a history that is not known closes nothing");
  P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, null);
  eq([P.proposeOutcomeRepair(db, "org", "o/r", gone.program_id, later), count()], [true, 2], "after a window passed, a new miss is proposed");
});

await leg("P6d an overdue reading waits for a new one without reading as missed, and a rehearsal reading says so", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const goal = (scope: string, ended_at: string, window_seconds: number) => ({ state: "finished", outcome_required: true, ledger: { outcome: { observation: "stale",
    metric: "errors", target: 0, direction: "decrease", window_seconds, measurement: { scope, environment: "staging", sha256: "a".repeat(64), value: 0,
      ended_at, observed_at: ended_at, expires_at: ended_at } } } });
  const late = P.goalOutcomeFinish(goal("deployment", ago(7_200_000), 3600)) as any;
  eq([late.state, typeof late.reading_due_at, late.last.rehearsal], ["stale", "string", undefined], "due, not missed");
  eq(P.goalBucket(goal("deployment", ago(7_200_000), 3600)), "needs", "overdue waits on a person");
  eq((P.goalOutcomeFinish(goal("deployment", ago(1000), 3600)) as any).reading_due_at, undefined, "the next window has not had time to end");
  const rehearsal = P.goalOutcomeFinish(goal("rehearsal", ago(7_200_000), 3600)) as any;
  eq([rehearsal.reading_due_at, rehearsal.last.rehearsal], [undefined, true], "a rehearsal is labelled and never due");
});

await leg("P6g the card of an overdue reading claims a miss only when the last value missed, with no open breach returned", async () => {
  const { goalWaits } = await import(join(CP, "server/routes/work.ts")), ended = new Date(Date.now() - 7_200_000).toISOString();
  const card = (value: number) => goalWaits({ repo: "card", program_id: "a".repeat(16), state: "finished", outcome_required: true, ledger: { outcome: { observation: "stale",
    metric: "errors", target: 0, direction: "decrease", window_seconds: 3600, measurement: { scope: "deployment", environment: "staging", sha256: "a".repeat(64), value,
      ended_at: ended, observed_at: ended, expires_at: ended } } } } as any).map((w: any) => w.why);
  eq(card(0), ["A new outcome reading is due. The last one no longer counts."], "met: nothing about a miss");
  eq(card(1), ["A new outcome reading is due. The last one missed the target and no longer counts."], "missed: the card says so");
});

/** Records that a finished goal's last production reading, a met one, ended `ago` ms ago. */
const saysReading = (d: string, p: Prog & { id: string }, ago: number): string => {
  const goal_sha256 = p.rec.spec_sha256, h = (c: string) => c.repeat(64), ship = "ship-20261230T000001Z-bbbbbb", end = Date.now() - ago, at = (ms: number) => new Date(end + ms).toISOString();
  const agreement = { goal_sha256, request_ref: "cut-errors", owner: "checkout", metric: "errors", baseline: 1, direction: "decrease", target: 0, window_seconds: 60,
    observer: { public_key: h("e"), target: "web", environment: "production", min_samples: 1, max_age_s: 600 } };
  const id = rg.outcomeId(rg.outcomeInput(agreement, goal_sha256));
  says(d, p, { state: "finished", goal_sha256, ledger: { outcome: { ...agreement, id, observation: "stale",
    measurement: { scope: "deployment", move: ship, target: "web", environment: "production", record: ship, value: 0, samples: 1, generation: 1, sha256: h("a"),
      started_at: at(-60_000), ended_at: at(0), observed_at: at(0), expires_at: at(600_000), prior_misses: 0, expectation_sha256: id,
      goal_sha256, composite_sha256: h("b"), release_sha256: h("c"), installation_sha256: h("d"), boundary_sha256: h("f") } } } });
  return ship;
};

await leg("P6e Needs you holds one reading card for an overdue production reading and counts it; with an open miss the miss card alone", async () => {
  const W = await import(join(CP, "server/routes/work.ts"));
  const d = folder("due/shop"), p = goalIn(d, "Cut order errors."); edit(p, { complete: true }); register([d]);
  const read = async (ago: number) => {
    const ship = saysReading(d, p, ago);
    const t = mk(), goals = await call(t, "GET", "/v1/programs"), goal = goals.json.programs.find((g: any) => g.program_id === p.id);
    const needs = await call(t, "GET", `/v1/needs?repo=${encodeURIComponent(goal.repo)}`);
    t.close();
    return { goal, count: needs.json.count as number,
      cards: (needs.json.queue as { id: string }[]).map((n) => n.id).filter((id) => id.startsWith(`goal:${p.id}:`)) };
  };
  const fresh = await read(30_000), due = await read(7_200_000);
  eq(fresh.cards, [], "a reading that still counts asks nothing");
  eq([fresh.count, due.cards, due.count], [0, [`goal:${p.id}:reading`], 1], "one reading card, counted by the badge");
  const ship = "ship-20261230T000001Z-bbbbbb", open = { ...due.goal, outcome_breach: { miss: ship, opened_at: "2026-12-30T00:00:01.000Z", environment: "production" } };
  eq(W.goalWaits(open).map((w: { id: string }) => w.id), [`goal:${p.id}:outcome`], "an open miss shows the miss card only");
});

await leg("P6f the outcome collector runs only on the Hub of this machine, says a refused file once, and stops when the app closes", async () => {
  const { outcomeInbox } = await import(join(LK, "ship/program_deploy.ts"));
  const d = folder("refused/shop"), p = goalIn(d, "Keep checkout fast."); register([d]);
  const file = outcomeInbox(d, p.id, process.env).path; mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 }); writeFileSync(file, "{}", { mode: 0o620 }); chmodSync(file, 0o620);
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval, write = process.stdout.write;
  const ticks: (() => void)[] = [], timers: unknown[] = [], cleared: unknown[] = [], said: string[] = [];
  globalThis.setInterval = ((f: () => void, ms?: number) => { const t = realSet(f, ms); if (String(f).includes("collecting outcomes failed")) { ticks.push(f); timers.push(t); } return t; }) as typeof setInterval;
  globalThis.clearInterval = ((t: Parameters<typeof clearInterval>[0]) => { cleared.push(t); realClear(t); }) as typeof clearInterval;
  try {
    const away = mk({ loopback: false, token: "owner-secret" });
    eq(ticks.length, 0, "an app other machines reach runs no collector");
    away.close();
    const far = createApp({ dbPath: join(T, "far-collector.db"), repoDir: d, loopbackOnly: true, far: { names: [], public_url: null } });
    eq(ticks.length, 0, "the second app of a process, the one for other machines, runs no collector of its own");
    far.close();
    const t = mk();
    eq(ticks.length, 1, "the app of this machine runs one");
    process.stdout.write = ((s: string) => { said.push(String(s)); return true; }) as typeof process.stdout.write;
    for (let i = 0; i < 2; i++) { ticks[0]!(); await Bun.sleep(1500); }
    process.stdout.write = write;
    eq(said.filter((s) => s.includes(`outcome of goal ${p.id}:`)).map((s) => s.includes("unsafe observation file")), [true], "said once over two ticks");
    t.close();
    ok(cleared.includes(timers[0]), "closing the app stops the timer");
  } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; process.stdout.write = write; rmSync(file, { force: true }); }
});

await leg("P6h two repositories with one goal id: a refusal stays on its own card and is logged for each, and goes with the file", async () => {
  const { outcomeInbox } = await import(join(LK, "ship/program_deploy.ts"));
  const two = ["twin-a/cart", "twin-b/cart"].map((path) => { const d = folder(path), p = goalIn(d, "Cut cart errors."); edit(p, { complete: true }); saysReading(d, p, 7_200_000); return { d, p, repo: path }; });
  const [a, b] = two as [(typeof two)[0], (typeof two)[0]];
  eq(a.p.id, b.p.id, "one goal id in both repositories");
  register([a.d, b.d]);
  const drop = (d: string) => { const file = outcomeInbox(d, a.p.id, process.env).path; mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 }); writeFileSync(file, "{}"); chmodSync(file, 0o620); return file; };
  const realSet = globalThis.setInterval, write = process.stdout.write, ticks: (() => void)[] = [], said: string[] = [];
  globalThis.setInterval = ((f: () => void, ms?: number) => { if (String(f).includes("collecting outcomes failed")) ticks.push(f); return realSet(f, ms); }) as typeof setInterval;
  let t: App | undefined;
  const why = async (checkout: string): Promise<string> => {
    const goals = await call(t!, "GET", "/v1/programs"), repos = goals.json.programs.filter((g: any) => g.program_id === a.p.id).map((g: any) => g.repo as string);
    const repo = repos.find((r: string) => r.endsWith(checkout));
    ok(repo, `the goal of ${checkout} is listed: ${JSON.stringify(goals.json.programs.map((g: any) => [g.program_id, g.repo]))}`);
    const needs = await call(t!, "GET", `/v1/needs?repo=${encodeURIComponent(repo)}`);
    return JSON.stringify((needs.json.queue as { id: string }[]).filter((n) => n.id === `goal:${a.p.id}:reading`));
  };
  const pass = async () => { process.stdout.write = ((s: string) => { said.push(String(s)); return true; }) as typeof process.stdout.write; ticks[0]!(); await Bun.sleep(3000); process.stdout.write = write; };
  const files: string[] = [];
  try {
    t = mk();
    files.push(drop(a.d));
    await pass();
    const [mine, theirs] = [await why(a.repo), await why(b.repo)];
    ok(mine.includes("The observer's last file was refused: Unsafe observation file."), `the refused repository says why: ${mine}`);
    ok(theirs.includes("A new outcome reading is due.") && !theirs.includes("refused"), `the other repository's card has no refusal: ${theirs}`);
    files.push(drop(b.d));
    await pass();
    eq(said.filter((s) => s.includes(`outcome of goal ${a.p.id}:`)).map((s) => s.slice(s.indexOf("(repository "))),
      [`(repository ${a.repo})\n`, `(repository ${b.repo})\n`], "each repository's refused file is said once");
    for (const file of files) rmSync(file);
    await pass();
    const gone = await why(a.repo);
    ok(gone.includes("A new outcome reading is due.") && !gone.includes("refused"), `no file, no reason: ${gone}`);
  } finally { globalThis.setInterval = realSet; process.stdout.write = write; t?.close(); for (const file of files) rmSync(file, { force: true }); }
});

await leg("P7m a production replacement needs a one-use permit digest in its boundary", async () => {
  const { outcomeBoundary } = await import("../../../loki-ts/src/ship/business_outcome.ts"), { outcomeId } = rg;
  const h = (c: string) => c.repeat(64), observer = { public_key: h("e"), max_age_s: 3600, min_samples: 1, target: "web", environment: "production" };
  // the key order outcomeInput returns: the id is taken over the agreement as written
  const agreement = { goal_sha256: h("1"), request_ref: "req-1", owner: "ann", metric: "errors", baseline: 5, direction: "decrease", target: 0, window_seconds: 60, observer } as any;
  const prior = { move: "ship-old", boundary_sha256: h("2"), installation_sha256: h("3"), composite_sha256: h("4"), release_sha256: h("5"), miss: "ship-miss",
    miss_sha256: h("6"), opened_at: "2026-01-01T00:00:00.000Z" };
  const site = (predecessor: unknown) => ({ scope: "deployment", repository: "github.com/o/r", goal_sha256: h("1"), expectation_sha256: outcomeId(agreement),
    composite_sha256: h("7"), release_sha256: h("8"), installation_sha256: h("9"), move: "ship-new", target: "web", environment: "production",
    deployed_at: "2026-01-02T00:00:00.000Z", observer: h("e"), max_age_s: 3600, predecessor }) as any;
  let refused = "";
  try { outcomeBoundary(site(prior), agreement); } catch (e) { refused = (e as Error).message; }
  eq(refused, "The preceding incident does not match this installation.", "no permit, no production predecessor");
  eq(outcomeBoundary(site({ ...prior, recovery_sha256: h("a") }), agreement).predecessor?.recovery_sha256, h("a"), "the permit is bound into the boundary");
});

await leg("P7n a recovery switch needs the Hub owner, approval a signed-in administrator older than the request, and a waiting approval survives", async () => {
  const d = folder("recovery"), p = goalIn(d); register([d]);
  execFileSync("git", ["-C", d, "remote", "add", "origin", "https://github.com/acme/recovery.git"]);
  writeFileSync(p.path, JSON.stringify({ ...JSON.parse(readFileSync(p.path, "utf8")), complete: true }));
  const t = mk({ tenancy: true, queue: true, token: "owner-secret" });
  try {
    const people = await import(join(CP, "db/people.ts"));
    ten.createOrg(t.db, { id: "acme", name: "Acme" }); ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/recovery"] });
    const long = new Date(Date.now() - 86_400_000);
    for (const id of ["ada", "bea", "cy"]) { ten.createUser(t.db, { id }); ten.setMembership(t.db, { orgId: "acme", userId: id, role: "admin", at: long }); }
    const signIn = (id: string) => {
      sq(t).query("insert into identities (org_id, user_id, subject, active, created_at, updated_at) values ('acme', ?, ?, 1, ?, ?) on conflict do nothing")
        .run(id, "idp|" + id, long.toISOString(), long.toISOString());
      return people.openSession(t.db, "acme", id, "sso").token as string;
    };
    const route = "/v1/programs/" + p.id + "/recovery", ada = signIn("ada"), bea = signIn("bea");
    const post = (tok: string, body: unknown) => call(t, "POST", route, { tok, body });
    const computer = ten.createToken(t.db, { orgId: "acme", userId: "bea", name: "computer-bea" }).token;
    // 1: off until the Hub owner switches it on; neither a computer token nor an administrator can
    eq((await call(t, "GET", route, { tok: ada })).json.on, false, "off when absent");
    eq([(await post(computer, { act: "switch", on: true })).status, (await post(ada, { act: "switch", on: true })).status], [403, 403], "the Hub owner only");
    eq((await post("owner-secret", { act: "switch", on: true })).status, 200, "the Hub owner");
    eq((await post("owner-secret", { act: "allow", digest: "x" })).status, 403, "the Hub owner token never approves");
    const who = { org: "acme", repo: "acme/recovery", program: p.id, user: "ada", label: "user:ada@acme" };
    const pin = (commit: string) => ({ program: p.id, target: "web", environment: "production", composite_sha256: "a".repeat(64), expectation_sha256: "b".repeat(64),
      miss: "ship-miss", miss_sha256: "c".repeat(64), builds: [{ step: ".", commit, setup: "s" }] }) as any;
    const first = P.recoveryAuthority(t.db, who);
    eq(first.authority(pin("one"), "check"), null, "no permit yet");
    const digest = first.asked()!;
    eq((await post(ada, { act: "allow", digest })).status, 403, "not the requester");
    eq((await post(computer, { act: "allow", digest })).status, 403, "1: a computer token cannot approve");
    for (const how of ["setup", "invite", "link"])
      eq((await post(people.openSession(t.db, "acme", "bea", how).token, { act: "allow", digest })).status, 403, how + " sign-in cannot approve");
    // 2: an administrator made after the request, and one whose link the requester issued
    ten.createUser(t.db, { id: "dot" }); ten.setMembership(t.db, { orgId: "acme", userId: "dot", role: "admin" });
    eq((await post(signIn("dot"), { act: "allow", digest })).status, 403, "2: newer than the request");
    sq(t).query("insert into org_invites (id, org_id, role, invited_by, created_at, expires_at, secret_sha256, used_by) values ('i1','acme','admin',?,?,?,'x','cy')")
      .run(who.label, long.toISOString(), long.toISOString());
    eq((await post(signIn("cy"), { act: "allow", digest })).status, 403, "2: signed in by the requester's link");
    eq((await post(bea, { act: "allow", digest })).status, 200, "another administrator approves");
    // the approver pressing release, or a releaser who issued the approver's link, spends nothing and leaves the approval
    eq(P.recoveryAuthority(t.db, { ...who, user: "bea", label: "user:bea@acme" }).authority(pin("one"), "check"), null, "not the approver");
    sq(t).query("insert into org_invites (id, org_id, role, invited_by, created_at, expires_at, secret_sha256, used_by) values ('i2','acme','admin','user:cy@acme',?,?,'y','bea')")
      .run(long.toISOString(), long.toISOString());
    eq(P.recoveryAuthority(t.db, { ...who, user: "cy", label: "user:cy@acme" }).authority(pin("one"), "spend"), null, "not who issued the approver's link");
    sq(t).query("delete from org_invites where id = 'i2'").run();
    // 5: another build's request leaves the approval in place
    P.recoveryAuthority(t.db, who).authority(pin("two"), "check");
    const permit = P.recoveryAuthority(t.db, who).authority(pin("one"), "check");
    ok(permit, "5: the approval still stands");
    // 4: spending removes it, and it is not usable twice
    eq(P.recoveryAuthority(t.db, who).authority(pin("one"), "spend"), permit, "4: spent once");
    eq([(await call(t, "GET", route, { tok: ada })).json.approval, P.recoveryAuthority(t.db, who).authority(pin("one"), "spend")], [null, null], "4: gone");
    // 3: the spend row names the approver and outlives audit retention
    const { setRetention, applyRetention } = await import(join(CP, "db/prune.ts"));
    setRetention(sq(t), "acme", { audit: 1 }, "test"); applyRetention(sq(t), new Date(Date.now() + 3 * 86_400_000));
    const spent = sq(t).query("select detail from actions where kind = 'recovery.spend'").all() as { detail: string }[];
    eq(spent.map((r) => JSON.parse(r.detail).approver), ["bea"], "3: kept, with the approver");
  } finally { t.close(); }
});

await leg("P7l production learning holds without scope or a decision and writes nothing", async () => {
  const tok = "owner-secret", d = folder("learning-hold"), p = goalIn(d); register([d]);
  const t = mk({ tenancy: true, queue: true, token: tok });
  try {
    const before = tables(t), base = "/v1/programs/" + p.id;
    const read = await call(t, "GET", base + "/plan-delivery?environment=production", { tok });
    eq([read.status, read.json.code, read.json.save], [409, "production_learning_unavailable", undefined], "no organisation, no scope");
    for (const body of [{ environment: "production", act: "save" }, { environment: "production", act: "deploy", miss: "a" },
      { environment: "production", act: "erase", example_sha256: "a".repeat(64), extra: "x" }])
      eq((await call(t, "POST", base + "/regression-example", { tok, body })).status, 400, "one exact decision");
    eq((await call(t, "GET", base + "/plan-delivery?environment=production", { tok, peer: "192.0.2.1" })).status, 403, "this machine only");
    eq(tables(t), before, "nothing was written");
  } finally { t.close(); }
});

await leg("P7r a separately enrolled receiver attests only the exact completed output, with fresh signed evidence", async () => {
  const { configuredReceiverAttestation } = await import(join(CP, "server/receiver_attestation.ts"));
  const { signDeployRecord } = await import(join(LK, "util/receipt_signer.ts"));
  const { generateKeyPairSync } = await import("node:crypto");
  const owner = generateKeyPairSync("ed25519"), other = generateKeyPairSync("ed25519");
  const key = Buffer.from(owner.publicKey.export({ format: "jwk" }).x!, "base64url");
  const hash = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
  const setting = "LOKI_HUB_RECEIVER_ATTESTATION_SHA256", env = process.env;
  const previous = ["HOME", setting].map(k => [k, env[k]] as const);
  try {
    env.HOME = join(T, "attestation-home");
    const dir = join(env.HOME, ".loki", "receiver-attestation");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const put = (name: string, bytes: string) => {
      writeFileSync(join(dir, name), bytes, { mode: 0o600 });
      return hash(bytes);
    };
    const spec = { schema: "loki.receiver-enrollment/1", org: "acme", project: "catalog", host: "git.acme.example:9443",
      repo: "acme/catalog", requester: "ada", scope_action: 11, reader: "bea", reader_scope_action: 12,
      receiver: "acme/reader", head: "c".repeat(40), base_ref: "refs/heads/main",
      installation_sha256: hash("reader installation"), public_key: key.toString("hex"), observer_sha256: hash("observer") };
    const enroll = (doc: object) => env[setting] = put("enrollment.json", JSON.stringify(doc));
    for (const change of [{ reader: spec.requester }, { receiver: spec.repo }, { reader_scope_action: 11 },
      { host: "git.acme.example:443" }, { checkout: "/untrusted" }]) {
      enroll({ ...spec, ...change });
      eq(configuredReceiverAttestation(), undefined, "ambiguous enrollment, path or identity");
    }
    const enrollment_sha256 = enroll(spec);
    const reader = configuredReceiverAttestation();
    const receiver_sha256 = rg.receiverDigest(spec.host, spec.receiver, spec.base_ref, spec.head);
    eq([reader.reader_key_sha256, reader.receiver_sha256, reader.peer(), reader.public_key],
      [hash(key), receiver_sha256, undefined, undefined], "only identity pins, no implicit report or exposed key");
    const now = Date.now(), at = (s: number) => new Date(now + s * 1000).toISOString();
    const base = { schema: "loki.receiver-attestation/1", phase: "peer", enrollment_sha256, receiver_sha256,
      installation_sha256: spec.installation_sha256, reader_scope_action: 12, observed_at: at(-5), expires_at: at(295), passed: true };
    const output = { item: "q-" + randomUUID(), program: "a".repeat(16), assignment_sha256: hash("job"),
      integrated_head: "d".repeat(40), result_sha256: hash("output"), composite_sha256: hash("signed result"), finished_at: at(-10) };
    const joint = { ...base, ...output, phase: "joint" }, file = "joint-" + output.assignment_sha256 + ".json";
    const signed = (data: object, key = owner.privateKey) => JSON.stringify(signDeployRecord(data, key)) + "\n";
    const peer = put("peer.json", signed(base));
    eq([reader.peer()?.report_sha256, reader.joint(output)], [peer, undefined], "a fresh peer sighting never establishes joint success");
    for (const change of [{ passed: false }, { observed_at: at(30) }, { expires_at: at(296) },
      { observed_at: at(-30), expires_at: at(-1) }, { installation_sha256: hash("replacement") },
      { reader_scope_action: 13 }, { receiver_sha256: hash("new head") }, { path: "other" }]) {
      put("peer.json", signed({ ...base, ...change }));
      eq(reader.peer(), undefined, "refuse false, stale, extended or changed peer proof");
    }
    put("peer.json", signed(base));
    for (const invalid of [signed(joint, other.privateKey), signed(joint).replace("true", "false"),
      signed(joint).replace('{"schema"', '{"phase":"joint","schema"'),
      signed({ ...joint, observed_at: output.finished_at, expires_at: at(60) }), signed({ ...joint, phase: "peer" })]) {
      put(file, invalid);
      eq(reader.joint(output), undefined, "refuse another signer, edited, duplicate, premature or wrong phase");
    }
    const first = put(file, signed(joint));
    eq(reader.joint(output)?.report_sha256, first, "the original output has its own report");
    for (const change of [{ item: "q-" + randomUUID() }, { program: "b".repeat(16) }, { result_sha256: hash("different") },
      { integrated_head: "e".repeat(40) }, { composite_sha256: hash("other") }, { finished_at: at(-11) },
      { assignment_sha256: hash("other assignment") }, { assignment_sha256: "../peer" }])
      eq(reader.joint({ ...output, ...change }), undefined, "never stitch outputs or take a path");
    const next = put(file, signed({ ...joint, observed_at: at(-1) }));
    ok(next !== first && configuredReceiverAttestation()?.joint(output)?.report_sha256 === next,
      "a refreshed observation of the same output survives reopening");
    chmodSync(join(dir, file), 0o644);
    eq(reader.joint(output), undefined, "nonprivate evidence is withheld");
    chmodSync(join(dir, file), 0o600);
    put("enrollment.json", JSON.stringify({ ...spec, reader_scope_action: 13 }));
    eq([reader.current(), reader.peer(), reader.joint(output), configuredReceiverAttestation()],
      [false, undefined, undefined, undefined], "withdrawn enrollment invalidates both reports without a restart");
  } finally { for (const [k, v] of previous) { if (v === undefined) delete env[k]; else env[k] = v; } }
});

await leg("P7c the enrolled local catalog creates only the missing rehearsal manifest and reopens a lost reply", async () => {
  // Exercise the stock service with an in-process stand-in for the already verified Hub source.
  const { rehearsalCatalog } = await import(join(CP, "server/rehearsal_catalog.ts"));
  const { actorStore, awayStore } = await import(join(CP, "server/actor.ts"));
  const { linkSync, renameSync, statSync } = await import("node:fs");
  const env = process.env, setting = "LOKI_HUB_REHEARSAL_CATALOG_SHA256";
  const previous = [setting, "HOME", "LOKI_TENANCY", "LOKI_QUEUE", "LOKI_HUB_GOALS", "LOKI_E10_STAGE"]
    .map(k => [k, env[k]] as const);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const ship = (suffix: string) => "ship-20261230T000000Z-" + suffix.repeat(6);
  const denied = (f: () => void) => { try { f(); } catch { return true; } return false; };
  try {
    env.HOME = join(T, "catalog-home"); env.LOKI_TENANCY = "1"; env.LOKI_QUEUE = "control"; env.LOKI_HUB_GOALS = "1";
    delete env.LOKI_E10_STAGE;
    const root = join(env.HOME, ".loki", "rehearsal-catalog"), file = join(root, "enrollment.json");
    const goal_sha256 = hash("catalog goal"), program = goal_sha256.slice(0, 16);
    const org = "acme", item = "q-" + randomUUID(), target = "catalog", environment = "preview";
    const metric = "rehearsal_manifest_available", installation_sha256 = hash("installation"), move_id = ship("a");
    const release_sha256 = hash("protected"), assignment_sha256 = hash("assignment"), composite_sha256 = hash("composite");
    const expectation_sha256 = hash("expectation"), boundary_sha256 = hash("boundary"), miss = ship("b"), miss_sha256 = hash("miss");
    const receipt = { rehearsed: true, program, target, environment, move_id, assignment_sha256, composite_sha256,
      protected_sha256: release_sha256, scope_kind: "paired_receiver", single_sha256: hash("primary"), receiver_sha256: hash("receiver") };
    const scope = { program, target, environment, receipt, expectation_sha256, boundary_sha256, miss, miss_sha256 };
    const fields = { org, item, program, target, environment, assignment_sha256, move_id, installation_sha256,
      release_sha256, expectation_sha256, boundary_sha256, miss, miss_sha256, metric };
    const config = JSON.stringify({ schema: "loki.rehearsal-catalog/1", ...fields }), pin = hash(config);
    const dir = join(root, installation_sha256), path = join(dir, "release.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    env[setting] = pin;
    eq(rehearsalCatalog(pin), undefined, "missing enrollment is disabled");
    writeFileSync(file, config, { mode: 0o600, flag: "wx" });
    eq([spawnLib.childEnv()[setting], env[setting]], [undefined, pin], "child did not inherit or remove the owner pin");
    const resolve = rehearsalCatalog(pin);
    const boundary = { scope: "rehearsal", move: move_id, target, environment, goal_sha256, release_sha256, installation_sha256,
      expectation_sha256, composite_sha256, boundary_sha256, expectation: { metric, direction: "increase", baseline: 0,
        target: 1, observer: { target, environment } } };
    const incident = { miss, miss_sha256, state: "open" };
    const measurement = { ...boundary, record: miss, sha256: miss_sha256, value: 0, incident, expires_at: new Date(Date.now() + 60000).toISOString() };
    const members = [{ repo: "acme/catalog", head: "a".repeat(40), tree: "b".repeat(40), archive_sha256: hash("tar") }];
    let live = true;
    const source = { org, item, assignment_sha256, boundary, measurement, members, current: () => live };
    const owner = { kind: "owner", label: "Catalog operator" };
    eq(actorStore.run({ kind: "user", label: "owner" }, () => resolve(scope, source)), undefined, "owner label cannot grant authority");
    actorStore.run(owner, () => {
      const expired = new Date(0).toISOString();
      eq([awayStore.run(true, () => resolve(scope, source)), resolve(scope, { ...source, org: "other" }),
        resolve(scope, { ...source, measurement: { ...measurement, expires_at: expired } }),
        resolve(scope, { ...source, boundary: { ...boundary, expectation: { ...boundary.expectation, metric: "orders" } } }),
        resolve(scope, { ...source, members: [...members, ...members] })],
        [undefined, undefined, undefined, undefined, undefined], "remote, foreign, stale, unrelated and expanded scopes stay disabled");
      const service = resolve(scope, source), action = hash("approved"), repair = ship("c"), hold = ship("d");
      const grant = { action_sha256: action, repair, mode: "apply", current: () => live };
      const link = { ...grant, hold, miss, reference: service.reference }, adapter = service.open(grant);
      eq(adapter.read(action, link), "pending", "a review performs no write");
      const apply = () => adapter.applyOnce(action, link);
      live = false;
      eq([denied(apply), existsSync(path)], [true, false], "withdrawn source blocks the effect");
      live = true;
      writeFileSync(path, "other", { mode: 0o600, flag: "wx" });
      eq([resolve(scope, source), denied(apply), readFileSync(path, "utf8")], [undefined, true, "other"], "never overwrite an existing manifest");
      rmSync(path);
      apply(); // Discard the reply before the effect can be recorded.
      const expected = { schema: "loki.rehearsal-manifest/1", ...fields, enrollment_sha256: pin, members,
        action_sha256: action, hold, repair, reference: service.reference };
      const bytes = JSON.stringify(expected) + "\n";
      eq([readFileSync(path, "utf8"), statSync(path).mode & 0o777, denied(apply)], [bytes, 0o600, true], "one complete private manifest");
      const after = { ...source, measurement: { ...measurement, expires_at: expired, incident: { ...incident, state: "awaiting_observation",
        effect: { state: "awaiting_effect", hold, action_sha256: action }, repair: { record: repair, by: "owner", reference: service.reference } } } };
      const again = rehearsalCatalog(pin)(scope, after).open({ ...grant, mode: "reconcile" });
      eq([again.read(action, link), again.read(hash("other"), link), denied(() => again.applyOnce(action, link))],
        ["applied", "conflict", true], "a stale signed miss can corroborate only its exact prior effect without another write");
      // Reproduce the two names left by an interruption after atomic publication.
      const staged = join(dir, ".release-" + hash(bytes)), unrelated = join(dir, ".release-" + hash("unrelated"));
      const reopen = () => rehearsalCatalog(pin)(scope, after);
      linkSync(path, unrelated);
      eq(reopen(), undefined, "an unrelated second link cannot attest a service effect");
      renameSync(unrelated, staged);
      const lost = reopen().open({ ...grant, mode: "reconcile" });
      eq([lost.read(action, link), lost.read(action, { ...link, hold: ship("e") }),
        denied(() => lost.applyOnce(action, link)), statSync(staged).nlink, readFileSync(path, "utf8")],
        ["applied", "conflict", true, 2, bytes], "reopening the exact publication is read-only even before staging cleanup");
      linkSync(path, unrelated);
      eq(reopen(), undefined, "a third link is never the interrupted publication");
      rmSync(unrelated);
      rmSync(path);
      eq([reopen(), existsSync(path), readFileSync(staged, "utf8")], [undefined, false, bytes],
        "staging alone cannot establish publication and is never installed at readback");
      renameSync(staged, path);
      const alternate = hash("another installation");
      const foreign = { ...after, boundary: { ...boundary, installation_sha256: alternate },
        measurement: { ...after.measurement, installation_sha256: alternate } };
      eq(rehearsalCatalog(pin)(scope, foreign), undefined, "another installation cannot borrow a matching signed correction");
      writeFileSync(path, JSON.stringify({ ...expected, installation_sha256: alternate }) + "\n");
      eq([reopen(), again.read(action, link)], [undefined, "conflict"], "foreign manifest rejected on restart and existing reader");
      writeFileSync(path, bytes);
      env[setting] = hash("changed");
      eq([again.read(action, link), rehearsalCatalog(pin)], ["conflict", undefined], "the boot pin cannot be switched");
      env[setting] = pin;
      renameSync(dir, dir + ".original"); mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
      eq([resolve(scope, after), rehearsalCatalog(pin)(scope, after)], [undefined, undefined], "a replacement service cannot borrow the effect");
    });
  } finally { for (const [k, value] of previous) { if (value === undefined) delete env[k]; else env[k] = value; } }
});

await leg("P8 an answer to a part's question lands in the goal's record as `loki answer` puts it there, and the real `loki status` then shows the question closed", async () => {
  const d = folder("ask"), p = goalIn(d); register([d]);
  const run = join(d, ".loki", "runs", "e10-a3"), ev = (seq: number, type: string, data: unknown) => JSON.stringify({ v: 1, seq, ts: new Date().toISOString(), run: "e10-a3", type, stage: null, data }); mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "events.jsonl"), `${[ev(0, "run.started", {}), ev(1, "run.completed", { verdict: "SPEC_CONFLICT" })].join("\n")}\n`);
  const t = mk({ bin: REAL }), list = await call(t, "GET", "/v1/programs"); eq([list.json.skipped, list.json.programs.length], [[], 1], list.text.slice(0, 300));
  eq([list.json.programs[0].repo, list.json.programs[0].program_id, list.json.programs[0].questions.map((q: any) => q.run_id)], ["ask", p.id, ["e10-a3"]], "the real status names the question");
  const r = await call(t, "POST", `/v1/programs/${p.id}/answer`, { body: { run_id: "e10-a3", text: "Only the public pages" } }); eq([r.status, r.json.ok, r.json.part], [200, true, "p3"], r.text);
  eq(onDisk(p).answers.map((a: any) => [a.wave, a.source, a.text]), [[2, "loki answer e10-a3 (part p3)", "Only the public pages"]], "the record");
  eq((await call(t, "POST", `/v1/programs/${p.id}/answer`, { body: { run_id: "e10-a3", text: "Only the public pages" } })).json.deduped, true, "a double click"); eq(onDisk(p).answers.length, 1, "is one answer");
  eq((await call(t, "GET", `/v1/programs/${p.id}`)).json.questions, [], "closed at once: an action never leaves the page an old answer");
  eq((await call(t, "POST", `/v1/programs/${p.id}/answer`, { body: { run_id: "e10-a3", decide: true } })).status, 200, "let Loki decide"); ok(onDisk(p).answers.length === 2, "kept too");
  eq((await call(t, "POST", `/v1/programs/${p.id}/answer`, { body: { run_id: "e10-nope", text: "x" } })).json.code, "part_not_found", "a run that is no part of it");
  edit(p, { wanted: "stopped" }); eq((await call(t, "POST", `/v1/programs/${p.id}/answer`, { body: { run_id: "e10-a3", text: "y" } })).json.code, "goal_stopped", "a stopped goal");
  t.close();
});

await leg("P9 many folders and many pages: at most four folders are asked at once, each once, the answer is shared for a few seconds, and an action asks again", async () => {
  const dirs = Array.from({ length: 9 }, (_, i) => folder(`many/f${i}`)), ps = dirs.map((d) => { const p = goalIn(d); says(d, p); writeFileSync(join(d, "wait"), "0.15"); return p; }); register(dirs); rmSync(LOG, { force: true });
  const t = mk(), [a, b] = await Promise.all([call(t, "GET", "/v1/programs"), call(t, "GET", "/v1/programs")]); eq([a.json.programs.length, b.json.programs.length], [9, 9], "both pages have every goal");
  let on = 0, most = 0; for (const l of asked()) { on += l.startsWith("+") ? 1 : -1; most = Math.max(most, on); }
  eq([asked().filter((l) => l.startsWith("+")).length, most], [9, 4], "asked once each, at most four at a time");
  await call(t, "GET", "/v1/programs"); eq(asked().filter((l) => l.startsWith("+")).length, 9, "a page a moment later shares the answer");
  eq((await call(t, "POST", `/v1/programs/${ps[0]!.id}/stop`)).json.code, "goal_in_two_folders", "the same goal in nine folders: which one is asked, never guessed");
  eq((await call(t, "POST", `/v1/programs/${ps[0]!.id}/stop`, { body: { repo: "f3" } })).status, 200, "named"); eq(ps.map((p) => onDisk(p).wanted === "stopped").indexOf(true), 3, "and only that one");
  await call(t, "GET", "/v1/programs"); eq(asked().filter((l) => l.startsWith("+")).length, 10, "after an action only that folder is asked again");
  let clock = 0, asks = 0; const rd = P.statusReader(async () => { asks++; return { program: { state: "running" } }; }, () => clock); await rd.read("x"); await Bun.sleep(0); clock = P.STATUS_KEEP_MS - 1; await rd.read("x"); eq(asks, 1, "kept"); clock = P.STATUS_KEEP_MS; await rd.read("x"); eq(asks, 2, "then read again");
  let late = 0, tick = 0; const ids = ["a", "b", "c"], slow = P.statusReader(async () => { const k = ids[late++]; await Bun.sleep(80); return { program: { k } }; }, () => tick, 30), k = async () => { const a = await slow.read("y"); return a && a.program.k; };
  eq(await k(), null, "a slow folder: no answer yet"); await Bun.sleep(70); tick = P.STATUS_KEEP_MS; eq([await k(), late], ["a", 2], "later the page gets the answer that came, while the folder is asked again"); await Bun.sleep(70); eq(await k(), "b", "then the newer one"); slow.forget("y"); eq(await k(), null, "after an action, never an answer from before it");
  t.close();
});

await leg("P15 a goal at rest is answered at once and asked again only when its record or a run of it changed; a goal that runs shows its new state on the next look", async () => {
  const d = folder("rest"), p = goalIn(d); let clock = 1_000_000, asks = 0, state = "stopped";
  const rd = P.statusReader(async () => { const s = state; asks++; await Bun.sleep(50); return { program: { state: s } }; }, () => clock), look = async () => { const t = performance.now(), a = await rd.read(d); return { state: a.program.state, waited: performance.now() - t >= 40, asks }; };
  eq(await look(), { state: "stopped", waited: true, asks: 1 }, "the first look waits for the answer");
  clock += 10_000; eq(await look(), { state: "stopped", waited: false, asks: 1 }, "nothing changed: the kept answer, and no process");
  edit(p, { wanted: "running", stop_reason: "a change" }); state = "running"; eq(await look(), { state: "running", waited: true, asks: 2 }, "the record changed: the new state on this look");
  clock += P.STATUS_KEEP_MS; state = "waiting"; eq(await look(), { state: "waiting", waited: true, asks: 3 }, "a goal that runs is asked again with no file changed");
  clock += P.STATUS_KEEP_MS; state = "finished"; eq(await look(), { state: "finished", waited: true, asks: 4 }, "and one that waits");
  const run = join(d, ".loki", "runs", "e10-a2"); mkdirSync(run, { recursive: true }); writeFileSync(join(run, "events.jsonl"), "{}\n"); eq(await look(), { state: "finished", waited: true, asks: 5 }, "a part's run wrote an event");
  clock += P.STATUS_REST_MS; state = "stopped"; eq(await look(), { state: "finished", waited: false, asks: 6 }, "long after: the kept answer at once, asked again behind it"); await Bun.sleep(70); eq(await look(), { state: "stopped", waited: false, asks: 6 }, "and the next look has what came");
  clock -= 5_000_000; await look(); eq(asks, 7, "a clock set back never keeps an answer for ever"); await Bun.sleep(70);
  rd.forget(d); eq(await look(), { state: "stopped", waited: true, asks: 8 }, "after an action the next look waits for a new answer");
});

await leg("P10 program: true reaches `loki start --program`; an issue is refused in plain words; a continued goal goes on in the folder that holds it", async () => {
  const d1 = folder("a/site"), d2 = folder("b/site"); goalIn(d2); register([d1, d2]);
  const t = mk({ queue: true }), was = spawned.length, go = (body: Record<string, unknown>, path = "/v1/start") => call(t, "POST", path, { body });
  const r = await go({ target: GOAL, repo: "site", program: true }); eq([r.status, r.json.state], [200, "starting"], r.text); eq(spawned.slice(was), [{ argv: [BIN, "start", "--brief", GOAL, "--program"], cwd: d2 }], "the argv and the folder");
  eq((await go({ target: "A new goal", repo: "site", program: true })).status, 400, "a new goal in one of two folders with that name is still asked which");
  const iss = await go({ target: "acme/shop#12", program: true }); eq([iss.status, iss.json.error], [400, "A long goal starts from a sentence, not from an issue. Write what you want done, or untick the long goal box. Nothing was started."], "an issue, refused in a page's words");
  eq([(await go({ target: "x y", program: "yes" })).json.error, (await go({ target: "x y", program: true, split: true })).status, spawnLib.runFlags({ program: false }).flags], ["program must be true or false", 400, []], "only true turns it on, and not with split");
  const c = await go({ target: "Tidy the docs", program: true }, "/v1/start/check"); eq([c.json.ok, checked.at(-1)], [true, [BIN, "start", "--brief", "Tidy the docs", "--dry-run"]], "check first: the CLI's dry run refuses --program, so it checks the rest"); ok(/has no preview/.test(c.json.output), "and says so");
  eq(spawned.length - was, 1, "nothing else was started");
  process.env.LOKI_QUEUE = "control"; try { const q = mk({ queue: true }), x = await call(q, "POST", "/v1/start", { body: { target: "acme/shop#12", program: true } }); eq([x.status, x.json.queued ?? null], [400, null], "a long goal never becomes a queue item, which is one run"); q.close(); } finally { delete process.env.LOKI_QUEUE; }
  t.close();
});

await leg("P10b owner local start binds its accepted UUID, exact checkout and first success agreement through resume", async () => {
  const home = folder("linked-owner-local"), other = folder("linked-owner-other"), target = "Reduce checkout errors from one to zero.";
  const unconfirmedTarget = "Record an unconfirmed local goal before checking its response.";
  register([home, other]);
  const token = "local-goal-owner-test", requestId = randomUUID(), otherId = randomUUID();
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const ledger = await import(join(LK, "plan/ledger.ts"));
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const launches: { argv: string[]; cwd: string; env: Record<string, string>; exit: (code: number, signal: null) => void }[] = [];
  const t = createApp({ dbPath: join(T, "linked-owner-local.db"), repoDir: home, loopbackOnly: true, tenancy: true,
    token, owner: "owner", queue: true, startBin: BIN, startWatchMs: 0,
    spawnImpl: (async (argv: string[], cwd: string, exit: (code: number, signal: null) => void, env: Record<string, string>) => {
      launches.push({ argv, cwd, exit, env });
      if (launches.length === 1) { enter(); await wait; }
      if (argv.includes(unconfirmedTarget)) return { error: "Local spawn response was lost in the fixture." };
      return { pid: 4_200_000 + launches.length };
    }) as never });
  const startBody = { target, repo: "linked-owner-local", program: true };
  const start = (body: object, tok = token) => call(t, "POST", "/v1/start", { tok, body });
  const read = (path: string, tok = token) => call(t, "GET", path, { tok });
  const receiptPath = `/v1/start-receipts/${requestId}`;
  const first = start({ ...startBody, request_id: requestId });
  try {
    await Promise.race([entered, first.then(r => { throw new Error(`start answered before fake spawn: ${r.status}`); })]);
    const launch = launches[0]!, raw = launch.env.LOKI_HUB_GOAL_REQUEST;
    const link = rg.hubGoalInvocation(raw, home, target);
    if (!link) throw new Error("spawn lacked the exact local Hub binding");
    eq([launch.argv, launch.cwd, link], [[BIN, "start", "--brief", target, "--program"], home,
      { request_ref: requestId, owner: "owner", goal_sha256: rg.programKey(target), checkout_sha256: sha(realpathSync(home)) }], "actual spawn env and local argv");
    eq([rg.hubGoalInvocation(raw, other, target), rg.hubGoalInvocation(raw, home, target + " Elsewhere"),
      rg.hubGoalInvocation(JSON.stringify({ ...link, owner: "someone-else" }), home, target)], [null, null, null], "exact checkout, goal and owner are required");

    const p = rg.openProgram(home, target, undefined, link);
    rg.addAcceptance(p, 0, [{ text: "Measure order errors" }]);
    ledger.freezeLines(p, "local fixture");
    rg.addProgramWave(p, [{ id: "orders", title: "Measure errors", slice: "Measure errors for the approved checkout." }]);
    const product = { parts: [{ name: "Orders", lines: ["L1"], must_do: ["Measure order errors"] }] };
    const technical = { orders: [] };
    const shown = { at: rg.nowIso(), on: "record", waits: true, until: null };
    Object.assign(p.rec, { plan: { at: shown.at, depth: { level: "light", reason: "small local goal", by: "rule" },
      product, technical, sha256: sha(JSON.stringify([product, technical])), shown }, wanted: "held" });
    ledger.ask(p, { kind: "plan", text: "Review the order plan" });
    rg.writeProgram(p.path, p.rec);
    writeFileSync(p.path.replace(/\.json$/, ".plan.md"), "Review the order plan\n");
    const path = `/v1/programs/${p.rec.spec_sha256.slice(0,16)}/plan`;
    const decide = (body: object, tok = token) => call(t, "POST", path, { tok, body });
    const expectation = { goal_sha256: link.goal_sha256, request_ref: requestId, owner: "owner", metric: "order_errors",
      baseline: 1, direction: "decrease" as const, target: 0, window_seconds: 1 };

    const reserved = await read(receiptPath), early = await read(path);
    const premature = await decide({ go: true, revision: "f".repeat(64), outcome: expectation });
    eq([reserved.status, reserved.json.state, early.json.waiting, early.json.revision, early.json.request_unavailable,
      premature.status, premature.json.code], [200, "unconfirmed", false, null, true, 409, "goal_request_unconfirmed"],
      "a reserved transport ID is not an accepted request or a plan approval");
    eq([onDisk(p).answers.length, rg.programOutcomePresent(p)], [0, false], "unconfirmed start writes no metric or approval");
    const conflict = await start({ ...startBody, request_id: requestId });
    eq([conflict.status, conflict.json.code, launches.length], [409, "start_request_reserved", 1], "a lost acknowledgement cannot spawn twice");

    release();
    const sent = await first, accepted = await read(receiptPath);
    eq([sent.status, sent.json.client_request_id, sent.json.state, accepted.status, accepted.json.mode, accepted.json.state,
      accepted.json.goal_request], [200, requestId, "starting", 200, "local", "accepted", undefined], "transport acceptance is readable without exposing the private binding");
    ok(sent.json.request_id && sent.json.request_id !== requestId && !sent.json.run_id, "transport and server watch IDs differ and no execution is claimed");
    launch.exit(3, null); // a held plan frees the fake process slot
    eq((await read(receiptPath)).json.state, "accepted", "the start receipt measures acceptance, independent of execution");

    const org = ten.ownerOrg(t.db)!;
    ten.createUser(t.db, { id: "fixture-other-admin" });
    ten.setMembership(t.db, { orgId: org, userId: "fixture-other-admin", role: "admin" });
    const admin = ten.createToken(t.db, { orgId: org, userId: "fixture-other-admin", name: "fixture-other-admin" }).token;
    const visible = await read(path), revision = visible.json.revision;
    eq([visible.status, visible.json.hub_request, visible.json.goal_sha256, visible.json.outcome_state, visible.json.waiting],
      [200, { owner: "owner", request_ref: requestId }, link.goal_sha256, "absent", true], "plan shows public owner and exact accepted goal");
    ok(typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision) && !visible.text.includes(link.checkout_sha256), "the visible plan is pinned without exposing the checkout digest");
    const request = { go: true, revision, outcome: expectation };
    const retainedOnly = { repo: "linked-owner-local", go: true, revision, outcome_id: rg.outcomeId(expectation), retain_only: true };
    const absentReceipt = await decide(retainedOnly);
    eq([visible.json.decision_readback, absentReceipt.status, absentReceipt.json.code, onDisk(p).answers.length],
      [undefined, 400, "bad_plan_retention", 0], "an ordinary goal cannot synthesize a delegated approval receipt");
    const unauthorized = await decide(request, admin), hidden = await read(receiptPath, admin);
    const ownerOnly = await start({ ...startBody, target: unconfirmedTarget, request_id: randomUUID() }, admin);
    eq([unauthorized.status, hidden.status, ownerOnly.status, launches.length], [403, 403, 403, 1],
      "a different authenticated admin cannot start or decide the linked goal or read the owner's receipt");
    const wrongOwner = await decide({ ...request, outcome: { ...expectation, owner: "fixture-other-admin" } });
    const wrongRequest = await decide({ ...request, outcome: { ...expectation, request_ref: otherId } });
    const wrongGoal = await decide({ ...request, outcome: { ...expectation, goal_sha256: "e".repeat(64) } });
    const noMetric = await decide({ go: true, revision });
    const invalidMetric = await decide({ ...request, outcome: { ...expectation, target: 2 } });
    const stale = await decide({ ...request, revision: sha("an earlier revision") });
    eq([wrongOwner, wrongRequest, wrongGoal, noMetric, invalidMetric, stale].map(r => [r.status, r.json.code]),
      [[409,"goal_request_mismatch"],[409,"goal_request_mismatch"],[400,"bad_plan_outcome"],
       [409,"goal_request_mismatch"],[400,"bad_plan_outcome"],[409,"plan_changed"]], "only current Go can bind the first success agreement");
    eq([onDisk(p).answers.length, rg.programOutcomePresent(p)], [0, false], "refusals do not attach any agreement");

    const copy = rg.programRecordPath(other, target);
    mkdirSync(join(other, ".loki", "milestones"), { recursive: true });
    writeFileSync(copy, JSON.stringify(onDisk(p)));
    const wrongCheckout = await start({ ...startBody, repo: "linked-owner-other" });
    rmSync(copy);
    eq([wrongCheckout.status, wrongCheckout.json.code], [409, "goal_request_unconfirmed"], "a copied linked plan cannot dispatch from another checkout");
    const remote = await start({ ...startBody, hub: true }), newIdentity = await start({ ...startBody, request_id: otherId });
    eq([remote.status, remote.json.code, newIdentity.status, newIdentity.json.code, launches.length],
      [409,"goal_request_unconfirmed",409,"goal_request_unconfirmed",1], "remote routing and a replacement client UUID cannot substitute the original");

    const go = await decide(request), again = await decide(request);
    const id = rg.outcomeId(expectation);
    eq([go.status, go.json.outcome_id, again.status, again.json.deduped, onDisk(p).answers.length],
      [200, id, 200, true, 1], "lost Go reply recovers the one answer and exact agreement");
    eq(await rg.programOutcome(p), { ...expectation, id, observation: "pending" }, "the agreement is not yet a measured result");
    eq(rg.hubPlanConsent(rg.readProgram(home, target)!.rec, id), "recorded", "the driver has not consumed the decision yet");
    const resumed = await start(startBody);
    const resumedLink = rg.hubGoalInvocation(launches[1]?.env.LOKI_HUB_GOAL_REQUEST ?? "", home, target);
    eq([resumed.status, resumed.json.client_request_id, launches.length, launches[1]?.cwd, resumedLink],
      [200, undefined, 2, home, link], "resume supplies the original accepted request without a new client UUID");
    const persisted = rg.readProgram(home, target)!;
    ok(ledger.applyAnswers(persisted).go && rg.hubPlanApproved(persisted.rec), "the resumed plan consumes the exact persisted Go");
    eq(rg.hubPlanConsent(persisted.rec, id), "approved", "the resumed driver applied the pinned decision");
    const changedOrders = structuredClone(persisted.rec);
    changedOrders.waves[0]!.parts.orders!.title = "Substituted order";
    eq(rg.hubPlanConsent(changedOrders, id), "awaiting", "a different order cannot inherit the approval");
    eq((await rg.programOutcome(persisted))?.id, id, "resume keeps the first agreed metric");
    launches[1]?.exit(3, null);
    const lostId = randomUUID(), lost = { ...startBody, target: unconfirmedTarget, request_id: lostId };
    const noAck = await start(lost), unknown = await read(`/v1/start-receipts/${lostId}`), retry = await start(lost);
    eq([noAck.status, unknown.status, unknown.json.state, retry.status, retry.json.code, launches.length],
      [500, 200, "unconfirmed", 409, "start_request_reserved", 3], "ambiguous spawn failure cannot become a second attempt or a confirmed plan");
    const queueCount = t.db.$client.query("select count(*) n from queue_items").get() as { n: number };
    eq(queueCount.n, 0, "no linked start was substituted with a remote queue item");
  } finally {
    release();
    await first.catch(() => undefined);
    t.close();
  }
});

await leg("P10c machine owner reviews the exact workspace commits and cannot approve an outdated roster", async () => {
  const { workspaceOf } = await import(join(LK, "plan/orders.ts"));
  const ledger = await import(join(LK, "plan/ledger.ts"));
  const home = folder("owner-workspace/orders"), peer = folder("owner-workspace/client");
  const target = "Keep order totals consistent between the service and client.", requestId = randomUUID();
  const token = "owner-workspace-fixture", id = rg.programKey(target).slice(0, 16), branch = "loki/prog-" + id;
  const original = { HOME: process.env.HOME, GH_HOST: process.env.GH_HOST, LOKI_WORKSPACES: process.env.LOKI_WORKSPACES };
  const fixtureHome = join(T, "owner-workspace-home");
  mkdirSync(join(fixtureHome, ".loki", "dashboard"), { recursive: true });
  register([home, peer], fixtureHome);
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
  const config = `workspaces:
  orders:
    repos:
      - {repo: acme/orders, path: .}
      - {repo: acme/client, path: ../client}
    integration:
      proof:
        script: check.sh
        assertion: consistent totals
        essential: [acme/orders, acme/client]
`;
  const launches: { cwd: string; env: Record<string,string>; exit: (code: number, signal: null) => void }[] = [];
  let hub: App | undefined;
  try {
    Object.assign(process.env, { HOME: fixtureHome, GH_HOST: "github.com", LOKI_WORKSPACES: "1" });
    writeFileSync(join(home, "loki.yml"), config);
    writeFileSync(join(home, "check.sh"), "test -s orders && test -s \"$LOKI_WS_DIR_ACME_CLIENT/client\"\n");
    const member = (dir: string, alias: string, repo: string) => {
      git(dir, "remote", "add", "origin", "https://github.com/" + repo + ".git");
      if (alias === ".") git(dir, "add", "loki.yml", "check.sh");
      git(dir, "commit", "--allow-empty", "-qm", "base of " + repo);
      git(dir, "branch", "-M", "main");
      const base_sha = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-qb", branch);
      git(dir, "commit", "--allow-empty", "-qm", "planned start for " + repo);
      const start_sha = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-q", "main");
      return { alias, host: "github.com", repo, base_ref: "refs/heads/main", base_sha, start_sha };
    };
    const service = member(home, ".", "acme/orders"), client = member(peer, "client", "acme/client");
    const t = hub = createApp({ dbPath: join(T, "owner-workspace.db"), repoDir: home, token, owner: "owner",
      tenancy: true, loopbackOnly: true, startBin: BIN, startWatchMs: 0,
      spawnImpl: (async (_argv: string[], cwd: string, exit: (code: number, signal: null) => void, env: Record<string,string>) => {
        launches.push({ cwd, exit, env });
        return { pid: 4_300_000 + launches.length };
      }) as never });
    const initial = await call(t, "POST", "/v1/start", { tok: token, body: { target, repo: home, request_id: requestId, program: true } });
    eq([initial.status, initial.json.client_request_id, launches[0]?.cwd], [200, requestId, home], "local machine owner reserves the home checkout");
    const launch = launches[0]!, link = rg.hubGoalInvocation(launch.env.LOKI_HUB_GOAL_REQUEST, home, target);
    launch.exit(3, null);
    const p = rg.openProgram(home, target, undefined, link), ws = workspaceOf(home, spawnLib.childEnv(), "orders");
    rg.addAcceptance(p, 0, [{ text: "Order totals agree" }]);
    ledger.freezeLines(p, "workspace plan");
    const orders = [{ id: "service", title: "Service totals", slice: "Calculate totals" },
      { id: "display", title: "Client totals", slice: "Show totals", depends_on: ["service"] },
      { id: "retire", title: "Remove fallback", slice: "Retire the old display after migration", depends_on: ["display"] }];
    const wave = rg.addProgramWave(p, orders);
    Object.assign(wave.parts.display, { repo: "client", phase: "expand" });
    Object.assign(wave.parts.retire, { repo: "client~contract", phase: "contract" });
    const product = { parts: [{ name: "Orders", lines: ["L1"], must_do: ["Order totals agree"] }] };
    const technical = { orders }, at = rg.nowIso();
    Object.assign(p.rec, { branch, base_branch: "main", wanted: "held",
      repos: { client: { path: peer, branch, base_branch: "main" } },
      workspace: { name: ws.name, home: ws.home, revision: ws.revision, members: { client: client.repo } },
      plan: { at, product, technical, depth: { level: "light", reason: "local plan", by: "rule" },
        sha256: createHash("sha256").update(JSON.stringify([product, technical])).digest("hex"),
        shown: { at, on: "record", waits: true, until: null } } });
    const transition = { alias: "client~contract", member: "client", base_ref: "refs/heads/" + branch,
      base_sha: client.start_sha, start_sha: null };
    const roster = { revision: ws.revision, members: [service, client], transitions: [transition] };
    p.rec.workspace_approval = rg.captureWorkspaceApproval(home, p.rec, spawnLib.childEnv(), [transition.alias]);
    eq(p.rec.workspace_approval, roster, "live roster contains the exact two origins, branches, base and program heads");
    p.rec.workspace_heads = { ".": service.start_sha, client: client.start_sha };
    p.rec.workspace_advances = [];
    ledger.ask(p, { kind: "plan", text: "Review both repositories" });
    rg.writeProgram(p.path, p.rec);
    writeFileSync(p.path.replace(/\.json$/, ".plan.md"), "Calculate and display the agreed total.\n");
    const path = `/v1/programs/${id}/plan`, read = () => call(t, "GET", path, { tok: token });
    const visible = await read(), revision = visible.json.revision;
    eq([visible.status, visible.json.waiting, visible.json.workspace_approval], [200, true, roster], "the owner sees the actual signed-in workspace scope");
    ok(/^[a-f0-9]{64}$/.test(revision) && !visible.text.includes(home) && !visible.text.includes(peer),
      "the plan binds real checkouts without exposing local paths");
    const outcome = { goal_sha256: link.goal_sha256, request_ref: requestId, owner: "owner", metric: "order_errors",
      baseline: 2, direction: "decrease", target: 0, window_seconds: 60 };
    const go = () => call(t, "POST", path, { tok: token, body: { go: true, revision, outcome } });
    const stale = async (why: string) => {
      const changed = await read(), refused = await go();
      eq([changed.json.workspace_changed, changed.json.workspace_approval, changed.json.waiting, changed.json.revision,
        refused.status, refused.json.code, onDisk(p).answers.length, rg.programOutcomePresent(p)],
        [true, undefined, false, null, 409, "plan_changed", 0, false], why);
    };
    git(peer, "update-ref", "refs/heads/main", client.start_sha, client.base_sha);
    await stale("a moved peer base blocks the old decision");
    git(peer, "update-ref", "refs/heads/main", client.base_sha, client.start_sha);
    git(home, "update-ref", "refs/heads/" + branch, service.base_sha, service.start_sha);
    await stale("a changed home program head blocks the old decision");
    git(home, "update-ref", "refs/heads/" + branch, service.start_sha, service.base_sha);
    git(peer, "remote", "set-url", "origin", "https://github.com/other/client.git");
    await stale("an unrelated origin cannot inherit the original assignment");
    git(peer, "remote", "set-url", "origin", "https://github.com/acme/client.git");
    const contract = "refs/heads/" + branch + "-contract";
    git(peer, "update-ref", contract, client.start_sha, "0".repeat(client.start_sha.length));
    await stale("an unreviewed contract branch cannot replace the approved future transition");
    git(peer, "update-ref", "-d", contract, client.start_sha);
    edit(p, { workspace_approval: { ...roster, members: [service] } });
    await stale("a stored subset cannot authorize two repositories");
    edit(p, { workspace_approval: roster });
    eq((await read()).json.revision, revision, "restoring exactly the original workspace restores the reviewed revision");
    const accepted = await go(), outcomeId = rg.outcomeId(rg.outcomeInput(outcome, link.goal_sha256)!);
    eq([accepted.status, accepted.json.outcome_id, onDisk(p).answers.length], [200, outcomeId, 1], "one owner approval binds the exact agreement");
    git(peer, "update-ref", "refs/heads/" + branch, client.base_sha, client.start_sha);
    eq((await go()).status, 409, "a moved peer head prevents replay before the decision is consumed");
    git(peer, "update-ref", "refs/heads/" + branch, client.start_sha, client.base_sha);
    eq((await go()).json.deduped, true, "an exact retry recovers the accepted decision");
    const acceptedProgram = rg.readProgram(home, target)!;
    ok(ledger.applyAnswers(acceptedProgram).go && rg.hubPlanApproved(acceptedProgram.rec), "the reviewed Go is consumed by the original program");
    const substituted = structuredClone(acceptedProgram.rec);
    substituted.workspace_approval.members[1].start_sha = client.base_sha;
    eq(rg.hubPlanConsent(substituted, outcomeId), "awaiting", "a changed roster cannot inherit the approval");
    eq(launches.length, 1, "the decision route never starts another process");
  } finally {
    hub?.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

await leg("P11 through a real server: a folder that takes 11 seconds never holds up or hides the others, and its goal is there once it answers", async () => {
  const quick = folder("serve/quick"), slow = folder("serve/slow"); says(quick, goalIn(quick)); const p = goalIn(slow, "The slow one"); says(slow, p); writeFileSync(join(slow, "wait"), "11"); register([quick, slow]);
  const t = mk(), s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: t.app.fetch }), get = async (path: string) => { try { const r = await fetch(`${s.url.origin}${path}`); return { status: r.status, json: await r.json() as any }; } catch (e) { return { status: 0, json: { error: (e as Error).message } as any }; } };
  try {
    const [a, one] = await Promise.all([get("/v1/programs"), get(`/v1/programs/${p.id}`)]);
    eq([a.status, a.json.programs?.map((g: any) => g.repo), a.json.skipped], [200, ["quick"], [{ repo: "slow", why: "Still reading this folder. It shows here when Loki answers." }]], "the list comes, and names the folder it waits for");
    eq([one.status, one.json.code, one.json.error], [503, "status_slow", "Loki is still reading this goal's folder. It shows here when Loki answers."], "the slow goal itself");
    const b = await get("/v1/programs"); eq([b.json.programs?.map((g: any) => g.repo), b.json.skipped, asked().filter((l) => l === `+ ${slow} status --json`).length], [["quick", "slow"], [], 1], "the next read has it, from the one question");
  } finally { await s.stop(true); t.close(); }
});

await leg("P12 a damaged record is named with its file, in the list and when its goal is opened, as the real `loki status` passes over it", async () => {
  const d = folder("torn"), p = goalIn(d); register([d]); writeFileSync(p.path, readFileSync(p.path, "utf8").slice(0, 200));
  const t = mk({ bin: REAL }), file = `.loki/milestones/${p.id}.json`, r = await call(t, "GET", "/v1/programs");
  eq([r.json.programs, r.json.skipped], [[], [{ repo: "torn", why: `The record of a goal in this folder is damaged and cannot be read (${file}).` }]], "the list");
  const one = await call(t, "GET", `/v1/programs/${p.id}`); eq([one.status, one.json.code, one.json.error], [409, "goal_damaged", `The record of this goal in torn is damaged and cannot be read. It is the file ${file} in that folder.`], "the goal");
  eq((await call(t, "POST", `/v1/programs/${p.id}/stop`)).json.code, "goal_damaged", "an action says the same");
  t.close(); const q = goalIn(d, "A second goal"), t2 = mk({ bin: REAL }); eq((await call(t2, "GET", `/v1/programs/${q.id}`)).status, 200, "another goal of that folder still opens");
  const l = await call(t2, "GET", "/v1/programs"); eq([l.json.programs.map((g: any) => g.program_id), l.json.skipped.length], [[q.id], 1], "and the damaged one is still named beside it"); t2.close();
});

await leg("P13 a stopped goal stays in the list, as stopped, and opens with its parts, as the real `loki status` gives it", async () => {
  const d = folder("halt"), old = goalIn(d, "An older goal that finished"), p = goalIn(d); register([d]); edit(old, { complete: true }); edit(p, { opened_by: { ...onDisk(p).opened_by, pid_start: "an earlier process" } }); // its driver has ended
  const t = mk({ bin: REAL }); eq((await call(t, "POST", `/v1/programs/${p.id}/stop`)).status, 200, "stopped");
  const l = await call(t, "GET", "/v1/programs"); eq(l.json.programs.map((g: any) => [g.program_id, g.state, g.wanted, g.stop_reason]), [[p.id, "stopped", "stopped", "stopped by you in the Loki Hub"]], "the list: needs loki-ts/src/commands/status.ts programStatus to name a stopped goal (lane A)");
  const one = await call(t, "GET", `/v1/programs/${p.id}`); eq([one.status, one.json.parts?.length], [200, 4], "opened with its parts"); t.close();
});

await leg("P14 two folders with one name and one goal: each has its own name in the list, and that name opens, stops and continues the right one", async () => {
  const a = folder("x/good"), b = folder("y/good"), pa = goalIn(a), pb = goalIn(b); says(a, pa); says(b, pb); register([a, b]);
  const t = mk(), r = await call(t, "GET", "/v1/programs"); eq(r.json.programs.map((g: any) => g.repo), ["x/good", "y/good"], "the names");
  eq((await call(t, "GET", `/v1/programs/${pa.id}`)).json.error, "This goal is in 2 folders on this machine (x/good, y/good). Open the one you mean from the list.", "no folder named");
  eq((await call(t, "GET", `/v1/programs/${pa.id}?repo=y%2Fgood`)).json.repo, "y/good", "opened by the name in the list"); eq((await call(t, "GET", `/v1/programs/${pa.id}?repo=..%2Fgood`)).status, 404, "only a folder the Hub knows");
  eq([(await call(t, "POST", `/v1/programs/${pb.id}/stop`, { body: { repo: "y/good" } })).status, onDisk(pa).wanted, onDisk(pb).wanted], [200, "running", "stopped"], "only that one is stopped");
  const was = spawned.length, go = await call(t, "POST", "/v1/start", { body: { target: GOAL, repo: "y/good", program: true } }); eq([go.status, spawned.slice(was).map((x) => x.cwd)], [200, [b]], "and continued in its own folder");
  register([b]); const u = mk(); eq([(await call(u, "GET", "/v1/programs")).json.programs[0].repo, (await call(u, "GET", `/v1/programs/${pb.id}?repo=y%2Fgood`)).status], ["good", 200], "a link made while there were two still opens when one is left"); t.close(); u.close();
});

await leg("P16 a goal over several repositories answers every repository and each part's; one held on a folder offers only known folders of that name, and takes no other", async () => {
  const d = folder("multi/home"), lib = folder("multi/lib"), other = folder("multi/other"), bare = join(T, "work", "bare/lib"), p = goalIn(d); mkdirSync(bare, { recursive: true }); register([d, lib, other, bare]);
  const repos = [{ name: ".", parts_done: 0, parts: 3, pull_request: null, draft: null }, { name: "lib", parts_done: 0, parts: 1, pull_request: null, draft: null }];
  says(d, p, { repos, merge_order: ["lib", "."] });
  const t = mk(), r = await call(t, "GET", `/v1/programs/${p.id}`);
  eq([r.json.repos, r.json.merge_order, r.json.repo_folders], [repos, ["lib", "."], null], "both rows, not held");
  const why = 'a part names the repository "lib", which is not a checkout you named. Tell Loki where its checkout is: loki answer';
  edit(p, { wanted: "held", stop_reason: `held: ${why}` }); says(d, p, { held: why, parts: [{ id: "p1", repo: "lib" }] });
  const u = mk(), h = await call(u, "GET", `/v1/programs/${p.id}`);
  eq([h.json.repo_folders, h.json.parts[0].repo], [{ name: "lib", folders: [lib] }, "lib"], "the one known checkout of that name, never a folder that is none and never the goal's own");
  eq(P.foldersNamed(u.db, d, "home", d), [], "the goal's own folder is never offered");
  const bad = await call(u, "POST", `/v1/programs/${p.id}/answer`, { body: { folder: { name: "lib", dir: other } } });
  eq([bad.status, onDisk(p).answers.length], [400, 0], "another folder writes nothing");
  eq((await call(u, "POST", `/v1/programs/${p.id}/answer`, { body: { folder: { name: "lib", dir: lib } } })).status, 200, "the listed folder");
  eq(onDisk(p).answers.map((a: any) => a.text), [`repo lib: ${lib}`], "kept in the record"); t.close(); u.close();
});

await leg("P16b a paired receiver is Read only on the goal page, and its unmoved commit is Unchanged", async () => {
  const d = folder("paired/payments"), p = goalIn(d, "Restore the order writers"); register([d]);
  edit(p, { hub_request: { owner: "owner", request_ref: "checkout-7", assignment: { receiver_sha256: "a".repeat(64) } },
    workspace_approval: { members: [{ alias: ".", repo: "acme/payments" }, { alias: "orders", repo: "acme/orders" }] } });
  says(d, p, { counts: {}, acceptance: { proven: 0, total: 0, open: 0, dropped: [], lines: [] }, answers: 0, usd_so_far: null, cost_measured: 0, cost_runs: 0, elapsed_s: null,
    opened_by: { host: "studio", pid: 1, this_host: true, alive: true } });
  const t = mk(), r = await call(t, "GET", `/v1/programs/${p.id}`); t.close();
  eq([r.status, r.json.read_only_repos, r.json.workspace_repos?.map((m: any) => [m.repo, m.access])],
    [200, ["acme/orders"], [["acme/payments", "change"], ["acme/orders", "read_only"]]], r.text.slice(0, 300));
  const UI = join(ROOT, "packages/control-plane/ui"), { GoalsView } = await import(join(UI, "src/components/Goals.tsx"));
  const { renderToStaticMarkup } = await import(join(UI, "node_modules/react-dom/server.js")), { createElement } = await import(join(UI, "node_modules/react/index.js"));
  // the members of a signed workspace record as workspaceChecks passes them on: the receiver's head is its base
  const workspace_checks = { checked: true, name: "orders", held: null, observations: [],
    members: [{ id: "acme/payments", base: "b".repeat(40), head: "d".repeat(40) }, { id: "acme/orders", base: "c".repeat(40), head: "c".repeat(40) }] };
  const g = { ...r.json, workspace_checks }, read = (data: unknown) => ({ data, error: null, status: 200, loading: false, at: Date.now() });
  const page = renderToStaticMarkup(createElement(GoalsView, { now: Date.now(), codeOnly: false, back: { href: "#needs", label: "Needs you" },
    list: read({ read_at: new Date().toISOString(), programs: [g], skipped: [] }), id: g.program_id, one: read(g) }));
  ok(page.includes("acme/orders: Read only") && !page.includes("acme/payments: Read only") && page.includes("Unchanged: acme/orders<"), page.slice(0, 600));
});

process.stdout.write(`${out.join("\n")}\n`);
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
