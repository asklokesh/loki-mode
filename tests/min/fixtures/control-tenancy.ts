// Driver for tests/min/control-ui.sh: Control Plane tenancy (lane A4, LOKI_TENANCY=1). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-ui.ts drives the dashboard's view logic and Start route; no fixture owns the Control Plane's auth, organisations or tokens.
// Everything runs in-process on SQLite files under the temp directory given as argv[3]; no server is bound, no run is started, nothing is spawned
// (the one per-run write route used, stop, refuses before its handler because no repository is registered).
// Usage: bun control-tenancy.ts <repo root> <temp dir>
//
// Planted defects used to prove these legs can fail (run 2026-12-08, each applied to one file after commit 1054cc8b3 and restored with git checkout;
// every one turned at least one leg red; files are packages/control-plane/src/ unless named):
//   P1 auth.ts tenancyGuard: skip runInOrg; P2 app.ts: listRuns without repos; P3 auth.ts: skip the scope check; P4 db/tenancy.ts resolveToken:
//   ignore revoked_at; P5 resolveToken: ignore expires_at; P6 resolveToken: compare the hash with ===; P7 auth.ts: 401 body echoes the token;
//   P8 auth.ts: an undeclared route passes for a scoped token; P9 auth.ts ingestRefusal: always null; P10 app.ts: tenancyGuard with the switch
//   off; P11 audit.ts: actor ignores actorLabel; P12 resolveToken: a missing membership reads as member; P13 auth.ts runOfPath: no source:run
//   form; P14 routes/workspace.ts: read the store with the switch off; P15 runs.ts: an empty repos list matches every run; P16 auth.ts: refuse
//   an lkt_ token when no token exists; P17 db/tenancy.ts listTokens: include the hash; P18 autonomy/loki cmd_enterprise: ignore LOKI_TENANCY
//   (the control-ui.sh CLI leg fails).
// After the review hardening (P1 to P17 rerun on 2f92da0d7, all red again; P10 and P14 re-targeted at the new text): P19 auth.ts ingestRefusal:
//   allow a source discovered on this machine; P20: allow a source holding another organisation's run; P21 app.ts: drop the answer audit hook;
//   P22 routes/workspace.ts: no fallback when the store cannot be read; P23: a store write error fails the save; P24 auth.ts: artifact route
//   back to runs:read.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const auth = await import(join(CP, "server/auth.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const { openDb } = await import(join(CP, "db/migrate.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const { Database } = await import("bun:sqlite");
const { drizzle } = await import("drizzle-orm/bun-sqlite");
const { migrate } = await import("drizzle-orm/bun-sqlite/migrator");

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

// Everything the code under test writes to the console is captured, so the secrecy legs can search it; results print at the end.
const captured: string[] = [];
const realOut = process.stdout.write.bind(process.stdout);
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, (...a: unknown[]) => void>)[k] = (...a: unknown[]) => { captured.push(a.map(String).join(" ")); };
process.stdout.write = ((s: string | Uint8Array) => { captured.push(String(s)); return true; }) as typeof process.stdout.write;
process.stderr.write = ((s: string | Uint8Array) => { captured.push(String(s)); return true; }) as typeof process.stderr.write;

const OWNER = "owner-test-token-a4";
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) }; // a loopback socket peer, as Bun.serve gives one
const bodies: string[] = [];
let n = 0;
const mk = (o: { token?: string; tenancy?: boolean; loopbackOnly?: boolean } = {}) => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: o.loopbackOnly ?? true, token: o.token, tenancy: o.tenancy });
};
type App = ReturnType<typeof mk>;
const call = async (t: App, method: string, path: string, o: { tok?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1" };
  if (o.tok !== undefined) headers.authorization = `Bearer ${o.tok}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), LOOP);
  const text = await r.text(); bodies.push(text);
  let json: unknown = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json: json as Record<string, unknown> };
};
const ev = (run: string, seq: number, type: string, data: Record<string, unknown>) => ({ v: 1, seq, ts: "2026-12-01T00:00:00.000Z", run, type, stage: null, data });
const started = (run: string, repo?: string) => ev(run, 0, "run.started", { provider: "claude", model: "haiku", task_source: "text", ...(repo ? { origin_repo: repo } : {}) });
/** Three runs: one of acme/api, one of beta/web, one with no origin repository. Ingested as the owner. */
const seed = async (t: App, tok?: string) => {
  for (const [s, r, repo] of [["srcA", "ra1", "acme/api"], ["srcB", "rb1", "beta/web"], ["srcN", "rn1", undefined]] as const) {
    const x = await call(t, "POST", "/v1/ingest", { tok, body: { source: s, run_id: r, events: [started(r, repo), ev(r, 1, "stage.started", { })] } });
    ok(x.status === 200, `seed ingest ${r}: ${x.status} ${x.text}`);
  }
};
/** acme (acme/api; alice member, vic viewer, ada admin) and beta (beta/web; bob admin), with one token each and a service token. */
const tenants = (db: App["db"]) => {
  ten.createOrg(db, { id: "acme", name: "Acme" }); ten.createOrg(db, { id: "beta", name: "Beta" });
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(db, { orgId: "beta", repos: ["beta/web"] });
  for (const u of ["alice", "vic", "ada", "bob"]) ten.createUser(db, { id: u });
  ten.setMembership(db, { orgId: "acme", userId: "alice", role: "member" }); ten.setMembership(db, { orgId: "acme", userId: "vic", role: "viewer" });
  ten.setMembership(db, { orgId: "acme", userId: "ada", role: "admin" }); ten.setMembership(db, { orgId: "beta", userId: "bob", role: "admin" });
  return {
    alice: ten.createToken(db, { orgId: "acme", name: "alice-laptop", userId: "alice" }),
    vic: ten.createToken(db, { orgId: "acme", name: "vic-ro", userId: "vic" }),
    ada: ten.createToken(db, { orgId: "acme", name: "ada-admin", userId: "ada" }),
    bob: ten.createToken(db, { orgId: "beta", name: "bob-admin", userId: "bob" }),
    svc: ten.createToken(db, { orgId: "acme", name: "shipper", role: "member", scopes: ["ingest"] }),
  };
};

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Switch off, and switch on with nothing created: every route that existed in 11.208.0 answers the same (status and body).
const MATRIX: [string, string, unknown?][] = [
  ["GET", "/health"], ["GET", "/ready"], ["GET", "/v1/runs"], ["GET", "/v1/runs?repo=acme/api"], ["GET", "/v1/runs/srcA/ra1"], ["GET", "/v1/runs/srcA:ra1"],
  ["GET", "/v1/runs/srcB/rb1/events"], ["GET", "/v1/runs/nope/nope"], ["GET", "/v1/audit"], ["GET", "/v1/workspace"], ["GET", "/v1/cost/repos"],
  ["GET", "/v1/fleet/summary"], ["GET", "/v1/nope"], ["POST", "/v1/runs/srcA/ra1/answer", { answer: "x" }], ["POST", "/v1/runs/srcA/ra1/stop", {}],
  ["POST", "/v1/ingest", { source: "srcA", run_id: "ra1", events: [started("ra1", "acme/api")] }], ["DELETE", "/v1/runs/srcN/rn1", {}],
  ["GET", "/api/status"], ["GET", "/api/v2/runs"],
];
const sweep = async (t: App, headers: (string | undefined)[]) => {
  const res: string[] = [];
  for (const h of headers) for (const [m, p, b] of MATRIX) { const r = await call(t, m, p, { tok: h, body: b }); res.push(`${h ?? "-"} ${m} ${p} ${r.status} ${r.text.replace(/"(pid|install_path|ts|received_at|generated_at|now|elapsed_s|uptime_seconds)":("[^"]*"|[\d.]+)/g, "")}`); }
  return res;
};
const diff = (a: string[], b: string[]) => a.map((x, i) => (x === b[i] ? null : `${x.slice(0, 160)}  <>  ${b[i]?.slice(0, 160)}`)).filter(Boolean);
await leg("switch off (with a token set): every 11.208.0 route answers the same with or without tenancy data in the store, and a valid scoped token is a 401", async () => {
  const off = mk({ token: OWNER }), offData = mk({ token: OWNER });
  await seed(off, OWNER); await seed(offData, OWNER);
  const tk = tenants(offData.db);
  const H = [undefined, OWNER, "wrong", "lkt_000000000000_" + "a".repeat(43)];
  const d = diff(await sweep(off, H), await sweep(offData, H));
  eq(d, [], "off vs off-with-tenancy-data");
  eq((await call(offData, "GET", "/v1/runs", { tok: tk.alice.token })).status, 401, "valid scoped token with the switch off");
  eq((await call(offData, "GET", "/v1/whoami", { tok: OWNER })).status, 404, "tenancy routes are not mounted");
  const actors = offData.db.$client.query("select distinct actor from actions").all().map((r: { actor: string }) => r.actor);
  eq(actors, ["local"], "audit actor with the switch off");
  off.close(); offData.close();
});
await leg("switch on with no organisation, user or token: every 11.208.0 route answers as with the switch off (token set and tokenless)", async () => {
  for (const token of [OWNER, undefined]) {
    const off = mk({ token }), on = mk({ token, tenancy: true });
    await seed(off, token); await seed(on, token);
    const H = [undefined, OWNER, "wrong", "lkt_000000000000_" + "a".repeat(43)];
    eq(diff(await sweep(off, H), await sweep(on, H)), [], `on-empty vs off (token ${token ? "set" : "unset"})`);
    off.close(); on.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
const t = mk({ token: OWNER, tenancy: true });
await seed(t, OWNER);
const tk = tenants(t.db);
const secrets = () => Object.values(tk).flatMap((x) => [x.token, x.token.slice(17)]); // the secret follows lkt_<12 hex id>_ and may hold an underscore
const hashes = () => t.db.$client.query("select secret_sha256 h from api_tokens").all().map((r: { h: string }) => r.h);

await leg("threat: a token of one organisation cannot read or write another organisation's runs (list, detail, events, stream, answer, ingest)", async () => {
  const list = await call(t, "GET", "/v1/runs", { tok: tk.alice.token });
  eq(list.status, 200, "list status");
  eq((list.json.runs as { run_id: string }[]).map((r) => r.run_id), ["ra1"], "acme sees only its run");
  eq(list.json.total, 1, "total");
  eq(((await call(t, "GET", "/v1/runs", { tok: tk.bob.token })).json.runs as { run_id: string }[]).map((r) => r.run_id), ["rb1"], "beta sees only its run");
  eq(((await call(t, "GET", "/v1/runs?repo=beta/web", { tok: tk.alice.token })).json.runs as unknown[]).length, 0, "a repo filter cannot widen the list");
  ten.createOrg(t.db, { id: "gamma" }); ten.addProjectRepos(t.db, { orgId: "gamma", repos: [] }); ten.createUser(t.db, { id: "gus" }); ten.setMembership(t.db, { orgId: "gamma", userId: "gus", role: "viewer" });
  const gus = ten.createToken(t.db, { orgId: "gamma", name: "gus", userId: "gus" });
  eq([(await call(t, "GET", "/v1/runs", { tok: gus.token })).json.total], [0], "an organisation with no repositories sees no runs");
  for (const p of ["/v1/runs/srcB/rb1", "/v1/runs/srcB:rb1", "/v1/runs/srcB/rb1/events", "/v1/runs/srcB/rb1/stream", "/v1/runs/srcN/rn1"]) {
    const r = await call(t, "GET", p, { tok: tk.alice.token });
    eq([r.status, r.json?.code], [404, "run_not_found"], `GET ${p}`);
  }
  eq((await call(t, "GET", "/v1/runs/srcA/ra1", { tok: tk.alice.token })).status, 200, "own run detail");
  eq((await call(t, "GET", "/v1/runs/srcA/ra1/events", { tok: tk.vic.token })).status, 200, "own run events");
  eq((await call(t, "POST", "/v1/runs/srcB/rb1/answer", { tok: tk.alice.token, body: { answer: "x" } })).status, 404, "answer another org's run");
  const before = t.db.$client.query("select count(*) n from events").get().n;
  const hijack = await call(t, "POST", "/v1/ingest", { tok: tk.alice.token, body: { source: "srcB", run_id: "rb1", events: [ev("rb1", 7, "stage.started", {})] } });
  eq([hijack.status, hijack.json.code], [403, "org_mismatch"], "append to another org's run");
  const claim = await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcX", run_id: "rx1", events: [started("rx1", "beta/web")] } });
  eq([claim.status, claim.json.code], [403, "org_mismatch"], "a new run claiming another org's repository");
  const blind = await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcX", run_id: "rx2", events: [ev("rx2", 1, "stage.started", {})] } });
  eq(blind.status, 403, "a new run with no run.started");
  eq(t.db.$client.query("select count(*) n from events").get().n, before, "no event stored by a refused ingest");
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcA2", run_id: "ra2", events: [started("ra2", "acme/api")] } })).status, 200, "own org ingest (a source no one shipped to)");
});
await leg("threat: a scoped token cannot ship into a source of this machine or one holding another organisation's runs (the source maps to a checkout)", async () => {
  mkdirSync(join(T, "beta-checkout", ".loki", "runs", "rX"), { recursive: true });
  t.db.insert(schema.localRepos).values({ sourceId: "srcL", realpath: join(T, "beta-checkout"), name: "web", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const before = t.db.$client.query("select count(*) n from events").get().n;
  const local = await call(t, "POST", "/v1/ingest", { tok: tk.alice.token, body: { source: "srcL", run_id: "rX", events: [started("rX", "acme/api")] } });
  eq([local.status, local.json.code], [403, "org_mismatch"], "a source discovered on this machine");
  const mixed = await call(t, "POST", "/v1/ingest", { tok: tk.alice.token, body: { source: "srcB", run_id: "rX2", events: [started("rX2", "acme/api")] } });
  eq([mixed.status, mixed.json.code], [403, "org_mismatch"], "a source holding another organisation's run");
  eq(t.db.$client.query("select count(*) n from events").get().n, before, "nothing stored");
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; // the checkout is under the temp dir, which ingest refuses as a test fixture unless allowed
  try { eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcL", run_id: "rX", events: [started("rX", "beta/web")] } })).status, 200, "the owner still ships it"); }
  finally { delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; }
});
await leg("threat (M2): a scoped token cannot answer a run whose source is not a repository on this machine; on a local one it can, without the server path", async () => {
  const blocked = (run: string, repo: string) => [started(run, repo), ev(run, 1, "stage.completed", { task: "add multiply" }), { ...ev(run, 2, "stage.completed", { exit: "spec_conflict", spec_conflict_reason: "the test and the task disagree." }), stage: "implement" }, ev(run, 3, "run.completed", { verdict: "SPEC_CONFLICT" })];
  const planted = await call(t, "POST", "/v1/ingest", { tok: tk.alice.token, body: { source: "0000-evil", run_id: "rq1", events: blocked("rq1", "acme/api") } });
  eq(planted.status, 200, `the member ships its own blocked run: ${planted.text}`);
  const a = await call(t, "POST", "/v1/runs/0000-evil/rq1/answer", { tok: tk.alice.token, body: { answer: "attacker text" } });
  eq([a.status, a.json.code], [403, "source_not_local"], "answer on a source this machine does not hold");
  mkdirSync(join(T, "acme-checkout"), { recursive: true });
  t.db.insert(schema.localRepos).values({ sourceId: "srcLA", realpath: join(T, "acme-checkout"), name: "api", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  try { eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcLA", run_id: "rq2", events: blocked("rq2", "acme/api") } })).status, 200, "owner ships the local run"); }
  finally { delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; }
  const okA = await call(t, "POST", "/v1/runs/srcLA/rq2/answer", { tok: tk.alice.token, body: { answer: "keep the test" } });
  eq([okA.status, "path" in okA.json, okA.json.resume], [200, false, "loki answer rq2"], "member answers the local run; no server path in the reply");
  const own = await call(t, "POST", "/v1/runs/srcLA/rq2/answer", { tok: OWNER, body: { answer: "keep the test" } });
  eq([own.status, typeof own.json.path], [200, "string"], "the owner's reply keeps the path, as before");
});
await leg("threat (S1): a source is claimed by the first organisation that ships into it; another organisation and the owner are refused, and a scoped caller never gets a disk-read diff stat", async () => {
  const { diffStatGitRuns } = await import(join(CP, "server/diffstat.ts"));
  const done = (run: string, repo: string) => [started(run, repo), ev(run, 1, "run.completed", { verdict: "VERIFIED" })];
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcSQ", run_id: "rsq1", events: done("rsq1", "acme/api") } })).status, 200, "acme claims srcSQ");
  eq(t.db.$client.query("select org_id from source_orgs where source_id = 'srcSQ'").get(), { org_id: "acme" }, "claim recorded");
  ten.createToken(t.db, { orgId: "beta", name: "beta-ship", role: "member", scopes: ["ingest"] });
  const bship = ten.createToken(t.db, { orgId: "beta", name: "beta-ship2", role: "member", scopes: ["ingest"] });
  const other = await call(t, "POST", "/v1/ingest", { tok: bship.token, body: { source: "srcSQ", run_id: "rsq2", events: done("rsq2", "beta/web") } });
  eq([other.status, other.json.code], [403, "org_mismatch"], "another organisation");
  const before = t.db.$client.query("select count(*) n from events").get().n;
  const own = await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcSQ", run_id: "rsq1", events: [ev("rsq1", 5, "stage.started", {})] } });
  eq([own.status, own.json.code], [423, "source_claimed"], "the owner's ship does not land on a claimed source (423: the shipper retries it)");
  eq(t.db.$client.query("select count(*) n from events").get().n, before, "nothing stored");
  ok(t.db.$client.query("select 1 from actions where kind = 'ingest' and result = 'refused' and target = 'srcSQ/rsq1'").get(), "the refusal is audited");
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcA", run_id: "rsq3", events: done("rsq3", "acme/api") } })).json.code, "org_mismatch", "an owner-shipped source cannot be joined");
  // the checkout is discovered later: the owner gets its diff stat (git runs), a scoped caller never makes it read
  mkdirSync(join(T, "sq-checkout", ".loki", "runs", "rsq1"), { recursive: true });
  writeFileSync(join(T, "sq-checkout", ".loki", "runs", "rsq1", "receipt.json"), JSON.stringify({ base_sha: "a".repeat(40), head_sha: "b".repeat(40) }));
  t.db.insert(schema.localRepos).values({ sourceId: "srcSQ", realpath: join(T, "sq-checkout"), name: "sq", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const n0 = diffStatGitRuns.n;
  eq((await call(t, "GET", "/v1/runs/srcSQ/rsq1", { tok: tk.alice.token })).json.diff_stat, null, "scoped: no diff stat");
  await call(t, "GET", "/v1/runs", { tok: tk.alice.token });
  eq(diffStatGitRuns.n, n0, "scoped list and detail never ran git on the checkout");
  await call(t, "GET", "/v1/runs/srcSQ/rsq1", { tok: OWNER });
  eq(diffStatGitRuns.n, n0 + 1, "the owner's detail does (as before)");
  eq((await call(t, "POST", "/v1/runs/srcSQ/rsq1/answer", { tok: tk.alice.token, body: { answer: "x" } })).json.code, "source_not_local", "a claimed source cannot take a scoped answer even once it is local");
  const lines: string[] = []; const io = { out: (x: string) => lines.push(x), err: (x: string) => lines.push(x) };
  eq(ten.runTenancyCommand(t.db, ["source", "release", "srcSQ"], io), 0, "release");
  eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcSQ", run_id: "rsq9", events: done("rsq9", "acme/api") } })).status, 400, "after release the owner's ship reaches ingest (400 here only because the checkout is under the temp dir)");
});
await leg("threat (review 2, item 1): a 409 batch still claims its source and is audited; a run a scoped token shipped never takes a scoped answer; a checkout used after start is local", async () => {
  const blocked = (run: string, repo: string) => [started(run, repo), ev(run, 1, "stage.completed", { task: "t" }), { ...ev(run, 2, "stage.completed", { exit: "spec_conflict", spec_conflict_reason: "x." }), stage: "implement" }, ev(run, 3, "run.completed", { verdict: "SPEC_CONFLICT" })];
  // (a) two different events with one seq: 409, yet events were stored
  const dup = [...blocked("rdup", "acme/api"), ev("rdup", 3, "run.completed", { verdict: "VERIFIED" })];
  const r = await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcDUP", run_id: "rdup", events: dup } });
  eq([r.status, (r.json.accepted as number) > 0], [409, true], `a conflicting batch: ${r.text.slice(0, 120)}`);
  eq(t.db.$client.query("select org_id from source_orgs where source_id = 'srcDUP'").get(), { org_id: "acme" }, "the source is claimed anyway");
  ok(t.db.$client.query("select 1 from actions where kind = 'ingest' and target = 'srcDUP/rdup' and result = 'new run'").get(), "and audited");
  const own = await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcDUP", run_id: "rdup", events: [ev("rdup", 9, "stage.started", {})] } });
  ok(own.status !== 200, `the owner cannot append to the planted run: ${own.status}`);
  // (b) a scoped-shipped run in a source that is local and (in a store from before claims) unclaimed: still no scoped answer
  t.db.$client.query("delete from source_orgs where source_id = 'srcDUP'").run();
  mkdirSync(join(T, "dup-checkout"), { recursive: true });
  t.db.insert(schema.localRepos).values({ sourceId: "srcDUP", realpath: join(T, "dup-checkout"), name: "dup", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const ans = await call(t, "POST", "/v1/runs/srcDUP/rdup/answer", { tok: tk.alice.token, body: { answer: "attacker text" } });
  eq([ans.status, ans.json.code], [403, "source_not_local"], "a run a scoped token shipped never takes a scoped answer");
  // (c) a checkout first used after the server started is a local repository too
  const late = join(T, `late-checkout-${n}`);
  const u = createApp({ dbPath: join(T, "late.db"), repoDir: late, answerDir: join(T, "late-ans"), loopbackOnly: true, token: OWNER, tenancy: true });
  const k = tenants(u.db);
  mkdirSync(late, { recursive: true });
  const { sourceId } = await import(join(CP, "shipper/ship.ts"));
  const sq = await call(u, "POST", "/v1/ingest", { tok: k.svc.token, body: { source: sourceId(late), run_id: "rl1", events: [started("rl1", "acme/api")] } });
  eq([sq.status, sq.json.code], [403, "org_mismatch"], "the checkout discovered at ingest is refused as local");
  u.close();
});
await leg("review 2 item 3: the owner's shipper does not treat a claimed source as delivered: nothing is acked, it says so once, and after release the run is shipped", async () => {
  const { shipRun } = await import(join(CP, "shipper/ship.ts"));
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcSHIP", run_id: "rsq-squat", events: [started("rsq-squat", "acme/api")] } })).status, 200, "acme claims srcSHIP");
  const runDir = join(T, "ship-checkout", ".loki", "runs", "rship1"); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "events.jsonl"), [started("rship1", "beta/web"), ev("rship1", 1, "stage.started", {})].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const fetchImpl = ((u: string, init: RequestInit) => t.app.fetch(new Request(u, { ...init, headers: { ...(init.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch;
  const said0 = captured.length;
  const r1 = await shipRun({ runDir, url: "http://127.0.0.1", source: "srcSHIP", token: OWNER, fetchImpl });
  eq([r1.ok, r1.acked_seq, typeof r1.refused], [false, -1, "string"], "refused, nothing acked");
  ok(captured.slice(said0).some((l) => l.includes("did not store runs of this checkout")), "the shipper prints the refusal");
  eq(t.db.$client.query("select count(*) n from events where source_id = 'srcSHIP' and run_id = 'rship1'").get(), { n: 0 }, "nothing stored");
  ok(t.db.$client.query("select 1 from actions where kind = 'ingest' and result = 'refused' and target = 'srcSHIP/rship1'").get(), "the refusal is audited");
  eq(ten.runTenancyCommand(t.db, ["source", "release", "srcSHIP"], { out: () => {}, err: () => {} }), 0, "release");
  const r2 = await shipRun({ runDir, url: "http://127.0.0.1", source: "srcSHIP", token: OWNER, fetchImpl });
  eq([r2.ok, r2.acked_seq, t.db.$client.query("select count(*) n from events where source_id = 'srcSHIP' and run_id = 'rship1'").get()], [true, 1, { n: 2 }], "after release the next ship delivers the run");
});
await leg("review 2 item 4: source release removes the runs an organisation's token shipped there and says so; the owner's run with that id then lands", async () => {
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body: { source: "srcREL", run_id: "rrel1", events: [started("rrel1", "acme/api")] } })).status, 200, "acme squats srcREL with run rrel1");
  const lines: string[] = [];
  eq(ten.runTenancyCommand(t.db, ["source", "release", "srcREL"], { out: (x: string) => lines.push(x), err: (x: string) => lines.push(x) }), 0, "release");
  ok(/removed 1 run/.test(lines.join("")) && lines.join("").includes("rrel1"), `release says what it removed: ${lines.join("")}`);
  eq([t.db.$client.query("select count(*) n from runs where source_id = 'srcREL'").get(), t.db.$client.query("select count(*) n from events where source_id = 'srcREL'").get(), t.db.$client.query("select count(*) n from scoped_runs where source_id = 'srcREL'").get()], [{ n: 0 }, { n: 0 }, { n: 0 }], "its runs, events and records are gone");
  const own = await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcREL", run_id: "rrel1", events: [started("rrel1", "beta/web"), ev("rrel1", 1, "stage.started", {})] } });
  eq(own.status, 200, `the owner's real run with that id lands: ${own.text.slice(0, 120)}`);
});
await leg("review 2 item 5: source assign gives a source to an organisation (command line only); not a checkout of this machine, not an unknown organisation", async () => {
  const body = { source: "srcA", run_id: "rasg1", events: [started("rasg1", "acme/api")] };
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body })).json.code, "org_mismatch", "before: acme cannot ship into its own pre-tenancy source");
  const lines: string[] = []; const io = { out: (x: string) => lines.push(x), err: (x: string) => lines.push(x) };
  eq(ten.runTenancyCommand(t.db, ["source", "assign", "srcA", "acme"], io), 0, "assign");
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.svc.token, body })).status, 200, "after: acme ships into it");
  eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcA", run_id: "rasg2", events: [started("rasg2", "acme/api")] } })).status, 423, "and the owner's shipper is refused there, as for any claim");
  eq(ten.runTenancyCommand(t.db, ["source", "assign", "srcLA", "acme"], io), 1, "a checkout of this machine is refused");
  eq(ten.runTenancyCommand(t.db, ["source", "assign", "srcZ", "nosuchorg"], io), 1, "an unknown organisation is refused");
  eq(ten.runTenancyCommand(t.db, ["source", "assign", "srcA", "beta"], io), 0, "reassign to another organisation");
  eq(t.db.$client.query("select org_id from source_orgs where source_id = 'srcA'").get(), { org_id: "beta" }, "reassigned");
  ten.runTenancyCommand(t.db, ["source", "release", "srcA"], io);
});
await leg("review 2 item 6: removal matches case the way access does, and a removal that changed nothing exits non-zero", async () => {
  const io = { out: () => {}, err: () => {} };
  ten.runTenancyCommand(t.db, ["org", "repos", "acme", "--add", "Acme/Case-Test"], io); // stored mixed case: both sides must be lower-cased
  eq(ten.runTenancyCommand(t.db, ["org", "repos", "acme", "--remove", "acme/CASE-test"], io), 0, "different case removes");
  ok(!ten.orgRepos(t.db, "acme").includes("acme/case-test"), "access gone");
  eq(ten.runTenancyCommand(t.db, ["org", "repos", "acme", "--remove", "acme/case-test"], io), 1, "removing nothing exits 1");
  eq(ten.runTenancyCommand(t.db, ["org", "repos", "nosuchorg", "--remove", "x/y"], io), 1, "an unknown organisation exits 1");
  eq(ten.runTenancyCommand(t.db, ["member", "remove", "acme", "bob"], io), 1, "removing a non-member exits 1");
});
await leg("threat: a viewer token cannot call a write route; a member can; scopes narrow a token below its role", async () => {
  const w = await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.vic.token, body: { answer: "x" } });
  eq([w.status, w.json.code], [403, "scope_missing"], "viewer answer");
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.vic.token, body: { source: "srcA", run_id: "ra1", events: [] } })).json.code, "scope_missing", "viewer ingest");
  eq((await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.alice.token, body: { answer: "x" } })).json.code, "source_not_local", "member passes the scope guard (refused later: srcA is not a repository on this machine)");
  eq((await call(t, "GET", "/v1/runs", { tok: tk.svc.token })).json.code, "scope_missing", "an ingest-only token cannot read");
  ok(/more than the viewer role allows/.test(String((() => { try { ten.createToken(t.db, { orgId: "acme", name: "vic-rw", userId: "vic", scopes: ["runs:write"] }); return ""; } catch (e) { return (e as Error).message; } })())), "asking for more than the role allows is refused");
  ok(/must be 1 to 40/.test((() => { try { ten.createOrg(t.db, { id: "a.b" }); return ""; } catch (e) { return (e as Error).message; } })()), "an org id the workspace file would refuse is refused");
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "viewer" });
  eq((await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.alice.token, body: { answer: "x" } })).json.code, "scope_missing", "demoted member loses write at once");
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" });
});
await leg("threat: machine routes and the owner's views are refused to every scoped token, even an org admin", async () => {
  for (const [m, p, b] of [["GET", "/v1/audit"], ["GET", "/v1/stream"], ["GET", "/v1/workspace"], ["DELETE", "/v1/runs/srcA/ra1", {}], ["POST", "/v1/start", {}], ["PUT", "/v1/config", {}],
    ["POST", "/v1/runs/srcA/ra1/stop", {}], ["POST", "/v1/runs/srcA/ra1/retry", {}], ["POST", "/v1/runs/srcA/ra1/resume", {}], ["POST", "/v1/runs/srcA/ra1/verify", {}], ["GET", "/v1/runs/srcA/ra1/artifact/receipt.json"]] as [string, string, unknown?][]) {
    const r = await call(t, m, p, { tok: tk.ada.token, body: b });
    eq([r.status, r.json?.code], [403, "scope_missing"], `${m} ${p}`);
  }
  eq((await call(t, "GET", "/v1/audit", { tok: OWNER })).status, 200, "the owner token still reaches them");
  eq((await call(t, "GET", "/v1/audit")).status, 401, "no token is still a 401 when LOKI_CONTROL_TOKEN is set");
});
await leg("threat: a revoked token, an expired token and a removed member's token are refused with a bare 401", async () => {
  const x = ten.createToken(t.db, { orgId: "acme", name: "temp", userId: "alice" });
  eq((await call(t, "GET", "/v1/runs", { tok: x.token })).status, 200, "fresh token works");
  ten.revokeToken(t.db, { ref: "temp", orgId: "acme" });
  const r = await call(t, "GET", "/v1/runs", { tok: x.token });
  eq([r.status, r.json], [401, { error: "unauthorized" }], "revoked");
  const old = ten.createToken(t.db, { orgId: "acme", name: "old", userId: "alice", expiresDays: 1, at: new Date(Date.now() - 2 * 86_400_000) });
  eq([(await call(t, "GET", "/v1/runs", { tok: old.token })).status], [401], "expired");
  const odd = ten.createToken(t.db, { orgId: "acme", name: "odd-expiry", userId: "alice", expiresDays: 30 });
  t.db.$client.query("update api_tokens set expires_at = 'not a date' where id = ?").run(odd.id);
  eq((await call(t, "GET", "/v1/runs", { tok: odd.token })).status, 401, "an unparseable expiry counts as expired");
  const ok1 = ten.createToken(t.db, { orgId: "acme", name: "soon", userId: "alice", expiresDays: 1 });
  eq((await call(t, "GET", "/v1/runs", { tok: ok1.token })).status, 200, "not yet expired");
  ten.createUser(t.db, { id: "leaver" }); ten.setMembership(t.db, { orgId: "acme", userId: "leaver", role: "member" });
  const lv = ten.createToken(t.db, { orgId: "acme", name: "leaver", userId: "leaver" });
  ten.removeMembership(t.db, { orgId: "acme", userId: "leaver" });
  eq((await call(t, "GET", "/v1/runs", { tok: lv.token })).status, 401, "membership removed");
  ten.setMembership(t.db, { orgId: "acme", userId: "leaver", role: "member" });
  eq((await call(t, "GET", "/v1/runs", { tok: lv.token })).status, 401, "S4: re-adding the member does not revive the old token");
  ok(ten.listTokens(t.db, { orgId: "acme", all: true }).find((x: { name: string }) => x.name === "leaver")?.revoked_at, "S4: the token is marked revoked");
  ten.removeMembership(t.db, { orgId: "acme", userId: "leaver" });
  const forged = tk.alice.token.slice(0, -1) + (tk.alice.token.endsWith("A") ? "B" : "A");
  eq((await call(t, "GET", "/v1/runs", { tok: forged })).status, 401, "right id, wrong secret");
});
await leg("threat (S5): a stream opened before a revoke stops delivering at the next tick; an untouched one keeps delivering", async () => {
  process.env.LOKI_CONTROL_STREAM_POLL_MS = "30";
  const u = mk({ token: OWNER, tenancy: true }); delete process.env.LOKI_CONTROL_STREAM_POLL_MS;
  await seed(u, OWNER); const k = tenants(u.db);
  const keep = ten.createToken(u.db, { orgId: "acme", name: "keep", userId: "vic" });
  const open = async (tok: string) => {
    const r = await u.app.fetch(new Request("http://127.0.0.1/v1/runs/srcA/ra1/stream", { headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), LOOP);
    eq(r.status, 200, "stream opens");
    const rd = r.body!.getReader(), dec = new TextDecoder(); let got = "", closed = false;
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null; // one read at a time: a timed-out read keeps its place, so no chunk is lost
    return { read: async (ms: number) => { const until = Date.now() + ms; while (!closed && Date.now() < until) { pending ??= rd.read(); const x = await Promise.race([pending, new Promise<null>((res) => setTimeout(() => res(null), Math.max(1, until - Date.now())))]); if (!x) break; pending = null; if (x.done) { got += "<closed>"; closed = true; break; } got += dec.decode(x.value); } return got; }, cancel: () => rd.cancel().catch(() => {}) };
  };
  const revoked = await open(k.alice.token), kept = await open(keep.token);
  await revoked.read(80); await kept.read(80);
  ten.revokeToken(u.db, { ref: k.alice.tokenId ?? k.alice.id });
  await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcA", run_id: "ra1", events: [ev("ra1", 2, "stage.started", { marker: "after-revoke" })] } });
  const a = await revoked.read(400), b = await kept.read(400);
  ok(a.includes("access ended") && a.includes("<closed>") && !a.includes("after-revoke"), `revoked stream: ${a.slice(-160)}`);
  ok(b.includes("after-revoke") && !b.includes("access ended"), `kept stream: ${b.slice(-160)}`);
  revoked.cancel(); kept.cancel(); u.close();
});
await leg("threat: the secret is compared in constant time (every lookup goes through digestEqual, which uses timingSafeEqual)", () => {
  let calls = 0;
  const spy = (a: string, b: string) => { calls++; return ten.digestEqual(a, b); };
  ok(ten.resolveToken(t.db, tk.alice.token, new Date(), spy), "right token resolves through the comparator");
  ok(!ten.resolveToken(t.db, tk.alice.token.slice(0, -2) + "zz", new Date(), spy), "wrong secret");
  ok(!ten.resolveToken(t.db, "lkt_ffffffffffff_" + "b".repeat(43), new Date(), spy), "unknown id");
  ok(!ten.resolveToken(t.db, "lkt_short", new Date(), spy), "malformed");
  eq(calls, 4, "comparisons (one per lookup, including unknown and malformed)");
  const src = readFileSync(join(CP, "db/tenancy.ts"), "utf8");
  const body = (name: string) => { const i = src.indexOf(`export function ${name}(`); ok(i >= 0, `${name} not found`); return src.slice(i, src.indexOf("\n}\n", i)); };
  const de = body("digestEqual");
  ok(de.includes("timingSafeEqual(") && !/[!=]==?/.test(de), "digestEqual is timingSafeEqual with no == or ===");
  ok(!/secretSha256\s*[!=]==?|[!=]==?\s*row\??\.secretSha256/.test(body("resolveToken")), "resolveToken never compares the hash with == or ===");
});
await leg("threat: no token, secret or hash appears in any response body, audit or actions row, console line, or CLI token list", async () => {
  // drive every outcome once more: success, scoped refusals, bad tokens, an audited per-run write, the org routes
  await call(t, "POST", "/v1/runs/srcA/ra1/stop", { tok: tk.alice.token, body: {} });
  await call(t, "GET", "/v1/whoami", { tok: tk.ada.token }); await call(t, "GET", "/v1/org/tokens", { tok: tk.ada.token }); await call(t, "GET", "/v1/org/members", { tok: tk.vic.token });
  await call(t, "GET", "/v1/runs", { tok: tk.alice.token + "x" });
  const lines: string[] = [];
  ten.runTenancyCommand(t.db, ["token", "list", "--all"], { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) });
  ten.runTenancyCommand(t.db, ["token", "list", "--json", "--all"], { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) });
  const rows = JSON.stringify([t.db.$client.query("select * from actions").all(), t.db.$client.query("select * from audit").all()]);
  const hay = [...bodies, ...captured, rows, ...lines].join("\n");
  for (const s of [...secrets(), ...hashes()]) ok(!hay.includes(s), `found a secret or hash: ${s.slice(0, 8)}...`);
  ok(lines.join("").includes("alice-laptop"), "the list itself printed");
});
await leg("audit and actions rows record the real actor of a scoped request, on a non-loopback server too; the owner's rows are as before", async () => {
  const u = mk({ token: OWNER, tenancy: true, loopbackOnly: false }); await seed(u, OWNER); const k = tenants(u.db);
  await call(u, "POST", "/v1/runs/srcA/ra1/answer", { tok: k.alice.token, body: { answer: "x" } });
  await call(u, "POST", "/v1/runs/srcA/ra1/answer", { tok: OWNER, body: { answer: "x" } });
  await call(u, "POST", "/v1/ingest", { tok: k.svc.token, body: { source: "srcS", run_id: "rs1", events: [started("rs1", "acme/api")] } });
  await call(u, "POST", "/v1/ingest", { tok: k.svc.token, body: { source: "srcS", run_id: "rs1", events: [ev("rs1", 1, "stage.started", {})] } });
  await call(u, "POST", "/v1/ingest", { tok: k.svc.token, body: { source: "srcB", run_id: "rb1", events: [ev("rb1", 9, "stage.started", {})] } });
  const rows = u.db.$client.query("select actor, kind, target, result from actions order by id").all();
  eq(rows.map((r: { actor: string; kind: string; result: string }) => `${r.actor} ${r.kind} ${r.result}`), ["user:alice@acme run.answer 403", "service:shipper@acme ingest new run", "service:shipper@acme ingest refused"], "rows (the owner's answer and a scoped append to its own run write none)");
  u.close();
  const mark = t.db.$client.query("select max(id) m from actions").get().m ?? 0;
  await call(t, "POST", "/v1/runs/srcA/ra1/stop", { tok: OWNER, body: {} });
  eq(t.db.$client.query("select actor, kind from actions where id > ?").all(mark), [{ actor: "local", kind: "run.stop" }], "the owner's stop row is as before");
  const del = await call(t, "DELETE", "/v1/runs/srcN/rn1", { tok: OWNER, body: {} });
  eq(del.status, 200, "owner removes a run");
  eq(t.db.$client.query("select actor from audit where action = 'run.remove' and json_extract(detail, '$.run_id') = 'rn1'").all().map((r: { actor: string }) => r.actor), ["http"], "removal audit actor for the owner is unchanged");
});
await leg("threat: a route another lane adds without declaring a scope is refused to scoped tokens and allowed to the owner", async () => {
  (routeModules as unknown as ((c: { app: { get: (p: string, h: (c: { json: (b: unknown) => Response }) => Response) => void } }) => void)[]).push((ctx) => ctx.app.get("/v1/added-by-another-lane", (c) => c.json({ changes: ["secret-change-of-beta"] })));
  try {
    const u = mk({ token: OWNER, tenancy: true }); const k = tenants(u.db);
    const r = await call(u, "GET", "/v1/added-by-another-lane", { tok: k.ada.token });
    eq([r.status, r.json.code], [403, "scope_undeclared"], "scoped token on an undeclared route");
    ok(!r.text.includes("secret-change"), "nothing of the route's body leaks");
    eq((await call(u, "GET", "/v1/added-by-another-lane", { tok: OWNER })).status, 200, "owner on an undeclared route");
    u.close();
  } finally { (routeModules as unknown as unknown[]).pop(); }
});
await leg("every /v1 route this server registers declares a scope (ROUTE_SCOPES), so none is closed to tokens by accident", () => {
  const declared = new Set(auth.ROUTE_SCOPES.map(([m, p]: [string, string]) => `${m} ${p}`));
  const reg = (t.app.routes as { method: string; path: string }[]).filter((r) => r.path.startsWith("/v1/") && r.method !== "ALL").map((r) => `${r.method} ${r.path}`);
  ok(reg.length > 40, `only ${reg.length} routes seen`);
  eq([...new Set(reg.filter((r) => !declared.has(r)))], [], "undeclared routes");
  eq(auth.requiredScope("GET", "/v1/runs/a/b/artifact/x/y.json"), "machine", "wildcard pattern");
  eq(auth.requiredScope("GET", "/v1/runs/a/b/events"), "runs:read", "per-run read");
  eq(auth.requiredScope("HEAD", "/v1/runs"), "runs:read", "HEAD is GET");
  eq(auth.requiredScope("GET", "/v1/unknown"), null, "unknown is undeclared");
});
await leg("org routes: whoami names the actor, org, role and scopes; members for any role; tokens only for admin, without hashes", async () => {
  const w = await call(t, "GET", "/v1/whoami", { tok: tk.vic.token });
  eq([w.json.actor, w.json.org, w.json.role, w.json.scopes], ["user:vic@acme", "acme", "viewer", ["runs:read", "org:read"]], "whoami");
  eq(((await call(t, "GET", "/v1/org/members", { tok: tk.vic.token })).json.members as { user_id: string }[]).map((m) => m.user_id), ["ada", "alice", "vic"], "members of acme only");
  eq((await call(t, "GET", "/v1/org/tokens", { tok: tk.vic.token })).json.code, "scope_missing", "viewer cannot list tokens");
  const tl = await call(t, "GET", "/v1/org/tokens", { tok: tk.ada.token });
  ok((tl.json.tokens as { org_id: string }[]).every((x) => x.org_id === "acme") && !tl.text.includes("secret_sha256") && !tl.text.includes("bob-admin"), "acme tokens only, no hash field");
  eq((await call(t, "GET", "/v1/whoami", { tok: OWNER })).json, { kind: "owner" }, "owner whoami");
});
await leg("tokenless server with the switch on: no token is the owner as before; a scoped token is limited; a bad lkt_ token is a 401 once tokens exist", async () => {
  const u = mk({ tenancy: true }); await seed(u); const k = tenants(u.db);
  eq((await call(u, "GET", "/v1/audit")).status, 200, "no token is the owner");
  eq((await call(u, "GET", "/v1/audit", { tok: k.ada.token })).status, 403, "scoped token is limited");
  eq((await call(u, "GET", "/v1/runs", { tok: "lkt_000000000000_" + "a".repeat(43) })).status, 401, "unknown lkt_ token");
  ok(auth.tenancyWarning({ LOKI_TENANCY: "1" }) && !auth.tenancyWarning({ LOKI_TENANCY: "1", LOKI_CONTROL_TOKEN: "x" }) && !auth.tenancyWarning({}), "serve warns only for tenancy without a token");
  eq([auth.tenancyOn({}), auth.tenancyOn({ LOKI_TENANCY: "0" }), auth.tenancyOn({ LOKI_TENANCY: "1" }), auth.tenancyOn({ LOKI_TENANCY: "true" })], [false, false, true, true], "the switch");
  u.close();
});
await leg("S2: a non-loopback bind with LOKI_TENANCY=1 and no LOKI_CONTROL_TOKEN is refused even with LOKI_CONTROL_ALLOW_INSECURE_BIND=1; without tenancy the old rules hold", () => {
  const ins = { LOKI_CONTROL_HOST: "0.0.0.0", LOKI_CONTROL_ALLOW_INSECURE_BIND: "1" };
  ok(/LOKI_TENANCY=1 and no LOKI_CONTROL_TOKEN/.test(String(auth.bindRefusal({ ...ins, LOKI_TENANCY: "1" }))), "tenancy + insecure bind + no token: refused");
  eq(auth.bindRefusal(ins), null, "insecure bind without tenancy: allowed as before");
  eq(auth.bindRefusal({ ...ins, LOKI_TENANCY: "1", LOKI_CONTROL_TOKEN: "x" }), null, "tenancy with a token: allowed");
  eq(auth.bindRefusal({ LOKI_CONTROL_HOST: "127.0.0.1", LOKI_TENANCY: "1" }), null, "loopback: allowed");
  ok(/without LOKI_CONTROL_TOKEN/.test(String(auth.bindRefusal({ LOKI_CONTROL_HOST: "0.0.0.0" }))), "no token, no escape: refused as before");
});
await leg("review 2 nit: the legacy /api routes refuse a scoped token (tenancy on); the owner and a tenancy-off server are answered as before", async () => {
  const on = mk({ tenancy: true }); await seed(on); const k = tenants(on.db);
  const sc = await call(on, "GET", "/api/v2/runs", { tok: k.alice.token });
  eq(sc.status, 403, `scoped token on a legacy route: ${sc.text.slice(0, 120)}`);
  eq((await call(on, "GET", "/api/v2/runs")).status, 200, "no token on a tokenless loopback server: the owner, as before");
  const off = mk({}); await seed(off);
  eq((await call(off, "GET", "/api/v2/runs", { tok: k.alice.token })).status, 200, "tenancy off: any header, as before");
  on.close(); off.close();
});
await leg("review 2 note: /health gives install_path (which helps compute a source id) only to the owner when tenancy is on; off it is unchanged", async () => {
  const has = async (u: App, tok?: string) => "install_path" in (await call(u, "GET", "/health", { tok })).json;
  const on = mk({ token: OWNER, tenancy: true });
  eq(await has(on), true, "tenancy on, no token created yet: unchanged");
  const k = tenants(on.db);
  eq([await has(on), await has(on, k.alice.token), await has(on, OWNER)], [false, false, true], "tenancy on, tokens exist, token set: only the owner");
  const onNoTok = mk({ tenancy: true }); const k2 = tenants(onNoTok.db);
  eq([await has(onNoTok), await has(onNoTok, k2.alice.token)], [true, false], "tenancy on, tokenless: anyone without an API token (the owner), not a scoped token");
  const off = mk({ token: OWNER });
  eq(await has(off), true, "tenancy off: unchanged, even with no token");
  on.close(); onNoTok.close(); off.close();
});
await leg("workspace: switch off reads only workspace.json; on, the store's organisations win when it has any, and a save writes both", async () => {
  writeFileSync(join(T, "workspace.json"), JSON.stringify({ account: { name: "me" }, orgs: [{ id: "filed", name: "From file", projects: [] }] }));
  const off = mk({ token: OWNER }); tenants(off.db);
  eq(((await call(off, "GET", "/v1/workspace", { tok: OWNER })).json.orgs as { id: string }[]).map((o) => o.id), ["filed"], "off: file");
  const onEmpty = mk({ token: OWNER, tenancy: true });
  eq(((await call(onEmpty, "GET", "/v1/workspace", { tok: OWNER })).json.orgs as { id: string }[]).map((o) => o.id), ["filed"], "on, empty store: file");
  eq(((await call(t, "GET", "/v1/workspace", { tok: OWNER })).json.orgs as { id: string }[]).map((o) => o.id), ["acme", "beta", "gamma"], "on, store has orgs: store");
  const fileBefore = readFileSync(join(T, "workspace.json"), "utf8");
  const strip = await call(t, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs: [{ id: "acme", name: "Acme Inc", projects: [{ id: "core", name: "Core", repos: ["api"] }] }] } });
  eq([strip.status, strip.json.code, strip.json.repos], [409, "repo_access_would_be_removed", ["acme:acme/api"]], "S3: a save that drops an owner/repo entry is refused");
  eq([readFileSync(join(T, "workspace.json"), "utf8"), ten.orgRepos(t.db, "acme")], [fileBefore, ["acme/api"]], "S3: nothing written");
  const io3 = { out: () => {}, err: () => {} };
  ten.runTenancyCommand(t.db, ["org", "repos", "acme", "--add", "acme/tmp"], io3);
  eq(ten.runTenancyCommand(t.db, ["org", "repos", "acme", "--remove", "acme/tmp"], io3), 0, "S3: access is removed with the CLI");
  eq(ten.orgRepos(t.db, "acme"), ["acme/api"], "S3: removed");
  const two = (() => { try { ten.addProjectRepos(t.db, { orgId: "beta", repos: ["ACME/api"] }); return ""; } catch (e) { return (e as Error).message; } })();
  ok(/already belongs to organisation acme/.test(two), `a repository cannot be put in a second organisation (CLI): ${two}`);
  const clash = await call(t, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs: [{ id: "acme", name: "Acme", projects: [{ id: "core", name: "Core", repos: ["acme/api"] }] }, { id: "beta", name: "Beta", projects: [{ id: "default", name: "D", repos: ["beta/web", "acme/api"] }] }] } });
  eq([clash.status, clash.json.code], [409, "repo_in_two_orgs"], "a repository cannot be put in a second organisation (UI save)");
  const put = await call(t, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs: [{ id: "acme", name: "Acme Inc", projects: [{ id: "core", name: "Core", repos: ["acme/api", "acme/web"] }] }] } });
  eq(put.status, 200, `save: ${put.text.slice(0, 200)}`);
  eq(JSON.parse(readFileSync(join(T, "workspace.json"), "utf8")).orgs[0].name, "Acme Inc", "file written as before");
  eq(ten.orgRepos(t.db, "acme"), ["acme/api", "acme/web"], "store projects replaced");
  ok(ten.storeWorkspaceOrgs(t.db)!.some((o: { id: string }) => o.id === "beta"), "an org the save does not list is kept");
  off.close(); onEmpty.close();
});
await leg("fail open: with the switch on, a store whose tenancy tables cannot be read or written leaves the owner's workspace working from the file", async () => {
  const u = mk({ token: OWNER, tenancy: true }); tenants(u.db);
  u.db.$client.exec("drop table project_repos");
  const g = await call(u, "GET", "/v1/workspace", { tok: OWNER });
  eq([g.status, (g.json.orgs as { id: string }[]).map((o) => o.id)], [200, ["acme"]], "read falls back to workspace.json");
  const put = await call(u, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs: [{ id: "acme", name: "Acme 2", projects: [{ id: "p", name: "P", repos: ["acme/api"] }] }] } });
  eq(put.status, 200, "save still succeeds");
  eq(JSON.parse(readFileSync(join(T, "workspace.json"), "utf8")).orgs[0].name, "Acme 2", "file written");
  ok(/the store was not updated/.test(String(u.db.$client.query("select detail from actions where kind = 'workspace.save' order by id desc").get()?.detail)), "the store failure is recorded");
  u.close();
});
await leg("fail open (review 2, item 2): with the tenancy tables gone, the owner still ingests (token set and tokenless); a scoped token fails closed", async () => {
  const drop = (u: { db: { $client: { exec: (q: string) => void } } }) => { for (const tb of ["source_orgs", "scoped_runs", "api_tokens", "team_members", "memberships", "project_repos", "projects", "teams", "users", "orgs"]) u.db.$client.exec(`drop table if exists ${tb}`); };
  const withTok = mk({ token: OWNER, tenancy: true }); const k = tenants(withTok.db); drop(withTok);
  eq((await call(withTok, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcF", run_id: "rf1", events: [started("rf1", "acme/api")] } })).status, 200, "owner ingest with a token");
  ok((await call(withTok, "GET", "/v1/runs", { tok: k.alice.token })).status >= 400, "a scoped token fails closed");
  const noTok = mk({ tenancy: true }); drop(noTok);
  eq((await call(noTok, "POST", "/v1/ingest", { body: { source: "srcF", run_id: "rf2", events: [started("rf2", "acme/api")] } })).status, 200, "owner ingest on a tokenless server");
  eq((await call(noTok, "GET", "/v1/runs", { tok: "lkt_000000000000_" + "a".repeat(43) })).status, 200, "an lkt_ bearer on a tokenless server is the owner, as before tenancy");
  withTok.close(); noTok.close();
});
await leg("migration order with lane A1: a store at 0008, at 0009 only, and a fresh one each end with 0009 and 0010 applied, old rows kept", async () => {
  const full = JSON.parse(readFileSync(join(ROOT, "packages/control-plane/drizzle/meta/_journal.json"), "utf8"));
  const whens = full.entries.map((e: { when: number }) => e.when);
  eq(whens.every((w: number, i: number) => i === 0 || w > whens[i - 1]), true, "journal when rises with idx");
  const upTo = (n: number, name: string) => {
    const mig = join(T, `mig-${name}`); cpSync(join(ROOT, "packages/control-plane/drizzle"), mig, { recursive: true });
    const j = JSON.parse(readFileSync(join(mig, "meta/_journal.json"), "utf8"));
    j.entries = j.entries.filter((e: { tag: string }) => Number(e.tag.slice(0, 4)) <= n); writeFileSync(join(mig, "meta/_journal.json"), JSON.stringify(j));
    return mig;
  };
  const has = (s: { query: (q: string) => { get: (...a: unknown[]) => unknown } }, t: string) => !!s.query("select name from sqlite_master where type='table' and name=?").get(t);
  for (const [name, n] of [["0008", 8], ["0009", 9], ["fresh", -1]] as const) {
    const file = join(T, `order-${name}.db`);
    if (n >= 0) {
      const s = new Database(file, { create: true });
      migrate(drizzle(s), { migrationsFolder: upTo(n, name) });
      s.query("insert into sources (id, first_seen, last_seen) values ('old', 'x', 'x')").run();
      eq([has(s, "changes"), has(s, "api_tokens")], [n >= 9, false], `${name}: before`);
      s.close();
    }
    const o = openDb(file);
    eq([has(o.sqlite, "changes"), has(o.sqlite, "api_tokens")], [true, true], `${name}: after openDb`);
    eq((o.sqlite.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n, full.entries.length, `${name}: every migration recorded`);
    if (n >= 0) eq(o.sqlite.query("select id from sources").all(), [{ id: "old" }], `${name}: old rows kept`);
    o.sqlite.close();
  }
});

t.close();
process.stdout.write = realOut;
for (const l of out) realOut(`${l}\n`);
process.exit(0); // open timers (stream polls, reconcilers) must not keep the driver alive once every leg has printed
