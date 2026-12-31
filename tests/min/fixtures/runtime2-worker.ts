import "./home-guard.ts";
// Lane "worker": the queue worker sends its lease epoch, beats before any placing, and ends an item by rule.
// Usage: bun tests/min/fixtures/runtime2-worker.ts <repo root>     Prints "ok <name>" or "bad <name>"; exits 1 on any bad.
// A stub Hub (ControlInject fetch) answers the lease and records every call; a stub runner stands in for `loki start`. No network, no model.
// The endings (endings.ts) are the endings lane's file: the legs that read an ending need it merged.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2];
if (!ROOT) { console.log("bad usage: bun runtime2-worker.ts <repo root>"); process.exit(1); }
const TMP = mkdtempSync(join(tmpdir(), "runtime2-worker-"));
process.env.HOME = join(TMP, "home");
mkdirSync(process.env.HOME, { recursive: true });
const queue = await import(join(ROOT, "loki-ts/src/commands/queue.ts"));

let bad = 0;
const say = (good: boolean, name: string, why = ""): void => { if (!good) bad++; console.log(`${good ? "ok" : "bad"} ${name}${good || !why ? "" : `: ${why}`}`); };

type Call = { seq: number; path: string; body: Record<string, unknown> };
function hub(epochs: number[]) {
  const calls: Call[] = [];
  let seq = 0, leases = 0;
  const events: string[] = [];
  const fetchImpl = (async (u: string, init?: RequestInit) => {
    const path = new URL(u).pathname, method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === "/v1/queue/stats") return json(200, { states: { queued: 0, leased: 0, done: 0, failed: 0, cancelled: 0 } });
    if (method === "GET") return json(200, { items: [{ id: "item-1", kind: "start", repo: "acme/api", ref: "acme/api#1", state: "queued", lease_expires_at: null }] }); // a worker asks what waits before it leases
    calls.push({ seq: ++seq, path, body });
    events.push(path);
    if (path === "/v1/queue/lease") {
      const epoch = epochs[Math.min(leases, epochs.length - 1)]!;
      leases++;
      return json(200, { item: { id: "item-1", kind: "start", repo: "acme/api", ref: "acme/api#1", change_id: null, state: "leased", created_at: new Date().toISOString(), lease_expires_at: null, request: null, attempts: 0 }, lease_token: "tok", lease_expires_at: new Date(Date.now() + 60_000).toISOString(), lease_epoch: epoch });
    }
    return json(200, { item: { id: "item-1", ref: "acme/api#1" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, events };
}

async function once(h: ReturnType<typeof hub>, dir: string, runner: (ref: string) => Promise<{ rc: number; output: string; verdict?: string }>): Promise<number> {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/api.git"], { cwd: dir });
  return queue.runQueue(["work", "--once", "--no-pr"], {
    lokiDir: join(dir, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: () => {}, now: () => new Date(),
    runner: runner as never,
    control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "60" }, fetchImpl: h.fetchImpl, cwd: dir, owner: "w", sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) },
  });
}
/** The first line of a run log, in the shape a run writes it: the worker counts a run only when it can read that it started after the lease. */
const started = (run: string): string => JSON.stringify({ v: 1, seq: 1, run, stage: null, type: "run.started", ts: new Date().toISOString(), data: { started_by: "queue:item-1" } });
const after = (h: ReturnType<typeof hub>, tail: string) => h.calls.filter((c) => c.path.endsWith(tail));

try {
  // 1 every call after the lease carries the epoch the lease gave
  {
    const h = hub([3]);
    const rc = await once(h, join(TMP, "a"), async () => { await new Promise((r) => setTimeout(r, 40)); return { rc: 0, output: "" }; });
    const later = h.calls.filter((c) => c.path.startsWith("/v1/queue/items/"));
    say(rc === 0 && later.length >= 2 && later.every((c) => c.body.lease_epoch === 3 && c.body.lease_token === "tok"), "every call after the lease carries the epoch", JSON.stringify({ rc, later }));
    say(after(h, "/complete").length === 1, "rc 0 completes", h.events.join(","));
  }
  // 2 a second lease with a higher epoch is used after a release
  {
    const h = hub([3, 4]);
    const dir = join(TMP, "b");
    const rc1 = await once(h, dir, async () => ({ rc: 1, output: "provider returned HTTP 503 service unavailable" }));
    const rel = after(h, "/release")[0];
    const rc2 = await once(h, dir, async () => ({ rc: 0, output: "" }));
    const done = after(h, "/complete")[0];
    say(rel?.body.lease_epoch === 3 && done?.body.lease_epoch === 4, "a second lease with a higher epoch is used after a release", JSON.stringify({ rc1, rc2, rel: rel?.body, done: done?.body }));
  }
  // 3 the first heartbeat is sent before the first step after the lease (the stand-in for the clone is the runner start)
  {
    const h = hub([1]);
    let beatsBefore = -1;
    await once(h, join(TMP, "c"), async () => { await new Promise((r) => setTimeout(r, 30)); beatsBefore = after(h, "/heartbeat").length; return { rc: 0, output: "" }; });
    say(beatsBefore >= 1, "the first heartbeat is sent before the stand-in clone step is reached", `heartbeats before the step: ${beatsBefore}`);
  }
  // 4 a run that ends with a 503 in its tail is released as not now with a time ahead
  {
    const h = hub([1]);
    const rc = await once(h, join(TMP, "d"), async () => ({ rc: 1, output: "request failed\nprovider returned HTTP 503 service unavailable" }));
    const rel = after(h, "/release")[0];
    const nb = typeof rel?.body.not_before === "string" ? Date.parse(rel.body.not_before) : NaN;
    say(rc === 75 && rel?.body.ending === "not_now" && nb > Date.now() && typeof rel.body.reason === "string", "a 503 in the tail is released with ending not_now and a not_before ahead", JSON.stringify({ rc, rel: rel?.body }));
  }
  // 5 a 403 is held
  {
    const h = hub([1]);
    const rc = await once(h, join(TMP, "e"), async () => ({ rc: 1, output: "github api: HTTP 403 Forbidden: resource not accessible" }));
    const hold = after(h, "/hold")[0];
    say(rc === 77 && hold?.body.cause === "access_refused" && typeof hold.body.reason === "string", "a 403 is held with cause access_refused", JSON.stringify({ rc, hold: hold?.body }));
  }
  // 6 an open intent in the run folder is held with cause unknown_act
  {
    const h = hub([1]);
    const dir = join(TMP, "f");
    const rc = await once(h, dir, async () => {
      const run = join(dir, ".loki", "runs", "e10-x1");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "events.jsonl"), `${started("e10-x1")}\n`);
      writeFileSync(join(run, "actions.jsonl"), `${JSON.stringify({ v: 1, key: "k1", step: "intent", act: "pr.comment", target: "acme/api#1" })}\n`);
      return { rc: 1, output: "stopped" };
    });
    const hold = after(h, "/hold")[0];
    say(rc === 77 && hold?.body.cause === "unknown_act", "an open intent is held with cause unknown_act", JSON.stringify({ rc, hold: hold?.body, events: h.events }));
  }
  // 7 a failing check fails
  {
    const h = hub([1]);
    const rc = await once(h, join(TMP, "g"), async () => ({ rc: 1, output: "check failed: tests did not pass", verdict: "FAILED" }));
    const fail = after(h, "/fail")[0];
    say(rc === 1 && fail?.body.lease_epoch === 1 && typeof fail.body.error === "string", "a failing check fails", JSON.stringify({ rc, fail: fail?.body }));
  }
  // 8 providerWaitOf: one lost connection is waited out in place, a second one with no reach between is handed back; a usage limit as before
  {
    const wait = (reason: string, at: number, heartbeat: boolean) => ({ v: 1, seq: at, run: "e10-w", stage: "implement", type: "session.waiting", ts: new Date(at).toISOString(), data: { reason, heartbeat, wait_s: 30, tries_again_at: new Date(at + 30_000).toISOString(), resets_at: null } });
    const read = async (name: string, evs: unknown[]) => {
      const run = join(TMP, name, ".loki", "runs", "e10-w");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "events.jsonl"), evs.map((e) => `${JSON.stringify(e)}\n`).join(""));
      return queue.providerWaitOf(join(TMP, name), "e10-w");
    };
    const one = await read("w1", [wait("provider_away", 0, false)]);
    say(!one.waiting, "one lost connection is not handed back", JSON.stringify(one));
    const two = await read("w2", [wait("provider_away", 0, false), wait("provider_away", 10_000, true), wait("provider_away", 31_000, false)]);
    say(two.waiting && two.kind === "provider_away", "a second lost connection is handed back", JSON.stringify(two));
    const gone = await read("w3", [wait("provider_away", 0, false), { v: 1, seq: 31_000, run: "e10-w", stage: "implement", type: "session.started", ts: new Date(31_000).toISOString(), data: {} }]);
    say(!gone.waiting, "a wait followed by a new session is not waiting", JSON.stringify(gone));
    const limit = await read("w4", [wait("usage_limit", 0, false)]);
    say(limit.waiting && limit.kind === "usage_limit", "a usage limit wait is waiting", JSON.stringify(limit));
  }
  // 9 a lost sign-in: one held item that names the runner, no lease while the answer is no, the next item once it is yes
  {
    const h = hub([1, 2]);
    const dir = join(TMP, "s");
    mkdirSync(dir, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/api.git"], { cwd: dir });
    const stop = new AbortController(), reports: Record<string, unknown>[] = [], leasedAt: number[] = [];
    let asked = 0, runs = 0;
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      if (new URL(u).pathname === "/v1/runners/report") { reports.push((JSON.parse(String(init?.body)) as { runner: Record<string, unknown> }).runner); return new Response("{}", { status: 200 }); }
      return h.fetchImpl(u, init);
    }) as unknown as typeof fetch;
    await queue.runQueue(["work", "--no-pr"], {
      lokiDir: join(dir, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: () => {}, now: () => new Date(),
      runner: (async () => {
        runs++;
        leasedAt.push(asked);
        if (runs === 1) return { rc: 1, output: "Failed to authenticate. API Error: 401 authentication_error: OAuth token has expired" };
        stop.abort();
        return { rc: 0, output: "" };
      }) as never,
      control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_RUNNER_NAME: "bench-runner", LOKI_QUEUE_LEASE_SEC: "60" }, fetchImpl, cwd: dir, owner: "w", stop: stop.signal, loginAnswer: () => ({ loggedIn: ++asked < 4 ? "no" : "yes" }), sleep: () => new Promise((r) => setTimeout(r, 400)) },
    });
    const hold = after(h, "/hold")[0];
    say(hold?.body.cause === "login_expired" && String(hold.body.reason).includes("bench-runner"), "the held item names the runner", JSON.stringify(hold?.body));
    say(runs === 2 && leasedAt[1] === 4 && after(h, "/lease").length === 2, "no lease until the sign-in answers yes", JSON.stringify({ runs, leasedAt, leases: after(h, "/lease").length }));
    say(reports.some((r) => r.waits === "sign_in") && reports[0]?.waits === undefined, "the report says waits only while waiting", JSON.stringify(reports));
  }
  // 10 words a check printed never stop the worker, and `queue run`, which ends by itself, does not wait for a sign-in
  {
    const drive = async (name: string, sub: string, first: (dir: string) => { rc: number; output: string; verdict?: string }) => {
      const h = hub([1, 2]);
      const dir = join(TMP, name);
      mkdirSync(dir, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/api.git"], { cwd: dir });
      const stop = new AbortController();
      let asked = 0, runs = 0;
      await queue.runQueue([sub, "--no-pr"], {
        lokiDir: join(dir, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: () => {}, now: () => new Date(),
        runner: (async () => {
          if (++runs === 1) return first(dir);
          stop.abort();
          return { rc: 0, output: "" };
        }) as never,
        control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "60" }, fetchImpl: h.fetchImpl, cwd: dir, owner: "w", stop: stop.signal, loginAnswer: () => { if (++asked > 3) stop.abort(); return { loggedIn: "no" }; }, sleep: () => new Promise((r) => setTimeout(r, 5)) },
      });
      return { runs, asked, holds: after(h, "/hold").length };
    };
    const printed = await drive("t", "work", (dir) => {
      const run = join(dir, ".loki", "runs", "e10-x2");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "events.jsonl"), `${started("e10-x2")}\n`);
      return { rc: 1, output: "1 test failed: expected authentication_error", verdict: "FAILED" };
    });
    say(printed.runs === 2 && printed.asked === 0, "what a check printed does not stop the worker", JSON.stringify(printed));
    // the run's agent is the project's saved choice: claude is never asked about another agent's sign-in
    const saved = await drive("v", "work", (dir) => {
      mkdirSync(join(dir, ".loki", "state"), { recursive: true });
      writeFileSync(join(dir, ".loki", "state", "provider"), "opencode\n");
      return { rc: 1, output: "Failed to authenticate. API Error: 401 authentication_error: OAuth token has expired" };
    });
    say(saved.runs === 1 && saved.asked === 0 && saved.holds === 1, "a saved agent's lost sign-in is not asked of claude, and ends the worker", JSON.stringify(saved));
    const drained = await drive("u", "run", () => ({ rc: 1, output: "Failed to authenticate. API Error: 401 authentication_error: OAuth token has expired" }));
    say(drained.runs === 1 && drained.asked === 0 && drained.holds === 1, "queue run ends at a lost sign-in", JSON.stringify(drained));
  }
  // 11 an opencode worker: opencode's own refused-sign-in error holds the item, and the worker, which cannot ask opencode, stops leasing and says why
  {
    const { opencodeLine } = await import(join(ROOT, "loki-ts/src/runner/provider_opencode.ts"));
    const refused = String(opencodeLine(JSON.stringify({ type: "error", error: { name: "APIError", data: { message: "User not found.", statusCode: 401 } } }))?.error);
    const h = hub([1, 2]);
    const dir = join(TMP, "oc");
    mkdirSync(dir, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/api.git"], { cwd: dir });
    const stop = new AbortController();
    let runs = 0, said = "";
    await queue.runQueue(["work", "--no-pr"], {
      lokiDir: join(dir, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: (s: string) => { said += s; }, now: () => new Date(),
      runner: (async () => {
        if (++runs === 1) return { rc: 1, output: refused };
        stop.abort();
        return { rc: 0, output: "" };
      }) as never,
      control: { env: { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_QUEUE_LEASE_SEC: "60", LOKI_PROVIDER: "opencode" }, fetchImpl: h.fetchImpl, cwd: dir, owner: "w", stop: stop.signal, sleep: () => new Promise((r) => setTimeout(r, 5)) },
    });
    const hold = after(h, "/hold")[0];
    say(runs === 1 && after(h, "/lease").length === 1 && hold?.body.cause === "login_expired" && said.includes("lost its sign-in"), "an opencode worker stops leasing at a lost sign-in", JSON.stringify({ runs, hold: hold?.body, said }));
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
process.exit(bad === 0 ? 0 : 1);
