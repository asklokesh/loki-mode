import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: a `loki queue work` worker asked to leave finishes its item. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-queue.ts owns the store and the worker loop's endings and is one long file; no fixture owns what a signal does to a worker.
// Each leg runs the real worker loop against createApp in-process with a stub runner, and raises the signal inside this process.
// Usage: bun worker-leaving.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const queueCmd = await import(join(ROOT, "loki-ts/src/commands/queue.ts"));
const Q = await import(join(ROOT, "packages/control-plane/src/server/routes/queue.ts"));
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));

type Item = { id: string; state: string; attempts: number };
type Hook = (path: string, db: any) => Response | void;
type Ran = { signal: AbortSignal; emit: (s: "SIGINT" | "SIGTERM") => void; cancel: () => void; loseLease: () => void; beats: () => number };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const until = async (done: () => boolean, what: string) => { for (let i = 0; !done(); i++) { if (i > 300) throw new Error(`waited too long for ${what}`); await new Promise((r) => setTimeout(r, 50)); } };
const stopped = (s: AbortSignal) => until(() => s.aborted, "the run to be stopped");
// The Hub's own reading of the repository makes the process's empty gh folder, which one SIGTERM handler, kept for the life of the process, removes on that signal (util/credential_env.ts). It is
// made here first, so the count taken now is the process's own and every handler a worker adds still has to be gone.
(await import(join(ROOT, "loki-ts/src/util/credential_env.ts"))).emptyGhConfigDir();
const HELD = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM"), false];
const owns = (): boolean => (globalThis as Record<symbol, unknown>)[Symbol.for("loki.ownsStopSignals")] === true;
const emit = (s: "SIGINT" | "SIGTERM") => { process.emit(s, s); };

let n = 0;
/** A Hub with `refs` queued, and one `loki queue work` over it. `during` stands in for the run; `idle` runs while the worker has nothing to take. */
async function work(refs: number, args: string[], during: (r: Ran) => Promise<number>, idle?: () => void, hub?: Hook, seed?: (db: any) => void) {
  const dir = join(T, `w-${++n}`), repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/api.git"]);
  const a = createApp({ dbPath: join(dir, "control.db"), repoDir: repo, answerDir: join(dir, "answers"), loopbackOnly: true, queue: true });
  const db = a.db.$client, errs: string[] = [], ran: string[] = [];
  let beats = 0, lost = false;
  const posts: string[] = [];
  const fetchImpl = (async (u: string, init: RequestInit) => {
    const path = new URL(u).pathname;
    posts.push(path.split("/").pop()!);
    const instead = hub?.(path, db);
    if (instead) return instead;
    if (path.endsWith("/heartbeat")) { beats++; if (lost) return Response.json({ code: "lease_lost" }, { status: 409 }); }
    return a.app.fetch(new Request(u, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  }) as unknown as typeof fetch;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "10", LOKI_QUEUE_POLL_SEC: "0.05", GIT_ALLOW_PROTOCOL: "file" }; // no leg asks a code host
  const deps = (runner: unknown) => ({ lokiDir: join(repo, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: (s: string) => errs.push(s), now: () => new Date(),
    runner: runner as never, control: { env, fetchImpl, cwd: repo, owner: "leaving-w", stopStepMs: 50 } });
  for (let k = 1; k <= refs; k++) eq(await queueCmd.runQueue(["add", `#${k}`], deps(null)), 0, "add");
  seed?.(db);
  const waiting = idle ? setTimeout(idle, 500) : null;
  const rc = await queueCmd.runQueue(["work", ...args], deps(async (_ref: string, o: { signal: AbortSignal }) => {
    const id = (db.query("select id from queue_items where state = 'leased'").get() as { id: string }).id;
    ran.push(id);
    return { rc: await during({ signal: o.signal, emit, cancel: () => { Q.cancel(db, id); }, loseLease: () => { lost = true; }, beats: () => beats }), output: "" };
  }));
  if (waiting) clearTimeout(waiting);
  const items = db.query("select id, state, attempts from queue_items order by created_at, id").all() as Item[];
  a.close();
  eq([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM"), owns()], HELD, "nothing left behind");
  const said = errs.join("");
  return { rc, items, ran, said, posts, of: (id: string | undefined) => items.find((i) => i.id === id)!, told: said.split("a second SIGTERM stops it now").length - 1 };
}

const leg = async (name: string, f: () => Promise<void>) => {
  try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${(e as Error).message}`); process.exitCode = 1; }
};
setTimeout(() => { console.log("FAIL worker leaving: did not finish within 120 s"); process.exit(1); }, 120_000).unref();

await leg("one SIGTERM during an item: it beats on, is completed, no other is leased, exit 0", async () => {
  const r = await work(2, [], async (run) => {
    eq(owns(), true, "the worker owns the signal while it holds an item");
    const before = run.beats();
    run.emit("SIGTERM");
    await until(() => run.beats() > before, "a heartbeat after the signal");
    eq(run.signal.aborted, false, "the run goes on");
    return 0;
  });
  eq([r.rc, r.ran.length, r.told], [0, 1, 1], "exit, runs, said once");
  eq([r.of(r.ran[0]).state, r.items.filter((i) => i.state === "queued" && i.attempts === 0).length], ["done", 1], "items");
});

await leg("SIGTERM while idle ends the worker", async () => {
  const r = await work(0, [], async () => 0, () => { eq(owns(), false, "with no item the signal is not held back"); emit("SIGTERM"); });
  eq([r.rc, r.ran.length, r.told], [0, 0, 0], "exit, runs, nothing to finish");
});

for (const [name, second, code] of [["a second SIGTERM stops the run now and leaves the item leased, exit 143", "SIGTERM", 143], ["SIGINT during an item stops it now, exit 130", "SIGINT", 130]] as const) {
  await leg(name, async () => {
    const r = await work(1, [], async (run) => {
      if (second === "SIGTERM") { run.emit("SIGTERM"); eq(run.signal.aborted, false, "the first one lets it run"); }
      run.emit(second);
      await stopped(run.signal);
      return 1;
    });
    eq([r.rc, r.of(r.ran[0]).state, r.told], [code, "leased", second === "SIGTERM" ? 1 : 0], "exit, item, said");
  });
}

await leg("a lease lost while leaving stops the run at once, exit 143", async () => {
  const r = await work(2, [], async (run) => { run.emit("SIGTERM"); run.loseLease(); await stopped(run.signal); return 1; });
  eq([r.rc, r.ran.length, r.of(r.ran[0]).state], [143, 1, "leased"], "exit, runs, item");
});

await leg("a stop from the Hub while leaving stops the run at once, exit 143", async () => {
  const r = await work(2, [], async (run) => { run.emit("SIGTERM"); run.cancel(); await stopped(run.signal); return 1; });
  eq([r.rc, r.ran.length, r.of(r.ran[0]).state], [143, 1, "cancelled"], "exit, runs, item");
});

await leg("--once: one SIGTERM completes the item, exit 0", async () => {
  const r = await work(1, ["--once"], async (run) => { run.emit("SIGTERM"); return 0; });
  eq([r.rc, r.of(r.ran[0]).state, r.told], [0, "done", 1], "exit, item, said");
});

await leg("an item that fails while leaving is failed as usual, and no other is leased", async () => {
  const r = await work(2, [], async (run) => { run.emit("SIGTERM"); return 1; });
  // a reported failure ends the item; `attempts` counts lost leases only (server/routes/queue.ts finish)
  eq([r.rc, r.ran.length, r.of(r.ran[0]).state, r.of(r.ran[0]).attempts, r.items.filter((i) => i.state === "queued").length], [0, 1, "failed", 0, 1], "exit, runs, failed, no lost lease, the other still queued");
  eq(r.said.includes("stays leased"), false, "it was not left leased");
  eq(r.of(r.ran[0]).state === "leased", false, "its end was told");
});
await leg("a stop while the target head is being read leaves the item leased and does not hold it", async () => {
  // the Hub answers the start heartbeat with a recorded revision, and the signals come before git is asked
  const r = await work(1, [], async () => { throw new Error("the run must not start"); }, undefined, (path) => {
    if (path.endsWith("/credential")) { emit("SIGTERM"); emit("SIGTERM"); }
    if (path.endsWith("/heartbeat")) return Response.json({ start_revision: { branch: "main", sha: "a".repeat(40), recorded_at: "enqueue" } });
  });
  eq([r.rc, r.items[0]!.state, r.posts.includes("hold")], [143, "leased", false], "exit, item, no hold");
});

await leg("a further signal while already stopping ends the process with that signal's code", async () => {
  const exit = process.exit, codes: unknown[] = [];
  process.exit = ((c?: number) => { codes.push(c); }) as typeof process.exit;
  try {
    await work(1, [], async (run) => { run.emit("SIGTERM"); run.emit("SIGTERM"); eq(codes, [], "the second one stops the run"); run.emit("SIGINT"); return 1; });
  } finally { process.exit = exit; }
  eq(codes, [130], "the third one ends it");
});

await leg("leaving with the Hub not taking the end: three tries, the end is kept, exit 0", async () => {
  let asked = false;
  const r = await work(1, [], async () => 0, undefined, (path) => {
    if (path.endsWith("/complete")) { if (!asked) emit("SIGTERM"); asked = true; return Response.json({}, { status: 503 }); }
  });
  eq([r.rc, r.items[0]!.state, r.posts.filter((p) => p === "complete").length], [0, "leased", 3], "exit, item, tries");
  eq(r.said.includes("the next start of this runner sends it"), true, "said");
});

await leg("a second signal during an app check posts nothing and leaves it leased", async () => {
  const r = await work(0, ["--once"], async () => 0, undefined, (path) => {
    if (path.endsWith("/credential")) { emit("SIGTERM"); emit("SIGTERM"); }
  }, (db) => { const q = Q.enqueue(db, { kind: "proof", ref: "proof:s/e10-none", repo: "acme/api", max_attempts: 1, request: { source: "s", run: "e10-none", head: "0".repeat(40) } }, { internal: { changeId: "leaving" } }); eq(q.status, 201, "enqueue " + JSON.stringify(q.body)); });
  eq([r.rc, r.items[0]!.state, r.posts.includes("fail"), r.posts.includes("complete")], [143, "leased", false, false], "exit, item, posts");
});
process.exit(process.exitCode ?? 0);
