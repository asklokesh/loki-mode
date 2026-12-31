import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the audit export (#850), its stream to a security team's system (#861) and spend caps (#862). Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: control-tenancy.ts owns who may read the audit list; nothing drove what leaves the Hub.
// Usage: bun control-audit.ts <repo root> <temp dir>
//
// Plants (each alone, its leg red, then restored): runner_report.ts startFacts ignoring tty, and its login order reversed; audit_export.ts without the
// organisation clause, and csvCell without the leading-character rule; audit_stream.ts marks moved before the send (a failed batch is lost), arrived read by
// "ts" (a late run is passed by), a claim that does not move next_at (two Hubs send twice), record() without redactSecrets.
import { createHmac, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts")), ten = await import(join(CP, "db/tenancy.ts")), { openDb } = await import(join(CP, "db/migrate.ts"));
const exp = await import(join(CP, "server/audit_export.ts")), stream = await import(join(CP, "server/audit_stream.ts")), { recordAction } = await import(join(CP, "server/audit.ts"));
const RR = await import(join(ROOT, "loki-ts/src/e10ext/runner_report.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const OWNER = "audit-suite-owner";
let n = 0;
const mk = () => { const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true }); const file = join(dir, "control.db"); return { ...createApp({ dbPath: file, repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: OWNER, tenancy: true, owner: "ana" }), file, dir }; };
type App = ReturnType<typeof mk>;
const call = async (t: App, method: string, path: string, o: { tok?: string; body?: unknown } = {}) => { const r = await t.app.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${o.tok ?? OWNER}`, "content-type": "application/json" }, body: o.body === undefined ? undefined : JSON.stringify(o.body) })), text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* lines */ } return { status: r.status, text, json, type: r.headers.get("content-type") }; };
const ev = (run: string, seq: number, type: string, ts: string, data: Record<string, unknown>) => ({ v: 1, seq, ts, run, type, stage: null, data });
const ship = (t: App, run: string, repo: string, at: string, more: Record<string, unknown> = {}, src = "s") => call(t, "POST", "/v1/ingest", { body: { source: src, run_id: run, events: [ev(run, 0, "run.started", at, { origin_repo: repo, provider: "claude", model: "haiku", actor: "mia", ...RR.startFacts({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", ANTHROPIC_API_KEY: "x" }, "claude", false), started_by: "cli", ...more }), ev(run, 1, "policy.decided", at, { action: "deploy", decision: "deny", subject: run, reason: "=cmd, needs approval", change_id: run }), ev(run, 2, "run.completed", at, { verdict: "PARTIAL", cost_usd: 1.25 })] } });
const orgs = (t: App) => { ten.createOrg(t.db, { id: "acme" }); ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/api"] }); ten.createUser(t.db, { id: "ada" }); ten.setMembership(t.db, { orgId: "acme", userId: "ada", role: "admin" }); return ten.createToken(t.db, { orgId: "acme", name: "ada", userId: "ada" }).token as string; };

const lines = (s: string) => s.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
await leg("network decisions stay scoped to the run and export only the destination origin", async () => {
  const t = mk(), db = t.db.$client, tok = orgs(t);
  const at = "2026-12-01T00:00:00.000Z";
  try {
    const send = (run: string, repo: string, decisions: Record<string, unknown>[]) => call(t, "POST", "/v1/ingest", {
      body: { source: "s", run_id: run, events: [ev(run, 0, "run.started", at, { origin_repo: repo }),
        ...decisions.map((d, i) => ev(run, i + 1, "network.decided", at, d))] },
    });
    const secret = "private-marker";
    const decisions = [
      { decision: "allow", destination: "https://user:password@api.example.test:8443/x?secret=" + secret, body: secret },
      { decision: "deny", destination: "https://blocked.example.test/path#" + secret, headers: { authorization: secret } },
    ];
    eq((await send("r1", "acme/api", decisions)).status, 200, "observations accepted");
    eq((await send("r1", "acme/api", decisions)).status, 200, "duplicate delivery accepted");
    eq((await send("r2", "other/test", [{ decision: "allow", destination: "https://other.example.test" }])).status, 200, "another organisation");
    const scoped = lines((await call(t, "GET", "/v1/audit/export", { tok })).text).filter(r => r.type === "network");
    eq(scoped.map(r => [r.id, r.org, r.target, r.result]), [
      ["s/r1/1", "acme", "https://api.example.test:8443", "allowed"],
      ["s/r1/2", "acme", "https://blocked.example.test", "blocked"],
    ], "the two scoped decisions survive replay exactly once");
    ok(!/private-marker|user:|password|authorization|other\.example|\/path|\/x\?|secret=/.test(JSON.stringify(scoped)), "no URL credentials, query, headers or body");
    ok(scoped.every(r => r.detail === null && r.actor === null), "no request details or supplied actor claims");
    const { recordSession } = await import(join(ROOT, "loki-ts/src/util/outside_log.ts"));
    const seat = { runId: "r3", sessionId: "one", stage: "implement", provider: "claude", role: "builder",
      agentId: "r3/one", forPerson: "mia", repoDir: join(t.dir, "repo"), runDir: null, cwd: t.dir, box: "container" };
    const end = { exit: "ok", commands: [], denied: [], requests: [
      { ts: at, host: "API.example.test", port: 443, method: "CONNECT", allowed: true, bytes: 32 },
      { ts: at, host: "blocked.example.test", port: 8443, method: "GET", allowed: false, bytes: 0, why: secret },
      { ts: at, host: "user:password@bad.example.test/a?" + secret, port: 443, method: "GET", allowed: false, bytes: 0 },
    ] };
    const reported: Record<string, unknown>[] = [];
    const collect = (type: string, data: Record<string, unknown>) => { if (type === "network.decided") reported.push(data); };
    const home = process.env.HOME, enabled = process.env.LOKI_AUDIT_OUTBOUND;
    try {
      process.env.HOME = t.dir;
      delete process.env.LOKI_AUDIT_OUTBOUND;
      recordSession({ ...seat, runId: "default" }, end, collect);
      process.env.LOKI_AUDIT_OUTBOUND = "1";
      recordSession({ ...seat, box: "process", runId: "process" }, end, collect);
      eq(reported, [], "no observations without worker opt-in and proxy");
      recordSession(seat, end, collect);
    } finally {
      if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
      if (enabled === undefined) delete process.env.LOKI_AUDIT_OUTBOUND; else process.env.LOKI_AUDIT_OUTBOUND = enabled;
    }
    eq(reported, [
      { decision: "allow", authority: "api.example.test:443" },
      { decision: "deny", authority: "blocked.example.test:8443" },
      { decision: "deny", authority: null },
    ], "worker reports only decision and validated host:port");
    eq((await send("r3", "acme/api", reported)).status, 200, "worker observations accepted");

    const check = (rows: any[]) => {
      const net = rows.filter(r => r.type === "network");
      eq(net.map(r => [r.id, r.org, r.target, r.result]), [
        ["s/r1/1", "acme", "https://api.example.test:8443", "allowed"],
        ["s/r1/2", "acme", "https://blocked.example.test", "blocked"],
        ["s/r3/1", "acme", "api.example.test:443", "allowed"],
        ["s/r3/2", "acme", "blocked.example.test:8443", "blocked"],
        ["s/r3/3", "acme", null, "blocked"],
      ], "scoped decisions");
      ok(!/private-marker|password|authorization|other.example/.test(JSON.stringify(net)), "no raw request data");
    };
    check(lines((await call(t, "GET", "/v1/audit/export", { tok })).text));
    const { setRetention } = await import(join(CP, "db/prune.ts"));
    setRetention(db, "acme", { events: 7, runs: 30 }, "owner");
    const report = lines([...exp.outboundLines(db, "acme")].join(""));
    eq(report[0].retention_days, { runs: 30, events: 7 }, "retention");
    ok(report[0].blind_spots.length > 0, "coverage limitations");
    check(report);
    stream.putSink(db, "network", { url: "https://example.test", org: "acme", since: "2026-01-01" });
    const got: unknown[] = [];
    await stream.streamTick(db, { now: new Date(Date.now() + 60_000), send: async (_sink: unknown, records: unknown[]) => { got.push(...records); } });
    check(got);
    if (!process.env.LOKI_TEST_PG) {
      const { auditExport } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
      let text = "";
      const before = db.query("select total_changes() n").get();
      eq(await auditExport(["export", "--outbound", "--db", t.file, "--org", "acme"], {}, (s: string) => { text += s; }), 0, "CLI");
      check(lines(text));
      eq(db.query("select total_changes() n").get(), before, "read only");
    }
  } finally { t.close(); }
});

if (!process.env.LOKI_TEST_PG) await leg("local outbound comparison preserves scoped counts and never treats missing evidence as agreement", async () => {
  const t = mk();
  try {
    orgs(t);
    const { auditExport } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
    const scope = { org: "acme", since: "2025-01-01T00:00:00.000Z", until: "2025-01-02T00:00:00.000Z" };
    const ts = scope.since, run = "order", source = "s";
    const allowed = { source, run, ts, decision: "allow", authority: "api.example.test:443" };
    const denied = { ...allowed, decision: "deny", authority: "blocked.example.test:8443" };
    const ingested = await call(t, "POST", "/v1/ingest", { body: { source, run_id: run, events: [
      ev(run, 0, "run.started", ts, { origin_repo: "acme/api" }),
      ev(run, 1, "network.decided", ts, { decision: "allow", destination: "https://user:password@api.example.test/path?private-marker" }),
      ev(run, 2, "network.decided", ts, { decision: "deny", authority: denied.authority }),
      ev(run, 3, "network.decided", scope.until, { decision: "allow", authority: "excluded.example.test:443" }),
    ] } });
    eq(ingested.status, 200, "worker input");
    const log = join(t.dir, "network.json"), policy = join(t.dir, "allowlist.json");
    const args = ["export", "--outbound", "--db", t.file, "--org", scope.org, "--since", scope.since, "--until", scope.until,
      "--network-log", log, "--allowlist", policy];
    const compare = async (records: unknown[], authorities = [allowed.authority], org = scope.org) => {
      writeFileSync(log, JSON.stringify({ ...scope, org, records }));
      writeFileSync(policy, JSON.stringify({ ...scope, authorities }));
      let text = "";
      const code = await auditExport(args, { LOKI_CONTROL_URL: "https://unused.invalid" }, (line: string) => { text += line; });
      ok(!/private-marker|password|other.example|excluded.example/.test(text), "no secrets or out-of-scope targets");
      return { code, rows: text ? lines(text) : [] };
    };
    const match = await compare([allowed, denied]);
    eq([match.code, match.rows.length, match.rows[0]?.outcome, match.rows[0]?.allowed_outside_list], [0, 3, "counts_match", 0], "deny outside list is expected");
    eq(match.rows.slice(1).map(r => [r.run, r.authority, r.listed, r.worker, r.operator]), [
      ["s/order", allowed.authority, true, { allowed: 1, blocked: 0 }, { allowed: 1, blocked: 0 }],
      ["s/order", denied.authority, false, { allowed: 0, blocked: 1 }, { allowed: 0, blocked: 1 }],
    ], "both independent records match the original run and decisions");
    const swapped = await compare([{ ...allowed, decision: "deny" }, { ...denied, decision: "allow" }]);
    eq([swapped.code, swapped.rows[0]?.mismatched, swapped.rows[0]?.allowed_outside_list], [1, 2, 1], "equal totals cannot hide switched decisions");
    const policyGap = await compare([allowed, denied], []);
    eq([policyGap.code, policyGap.rows[0]?.allowed_outside_list], [1, 1], "matching logs can violate policy");
    const duplicate = await compare([allowed, denied, denied]);
    eq([duplicate.code, duplicate.rows[0]?.mismatched], [1, 1], "multiplicity");
    const mixed = await compare([allowed, denied, { ...allowed, run: "missing", authority: "other.example:443" },
      { ...allowed, ts: scope.until }, { ...allowed, body: "private-marker" }]);
    eq([mixed.code, mixed.rows[0]?.unscoped_operator, mixed.rows[0]?.unknown_operator], [1, 1, 2], "unscoped or malformed records");
    const empty = await compare([]);
    eq([empty.code, empty.rows[0]?.incomplete], [1, true], "missing network log evidence");
    eq((await compare([allowed], [], "another")).rows, [], "wrong scope never exported");
    eq(await auditExport(args.slice(0, -2), {}, () => {}), 2, "requires both inputs");
  } finally { t.close(); }
});

await leg("an outbound comparison counts a tampered run as missing evidence, on either store", async () => {
  const t = mk(); orgs(t); const scope = { org: "acme", since: "2025-01-01T00:00:00.000Z", until: "2025-01-02T00:00:00.000Z" };
  try {
    eq((await call(t, "POST", "/v1/ingest", { body: { source: "s", run_id: "bad", events: [ev("bad", 0, "run.started", scope.since, { origin_repo: "acme/api" })] } })).status, 200, "run");
    t.db.$client.query("update runs set tampered = 1 where run_id = 'bad'").run();
    let text = "";
    const code = exp.compareOutbound(t.db.$client, "acme", scope.since, scope.until, { ...scope, records: [] }, { ...scope, authorities: [] }, (l: string) => { text += l; });
    const said = lines(text)[0]!;
    eq([code, said.tampered_runs, said.outcome], [1, 1, "incomplete"], "counted and left out");
  } finally { t.close(); }
});

await leg("a run records whether a person at a terminal, a job or CI started it, what set it off, and the kind of login, never a value", () => {
  const f = (env: Record<string, string>, tty = false, provider = "claude") => { const x = RR.startFacts(env, provider, tty); return [x.session, x.trigger, x.login_kind]; };
  eq([f({}, true), f({}), f({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }, true), f({ CI: "1" }), f({ LOKI_STARTED_BY: "hub:ana" }), f({ LOKI_STARTED_BY: "queue:q-1", CI: "true" })],
    [["attended", "cli", "subscription"], ["unattended", "cli", "subscription"], ["ci", "github:pull_request", "subscription"], ["ci", "ci", "subscription"], ["unattended", "hub", "subscription"], ["ci", "queue", "subscription"]], "session and trigger");
  const K = "made-up-value-never-written";
  eq([{ CLAUDE_CODE_OAUTH_TOKEN: K }, { ANTHROPIC_API_KEY: K, CLAUDE_CODE_OAUTH_TOKEN: K }, { ANTHROPIC_AUTH_TOKEN: K }, { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: K }, { CLAUDE_CODE_USE_VERTEX: "true" }, { CLAUDE_CODE_USE_FOUNDRY: "1" }, { CLAUDE_CODE_USE_BEDROCK: "0" }].map((e) => f(e as unknown as Record<string, string>)[2]), ["oauth_token", "api_key", "api_key", "bedrock", "vertex", "foundry", "subscription"], "login");
  eq(f({ OPENROUTER_API_KEY: K }, false, "opencode")[2], "api_key", "another provider"); ok(!JSON.stringify(RR.recordedRunner({ HOME: T, ANTHROPIC_API_KEY: K, LOKI_RUNNER_ID: "rn_0123456789abcdefghij" }, "claude", true)).includes(K), "no value");
});
await leg("the export holds runs with who or what started them, actions and policy decisions, oldest first, as lines and as a table with one header", async () => {
  const t = mk(), ada = orgs(t); await ship(t, "r1", "acme/api", "2026-12-01T00:00:00.000Z"); await ship(t, "r2", "ana/own", "2026-12-03T00:00:00.000Z", { login_kind: "made-up", session: 7 }); await call(t, "POST", "/v1/runs/s/r1/answer", { body: { answer: "x" } });
  recordAction(t.db.$client, { kind: "made.up", target: "x", result: "ok", detail: `a token sk-ant-api03-${"A".repeat(40)} in a note` });
  const all = await call(t, "GET", "/v1/audit/export"), rows = lines(all.text);
  eq([all.status, all.type, rows.slice(0, 6).map((r) => r.action)], [200, "application/x-ndjson; charset=utf-8", ["run.start", "run.end", "deploy", "run.start", "run.end", "deploy"]], "by time");
  eq(Object.fromEntries(["type", "org", "id", "actor", "started_by", "session", "trigger", "login_kind", "repo"].map((k) => [k, rows[0]![k]])), { type: "run", org: "acme", id: "s/r1", actor: "mia", started_by: "cli", session: "ci", trigger: "github:schedule", login_kind: "api_key", repo: "acme/api" }, "a run");
  eq([rows[1]!.result, rows[1]!.cost_usd, rows[2]!.result, rows[2]!.target, rows[3]!.login_kind, rows[3]!.session], ["NOT_PROVEN", 1.25, "deny", "r1", null, null], "its end, the decision, and values nobody defined left out");
  ok(rows.every((r) => JSON.stringify(Object.keys(r)) === JSON.stringify(exp.FIELDS)) && rows.some((r) => r.action === "run.answer" && r.actor === "ana") && !all.text.includes("sk-ant-api03"), "every record has every field; an action names who did it; no secret");
  const csv = (await call(t, "GET", "/v1/audit/export?format=csv&since=2026-12-02")).text.trim().split("\n"); eq([csv[0], csv.filter((l) => l.startsWith("run,")).length, csv.find((l) => l.startsWith("policy,"))?.includes(`"'=cmd, needs approval"`)], [exp.FIELDS.join(","), 2, true], "a table from a date on; a cell never starts a formula");
  const mine = lines((await call(t, "GET", "/v1/audit/export", { tok: ada })).text); eq([[...new Set(mine.map((r) => r.org))], mine.filter((r) => r.type === "run").length], [["acme"], 2], "an organisation's admin gets its own");
  eq([(await call(t, "GET", "/v1/audit/export?format=xml")).status, (await call(t, "GET", "/v1/audit/export?since=soon")).status], [400, 400], "refused");
  if (process.env.LOKI_TEST_PG) { t.close(); return; } // the command below opens the file by its path
  const cli = (...a: string[]) => Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "audit", ...a], { env: { PATH: process.env.PATH!, HOME: t.dir, LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true" }, stdin: "ignore" }), c1 = cli("export", "--db", t.file, "--since", "2026-12-02", "--org", "main");
  eq([c1.exitCode, lines(String(c1.stdout)).filter((r) => r.type === "run").map((r) => r.id), cli("export", "--format", "xml").exitCode, cli("export", "--since", "soon").exitCode, cli("export", "--bogus", "1").exitCode], [0, ["s/r2", "s/r2"], 2, 2, 2], `loki audit export: ${c1.stderr}`); t.close();
});
await leg("a stream sends each record once to a webhook, signed; what is not taken is sent again later and nothing is skipped; a run that arrives late is sent too", async () => {
  const t = mk(), sq = t.db.$client, got: { sig: string; body: string }[] = []; orgs(t); let up = true; process.env.AUDIT_SUITE_KEY = "made-for-this-run";
  const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { if (!up) return new Response("no", { status: 503 }); got.push({ sig: r.headers.get("x-loki-signature") ?? "", body: await r.text() }); return new Response("ok"); } });
  eq((await call(t, "PUT", "/v1/audit/streams/siem", { body: { url: `http://127.0.0.1:${hook.port}/in`, secret: "env:AUDIT_SUITE_KEY", since: "2026-01-01" } })).status, 200, "set");
  const soon = (s = 10) => new Date(Date.now() + s * 1000), sent = () => got.flatMap((g) => (JSON.parse(g.body) as { records: { action: string; id: string; org: string }[] }).records), ids = () => sent().filter((r) => r.action !== "audit.stream.set").map((r) => `${r.action} ${r.id}`);
  await ship(t, "r1", "acme/api", "2026-12-20T00:00:00.000Z"); await stream.streamTick(sq, { now: soon() }); const first = ids();
  eq(first, ["run.start s/r1", "run.end s/r1", "authority.boundary 1", "repo.scope_changed 2", "deploy s/r1/1"], "sent");
  eq(sent().filter((r) => r.action === "authority.boundary" || r.action === "repo.scope_changed").map((r) => `${r.org} ${r.action}`), ["main authority.boundary", "acme repo.scope_changed"], "each access change under its own organisation"); eq(got.every((g) => g.sig === `sha256=${createHmac("sha256", "made-for-this-run").update(g.body).digest("hex")}`), true, "signed");
  await stream.streamTick(sq, { now: soon(20) }); eq(ids(), first, "nothing twice");
  up = false; await ship(t, "late", "acme/api", "2026-11-01T00:00:00.000Z"); const later = Date.now(); await stream.streamTick(sq, { now: new Date(later + 30_000) }); // its own clock is weeks behind what was already sent
  const state = (await call(t, "GET", "/v1/audit/streams")).json.streams[0]; eq([state.failures, state.last_error, ids().length], [1, "answered 503", 5], "not taken");
  await stream.streamTick(sq, { now: new Date(later + 31_000) }); eq((await call(t, "GET", "/v1/audit/streams")).json.streams[0].failures, 1, "not tried again before its pause is over");
  up = true; await stream.streamTick(sq, { now: new Date(later + 60_000) }); eq(ids().slice(5), ["run.start s/late", "run.end s/late", "deploy s/late/1"], "taken after the pause, whole"); eq((await call(t, "GET", "/v1/audit/streams")).json.streams[0].failures, 0, "well again");
  ok(!JSON.stringify([sq.query("select * from audit_sinks").all(), got]).includes("made-for-this-run"), "the key is in no row and no message"); hook.stop(true); t.close();
});
await leg("a stream whose place cannot be read says so, sends nothing, and holds no other stream back; adding it again sends from the day it was added", async () => {
  const t = mk(), sq = t.db.$client, got: string[] = []; orgs(t);
  const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { got.push(new URL(r.url).pathname); await r.text(); return new Response("ok"); } }), url = (p: string) => ({ url: `http://127.0.0.1:${hook.port}/${p}`, since: "2026-01-01" });
  for (const id of ["a", "b"]) stream.putSink(sq, id, url(id));
  await ship(t, "r1", "acme/api", "2026-12-20T00:00:00.000Z");
  for (const bad of ['{"run', "{}", "[]", "5", '"x"', "null", '{"run.end":5}']) {
    sq.query("update audit_sinks set marks = ?, failures = 0, last_error = null, next_at = '2000' where id = 'a'").run(bad);
    ok(stream.listSinks(sq)[0].failures > 0, `${bad}: not listed as healthy before a pass`);
    got.length = 0; await stream.streamTick(sq, { now: new Date(Date.now() + 10_000) });
    const a = stream.listSinks(sq)[0];
    eq([a.failures, /could not be read/.test(a.last_error ?? ""), got.includes("/a"), Date.parse(a.next_try_at!) > Date.now() + 10_000], [1, true, false, true], `${bad}: said, nothing sent, backed off`);
  }
  ok(stream.listSinks(sq)[1].last_ok_at !== null, "the other stream still sends");
  stream.putSink(sq, "a", { url: url("a").url }); got.length = 0; await stream.streamTick(sq, { now: new Date(Date.now() + 10_000) });
  eq([got.includes("/a"), stream.listSinks(sq)[0].failures], [true, 0], "added again");
  hook.stop(true); t.close();
});
await leg("a stream of one organisation sends only its records; two Hubs on one store send a batch once; the key can go in a header a collector asks for", async () => {
  const t = mk(), sq = t.db.$client, seen: string[] = []; orgs(t); process.env.AUDIT_SUITE_KEY = "Splunk made-for-this-run"; let header = "";
  const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { header = r.headers.get("authorization") ?? ""; await Bun.sleep(50); for (const x of (await r.json() as { records: { id: string; org: string; action: string }[] }).records) seen.push(`${x.org} ${x.action}`); return new Response("ok"); } });
  ten.createOrg(t.db, { id: "other" }); ten.addProjectRepos(t.db, { orgId: "other", repos: ["other/x"] });
  eq(sq.query("select org_id o, kind k, count(*) n from actions where kind in ('authority.boundary', 'repo.scope_changed') group by 1, 2 order by 1, 2").all(), [{ o: "acme", k: "repo.scope_changed", n: 1 }, { o: "main", k: "authority.boundary", n: 1 }, { o: "other", k: "repo.scope_changed", n: 1 }], "other organisations have such rows too");
  stream.putSink(sq, "acme-only", { url: `http://127.0.0.1:${hook.port}`, org: "acme", since: "2026-01-01", secret: "env:AUDIT_SUITE_KEY", auth_header: "Authorization" });
  await ship(t, "r1", "acme/api", "2026-12-20T00:00:00.000Z"); await ship(t, "r2", "ana/own", "2026-12-20T00:00:00.000Z"); const other = openDb(t.file).sqlite, now = new Date(Date.now() + 10_000);
  await Promise.all([stream.streamTick(sq, { now }), stream.streamTick(other, { now })]); eq([seen.sort(), header], [["acme deploy", "acme repo.scope_changed", "acme run.end", "acme run.start"], "Splunk made-for-this-run"], "one organisation, once"); other.close(); hook.stop(true); t.close();
});
await leg("syslog: each record is one RFC 5424 message with its length, over one connection; a collector that is not there is tried again", async () => {
  const t = mk(), sq = t.db.$client; orgs(t); let text = ""; const srv = createServer((s) => { s.on("data", (d) => { text += d.toString(); }); }); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); const port = (srv.address() as { port: number }).port;
  stream.putSink(sq, "collector", { url: `syslog://127.0.0.1:${port}`, since: "2026-01-01" }); await ship(t, "r1", "acme/api", "2026-12-20T00:00:00.000Z", { model: "caf\u00e9" }); await stream.streamTick(sq, { now: new Date(Date.now() + 10_000) }); await Bun.sleep(200);
  const msgs: string[] = []; for (let b = Buffer.from(text); b.length;) { const sp = b.indexOf(" "), len = Number(b.subarray(0, sp)); msgs.push(b.subarray(sp + 1, sp + 1 + len).toString()); b = b.subarray(sp + 1 + len); }
  eq(msgs.map((m) => { const r = JSON.parse(m.slice(m.indexOf("{"))) as { org: string; action: string }; return `${r.org} ${r.action}`; }).sort(), ["acme deploy", "acme repo.scope_changed", "acme run.end", "acme run.start", "main authority.boundary"], "each record once");
  eq([msgs.length, /^<110>1 2026-12-20T00:00:00\.000Z \S+ loki-hub - run\.start - \{/.test(msgs[0]!), (JSON.parse(msgs[0]!.slice(msgs[0]!.indexOf("{"))) as { model: string }).model], [5, true, "caf\u00e9"], `messages: ${text.slice(0, 200)}`);
  await new Promise((r) => srv.close(r)); await ship(t, "r2", "acme/api", "2026-12-20T00:00:00.000Z"); await stream.streamTick(sq, { now: new Date(Date.now() + 20_000) }); eq(stream.listSinks(sq)[0].failures, 1, "nobody there"); t.close();
});
await leg("a stream's address and key are the owner's to set, and are refused when they would carry a secret or go out unencrypted", async () => {
  const t = mk(), ada = orgs(t), put = (body: object, tok = OWNER) => call(t, "PUT", "/v1/audit/streams/x", { tok, body });
  eq([(await put({ url: "https://siem.example/in" }, ada)).json.code, (await call(t, "GET", "/v1/audit/streams", { tok: ada })).json], ["scope_missing", { streams: [] }], "an organisation's admin reads its own only");
  for (const [body, why] of [[{ url: "http://siem.example/in" }, /must be https/], [{ url: "https://u:p@siem.example/in" }, /must not carry/], [{ url: "ftp://siem.example" }, /must be https/], [{ url: "syslog://logs.example" }, /needs its port/], [{ url: "https://siem.example", secret: "itself" }, /never the secret itself/], [{ url: "https://siem.example", secret: "env:SPLUNK_HEC" }, /does not read as a secret/], [{ url: "https://siem.example", auth_header: "X-Key" }, /needs a header name and a secret/], [{ url: "https://siem.example", org: "nobody" }, /no organisation/], [{}, /give the address/]] as const) { const r = await put(body); ok(r.status === 400 && why.test(r.json.error), `${JSON.stringify(body)}: ${r.text}`); }
  const cli = (...a: string[]) => Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "audit", "stream", ...a, "--db", t.file], { env: { PATH: process.env.PATH!, HOME: t.dir, LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true" }, stdin: "ignore" }), add = cli("add", "siem", "--to", "syslog+tls://logs.example:6514");
  eq([add.exitCode, /siem {2}syslog\+tls:\/\/logs\.example:6514 {2}every organisation/.test(String(add.stdout)), cli("remove", "siem").exitCode, cli("remove", "siem").exitCode, String(cli("list").stdout), cli("add").exitCode], [0, true, 0, 1, "(no streams)\n", 2], `loki audit stream: ${add.stdout}${add.stderr}`); t.close();
});
// #862. Plants (each alone, its leg red, then restored): caps.ts month window without its start; checkCaps `rest < 0` for `<= 0`; the own cap not going before "*";
// spent() without org_id; queue.ts lease without the capped clause; budget_cap.ts adminCapStart returning null on a stop, and without lowerCap.
const NOW = new Date("2027-03-15T12:00:00.000Z"), caps = await import(join(CP, "db/caps.ts"));
const cost = (t: App, run: string, repo: string, actor: string, usd: number, at = "2027-03-10T00:00:00.000Z") => call(t, "POST", "/v1/ingest", { body: { source: "s", run_id: run, events: [ev(run, 0, "run.started", at, { origin_repo: repo, provider: "claude", actor }), ev(run, 1, "cost", at, { usd, input_tokens: 1, output_tokens: 1 }), ev(run, 2, "run.completed", at, { verdict: "PARTIAL", cost_usd: usd })] } });
await leg("spend caps: none until an admin sets one; a person and a project are each held to their own calendar month; a warning before, one clear line when reached", async () => {
  const t = mk(), ada = orgs(t), ask = (person: string | null, repo: string | null) => caps.checkCaps(t.db, { person, repo }, NOW);
  await cost(t, "a", "acme/api", "Mia", 41); await cost(t, "last-month", "acme/api", "Mia", 500, "2027-02-28T23:59:59.999Z"); await cost(t, "elsewhere", "ana/own", "Mia", 900);
  eq(ask("mia", "acme/api"), { org: "acme", left_usd: null, stop: null, warnings: [] }, "no cap: no limit, no word");
  const put = (body: object, tok = ada) => call(t, "PUT", "/v1/org/caps", { tok, body });
  eq((await put({ scope: "person", subject: "mia", usd: 50 })).status, 200, "set by the organisation's admin");
  eq(ask("mia", "acme/api"), { org: "acme", left_usd: 9, stop: null, warnings: ["mia has spent $41.00 of the $50.00 a month an admin of acme allows (82%); $9.00 is left until 1 April"] }, "near: this month, this organisation, whatever the letter case");
  await cost(t, "b", "acme/api", "mia", 9); eq([ask("mia", "acme/api").stop, ask("mia", "acme/api").left_usd], ["mia has spent $50.00 of the $50.00 a month an admin of acme allows. It can start again on 1 April, or when an admin raises it", 0], "reached exactly");
  eq([ask("bo", "acme/api").stop, ask("mia", "ana/own").stop], [null, null], "someone else, and another organisation's work");
  await put({ scope: "person", subject: "*", usd: 10 }); await cost(t, "c", "acme/api", "bo", 10); eq([/^bo has spent \$10\.00 of the \$10\.00/.test(ask("bo", "acme/api").stop ?? ""), /\$50\.00/.test(ask("mia", "acme/api").stop ?? ""), ask("cy", "acme/api").left_usd], [true, true, 10], "each person without a cap of their own; one's own goes first");
  await put({ scope: "person", subject: "mia", usd: null }); await put({ scope: "person", subject: "*", usd: null }); await put({ scope: "project", subject: "Acme/API", usd: 60, warn_pct: 100 });
  eq([ask("cy", "acme/api").stop, ask(null, "acme/api").left_usd], ["acme/api has spent $60.00 of the $60.00 a month an admin of acme allows. It can start again on 1 April, or when an admin raises it", 0], "a project, whoever asks");
  await put({ scope: "project", subject: "acme/api", usd: null }); await put({ scope: "project", subject: "default", usd: 100 }); eq(ask("cy", "acme/api").left_usd, 40, "a project of the organisation with its repositories");
  const list = caps.listCaps(t.db, "acme", NOW); eq([list.month, list.caps.map((c: { subject: string; usd: number; spent_usd: number; set_by: string }) => [c.subject, c.usd, c.spent_usd, c.set_by])], ["2027-03", [["default", 100, 60, "user:ada@acme"]]], "the list says what was spent and who set it");
  for (const [b, why] of [[{ scope: "team", subject: "x", usd: 1 }, /person or project/], [{ scope: "person", subject: "", usd: 1 }, /name the person/], [{ scope: "person", subject: "x", usd: -1 }, /usd must be/], [{ scope: "person", subject: "x", usd: 1, warn_pct: 0 }, /percentage/], [{ scope: "project", subject: "ana/own", usd: 1 }, /not a repository of acme/], [{ scope: "person", subject: "nobody", usd: null }, /there is no cap/]] as const) { const r = await put(b); ok(r.status === 400 && why.test(r.json.error), `${JSON.stringify(b)}: ${r.text}`); }
  ten.createUser(t.db, { id: "op" }); ten.setMembership(t.db, { orgId: "acme", userId: "op", role: "operator" }); eq((await put({ scope: "person", subject: "op", usd: 1e6 }, ten.createToken(t.db, { orgId: "acme", name: "op", userId: "op" }).token)).json.code, "scope_missing", "an operator sets none");
  let said = ""; const io = { out: (x: string) => { said += x; }, err: (x: string) => { said += x; } }; eq([ten.runTenancyCommand(t.db, ["cap", "acme", "--person", "mia", "--usd", "75", "--warn", "50"], io, NOW), /person mia {2}\$75\.00 a month, warns at 50%, \$50\.00 spent in 2027-03/.test(said), ten.runTenancyCommand(t.db, ["cap", "acme", "--person", "mia", "--usd", "none"], io, NOW), ten.runTenancyCommand(t.db, ["cap", "acme", "--usd", "5"], io, NOW), ten.runTenancyCommand(t.db, ["cap", "acme"], io, NOW)], [0, true, 0, 1, 0], `loki enterprise cap: ${said}`); t.close();
});
await leg("a start asks first: a reached cap stops it before anything is spent, a near one is said and the run may spend what is left; with no Hub, no cap or no answer nothing is held up", async () => {
  const t = mk(); orgs(t); const repo = join(t.dir, "checkout"); mkdirSync(repo, { recursive: true }); for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const { budgetStart } = await import(join(ROOT, "loki-ts/src/e10ext/budget_cap.ts")), real = process.stderr.write.bind(process.stderr), fetchImpl = ((u: string, i: RequestInit) => t.app.fetch(new Request(u, i))) as unknown as typeof fetch;
  const start = async (env: Record<string, string> = {}, o: object = { fetchImpl }, usd = 0) => { const cap = { usd, source: "default" }; let text = ""; process.stderr.write = ((x: string) => { text += x; return true; }) as typeof process.stderr.write; try { const code = await budgetStart(repo, "r", cap, { HOME: t.dir, LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: OWNER, ...env }, o); return [code, cap.usd, cap.source, text]; } finally { process.stderr.write = real; } };
  eq(await start(), [null, 0, "default", ""], "no cap set"); const today = new Date().toISOString(); await cost(t, "a", "acme/api", "mia", 9, today); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const near = await start(); eq([near.slice(0, 3), /^loki: mia has spent \$9\.00 of the \$10\.00 a month .*\$1\.00 is left until .*\n$/.test(String(near[3]))], [[null, 1, "budget"], true], `near: ${near[3]}`); eq((await start({}, { fetchImpl }, 0.5)).slice(0, 3), [null, 0.5, "default"], "a smaller cap of one's own stays");
  await cost(t, "b", "acme/api", "mia", 1, today); const full = await start(); eq([full.slice(0, 3), /^loki: run not started: mia has spent \$10\.00 of the \$10\.00 a month an admin of acme allows\. It can start again on .*\n$/.test(String(full[3]))], [[3, 0, "default"], true], `reached: ${full[3]}`);
  eq([(await start({ LOKI_ACTOR: "bo" }))[0], await start({ LOKI_CONTROL: "0" }), (await start({}, { fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch })).slice(0, 1), await start({}, { fetchImpl: (async () => { throw new Error("down"); }) as unknown as typeof fetch })], [null, [null, 0, "default", ""], [null], [null, 0, "default", "loki: the Hub did not answer, or refused this token, so an admin's spend cap and endpoint list were not checked\n"]], "someone else; the Hub off; an older Hub; no answer"); t.close();
});
await leg("what a run is granted is set aside: a second run with a limit cannot be promised it, an ended run gives it back, one with no cost or no report keeps it until an admin releases it", async () => {
  const t = mk(), ada = orgs(t), grant = (run: string, usd: number | null = null) => caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run, usd });
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  eq([grant("r1", 4).left_usd, grant("r2", 20).left_usd, grant("r2", 20).left_usd], [4, 6, 6], "its own limit, then the rest, and asking again replaces");
  const third = grant("r3"); eq([third.left_usd, /set aside for runs that have not reported/.test(third.stop ?? "")], [0, true], "nothing left to promise");
  await cost(t, "r1", "acme/api", "mia", 1); eq(grant("r3", 20).left_usd, 3, "r1 ended at $1: its other $3 is free");
  eq(caps.listCaps(t.db, "acme", NOW).reserved.map((h: { run_id: string; usd: number }) => [h.run_id, h.usd]).sort(), [["r2", 6], ["r3", 3]], "r2 never reported");
  eq((await call(t, "PUT", "/v1/org/caps", { tok: ada, body: { release: "r2" } })).status, 200, "an admin gives it back"); eq(grant("r4").left_usd, 6, "the released money is free again"); t.close();
});
await leg("a run whose sessions were not all priced is counted as unknown spend: a team's figure says so and its reservation is kept", async () => {
  const t = mk(); orgs(t);
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana"); caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run: "u", usd: 4 });
  await cost(t, "u", "acme/api", "mia", 1); t.db.$client.query("update runs set total_sessions = 2 where run_id = 'u'").run();
  eq(caps.listCaps(t.db, "acme", NOW).reserved.map((h: { usd: number }) => h.usd), [3], "the grant still stands");
  ten.createTeam(t.db, { orgId: "acme", id: "t" }); ten.addTeamRepos(t.db, { orgId: "acme", teamId: "t", repos: ["acme/api"] });
  eq(caps.teamSpent(t.db, "acme", "t", NOW).unpriced, 1, "unknown"); t.close();
});
await leg("a team budget grants a second start what a running run's set-aside leaves, previews as before, and refuses by name a run whose cost cannot be known", async () => {
  const t = mk(); orgs(t); const sql = t.db.$client, who = { person: "mia", repo: "acme/api" }, at = "2027-03-10T00:00:00.000Z";
  ten.createTeam(t.db, { orgId: "acme", id: "t" }); ten.addTeamRepos(t.db, { orgId: "acme", teamId: "t", repos: ["acme/api"] });
  sql.query("insert into team_pools (org_id,team,usd,owner,by,at) values ('acme','t',10000000,'ada','ada','1')").run();
  const grant = (run: string, usd: number | null) => caps.checkCaps(t.db, who, NOW, { run, usd });
  const running = (run: string) => call(t, "POST", "/v1/ingest", { body: { source: "s", run_id: run, events: [ev(run, 0, "run.started", at, { origin_repo: "acme/api", actor: "mia" })] } });
  const named = (run: string) => new RegExp(`cost of ${run} is not fully known`).test(caps.checkCaps(t.db, who, NOW).stop ?? "");
  grant("r1", 4); eq((await running("r1")).status, 200, "r1 reports, with no cost yet");
  const seen = caps.previewTeam(t.db, "acme", "t", 5, 30, NOW)!;
  eq([seen.spent, seen.reached], [null, null], "the preview takes no set-aside for a cost");
  const second = grant("r2", 8); eq([second.stop, second.left_usd], [null, 6], "what is left after the set-aside");
  sql.query("update team_pools set usd = 100000000 where org_id = 'acme'").run();
  for (const [field, undo, why] of [["ended_at = started_at", "ended_at = null", "ended with no cost"], ["total_sessions = 1", "total_sessions = 0", "a session with no price"], ["tampered = 1", "tampered = 0", "tampered"], ["conflict = 1", "conflict = 0", "conflicting"]]) {
    sql.query(`update runs set ${field} where run_id = 'r1'`).run(); eq(named("r1"), true, why);
    sql.query(`update runs set ${undo} where run_id = 'r1'`).run(); eq(named("r1"), false, `${why}, put right`);
  }
  grant("open", null); eq((await running("open")).status, 200, "a run with no limit reports");
  eq(named("open"), true, "started with no limit, so nothing stands for its cost"); t.close();
});
await leg("the Hub alone grants: parts of one goal with a limit are never promised the same dollars, a part kept out only by its running siblings waits, and no cap refuses nothing", async () => {
  const t = mk(); orgs(t); const part = (run: string, usd: number | null = 8) => caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run, usd, group: "prog-a" });
  eq([part("p0", null).stop, caps.listCaps(t.db, "acme", NOW).reserved], [null, []], "no cap, nothing held");
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  eq([part("p1").left_usd, part("p2").left_usd], [8, 2], "together they stay inside the cap");
  eq([part("p3").wait, caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW).wait], [true, undefined], "a sibling waits; anyone else is stopped");
  await cost(t, "p1", "acme/api", "mia", 1); eq([part("p3").wait, part("p3").left_usd], [undefined, 7], "a sibling reported: it goes on"); t.close();
});
await leg("goal planning is held before it spends and settled to what it cost, which then counts for everyone", async () => {
  const t = mk(); orgs(t); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const repo = join(t.dir, "checkout"); mkdirSync(repo, { recursive: true }); for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const { planHold } = await import(join(ROOT, "loki-ts/src/e10ext/budget_cap.ts")), fetchImpl = ((u: string, i: RequestInit) => t.app.fetch(new Request(u, i))) as unknown as typeof fetch;
  const held = () => caps.listCaps(t.db, "acme").reserved.map((h: { usd: number }) => h.usd);
  const h = await planHold(repo, "k", { HOME: t.dir, LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: OWNER }, Infinity, { fetchImpl });
  eq(["limit" in h && h.limit, held()], [10, []], "no limit of its own: held to what is left, nothing set aside");
  if ("settle" in h) await h.settle(1.5);
  eq([held(), caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, new Date(), undefined, { group: "prog-k" }).left_usd], [[1.5], 8.5], "what it cost stays counted, for the goal's own parts too");
  const lost = await planHold(repo, "u", { HOME: t.dir, LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: OWNER }, 4, { fetchImpl });
  if ("settle" in lost) await lost.settle(null);
  eq(held().sort(), [1.5, 4], "a cost nobody measured keeps what was set aside"); t.close();
});
await leg("the start check sets nothing aside, so a dispatch, a practice or a refused start holds nothing; the hold is taken for the run that spends and lowers its limit", async () => {
  const t = mk(); orgs(t); const repo = join(t.dir, "checkout"); mkdirSync(repo, { recursive: true }); for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  const { budgetStart, holdSpend } = await import(join(ROOT, "loki-ts/src/e10ext/budget_cap.ts")), fetchImpl = ((u: string, i: RequestInit) => t.app.fetch(new Request(u, i))) as unknown as typeof fetch;
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const env: Record<string, string> = { HOME: t.dir, LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: OWNER, LOKI_E10_MAX_COST_USD: "25" };
  eq([await budgetStart(repo, "prog-x", { usd: 0, source: "default" }, env, { fetchImpl }), caps.listCaps(t.db, "acme").reserved], [null, []], "a check only");
  eq([await holdSpend(repo, "e10-a", env, { fetchImpl }), env.LOKI_E10_MAX_COST_USD, caps.listCaps(t.db, "acme").reserved.map((h: { run_id: string; usd: number }) => [h.run_id, h.usd])], [null, "10", [["e10-a", 10]]], "the run that spends");
  eq(/^run not started: mia has spent .*set aside.*release/.test(String(await holdSpend(repo, "e10-b", { ...env }, { fetchImpl }))), true, "a second run is told why, and who can release"); t.close();
});
await leg("a resumed run is not promised its spend twice: what it had reported when granted does not come off the new grant", async () => {
  const t = mk(); orgs(t); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const grant = () => caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run: "r", usd: 10 }), held = () => caps.listCaps(t.db, "acme", NOW).reserved.map((h: { usd: number }) => h.usd);
  grant(); await cost(t, "r", "acme/api", "mia", 5); eq(held(), [], "ended at a known cost");
  eq([grant().left_usd, held()], [5, [5]], "resumed: the $5 it may still spend is held"); t.close();
});
await leg("a run or planning session with no limit sets nothing aside, and a planning settlement by a run token stops at what it was granted", async () => {
  const t = mk(); orgs(t); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const grant = (run: string, caller = "owner") => caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, new Date(), { run, usd: null, caller }), held = () => caps.listCaps(t.db, "acme").reserved.map((h: { usd: number }) => h.usd);
  eq([grant("a").left_usd, grant("b").left_usd, grant("plan-k", "run:i1").left_usd, held()], [10, 10, 10, []], "nobody stops anybody");
  caps.settlePlanning(t.db, "plan-k", "run:i1", 1_000_000); eq(held(), [10], "no more than granted"); t.close();
});
await leg("a run token cannot shrink or replace a hold another caller made", async () => {
  const t = mk(); orgs(t); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run: "mine", usd: 4, caller: "run:i1" }); caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, NOW, { run: "owners", usd: 4 });
  eq([caps.mayHold(t.db, "run:i1", "i1", "mine"), caps.mayHold(t.db, "run:i2", "i2", "mine"), caps.mayHold(t.db, "run:i2", "i2", "owners"), caps.mayHold(t.db, "run:i2", "i2", "new")], [true, false, false, true], "its own and unheld ids only");
  eq([caps.mayHold(t.db, "service:ci", null, "mine"), caps.mayHold(t.db, "service:ci", null, "new")], [false, true], "a token with no item replaces no other caller's hold"); t.close();
});
await leg("the queue hands out no work of a project that has reached its cap: it waits, other work goes on, and it is handed out once the cap is raised", async () => {
  const t = mk(), sq = t.db.$client, Q = await import(join(CP, "server/routes/queue.ts")); orgs(t); await cost(t, "a", "acme/api", "mia", 5, new Date().toISOString()); caps.setCap(t.db, "acme", { scope: "project", subject: "acme/api", usd: 5 }, "ana");
  for (const [ref, repo] of [["acme/api#1", "acme/api"], ["ana/own#1", "ana/own"]] as const) Q.enqueue(sq, { kind: "start", ref, repo }); const take = () => { const r = Q.lease(sq, { owner: "w" }).body; return r.item?.ref ?? r.reason; };
  eq([take(), take()], ["ana/own#1", "spend_cap"], "the other work, then the reason"); caps.setCap(t.db, "acme", { scope: "project", subject: "acme/api", usd: 6 }, "ana"); eq(take(), "acme/api#1", "raised"); t.close();
});
// The five legs below come from a review of the budget holds by reading. Written, not run.
const holder = async (t: App) => {
  orgs(t); const repo = join(t.dir, "checkout"); mkdirSync(repo, { recursive: true }); for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", "-C", repo, ...a]);
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  const budget = await import(join(ROOT, "loki-ts/src/e10ext/budget_cap.ts")), fetchImpl = ((u: string, i: RequestInit) => t.app.fetch(new Request(u, i))) as unknown as typeof fetch;
  return { ...budget, repo, fetchImpl, env: { HOME: t.dir, LOKI_ACTOR: "mia", LOKI_CONTROL_URL: "http://hub", LOKI_CONTROL_TOKEN: OWNER } as Record<string, string> };
};
await leg("a resumed run's lowered limit still counts its own earlier spend once: the limit is that spend plus what is left", async () => {
  const t = mk(), h = await holder(t); await cost(t, "e10-r", "acme/api", "mia", 6, new Date().toISOString());
  const env = { ...h.env, LOKI_E10_MAX_COST_USD: "25", LOKI_E10_SPENT_USD: "6" };
  eq([await h.holdSpend(h.repo, "e10-r", env, { fetchImpl: h.fetchImpl }), Number(env.LOKI_E10_MAX_COST_USD)], [null, 10], "6 spent, 4 left"); t.close();
});
await leg("two runs with no shared ledger are not one goal: the second is not granted what the first already holds", async () => {
  const t = mk(), h = await holder(t), child = h.groupEnv({ ...h.env, LOKI_E10_MAX_COST_USD: "25" }, 0, h.repo);
  eq(await h.holdSpend(h.repo, "e10-a", { ...child }, { fetchImpl: h.fetchImpl }), null, "the first");
  ok(await h.holdSpend(h.repo, "e10-b", { ...child }, { fetchImpl: h.fetchImpl }), "the second was granted the same money"); t.close();
});
await leg("a hold open over a month end stays set aside while its run has not ended", async () => {
  const t = mk(); orgs(t); caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, new Date("2027-03-31T23:00:00.000Z"), { run: "over", usd: 8 });
  await call(t, "POST", "/v1/ingest", { body: { source: "s", run_id: "over", events: [ev("over", 0, "run.started", "2027-03-31T23:00:00.000Z", { origin_repo: "acme/api", actor: "mia" })] } });
  eq(caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, new Date("2027-04-01T00:30:00.000Z")).left_usd, 2, "still running"); t.close();
});
await leg("a Hub that does not answer the hold is said, not passed over", async () => {
  const t = mk(), h = await holder(t), real = process.stderr.write.bind(process.stderr); let text = "";
  process.stderr.write = ((x: string) => { text += x; return true; }) as typeof process.stderr.write;
  try { await h.holdSpend(h.repo, "e10-s", { ...h.env }, { fetchImpl: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch }); } finally { process.stderr.write = real; }
  ok(/Hub did not answer/.test(text), `nothing was said: ${JSON.stringify(text)}`); t.close();
});
await leg("a hold released by its run's end stays released when retention removes the run", async () => {
  const t = mk(); orgs(t); const P = await import(join(CP, "db/prune.ts")), at = new Date(), month = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  caps.setCap(t.db, "acme", { scope: "person", subject: "mia", usd: 10 }, "ana");
  caps.checkCaps(t.db, { person: "mia", repo: "acme/api" }, month, { run: "old", usd: 8 }); await cost(t, "old", "acme/api", "mia", 1, month.toISOString());
  eq([P.setRetention(t.db.$client, "acme", { runs: 1 }, "ana"), caps.listCaps(t.db, "acme", at).reserved], [null, []], "ended at a known cost");
  P.applyRetention(t.db.$client, new Date(at.getTime() + 2 * 86_400_000));
  eq(caps.listCaps(t.db, "acme", at).reserved, [], "removing the run gave the hold back to nobody"); t.close();
});
// ---- the signed access statement (server/access_statement.ts, GET /v1/audit/statement) ----
const SIGNER = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
const { accessStatement } = await import(join(CP, "server/access_statement.ts"));
const PARTS = ["people", "keys", "hub_owner", "invites", "sign_in", "retention", "endpoints", "region_pin", "company", "streams", "hub_streams", "stops", "audit"];
/** Runs f with only these signing-key settings in the environment, then puts the old ones back. */
const signingEnv = async (set: Record<string, string>, f: () => Promise<void>) => {
  const names = ["LOKI_RECEIPT_SIGNING_KEY", "LOKI_RECEIPT_SIGNING_KEY_FILE", "HOME"], was = names.map((k) => process.env[k]);
  try { delete process.env.LOKI_RECEIPT_SIGNING_KEY; delete process.env.LOKI_RECEIPT_SIGNING_KEY_FILE; Object.assign(process.env, set); await f(); }
  finally { names.forEach((k, i) => { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; }); }
};
const statement = async (t: App, query: string) => { const r = await t.app.fetch(new Request(`http://hub/v1/audit/statement${query}`, { headers: { authorization: `Bearer ${OWNER}` } })); return { status: r.status, head: r.headers, text: await r.text() }; };
const statementRows = (t: App) => t.db.$client.query("select target, result from actions where kind = 'audit.statement'").all() as { target: string; result: string }[];
await leg("the access statement is signed, a changed byte fails the check, it holds no secret, and it leaves as an attachment with one audit row", async () => {
  const pair = generateKeyPairSync("ed25519"), pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string, pub = createPublicKey(pair.privateKey);
  await signingEnv({ LOKI_RECEIPT_SIGNING_KEY: pem }, async () => {
    const t = mk();
    try {
      const tok = orgs(t), people = await import(join(CP, "db/people.ts"));
      people.setProvider(t.db, "acme", { kind: "oidc", issuer: "https://idp.example.test", client_id: "hub", client_secret: "env:SSO_PLACE_MARK_SECRET", base_url: "https://hub.example.test", default_role: "viewer" });
      stream.putSink(t.db.$client, "siem", { url: "https://siem.example.test/in?key=PLACE_MARK_QUERY", org: "acme", secret: "env:STREAM_PLACE_MARK_SECRET", auth_header: "X-Auth-Mark" });
      const r = await statement(t, "?org=acme");
      eq(r.status, 200, "status");
      eq([r.head.get("content-disposition"), r.head.get("cache-control")], ['attachment; filename="loki-access-acme.json"', "no-store"], "an attachment, not stored");
      const rec = JSON.parse(r.text);
      eq([rec.schema, rec.org, rec.signed], ["loki.access_statement/1", "acme", true], "head");
      eq(PARTS.filter((k) => rec[k]?.unread !== undefined), [], "every part was read");
      eq([rec.people.map((m: { user_id: string }) => m.user_id), rec.keys.length, rec.streams.length, rec.sign_in?.kind], [["ada"], 1, 1, "oidc"], "what it holds");
      eq([rec.streams[0].url, rec.hub_streams, rec.company], ["https://siem.example.test", 0, null], "a stream as far as its host, no Hub-wide stream, no company");
      eq(SIGNER.signedRecordProblem(rec, "access statement", pub), null, "the signature holds");
      const edited = r.text.replace('"org": "acme"', '"org": "acmf"');
      ok(edited !== r.text, "nothing was edited");
      ok(SIGNER.signedRecordProblem(JSON.parse(edited), "access statement", pub), "one changed byte passed the check");
      for (const secret of [tok, OWNER, "PLACE_MARK", "X-Auth-Mark", "PRIVATE KEY", new Bun.CryptoHasher("sha256").update(tok).digest("hex")]) ok(!r.text.includes(secret), `the statement holds ${secret.slice(0, 12)}`);
      eq(statementRows(t), [{ target: "acme", result: "ok" }], "one audit row");
    } finally { t.close(); }
  });
});
await leg("with no signing key the access statement says it is unsigned and why, and no key is made", async () => {
  const t = mk(), home = join(t.dir, "home"); mkdirSync(home);
  await signingEnv({ HOME: home }, async () => {
    try {
      orgs(t);
      const r = await statement(t, "?org=acme");
      eq(r.status, 200, "status");
      const rec = JSON.parse(r.text);
      eq([rec.signed, typeof rec.why === "string" && rec.why.length > 0, rec.signature], [false, true, undefined], "unsigned, with a reason");
      ok(!existsSync(join(home, ".loki", "keys", SIGNER.RECEIPT_SIGNER_BASENAME)), "a signing key was made");
    } finally { t.close(); }
  });
});
await leg("a part of the access statement that cannot be read says unread, never an empty list", async () => {
  const t = mk(), home = join(t.dir, "home"); mkdirSync(home);
  await signingEnv({ HOME: home }, async () => {
    try {
      orgs(t);
      const broken = () => { throw new Error("cannot read here\nsecond line"); }, client = { query: broken, prepare: broken };
      const rec = accessStatement({ select: broken, $client: client } as any, client as any, "acme", "ana", {});
      for (const k of PARTS) eq(rec[k], { unread: "cannot read here" }, k);
    } finally { t.close(); }
  });
});
await leg("the access statement names the Hub owner's access and counts only the browsers still paired", async () => {
  const t = mk();
  try {
    orgs(t);
    const auth = await import(join(CP, "server/auth.ts"));
    const kept = auth.mintBrowser(t.db, { label: "laptop", how: "link" }), gone = auth.mintBrowser(t.db, { label: "old phone", how: "phone" });
    t.db.$client.query("update hub_browsers set revoked_at = ? where id = ?").run(new Date().toISOString(), gone.id);
    const r = await statement(t, "?org=acme");
    eq(JSON.parse(r.text).hub_owner, { may: "everything in every organisation of this Hub", paired_browsers: 1 }, "hub_owner");
    for (const secret of [kept.token, kept.id, gone.id]) ok(!r.text.includes(secret), "the statement names a browser or its sign-in");
  } finally { t.close(); }
});
await leg("the access statement lists open invites and sign-in links only, of this organisation, without ids or secrets", async () => {
  const t = mk();
  try {
    orgs(t);
    ten.createOrg(t.db, { id: "beta" });
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
    const put = (id: string, org: string, role: string, expires: string, more: { used?: string; revoked?: string; for_user?: string } = {}) =>
      t.db.$client.query("insert into org_invites (id, org_id, role, invited_by, created_at, expires_at, secret_sha256, used_at, used_by, revoked_at, for_user) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, org, role, "ada", day(-9), expires, `INVITE_MARK_SECRET_${id}`, more.used ?? null, null, more.revoked ?? null, more.for_user ?? null);
    put("INVITE_MARK_open", "acme", "member", day(1));
    put("INVITE_MARK_link", "acme", "viewer", day(2), { for_user: "ada" });
    put("INVITE_MARK_used", "acme", "admin", day(1), { used: day(-1) });
    put("INVITE_MARK_back", "acme", "admin", day(1), { revoked: day(-1) });
    put("INVITE_MARK_late", "acme", "admin", day(-1));
    put("INVITE_MARK_else", "beta", "admin", day(1));
    const r = await statement(t, "?org=acme");
    const rows = (JSON.parse(r.text).invites as { role: string; expires_at: string; for_user: string | null }[]).sort((a, b) => a.role.localeCompare(b.role));
    eq(rows.map((x) => [x.role, x.for_user, Object.keys(x).sort()]), [["member", null, ["expires_at", "for_user", "role"]], ["viewer", "ada", ["expires_at", "for_user", "role"]]], "invites");
    ok(!r.text.includes("INVITE_MARK"), "the statement holds an invite id or secret");
  } finally { t.close(); }
});
await leg("the access statement says which roles a company sign-in gives, and says unread or unreadable for damaged settings", async () => {
  const t = mk();
  try {
    orgs(t);
    const people = await import(join(CP, "db/people.ts"));
    const signIn = async () => JSON.parse((await statement(t, "?org=acme")).text).sign_in;
    eq(await signIn(), null, "no company sign-in");
    people.setProvider(t.db, "acme", { kind: "oidc", issuer: "https://idp.example.test", client_id: "hub", client_secret: "env:SSO_PLACE_MARK_SECRET", base_url: "https://hub.example.test", default_role: "viewer", group_claim: "teams", group_roles: { eng: "member" } });
    people.setDomains(t.db, "acme", ["acme.test"]);
    const said = async () => { const p = await signIn(); return [p.required, p.default_role, p.group_claim, p.group_roles, p.domains, p.provisioned_only, p.unreadable]; };
    eq(await said(), [false, "viewer", "teams", { eng: "member" }, ["acme.test"], false, undefined], "the sign-in");
    ten.createToken(t.db, { orgId: "acme", name: "scim", role: "provisioner" });
    eq((await signIn()).provisioned_only, true, "provisioned only once an identity provider holds a token");
    t.db.$client.query("update sso_providers set domains = ?, group_roles = ? where org_id = ?").run("{", "{", "acme");
    eq(await said(), [false, "viewer", "teams", {}, { unread: "the e-mail domains could not be read" }, true, true], "damaged settings");
  } finally { t.close(); }
});
await leg("an access statement for an unknown organisation is refused", async () => {
  const t = mk();
  try {
    orgs(t);
    eq((await statement(t, "?org=nobody")).status, 400, "status");
    eq(statementRows(t), [], "no statement was recorded");
  } finally { t.close(); }
});
await leg("the export and a request's timeline say a run's result as the run page does, not the stored word", async () => {
  const t = mk(), at = "2026-12-01T00:00:00.000Z", tl = await import(join(CP, "server/timeline.ts"));
  try {
    orgs(t); // an unsigned VERIFIED: the store holds the word, every reader says it was not verified
    eq((await call(t, "POST", "/v1/ingest", { body: { source: "s", run_id: "u1", events: [ev("u1", 0, "run.started", at, { origin_repo: "acme/api", change_id: "c-unsigned" }), ev("u1", 1, "receipt.sealed", at, { verdict: "VERIFIED", signed: false, receipt_sha256: "a".repeat(64) }), ev("u1", 2, "run.completed", at, { verdict: "VERIFIED" })] } })).status, 200, "run");
    const rows = lines((await call(t, "GET", "/v1/audit/export")).text).filter((r) => r.action === "run.end");
    eq(rows.map((r) => r.result), ["UNVERIFIED"], "export");
    const line = tl.timelineOf({ db: t.db, sqlite: t.db.$client, org: "acme", reader: undefined, records: () => [] }, "c-unsigned")?.rows.find((r: { kind: string }) => r.kind === "run");
    eq(line?.say, "A run ended: UNVERIFIED.", "timeline");
  } finally { t.close(); }
});
await leg("a store a newer version changed is refused by the commands that read it, the ask tools and the drill", async () => {
  const t = mk();
  orgs(t);
  t.db.$client.query("insert into __drizzle_migrations (hash, created_at) select 'newer', max(created_at) + 1 from __drizzle_migrations").run();
  t.close();
  const { runControl } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
  const map = (globalThis as { lokiTestStore?: (s: string) => string }).lokiTestStore;
  const store = map ? map(t.file) : t.file;
  // --outbound takes a file only; the other two take the store's own address
  const ways = [["audit", "export", "--db", store], ["prune", "--before", "2030-01-01", "--dry-run", "--db", store],
    ...(map ? [] : [["audit", "export", "--outbound", "--org", "acme", "--db", store]])];
  for (const args of ways) {
    let said = "", wrote = "";
    const [o, e] = [process.stdout.write, process.stderr.write];
    process.stdout.write = ((x: unknown) => { wrote += String(x); return true; }) as typeof o;
    process.stderr.write = ((x: unknown) => { said += String(x); return true; }) as typeof e;
    let rc: number;
    try { rc = await runControl(args, { HOME: t.dir }); } finally { process.stdout.write = o; process.stderr.write = e; }
    ok(rc !== 0 && wrote === "" && said.includes("changed by a newer version of Loki"), `${args.slice(0, 3).join(" ")}: rc ${rc}, out ${wrote.slice(0, 80)}, err ${said.slice(0, 160)}`);
  }
  const where = map ? { LOKI_CONTROL_DB_URL: store } : { LOKI_CONTROL_DB: store };
  let copied = "";
  const write = process.stderr.write;
  process.stderr.write = ((x: unknown) => { copied += String(x); return true; }) as typeof write;
  let code: number;
  try { code = await runControl(["backup", join(t.dir, "files-only"), "--org", "acme", "--files-only"], { HOME: t.dir, LOKI_CONTROL_DB: store }); } finally { process.stderr.write = write; }
  ok(code !== 0 && copied.includes("changed by a newer version of Loki"), `backup --files-only: rc ${code}, ${copied.slice(0, 160)}`);
  const tools = Bun.spawnSync(["bun", join(CP, "ask/tools_server.ts")], { env: { PATH: process.env.PATH!, HOME: t.dir, ...where }, stdin: "ignore", timeout: 30_000 });
  const told = tools.stderr.toString();
  ok(tools.exitCode !== 0 && told.startsWith("The record could not be opened read only:") && told.includes("changed by a newer version of Loki"), `ask tools: rc ${tools.exitCode}, ${told.slice(0, 200)}`);
  const { drillCmd } = await import(join(ROOT, "loki-ts/src/commands/control_drill.ts"));
  let drilled = "";
  const rc = await drillCmd(["--db", store], {}, { store, interactive: true, ask: async () => "drill", out: () => {}, err: (s: string) => { drilled += s; } });
  ok(rc !== 0 && drilled.includes("changed by a newer version of Loki"), `drill: rc ${rc}, ${drilled.slice(0, 200)}`);
  if (!map) {
    const { recordFair, withAnswers } = await import(join(ROOT, "loki-ts/src/features/blocked_answer.ts"));
    const kept = join(t.dir, "kept-run");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "review-accept.json"), JSON.stringify({ items: ["x"] }));
    const open = await withAnswers([{ run_id: "r", id: "x", kind: "review", what: "q", cause: "person" as const, raw: "q" }], () => kept, t.file);
    eq(open.map((i: { id: string }) => i.id), ["x"], "an accepted item stays open while the Hub's later answers cannot be read");
    const said = await recordFair(t.file, join(t.dir, "repo"), { runId: "r", receipt: "0".repeat(64), items: [] });
    ok(typeof said === "string" && said.includes("changed by a newer version of Loki"), `It is fair: ${JSON.stringify(said)}`);
  }
});
for (const l of out) console.log(l);
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(0);
