// Driver for tests/min/control-ui.sh: Hub decisions on a finished run (packages/control-plane/src/server/routes/decisions.ts, registerDecisions).
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: no fixture owns run decisions; control-tenancy.ts and control-queue.ts each own their lane.
// In-process on SQLite files under argv[3]: nothing is bound, no run is started, GitHub is never called (gh and the push script are stubs that
// record their argv; the stub script writes only under argv[3]).
// Usage: bun control-decisions.ts <repo root> <temp dir>
//
// Planted defects (run 2026-12-09, each applied alone to routes/decisions.ts at commit 59caa6cca, run through LOCAL_CI_ONLY=control-ui, then
// restored with git checkout of that one file; every one turned at least one leg red):
//   P1 runView keeps every not_proven line, not only holds "yes" (8 legs, among them item_not_holding); P2 POST decisions skips the
//   READY FOR REVIEW check (the not-ready leg); P3 itemState ignores the receipt sha (the stale leg); P4 scopedRefusal skips runInOrg (the
//   tenancy handler leg); P5 ready skips all_fair (5 legs, among them "ready is refused until"); P6 ready writes no audit row (the audit leg);
//   P7 ready sets loki/receipt success (the ready leg, "never success").
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; // the stub repository lives under the temp dir; ingest refuses such a source otherwise
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const dec = await import(join(CP, "server/routes/decisions.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { actorStore } = await import(join(CP, "server/actor.ts"));
const { Hono } = await import("hono");

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const realOut = process.stdout.write.bind(process.stdout);
process.stderr.write = (() => true) as typeof process.stderr.write;

// ---- stubs: the push script logs its argv (one JSON line per call), gh answers pr view from a mutable record ----
const LOG = join(T, "push.log"), SCRIPT = join(T, "push-stub.sh");
writeFileSync(SCRIPT, `#!/usr/bin/env bash\nprintf '%s\\n' "$(python3 -I -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@")" >> ${JSON.stringify(LOG)}\n[ "$1" = pr-ready ] && printf '%s\\n' "$5"\nexit 0\n`);
chmodSync(SCRIPT, 0o755);
const pushCalls = (): string[][] => (existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
const PR = "https://github.com/o/r/pull/106", HEAD = "a".repeat(40);
const ghCalls: string[][] = [];
let prState = { url: PR, number: 106, state: "OPEN", isDraft: true, headRefName: "loki/e10-hub-r1", headRefOid: HEAD, body: "## Loki: READY FOR REVIEW\noriginal body" };
const gh = async (argv: string[]) => { ghCalls.push(argv); return { code: 0, stdout: JSON.stringify(prState), stderr: "" }; };
let policyMode: "allow" | "approval" | "deny" = "allow";
const policy = () => (policyMode === "allow" ? { decision: "allow", reason: "no policy file" } : policyMode === "deny" ? { decision: "deny", reason: "pr denied by rule r1" } : { decision: "approval", reason: "needs approval", record: { id: "b".repeat(64) } });
const deps = { pushScript: SCRIPT, gh, policy, originOf: () => "https://github.com/o/r.git" };
// routes/index.ts registers registerDecisions in routeModules; the legs put the stubbed push script, gh and policy gate in its place.
const mods = routeModules as unknown as Array<(ctx: unknown) => void>, decAt = mods.indexOf(dec.registerDecisions as never);
if (decAt < 0) throw new Error("routes/index.ts does not register registerDecisions");
mods[decAt] = (ctx) => dec.registerDecisions(ctx as never, deps as never);

// ---- the run: FireLater#101 (display-label-run.json, one hold: an edited existing test), with run.started, a receipt sha and run.completed ----
const fx = JSON.parse(readFileSync(join(ROOT, "tests/min/fixtures/display-label-run.json"), "utf8")) as { events: { type: string; stage: string | null; ts: string; data: Record<string, unknown> }[] };
const SHA1 = "1".repeat(64), SHA2 = "2".repeat(64);
const runEvents = (run: string, edit?: (e: { type: string; stage: string | null; data: Record<string, unknown> }) => void) => {
  const list = [{ type: "run.started", stage: null, ts: "2026-12-09T15:37:21.000Z", data: { provider: "claude", model: "haiku", task_source: "issue", issue_ref: "o/r#101", origin_repo: "o/r" } }, ...fx.events.map((e) => structuredClone(e))];
  const sealNp = (list.find((e) => e.type === "stage.completed" && e.stage === "seal")!.data.not_proven as string[]).slice();
  list.push({ type: "run.completed", stage: null, ts: "2026-12-09T16:10:00.000Z", data: { verdict: "PARTIAL", not_proven: sealNp, pr_url: PR } });
  for (const e of list) { if (e.type === "receipt.sealed") e.data.receipt_sha256 = SHA1; edit?.(e); }
  return list.map((e, seq) => ({ v: 1, seq, ts: e.ts, run, type: e.type, stage: e.stage, data: e.data }));
};
const OWNER = "owner-test-token-decisions";
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const dir = join(T, "app"); mkdirSync(join(dir, "repo"), { recursive: true });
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
t.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values ('srcH', ?, 'r', '2026-12-09T00:00:00Z')").run(join(dir, "repo"));
const D = "/v1/runs/srcH/hub-r1/decisions", READY = "/v1/runs/srcH/hub-r1/ready";
const audits = (kind: string) => t.db.$client.query("select actor, kind, target, result, detail from actions where kind = ? order by id").all(kind) as { actor: string; kind: string; target: string; result: string; detail: string }[];
const rows = () => (t.db.$client.query("select count(*) n from run_decisions").get() as { n: number }).n;

let itemId = "";
await leg("GET decisions: the READY FOR REVIEW run lists its one holding item (the edited test), undecided, all_fair false", async () => {
  const r = await call(t.app, "GET", D, { tok: OWNER });
  eq([r.status, r.json.display_label, r.json.decidable, r.json.receipt_sha256, r.json.all_fair], [200, "READY FOR REVIEW", true, SHA1, false], "summary");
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
await leg("a decision on a run that is not READY FOR REVIEW is refused (409 not_ready_for_review)", async () => {
  const r = await call(t.app, "POST", "/v1/runs/srcH/hub-r2/decisions", { tok: OWNER, body: { item: "backend/tests/unit/jobs/index.test.ts", decision: "fair" } });
  eq([r.status, r.json.code, r.json.display_label], [409, "not_ready_for_review", "PARTIAL"], "not ready");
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
await leg("not_fair is stored and returns the exact request the retry route accepts, with the restore-the-test note (not started)", async () => {
  const r = await call(t.app, "POST", D, { tok: OWNER, body: { item: "backend/tests/unit/jobs/index.test.ts", decision: "not_fair", note: "the assertion\nwas loosened" } });
  eq([r.status, r.json.all_fair, (r.json.decision as { decision: string }).decision, (r.json.decision as { note: string }).note], [200, false, "not_fair", "the assertion was loosened"], "stored, note cleaned");
  const rt = r.json.retry as Record<string, unknown>;
  eq([rt.method, rt.path, rt.body, rt.headers, rt.note_carried], ["POST", "/v1/runs/srcH/hub-r1/retry", {}, { "content-type": "application/json" }, false], "retry payload");
  ok(String(rt.note).startsWith("Restore the original test (weakened or changed tests: backend/tests/unit/jobs/index.test.ts) and rerun."), `note: ${rt.note}`);
  const control = readFileSync(join(CP, "server/routes/control.ts"), "utf8");
  ok(control.includes('guarded("retry"') && !/c\.req\.(json|text|parseBody)/.test(control), "the retry route takes no body, so the payload's empty body is what it accepts");
  eq([pushCalls().length, ghCalls.length], [0, 0], "nothing started, no GitHub call");
});
await leg("fair is stored; the same decision again is idempotent (existing, no new row); GET reads all_fair true", async () => {
  const a = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" } });
  const n = rows();
  const b = await call(t.app, "POST", D, { tok: OWNER, body: { item: itemId, decision: "fair" } });
  eq([a.status, a.json.existing, a.json.all_fair, b.status, b.json.existing, rows()], [200, false, true, 200, true, n], "fair twice");
  const g = await call(t.app, "GET", D, { tok: OWNER });
  eq([g.json.all_fair, (g.json.items as { decision: string }[])[0]!.decision, (g.json.decisions as unknown[]).length], [true, "fair", 2], "GET");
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
await leg("ready: marks the draft ready through the push script (pr-ready, pinned origin), comments who accepted which item, sets loki/receipt pending, never success", async () => {
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  eq([r.status, r.json.ok, r.json.was_draft, r.json.comment_posted, r.json.status_set], [200, true, true, true, true], `ready ${r.text.slice(0, 300)}`);
  eq(ghCalls[0], ["pr", "view", PR, "--repo", "o/r", "--json", "url,number,state,isDraft,headRefName,headRefOid,body"], "gh pr view argv");
  const calls = pushCalls();
  eq(calls.map((c) => c[0]), ["pr-ready", "comment", "status"], "push script modes");
  eq([calls[0]![1], calls[0]![2], calls[0]![4], calls[0]!.length], [join(dir, "repo"), "loki/e10-hub-r1", PR, 5], "pr-ready argv (no --keep-draft)");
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
await leg("the audit log has the decisions and the ready, with who and when", async () => {
  const d = audits("run.decision"), r = audits("run.ready");
  ok(d.some((x) => x.result === "ok" && x.detail.startsWith("fair item ") && x.target === "srcH/hub-r1" && x.actor === "local"), `decision rows ${JSON.stringify(d.slice(-3))}`);
  ok(d.some((x) => x.result === "refused" && x.detail === "item_not_holding"), "a refused decision is audited");
  ok(r.some((x) => x.result === "ok" && x.detail.includes(PR) && x.detail.includes(itemId)), `ready rows ${JSON.stringify(r)}`);
  const ts = t.db.$client.query("select ts from actions where kind = 'run.ready' and result = 'ok'").get() as { ts: string };
  ok(/^\d{4}-\d{2}-\d{2}T/.test(ts.ts), "when");
});
await leg("the signed receipt and the run's verdict are unchanged by decisions and ready (GET run: verdict PARTIAL, same receipt, same label)", async () => {
  const r = await call(t.app, "GET", "/v1/runs/srcH/hub-r1", { tok: OWNER });
  eq([r.json.verdict, r.json.effective_verdict, r.json.display_label, (r.json.receipt as { sha256: string }).sha256], ["PARTIAL", "PARTIAL", "READY FOR REVIEW", SHA1], "run");
});
await leg("a new receipt makes the old decisions stale: all_fair false, ready refused again", async () => {
  const n = runEvents("hub-r1").length;
  await ingest("hub-r1", [{ v: 1, seq: n, ts: "2026-12-09T17:00:00.000Z", run: "hub-r1", type: "receipt.sealed", stage: "seal", data: { verdict: "PARTIAL", receipt_sha256: SHA2, not_proven: (fx.events.find((e) => e.type === "receipt.sealed")!.data.not_proven as string[]) } }]);
  const g = await call(t.app, "GET", D, { tok: OWNER });
  eq([g.json.receipt_sha256, g.json.all_fair, (g.json.items as { decision: unknown }[])[0]!.decision, (g.json.decisions as { stale: boolean }[]).every((x) => x.stale), g.json.ready], [SHA2, false, null, true, null], "stale");
  const r = await call(t.app, "POST", READY, { tok: OWNER, body: {} });
  eq([r.status, r.json.code], [409, "not_all_fair"], "ready after new receipt");
});

// ---- tenancy: through the real guard (auth.ts declares GET and POST decisions as runs:read and runs:write, ready as machine) another tenant's
// token is refused before the handler; with the actor set as the guard sets it, another tenant's token gets the unknown-run 404 and a member cannot approve ----
await leg("tenancy (real guard): a scoped token of another tenant is refused and nothing is stored", async () => {
  ten.createOrg(t.db, { id: "acme" }); ten.createOrg(t.db, { id: "beta" });
  ten.addProjectRepos(t.db, { orgId: "acme", repos: ["o/r"] }); ten.addProjectRepos(t.db, { orgId: "beta", repos: ["beta/web"] });
  for (const u of ["alice", "ada", "bob"]) ten.createUser(t.db, { id: u });
  ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" }); ten.setMembership(t.db, { orgId: "acme", userId: "ada", role: "admin" }); ten.setMembership(t.db, { orgId: "beta", userId: "bob", role: "admin" });
  const bob = ten.createToken(t.db, { orgId: "beta", name: "bob", userId: "bob" });
  const n = rows();
  for (const [m, p, b] of [["GET", D], ["POST", D, { item: itemId, decision: "fair" }], ["POST", READY, {}]] as const) {
    const r = await call(t.app, m, p, { tok: bob.token, body: b });
    ok(r.status === 403 || r.status === 404, `${m} ${p}: ${r.status}`);
  }
  eq(rows(), n, "rows");
});
await leg("tenancy (handler): another tenant gets 404 run_not_found; a member decides but cannot mark ready (403 role_cannot_approve); an admin passes the role check", async () => {
  const resolve = (tok: string) => ten.resolveToken(t.db, tok, new Date());
  const acme = { alice: ten.createToken(t.db, { orgId: "acme", name: "alice", userId: "alice" }), ada: ten.createToken(t.db, { orgId: "acme", name: "ada", userId: "ada" }) };
  const bob2 = ten.createToken(t.db, { orgId: "beta", name: "bob2", userId: "bob" });
  const as = (tok: string) => { const h = new Hono(); const actor = resolve(tok); h.use("*", (_c, next) => actorStore.run(actor, () => next())); dec.registerDecisions({ app: h, act: h, db: t.db, sqlite: t.db.$client, repoDir: join(dir, "repo"), token: OWNER, tenancy: true, peerIsLoopback: () => true, local: () => true } as never, deps as never); return h; };
  const b = await call(as(bob2.token), "POST", D, { body: { item: itemId, decision: "fair" } });
  const bg = await call(as(bob2.token), "GET", D);
  eq([b.status, b.json.code, bg.status], [404, "run_not_found", 404], "other tenant");
  const a = await call(as(acme.alice.token), "POST", D, { body: { item: itemId, decision: "fair" } });
  eq([a.status, (a.json.decision as { by: string }).by], [200, "user:alice@acme"], "member decides");
  const ar = await call(as(acme.alice.token), "POST", READY, { body: {} });
  eq([ar.status, ar.json.code], [403, "role_cannot_approve"], "member cannot approve");
  const dr = await call(as(acme.ada.token), "POST", READY, { body: {} });
  ok(dr.json.code !== "role_cannot_approve" && dr.status !== 404, `admin: ${dr.status} ${dr.text.slice(0, 200)}`);
});
await leg("registered: through the real guard an organisation member reads and decides on its run; ready is the owner's (machine, 403 scope_missing)", async () => {
  const m = ten.createToken(t.db, { orgId: "acme", name: "reg-alice", userId: "alice" });
  const g = await call(t.app, "GET", D, { tok: m.token });
  eq([g.status, g.json.display_label], [200, "READY FOR REVIEW"], "member reads");
  const p = await call(t.app, "POST", D, { tok: m.token, body: { item: itemId, decision: "fair" } });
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
await leg("a run that never uses decisions reads the same: GET /v1/runs/:source/:run is identical with and without the module registered", async () => {
  const with1 = (await call(t.app, "GET", "/v1/runs/srcH/hub-r2", { tok: OWNER })).text;
  mods.splice(decAt, 1);
  const d2 = join(T, "app2"); mkdirSync(join(d2, "repo"), { recursive: true });
  const t2 = createApp({ dbPath: join(d2, "control.db"), repoDir: join(d2, "repo"), answerDir: join(d2, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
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
process.exit(0);
