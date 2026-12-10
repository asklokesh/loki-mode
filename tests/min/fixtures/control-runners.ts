// Driver for tests/min/control-ui.sh: the runner registry (Loki Hub). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-queue.ts owns the work queue and control-tenancy.ts auth; no fixture owns runner identity, its report route or GET /v1/runners.
// Route legs use createApp in-process (routes/index.ts registers registerRunners in routeModules; RN15 checks that and the scopes); the
// end-to-end legs run the real ship hook (e10ext/ship_hook.ts startShip) against a real server on 127.0.0.1:<random>, with a throwaway HOME.
// Usage: bun control-runners.ts <repo root> <temp dir>
//
// Planted defects (run 2026-12-09 on rel-hub2 after fdf4262a0, each applied to one file and restored from a copy, diff against HEAD clean after;
// R = server/routes/runners.ts, C = loki-ts e10ext/runner_report.ts, H = e10ext/ship_hook.ts, Q = commands/queue.ts; the legs that went red):
//   P1 R no run claim stored: RN1 RN2 RN4 RN5 RN9 RN12. P2 R unnamed groups include claimed runs: RN1 RN2 RN4 RN5 RN9 RN12. P3 R live window
//   exclusive (< 180 s): RN3. P4 R no tenant filter: RN4. P5 R forget ignores the state: RN5. P6 R forget drops the run claims: RN5. P7 R a report
//   with a browser Origin accepted: RN6. P8 R mounted off loopback without a token: RN6. P9 R name not cleaned: RN7. P10 R versions compared as
//   text: RN8 (a first version OR-ed with the numeric rule stayed green and was replaced). P11 R a run report clears the worker's capacity: RN9.
//   P12 H reports to a discovered Control Plane: RN11. P13 C id file written before the LOKI_CONTROL_URL gate: RN10. P14 Q LOKI_RUNNER_KIND set
//   without LOKI_CONTROL_URL: RN14. P15 Q the worker reports holding 0: RN13. P16 C no prompt report when the held item changes: RN13.
//   P17 C the name defaults to the hostname again (2026-12-09, after dfeafe97d): RN10 alone.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const R = await import(join(CP, "server/routes/runners.ts"));
const { actorStore } = await import(join(CP, "server/actor.ts"));
const { createOrg, addProjectRepos } = await import(join(CP, "db/tenancy.ts"));
const { makeEvent } = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
const RR = await import(join(ROOT, "loki-ts/src/e10ext/runner_report.ts"));
if (!(routeModules as unknown as unknown[]).includes(R.registerRunners)) throw new Error("routes/index.ts does not register registerRunners");
const AUTH = await import(join(CP, "server/auth.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

let n = 0;
type App = { app: { fetch: (r: Request, e?: unknown) => Promise<Response> | Response }; db: unknown; close: () => void };
const mk = (o: { token?: string; loopbackOnly?: boolean; queue?: boolean } = {}): App => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ...o }); };
const sq = (a: App) => (a.db as { $client: { query: (s: string) => { get: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[]; run: (...p: unknown[]) => unknown } } }).$client;
const call = async (a: App, method: string, path: string, o: { tok?: string; body?: unknown; raw?: string; headers?: Record<string, string>; peer?: string } = {}) => {
  const hasBody = o.body !== undefined || o.raw !== undefined;
  const headers: Record<string, string> = { host: "127.0.0.1", ...(o.tok ? { authorization: `Bearer ${o.tok}` } : {}), ...(hasBody || method === "DELETE" ? { "content-type": "application/json" } : {}), ...(o.headers ?? {}) };
  const r = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)) }), { requestIP: () => ({ address: o.peer ?? "127.0.0.1" }) });
  let b: Record<string, unknown> = {}; try { b = await r.json() as Record<string, unknown>; } catch { /* empty */ }
  return { status: r.status, body: b };
};
const SRC = "0123456789abcdef", SRC2 = "fedcba9876543210", ID = "rn_AAAAAAAAAAAAAAAAAAAAAA";
const ident = (o: Record<string, unknown> = {}) => ({ id: ID, name: "laptop", kind: "cli", version: "11.211.2", ...o });
/** A run in the store: run.started (with an origin repo), and run.completed when done. */
const ingest = async (a: App, source: string, run: string, o: { repo?: string; done?: boolean } = {}) => {
  const ev = [makeEvent(run, 0, "run.started", null, { origin_repo: o.repo ?? "acme/api" })];
  if (o.done) ev.push(makeEvent(run, 1, "run.completed", null, { verdict: "PARTIAL" }));
  const r = await call(a, "POST", "/v1/ingest", { body: { source, run_id: run, events: ev } });
  eq(r.status, 200, `ingest ${run}`);
};
const list = async (a: App) => { const r = await call(a, "GET", "/v1/runners"); eq(r.status, 200, "GET /v1/runners"); return r.body.runners as Record<string, unknown>[]; };

await leg("RN15 registered: routes/index.ts mounts registerRunners and auth.ts ROUTE_SCOPES declares exactly RUNNER_ROUTE_SCOPES", () => {
  eq(R.RUNNER_ROUTE_SCOPES.map(([m, p]: readonly string[]) => AUTH.requiredScope(m, p)), R.RUNNER_ROUTE_SCOPES.map((x: readonly string[]) => x[2]), "declared scopes");
});

await leg("RN1 two runs from one runner are one row; running counts the open run only; a repeated report is idempotent", async () => {
  const a = mk();
  await ingest(a, SRC, "run-a", { done: true }); await ingest(a, SRC, "run-b");
  for (const run of ["run-a", "run-b", "run-b"]) eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC, run_id: run } })).status, 200, `report ${run}`);
  const rows = await list(a);
  eq(rows.length, 1, "one row");
  const r = rows[0]!;
  eq([r.id, r.name, r.kind, r.version, r.running, r.capacity, r.state, r.version_behind, r.identity], [ID, "laptop", "cli", "11.211.2", 1, null, "live", false, "reported"], "row");
  eq((sq(a).query("select count(*) n from runner_runs").get() as { n: number }).n, 2, "two run claims, no duplicate");
  eq((sq(a).query("select count(*) n from actions where kind = 'runner.seen'").get() as { n: number }).n, 1, "first seen audited once");
  a.close();
});

await leg("RN2 an old-format run (no identity) still appears, grouped under its source as the unnamed runner; a claimed run is not in it", async () => {
  const a = mk();
  await ingest(a, SRC, "old-1"); await ingest(a, SRC, "old-2", { done: true }); await ingest(a, SRC2, "new-1");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC2, run_id: "new-1" } })).status, 200, "report");
  const rows = await list(a);
  const un = rows.filter((r) => r.identity === "none");
  eq(un.map((r) => [r.id, r.name, r.kind, r.running, r.source, r.state]), [[`source:${SRC}`, "unnamed runner (older Loki)", "unknown", 1, SRC, "live"]], "unnamed group");
  eq(rows.filter((r) => r.identity === "reported").map((r) => r.running), [1], "the reported runner holds new-1");
  a.close();
});

await leg("RN3 thresholds: live up to 180 s, quiet after, gone at exactly 24 h", async () => {
  const a = mk();
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident() } })).status, 200, "report");
  const heard = (sq(a).query("select last_heard_at t from runners").get() as { t: string }).t, at = (ms: number) => new Date(Date.parse(heard) + ms);
  const st = (ms: number) => (R.listRunners(sq(a), a.db, { now: at(ms) }).runners[0] as { state: string }).state;
  eq([st(180_000), st(180_001), st(86_400_000 - 1), st(86_400_000)], ["live", "quiet", "quiet", "gone"], "states");
  a.close();
});

await leg("RN4 tenant scoping: a scoped reader sees only runners and unnamed groups with a run of its organisation, counted over those runs", async () => {
  const a = mk();
  createOrg(a.db, { id: "acme" }); addProjectRepos(a.db, { orgId: "acme", projectName: "p", repos: ["acme/api"] });
  await ingest(a, SRC, "in-org", { repo: "acme/api" }); await ingest(a, SRC, "other", { repo: "other/repo" });
  await ingest(a, SRC2, "old-in", { repo: "acme/api" }); await ingest(a, "aaaaaaaaaaaaaaaa", "old-out", { repo: "other/repo" });
  const B = "rn_BBBBBBBBBBBBBBBBBBBBBB";
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC, run_id: "in-org" } })).status, 200, "r1");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC, run_id: "other" } })).status, 200, "r2");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident({ id: B, name: "outsider" }), source: "bbbbbbbbbbbbbbbb", run_id: "x" } })).status, 200, "r3");
  await ingest(a, "bbbbbbbbbbbbbbbb", "x", { repo: "other/repo" });
  const scoped = { kind: "user", label: "user:alice@acme", orgId: "acme", tokenId: "t1", userId: "alice", role: "member", scopes: ["runs:read"] };
  const r = await actorStore.run(scoped, () => call(a, "GET", "/v1/runners"));
  eq(r.status, 200, "scoped GET");
  const rows = r.body.runners as Record<string, unknown>[];
  eq(rows.map((x) => [x.id, x.running]).sort(), [[ID, 1], [`source:${SRC2}`, 1]], "scoped view");
  const all = await list(a);
  eq(all.length, 4, "the owner sees every runner and both unnamed groups");
  eq((await actorStore.run(scoped, () => call(a, "POST", "/v1/runners/report", { body: { runner: ident() } }))).status, 403, "a scoped report is refused");
  eq((await actorStore.run(scoped, () => call(a, "DELETE", `/v1/runners/${ID}`))).status, 403, "a scoped forget is refused");
  a.close();
});

await leg("RN5 forget: refused (409) for a live and a quiet runner, done for a gone one, audited each time; its runs do not come back as unnamed", async () => {
  const a = mk();
  await ingest(a, SRC, "f-1", { done: true });
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC, run_id: "f-1" } })).status, 200, "report");
  const live = await call(a, "DELETE", `/v1/runners/${ID}`);
  eq([live.status, live.body.code, live.body.state], [409, "runner_not_gone", "live"], "live refused");
  sq(a).query("update runners set last_heard_at = ?").run(new Date(Date.now() - 3_600_000).toISOString());
  const quiet = await call(a, "DELETE", `/v1/runners/${ID}`);
  eq([quiet.status, quiet.body.state], [409, "quiet"], "quiet refused");
  sq(a).query("update runners set last_heard_at = ?").run(new Date(Date.now() - 86_400_000 - 1000).toISOString());
  const gone = await call(a, "DELETE", `/v1/runners/${ID}`);
  eq([gone.status, gone.body.forgotten], [200, ID], "gone forgotten");
  eq((await call(a, "DELETE", `/v1/runners/${ID}`)).status, 404, "a repeat finds nothing");
  eq((await list(a)).length, 0, "no row, and f-1 is not shown as an unnamed runner");
  eq((sq(a).query("select result from actions where kind = 'runner.forget' order by id").all() as { result: string }[]).map((x) => x.result), ["refused", "refused", "ok", "not_found"], "audit");
  eq((await call(a, "DELETE", `/v1/runners/source:${SRC}`)).body.code, "unnamed_runner", "an unnamed runner cannot be forgotten");
  a.close();
});

await leg("RN6 guards: browser Origin, non-loopback peer, missing JSON type are refused; a non-loopback bind with no token mounts nothing; with a token the bearer is required", async () => {
  const a = mk();
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident() }, headers: { origin: "http://127.0.0.1:5173" } })).status, 403, "report with Origin");
  eq((await call(a, "GET", "/v1/runners", { peer: "10.0.0.5" })).status, 403, "non-loopback peer");
  eq((await call(a, "GET", "/v1/runners", { headers: { origin: "https://evil.example" } })).status, 403, "cross-site read");
  eq((await call(a, "POST", "/v1/runners/report", { raw: JSON.stringify({ runner: ident() }), headers: { "content-type": "text/plain" } })).status, 403, "not JSON");
  a.close();
  const b = mk({ loopbackOnly: false });
  eq((await call(b, "GET", "/v1/runners")).status, 404, "not mounted without a token off loopback");
  eq((await call(b, "POST", "/v1/runners/report", { body: { runner: ident() } })).status, 404, "report not mounted");
  b.close();
  const c = mk({ loopbackOnly: false, token: "own" });
  eq((await call(c, "GET", "/v1/runners", { peer: "10.0.0.5" })).status, 401, "token required");
  eq((await call(c, "POST", "/v1/runners/report", { tok: "own", peer: "10.0.0.5", headers: { host: "hub.example" }, body: { runner: ident() } })).status, 200, "a remote CLI with the owner token reports");
  c.close();
});

await leg("RN7 input is bounded and cleaned: bad id or kind 400, control characters stripped, name capped at 80, body over 8000 is 413, capacity only for a queue runner", async () => {
  const a = mk();
  const rep = (runner: Record<string, unknown>, extra: Record<string, unknown> = {}) => call(a, "POST", "/v1/runners/report", { body: { runner, ...extra } });
  eq((await rep(ident({ id: "../etc" }))).status, 400, "bad id");
  eq((await rep(ident({ kind: "server" }))).status, 400, "bad kind");
  eq((await rep(ident({ id: `${ID}.queue` }))).status, 400, "suffix must match kind");
  eq((await rep(ident({ capacity: 4 }))).status, 400, "capacity on a cli runner");
  eq((await rep(ident({ id: `${ID}.queue`, kind: "queue", capacity: 1, holding: 2 }))).status, 400, "holding over capacity");
  eq((await rep(ident(), { source: "../x", run_id: "r" })).status, 400, "bad source");
  eq((await call(a, "POST", "/v1/runners/report", { raw: JSON.stringify({ runner: ident(), pad: "x".repeat(9000) }) })).status, 413, "big body");
  eq((await rep(ident({ name: `ev\u0007il\u001b[31m${"n".repeat(200)}`, version: "1.0; rm -rf /" }))).status, 200, "accepted, cleaned");
  const row = (await list(a))[0]!;
  ok(typeof row.name === "string" && !/[\u0000-\u001f]/.test(row.name as string) && (row.name as string).length === 80 && (row.name as string).startsWith("ev il [31m"), `name cleaned: ${JSON.stringify(row.name)}`);
  eq(row.version, null, "an invalid version is dropped");
  a.close();
});

await leg("RN8 version_behind: a runner older than the newest reported version is behind (compared numerically: 11.99 is older than 11.211)", async () => {
  const a = mk();
  for (const [id, v] of [["rn_CCCCCCCCCCCCCCCCCCCCCC", "11.211.2"], ["rn_DDDDDDDDDDDDDDDDDDDDDD", "11.99.0"], ["rn_EEEEEEEEEEEEEEEEEEEEEE", "11.211.2"]] as const) eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident({ id, version: v }) } })).status, 200, id);
  const rows = await list(a);
  eq(rows.map((r) => [r.id, r.version_behind]).sort(), [["rn_CCCCCCCCCCCCCCCCCCCCCC", false], ["rn_DDDDDDDDDDDDDDDDDDDDDD", true], ["rn_EEEEEEEEEEEEEEEEEEEEEE", false]], "behind");
  a.close();
});

await leg("RN9 queue worker: capacity 1 and the item it holds; a run under it (LOKI_RUNNER_KIND=queue) links to the worker row and keeps its capacity", async () => {
  const a = mk(), home = join(T, "home-q");
  const sent: Record<string, unknown>[] = [];
  const f = (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return a.app.fetch(new Request("http://127.0.0.1/v1/runners/report", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: init.body }), { requestIP: () => ({ address: "127.0.0.1" }) }); }) as unknown as typeof fetch;
  let held = 1;
  const stop = RR.startWorkerReports({ env: { HOME: home, LOKI_CONTROL_URL: "http://cp.example" }, holding: () => held, fetchImpl: f, everyMs: 20 });
  ok(stop, "worker reports started");
  await new Promise((r) => setTimeout(r, 60)); held = 0; await new Promise((r) => setTimeout(r, 60)); stop!();
  const ids = new Set(sent.map((s) => (s.runner as { id: string }).id));
  eq(ids.size, 1, "one id"); ok([...ids][0]!.endsWith(".queue"), "queue id");
  eq([sent[0]!.runner && (sent[0]!.runner as { holding: number }).holding, (sent.at(-1)!.runner as { holding: number }).holding], [1, 0], "holding follows the worker");
  await ingest(a, SRC, "q-run");
  const child = RR.startRunReports({ env: { HOME: home, LOKI_CONTROL_URL: "http://cp.example", LOKI_RUNNER_KIND: "queue" }, source: SRC, runId: "q-run", fetchImpl: f, everyMs: 60_000 });
  await new Promise((r) => setTimeout(r, 50)); child!();
  const rows = await list(a);
  eq(rows.map((r) => [r.kind, r.capacity, r.holding, r.running]), [["queue", 1, 0, 1]], "worker row with its run");
  a.close();
});

await leg("RN10 the reporting side: no LOKI_CONTROL_URL sends nothing and writes no id file; with it the id is created once (mode 600), stable, and named by LOKI_RUNNER_NAME; CI=1 is kind ci", async () => {
  const home = join(T, "home-c");
  let calls = 0;
  const f = (async () => { calls++; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
  eq(RR.startRunReports({ env: { HOME: home }, source: SRC, runId: "r", fetchImpl: f }), null, "off without LOKI_CONTROL_URL");
  eq(RR.startWorkerReports({ env: { HOME: home, LOKI_CONTROL_URL: "  " }, holding: () => 0, fetchImpl: f }), null, "blank URL is off");
  await new Promise((r) => setTimeout(r, 20));
  eq([calls, existsSync(join(home, ".loki", "runner-id"))], [0, false], "nothing sent, no file");
  const e = { HOME: home, LOKI_CONTROL_URL: "http://cp.example/", LOKI_RUNNER_NAME: "build\nbox" };
  const i1 = RR.runnerIdentity(e, RR.runnerKind(e)), i2 = RR.runnerIdentity(e, RR.runnerKind(e));
  ok(i1 && i2 && i1.id === i2.id && /^rn_[A-Za-z0-9_-]{22}$/.test(i1.id), `stable id ${i1?.id}`);
  eq([i1!.name, i1!.kind], ["build box", "cli"], "name and kind");
  eq((statSync(join(home, ".loki", "runner-id")).mode & 0o777).toString(8), "600", "mode");
  eq(RR.runnerKind({ CI: "true" }), "ci", "ci"); eq(RR.runnerIdentity({ ...e, CI: "1" }, "ci")!.id, `${i1!.id}.ci`, "ci id");
  eq(Object.keys(i1!).sort(), ["id", "kind", "name", "version"], "nothing else about the machine");
  const anon = RR.runnerIdentity({ HOME: home, LOKI_CONTROL_URL: "http://cp.example/" }, "cli")!;
  eq(anon.name, "unnamed", "no LOKI_RUNNER_NAME: unnamed, never the hostname");
  ok(anon.name !== hostname(), "not the hostname");
});

// ---------- end to end through the real ship hook and a real server ----------
const { EventLog } = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
const { startShip } = await import(join(ROOT, "loki-ts/src/e10ext/ship_hook.ts"));
const e2e = async (name: string, explicit: boolean) => {
  const a = mk(), seen: string[] = [];
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => { seen.push(`${req.method} ${new URL(req.url).pathname}`); return a.app.fetch(req, s); } });
  const url = `http://127.0.0.1:${srv.port}`, home = join(T, `home-${name}`), repo = join(T, `repo-${name}`), run = `rn-e2e-${name}`;
  mkdirSync(join(home, ".loki", "control"), { recursive: true });
  writeFileSync(join(home, ".loki", "control", "instance.json"), JSON.stringify({ pid: process.pid, url }));
  const log = new EventLog(join(repo, ".loki", "runs", run, "events.jsonl"), run);
  log.append("run.started", null, { origin_repo: "acme/api" });
  const env: NodeJS.ProcessEnv = { HOME: home, LOKI_CONTROL_ALLOW_TMP: "1", PATH: process.env.PATH, ...(explicit ? { LOKI_CONTROL_URL: url } : {}) };
  await startShip(repo, log.path, env);
  for (let i = 0; i < 60 && !(seen.includes("POST /v1/ingest") && (!explicit || seen.includes("POST /v1/runners/report"))); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 400));
  const rows = await list(a);
  srv.stop(true);
  return { a, seen, rows, idFile: existsSync(join(home, ".loki", "runner-id")) };
};
await leg("RN11 differential, default local run (no LOKI_CONTROL_URL, a discovered local Control Plane): events ship as before, no runner report, no id file", async () => {
  const r = await e2e("local", false);
  ok(r.seen.includes("POST /v1/ingest"), `the run shipped: ${r.seen.join(", ")}`);
  eq([r.seen.filter((s) => s.includes("/runners")), r.idFile], [[], false], "nothing new sent or written");
  eq(r.rows.map((x) => [x.identity, x.running]), [["none", 1]], "the run shows as the unnamed runner, as an older Loki's would");
  r.a.close();
});
await leg("RN12 end to end with LOKI_CONTROL_URL: the run reports its identity, the runner row holds the run, and no unnamed group remains", async () => {
  const r = await e2e("remote", true);
  ok(r.seen.includes("POST /v1/ingest") && r.seen.includes("POST /v1/runners/report"), `requests: ${r.seen.join(", ")}`);
  ok(r.idFile, "id file created");
  const v = readFileSync(join(ROOT, "VERSION"), "utf8").trim();
  eq(r.rows.map((x) => [x.identity, x.kind, x.version, x.running, x.state]), [["reported", "cli", v, 1, "live"]], "one reported runner with the run");
  r.a.close();
});

// ---------- the queue worker through runQueue (the real `loki queue work --once` loop, a stub runner, a real server) ----------
const queueCmd = await import(join(ROOT, "loki-ts/src/commands/queue.ts"));
const worker = async (name: string, explicit: boolean) => {
  const a = mk({ queue: true }), seen: string[] = [], reports: Record<string, unknown>[] = [];
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req, s) => { const p = new URL(req.url).pathname; seen.push(`${req.method} ${p}`); if (p === "/v1/runners/report") reports.push(JSON.parse(await req.clone().text())); return a.app.fetch(req, s); } });
  const url = `http://127.0.0.1:${srv.port}`, home = join(T, `home-w-${name}`), d = join(T, `co-${name}`);
  mkdirSync(join(home, ".loki", "control"), { recursive: true }); mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".loki", "control", "instance.json"), JSON.stringify({ pid: process.pid, url }));
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", "-C", d, ...args], { env: { PATH: process.env.PATH, HOME: home } });
  const env = { PATH: process.env.PATH, HOME: home, LOKI_QUEUE: "control", LOKI_CONTROL_ALLOW_TMP: "1", ...(explicit ? { LOKI_CONTROL_URL: url } : {}) };
  const q = (args: string[], runner?: unknown) => queueCmd.runQueue(args, { lokiDir: join(d, ".loki"), governor: async () => ({ ok: true, hold: false, reason: "ok" }), out: () => {}, err: () => {}, ...(runner ? { runner } : {}), control: { env, cwd: d, owner: "w" } } as never);
  eq(await q(["add", "#5"]), 0, "add");
  let childKind: string | undefined = "unset", during: Record<string, unknown>[] = [];
  const rc = await q(["work", "--once", "--no-pr"], async (_ref: string, o: { env?: NodeJS.ProcessEnv }) => {
    childKind = o.env?.LOKI_RUNNER_KIND;
    for (let i = 0; i < 40 && !reports.some((r) => (r.runner as { holding?: number }).holding === 1); i++) await new Promise((r) => setTimeout(r, 25));
    during = (await list(a)).filter((r) => r.kind === "queue");
    return { rc: 0, output: "" };
  });
  srv.stop(true);
  return { a, rc, seen, reports, childKind, during, idFile: existsSync(join(home, ".loki", "runner-id")) };
};
await leg("RN13 queue worker end to end with LOKI_CONTROL_URL: it reports capacity 1 holding 1 while it runs an item, and its run gets LOKI_RUNNER_KIND=queue", async () => {
  const w = await worker("remote", true);
  eq(w.rc, 0, "work --once");
  eq(w.childKind, "queue", "child env");
  eq(w.during.map((r) => [r.capacity, r.holding, r.state]), [[1, 1, "live"]], "the worker row while it held the item");
  ok(w.reports.every((r) => (r.runner as { id: string }).id.endsWith(".queue")), "queue id");
  w.a.close();
});
await leg("RN14 differential, queue worker without LOKI_CONTROL_URL (a discovered local Control Plane): it runs the item as before, sends no report, sets no LOKI_RUNNER_KIND, writes no id file", async () => {
  const w = await worker("local", false);
  eq(w.rc, 0, "work --once");
  ok(w.seen.includes("POST /v1/queue/lease"), `the worker used the queue: ${w.seen.join(", ")}`);
  eq([w.childKind, w.seen.filter((s) => s.includes("/runners/report")), w.idFile], [undefined, [], false], "nothing new");
  w.a.close();
});

process.stdout.write(out.join("\n") + "\n");
process.exit(0);
