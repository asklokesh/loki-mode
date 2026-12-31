import "./home-guard.ts";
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
// RELEASE C (2026-12-10, legs written, not run; each leg names its own planted defect beside it): RN11 and RN14 rewritten (a discovered loopback Hub
//   now gets reports), RN2 and RN10 updated (no "older Loki"; a neutral name toward a remote Hub), RN16 to RN25 new. The list helper reads gone rows.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const CP = join(ROOT, "packages/control-plane/src");
// the Hub's own version counts as a candidate newest; 0.0.0 keeps the legs below about what runners report
const hubFile = join(T, "HUB_VERSION"); writeFileSync(hubFile, "0.0.0\n"); process.env.LOKI_VERSION_FILE = hubFile;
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
  if (o.done) ev.push(makeEvent(run, 1, "run.completed", null, { verdict: "NOT_PROVEN" }));
  const r = await call(a, "POST", "/v1/ingest", { body: { source, run_id: run, events: ev } });
  eq(r.status, 200, `ingest ${run}`);
};
// RELEASE C hides gone runners by default (RN20 pins that); the older legs read the whole list, gone rows included, as they did before
const list = async (a: App) => { const r = await call(a, "GET", "/v1/runners?include_gone=1"); eq(r.status, 200, "GET /v1/runners"); return r.body.runners as Record<string, unknown>[]; };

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
  eq(un.map((r) => [r.id, r.name, r.kind, r.running, r.source, r.state]), [[`source:${SRC}`, "no runner identity reported", "unknown", 1, SRC, "live"]], "unnamed group"); // RELEASE C: never "older Loki"
  eq(rows.filter((r) => r.identity === "reported").map((r) => r.running), [1], "the reported runner holds new-1");
  a.close();
});

await leg("RN3 thresholds: live up to 180 s, quiet after, gone at exactly 24 h", async () => {
  const a = mk();
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident() } })).status, 200, "report");
  const heard = (sq(a).query("select last_heard_at t from runners").get() as { t: string }).t, at = (ms: number) => new Date(Date.parse(heard) + ms);
  const st = (ms: number) => (R.listRunners(sq(a), a.db, { now: at(ms), filter: { include_gone: true } }).runners[0] as { state: string }).state;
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
  const scoped = { kind: "user", label: "user:alice@acme", orgId: "acme", tokenId: "t1", userId: "alice", role: "member", scopes: ["runs:read"], repos: null, company: null };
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
  // planted defect: runners are compared with each other only
  writeFileSync(hubFile, "11.300.0\n");
  eq((await list(a)).map((r) => r.version_behind), [true, true, true], "behind the Hub");
  writeFileSync(hubFile, "0.0.0\n");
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
  eq(Object.keys(i1!).sort(), ["id", "kind", "name", "version", "where"], "nothing else about the machine (where: machine, container, pod or ci)");
  const anon = RR.runnerIdentity({ HOME: home, LOKI_CONTROL_URL: "http://cp.example/" }, "cli")!;
  eq(anon.name, `runner-${anon.id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`, "no LOKI_RUNNER_NAME toward a remote Hub: a neutral name from the id, never the hostname"); // RELEASE C lead decision 1
  ok(anon.name !== hostname() && !anon.name.includes("@"), "not the hostname, no user");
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
// RELEASE C (rewritten): a default local run (no LOKI_CONTROL_URL) shipping to a discovered loopback Hub reports its runner, named user@host, so a Hub-form
// or terminal run on this machine is a named, versioned, live runner. Planted defect: ship_hook.ts reports only when shipEnabled(env) (the row reads "none").
await leg("RN11 default local run with a discovered loopback Hub: events ship, the runner reports with a user@host name, the id file is made once, the run is on that row", async () => {
  const r = await e2e("local", false);
  ok(r.seen.includes("POST /v1/ingest"), `the run shipped: ${r.seen.join(", ")}`);
  ok(r.seen.includes("POST /v1/runners/report") && r.idFile, `reported and the id file written: ${r.seen.join(", ")}`);
  eq(r.rows.map((x) => [x.identity, x.running]), [["reported", 1]], "one reported runner holds the run");
  ok(/^[^@\s]+@[^@\s.]+$/.test(String(r.rows[0]?.name)), `user@host name: ${String(r.rows[0]?.name)}`);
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
// RELEASE C (rewritten): a queue worker with no LOKI_CONTROL_URL and a discovered loopback Hub reports itself and marks its run's kind, like an
// operator-named one. Planted defect: queue.ts drops the discovered URL (runnerReportsOn(o.env) only): the row is missing and the child kind unset.
await leg("RN14 queue worker without LOKI_CONTROL_URL, discovered loopback Hub: it runs the item, reports itself, sets LOKI_RUNNER_KIND=queue and writes the id file", async () => {
  const w = await worker("local", false);
  eq(w.rc, 0, "work --once");
  ok(w.seen.includes("POST /v1/queue/lease"), `the worker used the queue: ${w.seen.join(", ")}`);
  eq([w.childKind, w.seen.some((s) => s.includes("/runners/report")), w.idFile], ["queue", true, true], "reports like an operator-named worker");
  w.a.close();
});

// ---- RELEASE C runner identity (legs written 2026-12-10, not run: the founder deferred suites to the final pass). Each names its planted defect.
const ingestStarted = async (a: App, source: string, run: string, sd: Record<string, unknown>, o: { done?: boolean; ts?: string } = {}) => {
  const ev = [makeEvent(run, 0, "run.started", null, { origin_repo: "acme/api", ...sd })]; if (o.ts) (ev[0] as { ts: string }).ts = o.ts;
  if (o.done) ev.push(makeEvent(run, 1, "run.completed", null, { verdict: "NOT_PROVEN" }));
  eq((await call(a, "POST", "/v1/ingest", { body: { source, run_id: run, events: ev } })).status, 200, `ingest ${run}`);
};
const RID = "rn_CCCCCCCCCCCCCCCCCCCCCC", LID = "rn_DDDDDDDDDDDDDDDDDDDDDD";
// Defect: runner_report.ts runnerName returns user@host whatever the URL (drop the readable check): the remote name reads user@host.
await leg("RN16 a remote Control Plane (LOKI_CONTROL_URL not loopback) gets a neutral name from the id, never user or host; LOKI_RUNNER_NAME still wins; a loopback one gets user@host", async () => {
  const home = join(T, "home-rn16"); mkdirSync(home, { recursive: true });
  const rem = RR.runnerIdentity({ HOME: home, LOKI_CONTROL_URL: "http://10.1.2.3:47821" }, "cli")!, loc = RR.runnerIdentity({ HOME: home, LOKI_CONTROL_URL: "http://127.0.0.1:47821" }, "cli")!;
  eq([rem.name.startsWith("runner-"), rem.name.includes("@"), RR.runnerIdentity({ HOME: home, LOKI_CONTROL_URL: "http://10.1.2.3:47821", LOKI_RUNNER_NAME: "build box" }, "cli")!.name], [true, false, "build box"], "remote names");
  ok(/^[^@\s]+@[^@\s.]+$/.test(loc.name), `loopback name ${loc.name}`);
});
// Defect: runners.ts listRunners skips the runs.runner_id branch (the run falls into the "no runner identity reported" group).
await leg("RN17 a run that reached the Hub with no live report (watcher or backfill) is attributed to the runner its run.started recorded; no unattributed group remains", async () => {
  const a = mk();
  await ingestStarted(a, SRC, "rec-1", { runner: { id: RID, name: "pod-7", kind: "queue", where: "pod", pool: "workers", version: "11.218.0" }, actor: "ana", started_by: "queue:q_9" });
  const rows = await list(a);
  eq(rows.map((r) => [r.id, r.name, r.identity, r.where, r.pool, r.version, r.running, r.repos]), [[RID, "pod-7", "recorded", "pod", "workers", "11.218.0", 1, ["acme/api"]]], "recorded row");
  a.close();
});
// Defect: runners.ts drops the local_repos fallback (the run reads the "no runner identity reported" group).
await leg("RN18 a run with no identity whose source is a checkout on this Hub's machine lists under the machine's own runner, identity local, without writing an id file", async () => {
  const a = mk(); await ingestStarted(a, SRC2, "loc-1", {});
  sq(a).query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run(SRC2, "/x/api", "api", new Date().toISOString());
  process.env.LOKI_RUNNER_ID = LID;
  try { eq((await list(a)).map((r) => [r.id, r.identity, r.running]), [[LID, "local", 1]], "local row"); } finally { delete process.env.LOKI_RUNNER_ID; }
  a.close();
});
// Defect: runners.ts counts running work on a gone row (the old group reads running 1).
await leg("RN19 a gone group never counts running work (a run killed without run.completed stays open forever)", async () => {
  const a = mk(); await ingestStarted(a, SRC, "old-open", {}, { ts: "2026-01-01T00:00:00.000Z" });
  eq((await list(a)).map((r) => [r.state, r.running]), [["gone", 0]], "gone, not running");
  a.close();
});
// Defects: runners.ts ignores the pool field on report (the pool filter reads []); shows gone rows by default (hidden_gone 0 and the gone row listed).
await leg("RN20 pools, filters and hidden gone: two runners of one pool are two rows that ?pool= returns; ?state=live leaves out a quiet one; the default hides gone rows and counts them", async () => {
  const a = mk(), B = "rn_BBBBBBBBBBBBBBBBBBBBBB", G = "rn_GGGGGGGGGGGGGGGGGGGGGG", now = Date.now();
  for (const [id, at] of [[ID, now], [B, now - 10 * 60_000], [G, now - 2 * 86_400_000]] as const) eq(R.report(sq(a) as never, a.db as never, { runner: ident({ id, pool: "p" }) }, { now: new Date(at) }).status, 200, `report ${id}`);
  const q = async (qs: string) => (await call(a, "GET", `/v1/runners${qs}`)).body;
  eq(((await q("?pool=p&include_gone=1")).runners as Record<string, unknown>[]).map((r) => r.id).sort(), [B, G, ID].sort(), "pool filter");
  eq(((await q("?state=live")).runners as Record<string, unknown>[]).map((r) => r.id), [ID], "live only");
  const d = await q(""); eq([(d.runners as Record<string, unknown>[]).map((r) => r.id).sort(), d.hidden_gone], [[B, ID].sort(), 1], "gone hidden and counted");
  a.close();
});
// Defect: runner_report.ts sends kind "pod" for a pod (KINDS refuses it: 400).
await leg("RN21 the wire contract holds for an older Hub: a report with where and pool is accepted, kind stays cli, queue or ci, and an unknown where is ignored", async () => {
  const a = mk(), home = join(T, "home-rn21"); mkdirSync(home, { recursive: true });
  const id = RR.runnerIdentity({ HOME: home, KUBERNETES_SERVICE_HOST: "x", HOSTNAME: "web-0", LOKI_RUNNER_POOL: "web" }, "cli")!;
  eq([id.kind, id.where, id.pool], ["cli", "pod", "web"], "identity");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: id } })).status, 200, "accepted");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: { ...ident({ id: "rn_HHHHHHHHHHHHHHHHHHHHHH" }), where: "moon" } } })).status, 200, "unknown where ignored, not refused");
  eq((await list(a)).filter((r) => r.id === "rn_HHHHHHHHHHHHHHHHHHHHHH").map((r) => r.where), [null], "where not stored");
  a.close();
});
// Defect: runner_report.ts passes LOKI_RUNNER_ID through raw (the id fails ID_RE and the report is refused).
await leg("RN22 LOKI_RUNNER_ID: any stable string is hashed into a valid rn_ id, the same on every run; a valid rn_ id is used as is; no id file is written", async () => {
  const home = join(T, "home-rn22"); mkdirSync(home, { recursive: true });
  const a1 = RR.runnerBaseId({ HOME: home, LOKI_RUNNER_ID: "web-7" }), a2 = RR.runnerBaseId({ HOME: home, LOKI_RUNNER_ID: "web-7" });
  eq([a1 === a2, R.ID_RE.test(a1), RR.runnerBaseId({ HOME: home, LOKI_RUNNER_ID: ID }), existsSync(join(home, ".loki", "runner-id"))], [true, true, ID, false], "override");
});
// Defects: runs.ts runFilterSql drops the claim and local branches (the runner filter misses a claimed run); work.ts ignores actor (all runs).
await leg("RN23 the work and run lists filter by runner (recorded or claimed) and by person; a run row carries its runner, actor and started_by", async () => {
  const a = mk();
  await ingestStarted(a, SRC, "rec-2", { runner: { id: RID, name: "pod-7", where: "pod", version: "11.218.0" }, actor: "ana", started_by: "hub:service:loki-hub" });
  await ingestStarted(a, SRC2, "other", { actor: "bo" });
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC2, run_id: "other" } })).status, 200, "claim");
  const ids = async (qs: string) => ((await call(a, "GET", `/v1/work?bucket=all&${qs}`)).body.work as { latest: { run_id: string } }[]).map((w) => w.latest.run_id).sort();
  eq([await ids(`runner=${RID}`), await ids(`runner=${ID}`), await ids("actor=ana")], [["rec-2"], ["other"], ["rec-2"]], "filters");
  const row = ((await call(a, "GET", "/v1/runs?runner=" + RID)).body.runs as Record<string, unknown>[])[0]!;
  eq([row.runner, row.actor, row.started_by], [{ id: RID, name: "pod-7", where: "pod", pool: null, version: "11.218.0" }, "ana", "hub:service:loki-hub"], "run row");
  a.close();
});
// Defect: spawn.ts hubEnv drops LOKI_STARTED_BY (the child env has none); runner_report.ts startedBy accepts any text (a made-up value reads as given).
await leg("RN24 a Hub start names who started the run: the child env carries LOKI_STARTED_BY=hub:service:loki-hub and run.started records it; anything else reads cli", async () => {
  const { hubEnv } = await import(join(CP, "server/spawn.ts"));
  eq([hubEnv("http://127.0.0.1:47821/v1/start").LOKI_STARTED_BY, hubEnv("http://hub.example/v1/start").LOKI_STARTED_BY], ["hub:service:loki-hub", "hub:service:loki-hub"], "child env");
  eq([RR.startedBy({ LOKI_STARTED_BY: "hub:service:loki-hub" }), RR.startedBy({ LOKI_STARTED_BY: "queue:q_1" }), RR.startedBy({ LOKI_STARTED_BY: "evil" }), RR.startedBy({})], ["hub:service:loki-hub", "queue:q_1", "cli", "cli"], "recorded");
});
// Defects: fleet.ts counts every registry entry again (Projects reads 3); running reads the registered pid alone (Running reads 1 with no run.pid).
await leg("RN25 the machine's project count skips folders that are gone or temporary, and running needs a live run.pid in the folder, not a recycled pid", async () => {
  const F = await import(join(CP, "server/routes/fleet.ts")), reg = join(T, "reg-rn25.json");
  const real = join(T, "real-proj"), scratch = join(T, "tmp-proj");
  for (const path of [real, scratch]) mkdirSync(path, { recursive: true });
  // Roots written into the registry cannot override the OS temp guard. Model a distinct scratch root only in this call.
  writeFileSync(reg, JSON.stringify({ tmpRoots: [scratch], projects: { a: { path: scratch, pid: process.pid }, b: { path: join(T, "gone"), pid: process.pid }, c: { path: real, pid: process.pid, status: "running" } } }));
  eq(F.fleetEntries(reg).skipped, 3, "the entire fixture is under the OS temp root");
  const f = F.fleetSummary(true, { file: reg, tmpRoots: [scratch] });
  eq([f.total_runs, f.running_runs, f.skipped_folders], [1, 0, 2], "counts");
});

// RELEASE C privacy (written, not run). run.started is sealed and travels unchanged to any Hub (live ship, watcher, backfill), so the name recorded there
// is never user@host: LOKI_RUNNER_NAME, else runner-<6 chars of the id>; only the unsigned live report to a loopback Hub carries user@host.
// Defect: runner_report.ts recordedRunner drops the neutral flag (the recorded name reads user@host).
await leg("RN26 the signed run.started never records user@host: neutral without a Hub, with a loopback Hub and with a remote one; LOKI_RUNNER_NAME is kept; the live loopback report stays readable", async () => {
  const home = join(T, "home-rn26"); mkdirSync(home, { recursive: true });
  const names = [{}, { LOKI_CONTROL_URL: "http://127.0.0.1:47821" }, { LOKI_CONTROL_URL: "http://10.1.2.3:47821" }].map((e) => RR.recordedRunner({ HOME: home, ...e }).runner!.name);
  const id = RR.recordedRunner({ HOME: home }).runner!.id, neutral = `runner-${id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`;
  eq([...names, RR.recordedRunner({ HOME: home, LOKI_RUNNER_NAME: "build box" }).runner!.name], [neutral, neutral, neutral, "build box"], "recorded names");
  ok(/^[^@\s]+@[^@\s.]+$/.test(RR.runnerIdentity({ HOME: home }, "cli", {}, () => "1.0.0", "http://127.0.0.1:47821")!.name), "the live loopback report keeps user@host");
});

// HUB FILTERS R2 (written 2026-12-10, not run): every list the Hub shows filters by repository, runner, person, model and date on the server, with the run
// list's own rule (runs.ts runFilterSql): /v1/stats, /v1/stats/outcomes, /v1/changes, and /v1/audit (actor, kind or a kind group
// ending in ".", since, until; a bad date is 400). Defects: runs.ts runKeysMatching returns null (stats reads 2 for the runner); changes.ts drops
// changeRunsMatch (changes for ana reads chR,chS); audit.ts compares a "runner." group exactly (the group reads 0).
await leg("R2 filters: stats, outcomes, changes and the audit log filter by runner, person, model and repository on the server", async () => {
  const a = mk();
  await ingestStarted(a, SRC, "fr", { runner: { id: RID, name: "pod-7" }, actor: "ana", model: "sonnet", change_id: "chR" }, { done: true });
  await ingestStarted(a, SRC2, "fs", { actor: "bo", model: "haiku", change_id: "chS" }, { done: true });
  const g = async (p: string) => (await call(a, "GET", p)).body;
  const total = async (p: string) => (await g(p)).runs_total;
  eq([await total("/v1/stats"), await total(`/v1/stats?runner=${RID}`), await total("/v1/stats?actor=bo"), await total("/v1/stats?repo=ACME/API"), await total("/v1/stats?model=opus")], [2, 1, 1, 2, 0], "stats");
  eq((await g("/v1/stats/outcomes?actor=ana")).runs_finished, 1, "outcomes");
  const ch = async (q: string) => ((await g("/v1/changes" + q)).changes as { change_id: string }[]).map((x) => x.change_id).sort().join(",");
  eq([await ch(""), await ch("?actor=ana"), await ch(`?runner=${RID}`), await ch("?model=haiku")], ["chR,chS", "chR", "chR", "chS"], "changes");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident({ id: "rn_EEEEEEEEEEEEEEEEEEEEEE" }) } })).status, 200, "an audited action");
  const au = async (q: string) => { const b = await g("/v1/audit" + q); return b.actions ? (b.actions as unknown[]).length : String(b.error); };
  eq([await au("?kind=runner."), await au("?kind=runner.seen"), await au("?actor=nobody"), await au("?since=2099-01-01"), await au("?since=bad")], [1, 1, 0, 0, "since and until must be ISO dates"], "audit");
  a.close();
});

await leg("RN-S8 the list says how many runners are live, quiet and gone whatever the state filter or the hidden gone rows, and each runner names the work running on it now", async () => {
  const a = mk();
  await ingest(a, SRC, "run-s8");
  eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident(), source: SRC, run_id: "run-s8" } })).status, 200, "report live");
  for (const [id, ago] of [["rn_BBBBBBBBBBBBBBBBBBBBBB", 3600_000], ["rn_CCCCCCCCCCCCCCCCCCCCCC", 3 * 24 * 3600_000]] as const) {
    eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident({ id, name: id.slice(3, 5) }) } })).status, 200, `report ${id}`);
    sq(a).query("update runners set last_heard_at = ? where id = ?").run(new Date(Date.now() - ago).toISOString(), id);
  }
  const all = (await call(a, "GET", "/v1/runners")).body, onlyLive = (await call(a, "GET", "/v1/runners?state=live")).body;
  eq([all.counts, onlyLive.counts, (all.runners as unknown[]).length, all.hidden_gone, (onlyLive.runners as unknown[]).length], [{ live: 1, quiet: 1, gone: 1 }, { live: 1, quiet: 1, gone: 1 }, 2, 1, 1], "counts hold under the filter and the hidden rows");
  const live = (all.runners as { id: string; running: number; work_now: { run_id: string; source_id: string }[] }[]).find((r) => r.id === ID)!;
  eq([live.running, live.work_now.map((w) => w.run_id), live.work_now[0]?.source_id], [1, ["run-s8"], SRC], "work now");
  const quiet = (all.runners as { id: string; work_now: unknown[] }[]).find((r) => r.id === "rn_BBBBBBBBBBBBBBBBBBBBBB")!;
  eq(quiet.work_now, [], "a runner with none running says none");
  a.close();
});

await leg("RN-W a runner that says it waits for a sign-in: the row and one audit row; only the fixed word counts; a run report under a worker changes nothing; a gone runner waits for nothing", async () => {
  const a = mk(), wid = `${ID}.queue`;
  const rep = async (extra: Record<string, unknown>, more: Record<string, unknown> = { capacity: 1, holding: 0 }) => eq((await call(a, "POST", "/v1/runners/report", { body: { runner: ident({ id: wid, kind: "queue", ...more, ...extra }) } })).status, 200, "report");
  const n = () => (sq(a).query("select count(*) n from actions where kind = 'runner.waits'").get() as { n: number }).n;
  const waits = async () => (await list(a))[0]!.waits;
  await rep({ waits: "<script>" });
  eq([await waits(), n()], [null, 0], "another word is as if absent");
  await rep({ waits: "sign_in" }); await rep({ waits: "sign_in" });
  eq([await waits(), n()], ["sign_in", 1], "one row for one change");
  ok(typeof (await list(a))[0]!.waits_since === "string", "waits_since");
  await rep({}, {});
  eq([await waits(), n()], ["sign_in", 1], "a run under the worker keeps it");
  await rep({});
  eq([await waits(), n()], [null, 2], "signed in again");
  await rep({ waits: "sign_in" });
  const quiet = new Date(Date.now() - R.LIVE_MS - 1000).toISOString();
  sq(a).query("update runners set last_heard_at = ?").run(quiet);
  await rep({}, {});
  const stale = (await list(a))[0]!;
  eq([stale.last_heard_at, stale.state, stale.capacity, stale.holding, stale.waits],
    [quiet, "quiet", null, null, null], "a child report cannot refresh stale queue capacity");
  await rep({});
  const fresh = (await list(a))[0]!;
  eq([fresh.state, fresh.capacity, fresh.holding], ["live", 1, 0], "the worker's complete sample restores capacity");
  sq(a).query("update runners set last_heard_at = ?").run(new Date(Date.now() - R.GONE_MS - 1000).toISOString());
  eq(await waits(), null, "gone");
  a.close();
});

// Last on purpose: the far-future clock moves the module's ten-minute prune mark.
await leg("RN27 gone pods are forgotten by themselves: not a machine, a quiet pod or a gone pod with a trusted or revoked key; a full store of gone pods takes a new runner, a full store of live ones answers 429", async () => {
  const a = mk(), rid = (c: string) => `rn_${c.repeat(22)}`, ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const gone = ago(R.GONE_MS + 1000), quiet = ago(3_600_000);
  const add = (id: string, where: string, heard: string, key: string | null = null) => sq(a).query("insert into runners (org_id, id, name, kind, where_kind, key_state, first_seen, last_heard_at) values ('', ?, 'p', 'cli', ?, ?, ?, ?)").run(id, where, key, heard, heard);
  await ingest(a, SRC, "p-1", { done: true });
  add(rid("P"), "pod", gone); add(rid("M"), "machine", gone); add(rid("Q"), "pod", quiet); add(rid("T"), "pod", gone, "trusted"); add(rid("V"), "container", gone, "revoked"); add(rid("C"), "ci", gone, "claimed");
  sq(a).query("insert into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values ('', ?, 'p-1', ?, ?)").run(SRC, rid("P"), gone);
  eq(R.forgetGone(sq(a), a.db, new Date()), 2, "the gone pod and the gone CI runner");
  eq((await list(a)).map((r) => r.id).sort(), [rid("M"), rid("Q"), rid("T"), rid("V")], "kept; p-1 does not come back as unnamed");
  eq((sq(a).query("select target, result from actions where kind = 'runner.forget'").all() as unknown[]), [{ target: "gone", result: "ok" }], "one audit row for the pass");
  eq(R.forgetGone(sq(a), a.db, new Date()), 0, "nothing left");
  eq((sq(a).query("select count(*) n from actions where kind = 'runner.forget'").get() as { n: number }).n, 1, "no row when none is deleted");
  add(rid("D"), "pod", gone);
  eq(R.report(sq(a), a.db, { runner: ident() }, { now: new Date(Date.now() + 11 * 60_000) }).status, 200, "a report runs the pass");
  eq(sq(a).query("select 1 x from runners where id = ?").get(rid("D")), null, "forgotten on a report");
  sq(a).query("insert into runners (org_id, id, name, kind, where_kind, first_seen, last_heard_at) values ('acme', ?, 'p', 'cli', 'pod', ?, ?)").run(rid("E"), gone, gone);
  R.report(sq(a), a.db, { runner: ident() }, { now: new Date(Date.now() + 11 * 60_000), orgId: "acme" });
  eq(sq(a).query("select 1 x from runners where id = ?").get(rid("E")), null, "the pass of one organisation does not use up the turn of another");
  const fill = (where: string, heard: string) => sq(a).query("with recursive s(i) as (select 1 union all select i + 1 from s where i < ?) insert into runners (org_id, id, name, kind, where_kind, first_seen, last_heard_at) select '', 'f' || i, 'f', 'cli', ?, ?, ? from s").run(R.MAX_RUNNERS, where, heard, heard);
  fill("pod", gone);
  eq(R.report(sq(a), a.db, { runner: ident({ id: rid("N") }) }).status, 200, "a full store of gone pods takes a new runner");
  fill("pod", new Date().toISOString());
  const no = R.report(sq(a), a.db, { runner: ident({ id: rid("Z") }) });
  eq([no.status, no.body.code], [429, "runner_limit"], "a full store of live runners");
  a.close();
});

process.stdout.write(out.join("\n") + "\n");
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(0);
