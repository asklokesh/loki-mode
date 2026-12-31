import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: Hub decisions on a finished run (packages/control-plane/src/server/routes/decisions.ts, registerDecisions).
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: no fixture owns run decisions; control-tenancy.ts and control-queue.ts each own their lane.
// In-process on SQLite files under argv[3]: nothing is bound, no run is started, GitHub is never called (gh and the push script are stubs that
// record their argv; the stub script writes only under argv[3]).
// Usage: bun control-decisions.ts <repo root> <temp dir>
//
// Planted defects (run 2026-12-09, each applied alone to routes/decisions.ts at commit 59caa6cca, run through LOCAL_CI_ONLY=control-ui, then
// restored with git checkout of that one file; every one turned at least one leg red):
//   P1 runView keeps every not_proven line, not only holds "yes" (8 legs, among them item_not_holding); P2 POST decisions skips the
//   TESTED check (the not-ready leg); P3 itemState ignores the receipt sha (the stale leg); P4 scopedRefusal skips runInOrg (the
//   tenancy handler leg); P5 ready skips all_fair (5 legs, among them "ready is refused until"); P6 ready writes no audit row (the audit leg);
//   P7 ready sets loki/receipt success (the ready leg, "never success").
// Head drift (review MUST, 2026-12-09): the repo under argv[3] is a real git checkout holding the sealed commit A, this run's Wall child W of A and a
// later commit C on A that is not the Wall's; each run has a real receipt.json whose receipt_sha256 is computed, so ready reads the sealed head through
// the route's own reader. Planted defects for these legs are listed at the head-drift legs below.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; // the stub repository lives under the temp dir; ingest refuses such a source otherwise
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const dec = await import(join(CP, "server/routes/decisions.ts"));
const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { actorStore } = await import(join(CP, "server/actor.ts"));
const { Hono } = await import(Bun.resolveSync("hono", CP));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const realOut = process.stdout.write.bind(process.stdout);
process.stderr.write = (() => true) as typeof process.stderr.write;

// ---- stubs: the push script logs its argv (one JSON line per call), gh answers pr view from a mutable record ----
const LOG = join(T, "push.log"), SCRIPT = join(T, "push-stub.sh");
// A file named fail-<mode> under argv[3] makes that mode exit 1 (the comment-retry leg).
writeFileSync(SCRIPT, `#!/usr/bin/env bash\nprintf '%s\\n' "$(python3 -I -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@")" >> ${JSON.stringify(LOG)}\n[ -e ${JSON.stringify(T)}/"fail-$1" ] && exit 1\n[ "$1" = pr-ready ] && printf '%s\\n' "$5"\nexit 0\n`);
chmodSync(SCRIPT, 0o755);
const pushCalls = (): string[][] => (existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
// ---- the checkout: A (the sealed commit), W (this run's Wall child of A), C (a later push on A that is not the Wall's) ----
const dir = join(T, "app"), REPO = join(dir, "repo"); mkdirSync(REPO, { recursive: true });
const git = (...args: string[]) => { const r = spawnSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: T, GIT_CONFIG_NOSYSTEM: "1" } }); if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
git("init", "-q", "-b", "main"); writeFileSync(join(REPO, "app.txt"), "app\n"); git("add", "app.txt"); git("commit", "-q", "-m", "base");
writeFileSync(join(REPO, "app.txt"), "app fixed\n"); git("commit", "-q", "-am", "fix"); const HEAD = git("rev-parse", "HEAD");
const WALL_REL = "tests/wall.test.ts", WALL_BYTES = "test('wall', () => {});\n", WALL_ABS = join(REPO, WALL_REL);
mkdirSync(join(REPO, "tests"), { recursive: true }); writeFileSync(WALL_ABS, WALL_BYTES); git("add", WALL_REL);
git("commit", "-q", "-m", "test: loki acceptance checks (Wall)", "-m", "Loki-Wall-Publish: hub-r1\nLoki-Run: hub-r1"); const WALL_CHILD = git("rev-parse", "HEAD");
git("checkout", "-q", "--detach", HEAD); writeFileSync(join(REPO, "app.txt"), "app pushed later\n"); git("commit", "-q", "-am", "a later push"); const LATER = git("rev-parse", "HEAD");
git("checkout", "-q", "main");
const receiptFor = (run: string, over: Record<string, unknown> = {}) => {
  const body: Record<string, unknown> = { schema: "loki.v10.receipt/1", run_id: run, head_sha: HEAD,
    verdict: "VERIFIED", merge_check: {head: HEAD, target:"release/v1", target_sha:"b".repeat(40), state:"clean", result:"pass", tree:"c".repeat(40), checks:["suite"]}, wall: { files: [{ path: WALL_ABS, sha256: createHash("sha256").update(WALL_BYTES).digest("hex") }], passed: true }, not_proven: [], ...over };
  const hash = computeReceiptHash(body) as string;
  mkdirSync(join(REPO, ".loki", "runs", run), { recursive: true });
  writeFileSync(join(REPO, ".loki", "runs", run, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt: null, kid: null } }, null, 2) + "\n");
  return hash;
};
const PR = "https://github.com/o/r/pull/106";
const ghCalls: string[][] = [];
let prState = { url: PR, number: 106, state: "OPEN", isDraft: true, headRefName: "loki/e10-hub-r1", headRefOid: HEAD, body: "## Loki: TESTED\noriginal body" };
let duringView: (() => Promise<void>) | undefined;
const gh = async (argv: string[]) => {
  ghCalls.push(argv);
  await duringView?.();
  return { code: 0, stdout: JSON.stringify(prState), stderr: "" };
};
let policyMode: "allow" | "approval" | "deny" = "allow";
const policy = () => (policyMode === "allow" ? { decision: "allow", reason: "no policy file" } : policyMode === "deny" ? { decision: "deny", reason: "pr denied by rule r1" } : { decision: "approval", reason: "needs approval", record: { id: "b".repeat(64) } });
// The publish route's runner: records argv and cwd, answers what pubOut says. No loki binary is ever run here.
let pubOut: { exit: number | null; stdout: string; stderr: string } = { exit: 0, stdout: "", stderr: "" };
const pubCalls: [string[], string][] = [];
const deps = { pushScript: SCRIPT, gh, policy, originOf: () => "https://github.com/o/r.git", bin: "loki-test-bin", publish: async (argv: string[], cwd: string) => { pubCalls.push([argv, cwd]); return pubOut; } };
// routes/index.ts registers registerDecisions in routeModules; the legs put the stubbed push script, gh and policy gate in its place.
const mods = routeModules as unknown as Array<(ctx: unknown) => void>, decAt = mods.indexOf(dec.registerDecisions as never);
if (decAt < 0) throw new Error("routes/index.ts does not register registerDecisions");
mods[decAt] = (ctx) => dec.registerDecisions(ctx as never, deps as never);

// ---- the run: FireLater#101 (display-label-run.json, one hold: an edited existing test), with run.started, a receipt sha and run.completed ----
const fx = JSON.parse(readFileSync(join(ROOT, "tests/min/fixtures/display-label-run.json"), "utf8")) as { events: { type: string; stage: string | null; ts: string; data: Record<string, unknown> }[] };
const SHA1 = receiptFor("hub-r1"), SHA2 = "2".repeat(64), SHA4 = receiptFor("hub-r4");
const receiptPath = join(REPO, ".loki/runs/hub-r1/receipt.json"), originalReceipt = readFileSync(receiptPath, "utf8");
const runEvents = (run: string, edit?: (e: { type: string; stage: string | null; data: Record<string, unknown> }) => void) => {
  const list = [{ type: "run.started", stage: null, ts: "2026-12-09T15:37:21.000Z", data: { provider: "claude", model: "haiku", task_source: "issue", issue_ref: "o/r#101", origin_repo: "o/r" } }, ...fx.events.map((e) => structuredClone(e))];
  const sealNp = (list.find((e) => e.type === "stage.completed" && e.stage === "seal")!.data.not_proven as string[]).slice();
  list.push({ type: "run.completed", stage: null, ts: "2026-12-09T16:10:00.000Z", data: { verdict: "NOT_PROVEN", not_proven: sealNp, pr_url: PR } });
  for (const e of list) { if (e.type === "receipt.sealed") e.data.receipt_sha256 = SHA1; edit?.(e); }
  return list.map((e, seq) => ({ v: 1, seq, ts: e.ts, run, type: e.type, stage: e.stage, data: e.data }));
};
const OWNER = "owner-test-token-decisions";
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
const call = async (app: { fetch: (r: Request, e?: unknown) => Response | Promise<Response> }, method: string, path: string, o: { tok?: string; body?: unknown; headers?: Record<string, string>; peer?: string } = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1", ...(o.headers ?? {}) };
  if (o.tok !== undefined) headers.authorization = `Bearer ${o.tok}`;
  if (o.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
  const r = await app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), { requestIP: () => ({ address: o.peer ?? "127.0.0.1" }) });
  const text = await r.text();
  let json: Record<string, unknown> = {}; try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  return { status: r.status, text, json };
};
const ingest = async (run: string, events: unknown[]) => { const r = await call(t.app, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcH", run_id: run, events } }); ok(r.status === 200, `ingest ${run}: ${r.status} ${r.text}`); };
await ingest("hub-r1", runEvents("hub-r1"));
await ingest("hub-r2", runEvents("hub-r2", (e) => { if (e.type === "stage.completed" && e.stage === "seal") (e.data.issue_acceptance as { status: string }[])[3]!.status = "unmet"; }));
await ingest("hub-r4", runEvents("hub-r4", (e) => { if (e.type === "receipt.sealed") e.data.receipt_sha256 = SHA4; }));
t.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values ('srcH', ?, 'r', '2026-12-09T00:00:00Z')").run(REPO);
const D = "/v1/runs/srcH/hub-r1/decisions", READY = "/v1/runs/srcH/hub-r1/ready";
const audits = (kind: string) => t.db.$client.query("select actor, kind, target, result, detail from actions where kind = ? order by id").all(kind) as { actor: string; kind: string; target: string; result: string; detail: string }[];
const rows = () => (t.db.$client.query("select count(*) n from run_decisions").get() as { n: number }).n;

let itemId = "";
await leg("GET decisions: the TESTED run lists its one holding item (the edited test), undecided, all_fair false", async () => {
  const r = await call(t.app, "GET", D, { tok: OWNER });
  eq([r.status, r.json.display_label, r.json.decidable, r.json.receipt_sha256, r.json.all_fair], [200, "TESTED", true, SHA1, false], "summary");
  const items = r.json.items as { id: string; kind: string; file: string | null; decision: unknown }[];
  itemId = items[0]?.id ?? "";
  eq(items.map((i) => [i.kind, i.file, i.decision]), [["weakened or changed tests", "backend/tests/unit/jobs/index.test.ts", null]], "items");
});
await leg("a decision on an item that does not hold the label is refused (422 item_not_holding) and nothing is stored", async () => {
  const before = rows();
  for (const item of ["one reviewer", "pre red: renders search input", "visual evidence skipped: no changed page files (set LOKI_VISUAL_EVIDENCE=1 for the API transcript)", "nonsense"]) {
    const r = await call(t.app, "POST", D, { tok: OWNER, body: { item, decision: "fair" } });
    eq([r.status, r.json.code], [422, "item_not_holding"], item);
  }
  eq(rows(), before, "rows stored");
});
await leg("a decision on a run that is not TESTED is refused (409 not_ready_for_review)", async () => {
  const r = await call(t.app, "POST", "/v1/runs/srcH/hub-r2/decisions", { tok: OWNER, body: { item: "backend/tests/unit/jobs/index.test.ts", decision: "fair" } });
  eq([r.status, r.json.code, r.json.display_label], [409, "not_ready_for_review", "NOT_PROVEN"], "not ready");
  eq((await call(t.app, "POST", "/v1/runs/srcH/nope/decisions", { tok: OWNER, body: { item: "x", decision: "fair" } })).status, 404, "unknown run");
});
await leg("input is bounded and cleaned: bad decision, oversized item, oversized body, non-JSON content type are refused", async () => {
  eq((await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "approve" } })).json.code, "invalid_decision", "decision enum");
  eq((await call(t.app, "POST", D, { tok: OWNER, body: { item: "x".repeat(2000), decision: "fair" } })).json.code, "invalid_item", "item cap");
  eq((await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair", note: "n".repeat(9000) } })).status, 413, "body cap");
  eq((await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" }, headers: { "content-type": "text/plain" } })).status, 400, "content type");
  eq((await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" }, headers: { origin: "https://evil.example" } })).status, 403, "cross-site origin");
  eq(rows(), 0, "nothing stored");
});
await leg("ready is refused until every holding item is decided fair (409 not_all_fair); GitHub is not called", async () => {
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  eq([r.status, r.json.code], [409, "not_all_fair"], "ready before");
  eq([pushCalls().length, ghCalls.length], [0, 0], "no GitHub call");
});
// E4: the note is a realistic sentence (long, double quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, two lines): accepted, its lines
// joined with a space. Red if clean() or the note check gains a character allowlist (the note is stored as data, never run).
// Plant: decisions.ts without its runHold line in the decisions route (the yes is then stored).
await leg("a change that waits for a company's own station takes no fair (409 held_by_station) and nothing is stored", async () => {
  const sql = t.db.$client, before = rows(), at = "2026-12-23T00:00:00Z";
  const org = (sql.query("select id from orgs where owner = 1").get() as { id: string }).id;
  await call(t.app, "GET", "/v1/work", { tok: OWNER }); // the index is brought up to date when it is read
  const w = sql.query("select id, change_id, latest_run from work_index where latest_source = 'srcH' and latest_run in ('hub-r1', 'hub-r4', 'hub-r2') limit 1").get() as { id: string; change_id: string; latest_run: string };
  sql.query("update work_index set latest_run = 'hub-r1' where id = ?").run(w.id);
  sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'stations', 'on', 'owner', ?)").run(org, at);
  sql.query("insert into stations (id, org_id, name, address, state, by, at) values ('st1', ?, 'Licences', 'https://s.invalid', 'on', 'owner', ?)").run(org, at);
  sql.query("insert into station_asks (id, org_id, station_id, change_id, head, state, asked_at) values ('sa1', ?, 'st1', ?, ?, 'asked', ?)").run(org, w.change_id, HEAD, at);
  const receipt = join(REPO, ".loki", "runs", "hub-r1", "receipt.json"), kept = readFileSync(receipt, "utf8"); // the ask is about the base and head the receipt names
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(kept), base_sha: HEAD }));
  const r = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" } });
  writeFileSync(receipt, kept);
  sql.query("delete from station_asks").run(); sql.query("delete from stations").run(); sql.query("delete from org_switches where name = 'stations'").run();
  sql.query("update work_index set latest_run = ? where id = ?").run(w.latest_run, w.id);
  eq([r.status, r.json.code, rows()], [409, "held_by_station", before], "a yes while the station has not answered");
});
await leg("not_fair is stored and returns the exact request the retry route accepts, with the restore-the-test note (not started)", async () => {
  const S = `The assertion was loosened: it's checking "any error" now (see backend/tests/unit/jobs/index.test.ts)... so a wrong status code would still pass.\nSecond line: restore expect(res.status).toBe(404) and keep the new fixture.`;
  const r = await call(t.app, "POST", D, { tok: OWNER, body: { item: "backend/tests/unit/jobs/index.test.ts", decision: "not_fair", note: S } });
  eq([r.status, r.json.all_fair, (r.json.decision as { decision: string }).decision, (r.json.decision as { note: string }).note], [200, false, "not_fair", S.replace("\n", " ")], "stored, note cleaned");
  const opened = r.json.decision as { by: string; dispute: { owner: string; status: string; evidence: unknown } };
  eq([opened.dispute.owner, opened.dispute.status, opened.dispute.evidence], [opened.by, "open", null], "dispute belongs to the deciding person");
  const rt = r.json.retry as Record<string, unknown>;
  eq([rt.method, rt.path, rt.body, rt.headers, rt.note_carried], ["POST", "/v1/runs/srcH/hub-r1/retry", { note: rt.note }, { "content-type": "application/json" }, true], "retry payload: the note rides in the body (HUB-ACTIONS item 6)");
  ok(String(rt.note).startsWith("Restore the original test (weakened or changed tests: backend/tests/unit/jobs/index.test.ts) and rerun."), `note: ${rt.note}`);
  // the retry route reads that note and hands it to the new run (control-hub.ts "HUB send back" proves the delivery end to end)
  const control = readFileSync(join(CP, "server/routes/control.ts"), "utf8");
  ok(control.includes('guarded("retry"') && control.includes("(b as { note?: unknown } | null)?.note") && control.includes("deliverDirection("), "the retry route reads body.note and delivers it");
  eq([pushCalls().length, ghCalls.length], [0, 0], "nothing started, no GitHub call");
});
// Plant W1: routes/decisions.ts returns the retry request for every not_fair decision again: this leg goes red.
await leg("not_fair on work started from words offers no send back from a machine without its record while its pull request is open: a new start here would open a second one; once it is closed, it does", async () => {
  await ingest("hub-w1", runEvents("hub-w1", (e) => { if (e.type === "run.started") Object.assign(e.data, { task_source: "text", issue_ref: null }); }));
  const W = "/v1/runs/srcH/hub-w1/decisions", say = "Start it again with the same words on the machine it ran on; it goes on with the open pull request.";
  const no = () => call(t.app, "POST", W, { tok: OWNER, body: { item: "backend/tests/unit/jobs/index.test.ts", decision: "not_fair" } });
  const here = await no(); eq([here.json.no_send_back ?? null, (here.json.retry as { path: string }).path], [null, "/v1/runs/srcH/hub-w1/retry"], "where it ran, it goes on with the open pull request");
  const kept = t.db.$client.query("select * from local_repos where source_id = 'srcH'").get() as Record<string, string>; t.db.$client.query("delete from local_repos where source_id = 'srcH'").run();
  const a = await no(); eq([a.status, a.json.no_send_back, a.json.retry ?? null], [200, say, null], "the decision");
  eq((await call(t.app, "GET", W, { tok: OWNER })).json.no_send_back, say, "the page's own read");
  t.db.$client.query("insert into pr_state (pr_url, state, checked_at) values (?, 'closed', '2026-12-09T17:00:00Z')").run(PR);
  try { const b = await no(); eq([b.json.no_send_back ?? null, (b.json.retry as { path: string }).path], [null, "/v1/runs/srcH/hub-w1/retry"], "closed"); }
  finally { t.db.$client.query("delete from pr_state where pr_url = ?").run(PR); t.db.$client.query(`insert into local_repos (${Object.keys(kept).join(",")}) values (${Object.keys(kept).map(() => "?").join(",")})`).run(...Object.values(kept)); }
});
await leg("fair is stored; the same decision again is idempotent (existing, no new row); GET reads all_fair true", async () => {
  const a = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" } });
  const n = rows();
  const b = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" } });
  eq([a.status, a.json.existing, a.json.all_fair, b.status, b.json.existing, rows()], [200, false, true, 200, true, n], "fair twice");
  const g = await call(t.app, "GET", D, { tok: OWNER });
  eq([g.json.all_fair, (g.json.items as { decision: string }[])[0]!.decision, (g.json.decisions as unknown[]).length], [true, "fair", 2], "GET");
});
await leg("replaying a dispute after acceptance cannot reopen it or offer another retry", async () => {
  const g = await call(t.app, "GET", D, { tok: OWNER });
  const [fair, original] = g.json.decisions as { id: number; note: string; dispute: { status: string; resolved_by_decision: number } }[];
  eq([original!.dispute.status, original!.dispute.resolved_by_decision], ["resolved", fair!.id], "resolution");
  const current = (g.json.items as { dispute: { owner: string; status: string; resolved_by_decision: number } }[])[0]!;
  eq([current.dispute.status, current.dispute.resolved_by_decision], ["resolved", fair!.id], "the current item retains the closed dispute");
  const n = rows();
  const r = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "not_fair", note: original!.note, receipt_sha256: SHA1 } });
  eq([r.status, r.json.existing, r.json.all_fair, "retry" in r.json, rows()], [200, true, true, false, n], "resolved replay");
});
await leg("policy: a denying policy refuses ready (403 policy_denied), one requiring approval refuses it (409, names the decision id); GitHub not called", async () => {
  policyMode = "deny"; const d = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  policyMode = "approval"; const a = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  policyMode = "allow";
  eq([d.status, d.json.code, a.status, a.json.code, a.json.approve], [403, "policy_denied", 409, "policy_requires_approval", `loki policy approve ${"b".repeat(64)}`], "policy");
  eq([pushCalls().length, ghCalls.length], [0, 0], "no GitHub call");
});
await leg("ready on a non-loopback peer is refused (403) before anything else", async () => {
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {}, peer: "10.0.0.5" });
  eq([r.status, r.json.code], [403, "loopback_only"], "remote peer");
});
// Head drift. Planted defects (run 2026-12-09 on rel-hub2 after 8dbe103df through LOCAL_CI_ONLY=control-ui, routes/decisions.ts restored from
// HEAD after each; the legs that went red): H1 the ready route skips headCovered: both head-drift route legs (and, by order, the edited-receipt
// and ready legs). H2 headCovered answers true for any head: the same plus the Wall-child leg. H3 sealedHeadOf trusts the receipt's own
// receipt_sha256 instead of hashing it: the edited-receipt leg alone. R1 any earlier ready row answers "unchanged": the comment-retry leg alone.
// M1 quiet returns the text as is: the code-span leg.
const readyRows = (run: string) => (t.db.$client.query("select count(*) n from run_ready where run_id = ?").get(run) as { n: number }).n;
await leg("head drift: a pull request whose head is a later push on the sealed commit is refused (409 head_moved, both shas); nothing is marked, commented or given a status", async () => {
  const n = pushCalls().length;
  prState = { ...prState, headRefOid: LATER };
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  prState = { ...prState, headRefOid: HEAD };
  eq([r.status, r.json.code, r.json.sealed_head, r.json.pr_head], [409, "head_moved", HEAD, LATER], `later push ${r.text.slice(0, 200)}`);
  eq([pushCalls().length - n, readyRows("hub-r1")], [0, 0], "no push-script call, no ready row");
  ok(audits("run.ready").some((x) => x.result === "refused" && x.detail === `head_moved sealed ${HEAD} pr ${LATER}`), "audited with both shas");
});
await leg("head drift: a head this checkout does not have (pushed from elsewhere) is refused (409 head_moved)", async () => {
  prState = { ...prState, headRefOid: "c".repeat(40) };
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  prState = { ...prState, headRefOid: HEAD };
  eq([r.status, r.json.code, readyRows("hub-r1")], [409, "head_moved", 0], "unknown head");
});
await leg("head drift: an edited receipt.json (no longer hashing to its sha) refuses ready before GitHub is called (409 receipt_unverifiable)", async () => {
  const f = join(REPO, ".loki", "runs", "hub-r1", "receipt.json"), orig = readFileSync(f, "utf8"), g0 = ghCalls.length;
  writeFileSync(f, orig.replace(HEAD, LATER));
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  writeFileSync(f, orig);
  eq([r.status, r.json.code, ghCalls.length - g0, readyRows("hub-r1")], [409, "receipt_unverifiable", 0, 0], "edited receipt");
  eq((dec.sealedHeadOf(REPO, "hub-r1", SHA2) as { error?: string }).error, "the run's receipt.json is not the receipt this server recorded as current", "a receipt that is not the current one");
});
await leg("only a completed merge check for the sealed head can supply the approval target", async () => {
  const run = "receipt-merge", check = {head:HEAD, state:"same", result:"pass", target:"main", target_sha:LATER};
  const read = (merge_check: unknown) => dec.sealedHeadOf(REPO,run,receiptFor(run,{merge_check, base_sha:HEAD})).target;
  eq(read(check), {branch:"main",sha:LATER}, "the target can be newer than the run base");
  for (const patch of [{head:LATER},{result:"void"},{result:"not_run"},{state:"unknown"},{state:"clean"},
    {target_sha:"0".repeat(40)},{target_sha:null},{target:"bad..ref"}])
    eq(read({...check,...patch}),undefined,"hold invalid target "+JSON.stringify(patch));
  eq(read(undefined),undefined,"no fallback to starting base");
});
await leg("head drift: this run's Wall child of the sealed commit is covered; a Wall child with other bytes, or of another run, is not", async () => {
  const s = dec.sealedHeadOf(REPO, "hub-r1", SHA1) as { head: string; wallFiles: unknown[] };
  eq([s.head, s.wallFiles.length], [HEAD, 1], "sealed head read from the receipt");
  eq([await dec.headCovered(REPO, "hub-r1", s, HEAD), await dec.headCovered(REPO, "hub-r1", s, WALL_CHILD), await dec.headCovered(REPO, "hub-r1", s, LATER)], [true, true, false], "A, W, C");
  eq(await dec.headCovered(REPO, "hub-r9", s, WALL_CHILD), false, "another run's trailer");
  eq(await dec.headCovered(REPO, "hub-r1", { ...s, wallFiles: [{ path: WALL_ABS, sha256: "0".repeat(64) }] }, WALL_CHILD), false, "other bytes");
});
// Plant: mayMerge taking the sealed commit when the Hub read another (the Wall child of a finished run is then called a commit Loki did not check).
await leg("a merge is offered for the commit the Hub last read when the run covers it, never for a later push, and not while a harm is open", async () => {
  const { mergeDoor } = await import(join(CP, "server/routes/ship.ts")), { syncWork } = await import(join(CP, "server/work_index.ts"));
  const sql = t.db.$client;
  syncWork(t.db);
  const was = sql.query("select w.id id, w.state state, w.harm harm, w.proof_proven proven, w.proof_total total, w.latest_run run, w.change_id change, w.org_id org from work_index w join changes c on c.change_id = w.change_id where c.pr_url = ? limit 1").get(PR) as { id: string; state: string; harm: string | null; proven: number; total: number; run: string; change: string; org: string | null };
  const put = (state: string, harm: string | null, proven: number, total: number, run: string) => sql.query("update work_index set state = ?, harm = ?, proof_proven = ?, proof_total = ?, latest_run = ? where id = ?").run(state, harm, proven, total, run, was.id);
  const read = (head: string) => sql.query("insert into pr_outcomes(pr_url, repo, state, head_sha, checked_at) values(?, 'o/r', 'open', ?, '2026-12-09T17:00:00Z') on conflict(pr_url) do update set head_sha = excluded.head_sha").run(PR, head);
  const offer = async () => { const r = await mergeDoor({ db: t.db, sqlite: sql } as never).offer(was.change, "o/r", ten.ownerOrg(t.db)) as { head?: string; code?: string }; return r.code ?? r.head; };
  try {
    put("ready", null, 3, 3, "hub-r1");
    eq(await offer(), HEAD, "nothing read: the sealed commit");
    read(WALL_CHILD); eq(await offer(), WALL_CHILD, "this run's Wall child");
    read(LATER); eq(await offer(), "head_moved", "a later push");
    read(HEAD); put("ready", "secret", 3, 3, "hub-r1"); eq(await offer(), "not_ready", "a harm is open");
  } finally {
    put(was.state, was.harm, was.proven, was.total, was.run);
    sql.query("delete from pr_outcomes where pr_url = ?").run(PR);
  }
});
// Plant: merge-many without its catch (one merge that breaks off then hides which of the others were asked for); or one that stops at the first refusal.
await leg("several merges on one press: the ready one is asked for at its commit, a moved commit and an unknown change are named, and one that breaks off does not hide the others", async () => {
  const { deliveryIo } = await import(join(CP, "server/routes/ship.ts")), { syncWork } = await import(join(CP, "server/work_index.ts"));
  const sql = t.db.$client, run = deliveryIo.run, asked: string[][] = [];
  sql.query("update local_repos set name = 'o/r' where realpath = ?").run(REPO);
  git("remote", "add", "origin", "https://github.com/o/r.git"); // a folder is found by its origin
  sql.query("insert into pr_outcomes(pr_url, repo, state, head_sha, checked_at) values(?, 'o/r', 'open', ?, '2026-12-09T17:00:00Z') on conflict(pr_url) do update set head_sha = excluded.head_sha").run(PR, HEAD);
  syncWork(t.db);
  const was = sql.query("select w.id id, w.state state, w.harm harm, w.proof_proven proven, w.proof_total total, w.latest_run run, w.change_id change from work_index w join changes c on c.change_id = w.change_id where c.pr_url = ? limit 1").get(PR) as { id: string; state: string; harm: string | null; proven: number; total: number; run: string; change: string };
  const put = (state: string, harm: string | null, proven: number, total: number, latest: string) => sql.query("update work_index set state = ?, harm = ?, proof_proven = ?, proof_total = ?, latest_run = ? where id = ?").run(state, harm, proven, total, latest, was.id);
  const press = async (...items: [string, string, string?][]) => {
    put("ready", null, 3, 3, "hub-r1");
    const r = await call(t.app, "POST", "/v1/ship/delivery/merge-many", { tok: OWNER, body: { repo: "o/r", yes: true, items: items.map(([change, head, receipt = SHA1]) => ({ change, head, receipt })) } });
    return [r.status, r.json.ok, r.json.merged, (r.json.left as { change: string; code: string }[] | undefined)?.map((x) => [x.change, x.code])];
  };
  try {
    deliveryIo.run = async (argv: string[]) => { asked.push(argv); return { exit: 0, stdout: `{"ok":true,"say":"asked"}\n`, stderr: "" }; };
    eq(await press(["chg-none", HEAD], [was.change, HEAD], [was.change, LATER]), [200, true, [was.change], [["chg-none", "not_ready"]]], "one of two, the same change asked once");
    eq([asked.length, asked[0]?.slice(1, 4), asked[0]?.includes(HEAD)], [1, ["deliver", "arm", "106"], true], "one command, for the checked commit");
    eq(asked[0]?.slice(asked[0].indexOf("--verified-target"), asked[0].indexOf("--verified-target")+2),
      ["--verified-target", "b".repeat(40)+":release/v1"], "the target comes from the recorded receipt");
    eq(await press([was.change, HEAD, SHA2]), [409,false,[],[[was.change,"receipt_changed"]]], "a new verification of the same head needs review");
    const one = async (receipt?: string) => call(t.app, "POST", "/v1/ship/delivery/merge", { tok: OWNER,
      body: { repo:"o/r", change:was.change, head:HEAD, receipt, target:"unreviewed", target_sha:LATER } });
    eq([(await one()).status, (await one(SHA2)).status, asked.length], [409,409,1], "a missing or stale offer starts no command");
    eq([(await one(SHA1)).status, asked.length, asked[1]?.includes("b".repeat(40)+":release/v1")],
      [200,2,true], "a current single offer uses the target in the receipt only");
    const { mergeDoor } = await import(join(CP,"server/routes/ship.ts"));
    const door = mergeDoor({ db:t.db, sqlite:sql });
    const offer = await door.offer(was.change,"o/r",ten.ownerOrg(t.db));
    eq([offer.receipt,offer.shown?.includes("release/v1 at bbbbbbb")],[SHA1,true],"the chat offer shows the target and pins the receipt");
    eq((await door.arm({...offer,receipt:SHA2},"o/r",ten.ownerOrg(t.db),"Dana")).code,"receipt_changed","a stale chat offer holds");
    eq(await press([was.change, LATER]), [409, false, [], [[was.change, "head_moved"]]], "a later push");
    deliveryIo.run = async () => { throw new Error("broke off"); };
    eq(await press([was.change, HEAD], ["chg-none", HEAD]), [409, false, [], [[was.change, "not_known"], ["chg-none", "not_ready"]]], "broke off");
  } finally {
    deliveryIo.run = run;
    put(was.state, was.harm, was.proven, was.total, was.run);
    sql.query("delete from pr_outcomes where pr_url = ?").run(PR);
    sql.query("update local_repos set name = 'r' where realpath = ?").run(REPO);
    git("remote", "remove", "origin");
  }
});
await leg("ready: marks the draft ready through the push script (pr-ready, pinned origin), comments who accepted which item, sets loki/receipt pending, never success", async () => {
  duringView = async () => {
    const dispute = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "not_fair" } });
    eq([dispute.status, dispute.json.code], [409, "busy"], "decision during GitHub check");
  };
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} }).finally(() => { duringView = undefined; });
  eq([r.status, r.json.ok, r.json.was_draft, r.json.comment_posted, r.json.status_set], [200, true, true, true, true], `ready ${r.text.slice(0, 300)}`);
  eq(ghCalls[0], ["pr", "view", PR, "--repo", "o/r", "--json", "url,number,state,isDraft,headRefName,headRefOid,body"], "gh pr view argv");
  const calls = pushCalls();
  eq(calls.map((c) => c[0]), ["pr-ready", "comment", "status"], "push script modes");
  eq([calls[0]![1], calls[0]![2], calls[0]![4], calls[0]!.length], [REPO, "loki/e10-hub-r1", PR, 5], "pr-ready argv (no --keep-draft)");
  eq(calls[1]![1], "106", "comment on the PR number");
  eq(calls[2], ["status", HEAD, "pending", "items accepted by the owner of this Loki Control Plane, ready to merge on your review", "loki/receipt"], "status argv");
  ok(!calls.some((c) => c.includes("success")), "no success status");
  const comment = dec.acceptedComment("the owner of this Loki Control Plane", SHA1, [{ kind: "weakened or changed tests", file: "backend/tests/unit/jobs/index.test.ts", plain: "an existing test was changed" }], "2026-12-09T00:00:00Z");
  ok(comment.includes("backend/tests/unit/jobs/index.test.ts") && comment.includes("receipt is unchanged"), "comment names the item and keeps the receipt");
});
await leg("ready again on the same receipt is idempotent: existing, GitHub not called again", async () => {
  const n = pushCalls().length, g = ghCalls.length;
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  eq([r.status, r.json.existing, pushCalls().length, ghCalls.length], [200, true, n, g], "second ready");
});
await leg("a partial retry sets the status on the covered Wall child when the head changes", async () => {
  const sql = t.db.$client;
  sql.query("update run_ready set comment_posted = 0 where run_id = 'hub-r1'").run();
  const original = prState;
  prState = { ...original, isDraft: false, headRefOid: WALL_CHILD };
  const n = pushCalls().length;
  try {
    const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
    eq([r.status, r.json.status_set], [200, true], "retry");
    eq(pushCalls().slice(n).map(c => c.slice(0, 2)), [["comment", "106"], ["status", WALL_CHILD]], "status follows the head");
  } finally {
    prState = original;
    sql.query("update run_ready set comment_posted = 1, head_sha = ? where run_id = 'hub-r1'").run(HEAD);
  }
});
await leg("a ready whose comment failed is retried on the next POST: only the comment is redone (no second pr-ready or status), then it is idempotent", async () => {
  const R4 = "/v1/runs/srcH/hub-r4/ready";
  eq((await call(t.app, "POST", "/v1/runs/srcH/hub-r4/decisions", { tok: OWNER, body: { item: itemId, decision: "fair" } })).status, 200, "decide hub-r4");
  writeFileSync(join(T, "fail-comment"), "");
  prState = { ...prState, isDraft: true };
  const n0 = pushCalls().length;
  const a = await call(t.app, "POST", R4, { tok: OWNER, body: {} });
  rmSync(join(T, "fail-comment"));
  eq([a.status, a.json.comment_posted, a.json.status_set], [200, false, true], `first ${a.text.slice(0, 200)}`);
  eq(pushCalls().slice(n0).map((c) => c[0]), ["pr-ready", "comment", "status"], "first modes");
  prState = { ...prState, isDraft: false };
  const n1 = pushCalls().length;
  const b = await call(t.app, "POST", R4, { tok: OWNER, body: {} });
  eq([b.status, b.json.existing, b.json.retried, b.json.comment_posted, b.json.status_set], [200, false, true, true, true], `retry ${b.text.slice(0, 200)}`);
  eq(pushCalls().slice(n1).map((c) => c[0]), ["comment"], "only the comment is redone");
  const c = await call(t.app, "POST", R4, { tok: OWNER, body: {} });
  eq([c.status, c.json.existing, pushCalls().length], [200, true, n1 + 1], "then idempotent");
  prState = { ...prState, isDraft: true };
});
await leg("the accepted comment never notifies or links: @names and #numbers from the receipt or the actor sit in code spans", async () => {
  const m = dec.acceptedComment("user:alice@acme", SHA1, [{ kind: "k", file: "src/#12.ts", plain: "ping @octocat about #7" }], "2026-12-09T00:00:00Z");
  ok(m.includes("`user:alice@acme`") && m.includes("`ping @octocat about #7`") && m.includes("`src/#12.ts`"), m);
  ok(!/(^|[^`\w])@octocat/.test(m.replace(/`[^`]*`/g, "")), "no bare mention outside a code span");
});
await leg("the audit log has the decisions and the ready, with who and when", async () => {
  const d = audits("run.decision"), r = audits("run.ready");
  ok(d.some((x) => x.result === "ok" && x.detail.startsWith("fair item ") && x.target === "srcH/hub-r1" && x.actor === "owner"), `decision rows ${JSON.stringify(d.slice(-3))}`);
  ok(d.some((x) => x.result === "refused" && x.detail === "item_not_holding"), "a refused decision is audited");
  ok(r.some((x) => x.result === "ok" && x.detail.includes(PR) && x.detail.includes(itemId)), `ready rows ${JSON.stringify(r)}`);
  const ts = t.db.$client.query("select ts from actions where kind = 'run.ready' and result = 'ok'").get() as { ts: string };
  ok(/^\d{4}-\d{2}-\d{2}T/.test(ts.ts), "when");
});
await leg("the signed receipt and the run's verdict are unchanged by decisions and ready (GET run: verdict NOT_PROVEN, same receipt, same label)", async () => {
  const r = await call(t.app, "GET", "/v1/runs/srcH/hub-r1", { tok: OWNER });
  eq([r.json.verdict, r.json.effective_verdict, r.json.display_label, (r.json.receipt as { sha256: string }).sha256], ["NOT_PROVEN", "NOT_PROVEN", "TESTED", SHA1], "run");
});
await leg("a new receipt makes the old decisions stale: all_fair false, ready refused again", async () => {
  const n = runEvents("hub-r1").length;
  await ingest("hub-r1", [{ v: 1, seq: n, ts: "2026-12-09T17:00:00.000Z", run: "hub-r1", type: "receipt.sealed", stage: "seal", data: { verdict: "NOT_PROVEN", receipt_sha256: SHA2, not_proven: (fx.events.find((e) => e.type === "receipt.sealed")!.data.not_proven as string[]) } }]);
  const g = await call(t.app, "GET", D, { tok: OWNER });
  eq([g.json.receipt_sha256, g.json.all_fair, (g.json.items as { decision: unknown }[])[0]!.decision, (g.json.decisions as { stale: boolean }[]).every((x) => x.stale), g.json.ready], [SHA2, false, null, true, null], "stale");
  const old = (g.json.decisions as { receipt_sha256: string; dispute: { status: string; evidence: { href: string; receipt_sha256: string } } }[])[1]!;
  eq([old.receipt_sha256, old.dispute.status, old.dispute.evidence.receipt_sha256], [SHA1, "historical", SHA2], "original and fresh receipt");
  const proof = await call(t.app, "GET", old.dispute.evidence.href, { tok: OWNER });
  eq((proof.json.events as { data: { receipt_sha256: string } }[]).map(e => e.data.receipt_sha256), [SHA2], "link selects the new seal");
  const before = rows();
  const stale = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "not_fair", receipt_sha256: SHA1 } });
  eq([stale.status, stale.json.code, rows()], [409, "receipt_changed", before], "no dispute carried forward");
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  eq([r.status, r.json.code], [409, "not_all_fair"], "ready after new receipt");
});

await leg("the replacement receipt refuses both unpinned decision types", async () => {
  const before = rows();
  const current = await call(t.app, "GET", D, { tok: OWNER });
  eq([current.status, current.json.receipt_sha256, current.json.all_fair], [200, SHA2, false], "replacement is current and unapproved");
  for (const decision of ["not_fair", "fair"]) {
    const unpinned = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision } });
    eq([unpinned.status, unpinned.json.code, rows()], [409, "receipt_changed", before], "a delayed unpinned " + decision + " cannot cross seals");
  }
  const after = await call(t.app, "GET", D, { tok: OWNER });
  eq([after.status, after.json.receipt_sha256, after.json.items, after.json.decisions, after.json.ready],
    [200, SHA2, current.json.items, current.json.decisions, current.json.ready], "unpinned actions leave the replacement undecided");
});

await leg("a fresh pinned dispute has its own resolution and a delayed duplicate cannot change it", async () => {
  const send = (decision: string, note: string) => call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision, note, receipt_sha256: SHA2 } });
  await send("not_fair", "first");
  const current = await send("not_fair", "second");
  eq([current.status, (current.json.decision as { receipt_sha256: string }).receipt_sha256],
    [200, SHA2], "the current replacement receipt accepts its pinned decision");
  const n = rows();
  const replay = await send("not_fair", "first");
  eq([replay.json.existing, replay.json.decision, rows()], [true, current.json.decision, n], "first message cannot replace newer evidence");
  const closed = await send("fair", "accepted");
  const late = await send("not_fair", "first");
  eq([late.json.decision, "retry" in late.json, rows()], [closed.json.decision, false, n + 1], "resolution stands");
  const stale = await call(t.app, "POST", READY, { tok: OWNER, body: { receipt_sha256: SHA1 } });
  eq([stale.status, stale.json.code], [409, "receipt_changed"], "an old ready action cannot approve the new seal");
  const result = await call(t.app, "GET", D, { tok: OWNER });
  const history = result.json.decisions as { receipt_sha256: string; dispute?: { status: string } }[];
  eq(history.filter(r => r.dispute).map(r => [r.receipt_sha256, r.dispute!.status]),
    [[SHA2, "resolved"], [SHA2, "resolved"], [SHA1, "historical"]], "receipt-scoped history");
});
await leg("a replacement seal needs a pin even on a first decision and an empty-note retry cannot reopen it", async () => {
  const run = "hub-delayed", events = runEvents(run), path = `/v1/runs/srcH/${run}/decisions`;
  const seal = events.find(e => e.type === "receipt.sealed")!;
  await ingest(run, events);
  await ingest(run, [{ ...seal, seq: events.length, ts: "2026-12-09T17:00:00.000Z", data: { ...seal.data, receipt_sha256: SHA2 } }]);
  const send = (decision: string, receipt_sha256?: string) => call(t.app, "POST", path, { tok: OWNER, body: { item: itemId, decision, receipt_sha256 } });
  const n = rows();
  for (const decision of ["not_fair", "fair"]) {
    const r = await send(decision);
    eq([r.status, r.json.code, rows()], [409, "receipt_changed", n], "first unpinned decision");
  }
  const opened = await send("not_fair", SHA2), accepted = await send("fair", SHA2), late = await send("not_fair", SHA2);
  eq([opened.status, accepted.status, late.json.existing, late.json.decision, "retry" in late.json, rows()],
    [200, 200, true, accepted.json.decision, false, n + 2], "the latest decision stands");
});

await leg("history and fresh evidence survive a new dispute and the removal of the holding item", async () => {
  const ui = join(ROOT, "packages/control-plane/ui");
  const { createElement } = await import(join(ui, "node_modules/react/index.js"));
  const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
  const { RunPage } = await import(join(ui, "src/components/WorkDetail.tsx"));
  const decisions = (await call(t.app, "GET", D, { tok: OWNER })).json;
  const run = (await call(t.app, "GET", D.slice(0, -"/decisions".length), { tok: OWNER })).json;
  eq([run.verdict, run.effective_verdict, run.display_label], ["NOT_PROVEN", "NOT_PROVEN", "TESTED"], "unchanged verdict");
  eq(readFileSync(receiptPath, "utf8"), originalReceipt, "original receipt bytes");
  for (const removed of [false, true]) {
    const r = removed ? { ...run, display_label: null, not_proven_plain: [] } : run;
    const page = renderToStaticMarkup(createElement(RunPage, { r, d: r, err: null, section: "overview", onGone: () => {}, events: [],
      decisions: removed ? { ...decisions, items: [], decidable: false, all_fair: false } : decisions }));
    ok(page.includes("Historical disputes (1)") && page.includes(SHA1) && page.includes("View the new seal"), "missing history, removed=" + removed);
    if (removed) ok(!page.includes("It is fair"), "historical decisions are read only");
  }
  const other = { ...run, source_id: "srcOther" };
  const stale = renderToStaticMarkup(createElement(RunPage, { r: other, d: other, err: null, section: "overview", onGone: () => {}, events: [], decisions }));
  ok(!stale.includes("Historical disputes") && !stale.includes(SHA1), "a prior source's decisions cannot flash while loading");
});

// ---- tenancy: through the real guard (auth.ts declares GET and POST decisions as runs:read and runs:write, ready as machine) another tenant's
// token is refused before the handler; with the actor set as the guard sets it, another tenant's token gets the unknown-run 404 and a member cannot approve ----
await leg("tenancy (real guard): a scoped token of another tenant is refused and nothing is stored", async () => {
  ten.createOrg(t.db, { id: "acme" }); ten.createOrg(t.db, { id: "beta" });
  ten.addProjectRepos(t.db, { orgId: "acme", repos: ["o/r"] }); ten.addProjectRepos(t.db, { orgId: "beta", repos: ["beta/web"] });
  for (const u of ["alice", "ada", "bob"]) ten.createUser(t.db, { id: u });
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" }); ten.setMembership(t.db, { orgId: "acme", userId: "ada", role: "admin" }); ten.setMembership(t.db, { orgId: "beta", userId: "bob", role: "admin" });
  const bob = ten.createToken(t.db, { orgId: "beta", name: "bob", userId: "bob" });
  const member = ten.createToken(t.db, { orgId: "acme", name: "member", userId: "alice" });
  const history = (await call(t.app, "GET", D, { tok: member.token })).json.decisions as { dispute?: { evidence?: { href: string } } }[];
  const href = history.find(d => d.dispute?.evidence)!.dispute!.evidence!.href;
  const evidence = await call(t.app, "GET", href, { tok: member.token });
  ok(evidence.status === 200 && evidence.text.includes(SHA2), "member reads the fresh seal");
  const n = rows();
  for (const [m, p, b] of [["GET", D], ["GET", href], ["POST", D, { item: itemId, decision: "fair" }], ["POST", READY, {}]] as const) {
    const r = await call(t.app, m, p, { tok: bob.token, body: b });
    if (m === "GET") ok(!r.text.includes(SHA1) && !r.text.includes(SHA2) && !r.text.includes("dispute"), "no history or fresh evidence across tenants");
    ok(r.status === 403 || r.status === 404, `${m} ${p}: ${r.status}`);
  }
  eq(rows(), n, "rows");
});
await leg("tenancy (handler): another tenant gets 404 run_not_found; a member decides but cannot mark ready (403 role_cannot_approve); an admin passes the role check", async () => {
  const resolve = (tok: string) => ten.resolveToken(t.db, tok, new Date());
  const acme = { alice: ten.createToken(t.db, { orgId: "acme", name: "alice", userId: "alice" }), ada: ten.createToken(t.db, { orgId: "acme", name: "ada", userId: "ada" }) };
  const bob2 = ten.createToken(t.db, { orgId: "beta", name: "bob2", userId: "bob" });
  const as = (tok: string) => { const h = new Hono(); const actor = resolve(tok); h.use("*", (_c, next) => actorStore.run(actor, () => next())); dec.registerDecisions({ app: h, act: h, db: t.db, sqlite: t.db.$client, repoDir: REPO, token: OWNER, tenancy: true, peerIsLoopback: () => true, local: () => true } as never, deps as never); return h; };
  const b = await call(as(bob2.token), "POST", D, { body: { item: itemId, decision: "fair", receipt_sha256: SHA2 } });
  const bg = await call(as(bob2.token), "GET", D);
  eq([b.status, b.json.code, bg.status], [404, "run_not_found", 404], "other tenant");
  const a = await call(as(acme.alice.token), "POST", D, { body: { item: itemId, decision: "fair", receipt_sha256: SHA2 } });
  eq([a.status, (a.json.decision as { by: string }).by], [200, "user:alice@acme"], "member decides");
  const ar = await call(as(acme.alice.token), "POST", READY, { body: {} });
  eq([ar.status, ar.json.code], [403, "role_cannot_approve"], "member cannot approve");
  const dr = await call(as(acme.ada.token), "POST", READY, { body: {} });
  ok(dr.json.code !== "role_cannot_approve" && dr.status !== 404, `admin: ${dr.status} ${dr.text.slice(0, 200)}`);
});
await leg("registered: through the real guard an organisation member reads and decides on its run; ready is the owner's (machine, 403 scope_missing)", async () => {
  const m = ten.createToken(t.db, { orgId: "acme", name: "reg-alice", userId: "alice" });
  const g = await call(t.app, "GET", D, { tok: m.token });
  eq([g.status, g.json.display_label], [200, "TESTED"], "member reads");
  const p = await call(t.app, "POST", D, { tok: m.token, body: { item: itemId, decision: "fair", receipt_sha256: SHA2 } });
  eq([p.status, (p.json.decision as { by?: string } | undefined)?.by], [200, "user:alice@acme"], "member decides");
  const r = await call(t.app, "POST", READY, { tok: m.token, body: {} });
  eq([r.status, r.json.code], [403, "scope_missing"], "member on ready");
});
await leg("removing a run removes its decisions and ready record, so the same run ingested again starts undecided", async () => {
  await ingest("hub-r3", runEvents("hub-r3"));
  const D3 = "/v1/runs/srcH/hub-r3/decisions";
  eq((await call(t.app, "POST", D3, { tok: OWNER, body: { item: itemId, decision: "fair" } })).status, 200, "decide");
  const count = () => (t.db.$client.query("select count(*) n from run_decisions where run_id = 'hub-r3'").get() as { n: number }).n;
  ok(count() > 0, "a decision row exists");
  eq((await call(t.app, "DELETE", "/v1/runs/srcH/hub-r3", { tok: OWNER, body: {} })).status, 200, "owner removes the run");
  eq(count(), 0, "decision rows after removal");
  await ingest("hub-r3", runEvents("hub-r3"));
  const g = await call(t.app, "GET", D3, { tok: OWNER });
  eq([g.status, (g.json.items as { decision: unknown }[]).map((i) => i.decision), g.json.all_fair], [200, [null], false], "undecided again");
});
// Hub actions: POST /v1/runs/:source/:run/publish on a trimmed copy of a real NOT PROVEN run whose pull request was not opened (hub-actions-run.json).
// Planted defects (run 2026-12-09, each applied alone to routes/decisions.ts, this driver run, the file restored from a copy; each turned only the
// leg named red): U1 drop the loopback and origin checks (guards leg); U2 skip the pr_exists check (guards leg); U3 drop the parsed-link check so
// any exit 0 is success (failed-publish leg); U4 answer success without the audit row (argv leg). After the argv became loki start --resume
// (2026-12-10, same method): U5 runs.ts deliveryOf takes a published-pr.json naming another run; U6 publish ignores the published record and runs
// again (each turned the already-opened leg red).
const hubFx = JSON.parse(readFileSync(join(ROOT, "tests/min/fixtures/hub-actions-run.json"), "utf8")) as { run_id: string; events: { type: string; stage: string | null; ts: string; data: Record<string, unknown> }[] };
const HUB = hubFx.run_id, PUB = `/v1/runs/srcH/${HUB}/publish`;
const HUB_SEAL = hubFx.events.find(e => e.type === "receipt.sealed")!.data.receipt_sha256;
const hubRunDir = join(REPO, ".loki", "runs", HUB);
mkdirSync(hubRunDir, { recursive: true });
writeFileSync(join(hubRunDir, "receipt.json"), JSON.stringify({ receipt_sha256: HUB_SEAL }));
// Independent outcome scenarios reuse a sample run in this fixture DB.
const freshPublishCase = () => t.db.$client.query("delete from actions where kind = 'run.publish_operation' and target = ?").run(`srcH/${HUB}`);
const hubEvents = (run: string, edit?: (e: { type: string; stage: string | null; data: Record<string, unknown> }) => void) => hubFx.events.map((e, seq) => { const c = structuredClone(e); edit?.(c); return { v: 1, seq, ts: c.ts, run, type: c.type, stage: c.stage, data: c.data }; });
await ingest(HUB, hubEvents(HUB));
await ingest("hub-failed", hubEvents("hub-failed", (e) => { if (e.type === "receipt.sealed" || e.type === "run.completed" || (e.type === "stage.completed" && e.stage === "seal")) e.data.verdict = "FAILED"; }));
await leg("hub actions: the checks route and the decisions route list the same items of the real run, by the same ids, and PR not opened is neither", async () => {
  const c = await call(t.app, "GET", `/v1/runs/srcH/${HUB}/checks`, { tok: OWNER }), g = await call(t.app, "GET", `/v1/runs/srcH/${HUB}/decisions`, { tok: OWNER });
  const ci = c.json.items as { id: string; kind: string; raw: string }[], di = g.json.items as { id: string; raw: string }[];
  eq([ci.length, di.length, g.json.decidable], [3, 3, false], "three items, NOT_PROVEN takes no decisions");
  eq(ci.map((i) => i.id).sort(), di.map((i) => i.id).sort(), "same ids");
  ok(![...ci, ...di].some((i) => i.raw.startsWith("PR not opened")), "PR not opened is not an item");
  const d = await call(t.app, "GET", `/v1/runs/srcH/${HUB}`, { tok: OWNER });
  eq([d.json.display_reason, (d.json.holds as unknown[]).length], ["2 left to finish, 1 to check", 3], "the detail carries the same three items");
});
await leg("hub actions: publish guards: a remote peer, a cross-site origin, a member token, an unknown run, a run with a pull request and a FAILED run are refused, nothing runs, each is audited", async () => {
  const n0 = pubCalls.length, a0 = audits("run.publish").length;
  const remote = await call(t.app, "POST", PUB, { tok: OWNER, body: {}, peer: "10.0.0.5" });
  const cross = await call(t.app, "POST", PUB, { tok: OWNER, body: {}, headers: { origin: "https://evil.example" } });
  const m = ten.createToken(t.db, { orgId: "acme", name: "pub-alice", userId: "alice" });
  const member = await call(t.app, "POST", PUB, { tok: m.token, body: {} });
  const unknown = await call(t.app, "POST", "/v1/runs/srcH/nope/publish", { tok: OWNER, body: {} });
  const hasPr = await call(t.app, "POST", "/v1/runs/srcH/hub-r1/publish", { tok: OWNER, body: {} });
  const failed = await call(t.app, "POST", "/v1/runs/srcH/hub-failed/publish", { tok: OWNER, body: {} });
  eq([[remote.status, remote.json.code], [cross.status, cross.json.code], [member.status, member.json.code], [unknown.status, unknown.json.code], [hasPr.status, hasPr.json.code, hasPr.json.pr_url], [failed.status, failed.json.code]],
    [[403, "loopback_only"], [403, "origin_not_allowed"], [403, "scope_missing"], [404, "run_not_found"], [409, "pr_exists", PR], [409, "not_publishable"]], "refusals");
  eq(pubCalls.length - n0, 0, "nothing ran");
  ok(audits("run.publish").length - a0 >= 5 && audits("run.publish").slice(a0).every((x) => x.result === "refused"), "each handler refusal is audited as refused");
});
await leg("hub actions: publish is refused while a stop covers the run, nothing runs, and it goes on once the stop is lifted", async () => {
  git("config", "remote.origin.url", "https://github.com/asklokesh/FireLater.git");
  const { stopNow, liftStop } = await import(join(CP, "server/stopper.ts")), sql = t.db.$client, n0 = pubCalls.length;
  const stop = await stopNow(sql, { kind: "run", target: HUB, org: null, reason: "guard", by: "owner", driver: null });
  const r = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([r.status, r.json.code, pubCalls.length - n0], [409, "stopped", 0], `stopped ${r.text.slice(0, 200)}`);
  liftStop(sql, stop.id, "owner");
  await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq(pubCalls.length - n0, 1, "after the stop is lifted");
});
await leg("hub actions: publish runs the one argv constant (PUBLISH_ARGV) in the run's checkout; the run page shows the same command", async () => {
  freshPublishCase();
  const sp = await import(join(CP, "server/spawn.ts"));
  eq(sp.PUBLISH_ARGV("loki", "r1"), ["loki", "start", "--resume", "r1"], "the constant");
  // What loki start --resume prints on a new pull request (run_outputs.ts publishFinished).
  pubOut = { exit: 0, stdout: `published run ${HUB}: PR https://github.com/asklokesh/FireLater/pull/120\n`, stderr: "" };
  const r = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([r.status, r.json.pr_url, r.json.command], [200, "https://github.com/asklokesh/FireLater/pull/120", `start --resume ${HUB}`], `success ${r.text.slice(0, 200)}`);
  eq(pubCalls.at(-1), [["loki-test-bin", "start", "--resume", HUB], realpathSync(REPO)], "argv and cwd");
  const a = audits("run.publish").at(-1)!;
  eq([a.result, a.target, a.detail], ["ok", `srcH/${HUB}`, `start --resume ${HUB} opened https://github.com/asklokesh/FireLater/pull/120`], "audited");
  const readback = await call(t.app, "GET", PUB, { tok: OWNER });
  eq(readback.json, { source_id: "srcH", run_id: HUB, receipt_sha256: HUB_SEAL, state: "published", pr_url: r.json.pr_url }, "exact receipt readback");
  const d = await call(t.app, "GET", `/v1/runs/srcH/${HUB}`, { tok: OWNER });
  eq(d.json.delivery, { branch: `loki/${HUB}`, pr_url: null, published: null, not_opened: "engine10-push.sh push-pr failed (exit 2): engine10-push: push refused or failed (rc=1)", publish_command: `loki start --resume ${HUB}` }, "delivery on the detail");
});
await leg("hub actions: a failed publish answers 502 in one plain sentence with git's own words beside it; one that prints no link, or a link to another repository, is not reported as opened", async () => {
  freshPublishCase();
  pubOut = { exit: 1, stdout: "", stderr: "To github.com:asklokesh/FireLater.git\n ! [remote rejected] loki/x -> loki/x (permission denied)\nerror: failed to push some refs\n" };
  const f = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([f.status, f.json.code], [502, "publish_failed"], "failed");
  ok(!/remote rejected|exit 1|error:|git@|loki start/.test(String(f.json.error)) && String(f.json.error).length > 20, `a plain sentence: ${f.json.error}`);
  ok(String(f.json.command_said).includes("[remote rejected] loki/x -> loki/x (permission denied)"), `git's words: ${f.json.command_said}`);
  const restarted = createApp({ dbPath: join(dir, "control.db"), repoDir: REPO, answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
  const marker = join(hubRunDir, "published-pr.json");
  writeFileSync(marker, JSON.stringify({ run_id: HUB, url: "https://github.com/asklokesh/FireLater/pull/121" }));
  try {
    const n = pubCalls.length;
    const state = await call(restarted.app, "GET", PUB, { tok: OWNER });
    const recover = await call(restarted.app, "POST", PUB + "/reconcile", { tok: OWNER, body: { receipt_sha256: HUB_SEAL } });
    const again = await call(restarted.app, "POST", PUB, { tok: OWNER, body: { receipt_sha256: HUB_SEAL } });
    eq([state.status, state.json.state, state.json.pr_url, recover.status, again.status, again.json.code, pubCalls.length - n],
      [200, "unconfirmed", undefined, 409, 409, "publish_outcome_unknown", 0], "restart cannot clear the hold with an unbound marker");
  } finally { rmSync(marker, { force: true }); restarted.close(); }
  freshPublishCase();
  pubOut = { exit: 0, stdout: "done\n", stderr: "" };
  const u = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  freshPublishCase();
  pubOut = { exit: 0, stdout: `published run ${HUB}: PR https://github.com/someone/else/pull/9\n`, stderr: "" };
  const o = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([u.status, u.json.code, o.status, o.json.code], [502, "publish_unconfirmed", 502, "publish_unconfirmed"], "unconfirmed");
  eq([dec.prUrlIn("see https://github.com/a/b/pull/12."), dec.prUrlIn("https://github.com/a/b/pull/12x"), dec.prUrlIn("none")], ["https://github.com/a/b/pull/12", null, null], "link parsing");
  pubOut = { exit: 0, stdout: "", stderr: "" };
});
// Builder 3 (plan 2026-12-09 section 10): ready resolves the run's folder through repos.ts runFolderOf, so a run in a Loki-managed worktree of the
// machine record (no local_repos row) can be marked ready; the head rule is unchanged. A start line whose folder is outside the record and not
// registered is refused (404 repo_not_local). The record lives under the throwaway HOME control-ui.sh sets for this block ($T/decisions/home).
// Planted defect (run 2026-12-10 after commit 99333cc2f, restored with git checkout): P8 ready reads only local_repos again; this leg turned red.
await leg("B3 ready: a run whose folder is only a managed worktree in the record is marked ready; a forged start line outside the record is refused (404 repo_not_local)", async () => {
  if (!process.env.HOME || !realpathSync(process.env.HOME).startsWith(T)) throw new Error("HOME is not a throwaway directory under the temp dir; refusing to write a record");
  process.env.LOKI_RECORD_LOOKUP = "0";
  const RR = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const ship = await import(join(CP, "shipper/ship.ts"));
  const rdir = RR.recordDir("github.com/o/r"), W = join(rdir, "worktrees", "wt-hub-rw");
  mkdirSync(join(rdir, "worktrees"), { recursive: true });
  const g2 = (cwd: string, ...a: string[]) => { const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: T, GIT_CONFIG_NOSYSTEM: "1" } }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
  g2(T, "clone", "-q", REPO, W); g2(W, "remote", "set-url", "origin", "https://github.com/o/r.git");
  RR.repoRecord(W);
  const run = "hub-rw", body: Record<string, unknown> = { schema: "loki.v10.receipt/1", run_id: run, head_sha: HEAD,
    verdict: "VERIFIED", merge_check: {head: HEAD, target:"release/v1", target_sha:"b".repeat(40), state:"clean", result:"pass", tree:"c".repeat(40), checks:["suite"]}, wall: { files: [{ path: join(W, WALL_REL), sha256: createHash("sha256").update(WALL_BYTES).digest("hex") }], passed: true }, not_proven: [] };
  const hash = computeReceiptHash(body) as string;
  mkdirSync(join(W, ".loki", "runs", run), { recursive: true });
  writeFileSync(join(W, ".loki", "runs", run, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt: null, kid: null } }, null, 2) + "\n");
  const O = join(T, "outside-rw"); mkdirSync(O, { recursive: true });
  const SW = ship.sourceId(W), SO = ship.sourceId(O);
  for (const [src, path, kind] of [[SW, W, "managed"], [SO, O, "user"]] as const) {
    RR.appendRun(rdir, { ev: "start", run_id: run, host_id: "h-test", source_id: src, path, kind, issue: 101, branch: `loki/${run}`, started_at: "2026-12-09T15:37:21.000Z" });
    const r = await call(t.app, "POST", "/v1/ingest", { tok: OWNER, body: { source: src, run_id: run, events: runEvents(run, (e) => { if (e.type === "receipt.sealed") e.data.receipt_sha256 = hash; }) } });
    ok(r.status === 200, `ingest ${src}: ${r.status} ${r.text}`);
    eq((await call(t.app, "POST", `/v1/runs/${src}/${run}/decisions`, { tok: OWNER, body: { item: itemId, decision: "fair" } })).status, 200, `decide ${src}`);
  }
  const before = prState;
  prState = { ...prState, isDraft: true, headRefOid: HEAD };
  const n0 = pushCalls().length;
  const forged = await call(t.app, "POST", `/v1/runs/${SO}/${run}/ready`, { tok: OWNER, body: {} });
  eq([forged.status, forged.json.code, pushCalls().length - n0], [404, "repo_not_local", 0], `forged ${forged.text.slice(0, 200)}`);
  const { stopNow, liftStop } = await import(join(CP, "server/stopper.ts"));
  const stop = await stopNow(t.db.$client, { kind: "run", target: run, org: null, reason: "guard", by: "owner", driver: null });
  const stopped = await call(t.app, "POST", `/v1/runs/${SW}/${run}/ready`, { tok: OWNER, body: {} });
  eq([stopped.status, stopped.json.code, pushCalls().length - n0], [409, "stopped", 0], `stopped ${stopped.text.slice(0, 200)}`);
  liftStop(t.db.$client, stop.id, "owner");
  const r = await call(t.app, "POST", `/v1/runs/${SW}/${run}/ready`, { tok: OWNER, body: {} });
  prState = before;
  eq([r.status, r.json.comment_posted, r.json.status_set], [200, true, true], `managed worktree ready ${r.text.slice(0, 300)}`);
  eq(pushCalls().slice(n0).map((c) => c[0]), ["pr-ready", "comment", "status"], "pushed through the script once");
});
await leg("WHOLE ready: a run whose checkout is gone is not marked ready through another checkout that does not show the policy its sealed commit carries", async () => {
  if (!process.env.HOME || !realpathSync(process.env.HOME).startsWith(T)) throw new Error("HOME is not a throwaway directory under the temp dir; refusing to write a record");
  const RR = await import(join(ROOT, "loki-ts/src/util/repo_record.ts")), ship = await import(join(CP, "shipper/ship.ts"));
  const g2 = (cwd: string, ...a: string[]) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: T, GIT_CONFIG_NOSYSTEM: "1" } }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
  const [gone, other] = ["ready-gone", "ready-other"].map((name) => {
    const at = join(T, name);
    g2(T, "clone", "-q", REPO, at);
    g2(at, "remote", "set-url", "origin", "https://github.com/o/r.git");
    RR.repoRecord(at);
    return at;
  }) as [string, string];
  mkdirSync(join(gone, ".loki"), { recursive: true });
  writeFileSync(join(gone, ".loki", "policies.json"), "{}\n");
  g2(gone, "add", "-f", ".loki/policies.json");
  g2(gone, "commit", "-q", "-m", "a policy");
  const sealed = g2(gone, "rev-parse", "HEAD"), src = ship.sourceId(gone), run = "hub-gone1", rdir = RR.recordDir("github.com/o/r");
  const body: Record<string, unknown> = { schema: "loki.v10.receipt/1", run_id: run, head_sha: sealed, not_proven: [],
    verdict: "VERIFIED", merge_check: { head:sealed, target:"main", target_sha:HEAD, state:"same", result:"pass" } }, hash = computeReceiptHash(body) as string;
  RR.appendRun(rdir, { ev: "start", run_id: run, host_id: "h-test", source_id: src, path: gone, kind: "user", issue: 101, branch: `loki/${run}`, started_at: "2026-12-23T00:00:00.000Z" });
  mkdirSync(join(rdir, "runs", run), { recursive: true });
  writeFileSync(join(rdir, "runs", run, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt: null, kid: null } }) + "\n");
  eq((await call(t.app, "POST", "/v1/ingest", { tok: OWNER, body: { source: src, run_id: run, events: runEvents(run, (e) => { if (e.type === "receipt.sealed") e.data.receipt_sha256 = hash; }) } })).status, 200, "ingest");
  eq((await call(t.app, "POST", `/v1/runs/${src}/${run}/decisions`, { tok: OWNER, body: { item: itemId, decision: "fair" } })).status, 200, "decide");
  rmSync(gone, { recursive: true });
  const { mergeProof } = await import(join(CP,"server/routes/ship.ts"));
  const saved = mergeProof({db:t.db},src,run);
  eq([saved?.receipt,saved?.sealed.target,saved?.originalDir],[hash,{branch:"main",sha:HEAD},gone],"the retained run supplies the exact target after checkout removal");
  const before = prState, n0 = pushCalls().length;
  prState = { ...prState, isDraft: true, headRefOid: sealed };
  try {
    const r = await call(t.app, "POST", `/v1/runs/${src}/${run}/ready`, { tok: OWNER, body: {} });
    eq([r.status, r.json.code, pushCalls().length - n0], [404, "repo_not_local", 0], `not through ${other} ${r.text.slice(0, 200)}`);
  } finally { prState = before; }
});
await leg("hub actions: \"already opened\" is success with its link; published-pr.json (the signed log is never appended) puts the link on the detail and a second publish answers it without running", async () => {
  freshPublishCase();
  git("config", "remote.origin.url", "https://github.com/asklokesh/FireLater.git");
  pubOut = { exit: 0, stdout: `publish: run ${HUB} already opened its pull request: https://github.com/asklokesh/FireLater/pull/121\n`, stderr: "" };
  const a = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([a.status, a.json.pr_url], [200, "https://github.com/asklokesh/FireLater/pull/121"], "already opened");
  const runDir = join(REPO, ".loki", "runs", HUB); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "published-pr.json"), JSON.stringify({ run_id: HUB, url: "https://github.com/asklokesh/FireLater/pull/121", draft: true, existing: false, at: "2026-12-10T00:00:00.000Z" }) + "\n");
  const d = await call(t.app, "GET", `/v1/runs/srcH/${HUB}`, { tok: OWNER });
  eq([d.json.pr_url, (d.json.delivery as { pr_url: string }).pr_url, (d.json.delivery as { published: unknown }).published], [null, "https://github.com/asklokesh/FireLater/pull/121", { url: "https://github.com/asklokesh/FireLater/pull/121", draft: true, at: "2026-12-10T00:00:00.000Z" }], "the run's own pr_url stays null; delivery carries the published link");
  const n0 = pubCalls.length;
  const again = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  eq([again.status, again.json.existing, again.json.pr_url, pubCalls.length - n0], [200, true, "https://github.com/asklokesh/FireLater/pull/121", 0], "answered from the record, nothing run");
  writeFileSync(join(runDir, "published-pr.json"), JSON.stringify({ run_id: "another-run", url: "https://github.com/asklokesh/FireLater/pull/9" }) + "\n");
  eq((await call(t.app, "GET", `/v1/runs/srcH/${HUB}`, { tok: OWNER })).json.delivery && ((await call(t.app, "GET", `/v1/runs/srcH/${HUB}`, { tok: OWNER })).json.delivery as { pr_url: unknown }).pr_url, null, "a record naming another run is ignored");
  rmSync(join(runDir, "published-pr.json"));
});
// Another code host: the command prints no github.com link, so the record it wrote for this run is the proof, under the checkout's origin only.
await leg("hub actions: publish on another code host answers the link of this run's record; another run, host or path is unconfirmed; a second press reads the record", async () => {
  git("config", "remote.origin.url", "git@git.example.test:team/app.git");
  const runDir = join(REPO, ".loki", "runs", HUB); mkdirSync(runDir, { recursive: true });
  const file = join(runDir, "published-pr.json"), link = "https://git.example.test/team/app/-/merge_requests/7";
  const record = (run_id: string, url: string) => writeFileSync(file, JSON.stringify({ run_id, url, draft: false, existing: false, at: "2026-12-23T00:00:00.000Z" }) + "\n");
  // The stub writes the record while it runs, as publishFinished does, so the first press does not find one before it.
  const prior = deps.publish;
  const press = async (run_id: string, url: string) => {
    freshPublishCase();
    rmSync(file, { force: true });
    deps.publish = async (argv: string[], cwd: string) => { pubCalls.push([argv, cwd]); record(run_id, url); return { exit: 0, stdout: `published run ${HUB}: PR ${url}\n`, stderr: "" }; };
    return call(t.app, "POST", PUB, { tok: OWNER, body: {} });
  };
  try {
    for (const [run_id, url] of [["another-run", link], [HUB, "https://other.example.test/team/app/-/merge_requests/7"], [HUB, "https://git.example.test/team/other/-/merge_requests/7"]] as const) {
      const r = await press(run_id, url);
      eq([r.status, r.json.code], [502, "publish_unconfirmed"], `refused ${run_id} ${url}`);
    }
    // on a host Loki has an adapter for, a github.com link in the printed text is not this change's
    git("config", "remote.origin.url", "https://gitlab.com/team/app.git");
    freshPublishCase();
    deps.publish = async () => ({ exit: 0, stdout: "see https://github.com/asklokesh/FireLater/pull/1\n", stderr: "" });
    rmSync(file, { force: true });
    const quoted = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
    eq([quoted.status, quoted.json.code], [502, "publish_unconfirmed"], "a printed github.com link is not taken");
    git("config", "remote.origin.url", "git@git.example.test:team/app.git");
    const ok1 = await press(HUB, link);
    eq([ok1.status, ok1.json.pr_url], [200, link], `success ${ok1.text.slice(0, 200)}`);
    const n0 = pubCalls.length;
    const again = await call(t.app, "POST", PUB, { tok: OWNER, body: {} });
    eq([again.status, again.json.existing, again.json.pr_url, pubCalls.length - n0], [200, true, link, 0], "answered from the record, nothing run");
  } finally {
    deps.publish = prior;
    rmSync(file, { force: true });
    git("config", "--unset", "remote.origin.url");
  }
});
await leg("hub actions: positive GitHub reconciliation binds the original change, repository, head, base and receipt", () => {
  const pin = { receipt: "a".repeat(64), repo: "acme/payments", head: "b".repeat(40), branch: `loki/${HUB}`,
    base: "c".repeat(40), base_ref: "main" };
  const candidate = { url: "https://github.com/acme/payments/pull/12", number: "12", run: HUB,
    reservedAt: "2026-12-24T12:00:00.123Z", recordedAt: "2026-12-24T12:00:01.500Z" };
  const pull = { html_url: candidate.url, number: 12, id: 42, created_at: "2026-12-24T12:00:01Z",
    head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
    base: { sha: pin.base, ref: pin.base_ref, repo: { full_name: pin.repo } },
    body: `The record of this run is signed: sha256:${pin.receipt.slice(0, 16)}. Check it with \`loki verify ${HUB}\`.` };
  eq(dec.observedPublication(pull, pin, candidate), 42, "exact host identity");
  for (const changed of [{ number: 13 }, { body: "another receipt" }, { body: "quoted: " + pull.body },
    { created_at: "2026-12-24T12:00:00Z" }, { created_at: "2026-12-24T12:00:02Z" },
    { head: { ...pull.head, sha: pin.base } }, { base: { ...pull.base, sha: pin.head } },
    { head: { ...pull.head, repo: { full_name: "someone/payments" } } }])
    eq(dec.observedPublication({ ...pull, ...changed }, pin, candidate), null, "unknown remains held");
  eq(dec.observedPublication(null, pin, candidate), null, "absence is not permission to retry");
});
await leg("hub actions: ordinary owner GET offers reconciliation only for the exact reserved local publication", async () => {
  const run = "hub-reconcile", path = `/v1/runs/srcH/${run}/publish`, seal = receiptFor(run);
  const marker = join(REPO, ".loki", "runs", run, "published-pr.json");
  const url = "https://github.com/asklokesh/FireLater/pull/140";
  const sql = t.db.$client, reservedAt = new Date(Date.now() - 10_000).toISOString();
  const pin = { receipt: seal, repo: "asklokesh/firelater", head: HEAD, branch: `loki/${run}`, base: "b".repeat(40), base_ref: "release/v1" };
  await ingest(run, hubEvents(run, event => {
    if (event.type === "receipt.sealed") event.data.receipt_sha256 = seal;
  }));
  git("config", "remote.origin.url", "https://github.com/asklokesh/FireLater.git");
  try {
    sql.query(`insert into actions (ts,actor,kind,target,result,detail,org_id)
      values (?,'owner','run.publish_operation',?,'reserved',?,(select coalesce(org_id,(select id from orgs where owner=1))
      from runs where source_id='srcH' and run_id=?))`).run(reservedAt, `srcH/${run}`, JSON.stringify(pin), run);
    const n = ghCalls.length, publishes = pubCalls.length;
    const get = (headers?: Record<string, string>) => call(t.app, "GET", path, { tok: OWNER, headers });
    const missing = await get();
    eq([missing.json.state, missing.json.can_reconcile], ["unconfirmed", undefined], "no candidate in ordinary readback");
    writeFileSync(marker, JSON.stringify({ run_id: run, url, existing: false, at: new Date().toISOString() }));
    const ready = await get(), blocked = await get({ origin: "https://outside.example" });
    eq([ready.status, ready.json.state, ready.json.can_reconcile, blocked.json.can_reconcile, ghCalls.length - n],
      [200, "unconfirmed", true, undefined, 0], "the normal owner GET offers the read-only check and makes no host call");
    const unsigned = await call(t.app, "POST", path + "/reconcile", { tok: OWNER, body: { receipt_sha256: seal } });
    const retry = await call(t.app, "POST", path, { tok: OWNER, body: { receipt_sha256: seal } });
    eq([unsigned.status, unsigned.json.code, retry.status, retry.json.code, ghCalls.length - n, pubCalls.length - publishes],
      [409, "publish_outcome_unknown", 409, "publish_outcome_unknown", 0, 0], "unsigned receipt cannot query GitHub or lift the fence");
  } finally {
    rmSync(marker, { force: true });
    git("config", "--unset", "remote.origin.url");
  }
});
await leg("hub actions: a completed publication cannot settle a replacement receipt", async () => {
  const latest = "9".repeat(64);
  await ingest(HUB, [{ v: 1, seq: hubFx.events.length, ts: "2026-12-24T17:00:00.000Z", run: HUB,
    type: "receipt.sealed", stage: "seal", data: { verdict: "NOT_PROVEN", receipt_sha256: latest } }]);
  const n = pubCalls.length;
  const state = await call(t.app, "GET", PUB, { tok: OWNER });
  const stale = await call(t.app, "POST", PUB, { tok: OWNER, body: { receipt_sha256: HUB_SEAL } });
  const again = await call(t.app, "POST", PUB, { tok: OWNER, body: { receipt_sha256: latest } });
  eq([state.json.state, state.json.receipt_sha256, state.json.pr_url, stale.status, stale.json.code, again.status, again.json.code, pubCalls.length - n],
    ["unconfirmed", latest, undefined, 409, "publish_receipt_changed", 409, "publish_outcome_unknown", 0], "replacement cannot republish or borrow the old result");
});
await leg("a run that never uses decisions reads the same: GET /v1/runs/:source/:run is identical with and without the module registered", async () => {
  const with1 = (await call(t.app, "GET", "/v1/runs/srcH/hub-r2", { tok: OWNER })).text;
  mods.splice(decAt, 1);
  const d2 = join(T, "app2"); mkdirSync(join(d2, "repo"), { recursive: true });
  const t2 = createApp({ dbPath: join(d2, "control.db"), repoDir: join(d2, "repo"), answerDir: join(d2, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
  // The same machine as the first app: srcH's folder is on it (local_repos), so local_repo (HUB-QUEUE) reads true in both and only the module differs.
  t2.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values ('srcH', ?, 'r', '2026-12-09T00:00:00Z')").run(REPO);
  const r = await call(t2.app, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcH", run_id: "hub-r2", events: runEvents("hub-r2", (e) => { if (e.type === "stage.completed" && e.stage === "seal") (e.data.issue_acceptance as { status: string }[])[3]!.status = "unmet"; }) } });
  ok(r.status === 200, "ingest");
  const without = (await call(t2.app, "GET", "/v1/runs/srcH/hub-r2", { tok: OWNER })).text;
  const strip = (s: string) => s.replace(/"(elapsed_s|diff_stat)":[^,}]*/g, "");
  eq(strip(with1), strip(without), "run detail");
  eq((await call(t2.app, "GET", D, { tok: OWNER })).status, 404, "unregistered: the route does not exist");
  t2.close();
});

t.close();
for (const l of out) realOut(`${l}\n`);
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(out.some(line => line.startsWith("FAIL ")) ? 1 : 0);
