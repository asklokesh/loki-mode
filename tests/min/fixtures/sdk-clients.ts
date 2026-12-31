import "./home-guard.ts";
// Driver for tests/min/sdk-clients.sh: the Python SDK (sdk/python) and the TypeScript SDK (sdk/typescript/dist) against the real Control Plane
// app (createApp, in-memory DB, a bearer token, loopbackOnly false as in a published container: no SDK call may need a loopback-only route)
// served on a free loopback port. Runs go in through the real /v1/ingest route. Every request the
// SDKs make is recorded, so a method with no Control Plane equivalent is proven to refuse before any request.
// Usage: bun sdk-clients.ts <repo root> <scratch dir>   prints "PASS <leg>" or "FAIL <leg>: <why>" per leg.
import { join } from "node:path";
const ROOT = process.argv[2]!, SCRATCH = process.argv[3]!;
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const { audit } = await import(join(ROOT, "packages/control-plane/src/server/audit.ts"));

const TOKEN = "sdk-test-token";
const seen: string[] = [];
// The optional proof source is configured separately from the frozen runs API.
const { mountVerifyPr } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
const { actorStore } = await import(join(ROOT, "packages/control-plane/src/server/actor.ts"));
const { prDecision } = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
const { Hono } = await import(join(ROOT, "packages/control-plane/node_modules/hono/dist/index.js"));
const calls: string[] = [];
const repo = "acme/web", head = "a".repeat(40), base = "b".repeat(40), check = "https://github.com/acme/web/runs/1";
const requested = { head, base };
const result = { pr: { repo, number: 7 }, head: null, base: null, verdict: "NOT PROVEN", obstacle: "revision_changed",
  checks: [], criteria: 0, blocked: true, reasons: [], notes: [], issues: [] };
const decision = { ...prDecision(result), requested };
const text = JSON.stringify({ ...result, requested, decision: prDecision(result) });
const ref = { orgId: "one", head, base, check, result: text, resultSha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
  bundle: "", sha256: "" };
const t = createApp({ dbPath: ":memory:", repoDir: SCRATCH, loopbackOnly: false, token: TOKEN });
const localHub = createApp({ dbPath: ":memory:", repoDir: SCRATCH, loopbackOnly: true, token: TOKEN,
  prProofSource: { orgId: "one", repo, branch: "main", root: {}, current: async (pr: number) => pr === 7 ? ref : null },
});
const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req: Request, s: unknown) => {
  const u = new URL(req.url);
  if (u.pathname === "/v1/verify-pr/proof") {
    calls.push(req.method);
    if (req.headers.get("authorization") !== "Bearer " + TOKEN) return new Response(null, { status: 403 });
    if (u.searchParams.get("pr") === "9") return Response.json({ decision: { ...decision, outcome: "verified", version: 2 } });
    return localHub.app.fetch(req, s);
  }
  seen.push(`${req.method} ${u.pathname}`);
  return t.app.fetch(req, s);
} });
const url = `http://127.0.0.1:${srv.port}`;
const out: string[] = [];
const pass = (n: string) => out.push(`PASS ${n}`), fail = (n: string, why: string) => out.push(`FAIL ${n}: ${why}`);

const ev = (i: number, type: string, stage: string | null, data: Record<string, unknown>) => ({ v: 1, seq: i, ts: `2026-12-08T10:00:0${i}Z`, run: "r1", type, stage, data });
const evs = [ev(0, "run.started", null, { provider: "claude", model: "haiku" }), ev(1, "stage.completed", "intake", { task: "add multiply", base_sha: "a".repeat(40) }), ev(2, "stage.completed", "implement", {}), ev(3, "run.completed", null, { verdict: "VERIFIED" })];
const ing = await fetch(`${url}/v1/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ source: "q", run_id: "r1", events: evs }) });
if (ing.status !== 200) { process.stdout.write(`FAIL setup: ingest ${ing.status} ${await ing.text()}\n`); srv.stop(true); process.exit(0); }
audit(t.db, { kind: "session.stop", target: "sdk-test", result: "ok" });
audit(t.db, { kind: "config.write", target: "loki.yaml", result: "updated" });
audit(t.db, { kind: "config.write", target: "loki.yaml", result: "refused" });

/** Runs a child with the SDK env; its stdout lines are PASS/FAIL legs. */
async function child(argv: string[], label: string, extraEnv: Record<string, string> = {}): Promise<void> {
  const p = Bun.spawn(argv, { cwd: SCRATCH, env: { PATH: process.env.PATH ?? "", HOME: SCRATCH, LOKI_CONTROL_URL: url, LOKI_CONTROL_TOKEN: TOKEN, DECISION: JSON.stringify(decision), ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const lines = o.split("\n").filter((l) => /^(PASS|FAIL) /.test(l));
  out.push(...lines);
  if (code !== 0 || lines.length === 0) fail(`${label} ran`, `exit ${code}: ${(e || o).split("\n").slice(-4).join(" / ").slice(0, 400)}`);
}

const PY = String.raw`
import os, sys
sys.path.insert(0, os.path.join(sys.argv[1], "sdk", "python"))
import loki_mode_sdk as m
from loki_mode_sdk import client as cm
def leg(name, fn):
    try:
        why = fn()
    except Exception as e:
        why = "raised %s: %s" % (type(e).__name__, e)
    print(("FAIL %s: %s" % (name, why)) if why else ("PASS %s" % name))
def refuses(call, needle):
    try:
        call()
    except m.NotAvailableOnControlPlaneError as e:
        return None if (needle in str(e) and e.status_code is None) else "message %r" % str(e)
    return "did not raise"
def defaults():
    saved = {k: os.environ.pop(k) for k in ("LOKI_CONTROL_URL", "LOKI_CONTROL_TOKEN") if k in os.environ}
    try:
        a = cm.default_base_url()
        os.environ["LOKI_CONTROL_PORT"] = "5000"
        b = cm.default_base_url()
        del os.environ["LOKI_CONTROL_PORT"]
    finally:
        os.environ.update(saved)
    c = m.AutonomiClient()
    if a != "http://127.0.0.1:47821": return "no-env default %s" % a
    if b != "http://127.0.0.1:5000": return "LOKI_CONTROL_PORT default %s" % b
    if c.base_url != os.environ["LOKI_CONTROL_URL"] or c._auth is None: return "env URL/token not used: %s" % c.base_url
leg("py: defaults to the Control Plane port 47821, LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN", defaults)
c = m.AutonomiClient()
leg("py: get_status answers", lambda: None if c.get_status().get("status") in ("idle", "running") else "no status")
def runs():
    ids = [r.id for r in c.list_runs()]
    return None if "q:r1" in ids else "ids %s" % ids
leg("py: list_runs returns the ingested run as source:run", runs)
def list_holds():
    asked, get = [], c._get
    c._get = lambda path, params=None: asked.append(params) or get(path, params=params)
    try:
        c.list_runs()
    finally:
        c._get = get
    return None if asked and all(p.get("full") == 1 for p in asked) else "list_runs did not ask for holds: %s" % asked
leg("py: list_runs asks for what holds each run", list_holds)
leg("py: get_run by source:run and by bare id", lambda: None if c.get_run("q:r1").id == "q:r1" and c.get_run("r1").id == "q:r1" else "wrong id")
leg("py: a finished run's status is the Control Plane's, not the SDK default pending", lambda: None if c.get_run("q:r1").status not in ("", "pending") else "status %r" % c.get_run("q:r1").status)
leg("py: a run carries the word it reads as, not only its status", lambda: None if c.get_run("q:r1").effective_verdict else "no effective_verdict")
def timeline():
    ev = c.get_run_timeline("q:r1")
    return None if [e.event_type for e in ev][:2] == ["run.started", "stage.completed"] and ev[0].run_id == "q:r1" and len(ev) == 4 else "events %s" % [(e.id, e.event_type) for e in ev]
leg("py: get_run_timeline maps the run's events", timeline)
def poll():
    es = m.EventStream(c)
    a, b, d = es.poll_events("q:r1"), es.poll_events("r1", since="1"), es.poll_events("q:r1", since="2026-12-08T10:00:01Z")
    return None if (len(a), [e.id for e in b], len(d)) == (4, ["2", "3"], 2) else "got %s %s %s" % (len(a), [e.id for e in b], len(d))
leg("py: EventStream.poll_events reads /v1 events (after a seq or a timestamp)", poll)
def poll_fraction():
    n = len(m.EventStream(c).poll_events("q:r1", since="2026-12-08T10:00:01.500Z"))
    return None if n == 2 else "got %s events after 10:00:01.500Z" % n
leg("py: a since with a fraction of a second is compared as a time", poll_fraction)
def unreachable():
    try:
        m.AutonomiClient(base_url="http://127.0.0.1:1").list_runs()
    except m.AutonomiError as e:
        return None if e.status_code == 0 else "status %r" % e.status_code
    return "did not raise"
leg("py: a Control Plane that does not answer is an AutonomiError", unreachable)
leg("py: query_audit reads a saved change as done and a refused one as not", lambda: None if sorted(e.success for e in c.query_audit(action="config.write")) == [False, True] else "success %s" % [e.success for e in c.query_audit(action="config.write")])
leg("py: query_audit reads /v1/audit", lambda: None if any(e.action == "session.stop" for e in c.query_audit()) else "no session.stop entry")
leg("py: query_audit filters by action and date", lambda: None if len(c.query_audit(action="session.stop")) == 1 and c.query_audit(action="nope") == [] and c.query_audit(end_date="2000-01-01") == [] else "filters ignored")
leg("py: TaskManager.list_tasks refuses and names list_runs", lambda: refuses(lambda: m.TaskManager(c).list_tasks(), "list_runs()"))
leg("py: list_projects refuses and names list_runs", lambda: refuses(c.list_projects, "list_runs()"))
leg("py: list_runs(project_id) refuses", lambda: refuses(lambda: c.list_runs(project_id="p"), "omit project_id"))
leg("py: cancel_run refuses and names loki stop", lambda: refuses(lambda: c.cancel_run("q:r1"), "loki stop"))
leg("py: replay_run refuses and names loki start", lambda: refuses(lambda: c.replay_run("q:r1"), "loki start"))
leg("py: API keys refuse and name LOKI_CONTROL_TOKEN", lambda: refuses(c.list_api_keys, "LOKI_CONTROL_TOKEN") or refuses(lambda: c.create_api_key("k"), "LOKI_CONTROL_TOKEN") or refuses(lambda: c.rotate_api_key("k"), "LOKI_CONTROL_TOKEN"))
leg("py: tenants refuse", lambda: refuses(c.list_tenants, "no tenants") or refuses(lambda: c.create_tenant("t"), "no tenants"))
leg("py: sessions refuse and name list_runs", lambda: refuses(lambda: m.SessionManager(c).list_sessions("p"), "list_runs()") or refuses(lambda: m.SessionManager(c).get_session("s"), "list_runs()"))
leg("py: task writes refuse", lambda: refuses(lambda: m.TaskManager(c).get_task("1"), "no task queue") or refuses(lambda: m.TaskManager(c).create_task("p", "t"), "no task queue") or refuses(lambda: m.TaskManager(c).update_task("1", status="done"), "no task queue"))
def no_token():
    try:
        m.AutonomiClient(token="wrong").list_runs()
    except m.AuthenticationError:
        return None
    return "a wrong token was accepted"
leg("py: a wrong token is AuthenticationError", no_token)
def decision():
    import json
    args = ("acme/web", 7, "a" * 40, "b" * 40, "https://github.com/acme/web/runs/1")
    if c.get_pr_decision(*args) != json.loads(os.environ["DECISION"]): return "lost pins or basis"
    for pr in (8, 9):
        if c.get_pr_decision(args[0], pr, *args[2:])["outcome"] != "unknown": return "unknown result accepted"
    try:
        m.AutonomiClient(token="wrong").get_pr_decision(*args)
    except m.ForbiddenError:
        return
    return "forbidden accepted"
leg("py: read pinned PR decision", decision)
def not_a_hub():
    bad = []
    for u in os.environ["ODD"].split():
        o = m.AutonomiClient(base_url=u, token="x")
        for n, f in (("status", o.get_status), ("runs", o.list_runs), ("run", lambda: o.get_run("q:r1")), ("timeline", lambda: o.get_run_timeline("q:r1")), ("poll", lambda: m.EventStream(o).poll_events("q:r1")), ("audit", o.query_audit)):
            try:
                bad.append("%s %s answered %r" % (u, n, f()))
            except m.AutonomiError:
                pass
            except Exception as e:
                bad.append("%s %s raised %s" % (u, n, type(e).__name__))
    return "; ".join(bad[:4]) or None
leg("py: an answer that is not a Hub's (not JSON, cut short, not HTTP, no such field, bad address) is AutonomiError, never an empty list", not_a_hub)
def promised():
    import json
    want = json.load(open(os.path.join(sys.argv[1], "sdk", "api-v1.json")))["routes"][0]["answer"]["runs"][0]
    r = c.get_run("q:r1")
    lack = [k for k in want if not hasattr(r, k)]
    return "Run lacks %s" % lack if lack else None if (r.run_id, r.source_id, r.model, r.title, r.cost_usd) == ("r1", "q", "haiku", "add multiply", None) else "got %s" % r
leg("py: a Run carries every promised field; a cost nobody measured is None", promised)
`;

const JS = String.raw`
const root = process.argv[1];
const sdk = await import(root + "/sdk/typescript/dist/index.js");
const out = [];
const leg = async (name, fn) => { let why; try { why = await fn(); } catch (e) { why = "threw " + (e && e.name) + ": " + (e && e.message); } out.push(why ? "FAIL " + name + ": " + why : "PASS " + name); };
const refuses = async (p, needle) => { try { await p(); return "did not reject"; } catch (e) { return e instanceof sdk.NotAvailableOnControlPlaneError && e.statusCode === 0 && e.message.includes(needle) ? null : "rejected with " + e.message; } };
await leg("ts: defaults to the Control Plane port 47821, LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN", () => {
  if (sdk.DEFAULT_BASE_URL !== "http://127.0.0.1:47821") return "DEFAULT_BASE_URL " + sdk.DEFAULT_BASE_URL;
  if (sdk.defaultBaseUrl({}) !== "http://127.0.0.1:47821") return "no-env default " + sdk.defaultBaseUrl({});
  if (sdk.defaultBaseUrl({ LOKI_CONTROL_PORT: "5000" }) !== "http://127.0.0.1:5000") return "port default";
  const c = new sdk.AutonomiClient();
  return c.baseUrl === process.env.LOKI_CONTROL_URL && c.token === process.env.LOKI_CONTROL_TOKEN ? null : "env not used: " + c.baseUrl;
});
const c = new sdk.AutonomiClient();
await leg("ts: getStatus answers", async () => ["idle", "running"].includes((await c.getStatus()).status) ? null : "no status");
await leg("ts: listRuns returns the ingested run as source:run", async () => (await c.listRuns()).some((r) => r.id === "q:r1") ? null : "no q:r1");
await leg("ts: getRun by source:run", async () => (await c.getRun("q:r1")).id === "q:r1" ? null : "wrong id");
await leg("ts: a finished run has a status", async () => { const st = (await c.getRun("q:r1")).status; return typeof st === "string" && st !== "" && st !== "pending" ? null : "status " + JSON.stringify(st); });
await leg("ts: getRunTimeline maps the run's events", async () => { const e = await c.getRunTimeline("q:r1"); return e.length === 4 && e[0].event_type === "run.started" && e[0].run_id === "q:r1" && e[1].phase === "intake" ? null : JSON.stringify(e).slice(0, 200); });
await leg("ts: queryAudit reads /v1/audit", async () => (await c.queryAudit()).some((e) => e.action === "session.stop") ? null : "no session.stop entry");
await leg("ts: queryAudit filters by action and date", async () => (await c.queryAudit({ action: "session.stop" })).length === 1 && (await c.queryAudit({ action: "nope" })).length === 0 && (await c.queryAudit({ end_date: "2000-01-01" })).length === 0 ? null : "filters ignored");
await leg("ts: queryAudit reads a saved change as done and a refused one as not", async () => (await c.queryAudit({ action: "config.write" })).map((e) => e.success).sort().join() === "false,true" ? null : "wrong success");
await leg("ts: listTasks refuses and names listRuns", () => refuses(() => c.listTasks(), "listRuns()"));
await leg("ts: projects refuse and name listRuns", async () => (await refuses(() => c.listProjects(), "listRuns()")) ?? (await refuses(() => c.getProject(1), "listRuns()")) ?? (await refuses(() => c.createProject("p"), "listRuns()")));
await leg("ts: listRuns(projectId) refuses", () => refuses(() => c.listRuns(1), "omit projectId"));
await leg("ts: cancelRun and replayRun refuse", async () => (await refuses(() => c.cancelRun(1), "loki stop")) ?? (await refuses(() => c.replayRun(1), "loki start")));
await leg("ts: API keys refuse and name LOKI_CONTROL_TOKEN", async () => { for (const f of [() => c.listApiKeys(), () => c.createApiKey("k"), () => c.rotateApiKey("k"), () => c.deleteApiKey("k")]) { const w = await refuses(f, "LOKI_CONTROL_TOKEN"); if (w) return w; } return null; });
await leg("ts: tenants refuse", async () => { for (const f of [() => c.listTenants(), () => c.getTenant(1), () => c.createTenant("t"), () => c.deleteTenant(1)]) { const w = await refuses(f, "no tenants"); if (w) return w; } return null; });
await leg("ts: task writes and verifyAudit refuse", async () => (await refuses(() => c.getTask(1), "no task queue")) ?? (await refuses(() => c.createTask(1, "t"), "no task queue")) ?? (await refuses(() => c.verifyAudit(), "loki verify")));
await leg("ts: a wrong token is AuthenticationError", async () => { try { await new sdk.AutonomiClient({ token: "wrong" }).listRuns(); return "accepted"; } catch (e) { return e instanceof sdk.AuthenticationError ? null : e.message; } });
await leg("ts: read pinned PR decision", async () => {
  const args = ["acme/web", 7, "a".repeat(40), "b".repeat(40), "https://github.com/acme/web/runs/1"];
  if (JSON.stringify(await c.getPrDecision(...args)) !== process.env.DECISION) return "lost pins or basis";
  for (const pr of [8, 9]) if ((await c.getPrDecision(args[0], pr, ...args.slice(2))).outcome !== "unknown") return "unknown result accepted";
  try { await new sdk.AutonomiClient({ token: "wrong" }).getPrDecision(...args); }
  catch (e) { return e instanceof sdk.ForbiddenError ? null : e.message; }
  return "forbidden accepted";
});
await leg("ts: an answer that is not a Hub's, or none, is AutonomiError naming the request", async () => {
  const bad = [];
  for (const baseUrl of [...process.env.ODD.split(" "), "http://127.0.0.1:1"]) {
    const o = new sdk.AutonomiClient({ baseUrl, token: "x" });
    for (const [n, f] of Object.entries({ status: () => o.getStatus(), runs: () => o.listRuns(), run: () => o.getRun("q:r1"), timeline: () => o.getRunTimeline("q:r1"), audit: () => o.queryAudit() })) {
      try { bad.push(baseUrl + " " + n + " answered " + JSON.stringify(await f())); }
      catch (e) { if (!(e instanceof sdk.AutonomiError && e.message.includes("GET /"))) bad.push(baseUrl + " " + n + " threw " + e.name + ": " + e.message); }
    }
  }
  return bad.slice(0, 4).join("; ") || null;
});
await leg("ts: the Run type names every promised field", async () => {
  const fs = await import("node:fs");
  const want = Object.keys(JSON.parse(fs.readFileSync(root + "/sdk/api-v1.json", "utf8")).routes[0].answer.runs[0]);
  const type = fs.readFileSync(root + "/sdk/typescript/dist/types.d.ts", "utf8").split("interface Run {")[1].split("\n}")[0];
  const lack = want.filter((k) => !new RegExp("\\b" + k + "\\??:").test(type));
  return lack.length ? "lacks " + lack : null;
});
console.log(out.join("\n"));
`;

// Stand-ins for what else can be listening where a Hub was: a web page, a reply cut short, not HTTP at all, JSON of another program.
const { createServer } = await import("node:net");
const http = (body: string, length = body.length) => `HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`;
const odd = await Promise.all([http("<html>"), http('{"runs":', 60), "garbage\r\n\r\n", http("{}")].map((reply) => new Promise<{ url: string; close: () => void }>((done) => {
  const s = createServer((c) => { c.on("error", () => {}); c.once("data", () => { c.end(reply); }); });
  s.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, close: () => s.close() }));
})));
const ODD = [...odd.map((o) => o.url), "127.0.0.1:1"].join(" ");

await child(["python3", "-I", "-B", "-c", PY, ROOT], "python SDK", { ODD });
await child(["node", "--input-type=module", "-e", JS, ROOT], "TypeScript SDK", { ODD });
for (const o of odd) o.close();
// A licence written as text ("BUSL-1.1") is refused by setuptools before 77: the floor pyproject asks for must build the package.
const pyproject = await Bun.file(join(ROOT, "sdk/python/pyproject.toml")).text();
if (/^license = "/m.test(pyproject) && Number(/"setuptools>=(\d+)/.exec(pyproject)?.[1] ?? 0) < 77) fail("pyproject's setuptools floor reads its licence line", "needs setuptools>=77");
else pass("pyproject's setuptools floor reads its licence line");

const path = "/v1/verify-pr/proof?" + new URLSearchParams({ repo, pr: "7", head, base, check, decision: "1" });
const auth = { authorization: "Bearer " + TOKEN, host: new URL(url).host };
const denied = await localHub.app.fetch(new Request(url + path, { headers: { host: new URL(url).host } }), srv);
if (denied.status === 401) pass("proof requires authentication"); else fail("proof requires authentication", String(denied.status));
const off = createApp({ dbPath: ":memory:", repoDir: SCRATCH, loopbackOnly: true, token: TOKEN });
const missing = await off.app.fetch(new Request(url + path, { headers: auth }), srv);
if (missing.status === 404) pass("no configured trust source"); else fail("no configured trust source", String(missing.status));
if (calls.length === 8 && calls.every(method => method === "GET")) pass("one GET per PR decision");
else fail("one GET per PR decision", calls.join(", "));
for (const change of [{ resultSha256: "0".repeat(64) }, { base: head }, { orgId: "two" }]) {
  const bad = new Hono();
  mountVerifyPr(bad, t.db, () => true, undefined, undefined, {
    orgId: "one", repo, branch: "main", root: {}, current: async () => ({ ...ref, ...change }),
  });
  const query = new URLSearchParams({ repo, pr: "7", head, base, check, decision: "1" });
  const r = await actorStore.run({ kind: "user", orgId: "one", repos: null }, () => bad.request("/v1/verify-pr/proof?" + query));
  if (r.status !== 404) fail("wrong proof rejected", JSON.stringify(change));
  else pass("wrong proof rejected " + Object.keys(change)[0]);
}

// Nothing the SDKs refuse may reach the server, and no request may go to a route the Control Plane does not serve.
const dead = seen.filter((r) => /\/api\/(projects|sessions|v2\/tenants|v2\/api-keys|v2\/audit\/verify|audit\/verify|runs\/)|\/cancel$|\/replay$|^(GET|POST|PUT|DELETE) \/api\/tasks/.test(r));
if (dead.length) fail("refused methods send no request", dead.slice(0, 5).join(", ")); else pass("refused methods send no request");
const legacyOnly = seen.filter((r) => /^GET \/api\/v2\/audit$/.test(r));
if (legacyOnly.length) fail("audit goes to /v1/audit", legacyOnly.join(", ")); else pass("audit goes to /v1/audit");

// The promise in sdk/api-v1.json (#999): the server answers every frozen route with every frozen field in its type, each SDK calls no route outside it,
// and each SDK method it names was seen calling its route.
type Shape = string | Shape[] | { [k: string]: Shape };
type Route = { method: string; path: string; query: string[]; answer: Shape };
const contract = (await Bun.file(join(ROOT, "sdk/api-v1.json")).json()) as { routes: Route[] };
/** The first place where `got` breaks `want`, or null. A "?" type may be null; a field that is absent never passes. */
function breaks(want: Shape, got: unknown, at: string): string | null {
  if (typeof want === "string") {
    const type = want.replace("?", "");
    const fine = got === null ? want.endsWith("?") : typeof got === type;
    return fine ? null : `${at} is ${got === undefined ? "missing" : got === null ? "null" : typeof got}, promised ${want}`;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return `${at} is not a list`;
    if (got.length === 0) return `${at} is empty, so its fields were not checked`;
    return got.map((g, i) => breaks(want[0]!, g, `${at}[${i}]`)).find((x) => x !== null) ?? null;
  }
  if (got === null || typeof got !== "object") return `${at || "the answer"} is not an object`;
  return Object.entries(want).map(([k, w]) => breaks(w, (got as Record<string, unknown>)[k], at ? `${at}.${k}` : k)).find((x) => x !== null) ?? null;
}
const settings: Record<string, string> = { limit: "2", cursor: "0", after: "0" };
for (const r of contract.routes) {
  const path = r.path.replace("{id}", "q:r1").replace("{source}", "q").replace("{run}", "r1");
  for (const query of ["", ...(r.query.length > 0 ? [`?${r.query.map((k) => `${k}=${settings[k]}`).join("&")}`] : [])]) {
    const res = await t.app.fetch(new Request(`${url}${path}${query}`, { method: r.method, headers: { authorization: `Bearer ${TOKEN}` } }));
    const why = res.status === 200 ? breaks(r.answer, await res.json(), "") : `status ${res.status}`;
    if (why === null) pass(`the frozen answer of ${r.method} ${r.path}${query === "" ? "" : ` with ${r.query.join(" and ")}`}`);
    else fail(`the frozen answer of ${r.method} ${r.path}`, why);
  }
}
const pattern = (r: Route): RegExp => new RegExp(`^${r.method} ${r.path.replace(/\{\w+\}/g, "[^/]+")}$`);
const outside = [...new Set(seen)].filter((s) => s !== "POST /v1/ingest" /* this driver's own setup */ && !contract.routes.some((r) => pattern(r).test(s)));
if (outside.length > 0) fail("the SDKs call only frozen routes", outside.join(", "));
else pass("the SDKs call only frozen routes");
const unused = contract.routes.filter((r) => !seen.some((s) => pattern(r).test(s))).map((r) => r.path);
if (unused.length > 0) fail("both SDKs together call every frozen route", unused.join(", "));
else pass("both SDKs together call every frozen route");
const page = await Bun.file(join(ROOT, "docs/api-runs-v1.md")).text();
const names = (want: Shape, at: string): string[] => (Array.isArray(want) ? names(want[0]!, `${at}[]`) : typeof want === "object" ? Object.entries(want).flatMap(([k, w]) => names(w, at ? `${at}.${k}` : k)) : [at]);
const undocumented = contract.routes.flatMap((r) => [...(page.includes(r.path) ? [] : [r.path]), ...(r.path === "/v1/runs/{id}" ? [] : names(r.answer, "").filter((f) => !page.includes(`\`${f}\``)))]);
if (undocumented.length > 0) fail("docs/api-runs-v1.md names every frozen route and field", undocumented.join(", "));
else pass("docs/api-runs-v1.md names every frozen route and field");
// The result word of an audit row is not only `ok`: the page must say so, or a reader takes successes for failures.
const resultRow = page.split("\n").find((l) => l.startsWith("| `actions[].result` |")) ?? "";
const unnamed = ["saved", "run.answer", "chat.answer", "HTTP status", "queue.stage", "queue.checkpoint", "queue.finish_receipt"].filter((w) => !resultRow.includes(w));
if (unnamed.length > 0) fail("docs/api-runs-v1.md says what an audit result holds", unnamed.join(", "));
else pass("docs/api-runs-v1.md says what an audit result holds");

srv.stop(true);
process.stdout.write(`${out.join("\n")}\n`);
process.exit(0);
