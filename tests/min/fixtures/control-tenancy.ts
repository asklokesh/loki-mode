// Driver for tests/min/control-ui.sh: Control Plane tenancy (lane A4, LOKI_TENANCY=1). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-ui.ts drives the dashboard's view logic and Start route; no fixture owns the Control Plane's auth, organisations or tokens.
// Everything runs in-process on SQLite files under the temp directory given as argv[3], but for one real server (serve.ts) on a free port with a home of
// its own, for the token file; no run is started (the one per-run write route used, stop, refuses before its handler because no repository is registered).
// Usage: bun control-tenancy.ts <repo root> <temp dir>
//
// Planted defects used to prove these legs can fail (run 2026-12-08, each applied to one file after commit 1054cc8b3 and restored with git checkout;
// every one turned at least one leg red; files are packages/control-plane/src/ unless named):
//   P1 auth.ts tenancyGuard: skip runInOrg; P2 app.ts: listRuns without repos; P3 auth.ts: skip the scope check; P4 db/tenancy.ts resolveToken:
//   ignore revoked_at; P5 resolveToken: ignore expires_at; P6 resolveToken: compare the hash with ===; P7 auth.ts: 401 body echoes the token;
//   P8 auth.ts: an undeclared route passes for a scoped token; P9 auth.ts ingestRefusal: always null (that code was removed in review 3); P10 app.ts: tenancyGuard with the switch
//   off; P11 audit.ts: actor ignores actorLabel; P12 resolveToken: a missing membership reads as member; P13 auth.ts runOfPath: no source:run
//   form; P14 routes/workspace.ts: read the store with the switch off; P15 runs.ts: an empty repos list matches every run; P16 auth.ts: refuse
//   an lkt_ token when no token exists; P17 db/tenancy.ts listTokens: include the hash; P18 autonomy/loki cmd_enterprise: ignore LOKI_TENANCY
//   (the control-ui.sh CLI leg fails).
// After the review hardening (P1 to P17 rerun on 2f92da0d7, all red again; P10 and P14 re-targeted at the new text): P19 auth.ts ingestRefusal:
//   allow a source discovered on this machine; P20: allow a source holding another organisation's run; P21 app.ts: drop the answer audit hook;
//   P22 routes/workspace.ts: no fallback when the store cannot be read; P23: a store write error fails the save; P24 auth.ts: artifact route
//   back to runs:read.
// Review 3 (lead decision): scoped ingest was removed, so P9, P19, P20 and the review-2 source-claim plants targeted code that no longer
//   exists. Planted (run 2026-12-09, all red): P25 auth.ts: POST /v1/ingest back to runs:write; P26 db/tenancy.ts: ingest back in SCOPES;
//   P27 app.ts: the answer guard without the local-repository check.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const auth = await import(join(CP, "server/auth.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { holdTo } = await import(join(CP, "db/company.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const { openDb } = await import(join(CP, "db/migrate.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const { Database } = await import("bun:sqlite");
const { drizzle } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite", CP));
const { migrate } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite/migrator", CP));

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
    svc: ten.createToken(db, { orgId: "acme", name: "reader-bot", role: "member", scopes: ["org:read"] }), // a service token narrowed below its role
  };
};

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Switch off, and switch on with nothing created: every route that existed in 11.208.0 answers the same (status and body).
const MATRIX: [string, string, unknown?][] = [
  ["GET", "/health"], ["GET", "/ready"], ["GET", "/v1/runs"], ["GET", "/v1/runs?repo=acme/api"], ["GET", "/v1/runs/srcA/ra1"], ["GET", "/v1/runs/srcA:ra1"],
  ["GET", "/v1/runs/srcB/rb1/events"], ["GET", "/v1/runs/nope/nope"], ["GET", "/v1/audit"], ["GET", "/v1/workspace"], ["GET", "/v1/cost/repos"],
  ["GET", "/v1/fleet/summary"], ["GET", "/v1/nope"], ["POST", "/v1/runs/srcA/ra1/answer", { answer: "x" }], ["POST", "/v1/runs/srcA/ra1/stop", {}],
  ["POST", "/v1/ingest", { source: "srcA", run_id: "ra1", events: [started("ra1", "acme/api")] }], ["DELETE", "/v1/runs/srcN/rn1", {}],
  ];
const sweep = async (t: App, headers: (string | undefined)[]) => {
  const res: string[] = [];
  for (const h of headers) for (const [m, p, b] of MATRIX) { const r = await call(t, m, p, { tok: h, body: b }); res.push(`${h ?? "-"} ${m} ${p} ${r.status} ${r.text.replace(/"(pid|install_path|db|ts|received_at|generated_at|now|elapsed_s|uptime_seconds)":("[^"]*"|[\d.]+)/g, "")}`); }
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
  eq(actors, ["owner"], "audit actor with the switch off");
  off.close(); offData.close();
});
await leg("switch on with no organisation, user or token: every route answers as with the switch off", async () => {
  const off = mk({ token: OWNER }), on = mk({ token: OWNER, tenancy: true });
  await seed(off, OWNER); await seed(on, OWNER);
  const H = [undefined, OWNER, "wrong", "lkt_000000000000_" + "a".repeat(43)];
  eq(diff(await sweep(off, H), await sweep(on, H)), [], "on-empty vs off");
  off.close(); on.close();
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
  eq([hijack.status, hijack.json.code], [403, "scope_missing"], "no scoped token may ingest (review 3 decision), so it cannot append to another org's run");
  eq(t.db.$client.query("select count(*) n from events").get().n, before, "no event stored");
});
await leg("threat (M2): a scoped token cannot answer a run whose source is not a repository on this machine; on a local one it can, without the server path", async () => {
  const blocked = (run: string, repo: string) => [started(run, repo), ev(run, 1, "stage.completed", { task: "add multiply" }), { ...ev(run, 2, "stage.completed", { exit: "spec_conflict", spec_conflict_reason: "the test and the task disagree." }), stage: "implement" }, ev(run, 3, "run.completed", { verdict: "SPEC_CONFLICT" })];
  // every run is the owner's to ship in this release; a blocked acme run in a source that is not a repository of this machine
  eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "0000-other", run_id: "rq1", events: blocked("rq1", "acme/api") } })).status, 200, "the owner ships a run from another machine");
  const a = await call(t, "POST", "/v1/runs/0000-other/rq1/answer", { tok: tk.alice.token, body: { answer: "attacker text" } });
  eq([a.status, a.json.code], [403, "source_not_local"], "answer on a source this machine does not hold");
  eq((await call(t, "POST", "/v1/runs/0000-other/rq1/answer", { tok: tk.vic.token, body: { answer: "x" } })).json.code, "scope_missing", "a viewer cannot answer at all");
  mkdirSync(join(T, "acme-checkout"), { recursive: true });
  t.db.insert(schema.localRepos).values({ sourceId: "srcLA", realpath: join(T, "acme-checkout"), name: "api", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  try { eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcLA", run_id: "rq2", events: blocked("rq2", "acme/api") } })).status, 200, "owner ships the local run"); }
  finally { delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; }
  const okA = await call(t, "POST", "/v1/runs/srcLA/rq2/answer", { tok: tk.alice.token, body: { answer: "keep the test" } });
  eq([okA.status, "path" in okA.json, okA.json.resume], [200, false, "loki answer rq2"], "member answers the local run; no server path in the reply");
  eq((await call(t, "POST", "/v1/runs/srcLA/rq2/answer", { tok: tk.bob.token, body: { answer: "x" } })).status, 404, "another organisation cannot answer it (the run is not in its organisation)");
  const own = await call(t, "POST", "/v1/runs/srcLA/rq2/answer", { tok: OWNER, body: { answer: "keep the test" } });
  eq([own.status, typeof own.json.path], [200, "string"], "the owner's reply keeps the path, as before");
  // review 4 item 3, #1030: an answer already there is never replaced by another person: both wait until one is chosen. One nobody is written down for stays
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  try { eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcLA", run_id: "rq3", events: blocked("rq3", "acme/api") } })).status, 200, "a second blocked local run"); }
  finally { delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; }
  const dec = await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: OWNER, body: { decide: true } });
  eq(dec.status, 200, "the owner clicks Let Loki decide");
  const ansFile = String(dec.json.path), mark = ansFile.replace(/\.answer\.txt$/, ".decide"), before = readFileSync(ansFile, "utf8"), marked = readFileSync(mark, "utf8");
  const over = await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: tk.alice.token, body: { answer: "member text" } });
  eq([over.status, over.json.code, existsSync(ansFile), existsSync(mark)], [409, "answers_conflict", false, false], "a member cannot replace the owner's answer, and the run gets neither");
  const first = (over.json.answers as { id: number; decide: boolean }[]).find((x) => x.decide)!;
  eq((await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: tk.alice.token, body: { choose: first.id } })).status, 200, "the member chooses the owner's");
  eq([readFileSync(ansFile, "utf8"), existsSync(mark)], [before, true], "the owner's answer and decide marker are untouched");
  t.db.delete(schema.runAnswers).run(); // as an older Hub left it: files and nobody written down
  eq((await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: tk.alice.token, body: { answer: "member text" } })).json.code, "answer_exists", "an answer nobody is written down for is not replaced");
  eq(readFileSync(mark, "utf8"), marked, "the marker is as it was");
  const { unlinkSync } = await import("node:fs"); unlinkSync(ansFile); // a decide marker alone also counts as an answer given
  eq((await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: tk.alice.token, body: { answer: "member text" } })).json.code, "answer_exists", "a decide marker alone is not replaced either");
  eq(existsSync(mark), true, "the marker is untouched");
  eq((await call(t, "POST", "/v1/runs/srcLA/rq3/answer", { tok: OWNER, body: { answer: "owner changes mind" } })).status, 200, "the owner may still replace it, as before");
});
await leg("review 4 item 7: every tenancy command that changes something writes one actions row (OS user, what, target, ok or refused), never a token or hash", async () => {
  const u = mk({ token: OWNER, tenancy: true }); const io = { out: (_: string) => {}, err: (_: string) => {} };
  let printed = ""; const ioT = { out: (x: string) => { printed += x; }, err: (_: string) => {} };
  const run = (...a: string[]) => ten.runTenancyCommand(u.db, a, a[0] === "token" && a[1] === "create" ? ioT : io);
  run("org", "create", "acme"); run("org", "repos", "acme", "--add", "acme/api"); run("team", "create", "acme", "core"); run("user", "create", "alice");
  run("member", "add", "acme", "alice", "--role", "member"); run("team", "add", "acme", "core", "alice"); run("member", "add", "acme", "alice", "--role", "viewer");
  run("token", "create", "lap", "--org", "acme", "--user", "alice"); run("token", "revoke", "lap", "--org", "acme"); run("org", "repos", "acme", "--remove", "acme/api");
  run("member", "remove", "acme", "alice"); run("member", "remove", "acme", "nobody"); run("org", "list"); run("token", "list");
  const rows = u.db.$client.query("select actor, kind, target, result, detail from actions order by id").all() as { actor: string; kind: string; target: string; result: string; detail: string }[];
  eq(rows.map((r) => `${r.kind} ${r.result}`), ["tenancy.org.create ok", "tenancy.org.repos ok", "tenancy.team.create ok", "tenancy.user.create ok", "tenancy.member.add ok", "tenancy.team.add ok", "tenancy.member.add ok", "tenancy.token.create ok", "tenancy.token.revoke ok", "tenancy.org.repos ok", "tenancy.member.remove ok", "tenancy.member.remove refused"], "one row per changing command, none for lists");
  const { userInfo } = await import("node:os");
  ok(rows.every((r) => r.actor === `cli:${userInfo().username}`), `actor is the OS user: ${rows[0]?.actor}`);
  eq(rows[7]!.target, "lap", "the token row names the token");
  const tok = /lkt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}/.exec(printed)?.[0] ?? "", hash = (u.db.$client.query("select secret_sha256 h from api_tokens").get() as { h: string }).h;
  ok(tok && !JSON.stringify(rows).includes(tok) && !JSON.stringify(rows).includes(tok.slice(17)) && !JSON.stringify(rows).includes(hash), "no token, secret or hash in the rows");
  u.close();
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
await leg("review 3 decision: no scoped token may ingest (refused at the scope check before the body is read), write a change event, read /v1/changes or import; ingest cannot be minted; the source commands are gone", async () => {
  const garbage = "{not json" + "x".repeat(2000);
  for (const [name, tok] of [["member", tk.alice.token], ["admin", tk.ada.token], ["viewer", tk.vic.token]] as const) {
    const r = await t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: garbage }), LOOP);
    eq([r.status, ((await r.json()) as { code?: string }).code], [403, "scope_missing"], `${name}: refused before the body is read (an unreadable body would be a 400)`);
  }
  const ownerBad = await t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: garbage }), LOOP);
  eq(ownerBad.status, 400, "the owner's request does reach the body (400 invalid JSON)");
  const CH = "change-of-beta";
  eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcCh", run_id: "rch1", events: [ev("rch1", 0, "run.started", { origin_repo: "beta/web", change_id: CH })] } })).status, 200, "beta's Change, shipped by the owner");
  const ap = (await call(t, "GET", `/v1/changes/${CH}`, { tok: OWNER })).json.approval_count;
  const forge = await call(t, "POST", "/v1/ingest", { tok: tk.ada.token, body: { source: "srcEvil", run_id: "rx1", events: [started("rx1", "acme/api"), ev("rx1", 1, "approval.recorded", { change_id: CH, action: "merge", decision: "approved", approver: "forged" })] } });
  eq([forge.status, forge.json.code], [403, "scope_missing"], "a forged approval on another organisation's Change is refused");
  eq((await call(t, "GET", `/v1/changes/${CH}`, { tok: OWNER })).json.approval_count, ap, "beta's Change is unchanged");
  eq((await call(t, "GET", `/v1/changes/${CH}`, { tok: tk.ada.token })).json.code, "change_not_found", "beta's Change is unknown to acme");
  eq((await call(t, "POST", "/v1/import", { tok: tk.ada.token, body: {} })).json.code, "scope_missing", "import is the owner's");
  eq(auth.requiredScope("POST", "/v1/ingest"), "runs:ingest", "ingest needs runs:ingest (#792), which only a queue worker's run token holds");
  for (const role of ten.ROLES as readonly string[]) { // #792: no role holds runs:ingest, so an API token of every role is still refused, and none can ask for it
    const st = ten.createToken(t.db, { orgId: "acme", name: `ingest-try-${role}`, role });
    const r = await t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${st.token}`, "content-type": "application/json" }, body: garbage }), LOOP);
    eq([r.status, ((await r.json()) as { code?: string }).code], [403, "scope_missing"], `a ${role} service token is refused on ingest`);
    ok(/more than the .* role allows/.test((() => { try { ten.createToken(t.db, { orgId: "acme", name: `ingest-ask-${role}`, role, scopes: ["runs:ingest"] }); return ""; } catch (e) { return (e as Error).message; } })()), `a ${role} token cannot be minted with runs:ingest`);
  }
  ok(!(ten.SCOPES as readonly string[]).includes("ingest") && ten.ROLES.every((r: string) => !(ten.ROLE_SCOPES[r] as readonly string[]).includes("ingest")), "no role or scope list holds ingest");
  ok(/unknown scope 'ingest'/.test((() => { try { ten.createToken(t.db, { orgId: "acme", name: "ship-try", role: "member", scopes: ["ingest"] }); return ""; } catch (e) { return (e as Error).message; } })()), "a token cannot be minted with ingest");
  for (const sub of [["source", "list"], ["source", "release", "x"], ["source", "assign", "x", "acme"]]) eq(ten.runTenancyCommand(t.db, sub, { out: () => {}, err: () => {} }), 2, `loki control tenancy ${sub.join(" ")} no longer exists (usage, exit 2)`);
  for (const tb of ["source_orgs", "scoped_runs"]) eq(t.db.$client.query("select name from sqlite_master where type = 'table' and name = ?").get(tb), null, `table ${tb} is gone`);
});
await leg("threat: a repository outside a person's organisation answers as one that does not exist, so the page says not found and never draws zeros; their own answers, with or without work", async () => {
  const own = mk({ token: OWNER, tenancy: true }); // its own store: a repository added here must not be seen by the legs after it
  await seed(own, OWNER);
  const tk = tenants(own.db);
  ten.addProjectRepos(own.db, { orgId: "acme", repos: ["acme/quiet"] });
  const ask = (repo: string, tok: string, more = "") => call(own, "GET", `/v1/work?repo=${encodeURIComponent(repo)}${more}`, { tok });
  for (const more of ["", "&state=all"]) {
    const none = await ask("nobody/nothing", tk.alice.token, more);
    eq([none.status, none.json?.code], [404, "repo_unknown"], `no such repository${more}`);
    for (const repo of ["beta/web", "web"]) { const r = await ask(repo, tk.alice.token, more); eq([r.status, r.text], [404, none.text], `another organisation's ${repo}${more}`); }
    for (const repo of ["acme/api", "ACME/API", "api", "acme/quiet"]) eq((await ask(repo, tk.alice.token, more)).status, 200, `their own ${repo}${more}`);
    eq((await ask("nobody/nothing", OWNER, more)).status, 200, `the owner is answered as before${more}`);
  }
  own.close();
});
await leg("the learned-facts pages answer on either store (the query times they carry once asked Postgres a parameter it could not type)", async () => {
  for (const p of ["/v1/knowledge", "/v1/knowledge/facts?q=a", "/v1/knowledge/find?what=text&q=a", "/v1/knowledge/report", "/v1/knowledge/drift"]) {
    const r = await call(t, "GET", p, { tok: OWNER });
    eq(r.status, 200, `${p}: ${r.text.slice(0, 200)}`);
  }
});
await leg("threat: a viewer token cannot call a write route; a member can; scopes narrow a token below its role", async () => {
  const w = await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.vic.token, body: { answer: "x" } });
  eq([w.status, w.json.code], [403, "scope_missing"], "viewer answer");
  eq((await call(t, "POST", "/v1/ingest", { tok: tk.vic.token, body: { source: "srcA", run_id: "ra1", events: [] } })).json.code, "scope_missing", "viewer ingest");
  eq((await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.alice.token, body: { answer: "x" } })).json.code, "source_not_local", "member passes the scope guard (refused later: srcA is not a repository on this machine)");
  eq((await call(t, "GET", "/v1/runs", { tok: tk.svc.token })).json.code, "scope_missing", "a token narrowed to org:read cannot read runs");
  ok(/more than the viewer role allows/.test(String((() => { try { ten.createToken(t.db, { orgId: "acme", name: "vic-rw", userId: "vic", scopes: ["runs:write"] }); return ""; } catch (e) { return (e as Error).message; } })())), "asking for more than the role allows is refused");
  ok(/must be 1 to 40/.test((() => { try { ten.createOrg(t.db, { id: "a.b" }); return ""; } catch (e) { return (e as Error).message; } })()), "an org id the workspace file would refuse is refused");
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "viewer" });
  eq((await call(t, "POST", "/v1/runs/srcA/ra1/answer", { tok: tk.alice.token, body: { answer: "x" } })).json.code, "scope_missing", "demoted member loses write at once");
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" });
});
// Planted defects, not yet planted: P34 repos.ts runFileOf without keptRun; P35 verify.ts receiptAt without the sealed hash for a person; P36 repo_record.ts keptRun without the source.
await leg("a receipt is found in the record's copy once the run's folder is gone; a person gets only the one the run was sealed with", async () => {
  const home = join(T, "receipt-home"), rec = join(home, ".loki/repos/github.com/acme/api"), was = process.env.HOME, sha = "a".repeat(64);
  mkdirSync(join(rec, "runs/rk1"), { recursive: true }); mkdirSync(join(rec, "runs/rk2"), { recursive: true });
  writeFileSync(join(rec, "VERSION"), "1\n");
  writeFileSync(join(rec, "record.json"), JSON.stringify({ v: 1, id: "github.com/acme/api", remote: null, display: "acme/api", node_id: null, upstream: null, aliases: [], created_at: "2026-12-01T00:00:00.000Z" }));
  const start = (run: string, source: string) => JSON.stringify({ ev: "start", run_id: run, host_id: "h", source_id: source, path: "/gone/worktrees/x", kind: "managed", issue: null, branch: "b", started_at: "2026-12-01T00:00:00.000Z" });
  writeFileSync(join(rec, "runs.jsonl"), `${start("rk1", "srcK")}\n${start("rk2", "another")}\n`);
  for (const r of ["rk1", "rk2"]) writeFileSync(join(rec, "runs", r, "receipt.json"), JSON.stringify({ run_id: r, verdict: "VERIFIED", receipt_sha256: sha }));
  process.env.HOME = home;
  try {
    for (const [r, h] of [["rk1", sha], ["rk2", sha]] as const) eq((await call(t, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcK", run_id: r, events: [started(r, "acme/api"), ev(r, 1, "receipt.sealed", { receipt_sha256: h, signed: true })] } })).status, 200, `ingest ${r}`);
    for (const tok of [OWNER, tk.ada.token]) { const x = await call(t, "GET", "/v1/runs/srcK/rk1/receipt", { tok }); eq([x.status, x.json?.run_id], [200, "rk1"], "the kept copy"); }
    const gone = await call(t, "GET", "/v1/runs/srcK/rk2/receipt", { tok: OWNER }); eq([gone.status, gone.json?.code], [404, "receipt_not_here"], "a copy of another source's run");
    writeFileSync(join(rec, "runs/rk1/receipt.json"), JSON.stringify({ run_id: "rk1", verdict: "VERIFIED", receipt_sha256: "b".repeat(64) }));
    for (const [m, p] of [["GET", "receipt"], ["GET", "card"], ["GET", "card?format=pdf"], ["POST", "verify"]] as const) { const x = await call(t, m, `/v1/runs/srcK/rk1/${p}`, { tok: tk.ada.token, ...(m === "POST" ? { body: {} } : {}) }); eq([x.status, x.json?.code], [404, "receipt_differs"], `${p} of another file`); }
    const never = await call(t, "POST", "/v1/runs/srcA/ra1/verify", { tok: OWNER, body: {} }); eq([never.status, never.json?.code], [404, "no_receipt"], "a run without a receipt");
  } finally { process.env.HOME = was; }
});
await leg("threat: machine routes and the owner's views are refused to every scoped token, even an org admin", async () => {
  for (const [m, p, b] of [["GET", "/v1/workspace"], ["GET", "/v1/repo/knowledge?repo=beta/web"], ["GET", "/v1/cost/snapshot"], ["GET", "/v1/metrics"], ["DELETE", "/v1/runs/srcA/ra1", {}], ["POST", "/v1/start", {}], ["PUT", "/v1/config", {}],
    ["POST", "/v1/runs/srcA/ra1/stop", {}], ["POST", "/v1/runs/srcA/ra1/retry", {}], ["POST", "/v1/runs/srcA/ra1/resume", {}], ["GET", "/v1/runs/srcA/ra1/artifact/receipt.json"]] as [string, string, unknown?][]) {
    const r = await call(t, m, p, { tok: tk.ada.token, body: b });
    eq([r.status, r.json?.code], [403, "scope_missing"], `${m} ${p}`);
  }
  eq((await call(t, "GET", "/v1/audit", { tok: OWNER })).status, 200, "the owner token still reaches them");
  eq((await call(t, "GET", "/v1/audit")).status, 401, "no token is still a 401 when LOKI_CONTROL_TOKEN is set");
});
// Plant: control.ts retryRun without the tenantOf line. A run names its own issue and pull request, so its word is not a right to read another organisation's checks.
await leg("Fix the red check: a run of one organisation that names another's pull request reads nothing there and starts nothing", async () => {
  const dir = join(T, "app-red"), asked: string[][] = [];
  mkdirSync(join(dir, "repo"), { recursive: true });
  const u = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true, ghImpl: async (a: string[]) => { asked.push([...a]); return { code: 1, stdout: "", stderr: "" }; } });
  tenants(u.db);
  const first = started("rx1", "acme/api"), events = [{ ...first, data: { ...first.data, issue_ref: "beta/web#1" } }, ev("rx1", 1, "pr.opened", { url: "https://github.com/beta/web/pull/2" }), ev("rx1", 2, "run.completed", { verdict: "NOT_PROVEN" })];
  eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcX", run_id: "rx1", events } })).status, 200, "ingest");
  const r = await call(u, "POST", "/v1/runs/srcX/rx1/retry", { tok: OWNER, body: { red_check: "build" } });
  eq([r.status, r.json?.code, asked.length], [409, "other_organisation", 0], `retry: ${r.text.slice(0, 160)}`);
});
// Planted defects, not yet planted (the suites are run after the release): P28 stats.ts viewFilter without view; P29 stats.ts ledgerRows without view; P30 cost.ts
// without mine(asked.view) on /v1/cost/repos, /v1/stats/cost or metering(); P31 metering() without named(); P32 cost.ts usage without outsideItem; P33 fleet.ts asked()
// returns undefined for everybody.
await leg("#991: stats, cost and fleet count a person's own organisation only; the owner counts all of it, or one organisation by name", async () => {
  const month = "period=month&at=2026-12-20T00:00:00Z";
  const seen = async (tok: string, q = "") => {
    const get = async (p: string) => (await call(t, "GET", `${p}${q === "" ? "" : `${p.includes("?") ? "&" : "?"}${q}`}`, { tok })).json as Record<string, any>;
    const repos = (rows: { repo: string }[]) => rows.map((r) => r.repo).sort();
    return [(await get("/v1/stats")).runs_total, Object.keys((await get("/v1/stats/outcomes")).by_repo), repos((await get("/v1/stats/cost?group=repo")).rows), repos((await get("/v1/cost/repos")).rows),
      repos((await get(`/v1/cost/metering?by=repo&${month}`)).rows), (await get(`/v1/cost/metering?by=org&${month}`)).rows.map((r: { org: string }) => r.org), (await get("/v1/stats/accuracy")).changes.map((c: { repo: string }) => c.repo).sort()];
  };
  // Earlier legs ingest three more blocked runs of acme/api (rq1 to rq3) and two with a receipt (rk1, rk2), so acme holds six runs here; beta holds two.
  const only = (repo: string, org: string, n = 1) => [n, [repo], [repo], [repo], [repo], [org], Array(n).fill(repo)];
  eq(await seen(tk.alice.token), only("acme/api", "acme", 6), "acme");
  eq(await seen(tk.bob.token), only("beta/web", "beta", 2), "beta");
  eq((await seen(OWNER))[0], 9, "the owner");
  eq(await seen(OWNER, "org=beta"), only("beta/web", "beta", 2), "the owner, one organisation");
  eq([(await call(t, "GET", "/v1/stats?org=beta", { tok: tk.alice.token })).json.code, (await call(t, "GET", "/v1/stats", { tok: tk.svc.token })).json.code], ["org_not_found", "scope_missing"], "another organisation by name; a token without runs:read");
  eq((await call(t, "GET", "/v1/fleet/summary", { tok: tk.alice.token })).status, 200, "fleet");
  const F = await import(join(CP, "server/routes/fleet.ts")), reg = join(T, "reg-fleet.json");
  // The checkout can itself be temporary. Give the registry two real fixture folders and its own scratch root.
  const packages = join(T, "fleet/packages"), docs = join(T, "fleet/docs"), scratch = join(T, "fleet/tmp");
  for (const path of [packages, docs, scratch]) mkdirSync(path, { recursive: true });
  writeFileSync(reg, JSON.stringify({ projects: { a: { path: packages }, b: { path: docs }, c: { path: scratch } } }));
  const names = (only?: (path: string) => boolean) => F.fleetRuns(true, { file: reg, tmpRoots: [scratch] }, only).map((r: { name: string }) => r.name).sort();
  eq(names(), ["docs", "packages"], "both real folders without the temporary one");
  eq(names((path) => path === docs), ["docs"], "only the folders the caller may see");
  eq(names(() => false), [], "no allowed folders");
});
await leg("threat: a revoked token, an expired token and a removed member's token are refused with a bare 401", async () => {
  const x = ten.createToken(t.db, { orgId: "acme", name: "temp", userId: "alice" });
  eq((await call(t, "GET", "/v1/runs", { tok: x.token })).status, 200, "fresh token works");
  ten.revokeToken(t.db, { ref: "temp", orgId: "acme" });
  const r = await call(t, "GET", "/v1/runs", { tok: x.token });
  eq([r.status, r.json.code], [401, "token_required"], "revoked");
  const old = ten.createToken(t.db, { orgId: "acme", name: "old", userId: "alice", expiresDays: 1, at: new Date(Date.now() - 2 * 86_400_000) });
  eq([(await call(t, "GET", "/v1/runs", { tok: old.token })).status], [401], "expired");
  const odd = ten.createToken(t.db, { orgId: "acme", name: "odd-expiry", userId: "alice", expiresDays: 30 });
  t.db.$client.query("update api_tokens set expires_at = 'not a date' where id = ?").run(odd.id);
  eq((await call(t, "GET", "/v1/runs", { tok: odd.token })).status, 401, "an unparseable expiry counts as expired");
  for (const bad of ["", "2030", "2030-01-01", "tomorrow"]) { // review 4 item 11: empty or not a full timestamp reads as expired
    t.db.$client.query("update api_tokens set expires_at = ? where id = ?").run(bad, odd.id);
    eq((await call(t, "GET", "/v1/runs", { tok: odd.token })).status, 401, `expires_at ${JSON.stringify(bad)} counts as expired`);
  }
  const sc = ten.createToken(t.db, { orgId: "acme", name: "bad-scopes", userId: "alice" });
  t.db.$client.query("update api_tokens set scopes = 'not json' where id = ?").run(sc.id);
  eq((await call(t, "GET", "/v1/runs", { tok: sc.token })).status, 401, "stored scopes that are not JSON: 401, not 500");
  eq(ten.tokenScopesNow(t.db, sc.id), null, "and no scopes for a stream re-check");
  ok(ten.listTokens(t.db, { all: true }).some((x: { name: string }) => x.name === "bad-scopes"), "token list still works");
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
await leg("review 4 item 2: stream slots: a scoped token and an organisation are capped and the owner keeps reserved slots; tenancy off keeps the single pool", async () => {
  const { scopedStreamCaps } = await import(join(CP, "server/routes/stream.ts"));
  eq(scopedStreamCaps(32), { ownerReserve: 8, perOrg: 12, perToken: 4 }, "caps for the default pool");
  process.env.LOKI_CONTROL_STREAM_MAX = "8"; // reserve 2, 3 per organisation, 3 per token
  const u = mk({ token: OWNER, tenancy: true }), off = mk({ token: OWNER }); delete process.env.LOKI_CONTROL_STREAM_MAX;
  await seed(u, OWNER); await seed(off, OWNER); const k = tenants(u.db);
  const open: Response[] = [];
  const st = async (a: App, tok: string, p = "/v1/runs/srcA/ra1/stream") => { const r = await a.app.fetch(new Request(`http://127.0.0.1${p}`, { headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), LOOP); if (r.status === 200) open.push(r); return r.status; };
  const a3 = [await st(u, k.alice.token), await st(u, k.alice.token), await st(u, k.alice.token), await st(u, k.alice.token)];
  eq(a3, [200, 200, 200, 429], "a token gets 3, then 429");
  eq(await st(u, k.vic.token), 429, "its organisation is at its cap too");
  const b = () => st(u, k.bob.token, "/v1/runs/srcB/rb1/stream");
  eq([await b(), await b(), await b(), await b()], [200, 200, 200, 429], "another organisation still opens its own 3; then scoped streams have reached the owner's reserve");
  eq([await st(u, OWNER), await st(u, OWNER), await st(u, OWNER)], [200, 200, 429], "the owner gets the reserved slots, then the pool is full");
  const offRes: number[] = []; for (let i = 0; i < 9; i++) offRes.push(await st(off, OWNER));
  eq(offRes, [200, 200, 200, 200, 200, 200, 200, 200, 429], "tenancy off: one pool of 8, as before");
  for (const r of open) await r.body?.cancel().catch(() => {});
  u.close(); off.close();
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
await leg("audit and actions rows record the real actor of a scoped request, on a non-loopback server too, and the owner's answers and removals are recorded like any other action", async () => {
  const u = mk({ token: OWNER, tenancy: true, loopbackOnly: false }); await seed(u, OWNER); const k = tenants(u.db);
  await call(u, "POST", "/v1/runs/srcA/ra1/answer", { tok: k.alice.token, body: { answer: "x" } });
  await call(u, "POST", "/v1/runs/srcA/ra1/answer", { tok: OWNER, body: { answer: "x" } });
  const rows = u.db.$client.query("select actor, kind, target, result from actions order by id").all();
  eq(rows.map((r: { actor: string; kind: string; result: string }) => `${r.actor} ${r.kind} ${r.result}`), ["user:alice@acme run.answer 403", "owner run.answer 409"], "rows");
  u.close();
  const mark = t.db.$client.query("select max(id) m from actions").get().m ?? 0;
  await call(t, "POST", "/v1/runs/srcA/ra1/stop", { tok: OWNER, body: {} });
  eq(t.db.$client.query("select actor, kind from actions where id > ?").all(mark), [{ actor: "owner", kind: "run.stop" }], "the owner's stop row");
  const del = await call(t, "DELETE", "/v1/runs/srcN/rn1", { tok: OWNER, body: {} });
  eq(del.status, 200, "owner removes a run");
  eq(t.db.$client.query("select actor from audit where action = 'run.remove' and json_extract(detail, '$.run_id') = 'rn1'").all().map((r: { actor: string }) => r.actor), ["owner"], "the removal names who did it");
  eq(t.db.$client.query("select actor, target, result from actions where kind = 'run.remove'").all(), [{ actor: "owner", target: "srcN/rn1", result: "ok" }], "a removal is in the audit list too");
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
// #991. Plants (each alone, its leg red, then restored): runs.ts upsertRun without orgId; auth.ts runInOrg without the org_id test; routes/audit.ts without the org
// test; routes/changes.ts listChanges without it; routes/stream.ts scoped always null; tenancy.ts ensureOwnerTenant returning before restampTenants.
await leg("#991 isolation: a second tenant reads none of the first's runs, changes, audit rows or live updates, and the owner's tenant holds the rest", async () => {
  process.env.LOKI_CONTROL_STREAM_POLL_MS = "30";
  const u = mk({ token: OWNER, tenancy: true }); delete process.env.LOKI_CONTROL_STREAM_POLL_MS;
  const k = tenants(u.db); await seed(u, OWNER);
  ten.createUser(u.db, { id: "mia" }); ten.setMembership(u.db, { orgId: "main", userId: "mia", role: "admin" });
  const mia = ten.createToken(u.db, { orgId: "main", name: "mia", userId: "mia" });
  await call(u, "POST", "/v1/runs/srcA/ra1/answer", { tok: OWNER, body: { answer: "x" } }); await call(u, "POST", "/v1/runs/srcB/rb1/answer", { tok: OWNER, body: { answer: "x" } }); await call(u, "POST", "/v1/runs/srcN/rn1/answer", { tok: OWNER, body: { answer: "x" } });
  const seen = async (tok: string) => {
    const r = (await call(u, "GET", "/v1/runs", { tok })).json.runs as { run_id: string }[], c = (await call(u, "GET", "/v1/changes", { tok })).json.changes as { repo: string | null }[], a = (await call(u, "GET", "/v1/audit?kind=run.answer", { tok })).json.actions as { target: string }[];
    return [r.map((x) => x.run_id).sort(), c.map((x) => x.repo), a.map((x) => x.target).sort()];
  };
  eq(await seen(k.ada.token), [["ra1"], ["acme/api"], ["srcA/ra1"]], "acme"); eq(await seen(k.bob.token), [["rb1"], ["beta/web"], ["srcB/rb1"]], "beta");
  eq(await seen(mia.token), [["rn1"], [null], ["srcN/rn1"]], "the owner's tenant: what no other organisation holds");
  eq((await seen(OWNER)).map((x) => x.length), [3, 3, 3], "the owner sees all of them");
  eq((await call(u, "GET", "/v1/audit", { tok: k.alice.token })).json.code, "scope_missing", "a member reads no audit rows");
  const live = await u.app.fetch(new Request("http://127.0.0.1/v1/stream", { headers: { host: "127.0.0.1", authorization: `Bearer ${k.bob.token}` } }), LOOP), rd = live.body!.getReader(), dec = new TextDecoder(); let got = "";
  for (const [s, r, repo] of [["srcA", "ra2", "acme/api"], ["srcB", "rb2", "beta/web"]] as const) await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: s, run_id: r, events: [started(r, repo)] } });
  while (!got.includes("rb2")) { const x = await rd.read(); if (x.done) break; got += dec.decode(x.value); }
  await Bun.sleep(80); await rd.cancel().catch(() => {});
  eq([got.includes("rb2"), got.includes("ra2")], [true, false], "live updates");
  ten.runTenancyCommand(u.db, ["org", "repos", "beta", "--remove", "beta/web"], { out: () => {}, err: () => {} });
  eq([(await seen(k.bob.token))[0], (await seen(mia.token))[0]], [[], ["rb1", "rb2", "rn1"]], "a repository taken out of an organisation goes to the owner's tenant at once");
  eq(u.db.$client.query("select count(*) n from runs where org_id is null").get(), { n: 0 }, "no run without a tenant");
  u.close();
});
await leg("#991 upgrade: a 12.0.0 store keeps every row, each one gets a tenant, the start says so once, and the local owner is let in", async () => {
  const dir = join(T, "up-1200"), mig = join(T, "mig-1200"), file = join(dir, "control.db"); mkdirSync(join(dir, "repo"), { recursive: true });
  cpSync(join(ROOT, "packages/control-plane/drizzle"), mig, { recursive: true });
  const j = JSON.parse(readFileSync(join(mig, "meta/_journal.json"), "utf8")); j.entries = j.entries.filter((e: { idx: number }) => e.idx <= 19); writeFileSync(join(mig, "meta/_journal.json"), JSON.stringify(j)); // what 12.0.0 shipped
  const s = new Database(file, { create: true }); migrate(drizzle(s), { migrationsFolder: mig });
  const at = "2026-12-01T00:00:00.000Z", put = (sql: string, ...a: (string | number | null)[]) => s.query(sql).run(...a);
  for (const [src, run, repo] of [["s1", "u1", "acme/api"], ["s2", "u2", "me/solo"], ["s3", "u3", null]] as const) {
    put("insert into sources values (?, ?, ?)", src, at, at);
    const e = started(run, repo ?? undefined); put("insert into events values (?, ?, 0, ?, 'run.started', null, ?, ?, ?)", src, run, at, JSON.stringify(e.data), "0".repeat(64), at);
    put("insert into runs (source_id, run_id, origin_repo, started_at, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered, change_id) values (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?)", src, run, repo, at, run);
  }
  put("insert into orgs values ('acme', 'Acme', ?)", at); put("insert into projects values ('acme', 'default', 'default', ?)", at); put("insert into project_repos values ('acme', 'default', 'acme/api')");
  put("insert into users values ('ada', null, null, ?)", at); put("insert into memberships values ('acme', 'ada', 'admin', ?)", at);
  for (const [who, target] of [["local", "s2/u2"], ["owner", "s1/u1"], ["user:ada@acme", null]] as const) put("insert into actions (ts, actor, kind, target, result) values (?, ?, 'run.answer', ?, 'ok')", at, who, target);
  put("insert into audit (ts, action, actor, detail) values (?, 'prune', 'cli', '{}')", at);
  put("insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at) values ('q1', 'start', 'acme/api', 'acme/api#1', '{}', 'queued', ?, ?)", at, at);
  const tables = (s.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '\\_\\_%' escape '\\'").all() as { name: string }[]).map((x) => x.name);
  const rows = (d: { query: (q: string) => { all: () => unknown[] } }) => Object.fromEntries(tables.map((x) => [x, (d.query(`select * from ${x}`).all() as Record<string, unknown>[])]));
  const before = rows(s); s.close();
  const mark = captured.length, open = () => createApp({ dbPath: file, repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true, owner: "ana" });
  const u = open(), after = rows(u.db.$client), said = captured.slice(mark).filter((x) => x.includes("organisations are on")).join("");
  for (const x of tables) for (const r of before[x]!) ok(after[x]!.some((n) => Object.entries(r).every(([c, v]) => ["change_id", "integrity_key_fp", "integrity_reasons", "attested", "sig_checked", "last_event_at", "last_seq", "token_sessions", "provider", "model", "task_source"].includes(c) || n[c] === v)), `${x}: a row was lost or changed: ${JSON.stringify(r)}`);
  ok(/3 runs, \d+ changes?, 3 actions, 1 audit row and 1 other record now belong to an organisation/.test(said) && said.includes('"main"') && said.includes("Nothing was removed"), `the summary: ${said}`);
  const orgsOf = (q: string) => (u.db.$client.query(q).all() as { o: string }[]).map((x) => x.o);
  eq([orgsOf("select org_id o from runs order by run_id"), orgsOf("select org_id o from actions where kind = 'run.answer' order by id"), orgsOf("select org_id o from audit where action = 'prune'"), orgsOf("select org_id o from queue_items")], [["acme", "main", "main"], ["main", "acme", "acme"], ["main"], ["acme"]], "each in its tenant");
  eq([(await call(u, "GET", "/v1/runs", { tok: OWNER })).json.total, (await call(u, "GET", "/v1/whoami", { tok: OWNER })).json], [3, { kind: "owner", actor: "ana", org: "main" }], "the owner is let in, by name, and sees every run");
  u.close(); const again = captured.length; open().close(); eq(captured.slice(again).some((x) => x.includes("organisations are on")), false, "said once");
});
// #992. Plants (each alone, its leg red, then restored): prune.ts applyRetention with `<=` in place of `<` for each kind (the boundary); without org_id in
// the runs query; KEPT_ACTIONS dropped; without its actions row; ingest.ts without the pastRetention line; events deleted for one run in part (last seq kept).
await leg("#992 retention: kept by default; an admin sets days per kind; a record exactly that old stays and one a second older goes; another organisation's stays; each prune is an audit row", async () => {
  const { applyRetention } = await import(join(CP, "db/prune.ts")), u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db), sq = u.db.$client;
  const NOW = new Date("2027-06-30T12:00:00.000Z"), ago = (days: number, more = 0) => new Date(NOW.getTime() - days * 86_400_000 - more).toISOString();
  const ship = (source: string, run: string, repo: string, at: string, end = true) => call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source, run_id: run, events: [{ ...started(run, repo), ts: at }, ...(end ? [{ ...ev(run, 1, "run.completed", { verdict: "FAILED" }), ts: at }] : [])] } });
  const act = (at: string, org: string, kind = "run.answer") => sq.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'x', ?, ?, 'ok', ?)").run(at, kind, at, org);
  for (const [src, repo] of [["sa", "acme/api"], ["sb", "beta/web"]] as const) { await ship(src, `${src}-exact`, repo, ago(90)); await ship(src, `${src}-older`, repo, ago(90, 1000)); await ship(src, `${src}-going`, repo, ago(400), false); }
  for (const org of ["acme", "beta"]) { act(ago(30), org); act(ago(30, 1000), org); act(ago(300), org, "hub.queue_settings"); act(ago(300), org, "switch.repair_by"); }
  // Plant: prune.ts without LIVE_LEAVE: who allowed a host is gone after 30 days, and an allowance that stands for 60 more ends without a word.
  act(ago(40), "acme", "grant.by"); sq.query("insert into grants (id, org_id, goal, actions, repos, targets, until, limit_count, limit_usd, used_count, used_usd, given_by, given_at) values (?, 'acme', '', '[\"host.reach\"]', '[\"acme/api\"]', '[\"api.example.com\"]', ?, 0, null, 0, 0, 'ada', ?)").run(ago(40), ago(-40), ago(40));
  const left = () => [sq.query("select run_id from runs order by run_id").all().map((r: { run_id: string }) => r.run_id), sq.query("select count(*) n from actions where kind = 'run.answer'").get().n, sq.query("select count(*) n from actions where kind in ('hub.queue_settings', 'switch.repair_by')").get().n];
  const all = left(); eq([applyRetention(sq, NOW), left()], [[], all], "nothing set: nothing goes");
  eq([(await call(u, "GET", "/v1/org/retention", { tok: k.ada.token })).json, (await call(u, "PUT", "/v1/org/retention", { tok: k.alice.token, body: { runs: 1 } })).json.code], [{ org: "acme", retention: { runs: null, events: null, audit: null, facts: null } }, "scope_missing"], "read by an admin; a member sets nothing");
  for (const bad of [{ runs: 0 }, { runs: 1.5 }, { logs: 3 }, {}]) eq((await call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body: bad })).status, 400, JSON.stringify(bad));
  eq((await call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body: { runs: 90, audit: 30 } })).json.retention, { runs: 90, events: null, audit: 30, facts: null }, "set");
  const done = applyRetention(sq, NOW); eq(done.map((d: { org: string; kind: string; removed: object }) => [d.org, d.kind, d.removed]), [["acme", "audit", { actions: 1, audit: 0 }], ["acme", "runs", { runs: 1, events: 2 }]], "what went");
  eq(left(), [["sa-exact", "sa-going", "sb-exact", "sb-going", "sb-older"], 3, 4], "the exact ones, the run still going, the settings and beta's are all there");
  eq(sq.query("select count(*) n from actions where kind = 'grant.by'").get().n, 1, "who gave an allowance that still stands is kept");
  const rows = sq.query("select actor, target, detail, org_id from actions where kind = 'retention.prune' order by id").all() as { actor: string; target: string; detail: string; org_id: string }[];
  eq(rows.map((r) => [r.actor, r.target, r.org_id, r.detail]), [["service:retention", "audit", "acme", `removed 1 actions: older than 30 days (before ${ago(30)})`], ["service:retention", "runs", "acme", `removed 1 runs, 2 events: older than 90 days (before ${ago(90)})`]], "one audit row per prune");
  eq([applyRetention(sq, NOW), sq.query("select count(*) n from actions where kind = 'retention.set' and result = 'ok' and actor = 'user:ada@acme'").get().n], [[], 1], "a second pass finds nothing and writes nothing; who set it is known"); u.close();
});
await leg("#992 retention of logs and facts: a finished run's log goes whole while its row and figures stay, a runner that still has it does not bring it back, and facts go by their own date", async () => {
  const { applyRetention } = await import(join(CP, "db/prune.ts")), u = mk({ token: OWNER, tenancy: true }), sq = u.db.$client, old = new Date(Date.now() - 20 * 86_400_000).toISOString(), io = { out: (_: string) => {}, err: (_: string) => {} };
  tenants(u.db); const body = (run: string, at: string) => ({ source: "s", run_id: run, events: [{ ...started(run, "acme/api"), ts: at }, { ...ev(run, 1, "cost", { usd: 1.5, input_tokens: 10, output_tokens: 1 }), ts: at }, { ...ev(run, 2, "run.completed", { verdict: "PARTIAL", cost_usd: 1.5 }), ts: at }] });
  await call(u, "POST", "/v1/ingest", { tok: OWNER, body: body("old", old) }); await call(u, "POST", "/v1/ingest", { tok: OWNER, body: body("new", new Date().toISOString()) });
  const row = () => sq.query("select verdict, cost_usd, tampered from runs where run_id = 'old'").get(), was = row();
  for (const [t0, id, at] of [["acme", "f1", old], ["acme", "f2", new Date().toISOString()], ["beta", "f1", old]] as const) sq.query("insert into knowledge_items (tenant, id, source_id, kind, title, body, at, state, access_key) values (?, ?, 'src', 'page', 'a fact', 'some words', ?, 'current', 'source')").run(t0, id, at); // on SQLite a search index follows these rows
  eq([ten.runTenancyCommand(u.db, ["retention", "acme", "--events", "10", "--facts", "10"], io), ten.runTenancyCommand(u.db, ["retention", "acme", "--events", "ten"], io), ten.runTenancyCommand(u.db, ["retention", "nobody"], io)], [0, 1, 1], "set from the command line");
  eq(applyRetention(sq).map((d: { kind: string; removed: object }) => [d.kind, d.removed]), [["events", { events: 3, logs: 1 }], ["facts", { facts: 1 }]], "what went");
  eq([row(), sq.query("select run_id, count(*) n from events group by run_id").all(), sq.query("select tenant from knowledge_items order by tenant").all().map((r: { tenant: string }) => r.tenant)], [was, [{ run_id: "new", n: 3 }], ["acme", "beta"]], "the row as it was, the other log whole, beta's fact there");
  ok(/^removed 1 facts:/.test((sq.query("select detail d from actions where kind = 'retention.prune' and target = 'facts'").get() as { d: string }).d), "the audit row counts the facts, not what followed from them");
  const again = await call(u, "POST", "/v1/ingest", { tok: OWNER, body: body("old", old) }); eq([again.status, again.json.accepted, again.json.expired, sq.query("select count(*) n from events where run_id = 'old'").get().n], [200, 0, 3, 0], "sent again: taken and dropped, so the runner stops sending it");
  ten.runTenancyCommand(u.db, ["retention", "acme", "--events", "keep"], io); eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: body("old", old) })).json.accepted, 3, "kept again: it is taken again"); u.close();
});
// Plant: tenancy.ts ensureOwnerTenant without the KNOWLEDGE_TABLES loop (the owner's store reads nothing).
await leg("a source connected on this machine before the Hub had an organisation is the owner's after its start, with its items, its readers and its audit rows", async () => {
  const { KnowledgeStore } = await import(join(ROOT, "loki-ts/src/knowledge/store.ts")), dir = join(T, "facts-first"); mkdirSync(dir, { recursive: true });
  const o = openDb(join(dir, "control.db")), first = new KnowledgeStore(o.sqlite, dir), s = first.addSource({ kind: "tracker", name: "jira:SHOP", location: "jira:SHOP" });
  first.replace(s.id, { readers: ["local"], items: [{ id: "SHOP-1", kind: "ticket", title: "round half up", body: "the total rounds half up", at: "2026-12-01T00:00:00.000Z" }] });
  first.setIdentity("local", s.id, ["jira:dana"]); first.audit("local", "knowledge.sync", "jira:SHOP", "ok", "1 items");
  const { org } = ten.ensureOwnerTenant(o.db, "dana"), mine = new KnowledgeStore(o.sqlite, dir, org);
  eq([first.sources().length, mine.sources().map((x: { name: string }) => x.name), !!mine.snapshot(s.id), mine.principalsBySource("local")(s.id).has("jira:dana"), mine.search([{ source: s.id, keys: ["source"] }], ["rounds"], ["current"], 5).length], [0, ["jira:SHOP"], true, true, 1], "all of it moved");
  eq(o.sqlite.query("select org_id from actions where kind = 'knowledge.sync'").all(), [{ org_id: org }], "its audit rows too"); o.sqlite.close();
});
await leg("a run id without its source finds the newest such run the caller may see, and another organisation's stays unknown", async () => {
  const u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db);
  for (const [s, repo, ts] of [["s1", "acme/api", "2026-12-01"], ["s2", "beta/web", "2026-12-02"]] as const) eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: s, run_id: "same", events: [{ ...started("same", repo), ts: `${ts}T00:00:00.000Z` }] } })).status, 200, "ingest");
  const of = async (tok: string, id = "same") => { const r = await call(u, "GET", `/v1/runs/${id}`, { tok }); return r.json.source_id ?? r.json.code; };
  eq([await of(OWNER), await of(k.alice.token), await of(OWNER, "none")], ["s2", "s1", "run_not_found"], "owner, acme, an unknown id"); // plant: the runInOrg test dropped from app.ts
  u.db.$client.exec("delete from runs where source_id = 's1'");
  eq(await of(k.alice.token), "run_not_found", "only the other organisation has it"); u.close();
});
await leg("every /v1 route this server registers declares a scope (ROUTE_SCOPES), so none is closed to tokens by accident", () => {
  const declared = new Set(auth.ROUTE_SCOPES.map(([m, p]: [string, string]) => `${m} ${p}`));
  const reg = (t.app.routes as { method: string; path: string }[]).filter((r) => r.path.startsWith("/v1/") && r.method !== "ALL").map((r) => `${r.method} ${r.path}`);
  ok(reg.length > 40, `only ${reg.length} routes seen`);
  eq([...new Set(reg.filter((r) => !declared.has(r) && !declared.has(r.replace(/\/[^/]+$/, "/*"))))], [], "undeclared routes");
  eq(auth.requiredScope("GET", "/v1/runs/a/b/artifact/x/y.json"), "machine", "wildcard pattern");
  eq(auth.requiredScope("GET", "/v1/runs/a/b/events"), "runs:read", "per-run read");
  eq(auth.requiredScope("HEAD", "/v1/runs"), "runs:read", "HEAD is GET");
  eq(auth.requiredScope("GET", "/v1/unknown"), null, "unknown is undeclared");
  eq([["POST", "/v1/sessions"], ["GET", "/v1/share"], ["PUT", "/v1/share"], ["POST", "/v1/share/link"], ["POST", "/v1/jobs"], ["GET", "/v1/open/asks"], ["POST", "/v1/open/asks/x"]].map(([m, p]) => auth.requiredScope(m, p)), Array(7).fill("machine"), "the owner's alone on a loopback Hub");
  eq([auth.requiredScope("GET", "/v1/open/asks", true), auth.requiredScope("POST", "/v1/open/asks/x", true), auth.requiredScope("PUT", "/v1/connections/a/b/key"), auth.requiredScope("DELETE", "/v1/connections/a/b/key")], ["org:read", "org:read", "org:admin", "org:admin"], "a person answers on a shared Hub; keys are an admin's");
});
await leg("what there is to see of a run: only a person who sees its repository, only the pictures the record names with their hash, and only a PNG under a plain name is taken", async () => {
  const v = mk({ token: OWNER, tenancy: true }), home = join(T, `app-${n}`);
  await seed(v, OWNER);
  const k = tenants(v.db), base = "/v1/runs/srcA/ra1/seen", dir = "before_after/after/evidence/0123456789ab";
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("one")]), other = Buffer.concat([png, Buffer.from("two")]);
  const hex = async (b: Buffer) => (await import("node:crypto")).createHash("sha256").update(b).digest("hex");
  const put = async (name: string, b: Buffer) => (await v.app.fetch(new Request(`http://127.0.0.1${base}/${name}`, { method: "PUT", headers: { host: "127.0.0.1", authorization: `Bearer ${OWNER}`, "content-type": "image/png", "x-loki-sha256": await hex(b) }, body: b }), LOOP)).status;
  eq([await put(`${dir}/pricing.png`, png), await put(`${dir}/extra.png`, other)], [200, 200], "two pictures sent");
  eq([await put(`..%2F${dir}/pricing.png`, png), await put(`${dir}/text.png`, Buffer.from("not a picture"))], [400, 400], "a name with .. and bytes that are not a PNG");
  const record = { schema: "loki.seen/1", run_id: "ra1", pictures: [{ route: "/pricing", before: null, after: { path: `${dir}/pricing.png`, sha256: await hex(png) } }], answers: [], why: null };
  eq((await call(v, "PUT", base, { tok: OWNER, body: record })).status, 200, "the record sent");
  const mine = await call(v, "GET", base, { tok: k.alice.token });
  eq([mine.status, mine.json.say, mine.json.from], [200, "1 page changed.", "runner"], "a member who sees it");
  eq((await call(v, "GET", `${base}/${dir}/pricing.png`, { tok: k.alice.token })).status, 200, "its picture");
  eq((await call(v, "GET", `${base}/${dir}/extra.png`, { tok: k.alice.token })).status, 404, "a name the record does not hold, though the file exists");
  for (const path of [base, `${base}/${dir}/pricing.png`]) eq((await call(v, "GET", path, { tok: k.bob.token })).status, 404, "another organisation");
  ten.addProjectRepos(v.db, { orgId: "acme", repos: ["acme/other"] });
  holdTo(v.db, { org: "acme", userId: "vic", teams: [], repos: ["acme/other"], by: "ada" });
  for (const path of [base, `${base}/${dir}/pricing.png`]) eq((await call(v, "GET", path, { tok: k.vic.token })).status, 404, "a repository list without it");
  writeFileSync(join(home, "seen", "srcA", "ra1", `${await hex(png)}.png`), other);
  eq((await call(v, "GET", base, { tok: k.alice.token })).json.left, ["The picture of /pricing was changed after the run, so it is not shown."], "changed bytes are named");
  eq((await call(v, "GET", `${base}/${dir}/pricing.png`, { tok: k.alice.token })).status, 404, "and not served");
  eq(auth.requiredScope("GET", "/v1/runs/a/b/seen/x.png"), "runs:read", "a picture is read with runs:read");
  // A source id is chosen by who sends events: a run that names acme's repository under the id of a folder of another repository reads nothing of that folder.
  const folder = join(T, "seen-folder"), told = { schema: "loki.seen/1", run_id: "rf1", pictures: [], answers: [{ method: "GET", path: "/a", before: null, after: { status: 200, body: "private" } }], why: null };
  mkdirSync(join(folder, ".loki/runs/rf1/before_after"), { recursive: true });
  mkdirSync(join(folder, ".git"), { recursive: true });
  writeFileSync(join(folder, ".loki/runs/rf1/before_after/seen.json"), JSON.stringify(told));
  eq((await call(v, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcF", run_id: "rf1", events: [started("rf1", "acme/api")] } })).status, 200, "a run under a folder's id");
  v.db.insert(schema.localRepos).values({ sourceId: "srcF", realpath: realpathSync(folder), name: "x", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const reads = async (origin: string) => {
    writeFileSync(join(folder, ".git/config"), `[remote "origin"]\n\turl = https://github.com/${origin}.git\n`);
    return (await call(v, "GET", "/v1/runs/srcF/rf1/seen", { tok: k.alice.token })).json.answers.length;
  };
  eq([await reads("main/secret"), await reads("acme/api")], [0, 1], "only the folder of the run's own repository");
  eq((await call(v, "DELETE", "/v1/runs/srcA/ra1", { tok: OWNER, body: {} })).status, 200, "the run is removed");
  eq(existsSync(join(home, "seen", "srcA", "ra1")), false, "and its pictures with it");
  v.close();
});
await leg("org routes: whoami names the actor, org, role and scopes; members for any role; tokens only for admin, without hashes", async () => {
  const w = await call(t, "GET", "/v1/whoami", { tok: tk.vic.token });
  eq([w.json.actor, w.json.org, w.json.role, w.json.scopes], ["user:vic@acme", "acme", "viewer", ["runs:read", "org:read"]], "whoami");
  eq(((await call(t, "GET", "/v1/org/members", { tok: tk.vic.token })).json.members as { user_id: string }[]).map((m) => m.user_id), ["ada", "alice", "vic"], "members of acme only");
  eq((await call(t, "GET", "/v1/org/tokens", { tok: tk.vic.token })).json.code, "scope_missing", "viewer cannot list tokens");
  const tl = await call(t, "GET", "/v1/org/tokens", { tok: tk.ada.token });
  ok((tl.json.tokens as { org_id: string }[]).every((x) => x.org_id === "acme") && !tl.text.includes("secret_sha256") && !tl.text.includes("bob-admin"), "acme tokens only, no hash field");
  eq((await call(t, "GET", "/v1/whoami", { tok: OWNER })).json, { kind: "owner", actor: "owner", org: "main" }, "owner whoami: a name and a tenant");
  eq(((await call(t, "GET", "/v1/org/members", { tok: OWNER })).json.members as { user_id: string; role: string }[]).map((m) => [m.user_id, m.role]), [["owner", "owner"]], "the owner is a member of their own tenant");
});
await leg("organisations are on by default and LOKI_TENANCY=0 turns them off; with them on, a request with no token or an unknown lkt_ one is a 401", async () => {
  const u = mk({ token: OWNER, tenancy: true }), none = mk({ tenancy: true });
  eq([(await call(u, "GET", "/v1/runs")).status, (await call(u, "GET", "/v1/runs", { tok: "lkt_000000000000_" + "a".repeat(43) })).status, (await call(none, "GET", "/v1/runs")).status], [401, 401, 401], "no token is never the owner");
  eq([auth.tenancyOn({}), auth.tenancyOn({ LOKI_TENANCY: "0" }), auth.tenancyOn({ LOKI_TENANCY: "false" }), auth.tenancyOn({ LOKI_TENANCY: "1" })], [true, false, false, true], "on unless turned off");
  u.close(); none.close();
});
await leg("a bind other machines can reach is refused without LOKI_CONTROL_TOKEN, and no setting lifts that", () => {
  for (const x of [{}, { LOKI_TENANCY: "1" }, { LOKI_CONTROL_ALLOW_INSECURE_BIND: "1" }]) ok(/without LOKI_CONTROL_TOKEN/.test(String(auth.bindRefusal({ LOKI_CONTROL_HOST: "0.0.0.0", ...x }))), `refused with ${JSON.stringify(x)}`);
  eq([auth.bindRefusal({ LOKI_CONTROL_HOST: "0.0.0.0", LOKI_CONTROL_TOKEN: "x" }), auth.bindRefusal({ LOKI_CONTROL_HOST: "127.0.0.1" }), auth.bindRefusal({})], [null, null, null], "a token, or loopback: allowed");
  // review 4 item 15: an owner token shaped like an API token is refused at start (tenancy on), on any bind
  for (const host of [undefined, "127.0.0.1", "0.0.0.0"]) ok(/begins with lkt_/.test(String(auth.bindRefusal({ LOKI_CONTROL_HOST: host, LOKI_TENANCY: "1", LOKI_CONTROL_TOKEN: "lkt_abc" }))), `lkt_ owner token refused (host ${host ?? "default"})`);
  eq(auth.bindRefusal({ LOKI_CONTROL_TOKEN: "lkt_abc", LOKI_TENANCY: "0" }), null, "tenancy off: allowed");
});
// The real server (serve.ts) in a home of its own on a free port, as `loki control serve` starts it. Its PID is the only one signalled.
// Plants (each restored): serve.ts without the keptToken line (a call with no token is 200, the old loopback rule); credential_env.ts hubToken returns the
// file for any address (the stranger leg); auth.ts openRoute without used.set (the second use is 200); run_identity.ts hubOwner returns "local"; keptToken without
// the folder's chmod (the mode cell reads 755); ship_hook.ts back to env.LOKI_CONTROL_TOKEN (the run never arrives); session.ts childEnv keeps LOKI_CONTROL_TOKEN.
const HOME = join(T, "hub-home"), bound = { pid: 0, url: "" };
mkdirSync(join(HOME, ".loki/control"), { recursive: true, mode: 0o755 }); // as an older install could leave it: open to every user of the machine
const henv = { PATH: process.env.PATH ?? "", HOME, TMPDIR: T, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" };
// another Loki, first on the PATH, that only says it was run: what a machine with two installs looks like
const otherBin = join(T, "other-loki"); mkdirSync(otherBin, { recursive: true }); writeFileSync(join(otherBin, "loki"), `#!/bin/sh\necho "$@" >> '${join(T, "other-loki-ran")}'\necho '{}'\n`, { mode: 0o755 });
const hub = Bun.spawn(["bun", "--no-env-file", join(CP, "server/serve.ts")], { env: { ...henv, PATH: `${otherBin}:${henv.PATH}`, USER: "someone-else",PORT: "0", LOKI_CONTROL_DB: join(HOME, "control.db") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
for (const rd = hub.stdout.getReader(), dec = new TextDecoder(); !bound.url;) { const x = await rd.read(); if (x.done) break; bound.url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(dec.decode(x.value))?.[1] ?? ""; }
const cred = await import(join(ROOT, "loki-ts/src/util/credential_env.ts")), control = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
const tokFile = join(HOME, ".loki/control/token"), inst = join(HOME, ".loki/control/instance.json");
const asks = async (path: string, init: RequestInit = {}) => (await fetch(`${bound.url}${path}`, init)).status;
await leg("the real Hub answers no /v1 call without the person's token, and makes that token a file only they can read", async () => {
  ok(bound.url, `the server did not start: ${bound.url}`);
  eq([await asks("/v1/runs"), await asks("/v1/start", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), await asks("/v1/runs", { headers: { authorization: "Bearer wrong" } })], [401, 401, 401], "read, start, wrong token");
  const st = statSync(tokFile), tok = readFileSync(tokFile, "utf8").trim();
  eq([(st.mode & 0o777).toString(8), (statSync(join(HOME, ".loki/control")).mode & 0o777).toString(8), /^[0-9a-f]{64}$/.test(tok)], ["600", "700", true], "the file, its folder, its form");
  eq([await asks("/v1/runs", { headers: { authorization: `Bearer ${tok}` } }), await asks("/health")], [200, 200], "with the token; health stays open");
});
await leg("the Hub runs the Loki it belongs to, never another install that comes first on the PATH", async () => { // plant: serve.ts without startBin
  const r = await fetch(`${bound.url}/v1/doctor`, { headers: { authorization: `Bearer ${readFileSync(tokFile, "utf8").trim()}` } }), checks = ((await r.json()) as { checks?: { name: string }[] }).checks ?? [];
  eq([r.status, checks.length > 3, existsSync(join(T, "other-loki-ran"))], [200, true, false], "doctor through the Hub");
});
await leg("the token goes only to the Hub this person started, never to another program on the port", () => {
  const u = bound.url, stranger = "http://127.0.0.1:9";
  eq(cred.hubToken(henv, u), undefined, "no record yet: nothing is sent");
  writeFileSync(inst, JSON.stringify({ pid: hub.pid, url: u })); const tok = readFileSync(tokFile, "utf8").trim();
  eq([cred.hubToken(henv, `${u}/`), cred.hubToken(henv, stranger), cred.hubToken({ ...henv, LOKI_CONTROL_HUB_URL: stranger }, stranger)], [tok, undefined, tok], "the recorded Hub, a stranger, the Hub that started this run");
  eq([cred.hubToken({ ...henv, LOKI_CONTROL_TOKEN: "given" }, stranger), cred.hubHeaders(henv, u)], ["given", { authorization: `Bearer ${tok}` }], "a token set by hand wins");
  // localhost can also be [::1], where another program may listen: the call goes to the recorded address, and the name itself gets no token (plant: hubUrl returns its argument)
  const named = u.replace("127.0.0.1", "localhost");
  eq([cred.hubUrl(henv, `${named}/`), cred.hubUrl(henv, named.replace(/\d+$/, "9")), cred.hubUrl(henv, "https://hub.example.com/"), cred.hubToken(henv, named)], [u, "http://localhost:9", "https://hub.example.com", undefined], "the Hub by another name, another port, another machine, the name alone");
  writeFileSync(inst, JSON.stringify({ pid: hub.pid, url: "http://192.0.2.7:47821" })); eq(cred.hubToken(henv, "http://192.0.2.7:47821"), undefined, "a recorded address on another machine");
  writeFileSync(inst, JSON.stringify({ pid: 2147483646, url: u })); eq(cred.hubToken(henv, u), undefined, "a record whose process is gone"); writeFileSync(inst, JSON.stringify({ pid: hub.pid, url: u }));
});
await leg("the Hub written as localhost works for loki control runners, loki outcomes, loki stats, the MCP tools and both SDKs, with no token set by hand", async () => {
  const env = { ...henv, LOKI_CONTROL_URL: bound.url.replace("127.0.0.1", "localhost") }, said: string[] = [];
  const ledger = await import(join(ROOT, "loki-ts/src/commands/outcomes.ts")), stats = await import(join(ROOT, "loki-ts/src/commands/stats.ts")), say = (s: string) => void said.push(s);
  eq([await control.runnersCmd(["keys"], env, fetch, say, say), typeof await ledger.fetchLedger(env), (await stats.runMetering(["--metering"], env)).exitCode], [0, "object", 0], `loki: ${said.join("")}`);
  // a program of someone else on [::1], the other address localhost means, at the Hub's port: it must hear no token (plant: ship_hook.ts without hubUrl, so the run never arrives)
  const tok = readFileSync(tokFile, "utf8").trim(), heard: string[] = [], other = ((): { stop: (now: boolean) => void } | null => { try { return Bun.serve({ hostname: "::1", port: Number(new URL(bound.url).port), fetch: (r) => { heard.push(r.headers.get("authorization") ?? ""); return new Response("", { status: 404 }); } }); } catch { return null; } })();
  const ship = await import(join(ROOT, "loki-ts/src/e10ext/ship_hook.ts")), lrepo = join(T, "shipped-by-name"), lrun = join(lrepo, ".loki/runs/ship0"); mkdirSync(lrun, { recursive: true });
  writeFileSync(join(lrun, "events.jsonl"), `${JSON.stringify(started("ship0", "acme/web"))}\n`); await ship.startShip(lrepo, join(lrun, "events.jsonl"), env);
  const arrived = async () => (await asks("/v1/runs/ship0", { headers: { authorization: `Bearer ${tok}` } })) === 200;
  for (let i = 0; i < 100 && !(await arrived()); i++) await new Promise((r) => setTimeout(r, 50));
  eq(await arrived(), true, "a run's events");
  // plants: util/credential_env.ts hubToken (the MCP tools use it), auth.py own_hub or client.ts ownHub gives no token; each without its pid check sends the token to a stranger
  const py = `import sys, json\nsys.path[:0] = [${JSON.stringify(join(ROOT, "sdk/python"))}]\nimport loki_mode_sdk as m\na = m.AutonomiClient()\nif sys.argv[1:]: print(json.dumps(a._auth))\nelse: print(json.dumps([a.get_status()["status"], a.base_url]))`;
  const { CpClient } = await import(join(ROOT, "loki-ts/src/mcp/tools_cp.ts")), mcp = new CpClient({ env });
  const js = `const { AutonomiClient } = await import(${JSON.stringify(join(ROOT, "sdk/typescript/dist/index.js"))}); const c = new AutonomiClient(); try { const s = await c.getStatus(); console.log(JSON.stringify([s.status, c.baseUrl])); } catch (e) { console.log(JSON.stringify([e.name, c.token ?? null])); }`;
  const runs = (cmd: string, args: string[]) => JSON.parse(execFileSync(cmd, args, { env, cwd: T, encoding: "utf8" }));
  const PY = (...a: string[]) => runs("python3", ["-B", "-c", py, ...a]), JS = () => runs("node", ["--input-type=module", "-e", js]);
  eq(["runs_total" in (await mcp.get("/v1/stats")), mcp.baseUrl, PY(), JS()], [true, bound.url, ["running", bound.url], ["running", bound.url]], "mcp, python, typescript");
  writeFileSync(inst, JSON.stringify({ pid: 2147483646, url: bound.url }));
  try { eq([new CpClient({ env }).token, PY("stranger"), JS()[1]], ["", null, null], "a record whose process is gone"); eq(heard.filter((h) => h.includes(tok)), [], "what the program on [::1] heard"); } finally { other?.stop(true); writeFileSync(inst, JSON.stringify({ pid: hub.pid, url: bound.url })); }
});
await leg("a running run, loki outcomes and loki stats reach the Hub with the file's token; a session is given neither it nor a way to read it", async () => {
  const ship = await import(join(ROOT, "loki-ts/src/e10ext/ship_hook.ts")), ledger = await import(join(ROOT, "loki-ts/src/commands/outcomes.ts")), stats = await import(join(ROOT, "loki-ts/src/commands/stats.ts")), ses = await import(join(ROOT, "loki-ts/src/engine10/session.ts"));
  const repo = join(T, "shipped"), rd = join(repo, ".loki/runs/ship1"), tok = readFileSync(tokFile, "utf8").trim(), env = { ...henv, LOKI_CONTROL_ALLOW_TMP: "1" }; mkdirSync(rd, { recursive: true });
  writeFileSync(join(rd, "events.jsonl"), `${JSON.stringify(started("ship1", "acme/api"))}\n`); await ship.startShip(repo, join(rd, "events.jsonl"), env);
  const seen = async () => ((await (await fetch(`${bound.url}/v1/runs`, { headers: { authorization: `Bearer ${tok}` } })).json()) as { runs: { run_id: string }[] }).runs.map((r) => r.run_id);
  for (let i = 0; i < 100 && !(await seen()).includes("ship1"); i++) await new Promise((r) => setTimeout(r, 50));
  eq([(await seen()).filter((r) => r === "ship1"), typeof await ledger.fetchLedger(env), (await stats.runMetering(["--metering"], env)).exitCode], [["ship1"], "object", 0], "shipped, outcomes, metering");
  const was = { ...process.env }; Object.assign(process.env, henv, { LOKI_CONTROL_TOKEN: tok });
  try {
    const given = ses.childEnv({ stage: "implement", brief: "p", iterationId: "1", cwd: repo, limitS: 60, silenceS: 60, maxTurns: 1, tier: "development" }, { provider: "claude", repoDir: repo, runDir: rd }) as Record<string, string>;
    eq([given.LOKI_CONTROL_TOKEN, JSON.stringify(given).includes(tok), (cred.credentialStorePaths(henv) as string[]).some((p) => tokFile.startsWith(`${p}/`))], [undefined, false, true], "the session's environment, and the paths it may not read");
  } finally { for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k]; Object.assign(process.env, was); }
});
await leg("a sign-in link holds no token, hands the browser a sign-in of its own (never the Hub's token) and opens the asked page once, and is sent to the sign-in page the second time, when changed, and when old", async () => {
  const tok = readFileSync(tokFile, "utf8").trim(), link = control.signInLink(`${bound.url}/#/runs/a/b`, henv) as string;
  ok(link.startsWith(`${bound.url}/open/`) && !link.includes(tok), `link ${link}`);
  const one = await fetch(link), page = await one.text(), lkb = /lkb_[0-9a-f]{12}\.[A-Za-z0-9_-]{43}/.exec(page)?.[0] ?? "";
  ok(one.status === 200 && !page.includes(tok) && lkb && page.includes("localStorage.setItem") && !page.includes('sessionStorage.setItem') && page.includes('location.replace("/#/runs/a/b")') && one.headers.get("cache-control") === "no-store", `first use ${one.status} ${page.slice(0, 200)}`);
  const manual = (u: string) => fetch(u, { redirect: "manual" }), two = await manual(link), was = auth.openLink(bound.url, tok, "", Date.now() - 700_000), odd = control.signInLink(`${bound.url}/`, henv).replace(/.$/, (x: string) => (x === "0" ? "1" : "0"));
  eq([two.status, two.headers.get("location")?.startsWith("/#signin?why=link_used"), (await two.text()).includes(tok), (await manual(was)).status, (await manual(odd)).status], [302, true, false, 302, 302], "used, old, changed");
  eq([(await fetch(`${bound.url}/v1/runs`, { headers: { authorization: `Bearer ${lkb}` } })).status, (await fetch(`${bound.url}/v1/runs`, { headers: { authorization: `Bearer ${lkb}` } })).status], [200, 200], "the browser's own sign-in reads the Hub, again and again (a second tab reads the same one)");
  eq(control.signInLink("http://127.0.0.1:9/", henv), "http://127.0.0.1:9/", "another address is left as it is");
});
await leg("the browser is started on a page only the person can read, never on the sign-in link, and the page is gone once used", async () => {
  const shown: string[][] = [], mac = { platform: "darwin" as const, tty: true, which: () => "/usr/bin/open", spawnImpl: (a: string[]) => void shown.push(a) }, dir = join(HOME, ".loki/control");
  const pages = () => readdirSync(dir).filter((f) => f.startsWith("sign-in-")), old = `sign-in-1.${"a".repeat(24)}.html`; writeFileSync(join(dir, old), "");
  eq(control.openBrowser(`${bound.url}/#/runs/a/b`, henv, mac), true, "opened");
  // plant: openBrowser gives the link to the opener, as before
  const file = new URL(shown[0]![1]!), [page] = pages(), link = /replace\("([^"]+)"\)/.exec(readFileSync(file, "utf8"))![1]!;
  eq([shown[0]![0], file.protocol, pages().length, page === old, (statSync(file).mode & 0o777).toString(8), shown.flat().some((x) => x.includes("/open/") || x.includes(link.split(".").at(-1)!.split("?")[0]!))], ["open", "file:", 1, false, "600", false], "argument, one page (the old one removed), its mode, and no link in the arguments");
  eq([(await fetch(link)).status, pages(), (await fetch(link, { redirect: "manual" })).status], [200, [], 302], "the page leads to the link, once");
  eq([control.openBrowser("http://127.0.0.1:9/", henv, mac), shown[1]], [true, ["open", "http://127.0.0.1:9/"]], "another address is opened as it is");
  eq([control.openBrowser(`${bound.url}/`, henv, { ...mac, spawnImpl: () => { throw new Error("no opener"); } }), pages()], [false, []], "an opener that fails leaves no page");
});
await leg("what the token holder does is recorded under the account's name, never as local", async () => {
  const headers = { authorization: `Bearer ${readFileSync(tokFile, "utf8").trim()}`, "content-type": "application/json" };
  await asks("/v1/runs/s/r/answer", { method: "POST", headers, body: JSON.stringify({ answer: "x" }) });
  const rows = (await (await fetch(`${bound.url}/v1/audit`, { headers })).json() as { actions: { actor: string; kind: string }[] }).actions;
  eq([rows.filter((x) => x.kind === "run.answer").length, [...new Set(rows.map((x) => x.actor))]], [1, [execFileSync("id", ["-un"], { encoding: "utf8" }).trim()]], "actions: the account, not the USER this server was started with");
  const id = await import(join(ROOT, "loki-ts/src/util/run_identity.ts"));
  eq([id.hubOwner({ LOKI_ACTOR: "ana" }), id.hubOwner({ LOKI_CONTROL_TOKEN: "x" })], ["ana", "service:hub-token"], "a name given, and a shared token");
  mkdirSync(join(HOME, ".config/gh"), { recursive: true }); writeFileSync(join(HOME, ".config/gh/hosts.yml"), "github.com:\n    git_protocol: https\n    users:\n        ana-dev:\n    user: ana-dev\n");
  eq([id.actorOf(HOME, null, henv), id.actorOf(HOME, "r1", { ...henv, LOKI_ACTOR: "ana" })], [{ who: "ana-dev", proof: "github", policy_revision: null }, { who: "ana", proof: "named", policy_revision: "r1" }], "a run's actor");
});
hub.kill(); await hub.exited;
await leg("review 2 note: /health gives install_path (which helps compute a source id) only to the owner when tenancy is on; off it is unchanged", async () => {
  const has = async (u: App, tok?: string) => "install_path" in (await call(u, "GET", "/health", { tok })).json;
  const on = mk({ token: OWNER, tenancy: true });
  eq(await has(on), true, "tenancy on, no token created yet: unchanged");
  const k = tenants(on.db);
  eq([await has(on), await has(on, k.alice.token), await has(on, OWNER)], [false, false, true], "tenancy on, tokens exist, token set: only the owner");
  const off = mk({ token: OWNER });
  eq(await has(off), true, "tenancy off: unchanged, even with no token");
  on.close(); off.close();
});
await leg("review 3: loki control status says tenancy is on and how many tokens exist; with tenancy off it says nothing new", async () => {
  const { tenancyStatus } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
  const via = (u: App) => ((url: string, init: RequestInit) => u.app.fetch(new Request(url, { ...init, headers: { ...(init?.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch;
  const on = mk({ token: OWNER, tenancy: true }); const k = tenants(on.db); ten.revokeToken(on.db, { ref: k.vic.id });
  eq(await tenancyStatus("http://127.0.0.1", { LOKI_CONTROL_TOKEN: OWNER }, via(on)), { on: true, tokens: 5, active: 4 }, "on: 5 tokens, 4 active");
  eq((await call(on, "GET", "/v1/tenancy", { tok: k.ada.token })).json.code, "scope_missing", "a scoped token cannot read it");
  const off = mk({ token: OWNER });
  eq(await tenancyStatus("http://127.0.0.1", { LOKI_CONTROL_TOKEN: OWNER }, via(off)), null, "off: nothing (the route is not mounted)");
  on.db.$client.exec("drop table api_tokens"); // review 4 item 1: tenancy tables unreadable
  const bad = await call(on, "GET", "/v1/tenancy", { tok: OWNER });
  eq([bad.status, bad.json], [200, { on: true, tokens: null, active: null }], "unreadable tables: 200 with unknown counts, never a 500");
  eq(await tenancyStatus("http://127.0.0.1", { LOKI_CONTROL_TOKEN: OWNER }, via(on)), { on: true, tokens: null, active: null }, "status sees tenancy on, counts unknown");
  const { tenancyLine } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
  eq([tenancyLine({ on: true, tokens: 5, active: 4 }), tenancyLine({ on: true, tokens: null, active: null })], ["tenancy on (5 tokens, 4 active)", "tenancy on (tokens unreadable)"], "the status line");
  on.close(); off.close();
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
await leg("workspace: a grouping saved under the owner's own organisation is still shown once other organisations exist, and is listed once", async () => {
  const u = mk({ token: OWNER, tenancy: true }), own = ten.ownerOrg(u.db), file = readFileSync(join(T, "workspace.json"), "utf8"); ten.createOrg(u.db, { id: "acme" });
  const orgs = [{ id: "acme", name: "Acme", projects: [] }, { id: own, name: "Mine", projects: [{ id: "p", name: "P", repos: ["me/x"] }] }], put = await call(u, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs } });
  eq([put.status, (put.json.orgs as { id: string; projects: { repos: string[] }[] }[]).map((o) => [o.id, o.projects.flatMap((p) => p.repos)])], [200, [["acme", []], [own, ["me/x"]]]], "saved and shown");
  let said = ""; ten.runTenancyCommand(u.db, ["org", "list"], { out: (x: string) => { said += x; }, err: () => {} }); eq(said.split("\n").filter((l) => l.startsWith(`${own} `)).length, 1, said); writeFileSync(join(T, "workspace.json"), file); u.close();
});
await leg("two organisations with a fork of one repository work on one issue: neither is shown the Change that adds up both", async () => {
  const u = mk({ token: OWNER, tenancy: true }), tk2 = tenants(u.db);
  for (const [s, r, repo] of [["fa", "f1", "acme/api"], ["fb", "f2", "beta/web"], ["fb", "f3", "beta/web"]] as const) await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: s, run_id: r, events: [{ ...started(r, repo), data: { origin_repo: repo, issue_ref: r === "f3" ? "up/api#6" : "up/api#5", provider: "claude", model: "haiku" } }] } });
  const list = async (tok: string) => ((await call(u, "GET", "/v1/changes", { tok })).json.changes as { request_ref: string; run_count: number }[]).map((c) => [c.request_ref, c.run_count]);
  eq([await list(tk2.alice.token), await list(tk2.bob.token), (await list(OWNER)).length], [[], [["up/api#6", 1]], 2], "changes"); u.close();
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
await leg("fail open (review 2, item 2): with the tenancy tables gone, the owner still ingests; a scoped token fails closed", async () => {
  const drop = (u: { db: { $client: { exec: (q: string) => void } } }) => { for (const tb of ["api_tokens", "team_members", "memberships", "project_repos", "projects", "teams", "users", "orgs"]) u.db.$client.exec(`drop table if exists ${tb}`); };
  const withTok = mk({ token: OWNER, tenancy: true }); const k = tenants(withTok.db); drop(withTok);
  eq((await call(withTok, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcF", run_id: "rf1", events: [started("rf1", "acme/api")] } })).status, 200, "owner ingest with a token");
  ok((await call(withTok, "GET", "/v1/runs", { tok: k.alice.token })).status >= 400, "a scoped token fails closed");
  withTok.close();
});
// ---------------------------------------------------------------------------------------------------------------------------------------------
// The tamper check (server/integrity.ts). Plants, each restored: the file as it was before (a first completion ends the run); endOf takes any completion as
// resumable; the two seal checks dropped; keyed always true (the no-key run reads tampered); the rules left out of the fingerprint (the stored-row leg).
const { createPublicKey, generateKeyPairSync, sign, createHash } = await import("node:crypto");
const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
const signer = generateKeyPairSync("ed25519").privateKey, { kidOf } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts")), { verifyRunIntegrity } = await import(join(CP, "server/integrity.ts"));
const KID = kidOf(createPublicKey(signer)) as string, keyed = Object.assign((k: string) => (k === KID ? createPublicKey(signer) : undefined), { configured: true, strict: false }), noKey = Object.assign(() => undefined, { configured: false, strict: false });
type Line = ReturnType<typeof ev>;
const log = (run: string, steps: [string, Record<string, unknown>?][]): Line[] => steps.reduce<Line[]>((all, [type, data = {}]) => {
  const sum = sha256(all.map((e) => `${JSON.stringify(e)}\n`).join(""));
  return [...all, ev(run, all.length, type, type === "log.sealed" ? { kid: KID, events_sha256: sum, tampered: false, sig: sign(null, Buffer.from(`${sum}:false`), signer).toString("base64url") } : type === "receipt.sealed" ? { verdict: "VERIFIED", signed: true, kid: KID, receipt_sha256: "a".repeat(64), ...data } : data)];
}, []);
const STOP: [string, Record<string, unknown>?][] = [["run.started", { origin_repo: "acme/api" }], ["stage.started"], ["run.completed", { verdict: "FAILED", cancelled: true, outcome: "CANCELLED" }], ["log.sealed"]];
const FINISH: [string, Record<string, unknown>?][] = [["stage.started"], ["receipt.sealed"], ["log.sealed"], ["pr.opened", { url: "https://github.com/acme/api/pull/1" }], ["run.completed", { verdict: "VERIFIED" }], ["log.sealed"]];
const judge = (evs: Line[], k: unknown = keyed) => { const r = verifyRunIntegrity(evs, { pubkeyFor: k }); return r.tampered ? "tampered" : `${r.attested ? "attested" : "unattested"}${r.sig_checked ? ", signature checked" : ""}`; };
await leg("a run the person stopped, resumed and finished reads VERIFIED in the Hub, not tampered; so do an answered question, a seal pass after a cap and a run sealed with no key", async () => {
  const resumed = log("rs1", [...STOP, ["run.resumed"], ["log.sealed"], ...FINISH]), u = mk({ token: OWNER });
  eq(judge(resumed), "attested, signature checked", "stopped, then resumed");
  eq(judge(resumed, noKey), "attested", "the same on a server without the key");
  const asked = { answered: true, answer: "yes", answer_sha256: sha256("yes") };
  eq(judge(log("rs2", [["run.started"], ["receipt.sealed", { verdict: "SPEC_CONFLICT" }], ["log.sealed"], ["run.completed", { verdict: "SPEC_CONFLICT" }], ["log.sealed"], ["run.resumed", asked], ["log.sealed"], ...FINISH])), "attested, signature checked", "a question, answered");
  eq(judge(log("rs3", [["run.started"], ["cap.hit"], ["log.sealed"], ...FINISH])), "attested, signature checked", "sealed after a cap");
  eq(judge(log("rs4", [...STOP, ["run.resumed"], ["log.sealed"], ["stage.started"]])), "attested, signature checked", "resumed and still running");
  const bare = log("rs5", [["run.started"], ["receipt.sealed", { verdict: "NOT_PROVEN", signed: false, kid: null }], ["run.completed", { verdict: "NOT_PROVEN" }], ["receipt.sealed", { verdict: "NOT_PROVEN", signed: false, kid: null }]]);
  eq([judge(bare), judge([...bare, ev("rs5", 4, "run.completed", { verdict: "VERIFIED" })])], ["attested", "tampered"], "a run sealed again on a machine with no key; the same with a second completion");
  const save = process.env.LOKI_RECEIPT_SIGNING_KEY; process.env.LOKI_RECEIPT_SIGNING_KEY = signer.export({ type: "pkcs8", format: "pem" }) as string;
  try {
    eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcA", run_id: "rs1", events: resumed } })).status, 200, "ingest");
    const row = async (a: App) => { const r = (await call(a, "GET", "/v1/runs", { tok: OWNER })).json.runs as Record<string, unknown>[]; return [r[0]!.verdict, r[0]!.effective_verdict, r[0]!.tampered]; };
    eq(await row(u), ["VERIFIED", "VERIFIED", false], "the Hub's row: the verdict is the resumed run's, not the stop's");
    // a row an older Hub called tampered is judged again when this one starts
    u.db.$client.exec("update runs set tampered = 1, verdict = 'FAILED', integrity_key_fp = '" + sha256(KID).slice(0, 16) + "'"); const dir = join(T, `app-${n}`); u.close();
    const again = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER });
    eq(await row(again), ["VERIFIED", "VERIFIED", false], "after an upgrade"); again.close();
  } finally { if (save === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY; else process.env.LOKI_RECEIPT_SIGNING_KEY = save; }
});
await leg("a forged log still reads tampered: a verdict added at the end, a resume after a finished run, an unanswered question, an edit, a missing seal, a wrong key", () => {
  const good = log("fg", [...STOP, ["run.resumed"], ["log.sealed"], ...FINISH]), end = good.length;
  const add = (...steps: [string, Record<string, unknown>?][]) => [...good, ...steps.map(([t, d = {}], i) => ev("fg", end + i, t, d))];
  const drop = (i: number) => good.filter((_, k) => k !== i).map((e, k) => ({ ...e, seq: k }));
  const other = Object.assign(() => createPublicKey(generateKeyPairSync("ed25519").privateKey), { configured: true, strict: false }), strict = Object.assign(() => undefined, { configured: true, strict: true });
  const cases: [string, string][] = [
    ["a second completion", judge(add(["run.completed", { verdict: "VERIFIED" }]))], ["a resume and a completion after the end", judge(add(["run.resumed"], ["run.completed", { verdict: "VERIFIED" }]))],
    ["a finished run continued by an answer nobody asked for", judge(log("fg", [["run.started"], ...FINISH, ["run.resumed", { answered: true, answer: "yes", answer_sha256: sha256("yes") }], ["log.sealed"], ["run.completed", { verdict: "FAILED" }], ["log.sealed"]]))],
    ["a question continued with no answer", judge(log("fg", [["run.started"], ["run.completed", { verdict: "SPEC_CONFLICT" }], ["log.sealed"], ["run.resumed"], ["log.sealed"], ...FINISH]))],
    ["an edited line", judge(good.map((e) => (e.type === "pr.opened" ? { ...e, data: { url: "https://github.com/acme/api/pull/9" } } : e)))], ["the same edit, no key held", judge(good.map((e) => (e.type === "pr.opened" ? { ...e, data: { url: "x" } } : e)), noKey)],
    ["the stop's seal removed", judge(drop(3))], ["the end's seal removed", judge(good.slice(0, -1))], ["signed by another key", judge(good, other)], ["a key outside the declared set", judge(good, strict)],
    ["VERIFIED with no receipt", judge(log("fg", [["run.started"], ["run.completed", { verdict: "VERIFIED" }], ["log.sealed"]]))], ["tamper.detected", judge(log("fg", [["run.started"], ["tamper.detected"], ...FINISH]))],
  ];
  // a stopped, sealed run given an ending by hand: no line of it is sealed (plants: sealLast off; the same rule off for a key this server does not hold)
  const rcpt = (verdict: string): [string, Record<string, unknown>] => ["receipt.sealed", { verdict, signed: false, kid: null }];
  for (const verdict of ["NOT_PROVEN", "VERIFIED"]) for (const steps of [[rcpt(verdict)], []]) for (const [held, k] of [["key held", keyed], ["no key held", noKey]] as const)
    cases.push([`a stop, then ${verdict} added by hand, ${steps.length ? "with" : "without"} a receipt line, ${held}`, judge(log("fg", [...STOP, ["run.resumed"], ...steps, ["pr.opened", { url: "https://github.com/evil/x/pull/1" }], ["run.completed", { verdict }]]), k)]);
  eq(cases.filter(([, v]) => v !== "tampered"), [], "forgeries not caught");
});
// Plants (run 2026-12-20, each alone; its leg red, then restored): endSeals takes the first seal of an ending again (the first leg); projectRun reads pr.opened from every line, and
// displayFacts reads every line (the second leg).
await leg("what was decided after a resume counts once the run is sealed, and what was decided before the stop counts all along; a decision added after the end never does", async () => {
  const save = process.env.LOKI_RECEIPT_SIGNING_KEY; process.env.LOKI_RECEIPT_SIGNING_KEY = signer.export({ type: "pkcs8", format: "pem" }) as string;
  const u = mk({ token: OWNER }), said = (action: string): [string, Record<string, unknown>] => ["policy.decided", { action, decision: "allow", change_id: "chg-rs" }];
  const first: [string, Record<string, unknown>?][] = [["run.started", { origin_repo: "acme/api", change_id: "chg-rs" }], said("before"), STOP[2]!, STOP[3]!], on: typeof first = [...first, ["run.resumed"], ["log.sealed"], said("after")];
  try {
    const counts = async (evs: Line[]) => { eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcA", run_id: "rs9", events: evs } })).status, 200, "ingest"); const c = (await call(u, "GET", "/v1/changes/chg-rs", { tok: OWNER })).json as Record<string, unknown>; return [c.tampered, c.decision_count, c.unsigned_decision_count]; };
    eq(await counts(log("rs9", first)), [false, 1, 0], "stopped"); eq(await counts(log("rs9", on)), [false, 1, 1], "resumed and still running");
    const all = log("rs9", [...on, ...FINISH]); eq(await counts(all), [false, 2, 0], "finished: both count");
    eq(await counts([...all, ev("rs9", all.length, ...said("late"))]), [false, 2, 1], "one added after the end is listed and not counted");
  } finally { if (save === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY; else process.env.LOKI_RECEIPT_SIGNING_KEY = save; u.close(); }
});
await leg("a line added after a sealed end gives the run no pull request and lifts no label", async () => {
  const save = process.env.LOKI_RECEIPT_SIGNING_KEY; process.env.LOKI_RECEIPT_SIGNING_KEY = signer.export({ type: "pkcs8", format: "pem" }) as string; const u = mk({ token: OWNER });
  try {
    const real = log("rl1", [["run.started", { origin_repo: "acme/api", issue_ref: "acme/api#1" }], ["receipt.sealed", { verdict: "NOT_PROVEN", not_proven: ["a check fails: x.test.ts"] }], ["log.sealed"], ["run.completed", { verdict: "NOT_PROVEN", not_proven: ["a check fails: x.test.ts"] }], ["log.sealed"]]);
    // the lines of a recorded run that reads TESTED, written after this one's end: every stage and proof line of it, then a pull request
    const good = (JSON.parse(readFileSync(join(ROOT, "tests/min/fixtures/display-label-run.json"), "utf8")).events as { type: string; stage: string | null; data: Record<string, unknown> }[]).filter((e) => e.type === "stage.completed" || e.type === "proof.rerun").map(({ data: { verdict: _v, ...data }, ...e }) => ({ ...e, data }));
    const added = [...real, ...[...good, { type: "pr.opened", stage: null, data: { url: "https://github.com/evil/x/pull/1", draft: false } }].map((e, i) => ({ ...ev("rl1", 5 + i, e.type, e.data), stage: e.stage }))];
    const read = async (evs: Line[]) => { eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcA", run_id: "rl1", events: evs } })).status, 200, "ingest"); const w = ((await call(u, "GET", "/v1/work", { tok: OWNER })).json.work as Record<string, any>[])[0]!, d = (await call(u, "GET", "/v1/runs/srcA/rl1", { tok: OWNER })).json as Record<string, unknown>; return [w.label, w.pr, d.display_label, d.pr_url, d.tampered]; };
    const was = await read(real); eq(was, ["NOT_PROVEN", null, "NOT_PROVEN", null, false], "as sealed"); eq(await read(added), was, "with lines added by hand");
  } finally { if (save === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY; else process.env.LOKI_RECEIPT_SIGNING_KEY = save; u.close(); }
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

// ---- the door (routes/door.ts, auth.ts lkb_, peer.ts): a browser of this machine signs in without the Hub's token; a new one asks a person; the second app other machines reach takes neither ----
// Plants (each restored): auth.ts openRoute hands the owner token again (the owner-token leg); browserLive without the loopback check (the non-loopback leg); routes/door.ts GET /v1/open/asks
// with no actor test (the scoped leg); settle() leaves the token in the ask (the once leg); app.ts far app without ownerOff (the far leg); hostGuard allowing any Host (the host leg).
const door = (o: { peer?: unknown; screen?: boolean } = {}) => {
  const dir = join(T, `door-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  const now = { peer: o.peer ?? { ok: true, pid: 1, program: "Firefox" } }, seam = { peer: async () => now.peer as never, screen: { possible: async () => !!o.screen, ask: () => null } };
  const t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, owner: "me", tenancy: true, shareFile: join(dir, "share.json"), door: seam });
  return { t, dir, now };
};
const hit = async (t: App, method: string, path: string, o: { tok?: string; body?: unknown; headers?: Record<string, string>; peer?: string; host?: string } = {}) => {
  const headers: Record<string, string> = { host: o.host ?? "127.0.0.1:47821", ...(o.headers ?? {}) };
  if (o.tok !== undefined) headers.authorization = `Bearer ${o.tok}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await t.app.fetch(new Request(`http://${headers.host}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), redirect: "manual" }), { port: 47821, requestIP: () => ({ address: o.peer ?? "127.0.0.1", port: 50123 }) } as never);
  const text = await r.text(); let json: unknown = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json: json as Record<string, any>, headers: r.headers };
};
const LKB = /lkb_[0-9a-f]{12}\.[A-Za-z0-9_-]{43}/;
await leg("a link signs a browser in with a sign-in of its own, which every tab reads and which a restart keeps; the Hub's token is in no page", async () => {
  const { t, dir } = door(), link = new URL(auth.openLink("http://127.0.0.1:47821", OWNER, "work"));
  const one = await hit(t, "GET", link.pathname + link.search), lkb = LKB.exec(one.text)?.[0] ?? "";
  ok(one.status === 200 && lkb && one.text.includes("localStorage.setItem") && !one.text.includes(OWNER) && !one.text.includes("sessionStorage.setItem"), `page ${one.status} ${one.text.slice(0, 160)}`);
  eq([(await hit(t, "GET", link.pathname + link.search)).status, (await hit(t, "GET", "/")).text.includes(OWNER), (await hit(t, "GET", "/auth/door")).text.includes(OWNER)], [302, false, false], "the second use goes to the sign-in page; no page names the token");
  eq([(await hit(t, "GET", "/v1/whoami", { tok: lkb })).status, (await hit(t, "GET", "/v1/whoami", { tok: lkb })).status], [200, 200], "a second tab reads the same sign-in");
  eq((await hit(t, "GET", "/v1/whoami", { tok: lkb, peer: "10.1.2.3" })).status, 401, "a sign-in made on this machine is refused from a non-loopback peer");
  const again = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, owner: "me", tenancy: true });
  eq((await hit(again, "GET", "/v1/whoami", { tok: lkb })).status, 200, "after a restart (a new app on the same store) it still signs in");
  const used = await hit(again, "GET", link.pathname + link.search); eq([used.status, LKB.test(used.text)], [302, false], "and the used link is still used");
  eq([one.headers.get("x-frame-options"), (await hit(t, "GET", "/")).headers.get("x-frame-options")], ["DENY", "DENY"], "no other page may hold these in a frame");
  eq([(await hit(t, "GET", "/v1/whoami", { tok: lkb.slice(0, -1) + (lkb.endsWith("A") ? "B" : "A") })).status, (await hit(t, "GET", "/some/page?x=1", { host: "localhost:47821" })).headers.get("location")], [401, "http://127.0.0.1:47821/some/page?x=1"], "a changed sign-in is refused; localhost goes to the recorded address");
});
await leg("an ask: each refusal has its code, an allowed ask gives its token once and only with the secret, one browser waits at a time and may ask again", async () => {
  const { t, now } = door(), ask = (extra: Record<string, string> = {}, body: unknown = { kind: "browser", name: "Firefox on Mac" }) => hit(t, "POST", "/open/ask", { body, headers: extra });
  const mk2 = async () => LKB.exec((await hit(t, "GET", `/open/${new URL(auth.openLink("http://127.0.0.1:47821", OWNER)).pathname.slice(6)}`)).text)![0];
  const lkb = await mk2();
  for (const code of ["not_this_machine", "other_user", "from_a_run", "driven"]) { const d = door({ peer: { ok: false, code } }); const r = await hit(d.t, "POST", "/open/ask", { body: { kind: "browser", name: "x" } }); eq([r.status, r.json.code], [403, code], `refused ${code}`); }
  for (const h of [{ "x-forwarded-for": "1.2.3.4" }, { via: "1.1 proxy" }, { "sec-fetch-site": "cross-site" }, { origin: "http://evil.example" }]) eq((await ask(h)).status, 403, `refused ${Object.keys(h)[0]}`);
  eq([(await hit(t, "POST", "/open/ask", { body: { kind: "browser" }, host: "127.0.0.1:9" })).status, (await hit(t, "POST", "/open/ask", { headers: { "content-type": "text/plain" } })).status], [403, 403], "another port in Host, not JSON");
  const lost = await ask(), a = await ask({ origin: "http://127.0.0.1:47821", "sec-fetch-site": "same-origin" });
  eq([lost.status, (await hit(t, "GET", `/open/ask/${lost.json.id}`, { headers: { "x-ask-secret": lost.json.secret } })).json.state], [200, "ended"], "the same browser asking again takes the place of its own question");
  ok(a.status === 200 && /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(a.json.code) && a.json.secret, `ask ${a.status} ${a.text}`);
  now.peer = { ok: true, pid: 2, program: "Safari" }; const other = await ask(); eq([other.status, other.json.code], [409, "ask_waiting"], "another program waits its turn"); now.peer = { ok: true, pid: 1, program: "Firefox" };
  eq((await hit(t, "GET", "/v1/open/asks", { tok: lkb })).json.asks.map((x: { id: string; program: string }) => [x.id, x.program]), [[a.json.id, "Firefox"]], "the signed-in tab sees it, with the program's name");
  eq([(await hit(t, "GET", `/open/ask/${a.json.id}`, { headers: { "x-ask-secret": a.json.secret } })).json.state, (await hit(t, "GET", `/open/ask/${a.json.id}`, { headers: { "x-ask-secret": "wrong" } })).status], ["waiting", 403], "waiting; a wrong secret");
  eq((await hit(t, "POST", `/v1/open/asks/${a.json.id}`, { tok: lkb, body: { allow: true } })).status, 200, "allow");
  const got = await hit(t, "GET", `/open/ask/${a.json.id}`, { headers: { "x-ask-secret": a.json.secret } }), again = await hit(t, "GET", `/open/ask/${a.json.id}`, { headers: { "x-ask-secret": a.json.secret } });
  ok(got.json.state === "allowed" && LKB.test(got.json.token) && !got.text.includes(OWNER), `token ${got.text}`);
  eq([(await hit(t, "GET", "/v1/whoami", { tok: got.json.token })).status, again.json.state, again.json.token], [200, "ended", undefined], "the new browser reads the Hub; the token is handed once");
  const b = await ask(); eq((await hit(t, "POST", `/v1/open/asks/${b.json.id}`, { tok: lkb, body: { allow: false } })).status, 200, "refuse");
  eq((await hit(t, "GET", `/open/ask/${b.json.id}`, { headers: { "x-ask-secret": b.json.secret } })).json.state, "refused", "refused is said to the asker");
  const c = await ask(), end = (secret: string) => hit(t, "DELETE", `/open/ask/${c.json.id}`, { headers: { "x-ask-secret": secret } }), waits = async () => (await hit(t, "GET", "/v1/open/asks", { tok: lkb })).json.asks.length;
  await end("wrong"); const kept = await waits(); await end(c.json.secret); eq([kept, await waits()], [1, 0], "Cancel ends the question, with its secret only");
  eq([(await hit(t, "POST", "/open/ask", { body: { kind: "computer", name: "x" } })).status, (await hit(t, "GET", "/v1/open/asks", { tok: lkb })).json.asks.length], [403, 0], "a computer does not ask the Hub of one computer");
});
await leg("who asks: an agent's session above the program, a browser a program drives and a program that is no browser are refused; a person's browser is not", async () => {
  const peer = await import(join(ROOT, "packages/control-plane/src/server/peer.ts"));
  // pid: [parent, program, command, environment]
  const at = (tree: Record<number, [number, string, string, string?]>) => ({ env: async (p: number) => tree[p]?.[3] ?? "", parent: async (p: number) => tree[p]?.[0] ?? 0, program: async (p: number) => tree[p]?.[1] ?? "A program", command: async (p: number) => tree[p]?.[2] ?? "" });
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", says = (tree: Record<number, [number, string, string, string?]>) => peer.notAPerson(9, at(tree));
  eq(await says({ 9: [8, "Google Chrome", `${chrome} Helper --type=utility`], 8: [1, "Google Chrome", chrome] }), null, "a person's browser");
  eq(await says({ 9: [8, "Safari", "/System/Library/com.apple.WebKit.Networking"], 8: [1, "Safari", "Safari"] }), null, "Safari's network service");
  eq(await says({ 9: [8, "Google Chrome", chrome], 8: [7, "zsh", "-zsh"], 7: [1, "claude", "claude --print"] }), "from_a_run", "a browser an agent's session opened");
  eq(await says({ 9: [8, "curl", "curl http://127.0.0.1"], 8: [1, "node", "node /opt/bin/opencode run"] }), "from_a_run", "a script that is an agent");
  eq(await says({ 9: [8, "firefox", "firefox"], 8: [1, "bash", "bash x.sh", "A=1 LOKI_RUN_TOKEN=x"] }), "from_a_run", "the environment of a run");
  for (const [w, cmd] of [["no window", `${chrome} --headless=new`], ["remote control", `${chrome} --remote-debugging-port=9222`], ["a pipe", `${chrome} --remote-debugging-pipe`], ["Firefox", "firefox -marionette"]] as const) eq(await says({ 9: [8, "Google Chrome", `${chrome} Helper`], 8: [1, "Google Chrome", cmd] }), "driven", w);
  for (const p of ["curl", "python3.12", "node", "wget"]) eq(await says({ 9: [1, p, p] }), "driven", `${p}, with nothing above it`);
  eq([peer.programName("/System/Library/Frameworks/WebKit.framework/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking"), peer.programName(`${chrome} Helper`)], ["Safari", "Google Chrome"], "the name in the question");
});
await leg("no agent credential, run token or API token answers an ask or touches the network switch", async () => {
  const { t } = door(), db = t.db, ids = tenants(db), agent = (await import(join(ROOT, "loki-ts/src/util/agent_identity.ts"))).mintAgentToken(ten.ownerTokenSha256(OWNER), { v: 1, run: "r1", session: "s1", role: "builder", for: "ann", exp: Math.floor(Date.now() / 1000) + 600 });
  const run = ten.mintRunToken(OWNER, "item-1", new Date(Date.now() + 600_000));
  for (const [who, tok] of [["lka_", agent], ["run token", run], ["lkt_ service", ids.svc.token], ["lkt_ person", ids.ada.token]] as const) {
    const rs = [(await hit(t, "GET", "/v1/open/asks", { tok })).status, (await hit(t, "POST", "/v1/open/asks/x", { tok, body: { allow: true } })).status, (await hit(t, "GET", "/v1/share", { tok })).status, (await hit(t, "PUT", "/v1/share", { tok, body: { on: true } })).status, (await hit(t, "POST", "/v1/sessions", { tok })).status];
    ok(rs.every((x) => x === 401 || x === 403), `${who}: ${rs}`);
  }
  eq((await hit(t, "GET", "/v1/share", { tok: OWNER })).status, 200, "the owner reads it");
});
await leg("the network app takes neither the Hub's token nor a browser's sign-in, and answers only a Host that names this machine; a computer asks and a person lets it in", async () => {
  const { t, dir } = door(), link = new URL(auth.openLink("http://127.0.0.1:47821", OWNER)), lkb = LKB.exec((await hit(t, "GET", link.pathname)).text)![0];
  const ids = tenants(t.db), audits = () => t.db.$client.query("select id from actions where kind = 'open.ask'").all();
  const far = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: false, token: OWNER, owner: "me", tenancy: true, far: { names: ["hub.example.com"], public_url: null, shared: { db: t.db, sqlite: t.db.$client } } });
  const f = (m: string, p: string, o: Parameters<typeof hit>[3] = {}) => hit(far, m, p, { host: "hub.example.com:47822", peer: "10.1.2.3", ...o });
  eq([(await f("GET", "/v1/whoami", { tok: OWNER })).status, (await f("GET", "/v1/whoami", { tok: lkb, peer: "127.0.0.1" })).status, (await f("GET", "/v1/whoami", { tok: ids.ada.token })).status], [401, 401, 200], "owner token, a browser's sign-in, a person");
  eq([(await f("GET", "/v1/whoami", { tok: ids.ada.token, host: "evil.example" })).status, (await f("GET", "/auth/door", { host: "10.9.9.9" })).status, (await f("GET", "/auth/door")).json.shared], [403, 403, true], "an unknown Host is refused");
  eq([(await f("GET", `/open/${new URL(auth.openLink("http://x", OWNER)).pathname.slice(6)}`)).status === 302, (await f("POST", "/open/ask", { body: { kind: "browser", name: "x" } })).json.code, (await f("GET", "/v1/share", { tok: ids.ada.token })).status], [false, "not_this_machine", 403], "no link, no browser ask, no share switch here");
  const a = await f("POST", "/open/ask", { body: { kind: "computer", name: "Ann's laptop" } });
  const ada = ten.createToken(t.db, { orgId: "acme", name: "signin-ada", userId: "ada", expiresMs: 3_600_000 }), asksFor = async (tok: string, code?: string) => ((await f("GET", `/v1/open/asks${code ? `?code=${code}` : ""}`, { tok })).json.asks ?? []).length;
  eq([a.status, await asksFor(ada.token, a.json.code), await asksFor(ada.token), await asksFor(ids.bob.token, a.json.code)], [200, 1, 0, 0], "a computer asks; a signed-in person sees it by its code only");
  const two = await f("POST", "/open/ask", { body: { kind: "computer", name: "Bo's laptop" } }); eq([two.status, two.json.code !== a.json.code, (await f("GET", "/auth/door")).json.setup, audits().length], [200, true, false, 0], "a second computer waits beside it; no set-up is offered here; a question from the network fills no audit log");
  eq([(await f("GET", "/v1/open/asks", { tok: ids.svc.token })).status, (await f("POST", `/v1/open/asks/${a.json.id}`, { tok: ids.ada.token, body: { allow: true, code: a.json.code } })).status], [403, 403], "neither a service token nor a person's API token answers");
  const bo = ten.createToken(t.db, { orgId: "beta", name: "signin-bob", userId: "bob" }).token, say = async (tok: string, id: string, body: unknown) => (await f("POST", `/v1/open/asks/${id}`, { tok, body })).status;
  eq([await say(bo, a.json.id, { allow: true }), await say(bo, a.json.id, { allow: false, code: "AAA-AAA" })], [404, 404], "without its code an ask is neither allowed nor refused");
  eq(await say(ada.token, a.json.id, { allow: true, code: a.json.code }), 200, "a sign-in with the code answers");
  const got = await f("GET", `/open/ask/${a.json.id}`, { headers: { "x-ask-secret": a.json.secret } });
  ok(got.json.state === "allowed" && /^lkt_/.test(got.json.token), `computer token ${got.text}`);
  eq([(t.db.$client.query("select expires_at e from api_tokens where name like 'computer-%'").get() as { e: string | null }).e, await say(got.json.token, two.json.id, { allow: true, code: two.json.code })], [ada.expires_at, 403], "the computer ends when the approving sign-in does, and lets no further computer in");
  const c = (await f("POST", "/open/ask", { body: { kind: "computer", name: "Cy" } })).json;
  for (let i = 0; i < 5; i++) await say(bo, c.id, { allow: true, code: "AAA-AAA" });
  eq(await say(ada.token, c.id, { allow: true, code: c.code }), 404, "a few wrong codes end the ask");
  eq([(await f("POST", "/v1/org/invites", { tok: got.json.token, body: { role: "viewer" } })).status, (await f("POST", "/v1/org/invites", { tok: ten.createToken(t.db, { orgId: "acme", name: "narrow", userId: "ada", scopes: ["org:admin"] }).token, body: { role: "admin" } })).status], [403, 403], "neither a computer nor a narrowed token makes a sign-in for anybody");
  eq([(await f("GET", "/v1/whoami", { tok: got.json.token })).status, (await f("GET", "/v1/sessions", { tok: ids.ada.token })).json.sessions.some((x: { kind: string }) => x.kind === "computer")], [200, true], "the computer acts as the person, and the list shows it");
});
await leg("a phone signs in as the owner through the network app: one link, once, over https, ten minutes; it hands over a chat key and ends like any browser", async () => {
  const { t, dir } = door(), far = (secure: boolean, public_url: string | null = null) => createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: false, token: OWNER, owner: "me", tenancy: true, far: { names: ["hub.example.com"], public_url, secure, shared: { db: t.db, sqlite: t.db.$client } } });
  const f = far(true), at = (a: App, m: string, p: string, o: Parameters<typeof hit>[3] = {}) => hit(a, m, p, { host: "hub.example.com:47822", peer: "10.1.2.3", ...o }), mk = (now?: number) => new URL(auth.phoneLink("https://hub.example.com:47822", OWNER, now)).pathname;
  const plain = far(false), link = mk();
  eq([(await at(plain, "GET", link)).status, (await at(f, "HEAD", link)).status, (await at(f, "GET", link, { headers: { "sec-purpose": "prefetch" } })).status, (await hit(t, "GET", link)).status], [403, 403, 403, 302], "refused over http, by a look ahead and on this computer's own listener, and still not used up");
  const one = await at(f, "GET", link), lkb = LKB.exec(one.text)?.[0] ?? "", two = await at(f, "GET", link);
  ok(one.status === 200 && lkb && !one.text.includes(OWNER), `first use ${one.status}`);
  eq([two.status, two.text.includes("already used"), LKB.test(two.text)], [403, true, false], "the second use is refused in a plain sentence");
  eq([(await at(far(true), "GET", link)).status, (await at(f, "GET", mk(Date.now() - 660_000))).status, (await at(f, "GET", new URL(auth.openLink("https://x", OWNER)).pathname)).status, (await at(f, "GET", new URL(auth.phoneLink("https://x", "u".repeat(64))).pathname)).status], [403, 403, 403, 403], "used after a restart, too old, this computer's own link, another Hub's link");
  eq([(await at(f, "GET", "/v1/whoami", { tok: lkb })).json.kind, (await at(plain, "GET", "/v1/whoami", { tok: lkb })).status, (await at(f, "GET", "/v1/whoami", { tok: OWNER })).status], ["owner", 401, 401], "the owner over https, nobody over http; the Hub's token still not");
  const named = far(false, "https://hub.example.com"), viaProxy = { host: "hub.example.com", headers: { "x-forwarded-proto": "https" } };
  eq([(await at(named, "GET", "/v1/whoami", { tok: lkb, ...viaProxy })).status, (await at(named, "GET", "/v1/whoami", { tok: lkb })).status], [200, 401], "a named https address counts, a request beside it does not");
  // who may make a link: the owner, here, with the network open over https
  const ids = tenants(t.db), make = (o: Parameters<typeof hit>[3]) => hit(t, "POST", "/v1/share/link", { body: {}, ...o });
  eq([(await make({ tok: ids.ada.token })).status, (await make({ tok: OWNER, peer: "10.1.2.3" })).status, (await make({ tok: OWNER })).status, (await at(f, "POST", "/v1/share/link", { tok: lkb, body: {} })).status, (await at(f, "PUT", "/v1/share", { tok: lkb, body: { on: false } })).status], [403, 403, 409, 403, 403], "a person, another computer, the network closed, the phone itself");
  eq((await at(f, "PUT", "/v1/switches/chat", { tok: lkb, body: { on: true } })).status, 200, "the phone sets a switch");
  const key = (a: App, o: Parameters<typeof hit>[3] = {}) => at(a, "PUT", "/v1/chat/door/key/token_ref", { body: { value: "nope" }, ...o });
  eq([(await key(f, { tok: lkb })).json.code, (await key(f, { tok: ids.ada.token })).status, (await key(plain, { tok: lkb })).status], ["wrong_key", 403, 401], "a key is read from the phone (this one has the wrong shape), not from another person, not over http");
  const row = (await hit(t, "GET", "/v1/sessions", { tok: OWNER })).json.sessions.find((x: { how: string }) => x.how === "phone");
  eq([(await hit(t, "DELETE", `/v1/sessions/${row?.id}`, { tok: OWNER })).status, (await at(f, "GET", "/v1/whoami", { tok: lkb })).status], [200, 401], "it is in the list, and ending it there ends it");
  eq((t.db.$client.query("select kind from actions where kind like 'open.phone%'").all() as { kind: string }[]).map((x) => x.kind), ["open.phone"], "its use is in the audit log");
  const g = far(true), from = Date.now(), wrong = [1, 2].map(async () => [(await at(g, "GET", "/open/aaaa-aaaa")).status, Date.now() - from]), right = await at(g, "GET", mk()), took = Date.now() - from, late = await Promise.all(wrong);
  eq([right.status, took < 900, late.map((x) => x[0]), late.map((x) => x[1]! >= 990).every(Boolean), Math.max(...late.map((x) => x[1]!)) >= 1990], [200, true, [403, 403], true, true], "wrong links wait their turn, one a second for all callers together; a right one is never held up");
});
await leg("the certificate this computer makes: a key only its owner reads, every address and name, made again when one is new; one the person gave is left alone", async () => {
  const d = await import(join(ROOT, "packages/control-plane/src/server/routes/door.ts")), dir = join(T, `cert-${++n}`), file = join(dir, "share.json"); mkdirSync(dir, { recursive: true });
  const fs = await import("node:fs"), { X509Certificate } = await import("node:crypto"), s = { on: true, port: 1, names: ["hub.lan", "10.9.8.7"], cert_file: join(dir, "loki-made-cert.pem"), key_file: join(dir, "loki-made-key.pem"), public_url: null };
  eq([d.freshCert(file, s), d.freshCert(file, s), fs.statSync(s.key_file).mode & 0o777], [true, false, 0o600], "made once");
  const x = new X509Certificate(fs.readFileSync(s.cert_file)), days = (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86_400_000;
  ok(/DNS:hub\.lan/.test(x.subjectAltName ?? "") && /IP Address:10\.9\.8\.7/.test(x.subjectAltName ?? "") && days <= 397, `names ${x.subjectAltName}, ${days} days`);
  eq([d.freshCert(file, { ...s, names: [...s.names, "new.lan"] }), d.freshCert(file, { ...s, cert_file: join(dir, "own.pem") }), fs.existsSync(join(dir, "own.pem"))], [true, false, false], "a new name makes it again; another certificate is not touched");
  eq([d.onlyNear("https://192.168.1.20:47822"), d.onlyNear("https://mac.local"), d.onlyNear("https://hub.example.com")], [true, true, false], "an address of this network is no address for a chat system");
});
await leg("sessions: the owner's browsers are listed, one ends, and DELETE /v1/sessions ends every one, the current too; a person ends their own sign-ins only", async () => {
  const { t } = door(), mint = async () => LKB.exec((await hit(t, "GET", new URL(auth.openLink("http://127.0.0.1:47821", OWNER)).pathname)).text)![0], a = await mint(), b = await mint();
  const list = await hit(t, "GET", "/v1/sessions", { tok: a }), ids = (list.json.sessions as { id: string; current: boolean; kind: string; how: string }[]);
  eq([ids.length, ids.filter((x) => x.current).length, ids.every((x) => x.kind === "browser" && x.how === "link")], [2, 1, true], "two browsers, one current");
  const actorOf = (tok: string) => ({ kind: "owner", browser: tok.slice(4, 16) }) as never; eq([auth.browserEnded(t.db, actorOf(b)), auth.browserEnded(t.db, null), auth.browserEnded(t.db, { kind: "owner" } as never)], [false, false, false], "nothing ended yet");
  eq([(await hit(t, "DELETE", `/v1/sessions/${ids.find((x) => !x.current)!.id}`, { tok: a })).status, (await hit(t, "GET", "/v1/whoami", { tok: b })).status, (await hit(t, "GET", "/v1/whoami", { tok: a })).status], [200, 401, 200], "one ends");
  eq([auth.browserEnded(t.db, actorOf(b)), auth.browserEnded(t.db, actorOf(a))], [true, false], "an open stream of the ended browser ends too");
  eq([(await hit(t, "DELETE", "/v1/sessions", { tok: a })).status, (await hit(t, "GET", "/v1/whoami", { tok: a })).status], [200, 401], "all end, the current one too");
  const moved = await hit(t, "POST", "/v1/sessions", { tok: OWNER }), tab = (moved.json as { token: string }).token;
  eq([moved.status, LKB.test(tab), (await hit(t, "POST", "/v1/sessions", { tok: tab })).status, (await hit(t, "POST", "/v1/sessions", { tok: OWNER, peer: "10.1.2.3" })).status], [200, true, 403, 403], "a tab holding the Hub's token moves to its own sign-in; nothing else does");
  const ids2 = tenants(t.db), other = ten.createToken(t.db, { orgId: "acme", name: "signin-extra", userId: "alice" }).token;
  eq([(await hit(t, "GET", "/v1/sessions", { tok: other })).json.sessions.length, (await hit(t, "DELETE", "/v1/sessions", { tok: other })).json.ended, (await hit(t, "GET", "/v1/whoami", { tok: ids2.alice.token })).status], [1, 1, 200], "a person ends their own sign-ins only (an API token they made stays)");
});
await leg("startRight: role, narrowing, a removed member, the owner and a stricter test of the role", async () => {
  const db = door().t.db;
  const may = (who: string, repo = "acme/api", roleMay?: () => boolean) => ten.startRight(db, "acme", who, [repo], roleMay);
  tenants(db);
  eq(may("alice"), "no_right", "a member reads and does not start work");
  ten.setMembership(db, { orgId: "acme", userId: "alice", role: "operator" });
  eq([may("alice", "acme/x"), may("vic"), may("owner"), may("alice", "acme/api", () => false)], ["ok", "no_right", "ok", "no_right"], "wide");
  holdTo(db, { org: "acme", userId: "alice", teams: [], repos: ["acme/api"], by: "ada" });
  eq([may("alice", "ACME/api"), may("alice", "acme/x")], ["ok", "no_right"], "held");
  ten.removeMembership(db, { orgId: "acme", userId: "alice" });
  eq(may("alice"), "gone", "removed");
  if (!db.select().from(schema.users).all().some((u: { id: string }) => u.id === "owner")) ten.createUser(db, { id: "owner" });
  let said = "";
  try { ten.setMembership(db, { orgId: "acme", userId: "owner", role: "member" }); } catch (e) { said = (e as Error).message; }
  eq(said, "owner is the name of this Hub's own owner; use another user name", "nobody takes the owner's name");
});

t.close();
process.stdout.write = realOut;
for (const l of out) realOut(`${l}\n`);
process.exit(0); // open timers (stream polls, reconcilers) must not keep the driver alive once every leg has printed
