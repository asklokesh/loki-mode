// Driver for tests/min/control-ui.sh: the always-on runner (#955, #828, #958) and work entered from team chat and the tracker (#956). Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: control-queue.ts drives the queue in-process with a stub runner; here everything is a real process (the Hub server, `loki
// runner start`, the engine with its worker) and only the model is the e2e stub, because what is tested is what survives when a process is killed.
// Usage: bun control-runner.ts <repo root> <temp dir>
//
// Planted defects (each applied alone and reverted; the legs that went red):
//   RW1. commands/queue.ts takeBack: return [] at once: restart (the item waits for its lease to end).
//   RW2. util/runner_work.ts endLeftover: return false at once: survivor (the run the killed runner left is still there, so the second start is refused).
//   RW3. util/runner_work.ts shipPending: return [] at once: restart and give (the Hub lacks the last events).
//   RW4. util/runner_work.ts takeOver: do not write the source file: give (two records of one run on the Hub).
//   RW5. commands/queue.ts: heartbeat every third of the lease again (drop STOP_HEAR_S): the stop legs (not within the bound).
//   RW6. engine10/supervisor.ts: drop stopped_by and stopped_from: the stop legs.
//   RW7. util/runner_work.ts runEnvOf: return env: restart (a deploy credential reaches a session and a check).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const TOKEN = "runner-suite-owner", FIX = join(ROOT, "tests/min/fixtures/e2e"), GOAL = "Add mult.ts exporting multiply(a, b)";
const only = (process.env.RUNNER_LEGS ?? "").split(" ").filter(Boolean); // RUNNER_LEGS="restart give" runs a subset (planting a defect)
const kids: ChildProcess[] = [];
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<X>(what: string, f: () => X | Promise<X>, seconds = 60): Promise<NonNullable<X>> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    let v: X | null = null;
    try { v = await f(); } catch { /* not yet */ }
    if (v) return v as NonNullable<X>;
    if (Date.now() > end) throw new Error(`no ${what} within ${seconds} s`);
    await wait(150);
  }
}
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const git = (dir: string, ...a: string[]): string => {
  const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`);
  return r.stdout.trim();
};
/** A process and everything it started, by parent: what a machine that loses power stops at once. */
function killTree(pid: number): void {
  const rows = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const all = [pid];
  for (let i = 0; i < all.length; i++) for (const [p, up] of rows) if (up === all[i] && p) all.push(p);
  for (const p of all) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
}

// One bare origin that https://github.com/acme/calc resolves to, through this throwaway HOME's own git config.
const HOME = process.env.HOME!, ORIGIN = join(T, "origin.git"), SEED = join(T, "seed");
function seed(): void {
  cpSync(join(FIX, "repo"), SEED, { recursive: true });
  writeFileSync(join(SEED, "mult.test.ts"), 'import { expect, test } from "bun:test";\n\ntest("mult", async () => {\n  const m = await import("./mult").catch(() => null);\n  if (m) expect(m.multiply(3, 4)).toBe(12);\n});\n');
  writeFileSync(join(HOME, ".gitconfig"), `[user]\n\tname = Runner Suite\n\temail = runner@example.invalid\n[init]\n\tdefaultBranch = main\n[url "file://${ORIGIN}"]\n\tinsteadOf = https://github.com/acme/calc.git\n\tinsteadOf = https://github.com/acme/calc\n`);
  git(SEED, "init", "-q", "-b", "main"); git(SEED, "add", "-A"); git(SEED, "commit", "-q", "-m", "base");
  spawnSync("git", ["init", "-q", "--bare", ORIGIN]); git(SEED, "push", "-q", `file://${ORIGIN}`, "main");
}
// The stub model. The first build session of a leg writes mult.ts and then works on without an end, until <mark>.go exists; a later one finds the file there,
// leaves its proof script and says it is done. RW_ENV_LOG gets what a session can see of the runner's deploy credentials; the proof script fails on one.
const BIN = join(T, "bin");
function stub(): void {
  mkdirSync(BIN, { recursive: true });
  writeFileSync(join(BIN, "claude"), `#!/usr/bin/env bash
case "\${1:-}" in --help | --version | auth) exec "${FIX}/bin/claude" "$@" ;; esac
[ "\${LOKI_E10_STAGE:-}" = implement ] || exec "${FIX}/bin/claude" "$@"
echo "vercel=\${VERCEL_TOKEN:-none} kube=\${KUBECONFIG:-none}" >> "$RW_ENV_LOG"
if [ ! -f "$RW_MARK" ]; then
  if [ "\${RW_MODE:-}" = ask ] && ! printf '%s' "$*" | grep -q "Clarification answering"; then echo "LOKI_SPEC_CONFLICT: should multiply round its result or keep every digit"; exit 0; fi
  [ "\${RW_MODE:-}" = ask ] || { : > "$RW_MARK"; }
  printf 'export function multiply(a: number, b: number): number {\\n  return a * b;\\n}\\n' > mult.ts
  if [ "\${RW_MODE:-}" != ask ]; then i=0; while [ ! -f "$RW_MARK.go" ] && [ "$i" -lt 1200 ]; do sleep 0.1; i=$((i + 1)); done; fi
fi
if [ -n "\${LOKI_SCRATCH:-}" ] && [ ! -f "$LOKI_SCRATCH/loki-proof.sh" ]; then
  { printf '#!/bin/bash\\n. "$LOKI_SCRATCH/loki-check.sh"\\n'
    printf "loki_cmd 1 \\"multiply works\\" bun -e 'import(\\"./mult.ts\\").then((m) => { const g = [m.multiply(2, 3), m.multiply(-2, 3), process.env.VERCEL_TOKEN ?? null, process.env.KUBECONFIG ?? null]; console.log(JSON.stringify(g)); process.exit(JSON.stringify(g) === \\"[6,-6,null,null]\\" ? 0 : 1); }).catch(() => { console.log(\\"no mult.ts\\"); process.exit(1); })'\\n"; } > "$LOKI_SCRATCH/loki-proof.sh"
fi
echo "LOKI_DONE"
`);
  chmodSync(join(BIN, "claude"), 0o755);
}
const loki = (args: string[], cwd: string, env: Record<string, string>, log: string): ChildProcess => {
  const out = openSync(log, "a");
  const p = spawn("bash", [join(ROOT, "bin/loki"), ...args], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true });
  kids.push(p);
  return p;
};

interface Hub { url: string; api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }> }
async function hub(dir: string, env: Record<string, string> = {}): Promise<Hub> {
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "hub.log"), out = openSync(log, "a");
  const p = spawn("bun", [join(ROOT, "packages/control-plane/src/server/serve.ts")], { cwd: dir, env: { ...process.env, PORT: "0", LOKI_CONTROL_DB: join(dir, "control.db"), LOKI_CONTROL_TOKEN: TOKEN, LOKI_QUEUE: "control", LOKI_HUB_WORK: "queue", LOKI_CONTROL_ALLOW_TEMP_SOURCES: "1", LOKI_CONTROL_ANSWER_DIR: join(dir, "answers"), ...env }, stdio: ["ignore", out, out] });
  kids.push(p);
  const url = (await until("Hub", () => /listening on (http:\S+?)\/?$/m.exec(readFileSync(log, "utf8"))?.[1])).replace("localhost", "127.0.0.1");
  return { url, api: async (method, path, body) => {
    const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined || method === "POST" ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  } };
}
/** A leg's own world: a Hub, a runner folder, and the environment of a runner beside it. */
async function world(name: string, extra: Record<string, string> = {}, hubEnv: Record<string, string> = {}): Promise<{ h: Hub; dir: string; env: Record<string, string>; log: string; mark: string; start: () => ChildProcess }> {
  const dir = join(T, name), work = join(dir, "work"), mark = join(dir, "mark"), log = join(dir, "runner.log");
  mkdirSync(work, { recursive: true });
  const h = await hub(join(dir, "hub"), hubEnv);
  const env = { LOKI_CONTROL_URL: h.url, LOKI_CONTROL_TOKEN: TOKEN, LOKI_E10_INVOKER: "cli", LOKI_CLAUDE_CLI: join(BIN, "claude"), PATH: `${BIN}:${FIX}/bin:${process.env.PATH}`, LOKI_E10_NO_FETCH: "1", LOKI_NONINTERACTIVE: "1", LOKI_QUEUE_POLL_SEC: "0.3", LOKI_CONTROL: "1", RW_MARK: mark, RW_ENV_LOG: join(dir, "env.log"), LOKI_RUNNER_NAME: `runner-${name}`, VERCEL_TOKEN: "deploy-canary", KUBECONFIG: "/deploy/canary", ...extra };
  return { h, dir, env, log, mark, start: () => loki(["runner", "start", "--no-pr"], work, env, log) };
}
const brief = (goal: string): Record<string, unknown> => ({ target: goal, repo: "acme/calc" });
const runs = async (h: Hub): Promise<any[]> => (await h.api("GET", "/v1/runs")).body.runs ?? [];
const events = async (h: Hub, r: any): Promise<any[]> => (await h.api("GET", `/v1/runs/${r.source_id}/${r.run_id}/events?limit=2000`)).body.events ?? [];
/** The run's own log, wherever this leg's folders hold it. */
function logOf(dir: string, runId: string): string[] {
  const f = spawnSync("find", [dir, "-path", `*/runs/${runId}/events.jsonl`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const best = f.map((p) => readFileSync(p, "utf8").split("\n").filter(Boolean)).sort((a, b) => b.length - a.length)[0];
  return best ?? [];
}
const working = (w: { mark: string }): Promise<true> => until("build session at work", () => existsSync(w.mark) as true);

const legs: Record<string, () => Promise<void>> = {
  // A goal queued on the Hub is taken by a registered runner. Every process of the runner is killed while the build session works, as when its machine loses
  // power; started again it goes on with the same item and run, the file the session had written is the change, and the Hub ends with every event.
  async restart() {
    const w = await world("restart"), first = w.start();
    await until("registered runner", async () => (await w.h.api("GET", "/v1/runners")).body.runners?.find((r: any) => r.name === "runner-restart" && r.kind === "queue" && r.state === "live"));
    const q = await w.h.api("POST", "/v1/start", brief(GOAL));
    eq([q.status, q.body.state], [200, "queued"], "the goal is queued");
    await working(w);
    killTree(first.pid!);
    const before = (await runs(w.h))[0]; await wait(500);
    writeFileSync(`${w.mark}.go`, "");
    const t0 = Date.now(); w.start();
    const item = await until("finished item", async () => { const i = (await w.h.api("GET", `/v1/queue/items/${q.body.item_id}`)).body.item; return i.state === "done" ? i : null; }, 90);
    if (Date.now() - t0 > 80_000) throw new Error("the item waited for its lease to end");
    const all = await runs(w.h);
    eq([all.length, all[0].run_id, all[0].verdict, item.attempts, item.result.run_id], [1, before.run_id, "VERIFIED", 0, before.run_id], "one run, the same one, finished");
    const log = logOf(w.dir, all[0].run_id).map((l) => JSON.parse(l).seq);
    const seen = await until("every event on the Hub", async () => { const e = await events(w.h, all[0]); return e.length === log.length ? e : null; }, 20);
    eq(seen.map((e) => e.seq), log, "the Hub's events are the run's");
    eq([seen.some((e) => e.type === "run.resumed"), readFileSync(w.log, "utf8").includes("going on with")], [true, true], "it went on");
    eq([...new Set(readFileSync(w.env.RW_ENV_LOG!, "utf8").split("\n").filter(Boolean))], ["vercel=none kube=none"], "deploy credentials in a session");
  },
  // Only the runner's own process dies and the run it started lives on: the next start ends that run in order and goes on with it, so one item is never
  // worked on by two.
  async survivor() {
    const w = await world("survivor"), first = w.start(), q = await w.h.api("POST", "/v1/start", brief(GOAL));
    await working(w);
    process.kill(first.pid!, "SIGKILL");
    writeFileSync(`${w.mark}.go`, ""); await wait(200);
    w.start();
    const item = await until("finished item", async () => { const i = (await w.h.api("GET", `/v1/queue/items/${q.body.item_id}`)).body.item; return ["done", "failed"].includes(i.state) ? i : null; }, 90);
    const all = await runs(w.h);
    eq([item.state, all.length, all[0].verdict], ["done", 1, "VERIFIED"], "one run, finished");
  },
  // A run started on the laptop is handed over while it works: it stops there, goes on on the runner under the same id and change, and the Hub holds one
  // record of it with every event in order. The laptop's own start of the same goal says where it is instead of starting it twice.
  async give() {
    const w = await world("give"), laptop = join(w.dir, "laptop"), log = join(w.dir, "laptop.log"), env = { ...w.env, LOKI_RUNNER_ID: "laptop-of-the-suite", LOKI_RECEIPT_SIGNING_KEY_FILE: join(w.dir, "laptop.pem") };
    spawnSync("git", ["clone", "-q", "https://github.com/acme/calc.git", laptop]);
    loki(["start", GOAL, "--no-pr"], laptop, env, log);
    await working(w);
    const give = loki(["runner", "give", "--no-pr"], laptop, env, log);
    const rc = await new Promise((r) => give.on("exit", r));
    eq([rc, /goes on on the runner/.test(readFileSync(log, "utf8")), git(laptop, "branch", "--show-current")], [0, true, "main"], "handed over");
    const again = loki(["start", GOAL, "--no-pr"], laptop, env, log);
    eq([await new Promise((r) => again.on("exit", r)), /being worked on by the runner/.test(readFileSync(log, "utf8"))], [2, true], "a second start on the laptop");
    writeFileSync(`${w.mark}.go`, "");
    w.start();
    const r = await until("finished run", async () => { const all = await runs(w.h); return all.find((x) => x.verdict === "VERIFIED") ?? null; }, 90);
    const all = await runs(w.h), ev = await until("every event on the Hub", async () => { const e = await events(w.h, r); return e.length === logOf(join(w.dir, "work"), r.run_id).length ? e : null; }, 20);
    eq([all.length, ev.map((e: any) => e.seq).join() === ev.map((_: unknown, i: number) => i).join(), ev.filter((e: any) => e.type === "run.started").length], [1, true, 1], "one record, in order");
    const stop = ev.find((e: any) => e.type === "run.completed" && e.data.cancelled);
    eq([stop?.data.stopped_from, ev.at(-2)?.data.verdict], ["cli", "VERIFIED"], "the stop on the laptop and the end on the runner");
  },
  // #958: a stop from the Hub and one from `loki stop <run>` on another machine each end the run on the runner within the stated time, and its record says
  // who stopped it and from where.
  async stop() {
    const w = await world("stop", {}, { HOME: join(T, "stop-hub-home") }); w.start(); // the Hub is another machine: it finds no folder of the run here
    for (const from of ["hub", "cli"]) {
      const q = await w.h.api("POST", "/v1/start", brief(`${GOAL} (${from})`));
      const run = await until("run at work", async () => (existsSync(w.mark) ? (await runs(w.h)).find((x) => !x.ended_at && !x.verdict) ?? null : null));
      const t0 = Date.now();
      if (from === "hub") eq((await w.h.api("POST", `/v1/runs/${run.source_id}/${run.run_id}/stop`)).status, 200, "stop from the Hub");
      else {
        const elsewhere = join(w.dir, "elsewhere"); mkdirSync(elsewhere, { recursive: true });
        const s = loki(["stop", run.run_id], elsewhere, { ...w.env, LOKI_ACTOR: "ada" }, join(w.dir, "stop.log"));
        eq(await new Promise((r) => s.on("exit", r)), 0, `loki stop: ${readFileSync(join(w.dir, "stop.log"), "utf8")}`);
      }
      const end = await until("end of the run", async () => (await events(w.h, run)).find((e) => e.type === "run.completed") ?? null, 60);
      const item = (await w.h.api("GET", `/v1/queue/items/${q.body.item_id}`)).body.item;
      eq([end.data.outcome, end.data.stopped_from, item.state, item.result.from], ["CANCELLED", from, "cancelled", from], `the record of a stop from ${from}`);
      if (from === "cli") eq([end.data.stopped_by, item.result.by], ["ada", "ada"], "who");
      if (!end.data.not_proven.some((n: string) => n.startsWith("run stopped by "))) throw new Error(`the end names no one: ${JSON.stringify(end.data.not_proven)}`);
      if (Date.now() - t0 > 60_000) throw new Error(`stopped after ${Math.round((Date.now() - t0) / 1000)} s`);
      console.log(`    stop from ${from}: ended after ${Math.round((Date.now() - t0) / 1000)} s`);
      spawnSync("rm", ["-f", w.mark]);
    }
  },
};

seed(); stub();
let bad = 0;
for (const [name, f] of Object.entries(legs)) {
  if (only.length && !only.includes(name)) continue;
  const t0 = Date.now();
  try { await f(); console.log(`PASS ${name} (${Math.round((Date.now() - t0) / 1000)} s)`); }
  catch (e) {
    bad++; console.log(`FAIL ${name}: ${(e as Error).message}`);
    const d = join(T, name);
    for (const f of existsSync(d) ? readdirSync(d).filter((x) => x.endsWith(".log")) : []) for (const l of readFileSync(join(d, f), "utf8").split("\n").filter(Boolean).slice(-12)) console.log(`    | ${f}: ${l.slice(0, 260)}`);
  }
  for (const k of kids.splice(0)) killTree(k.pid!);
}
process.exit(bad ? 1 : 0);
