// Stop drill (13.6.0 contract section 6): three stand-in runners (child processes), each holding a leased item on a Hub store opened in memory, a stand-in
// box, and a writer that sends bytes through a stand-in gate. The three loops are killed first; then stopNow (packages/control-plane/src/server/stopper.ts,
// imported and not changed) is called, and the drill says how long after the stop the last byte went through and the last box was gone.
// Every time here is a stand-in time on one machine: it says nothing about a cluster, a real gate or a real container daemon.
// Usage: bun tests/min/fixtures/stop-drill.ts <repo root>. Prints one line, then one ok or bad line per bound; exits 1 on any bad.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(process.argv[2] ?? process.cwd());
const T = mkdtempSync(join(realpathSync(tmpdir()), "loki-stop-drill."));
process.env["HOME"] = T;
process.env["LOKI_WORKSPACE_FILE"] = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { stopNow } = await import(join(CP, "server/stopper.ts"));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const { db, close } = createApp({ dbPath: ":memory:", token: "stop-drill-owner-token", owner: "owner", repoDir: T, tenancy: true, queue: true, loopbackOnly: false });
const sqlite = db.$client;

// A stand-in fleet: one gate and one box per runner. A stopped gate passes no byte; a box stays until its delete has gone through.
interface Unit { id: string; role: "gate" | "box"; run: string; alive: boolean; goneAt: number | null }
const fleet: Unit[] = [];
const runs = ["drill-r1", "drill-r2", "drill-r3"];
for (const run of runs) for (const role of ["gate", "box"] as const) fleet.push({ id: `${role}-${run}`, role, run, alive: true, goneAt: null });
const driver = {
  async list(kind: "box" | "disk", labels: Record<string, string>) {
    if (kind !== "box") return [];
    const want = Object.entries(labels).map(([k, v]) => [k.replace(/^loki\./, ""), v] as const);
    return fleet.filter((u) => u.alive && want.every(([k, v]) => (k === "role" ? u.role : k === "run" ? u.run : undefined) === v)).map((u) => ({ id: u.id, key: null, kind: "box" as const, state: "running" as const, labels: { "loki.role": u.role, "loki.run": u.run }, end_time: null, isolation: null }));
  },
  async stop(id: string) { await sleep(5); const u = fleet.find((x) => x.id === id); if (u && u.role === "gate") u.alive = false; },
  async delete(id: string) { await sleep(5); const u = fleet.find((x) => x.id === id); if (u) { u.alive = false; u.goneAt = performance.now(); } },
};

// Three runners: child processes, each with a heartbeat loop. Each holds one leased item.
const kids: ChildProcess[] = [];
const loop = "setInterval(() => process.stdout.write('beat\\n'), 20);";
for (let i = 0; i < runs.length; i++) {
  const id = `qi_drill_${i + 1}`, at = new Date(Date.UTC(2026, 11, 21, 10, 0, i)).toISOString();
  sqlite.query("insert into queue_items (id, kind, repo, ref, request, state, priority, attempts, max_attempts, created_at, updated_at, org_id) values (?, 'start', ?, ?, '{}', 'leased', 0, 1, 3, ?, ?, ?)").run(id, "drill/api", `run:${runs[i]}`, at, at, "drill");
  const k = spawn(process.execPath, ["-e", loop], { stdio: ["ignore", "pipe", "ignore"] });
  kids.push(k);
}
// The writers: one per runner, in this process, each sending a byte every 10 ms through its stand-in gate while the gate is up.
const lastByte = new Map<string, number>();
const writers = runs.map((run) => setInterval(() => { if (fleet.find((u) => u.run === run && u.role === "gate")!.alive) lastByte.set(run, performance.now()); }, 10));
let bad = 0;
const say = (good: boolean, leg: string, why = ""): void => { if (!good) bad++; console.log(`${good ? "ok" : "bad"} ${leg}${good ? "" : `: ${why}`}`); };
try {
  await sleep(300); // the loops are running and bytes are passing
  say(lastByte.size === runs.length, "the writers were passing bytes before the stop", `${lastByte.size} of ${runs.length}`);
  // the three loops go first, so nothing in the runners helps the stop
  const exits = kids.map((k) => new Promise<void>((r) => { k.once("exit", () => r()); k.kill("SIGKILL"); }));
  await Promise.all(exits);
  const t0 = performance.now();
  const view = await stopNow(sqlite, { kind: "all", target: "*", org: null, reason: "stop drill", by: "drill", driver });
  const done = performance.now();
  await sleep(150); // a byte that still passed would show now
  for (const w of writers) clearInterval(w);
  const lastMs = Math.max(0, Math.round([...lastByte.values()].reduce((a, b) => Math.max(a, b), 0) - t0));
  const goneMs = Math.max(0, Math.round(fleet.reduce((a, u) => Math.max(a, u.goneAt ?? 0), 0) - t0));
  console.log(`stop drill (stand-in runners, not a real cluster): last byte ${lastMs} ms after the stop, last box gone ${goneMs} ms after the stop`);
  say(lastMs <= 30_000, "last byte within 30 s of the stop", `${lastMs} ms`);
  say(goneMs <= 120_000 && fleet.every((u) => u.goneAt !== null), "last box gone within 2 min of the stop", `${goneMs} ms, gone ${fleet.filter((u) => u.goneAt !== null).length} of ${fleet.length}`);
  say(view.reached.items === runs.length && view.reached.not_reached.length === 0, "the three leased items were cancelled and nothing was left unreached", JSON.stringify(view.reached));
  void done;
} finally {
  for (const w of writers) clearInterval(w);
  for (const k of kids) if (k.pid && k.exitCode === null && k.signalCode === null) k.kill("SIGKILL");
  try { close(); } catch { /* closed */ }
  rmSync(T, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
