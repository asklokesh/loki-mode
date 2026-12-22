// A change across several repositories, deployed in its order and taken back in reverse (loki-ts/src/ship/program_deploy.ts, `loki deploy program`,
// `loki deploy yes --via`). Every leg runs on rehearsal targets: a stand-in pass, nothing leaves this machine. Hermetic: throwaway HOME and repositories,
// loopback servers for the live app. Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: tests/min/fixtures/ship.ts has one owner and six lanes write legs at once.
// Usage: HOME=<tmp>/home bun ship-program.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const HOME = process.env["HOME"]!;
if (!HOME.startsWith(T)) {
  console.log(`FAIL home guard: ${HOME} is not under ${T}`);
  process.exit(1);
}
process.env["LOKI_JUDGE"] = "off";
process.env["LOKI_DEPLOY_HEALTH_ATTEMPTS"] = "1";
process.env["LOKI_DEPLOY_HEALTH_INTERVAL"] = "0";
process.env["LOKI_GOAL_ID"] = "goal-order-1";
delete process.env["LOKI_E10_STAGE"];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const envs = await import(src("ship/environments.ts"));
const ledger = await import(src("ship/ledger.ts"));
const { deployProgram, rollBackProgram } = await import(src("ship/program_deploy.ts"));
const { runDeployCli } = await import(src("ship/cli.ts"));
const { sealProgramComposite } = await import(src("util/composite_seal.ts"));

const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name}`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.split("\n").slice(0, 3).join(" / ").slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const said = async (f: () => Promise<number>): Promise<{ code: number; out: string; err: string }> => {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  let out = "";
  let err = "";
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  try {
    return { code: await f(), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
};

const good = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/health" ? "ok" : "page") });
const bad = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("down", { status: 500 }) });
const GOOD = `http://127.0.0.1:${good.port}`;
const BAD = `http://127.0.0.1:${bad.port}`;

let n = 0;
const policy = (url: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ production: { targets: [{ name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal", url: { preview: url, staging: url, production: url }, health_path: "/health" }], ...extra } });
const commitFile = (dir: string, text: string): string => {
  writeFileSync(join(dir, "app.js"), text);
  git(dir, "add", "app.js");
  git(dir, "commit", "-qm", text);
  return git(dir, "rev-parse", "HEAD");
};
/** A repository with an earlier build already on preview, so a take-back has somewhere to go, and the builds the program deploys. */
const mkRepo = async (name: string, builds: number, p = policy(GOOD), seed = true): Promise<{ dir: string; before: string; heads: string[] }> => {
  const dir = join(T, `prog-${++n}-${name}`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  const before = commitFile(dir, `// ${name} before\n`);
  writeFileSync(join(dir, ".loki", "policies.json"), p);
  const r = seed ? await envs.moveTo(envs.placeOf(dir), { target: "web", environment: "preview", commit: before }) : { end: "accepted" };
  if (r.end !== "accepted") throw new Error(`seed of ${name}: ${JSON.stringify(r)}`);
  return { dir, before, heads: Array.from({ length: builds }, (_, i) => commitFile(dir, `// ${name} build ${i + 1}\n`)) };
};
interface Made { home: string; program: string; repos: Record<string, { dir: string; before: string; heads: string[] }> }
const step = (name: string, head: string, label = "VERIFIED"): Record<string, unknown> => ({ name, title: name, origin: null, branch: `loki/${name}`, base: null, head, label, owners: [], proofs: [] });
/** A library (expand, then contract) and two callers, with the program's signed statement: expand, callers, contract. */
const program = async (o: { label?: string; failCaller?: boolean; /** the first caller has no earlier build, so a build that does not answer is held */ holdCaller?: boolean; sign?: "yes" | "no" | "changed"; noTarget?: boolean; about?: string } = {}): Promise<Made> => {
  const id = `prog-${++n}`;
  const lib = await mkRepo("lib", 2);
  const a = await mkRepo("caller-a", 1, policy(o.holdCaller ? BAD : GOOD), !o.holdCaller);
  const b = await mkRepo("caller-b", 1, o.noTarget ? JSON.stringify({ production: { targets: [] } }) : policy(GOOD), !o.noTarget);
  if (o.failCaller) writeFileSync(join(a.dir, ".loki", "policies.json"), policy(BAD));
  const steps = [step(".", lib.heads[0]!), step("caller-a", a.heads[0]!, o.label), step("caller-b", b.heads[0]!), step("home~contract", lib.heads[1]!)];
  const dir = join(lib.dir, ".loki", "milestones");
  mkdirSync(join(dir, `${id}.composite`), { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ repos: { "caller-a": { path: a.dir }, "caller-b": { path: b.dir } } }));
  const sealed = sealProgramComposite({ run_id: o.about ?? id, goal_sha256: "0".repeat(64), steps, rollback_order: ["home~contract", "caller-b", "caller-a", "."], calls: [], interface_tests: [] });
  const body = o.sign === "no" ? Object.fromEntries(Object.entries(sealed).filter(([k]) => k !== "verification")) : o.sign === "changed" ? { ...sealed, steps: steps.map((s) => ({ ...s, label: "VERIFIED", head: "f".repeat(40) })) } : sealed;
  writeFileSync(join(dir, `${id}.composite`, "composite.json"), `${JSON.stringify(body, null, 2)}\n`);
  return { home: lib.dir, program: id, repos: { lib, a, b } };
};
const at = (dir: string, environment = "preview"): string | null => ledger.standings(envs.placeOf(dir).lines).find((s: { environment: string }) => s.environment === environment)?.commit ?? null;
const nothingMoved = (m: Made): void => eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["lib"]!.before, m.repos["a"]!.before, m.repos["b"]!.before], "what is on preview");
const ask = (m: Made) => ({ program: m.program, target: "web", environment: "preview", by: "Dana" });

await leg("P1 stand-in pass: a library and two callers deploy expand, callers, contract in that order, and one program line says so with ids", async () => {
  const m = await program();
  const r = await deployProgram(m.home, ask(m));
  yes(r.ok, `not ok: ${JSON.stringify(r)}`);
  eq(r.order, [".", "caller-a", "caller-b", "home~contract"], "order");
  eq(r.moved.map((x: { end: string }) => x.end), ["accepted", "accepted", "accepted", "accepted"], "ends");
  yes(r.rehearsal === true, "a rehearsal is said to be one");
  const shipIds = r.moved.map((x: { ship_id: string }) => x.ship_id);
  const times = shipIds.map((id: string) => id.slice(5, 20));
  eq([...times].sort(), times, "the moves happened in that order");
  eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["lib"]!.heads[1], m.repos["a"]!.heads[0], m.repos["b"]!.heads[0]], "what is on preview");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  yes(line?.trusted, "the program line is signed");
  eq([line.target, line.environment, line.commit, line.by, line.data.reverse, line.data.rehearsal, line.data.ids.goal, line.data.ids.run], ["web", "preview", null, "Dana", false, true, m.program, `prog-${m.program}`], "line");
  eq(line.data.moved.map((x: { step: string }) => x.step), r.order, "the line names the order");
});

await leg("P2 stand-in pass: a planted failure at the second step takes the first back and leaves the rest not reached", async () => {
  const m = await program({ failCaller: true });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok, "a failed program is not ok");
  eq(r.moved.map((x: { end: string }) => (x.end === "accepted" ? "accepted" : x.end === "not reached" ? "not reached" : "not accepted")), ["accepted", "not accepted", "not reached", "not reached"], "ends");
  eq(r.rolled_back.map((x: { step: string; end: string }) => [x.step, x.end]), [[".", "rolled back"]], "taken back");
  eq(at(m.repos["lib"]!.dir), m.repos["lib"]!.before, "the first step is back where it was");
  eq(at(m.repos["b"]!.dir), m.repos["b"]!.before, "the third was never touched");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  eq([line.data.ok, line.data.moved.length, line.data.rolled_back.length], [false, 4, 1], "one line holds all of it");
});

await leg("P2b stand-in pass: a signed statement of another program is refused, and a later build is not taken back", async () => {
  const other = await program({ about: "prog-somebody-else" });
  const no = await deployProgram(other.home, ask(other));
  yes(!no.ok && no.refused.join(" ").includes("about another one"), `another program's statement: ${JSON.stringify(no.refused)}`);
  nothingMoved(other);
  const m = await program();
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const later = commitFile(m.repos["a"]!.dir, "// a later build\n");
  eq((await envs.moveTo(envs.placeOf(m.repos["a"]!.dir), { target: "web", environment: "preview", commit: later })).end, "accepted", "the later build");
  const back = await rollBackProgram(m.home, { ...ask(m), reason: "bad" });
  yes(!back.ok && back.refused.join(" ").includes("so it is not taken back"), `the later build: ${JSON.stringify(back.refused)}`);
  eq(at(m.repos["a"]!.dir), later, "the later build stays");
});

await leg("P3 stand-in pass: --rollback walks the reverse order and the line says it is a rollback", async () => {
  const m = await program();
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const o = await said(() => runDeployCli(["program", m.program, "--rollback", "--target", "web", "--environment", "preview", "--by", "Dana", "--reason", "bad", "--json", "--dir", m.home]));
  eq(o.code, 0, `exit (${o.err})`);
  const r = JSON.parse(o.out);
  eq(r.order, ["home~contract", "caller-b", "caller-a", "."], "order");
  eq(r.rolled_back.map((x: { end: string }) => x.end), ["rolled back", "rolled back", "rolled back", "rolled back"], "ends");
  eq([at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["a"]!.before, m.repos["b"]!.before], "the callers are back");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  eq(line.data.reverse, true, "reverse");
});

await leg("P4 stand-in pass: an unsigned or a changed statement refuses before anything moves", async () => {
  for (const sign of ["no", "changed"] as const) {
    const m = await program({ sign });
    const r = await deployProgram(m.home, ask(m));
    yes(!r.ok && r.refused.length > 0, `${sign}: not refused ${JSON.stringify(r)}`);
    yes(r.moved.length === 0, `${sign}: something moved`);
    nothingMoved(m);
  }
});

await leg("P5 stand-in pass: a step that is not VERIFIED refuses all of them before the first moves", async () => {
  const m = await program({ label: "NOT_PROVEN" });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.refused.some((x: string) => x.includes("not VERIFIED")), JSON.stringify(r.refused));
  nothingMoved(m);
});

await leg("P6 stand-in pass: a repository without the target refuses all of them before the first moves", async () => {
  const m = await program({ noTarget: true });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.refused.some((x: string) => x.includes("caller-b") && x.includes("no target web")), JSON.stringify(r.refused));
  eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir)], [m.repos["lib"]!.before, m.repos["a"]!.before], "what is on preview");
});

await leg("P7 yes --via with a name that is not an approver is refused; with a named one it is recorded with via", async () => {
  const dir = join(T, `prog-${++n}-yes`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  commitFile(dir, "// yes\n");
  writeFileSync(join(dir, ".loki", "policies.json"), policy(GOOD, { approvers: [{ name: "Dana" }] }));
  const base = ["yes", "--target", "web", "--environment", "preview", "--via", "slack:U123", "--dir", dir];
  const no = await said(() => runDeployCli([...base, "--by", "Mallory"]));
  yes(no.code !== 0 && `${no.err}${no.out}`.includes("Mallory is not a named approver for web, so no yes was recorded"), `${no.code} ${no.err}`);
  yes(!ledger.readShip(envs.placeOf(dir).recordDir).some((l: { kind: string }) => l.kind === "yes"), "no yes was recorded");
  const ok = await said(() => runDeployCli([...base, "--by", "Dana"]));
  eq(ok.code, 0, ok.err);
  const l = ledger.readShip(envs.placeOf(dir).recordDir).findLast((x: { kind: string }) => x.kind === "yes");
  eq([l.by, l.data.via, l.trusted], ["Dana", "slack:U123", true], "the yes");
  const plain = await said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview", "--by", "Anyone", "--dir", dir]));
  eq(plain.code, 0, "without --via nothing changes");
});

await leg("P8 stand-in pass: every act of a program deploy, its yes and its take-back stand in the one trace of the goal, sent once, with no name or reason in it", async () => {
  const m = await program(), folder = join(T, "trace-out");
  // the goal record names the run that built a step, and that run's own log names the trace of the goal
  const tid = "ab".repeat(16), record = join(m.home, ".loki", "milestones", `${m.program}.json`), rec = JSON.parse(readFileSync(record, "utf8"));
  const statement = join(m.home, ".loki", "milestones", `${m.program}.composite`, "composite.json"), sealed = JSON.parse(readFileSync(statement, "utf8"));
  const proof = { candidates: [{ id: "old.test.ts", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] }; // the record a VERIFIED part carries (util/label_gate.ts)
  const steps = sealed.steps.map((s: { name: string }, i: number) => ({ ...s, proofs: [{ part: `p${i}`, phase: null, verdict: "VERIFIED", proof, receipt: `receipts/p${i}.json`, receipt_sha256: createHash("sha256").update(`{"part":${i},"verdict":"VERIFIED"}`).digest("hex") }] }));
  mkdirSync(join(statement, "..", "receipts"), { recursive: true });
  steps.forEach((_: unknown, i: number) => writeFileSync(join(statement, "..", "receipts", `p${i}.json`), `{"part":${i},"verdict":"VERIFIED"}`));
  writeFileSync(statement, JSON.stringify(sealProgramComposite({ run_id: m.program, goal_sha256: "0".repeat(64), steps, rollback_order: sealed.rollback_order, calls: [], interface_tests: [] })));
  writeFileSync(record, JSON.stringify({ ...rec, waves: [{ parts: { p0: { run_id: "run-lib", result: { receipt: null } }, p1: { run_id: "run-a", result: { receipt: null } } } }] }));
  mkdirSync(join(m.home, ".loki", "runs", "run-lib"), { recursive: true });
  writeFileSync(join(m.home, ".loki", "runs", "run-lib", "events.jsonl"), `${JSON.stringify({ v: 1, seq: 0, ts: "2026-01-01T00:00:00.000Z", run: "run-lib", type: "run.started", stage: null, data: { trace_id: tid } })}\n`);
  process.env["LOKI_TRACE_FILE"] = folder;
  try {
    const r = await deployProgram(m.home, ask(m));
    yes(r.ok, `not ok: ${JSON.stringify(r)}`);
    const said1 = await said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview", "--by", "Dana", "--commit", m.repos["a"]!.heads[0]!, "--dir", m.repos["a"]!.dir]));
    eq(said1.code, 0, said1.err);
    yes((await rollBackProgram(m.home, { ...ask(m), reason: "slow-pages" })).ok, "taken back");
  } finally { delete process.env["LOKI_TRACE_FILE"]; }
  const mine = [m.home, m.repos["a"]!.dir, m.repos["b"]!.dir].flatMap((d) => ledger.readShip(envs.placeOf(d).recordDir)).filter((l: { data: { ids?: { goal?: string } } }) => l.data.ids?.goal === m.program);
  yes(mine.every((l: { trusted: boolean; data: { trace_id: string; ids: { work: string } } }) => l.trusted && l.data.trace_id === tid && l.data.ids.work === `program-${m.program}`), `lines: ${JSON.stringify(mine.map((l: { kind: string; data: unknown }) => [l.kind, l.data]))}`);
  const runsOf = (k: string): unknown[] => [...new Set(mine.filter((l: { kind: string }) => l.kind === k).map((l: { data: { ids: { run: string } } }) => l.data.ids.run))];
  eq([runsOf("deploy"), runsOf("program"), runsOf("yes")], [["run-lib", null, "run-a"], [`prog-${m.program}`], ["run-a"]], "the runs the lines name");
  const text = readFileSync(join(folder, "traces.jsonl"), "utf8"), spans = text.split("\n").filter(Boolean).flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans) as { traceId: string; spanId: string; attributes: { key: string; value: { stringValue?: string } }[] }[];
  const acts = spans.filter((s) => s.traceId === tid).map((s) => s.attributes.find((a) => a.key === "loki.act")?.value.stringValue).sort();
  eq(acts, ["deploy", "deploy", "deploy", "deploy", "deploy.program", "deploy.program.take_back", "deploy.take_back", "deploy.take_back", "deploy.take_back", "deploy.take_back", "deploy.yes"], "the acts in the trace");
  eq(new Set(spans.map((s) => s.spanId)).size, spans.length, "each sent once");
  yes(!/Dana|slow-pages|127\.0\.0\.1/.test(text) && !text.includes(T), "a name, a reason, an address or a path left this machine");
});

const programLines = (m: Made) => ledger.settled(ledger.readShip(envs.placeOf(m.home).recordDir)).filter((l: { kind: string }) => l.kind === "program");
const onNow = (m: Made): (string | null)[] => [at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)];
await leg("P9 stand-in pass: a held step leaves the steps before it in place; after a person accepts it the same command goes on, and moves no step again", async () => {
  const m = await program({ holdCaller: true }), [lib, a, b] = [m.repos["lib"]!, m.repos["a"]!, m.repos["b"]!];
  const r = await deployProgram(m.home, ask(m));
  eq([r.ok, r.waits, r.moved.map((x: { end: string }) => x.end), r.rolled_back], [false, "caller-a", ["accepted", "held", "not reached", "not reached"], []], "the first run");
  eq(onNow(m), [lib.heads[0], a.heads[0], b.before], "the held caller stands on the new library");
  eq(ledger.stepsNow(programLines(m).at(-1), [m.home, a.dir, b.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir))), { ".": "live", "caller-a": "held" }, "what the places hold now");
  const o = await said(() => runDeployCli(["program", m.program, "--target", "web", "--environment", "preview", "--by", "Dana", "--dir", m.home]));
  yes(o.out.includes(`loki deploy accept --dir "${a.dir}"`) && o.out.includes(`loki deploy program ${m.program} --rollback`), `what to do next: ${o.out}`);
  writeFileSync(join(a.dir, ".loki", "policies.json"), policy(GOOD));
  eq((await envs.acceptHeld(envs.placeOf(a.dir), { target: "web", environment: "preview", by: "Dana", reason: "seen by hand" })).end, "accepted", "the yes");
  const moves = (d: string): number => ledger.settled(ledger.readShip(envs.placeOf(d).recordDir)).filter((l: { kind: string }) => l.kind === "deploy").length, was = [moves(m.home), moves(a.dir)];
  const on = await deployProgram(m.home, ask(m));
  eq([on.ok, on.moved.map((x: { end: string }) => x.end)], [true, ["accepted", "accepted", "accepted", "accepted"]], "it goes on");
  eq([moves(m.home) - was[0]!, moves(a.dir) - was[1]!], [1, 0], "only the last step of the library moved there");
  eq(onNow(m), [lib.heads[1], a.heads[0], b.heads[0]], "all of it is there");
});

await leg("P10 stand-in pass: a change that waits is taken back from where it got to, also after one step was taken back by itself", async () => {
  const m = await program({ holdCaller: true }), a = m.repos["a"]!;
  await envs.moveTo(envs.placeOf(a.dir), { target: "web", environment: "preview", commit: a.before }); // held as well: nothing healthy is under the caller
  await deployProgram(m.home, ask(m));
  writeFileSync(join(a.dir, ".loki", "policies.json"), policy(GOOD));
  const stuck = await rollBackProgram(m.home, { ...ask(m), reason: "bad" });
  eq([stuck.ok, stuck.rolled_back.map((x: { end: string }) => x.end)], [false, ["not there", "not there", "held", "not reached"]], "a caller with nothing to go back to keeps its library");
  eq(at(m.home), m.repos["lib"]!.heads[0], "the library stays under it");
  const n2 = await program({ failCaller: true });
  writeFileSync(join(n2.repos["b"]!.dir, ".loki", "policies.json"), policy(BAD));
  writeFileSync(join(n2.repos["a"]!.dir, ".loki", "policies.json"), policy(GOOD));
  eq((await deployProgram(n2.home, ask(n2))).rolled_back.length, 2, "a failed step still takes back those before it");
  nothingMoved(n2);
  const none = await rollBackProgram(n2.home, { ...ask(n2), reason: "bad" });
  yes(!none.ok && none.refused.join(" ").includes("there is nothing to take back"), JSON.stringify(none.refused));
  const w = await program();
  yes((await deployProgram(w.home, ask(w))).ok, "deployed");
  yes((await envs.rollBack(envs.placeOf(w.repos["a"]!.dir), { target: "web", environment: "preview", by: "Dana", reason: "alone" })).ok, "one step by itself");
  eq(ledger.stepsNow(programLines(w).at(-1), [w.home, w.repos["a"]!.dir, w.repos["b"]!.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir))), { ".": "live", "caller-a": "gone", "caller-b": "live", "home~contract": "live" }, "the record says which step is not there any more");
  const rest = await rollBackProgram(w.home, { ...ask(w), reason: "the rest" });
  eq([rest.ok, rest.rolled_back.map((x: { end: string }) => x.end)], [true, ["rolled back", "rolled back", "not there", "rolled back"]], "the rest goes back");
  nothingMoved(w);
});

await leg("P11 stand-in pass: a move that is cut off leaves how far it got, a second one is refused while the first runs, and the Hub answers at once and tells the end", async () => {
  const m = await program(), dir = envs.placeOf(m.home).recordDir;
  // another process moves the program: it stops in the second step, whose app does not answer until it is told to
  let hang = true, asked = 0;
  const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async () => { asked++; while (hang) await Bun.sleep(50); return new Response("ok"); } });
  writeFileSync(join(m.repos["a"]!.dir, ".loki", "policies.json"), policy(`http://127.0.0.1:${slow.port}`));
  const bin = join(T, "loki-stand-in");
  writeFileSync(bin, `#!/bin/sh\nshift\nexec "${process.execPath}" -e 'const { runDeployCli } = await import("${src("ship/cli.ts")}"); process.exitCode = await runDeployCli(process.argv.slice(1));' -- "$@"\n`, { mode: 0o755 });
  const { Hono } = await import(join(ROOT, "packages/control-plane/node_modules/hono"));
  const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
  const { mount } = await import(join(ROOT, "packages/control-plane/src/server/routes/ship.ts"));
  const { StartRequests } = await import(join(ROOT, "packages/control-plane/src/server/spawn.ts"));
  const { repoId } = await import(src("util/repo_record.ts"));
  const app = new Hono();
  mount({ app, act: app, db: openDb(join(T, "ship-hub.db")).db, repoDir: m.home, startBin: bin, startWatchMs: 300, requests: new StartRequests(join(T, "requests")), peerIsLoopback: () => true, local: () => true } as never);
  const repo = repoId(m.home).key, call = async (path: string, body?: unknown) => { const r = await app.request(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); return { status: r.status, json: await r.json() as any }; };
  const body = { repo, program: m.program, target: "web", environment: "preview" };
  const started = Date.now(), first = await call("/v1/ship/program", body);
  eq([first.status, first.json.moving, typeof first.json.id], [202, true, "string"], `the answer: ${JSON.stringify(first.json)}`);
  yes(Date.now() - started < 5000, "the Hub waited for the move");
  for (let i = 0; i < 300 && asked === 0; i++) await Bun.sleep(50);
  const mid = programLines(m).at(-1);
  eq([mid.data.end, mid.data.ok, mid.data.moved], ["started", false, [{ step: ".", ship: mid.data.moved[0]?.ship, end: "accepted" }]], "how far it got is on record");
  const page = (await call("/v1/ship/history")).json.repos.find((x: { repo: string }) => x.repo === repo).programs.at(-1);
  eq([page.running, page.now], [true, { ".": "live" }], "the page reads that it runs");
  const second = await deployProgram(m.home, ask(m));
  yes(!second.ok && second.refused.join(" ").includes("wait for it to end"), `a second one: ${JSON.stringify(second.refused)}`);
  eq((await call(`/v1/ship/program/${first.json.id}`)).status, 202, "still moving");
  process.kill(mid.data.pid, "SIGKILL");
  let end = await call(`/v1/ship/program/${first.json.id}`);
  for (let i = 0; i < 100 && end.status === 202; i++) { await Bun.sleep(50); end = await call(`/v1/ship/program/${first.json.id}`); }
  yes(end.status === 409 && end.json.error.includes("was stopped before it ended"), `cut off: ${JSON.stringify(end)}`);
  eq([(await call("/v1/ship/history")).json.repos.find((x: { repo: string }) => x.repo === repo).programs.at(-1).running, programLines(m).length], [false, 1], "cut off, and one line of it");
  hang = false;
  let done = await call("/v1/ship/program", body);
  for (let i = 0; i < 400 && done.status === 202; i++) { await Bun.sleep(50); done = await call(`/v1/ship/program/${done.json.id ?? first.json.id}`); }
  eq([done.status, done.json.move?.moved.map((x: { end: string }) => x.end)], [200, ["accepted", "accepted", "accepted", "accepted"]], `it goes on after the cut: ${JSON.stringify(done.json).slice(0, 300)}`);
  let no = await call("/v1/ship/program", { ...body, program: "prog-none" });
  for (let i = 0; i < 200 && no.status === 202; i++) { await Bun.sleep(50); no = await call(`/v1/ship/program/${no.json.id}`); }
  yes(no.status === 409 && no.json.error.includes("has no signed statement here") && no.json.command.includes("prog-none"), `a refusal: ${JSON.stringify(no)}`);
  eq((await call("/v1/ship/program/rq-none")).status, 404, "an unknown move");
  eq(dir, envs.placeOf(m.home).recordDir, "one record");
  slow.stop(true);
});

await leg("P12 stand-in pass: a step that is live because a newer build was taken off it reads live on the card of the change, and gone once it is taken back itself", async () => {
  const m = await program(), a = m.repos["a"]!, place = { target: "web", environment: "preview" };
  const now = () => ledger.stepsNow(programLines(m).at(-1), [m.home, a.dir, m.repos["b"]!.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir)));
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  eq((await envs.moveTo(envs.placeOf(a.dir), { ...place, commit: commitFile(a.dir, "// a newer build\n") })).end, "accepted", "the newer build");
  eq(now()["caller-a"], "gone", "under the newer build");
  yes((await envs.rollBack(envs.placeOf(a.dir), { ...place, by: "Dana", reason: "the newer one is bad" })).ok, "the newer build is taken off");
  const again = await deployProgram(m.home, ask(m));
  eq([again.ok, at(a.dir)], [true, a.heads[0]], "put live again");
  eq(now(), { ".": "live", "caller-a": "live", "caller-b": "live", "home~contract": "live" }, "every step");
  yes((await envs.rollBack(envs.placeOf(a.dir), { ...place, by: "Dana", reason: "alone" })).ok, "one step by itself");
  eq([at(a.dir), now()["caller-a"]], [a.before, "gone"], "taken back");
});

good.stop(true);
bad.stop(true);
for (const l of lines) console.log(l);
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
