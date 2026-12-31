import "./home-guard.ts";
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
import { closeSync, cpSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const auth = await import(join(CP, "server/auth.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { putGroup, putPerson } = await import(join(CP, "db/people.ts"));
const { createCompany, holdTo, placeOrg } = await import(join(CP, "db/company.ts"));
const { routeModules } = await import(join(CP, "server/routes/index.ts"));
const { openDb } = await import(join(CP, "db/migrate.ts"));
const schema = await import(join(CP, "db/schema.ts"));
const { Database } = await import("bun:sqlite");
const { drizzle } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite", CP));
const { migrate } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite/migrator", CP));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
// Declare the backend boundary before a leg starts. A failed assertion on
// either store must never be reclassified as a store-specific omission.
const sqliteLeg = (id: string, name: string, f: () => Promise<void>) => {
  if (process.env.LOKI_TEST_PG) return out.push(`PG_SQLITE_ONLY ${id}`);
  return leg(name, async () => { await f(); out.push(`SQLITE_VERIFIED ${id}`); });
};
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
const saveEvidence = (path: string, value: object): string => {
  const bytes = JSON.stringify(value) + "\n", staging = path + "." + randomUUID() + ".partial";
  const fd = openSync(staging, "wx", 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    linkSync(staging, path);
    const parent = openSync(join(path, ".."), "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally { unlinkSync(staging); }
  return bytes;
};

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
const mk = (o: { token?: string; tenancy?: boolean; loopbackOnly?: boolean; queue?: boolean } = {}) => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: o.loopbackOnly ?? true, token: o.token, tenancy: o.tenancy, queue: o.queue });
};
type App = ReturnType<typeof mk>;
const call = async (t: App, method: string, path: string, o: { tok?: string; body?: unknown; peer?: string } = {}) => {
  const headers: Record<string, string> = { host: "127.0.0.1" };
  if (o.tok !== undefined) headers.authorization = `Bearer ${o.tok}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }),
    o.peer === undefined ? LOOP : { requestIP: () => ({ address: o.peer }) });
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
const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
const portfolioDir = process.env.LOKI_ENTERPRISE_PORTFOLIO_DIR;
const company = "enterprise-portfolio", checkout = "checkout";
const matrixActors = { owner: "enterprise-request-owner", approver: "enterprise-scope-admin", revoked: "enterprise-revoked-operator" };
const matrixOrgs = () => Array.from({ length: 24 }, (_, i) => {
  const id = `enterprise-${String(i + 1).padStart(2, "0")}`;
  return { id, repos: Array.from({ length: i < 12 ? 13 : 12 }, (_, j) => ({
    name: `${id}/repo-${String(j + 1).padStart(3, "0")}`, source: `${id}-src`, run: `run-${j + 1}`,
  })) };
});
const matrixRoles = ["admin", "operator", "member", "viewer"] as const;
const matrixPerson = (i: number, retained: boolean) => ({
  userId: retained && i === 0 ? matrixActors.approver : retained && i === 24 ? matrixActors.owner :
    retained && i === 96 ? matrixActors.revoked : `enterprise-user-${String(i + 1).padStart(3, "0")}`,
  role: retained && i === 96 ? "operator" as const : matrixRoles[Math.floor(i / 24) % matrixRoles.length]!,
});
// Removed memberships can retain historical restrictions. Only a live seat can
// use a grant, and an absent restriction on a live seat means the whole tenant.
const matrixScopes = (db: App["db"], installed: boolean) => {
  const orgs = matrixOrgs(), expected: string[][] = [];
  for (let i = 0; i < 100; i++) {
    const { userId, role } = matrixPerson(i, true), org = orgs[i % orgs.length]!;
    if (installed && (i === 24 || i === 72)) {
      expected.push([org.id, userId, "repository", org.repos[i === 24 ? 0 : 1]!.name, `user:${matrixActors.approver}@${org.id}`]);
    } else if (role === "member") expected.push([org.id, userId, "team", i % 2 ? "operations" : "core", "owner"]);
    else if (role === "viewer") expected.push([org.id, userId, "repository", org.repos[0]!.name, "owner"]);
  }
  const rows = db.$client.query(`select s.org_id,s.user_id,s.scope,s.subject,s.set_by from member_scopes s
    join memberships m on m.org_id=s.org_id and m.user_id=s.user_id join orgs o on o.id=s.org_id
    where o.owner=0 order by s.org_id,s.user_id,s.scope,s.subject,s.set_by`).values();
  ok(JSON.stringify(rows) === JSON.stringify(expected.sort()), "active member restrictions match the complete matrix");
  return { count: rows.length, sha256: sha256(JSON.stringify(rows)) };
};
// Both processes reconstruct the original inventory before the intake narrows
// two operators and removes one. The Hub's own tenant is outside this company.
const matrixRecord = async (db: App["db"], create: boolean, observedAccess?: string) => {
  const sql = db.$client, orgs = matrixOrgs(), org = orgs[0]!.id, repo = orgs[0]!.repos[0]!.name;
  const groups = orgs.map(o => [o.id, o.repos.map(r => r.name)] as const);
  const projects = sql.query("select org_id, project_id, repo from project_repos order by org_id, project_id, repo").values();
  const roles = sql.query("select org_id, user_id, role from memberships join orgs on org_id = orgs.id where owner = 0 order by org_id, user_id").values();
  const people = Array.from({ length: 100 }, (_, i) => {
    const { userId, role } = matrixPerson(i, true);
    return [orgs[i % orgs.length]!.id, userId, role];
  }).sort();
  const same = (got: unknown, expected: unknown, label: string) => ok(JSON.stringify(got) === JSON.stringify(expected), label);
  same(sql.query("select id, company_id from orgs where owner = 0 order by id").values(),
    orgs.map(o => [o.id, company]), "matrix company ownership");
  same(projects, groups.flatMap(([id, names]) => names.map(name => [id, checkout, name])), "matrix project mapping");
  same(roles, people, "matrix primary memberships after the cross-tenant revocations");
  same(sql.query("select user_id, role from company_members where company_id = ?").values(company),
    [[matrixPerson(25, true).userId, "viewer"]], "separate portfolio viewer");
  same(sql.query("select org_id, id, provisioned from teams order by org_id, id").values(),
    orgs.flatMap(o => [[o.id, "core", 0], [o.id, "operations", 0]]), "matrix teams");
  same(sql.query("select org_id, team_id, repo from team_repos order by org_id, repo").values(),
    orgs.flatMap(o => o.repos.map((r, i) => [o.id, i < 6 ? "core" : "operations", r.name])), "matrix team repositories");
  same(sql.query("select org_id, source_id, run_id, origin_repo from runs order by origin_repo").values(),
    orgs.flatMap(o => o.repos.map(r => [o.id, r.source, r.run, r.name])), "matrix run inventory");
  const initial_scopes = matrixScopes(db, false);
  const token = (org: string, user: string, name: string) => sql.query(`select created_at, revoked_at from api_tokens
    where org_id=? and user_id=? and name=?`).get(org, user, name) as { created_at: string; revoked_at: string | null } | null;
  const history = orgs.slice(12).map((secondary, i) => {
    const primary = orgs[i]!.id, user = matrixPerson(i, true).userId;
    const removed = token(secondary.id, user, user + "-secondary"), kept = token(primary, user, user);
    const [audit, extra] = sql.query(`select id, ts, actor from actions where org_id=? and target=?
      and kind='member.remove' and result='ok' limit 2`).all(secondary.id, user) as { id: number; ts: string; actor: string }[];
    const admin = matrixPerson(i + 12, true).userId;
    if (!audit || extra || !removed?.revoked_at || !kept || kept.revoked_at !== null ||
        audit.actor !== `user:${admin}@${secondary.id}` || !(removed.created_at <= removed.revoked_at && removed.revoked_at <= audit.ts) ||
        !sql.query("select 1 from identities where org_id=? and user_id=? and active=0").get(secondary.id, user))
      throw new Error("retained secondary revocation or live primary token changed");
    return [primary, secondary.id, user, audit.id, audit.ts, removed.revoked_at];
  });
  const individual = matrixPerson(99, true).userId, individualOrg = orgs[99 % orgs.length]!.id;
  const individuallyRevoked = token(individualOrg, individual, individual);
  const transitionOrg = orgs[2]!.id, transitionUser = matrixPerson(26, true).userId;
  const transitions = sql.query(`select id, ts, actor, detail from actions where org_id=? and target=? and kind='member.set'
    and result='ok' order by id`).values(transitionOrg, transitionUser);
  const transitionActor = `user:${matrixPerson(2, true).userId}@${transitionOrg}`;
  same(transitions.map(row => typeof row[3] === "string" ? JSON.parse(row[3]) : null),
    [{ previous_role: "operator", current_role: "viewer" }, { previous_role: "viewer", current_role: "operator" }],
    "the original membership audit retains both actual role transitions");
  if (!individuallyRevoked?.revoked_at || individuallyRevoked.created_at > individuallyRevoked.revoked_at ||
      transitions.length !== 2 || !transitions.every(row => row[2] === transitionActor) ||
      token(transitionOrg, transitionUser, transitionUser)?.revoked_at !== null)
    throw new Error("retained direct revocation or role transition changed");
  const decisions = sql.query(`select id, ts, actor, kind, org_id, target, result, detail from actions
    where kind in ('enterprise.role_request','run.distrust') order by id`).values();
  const trust = sql.query("select source_id, run_id, org_id, state, why, marked_by, marked_at from run_trust").values();
  same([decisions.length, trust.length], [7, 1], "five role checks and only the two authorized writes");
  const kind = "enterprise.matrix", actor = "fixture:enterprise-matrix";
  const entries = sql.query("select id, actor, org_id, target, result, detail from actions where kind = ?").all(kind);
  eq(entries.length, create ? 0 : 1, "one original matrix marker");
  const row = entries[0];
  const marker = create ? randomUUID() : JSON.parse(row.detail).marker;
  ok(typeof marker === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(marker), "matrix marker");
  const access_matrix_sha256 = create ? observedAccess : JSON.parse(row.detail).access_matrix_sha256;
  if (typeof access_matrix_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(access_matrix_sha256))
    throw new Error("missing original repository access matrix");
  const record = { marker, company, org, project: checkout, repo, access_matrix_sha256,
    inventory_sha256: sha256(groups.flatMap(([, names]) => names).join("\n")),
    organisation_mapping_sha256: sha256(JSON.stringify(groups)),
    project_mapping_sha256: sha256(JSON.stringify(projects)), roles_sha256: sha256(JSON.stringify(roles)),
    access_history_sha256: sha256(JSON.stringify([history, [individualOrg, individual, individuallyRevoked.revoked_at], transitions])),
    role_requests_sha256: sha256(JSON.stringify([transitions, decisions, trust])), initial_scopes };
  const detail = JSON.stringify(record);
  if (create) {
    const { recordAction } = await import(join(CP, "server/audit.ts"));
    const audit_id = recordAction(sql, { org, kind, actor, target: repo, result: "ok", detail });
    return { ...record, audit_id };
  }
  ok(row.actor === actor && row.org_id === org && row.target === repo && row.result === "ok" && row.detail === detail,
    "retained Hub marker matches the original matrix");
  return { ...record, audit_id: row.id };
};
// This dedicated read stage runs only after the independent GitHub and tenancy suites.
const installationInput = process.env.LOKI_ENTERPRISE_INSTALLATION_INPUT;
const installationLink = process.env.LOKI_ENTERPRISE_INSTALLATION_LINK;
const offlineLearningReport = process.env.LOKI_ENTERPRISE_LEARNING_REPORT;
const offlineLearningUiReport = process.env.LOKI_ENTERPRISE_LEARNING_UI_REPORT;
const workerReport = process.env.LOKI_ENTERPRISE_WORKER_REPORT;
if (process.argv[4] === "--reopen-detached-pair") {
  const mode = process.argv[5], pin = process.env.LOKI_ENTERPRISE_WORKER_TRUST_SHA256;
  if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !workerReport || !installationInput || (mode !== "pending" && mode !== "committed") ||
      !pin || process.env.LOKI_ENTERPRISE_WORKER_KEY_FILE || process.env.LOKI_ENTERPRISE_PROGRAM_KEY_FILE)
    throw new Error("Detached paired readback needs only isolated public evidence.");
  const { createPublicKey } = await import("node:crypto"), { withOfflinePairedRead } = await import(join(CP, "server/routes/queue.ts"));
  const { parseOnce, signedRecordProblem } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
  const workerKeysAbsent = () => ["worker.pem", "program.pem"].every(name =>
    lstatSync(join(workerReport, "..", "keys", name), { throwIfNoEntry: false }) === undefined);
  if (mode === "committed") ok(workerKeysAbsent(), "the original worker and program private keys must have been removed");
  const retainedText = (path: string) => {
    const f = lstatSync(path);
    ok(f.isFile() && f.nlink === 1 && f.size > 0 && f.size <= 64 * 1024 && realpathSync(path) === path, "private detached receipt");
    return readFileSync(path, "utf8");
  };
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const admission = JSON.parse(retainedText(installationInput)), item = admission.queue_item_id, org = admission.org;
  const raw = retainedText(workerReport + ".intent.json"), intent = parseOnce(raw, "detached worker intent") as Record<string, unknown>;
  const receiptTarget = intent.receipt_target;
  if (typeof receiptTarget !== "string" || !/^[a-f0-9]{64}$/.test(receiptTarget)) throw new Error("Missing detached finish receipt identity.");
  const pem = retainedText(workerReport + ".pub.pem");
  eq(hash(pem), pin, "the detached reader uses the original public trust anchor");
  const proof = { intent: raw, key: createPublicKey(pem), trustSha256: pin };
  if (mode === "committed") process.env.LOKI_HUB_GOALS = "1";
  const dir = join(T, "linked-installation"), store = join(dir, "control.db");
  ok(lstatSync(store).isFile() && realpathSync(store) === store, "reopen the original Hub store");
  const hub = createApp({ dbPath: store, repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true,
    token: OWNER, tenancy: true, queue: true });
  try {
    const sql = hub.db.$client, path = `/v1/queue/items/${encodeURIComponent(item)}`;
    const read = (tok = OWNER) => withOfflinePairedRead(sql, item, proof, () => call(hub, "GET", path, { tok }));
    const hold = { state: "reconcile", item_id: item };
    const opened = await read();
    eq(opened.status, 200, "real loopback machine-owner queue read");
    if (mode === "pending") {
      eq(opened.json.offline_pair, hold, "signed intent without a terminal commit stays unresolved");
      realOut(JSON.stringify(opened.json.offline_pair) + "\n");
    } else {
      const workerBytes = retainedText(workerReport), report = parseOnce(workerBytes, "original worker report") as Record<string, any>;
      const controlsBytes = retainedText(workerReport + ".controls.json"), controls = parseOnce(controlsBytes, "original worker controls") as Record<string, unknown>;
      const committed = opened.json.offline_pair as Record<string, unknown>;
      ok(!signedRecordProblem(report, "original worker report", proof.key) && !signedRecordProblem(controls, "original worker controls", proof.key) &&
        report.schema === "loki.enterprise-worker/1" && report.scope === "offline_local_worker" && report.item_id === item &&
        report.org === org && report.signer_sha256 === pin && report.intent_sha256 === hash(raw) && report.controls_sha256 === hash(controlsBytes) &&
        controls.schema === "loki.enterprise-worker-controls/1" && controls.scope === "offline_local_worker" && controls.item_id === item &&
        controls.worker_signer_sha256 === pin && controls.intent_sha256 === report.intent_sha256,
        "the signed original worker report binds the original worker controls");
      eq(controls.detached_pending, hold, "the original worker retained the independent pre-finish owner read");
      const programPin = process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256;
      ok(programPin && /^[a-f0-9]{64}$/.test(programPin) && programPin !== pin, "distinct public program pin for the retained receiver and merge");
      const work = join(workerReport, "..", "merge-work");
      const prefix = "ENTERPRISE_MERGE_READBACK ";
      const readback = () => {
        const mergeRead = execFileSync(process.execPath, ["--no-install", "--no-env-file", join(ROOT, "tests/min/fixtures/verify-pr-group.ts"),
          "--readback", work], { encoding: "utf8", timeout: 35_000, maxBuffer: 16 * 1024,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: T, LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256: programPin } }).trim();
        ok(mergeRead.startsWith(prefix), "the detached reader reopened the original paired checkout and archive");
        eq(JSON.parse(mergeRead.slice(prefix.length)), intent.readback, "live Git readback corroborates the signed intent without re-driving the work");
      };
      readback();
      const counts = { leases: 1, claim: 1, starts: 1, resumes: 1, drives: 2, outputs: 1, completions: 1, finish_receipts: 1 };
      eq(committed, { state: "committed", item_id: item, org, repo: admission.repo, lease_epoch: 1, finished_at: (opened.json.item as { finished_at: string }).finished_at,
        intent_sha256: hash(raw), result_sha256: report.completion_proof.result_sha256, receiver_sha256: admission.receiver_sha256,
        output_sha256: report.output_sha256, program_sha256: report.program_sha256, consent_sha256: report.completion_proof.consent_sha256,
        receipt_target: receiptTarget, receipt_digest: intent.receipt_digest, counts }, "detached owner readback identifies the original signed work");
      const binding = sql.query("select lease_actor,lease_owner from queue_items where id=? and org_id=?").get(item, org) as { lease_actor: string; lease_owner: string };
      const original = sql.query("select id,revoked_at from api_tokens where org_id=? and name=? and role='worker' and user_id is null limit 2")
        .all(org, binding.lease_owner) as { id: string; revoked_at: string | null }[];
      const [retirement, duplicate] = sql.query("select id,ts,actor,detail from actions where org_id=? and target=? and kind='goal.worker_retired' and result='revoked' limit 2")
        .all(org, item) as { id: number; ts: string; actor: string; detail: string }[];
      ok(original.length === 1 && original[0]?.revoked_at && "worker:" + hash(org + ":" + original[0].id) === binding.lease_actor &&
        retirement && !duplicate, "the uniquely bound original worker credential is retired in the retained Hub");
      eq([retirement!.ts, retirement!.actor, JSON.parse(retirement!.detail)], [original[0]!.revoked_at, "owner",
        { worker: binding.lease_owner, lease_epoch: 1 }], "revocation is scoped to this original worker lease");
      const [ordinary, anonymous] = [await call(hub, "GET", path, { tok: OWNER }), await read("")];
      eq([ordinary.status, ordinary.json.offline_pair, anonymous.status, anonymous.json.offline_pair],
        [200, undefined, 401, undefined], "ordinary and unauthenticated reads cannot use the private paired adapter");
      let missing: unknown;
      sql.exec("savepoint detached_missing_finish");
      try {
        eq(sql.query("delete from actions where org_id=? and target=? and kind='queue.finish_receipt'").run(org, receiptTarget).changes,
          1, "remove the exact original finish receipt only in the isolated control");
        const withheld = await read();
        eq([withheld.status, withheld.json.offline_pair], [200, hold], "post-revocation missing terminal evidence stays unresolved");
        missing = withheld.json.offline_pair;
      } finally { sql.exec("rollback to detached_missing_finish; release detached_missing_finish"); }
      const reopened = await read();
      eq(reopened.json.offline_pair, committed, "the owner readback did not write another lease, drive, output or finish");
      ok(workerKeysAbsent(), "the detached owner finished without either original private key");
      const sidecar = saveEvidence(workerReport + ".detached.json", { schema: "loki.enterprise-paired-detached/1", scope: "offline_local_worker",
        item_id: item, org, repo: admission.repo, worker_report_sha256: hash(workerBytes), original_credential_revoked: true,
        retirement_audit_id: retirement!.id, revoked_at: retirement!.ts, committed, missing_finish: missing,
        unscoped_omitted: true, counts_after: counts, pending: controls.detached_pending, worker_keys_absent: true });
      realOut("ENTERPRISE_DETACHED_READBACK " + JSON.stringify({ sha256: hash(sidecar), worker_keys_absent: true, counts_unchanged: true }) + "\n");
      const intentAudit = (store: typeof sql) => {
        const rows = store.query("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind='goal.finish_intent' order by id")
          .all(org, item) as { id: number; ts: string; actor: string; result: string; detail: string }[];
        const row = rows[0];
        ok(rows.length === 1 && row?.actor === `service:${binding.lease_owner}@${org}` && row.result === "sealed" &&
          row.detail === JSON.stringify({ intent_sha256: hash(raw), lease_epoch: 1 }), "one exact preterminal intent audit");
        return row!;
      };
      const originalAudit = intentAudit(sql);
      const lossBefore = workerReport + ".loss.before.sqlite";
      const privateDb = (path: string) => {
        const f = lstatSync(path);
        ok(f.isFile() && f.nlink === 1 && (f.mode & 0o777) === 0o600 && realpathSync(path) === path &&
          !["-wal", "-shm", "-journal"].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }) !== undefined),
          "private detached SQLite snapshot with no auxiliary files");
        return createHash("sha256").update(readFileSync(path)).digest("hex");
      };
      const beforeHash = privateDb(lossBefore);
      const lossFork = async (expiryFirst: boolean) => {
        const stem = workerReport + (expiryFirst ? ".loss.expiry" : ".loss");
        const lossStore = stem + ".sqlite";
        if (expiryFirst) writeFileSync(lossStore, readFileSync(lossBefore), { flag: "wx", mode: 0o600 });
        eq(privateDb(lossStore), beforeHash, "settlement fork is a byte-identical copy of the pre-terminal state");
        const roots = readdirSync(work).filter(name => /^enterprise-group-[A-Za-z0-9]{6}$/.test(name));
        eq(roots.length, 1, "exact original paired program checkout");
        const checkout = join(work, roots[0]!), receiver = join(work, "receiver-checkout");
        const openLoss = (repoDir = checkout) => createApp({ dbPath: lossStore, repoDir, answerDir: join(dir, "answers"),
          loopbackOnly: true, token: OWNER, tenancy: true, queue: true });
        let loss = openLoss(), store2 = loss.db.$client;
        let lossEvidence: Record<string, unknown>;
        try {
          eq(intentAudit(store2), originalAudit, "the signed intent audit is the same original row on both stores");
          const count = (kind: string, target = item) => (store2.query("select count(*) n from actions where org_id=? and target=? and kind=?")
            .get(org, target, kind) as { n: number }).n;
          const effectCounts = () => ({ leases: count("queue.lease"), claim: count("goal.worker_claim"), starts: count("goal.start"),
            resumes: count("goal.resume"), drives: count("goal.drive"), outputs: count("goal.output"), completions: count("queue.complete"),
            finish_receipts: count("queue.finish_receipt", receiptTarget), settlements: count("queue.paired_settled") });
          const countsBefore = effectCounts();
          eq(countsBefore, { ...counts, completions: 0, finish_receipts: 0, settlements: 0 }, "snapshot precedes every terminal effect");
          const leaseRow = store2.query(`select state,lease_epoch,lease_actor,lease_owner,lease_token_sha256,lease_expires_at,result,finished_at
            from queue_items where org_id=? and id=?`).get(org, item) as { state: string; lease_epoch: number; lease_actor: string; lease_owner: string;
              lease_token_sha256: string; lease_expires_at: string; result: string | null; finished_at: string | null };
          eq([leaseRow.state, leaseRow.lease_epoch, leaseRow.lease_actor, leaseRow.lease_owner, !!leaseRow.lease_token_sha256,
            leaseRow.result, leaseRow.finished_at], ["leased", 1, binding.lease_actor, binding.lease_owner, true, null, null], "original preterminal worker still owns the unresolved lease");
          const credential = store2.query("select revoked_at from api_tokens where id=? and org_id=?").get(original[0]!.id, org);
          eq(credential, { revoked_at: null }, "the snapshot retains the active original credential before loss");
          const { lease } = await import(join(CP, "server/routes/queue.ts"));
          const row = store2.query("select detail from actions where org_id=? and target=? and kind='goal.output' and result='recorded'")
            .get(org, item) as { detail: string };
          const assignment = JSON.parse(row.detail).assignment_sha256;
          ok(typeof assignment === "string" && /^[a-f0-9]{64}$/.test(assignment), "identify the assignment from the original worker output");
          const retire = path + "/goal/retire";
          const retirement = { assignment_sha256: assignment, intent_sha256: hash(raw), lease_epoch: 1 };
          const lostOwner = ten.createToken(loss.db, { orgId: org, userId: admission.approval.actor, name: "offline-loss-not-owner" });
          const requestRetirement = (body: object, tok = OWNER) => call(loss, "POST", retire, { tok, body });
          const setLeaseDeadline = (at: string) => {
            eq(store2.query("update queue_items set lease_expires_at=? where id=? and org_id=? and lease_epoch=1 and state='leased' and lease_expires_at=?")
              .run(at, item, org, leaseRow.lease_expires_at).changes, 1, "advance only the detached lease clock");
          };
          const sweepExpired = (at: string) => {
            ok(!store2.query("select 1 from queue_items where kind='proof' and org_id=? and repo=?").get(org, admission.repo),
              "the isolated sweep cannot take proof work");
            const sweep = lease(store2, { kinds: ["proof"], repo: admission.repo, owner: "offline-expiry-observer" }, { now: new Date(at), org });
            eq([sweep.status, sweep.body.item, effectCounts()], [200, null, countsBefore], "normal expiry sweep takes no additional lease");
          };
          const heldAt = expiryFirst ? new Date().toISOString() : undefined;
          if (heldAt) {
            const unresolved = async () => {
              const view = await call(loss, "GET", path, { tok: OWNER });
              eq([view.status, view.json.offline_pair, count("queue.hold"), count("goal.worker_retired"), effectCounts(),
                store2.query("select revoked_at from api_tokens where id=? and org_id=?").get(original[0]!.id, org)],
                [200, hold, 0, 0, countsBefore, { revoked_at: null }], "unconfirmed unswept work cannot retire, dispatch or settle");
            };
            for (const deadline of [originalAudit.ts, new Date(Date.parse(originalAudit.ts) - 1).toISOString()]) {
              store2.exec("savepoint unswept_retirement");
              try {
                setLeaseDeadline(deadline);
                eq((await requestRetirement(retirement)).status, 409, "intent sealed at or after the deadline is too late");
                await unresolved();
                sweepExpired(heldAt);
                const swept = store2.query(`select state,held_cause,lease_epoch,lease_token_sha256,lease_expires_at,last_error
                  from queue_items where org_id=? and id=?`).get(org, item);
                const view = await call(loss, "GET", path, { tok: OWNER });
                eq([swept, view.status, view.json.offline_pair, (await requestRetirement(retirement)).status,
                  count("queue.hold"), count("goal.worker_retired"), effectCounts(),
                  store2.query("select revoked_at from api_tokens where id=? and org_id=?").get(original[0]!.id, org)],
                  [{ state: "queued", held_cause: "unknown_act", lease_epoch: 1, lease_token_sha256: null, lease_expires_at: null,
                    last_error: "The receiver output could not be confirmed within the original worker lease." },
                  200, hold, 409, 1, 0, countsBefore, { revoked_at: null }],
                  "clearing the deadline on a normal sweep cannot revive an originally late intent");
              } finally { store2.exec("rollback to unswept_retirement; release unswept_retirement"); }
            }
            store2.exec("savepoint unswept_retirement");
            try {
              ok(heldAt > originalAudit.ts, "the exact intent predates this simulated lease deadline");
              setLeaseDeadline(heldAt);
              const escrowKey = hash(JSON.stringify(["loki.paired.finish-intent/1", org, item, hash(raw)]));
              store2.exec("savepoint withhold_unswept_intent");
              try {
                eq(store2.query("delete from queue_operation_keys where digest=?").run(escrowKey).changes, 1, "withhold only the signed worker intent");
                eq((await requestRetirement(retirement)).status, 409, "an unknown intent cannot settle unswept work");
                await unresolved();
              } finally { store2.exec("rollback to withhold_unswept_intent; release withhold_unswept_intent"); }
              eq((await requestRetirement({ ...retirement, assignment_sha256: hash("different assignment") })).status, 409,
                "retirement of a different assignment is refused");
              await unresolved();
              const finished = await requestRetirement(retirement);
              const repeated = await requestRetirement(retirement);
              const fences = store2.query("select id,kind,actor from actions where org_id=? and target=? and kind in ('queue.hold','goal.worker_retired') order by id")
                .all(org, item) as { id: number; kind: string; actor: string }[];
              const result = store2.query("select state,held_cause,lease_epoch,result,finished_at from queue_items where org_id=? and id=?").get(org, item);
              eq([finished.status, repeated.status, repeated.json, fences.map(f => [f.kind, f.actor]), fences[1]?.id, result, effectCounts()],
                [200, 200, finished.json, [["queue.hold", "service:loki-hub"], ["goal.worker_retired", "owner"]], finished.json.action_id,
                  { state: "queued", held_cause: "unknown_act", lease_epoch: 1, result: null, finished_at: null }, countsBefore],
                "the owner records one expiry and retirement without a poll, additional work or settlement");
            } finally { store2.exec("rollback to unswept_retirement; release unswept_retirement"); }
            setLeaseDeadline(heldAt);
            sweepExpired(heldAt);
            const pending = await call(loss, "GET", path, { tok: OWNER });
            eq([pending.status, pending.json.offline_pair, count("goal.worker_retired")], [200, hold, 0],
              "expiry alone leaves an unknown outcome without prior owner retirement");
          }
          const deniedRetire = await requestRetirement(retirement, lostOwner.token);
          const staleRetire = await requestRetirement({ ...retirement, intent_sha256: hash("different intent") });
          const wrongEpoch = await requestRetirement({ ...retirement, lease_epoch: 2 });
          eq([deniedRetire.status, staleRetire.status, wrongEpoch.status,
            store2.query("select revoked_at from api_tokens where id=? and org_id=?").get(original[0]!.id, org),
            count("goal.worker_retired"), effectCounts()], [403, 409, 409, { revoked_at: null }, 0, countsBefore],
            "an unrelated caller, different output or later epoch cannot retire the original worker");
          const retiredReply = await requestRetirement(retirement);
          const retired = retiredReply.json.action_id, at = retiredReply.json.retired_at;
          if (retiredReply.status !== 200 || typeof at !== "string" || typeof retired !== "number" ||
              !Number.isSafeInteger(retired)) throw new Error("The owner did not retain the original retirement.");
          const lossAt = new Date(at);
          eq(retiredReply.json, { item_id: item, retired: true, lease_epoch: 1, intent_sha256: hash(raw),
            retired_at: lossAt.toISOString(), action_id: retired }, "one attributed worker retirement on the detached original");
          const repeatedRetirement = await requestRetirement(retirement);
          eq([repeatedRetirement.status, repeatedRetirement.json, count("goal.worker_retired")],
            [200, retiredReply.json, 1], "retirement replay recovers its receipt without another revocation");
          let missingRetirement: number;
          store2.exec("savepoint omitted_retirement");
          try {
            eq(store2.query("delete from actions where id=? and org_id=? and target=? and kind='goal.worker_retired'")
              .run(retired, org, item).changes, 1, "remove only the original owner's retirement on the isolated copy");
            missingRetirement = (await requestRetirement(retirement)).status;
            eq([missingRetirement, count("goal.worker_retired"),
              store2.query("select revoked_at from api_tokens where id=? and org_id=?").get(original[0]!.id, org)],
            [409, 0, { revoked_at: at }], "an unrelated revocation cannot stand in for owner authority");
          } finally { store2.exec("rollback to omitted_retirement; release omitted_retirement"); }
          // Simulate lease time only on the isolated fork. The product records
          // retirement and the expiry hold. The original Hub stays unchanged.
          if (!heldAt) {
            setLeaseDeadline(at);
            sweepExpired(at);
          }
          const holdProof = store2.query("select id,org_id,ts,result,detail from actions where org_id=? and target=? and kind='queue.hold'")
            .get(org, item) as { id: number; org_id: string; ts: string; result: string; detail: string } | null;
          const state = () => store2.query("select state,held_cause,lease_epoch,result,finished_at from queue_items where id=? and org_id=?").get(item, org);
          const held = state();
          eq(held, { state: "queued", held_cause: "unknown_act", lease_epoch: 1, result: null, finished_at: null }, "retired work remains unresolved after expiry");
          ok(holdProof?.org_id === org && holdProof.ts === (heldAt ?? at) &&
            (expiryFirst ? holdProof.id < retired : retired < holdProof.id) && holdProof.result === "held" &&
            JSON.parse(holdProof.detail).transition === "expire", "expiry generated one attributable hold");
          const escrowKey = hash(JSON.stringify(["loki.paired.finish-intent/1", org, item, hash(raw)]));
          const retainedIntent = JSON.stringify({ intent: raw, worker_public_key: pem, program_sha256: programPin });
          const escrow = () => (store2.query("select start_receipt from queue_operation_keys where digest=?")
            .get(escrowKey) as { start_receipt: string } | null)?.start_receipt;
          eq(escrow(), retainedIntent, "only the authenticated worker's committed intent supplies the isolated authority");
          // The owner presents only a scoped review decision. This path must
          // survive closing the Hub without injecting worker process state.
          const use = (method: string, dest: string, opts: { tok: string; body?: unknown }) => call(loss, method, dest, opts);
          const reviewQuery = () => use("GET", path, { tok: OWNER });
          const view = await reviewQuery(), review = view.json.offline_pair as { state?: unknown; item_id?: unknown; assignment_sha256?: unknown; review_sha256?: unknown };
          ok(view.status === 200 && review?.state === "review" && review.item_id === item &&
            typeof review.assignment_sha256 === "string" && /^[a-f0-9]{64}$/.test(review.assignment_sha256) &&
            typeof review.review_sha256 === "string" && /^[a-f0-9]{64}$/.test(review.review_sha256), "the machine owner must review the exact retained output before settlement");
          const assignmentKey = review.assignment_sha256 as string;
          const body = { item_id: item, review_sha256: review.review_sha256 as string };
          const action = `/v1/programs/assignments/${assignmentKey}/settle`;
          const receipt = `/v1/programs/assignments/${assignmentKey}/settlement`;
          eq(assignmentKey, assignment, "settle only the assignment the owner retired");
          const other = lostOwner;
          const denied = await use("POST", action, { tok: other.token, body });
          ok(denied.status === 403, "a tenant signer with valid access cannot settle as the machine owner");
          const wrongHome = openLoss(join(dir, "repo"));
          let unscoped: number;
          try {
            unscoped = (await call(wrongHome, "POST", action, { tok: OWNER, body })).status;
            eq(unscoped, 409, "an unrelated Hub checkout cannot settle the original work");
          } finally { wrongHome.close(); }
          const withholdProof = async (replacement: string | null) => {
            store2.exec("savepoint paired_escrow");
            try {
              const changed = replacement === null
                ? store2.query("delete from queue_operation_keys where digest=?").run(escrowKey)
                : store2.query("update queue_operation_keys set start_receipt=? where digest=?").run(replacement, escrowKey);
              eq(changed.changes, 1, "change only the retained worker evidence on the isolated copy");
              const read = await reviewQuery(), refused = await use("POST", action, { tok: OWNER, body });
              eq([read.json.offline_pair, refused.status, state(), effectCounts()], [hold, 409, held, countsBefore],
                "missing or changed worker evidence cannot authorize settlement or a second drive");
              return refused.status;
            } finally { store2.exec("rollback to paired_escrow; release paired_escrow"); }
          };
          const missingIntent = await withholdProof(null);
          const invalid = await withholdProof(JSON.stringify({ ...JSON.parse(retainedIntent),
            intent: JSON.stringify({ ...intent, receipt_digest: hash("changed pre-terminal intent") }) }));
          const wrongProgram = await withholdProof(JSON.stringify({ ...JSON.parse(retainedIntent),
            program_sha256: hash("unapproved paired program") }));
          const wrongWorker = await withholdProof(JSON.stringify({ ...JSON.parse(retainedIntent),
            worker_public_key: readFileSync(join(workerReport, "..", "keys", "program.pub"), "utf8") }));
          eq(escrow(), retainedIntent, "the original exact worker evidence was restored");
          const wrongReview = await use("POST", action, { tok: OWNER, body: { ...body, review_sha256: hash("stale owner review") } });
          eq(wrongReview.status, 409, "a superseded review digest cannot settle");
          let regrantedScope: number;
          store2.exec("savepoint loss_regranted_scope");
          try {
            const member = `/v1/org/members/${admission.actor}`;
            const role = (role: "viewer" | "operator") => call(loss, "PUT", member, { tok: other.token, body: { role } });
            eq([(await role("viewer")).status, ten.startRight(loss.db, org, admission.actor, [admission.repo])],
              [200, "no_right"], "the approver withdraws start authority only on the detached fork");
            eq((await use("POST", action, { tok: OWNER, body })).status, 409, "revoked request cannot settle");
            eq([(await role("operator")).status, ten.startRight(loss.db, org, admission.actor, [admission.repo])],
              [200, "ok"], "operator rights are restored on the original repository");
            eq((await reviewQuery()).json.offline_pair, hold, "restoring the role alone cannot revive the old approval");
            const regrant = await call(loss, "PUT", member + "/scope", { tok: other.token, body: { repos: [admission.repo], teams: [] } });
            eq([regrant.status, (regrant.json.held_to as { repos?: string[] })?.repos], [200, [admission.repo]],
              "the same repository is approved again by the same administrator");
            regrantedScope = (await use("POST", action, { tok: OWNER, body })).status;
            eq([regrantedScope, state(), effectCounts()], [409, held, countsBefore], "fresh grants cannot inherit an old settlement");
          } finally { store2.exec("rollback to loss_regranted_scope; release loss_regranted_scope"); }
          let withdrawnReceiver: number;
          store2.exec("savepoint loss_receiver_withdrawn");
          try {
            const viewer = admission.receiver_authorization.actor;
            const removed = await call(loss, "DELETE", `/v1/org/members/${viewer}`, { tok: other.token });
            eq([removed.status, ten.startRight(loss.db, org, viewer, [admission.receiver.repo]),
              ten.startRight(loss.db, org, admission.actor, [admission.repo])], [200, "gone", "ok"],
              "only the receiver viewer loses access on the detached fork");
            eq((await reviewQuery()).json.offline_pair, hold, "the primary viewer grant cannot substitute for the withdrawn one");
            withdrawnReceiver = (await use("POST", action, { tok: OWNER, body })).status;
            eq([withdrawnReceiver, state(), effectCounts()], [409, held, countsBefore],
              "the previous review cannot settle after receiver withdrawal");
          } finally { store2.exec("rollback to loss_receiver_withdrawn; release loss_receiver_withdrawn"); }
          let missingOutput: number;
          store2.exec("savepoint loss_missing_output");
          try {
            eq(store2.query("delete from actions where org_id=? and target=? and kind='goal.output'").run(org, item).changes, 1, "withhold only original output in the loss control");
            missingOutput = (await use("POST", action, { tok: OWNER, body })).status;
            eq(missingOutput, 409, "missing output cannot settle");
          } finally { store2.exec("rollback to loss_missing_output; release loss_missing_output"); }
          const savedReceiver = join(work, "receiver-checkout.loss-original");
          const moved: string[] = [];
          let changedReceiver: number;
          renameSync(receiver, savedReceiver);
          try {
            mkdirSync(receiver, { mode: 0o700 });
            for (const entry of readdirSync(savedReceiver)) { renameSync(join(savedReceiver, entry), join(receiver, entry)); moved.push(entry); }
            changedReceiver = (await use("POST", action, { tok: OWNER, body })).status;
            eq(changedReceiver, 409, "the same receiver bytes in a different physical checkout cannot settle");
          } finally {
            for (const entry of moved) renameSync(join(receiver, entry), join(savedReceiver, entry));
            if (existsSync(receiver)) rmdirSync(receiver);
            renameSync(savedReceiver, receiver);
          }
          const group = JSON.parse(retainedText(join(work, "merge-report.json")));
          // These three private blobs were written directly into the ephemeral
          // bare repository. Leave refs intact while withholding the named bytes.
          const withoutObject = async (id: string, endpoint: string) => {
            if (!/^[a-f0-9]{40}$/.test(id)) throw new Error("Expected a fixture Git object.");
            const file = join(work, "forge/remote.git/objects", id.slice(0, 2), id.slice(2));
            const parked = file + ".unavailable";
            ok(lstatSync(file).isFile() && realpathSync(file) === file && !existsSync(parked), "isolated loose fixture object");
            renameSync(file, parked);
            try {
              const get = await reviewQuery(), post = await use("POST", endpoint, { tok: OWNER, body });
              eq([get.json.offline_pair, post.status], [hold, 409], "a ref without the exact Git object cannot corroborate ownership");
              return post.status;
            } finally { renameSync(parked, file); }
          };
          const originalObjects = [group.queue_entry, group.approval.object, group.proof_object];
          const missingObjects: number[] = [];
          for (const id of originalObjects) missingObjects.push(await withoutObject(id, action));
          eq([state(), effectCounts()], [held, countsBefore], "denied controls cause no lease, drive, output or terminal effect");
          const settled = await use("POST", action, { tok: OWNER, body });
          eq(settled.status, 200, "one in-process authorized owner settlement on the isolated fork");
          const resultHash = hash(JSON.stringify(intent.result));
          const terminal = { settled: true, item_id: item, assignment_sha256: assignmentKey, review_sha256: body.review_sha256, result_sha256: resultHash };
          eq(settled.json, terminal, "the withheld settlement reply identifies the original result");
          loss.close();
          loss = openLoss();
          store2 = loss.db.$client;
          eq(escrow(), retainedIntent, "a fresh Hub instance finds the same original signed intent");
          const reopenedLoss = await use("POST", receipt, { tok: OWNER, body });
          eq([reopenedLoss.status, reopenedLoss.json], [200, terminal], "lost settlement reply is recoverable from the same digest without resubmission");
          const duplicate = await use("POST", receipt, { tok: OWNER, body });
          eq([duplicate.status, duplicate.json], [200, terminal], "repeat readback leaves the one settlement in place");
          const repeat = await use("POST", action, { tok: OWNER, body });
          eq([repeat.status, repeat.json], [200, terminal], "a repeated exact settle POST cannot create a second effect");
          eq((await reviewQuery()).json.offline_pair, { state: "settled", item_id: item, assignment_sha256: assignmentKey,
            review_sha256: body.review_sha256, result_sha256: resultHash }, "owner read distinguishes settled work from worker completion");
          const missingSettledProof = await withoutObject(group.proof_object, receipt);
          eq((await use("POST", receipt, { tok: OWNER, body })).json, terminal, "only restored original proof reopens the same settlement");
          const afterCounts = effectCounts();
          eq(afterCounts, { ...countsBefore, settlements: 1 }, "only one owner settlement, no retry or worker finish");
          const settleAudit = store2.query("select id,actor,result,detail from actions where org_id=? and target=? and kind='queue.paired_settled'")
            .get(org, item) as { id: number; actor: string; result: string; detail: string };
          eq([settleAudit.actor, settleAudit.result, JSON.parse(settleAudit.detail)], ["owner", "settled", {
            assignment_sha256: assignmentKey, review_sha256: body.review_sha256, result_sha256: resultHash,
            intent_sha256: hash(raw), lease_epoch: 1,
          }], "the only terminal audit names the retained worker result and owner settlement");
          ok(workerKeysAbsent(), "the loss recovery used neither original private key");
          lossEvidence = { schema: "loki.enterprise-preterminal-loss/1", scope: "offline_local_worker",
            item_id: item, org, repo: admission.repo, assignment_sha256: assignmentKey, intent_sha256: hash(raw),
            intent_audit: { id: originalAudit.id, ts: originalAudit.ts, sha256: hash(originalAudit.detail) },
            snapshot_before_sha256: beforeHash, retirement_audit_id: retired, settlement_audit_id: settleAudit.id, revoked_at: at, held, review,
            ...(heldAt ? { expiry_first: { hold_action_id: holdProof!.id, hold_at: heldAt, pre_retirement: hold } } : {}),
            settlement: terminal, readback: reopenedLoss.json, controls: { wrong_owner: denied.status,
              owner_route: "retained_intent", hub_reopened: true, escrow_sha256: hash(retainedIntent),
              retirement: retiredReply.json, replay_retirement: repeatedRetirement.status, missing_retirement: missingRetirement,
              missing_git_objects: missingObjects, missing_settled_proof: missingSettledProof,
              denied_retire: deniedRetire.status, stale_retire: staleRetire.status, wrong_epoch: wrongEpoch.status,
              missing_intent: missingIntent, wrong_program: wrongProgram, wrong_worker: wrongWorker,
              invalid_intent: invalid, missing_output: missingOutput, changed_receiver: changedReceiver, unscoped,
              wrong_review: wrongReview.status, regranted_scope: regrantedScope, withdrawn_receiver: withdrawnReceiver,
              duplicate: duplicate.status, repeated_settle: repeat.status },
            counts_before: countsBefore, counts_after: afterCounts, worker_keys_absent: true };
          store2.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally { loss.close(); }
        eq(privateDb(lossBefore), beforeHash, "the before snapshot stayed byte-identical");
        return saveEvidence(stem + ".json", { ...lossEvidence, snapshot_sha256: privateDb(lossStore) });
      };
      const originalLoss = await lossFork(false), expiryLoss = await lossFork(true);
      realOut("ENTERPRISE_PRETERMINAL_LOSS " + JSON.stringify({ sha256: hash(originalLoss), expiry_first_sha256: hash(expiryLoss) }) + "\n");
    }
  } finally { hub.close(); }
  process.exit(0);
}
if (workerReport && !offlineLearningReport && !installationLink) {
  await leg("one scoped offline worker leases the admitted issue and runs its Git merge once", async () => {
    const mergeReport = process.env.LOKI_ENTERPRISE_MERGE_REPORT, mergeWork = process.env.LOKI_ENTERPRISE_MERGE_WORK;
    const workerKeyFile = process.env.LOKI_ENTERPRISE_WORKER_KEY_FILE, workerPin = process.env.LOKI_ENTERPRISE_WORKER_TRUST_SHA256;
    const programKeyFile = process.env.LOKI_ENTERPRISE_PROGRAM_KEY_FILE, programPin = process.env.LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256;
    if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !installationInput || !mergeReport || !mergeWork || !workerKeyFile || !workerPin ||
        !programKeyFile || !programPin || programPin === workerPin || programKeyFile === workerKeyFile)
      throw new Error("The linked worker requires isolated fixture inputs and an independently pinned key.");
    const { createHash, createPrivateKey, createPublicKey, randomUUID } = await import("node:crypto");
    const { parseOnce, signDeployRecord, signedRecordProblem } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
    const digest = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
    const safeText = (path: string): string => {
      const info = lstatSync(path);
      if (realpathSync(path) !== path || !info.isFile() || info.nlink !== 1 || info.size > 2_000_000) throw new Error("Invalid local worker evidence file.");
      return readFileSync(path, "utf8");
    };
    ok((lstatSync(workerKeyFile).mode & 0o077) === 0, "fixture worker key is private");
    const key = createPrivateKey(safeText(workerKeyFile)), publicKey = createPublicKey(key);
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    eq(digest(pem), workerPin, "fixture worker signing key pinned independently");
    const admissionText = safeText(installationInput);
    const admission = parseOnce(admissionText, "worker admission") as import("./enterprise-program.ts").Admission & {
      schema: string; scope: string; request: unknown;
    };
    eq([admission.schema, admission.scope, admission.host, admission.repo, admission.change, digest(JSON.stringify(admission.request))],
      ["loki.enterprise-installation-link/1", "linked_local_onboarding_intake", "github.enterprise.test", "enterprise-01/repo-001", "enterprise-01/repo-001#8", admission.request_sha256],
      "worker names the admitted issue, distinct from the negative PR");
    const dir = join(T, "linked-installation"), store = join(dir, "control.db");
    ok(lstatSync(store).isFile() && realpathSync(store) === store, "the first stage's scoped Hub is required");
    const openWorkerHub = () => createApp({ dbPath: store, repoDir: join(dir, "repo"), answerDir: join(dir, "answers"),
      loopbackOnly: false, token: OWNER, tenancy: true, queue: true });
    let hub = openWorkerHub();
    let liveWorkerId: string | null = null;
    try {
      let db = hub.db, sql = db.$client;
      const { org, repo, queue_item_id: itemId, trace_id: traceId, request_sha256: requestHash } = admission;
      const row = sql.query("select org_id, repo, ref, state, attempts, trace_id from queue_items where id = ?").get(itemId) as {
        org_id: string; repo: string; ref: string; state: string; attempts: number; trace_id: string;
      } | null;
      if (!row) throw new Error("The original installation queue item is unavailable.");
      eq([row.org_id, row.repo, row.ref, row.attempts, row.trace_id], [org, repo, admission.change, 0, traceId],
        "unchanged authorized item");
      const grant = sql.query("select kind,actor,org_id,result,target from actions where id = ?").get(admission.approval.id);
      eq(grant, { kind: "member.scope", actor: `user:${admission.approval.actor}@${org}`, org_id: org, result: "ok", target: admission.actor }, "intake grant is present");
      const { acceptedStartFor, liveGoalAssignment, retainOfflineGoalClaim, withOfflinePairedFinish, withOfflinePairedIntent, withOfflinePairedLease } = await import(join(CP, "server/routes/queue.ts"));
      const { retainedGoalCheckouts } = await import(join(CP, "server/routes/start.ts"));
      ok(acceptedStartFor(sql, org, admission.actor, admission.invocation_id, itemId) && ten.startRight(db, org, admission.actor, [repo]) === "ok",
        "accepted request still belongs to the authorized requester");
      const registered = sql.query("select repo from project_repos where org_id = ? and project_id = ? and repo = ?").all(org, admission.project, repo);
      eq(registered, [{ repo }], "authorized checkout remains scoped");
      const receiverAudit = sql.query("select kind,actor,org_id,target,result,detail from actions where id=?").get(admission.receiver_scope_id);
      eq(receiverAudit, { kind: "goal.receiver_scope", actor: "owner", org_id: org, target: itemId, result: "bound",
        detail: JSON.stringify(admission.receiver) }, "worker reopens the exact separately authorized receiver");
      const { offlineProgramConsent } = await import(join(CP, "server/routes/improve.ts"));
      const intentPath = workerReport + ".intent.json", claimPath = workerReport + ".claim.json", controlsPath = workerReport + ".controls.json";
      const detachPending = () => {
        const home = join(T, "detached-owner-home");
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", import.meta.path, ROOT, T, "--reopen-detached-pair", "pending"], {
          env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: T, LOKI_ENTERPRISE_SIMULATION: "1",
            LOKI_ENTERPRISE_INSTALLATION_INPUT: installationInput, LOKI_ENTERPRISE_WORKER_REPORT: workerReport,
            LOKI_ENTERPRISE_WORKER_TRUST_SHA256: workerPin, LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256: programPin },
          stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 45_000,
        });
        if (child.exitCode !== 0) throw new Error("The credential-free paired owner readback did not complete.");
        return parseOnce(child.stdout.toString("utf8"), "detached paired owner readback") as Record<string, unknown>;
      };
      type FinishIntent = {
        schema: string; scope: string; admission_sha256: string; worker_signer_sha256: string;
        receipt_target: string; receipt_digest: string; program_sha256: string; consent_sha256: string;
        result: { merge_sha256: string; artifact_sha256: string; merge_commit: string; claim_sha256: string; receiver_sha256: string; output_sha256: string };
        readback: { merge_report_sha256: string };
        controls: { lease_status: number; dispatch_heartbeat_status: number; lease_replay_status: number; revoked_lease_status: number };
      };
      const openIntent = (intentRaw: string) => {
        const intent = parseOnce(intentRaw, "worker finish intent") as FinishIntent;
        const claimBytes = safeText(claimPath), mergeBytes = safeText(mergeReport);
        const result = parseOnce(mergeBytes, "terminal merge") as {
          program: { integrated_head: string; composite_sha256: string; receiver_sha256: string }; program_sha256: string; merge_commit: string;
          artifact: { archive: string; archive_sha256: string };
          receiver: { receiver_sha256: string; head: string };
        };
        const claim = parseOnce(claimBytes, "terminal claim") as Record<string, unknown>;
        if (signedRecordProblem(intent, "worker finish intent", publicKey) || signedRecordProblem(claim, "terminal claim", publicKey) ||
            intent.schema !== "loki.enterprise-worker-finish-intent/1" || intent.scope !== "offline_local_worker" ||
            intent.admission_sha256 !== digest(admissionText) || intent.worker_signer_sha256 !== workerPin ||
            claim.item_id !== itemId || claim.org !== org || claim.repo !== repo || claim.invocation_id !== admission.invocation_id ||
            claim.trace_id !== traceId || claim.request_sha256 !== requestHash || claim.lease_epoch !== 1 ||
            claim.receiver_sha256 !== admission.receiver_sha256 || result.receiver.receiver_sha256 !== admission.receiver_sha256 ||
            result.receiver.head !== admission.receiver.head || result.program.receiver_sha256 !== admission.receiver_sha256 ||
            safeText(workerReport + ".pub.pem") !== pem ||
            intent.program_sha256 !== result.program_sha256 || intent.program_sha256 !== digest(JSON.stringify(result.program)) ||
            intent.readback.merge_report_sha256 !== digest(mergeBytes) ||
            result.artifact.archive_sha256 !== digest(readFileSync(result.artifact.archive)))
          throw new Error("The retained worker intent, claim or merge does not match.");
        eq(intent.result, { merge_sha256: digest(mergeBytes), artifact_sha256: result.artifact.archive_sha256,
          merge_commit: result.merge_commit, claim_sha256: digest(claimBytes), receiver_sha256: admission.receiver_sha256,
          output_sha256: intent.result.output_sha256 }, "signed intent binds the exact paired merge and claim");
        return { intent, result, claim, mergeBytes };
      };
      const reopenTerminal = (intentRaw: string, reopenedDb = db) => {
        const sql = reopenedDb.$client;
        const { intent, result, claim, mergeBytes } = openIntent(intentRaw);
        const terminal = sql.query("select result,finished_at from queue_items where org_id=? and id=? and repo=? and ref=? and trace_id=? and kind='start' and state='done' and attempts=0 and lease_epoch=1")
          .get(org, itemId, repo, admission.change, traceId) as { result: string; finished_at: string } | null;
        const receipts = sql.query("select result,ts,actor from actions where org_id=? and kind='queue.finish_receipt' and target=? limit 2")
          .all(org, intent.receipt_target) as { result: string; ts: string; actor: string }[];
        eq(receipts, [{ result: intent.receipt_digest, ts: terminal?.finished_at, actor: `service:offline-merge-worker@${org}` }],
          "retained queue operation accepted exactly this terminal result");
        if (!terminal || terminal.result !== JSON.stringify(intent.result)) throw new Error("The exact intended queue result was not committed.");
        const consent = offlineProgramConsent(reopenedDb, itemId, admission.invocation_id, intent.program_sha256);
        eq([consent.consent_sha256, consent.output_sha256], [intent.consent_sha256, intent.result.output_sha256],
          "terminal result reopens the same preflight consent and worker output");
        const effects = sql.query("select id,ts,actor,kind,result,detail from actions where org_id=? and target=? and kind in ('goal.output','queue.complete') order by id")
          .all(org, itemId) as { id: number; ts: string; actor: string; kind: string; result: string; detail: string }[];
        eq(effects.map(row => [row.kind, row.result, row.actor]), [
          ["goal.output", "recorded", `service:offline-merge-worker@${org}`],
          ["queue.complete", "done", `service:offline-merge-worker@${org}`],
        ], "one worker output and one terminal queue effect");
        const [output, finished] = effects;
        if (!output || !finished || Date.parse(output.ts) > Date.parse(terminal.finished_at) || finished.ts !== terminal.finished_at)
          throw new Error("The worker output does not precede its retained completion.");
        eq(output.detail, JSON.stringify({
          assignment_sha256: consent.assignment_sha256, watch_id: consent.resume_watch_id, claim_sha256: intent.result.claim_sha256,
          plan_revision: consent.plan_revision, hub_plan_sha256: consent.hub_plan_sha256, integrated_head: result.program.integrated_head,
          composite_sha256: result.program.composite_sha256, receiver_sha256: admission.receiver_sha256,
        }), "retained engine output identifies the exact verified program");
        eq(intent.result.output_sha256, digest(output.detail), "exact proposed finish result binds verified program output");
        eq(parseOnce(finished.detail, "retained queue effect"), { owner: "offline-merge-worker", goal: {
          assignment_sha256: consent.assignment_sha256, watch_id: consent.resume_watch_id, result_sha256: digest(terminal.result),
          receipt_target: intent.receipt_target, receipt_digest: intent.receipt_digest,
        } }, "terminal queue effect identifies the retained engine output and finish receipt");
        return { intent, claim, consent, mergeBytes, resultText: terminal.result, finishedAt: terminal.finished_at, intentSha256: digest(intentRaw),
          paired: { item_id: itemId, receiver_sha256: admission.receiver_sha256, receiver_head: admission.receiver.head,
            integrated_head: result.program.integrated_head, composite_sha256: result.program.composite_sha256,
            output_sha256: digest(output.detail), result_sha256: digest(terminal.result) } };
      };
      type Terminal = ReturnType<typeof reopenTerminal>;
      const terminalPin = ({ intent, resultText, finishedAt }: Terminal) => ({
        receipt_target: intent.receipt_target, receipt_digest: intent.receipt_digest,
        finished_at: finishedAt, terminal_result_sha256: digest(resultText),
      });
      const effectCounts = (source: typeof sql, receipt: string) => {
        const count = (kind: string, target = itemId) => (source.query(
          "select count(*) n from actions where org_id=? and target=? and kind=?").get(org, target, kind) as { n: number }).n;
        return { leases: count("queue.lease"), claim: count("goal.worker_claim"), starts: count("goal.start"),
          resumes: count("goal.resume"), drives: count("goal.drive"), outputs: count("goal.output"),
          completions: count("queue.complete"), finish_receipts: count("queue.finish_receipt", receipt) };
      };
      const originalEffects = { leases: 1, claim: 1, starts: 1, resumes: 1, drives: 2, outputs: 1, completions: 1, finish_receipts: 1 };
      const precommitEffects = { ...originalEffects, completions: 0, finish_receipts: 0 };
      const expectedGuard = { missing_status: 409, missing_seal_status: 409, changed_intent_status: 409, replaced_receiver_status: 409, preflight_calls: 1 };
      const expiredFence = { held_cause: "unknown_act", lease_epoch: 1, replacement_status: 200, replacement_item: null, unhold_status: 409 };
      const firstLeaseFences = { preclaim_poll_refused: true, partial_expiry_retained: true, replacement_token_refused: true } as const;
      const readFinishControls = (opened: Terminal) => {
        if (!existsSync(controlsPath)) return null;
        const raw = safeText(controlsPath), observed = parseOnce(raw, "retained worker HTTP controls") as {
          schema: string; scope: string; intent_sha256: string; worker_signer_sha256: string; item_id: string; lease_epoch: number;
          receipt_target: string; receipt_digest: string; finished_at: string; terminal_result_sha256: string;
          finish: { status: number; item_id: string; state: string; result_sha256: string; response_sha256: string };
          replay: { status: number; replayed: boolean; response_sha256: string };
          no_work: { status: number; item: null; response_sha256: string };
          revoked: { status: number; response_sha256: string };
          detached_pending: { state: "reconcile"; item_id: string };
          lost_finish_readback: ReturnType<typeof terminalPin> & { finish_attempts_before_readback: number };
          paired_precommit: { hub_reopened: true; original_worker: true; intent_sha256: string; invalid_intent_refused: true; server_guard: typeof expectedGuard;
            expired_without_intent: typeof expiredFence; writes_before: typeof precommitEffects; writes_after: typeof precommitEffects } & typeof firstLeaseFences;
          paired_lost_finish: Terminal["paired"] & { reopened: true; missing_output_finish_status: number;
            missing_output_terminal_readback: string; missing_output_replay_status: number; changed_head_replay_status: number;
            writes_before: ReturnType<typeof effectCounts>; writes_after: ReturnType<typeof effectCounts> };
        };
        const terminal = terminalPin(opened);
        if (signedRecordProblem(observed, "retained worker HTTP controls", publicKey) ||
            observed.schema !== "loki.enterprise-worker-controls/1" || observed.scope !== "offline_local_worker" ||
            observed.intent_sha256 !== opened.intentSha256 || observed.worker_signer_sha256 !== workerPin ||
            observed.item_id !== itemId || observed.lease_epoch !== 1 ||
            !Object.entries(terminal).every(([name, value]) => observed[name as keyof typeof terminal] === value))
          throw new Error("The retained HTTP controls do not belong to this terminal result.");
        eq(observed.lost_finish_readback, { ...terminal, finish_attempts_before_readback: 1 }, "lost finish readback commits to the original receipt");
        eq(observed.detached_pending, { state: "reconcile", item_id: itemId }, "the signed pre-finish owner read did not manufacture a commit");
        eq(observed.paired_precommit, { hub_reopened: true, original_worker: true, intent_sha256: opened.intentSha256,
          invalid_intent_refused: true, server_guard: expectedGuard, expired_without_intent: expiredFence, ...firstLeaseFences,
          writes_before: precommitEffects, writes_after: precommitEffects },
          "retained controls distinguish Hub restart from lost worker authority");
        eq(effectCounts(sql, opened.intent.receipt_target), originalEffects, "reopening cannot have repeated paired execution");
        eq(observed.paired_lost_finish, { reopened: true, ...opened.paired, missing_output_finish_status: 409,
          missing_output_terminal_readback: "reconcile", missing_output_replay_status: 409, changed_head_replay_status: 409,
          writes_before: originalEffects, writes_after: originalEffects }, "retained paired output and restart evidence");
        eq([observed.finish.status, observed.finish.item_id, observed.finish.state, observed.finish.result_sha256, observed.replay.status,
          observed.replay.replayed, observed.no_work.status, observed.no_work.item, observed.revoked.status],
        [200, itemId, "done", terminal.terminal_result_sha256, 200, true, 200, null, 401], "retained HTTP control outcomes");
        ok([observed.finish, observed.replay, observed.no_work, observed.revoked].every(v => /^[a-f0-9]{64}$/.test(v.response_sha256)),
          "retained controls agree on response digests");
        return { finish_status: observed.finish.status, finish_replay_status: observed.replay.status,
          revoked_finish_status: observed.revoked.status, controls_sha256: digest(raw) };
      };
      const emitTerminal = (opened: Terminal) => {
        const { intent, claim, resultText, intentSha256, mergeBytes } = opened;
        const controls = readFinishControls(opened);
        const completion = signDeployRecord({ schema: "loki.linked-worker/1", scope: "offline_simulation",
          item_id: itemId, org, repo, trace_id: traceId, invocation_id: admission.invocation_id,
          lease_epoch: 1, result_sha256: digest(resultText), program_sha256: intent.program_sha256, consent_sha256: intent.consent_sha256 }, key);
        const { signature: _signature, ...identity } = claim;
        const report = signDeployRecord({ ...identity, ...intent.result, schema: "loki.enterprise-worker/1", dispatches: 1,
          completion_proof: completion, program_sha256: intent.program_sha256, intent_sha256: intentSha256, state: "done",
          ...intent.controls, ...(controls ?? { finish_status: null, finish_replay_status: null, revoked_finish_status: null, terminal_reconciled: true }),
          signer_sha256: workerPin }, key);
        if (!completion || !report || signedRecordProblem(report, "offline worker evidence", publicKey))
          throw new Error("The scoped terminal worker report could not be sealed.");
        const savedRaw = existsSync(workerReport) ? safeText(workerReport) : null;
        const saved = savedRaw ? parseOnce(savedRaw, "retained worker report") as typeof report : null;
        if (saved) {
          if (signedRecordProblem(saved, "retained worker report", publicKey) || saved.intent_sha256 !== intentSha256)
            throw new Error("The retained worker report does not match its finish intent.");
          eq(saved.completion_proof, completion, "retained report reopens exact worker completion proof");
          eq([saved.finish_status, saved.finish_replay_status, saved.revoked_finish_status, saved.controls_sha256],
            [report.finish_status, report.finish_replay_status, report.revoked_finish_status, report.controls_sha256],
            "retained report agrees with durable HTTP observations");
        } else saveEvidence(workerReport, report);
        out.push("ENTERPRISE_MERGE " + mergeBytes.trimEnd(), "ENTERPRISE_MERGE_READBACK " + JSON.stringify(intent.readback),
          "ENTERPRISE_WORKER " + JSON.stringify(saved ?? report));
      };
      if (row.state === "done") {
        emitTerminal(reopenTerminal(safeText(intentPath)));
        return;
      }
      ok(row.state === "queued" && !existsSync(intentPath) && !existsSync(claimPath) &&
        sql.query("select 1 from queue_items where id=? and lease_epoch=0 and held_cause is null and held_reason is null").get(itemId),
        "an interrupted uncommitted dispatch requires review");
      const worker = ten.createToken(db, { orgId: org, name: "offline-merge-worker", role: "worker" });
      liveWorkerId = worker.id;
      const removed = ten.createToken(db, { orgId: org, name: "offline-revoked-worker", role: "worker" });
      ten.revokeToken(db, { ref: removed.id, orgId: org });
      const leaseBody = { owner: "offline-merge-worker", operation_id: randomUUID(), kinds: ["start"], repo, lease_seconds: 3600 };
      const refused = await call(hub, "POST", "/v1/queue/lease", { tok: removed.token, body: leaseBody });
      eq(refused.status, 401, "revoked credential cannot reserve work");
      const poll = () => call(hub, "POST", "/v1/queue/lease", { tok: worker.token, body: leaseBody });
      const unpermitted = await poll();
      eq([unpermitted.status, unpermitted.json.item], [200, null], "even the nominated worker cannot acquire paired work by ordinary polling");
      const scope = { org, repo, project: admission.project, item: itemId, requester: admission.actor, invocation: admission.invocation_id,
        change: admission.change, trace_id: traceId, request_sha256: requestHash, expectation_sha256: admission.expectation_sha256,
        receiver_sha256: admission.receiver_sha256 };
      const takePaired = () => withOfflinePairedLease(sql, scope, worker.id, leaseBody.operation_id, poll);
      sql.exec("savepoint changed_paired_grant");
      try {
        const approver = ten.createToken(db, { orgId: org, userId: admission.approval.actor, name: "linked-regrant-control" });
        const regrant = await call(hub, "PUT", `/v1/org/members/${admission.actor}/scope`, { tok: approver.token, body: { repos: [repo], teams: [] } });
        eq(regrant.status, 200, "identical repo scope receives a new approval identity");
        ok(ten.startRight(db, org, admission.actor, [repo]) === "ok", "matching role and repository rights do not revive the old approval");
        const denied = await takePaired();
        eq([denied.status, denied.json.code], [409, "goal_assignment_unavailable"], "paired lease needs the original approval ID");
      } finally { sql.exec("rollback to changed_paired_grant; release changed_paired_grant"); }
      const lease = await takePaired();
      const item = lease.json.item as { id?: string; ref?: string; trace_id?: string; repo?: string; state?: string; attempts?: number } | null;
      eq([lease.status, item?.id, item?.ref, item?.trace_id, item?.repo, item?.state, item?.attempts],
        [200, itemId, admission.change, traceId, repo, "leased", 0], "exact queued issue leased once");
      const epoch = lease.json.lease_epoch, token = lease.json.lease_token;
      if (typeof token !== "string" || epoch !== 1) throw new Error("The first-epoch lease fence is unavailable.");
      const repeat = await call(hub, "POST", "/v1/queue/lease", { tok: worker.token, body: leaseBody });
      eq([repeat.status, repeat.json.code], [409, "lease_ack_lost"], "ambiguous lease replay cannot dispatch a second worker");
      const claimBody = { schema: "loki.enterprise-worker-claim/1", scope: "offline_local_worker",
        org, repo, change: admission.change, invocation_id: admission.invocation_id, item_id: itemId, trace_id: traceId,
        request_sha256: requestHash, admission_sha256: digest(admissionText), lease_epoch: epoch, worker: "offline-merge-worker",
        receiver_sha256: admission.receiver_sha256 };
      const claim = signDeployRecord(claimBody, key);
      ok(claim && signedRecordProblem(claim, "offline worker claim", publicKey) === null, "signed worker dispatch claim");
      const claimBytes = JSON.stringify(claim) + "\n";
      writeFileSync(claimPath, claimBytes, { flag: "wx", mode: 0o600 });
      writeFileSync(workerReport + ".pub.pem", pem, { flag: "wx", mode: 0o600 });
      let finishAttempts = 0;
      const finish = (how: "complete" | "fail", body: object, credential = worker.token) => {
        finishAttempts++;
        return call(hub, "POST", `/v1/queue/items/${itemId}/${how}`, { tok: credential, body });
      };
      const operation = { operation_id: randomUUID(), lease_token: token, lease_epoch: epoch };
      const early = await call(hub, "POST", `/v1/queue/items/${itemId}/complete`, {
        tok: worker.token, body: { ...operation, operation_id: randomUUID(), result: { ok: true } },
      });
      eq([early.status, early.json.code], [409, "goal_output_unconfirmed"], "receiver-bound work cannot finish as a generic item before claiming");
      const assignment = { org, repo, project: admission.project, item: itemId, requester: admission.actor,
        invocation: admission.invocation_id, change: admission.change, trace_id: traceId, request_sha256: requestHash,
        goal_sha256: admission.expectation.goal_sha256, expectation_sha256: admission.expectation_sha256,
        lease_epoch: epoch, worker_claim_sha256: digest(claimBytes), receiver_sha256: admission.receiver_sha256 };
      const proof = { agreement: admission.expectation, signedClaim: claimBytes, key: publicKey,
        trustSha256: workerPin, workerCredential: worker.token, leaseToken: token };
      ok(!retainOfflineGoalClaim(sql, assignment, proof) && !liveGoalAssignment(sql, assignment),
        "lease without the worker heartbeat cannot bind or launch the goal");
      const active = await call(hub, "POST", `/v1/queue/items/${itemId}/heartbeat`, {
        tok: worker.token, body: { lease_token: token, lease_epoch: epoch, lease_seconds: 3600, stage: "offline goal claim" },
      });
      eq(active.status, 200, "lease holder authorized immediately before dispatch");
      for (const [proposed, supplied] of [
        [assignment, { ...proof, workerCredential: removed.token }],
        [assignment, { ...proof, leaseToken: "wrong lease" }],
        [{ ...assignment, lease_epoch: epoch + 1 }, proof],
        [{ ...assignment, requester: admission.approval.actor }, proof],
        [{ ...assignment, expectation_sha256: digest("another agreement") }, proof],
        [{ ...assignment, request_sha256: digest("another request") }, proof],
        [{ ...assignment, worker_claim_sha256: digest("another claim") }, proof],
        [{ ...assignment, receiver_sha256: digest("another receiver") }, proof],
      ] as const) ok(!retainOfflineGoalClaim(sql, proposed, supplied), "mismatched holder, epoch, operator, request, agreement or claim cannot bind");
      ok(retainOfflineGoalClaim(sql, assignment, proof) && retainOfflineGoalClaim(sql, assignment, proof) &&
        liveGoalAssignment(sql, assignment), "exact scoped claim is retained once and visible to the owner bridge");
      eq((sql.query("select count(*) n from actions where org_id=? and target=? and kind='goal.worker_claim'").get(org, itemId) as { n: number }).n,
        1, "claim replay preserves the one original bind");
      const merge = Bun.spawn(["bash", join(ROOT, "tests/min/verify-pr.sh"), "--enterprise-merge"], {
        cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 600_000,
        env: { HOME: process.env.HOME ?? T, TMPDIR: T, PATH: process.env.PATH ?? "",
          LOKI_ENTERPRISE_SIMULATION: "1", LOKI_ENTERPRISE_MERGE_ADMISSION: installationInput,
          LOKI_ENTERPRISE_PROGRAM_KEY_FILE: programKeyFile, LOKI_ENTERPRISE_PROGRAM_TRUST_SHA256: programPin,
          LOKI_ENTERPRISE_MERGE_REPORT: mergeReport, LOKI_ENTERPRISE_MERGE_WORK: mergeWork,
          LOKI_ENTERPRISE_WORKER_CLAIM: claimPath, LOKI_ENTERPRISE_WORKER_PUBLIC_KEY: workerReport + ".pub.pem", LOKI_ENTERPRISE_WORKER_TRUST_SHA256: workerPin },
      });
      const [exit, stdout, stderr] = await Promise.all([merge.exited, new Response(merge.stdout).text(), new Response(merge.stderr).text()]);
      const failures = [stdout, stderr].flatMap(stream => stream.split("\n")
        .filter(line => /^\s*(?:FAIL|SKIP)(?:\s|:|$)/.test(line)));
      if (exit !== 0 || failures.length) {
        const failed = await finish("fail", { ...operation, error: "Local merge rehearsal did not complete." });
        eq(failed.status, 200, "record failed worker attempt");
        out.push(...failures);
        throw new Error("The leased worker's merge rehearsal failed.");
      }
      const markers = stdout.split("\n").filter(line => /^ENTERPRISE_MERGE /.test(line));
      const readbacks = stdout.split("\n").filter(line => /^ENTERPRISE_MERGE_READBACK /.test(line));
      eq(markers.length, 1, "one actual merge marker");
      eq(readbacks.length, 1, "one independent merge readback");
      const mergeText = safeText(mergeReport);
      eq(markers[0]!.slice("ENTERPRISE_MERGE ".length), mergeText.trimEnd(), "child marker and artifact match");
      const readback = JSON.parse(readbacks[0]!.slice("ENTERPRISE_MERGE_READBACK ".length)) as { merge_report_sha256: string };
      eq(readback.merge_report_sha256, digest(mergeText), "child readback covers the same merge");
      const result = parseOnce(mergeText, "worker merge report") as {
        program: { item_id: string; trace_id: string; request_sha256: string; head: string; signer_sha256: string; worker_claim_sha256: string;
          integrated_head: string; composite_sha256: string; receiver_sha256: string;
          plan_revision: string; local_start: { watch_id: string; resume_watch_id: string; assignment_sha256: string; hub_plan_sha256: string } };
        program_sha256: string; members: string[];
        receiver: { receiver_sha256: string; head: string };
        schema: string; scope: string; repo: string; change: string; trace_id: string; admission_sha256: string; request_sha256: string;
        intake_queue_item: string; merge_commit: string; merge_count: number; worker_claim_sha256: string; artifact: { archive: string; archive_sha256: string };
      };
      eq([result.schema, result.scope, result.repo, result.change, result.trace_id, result.admission_sha256, result.request_sha256,
        result.intake_queue_item, result.merge_count, result.worker_claim_sha256],
        ["loki.enterprise-merge/1", "private_local_git_rehearsal", repo, admission.change, traceId, claimBody.admission_sha256,
          requestHash, itemId, 1, digest(claimBytes)], "worker produced one exact merge");
      eq(digest(readFileSync(result.artifact.archive)), result.artifact.archive_sha256, "worker's resulting archive agrees with its report");
      const execution = result.program;
      eq([result.receiver.receiver_sha256, result.receiver.head], [admission.receiver_sha256, admission.receiver.head],
        "merge retained the original read-only receiver and its checkpoint");
      eq([execution.item_id, execution.trace_id, execution.request_sha256, execution.worker_claim_sha256, execution.head,
        execution.signer_sha256, result.program_sha256],
        [itemId, traceId, requestHash, digest(claimBytes), result.members[0], programPin, digest(JSON.stringify(execution))],
        "terminal result names this lease's planned, signed and merged work");
      const start = execution.local_start;
      const [engineOutput, extraOutput] = sql.query(
        "select actor,result,detail from actions where org_id=? and target=? and kind='goal.output' limit 2"
      ).all(org, itemId) as { actor: string; result: string; detail: string }[];
      if (!engineOutput || extraOutput) throw new Error("Expected one retained worker output before signing the finish intent.");
      eq([engineOutput.actor, engineOutput.result, execution.receiver_sha256, engineOutput.detail],
        [`service:offline-merge-worker@${org}`, "recorded", admission.receiver_sha256, JSON.stringify({
          assignment_sha256: start.assignment_sha256, watch_id: start.resume_watch_id, claim_sha256: digest(claimBytes),
          plan_revision: execution.plan_revision, hub_plan_sha256: start.hub_plan_sha256, integrated_head: execution.integrated_head,
          composite_sha256: execution.composite_sha256, receiver_sha256: admission.receiver_sha256,
        })], "finish intent pins the retained output for the exact signed paired program");
      const evidence = { merge_sha256: digest(mergeText), artifact_sha256: result.artifact.archive_sha256,
        merge_commit: result.merge_commit, claim_sha256: digest(claimBytes), receiver_sha256: admission.receiver_sha256,
        output_sha256: digest(engineOutput.detail) };
      const completion = { ...operation, result: evidence };
      const consent = offlineProgramConsent(db, itemId, admission.invocation_id, result.program_sha256, { result: JSON.stringify(evidence) });
      eq([consent.watch_id, consent.resume_watch_id, consent.assignment_sha256, consent.hub_plan_sha256, consent.plan_revision],
        [start.watch_id, start.resume_watch_id, start.assignment_sha256, start.hub_plan_sha256, execution.plan_revision],
        "preflight has the original owner decision and both accepted starts");
      const receiptTarget = digest(JSON.stringify(["worker:" + digest(org + ":" + worker.id), operation.operation_id]));
      const writesBeforeRestart = effectCounts(sql, receiptTarget);
      eq(writesBeforeRestart, precommitEffects, "one paired execution before the finish intent");
      // Separate loss control. Output may already exist when a worker vanishes
      // before signing. Expiry must fence the item, even for a different worker.
      let expiredWithoutIntent;
      sql.exec("savepoint lost_worker_without_intent");
      try {
        ok(!existsSync(intentPath), "no signed intent exists in the worker loss control");
        ten.revokeToken(db, { ref: worker.id, orgId: org });
        eq(sql.query("update api_tokens set name=? where org_id=? and id=?").run("offline-original-revoked", org, worker.id).changes, 1,
          "stage a new credential under the same worker label without altering the old lease");
        const other = ten.createToken(db, { orgId: org, name: "offline-merge-worker", role: "worker" });
        const beat = (tok: string) => call(hub, "POST", `/v1/queue/items/${itemId}/heartbeat`, {
          tok, body: { lease_token: token, lease_epoch: epoch, lease_seconds: 3600, stage: "offline goal claim" },
        });
        const [revokedBeat, replacementBeat] = [await beat(worker.token), await beat(other.token)];
        eq([revokedBeat.status, replacementBeat.status, replacementBeat.json.code], [401, 409, "lease_lost"],
          "a replacement with the same name and old handle cannot renew the original epoch");
        eq(sql.query("delete from actions where org_id=? and target=? and kind in ('goal.worker_claim','goal.drive')")
          .run(org, itemId).changes, 3, "simulate missing claim and drive rows while the owner scope and output survive");
        eq(sql.query("update queue_items set lease_expires_at=? where id=? and org_id=? and state='leased' and lease_epoch=?")
          .run("2000-01-01T00:00:00.000Z", itemId, org, epoch).changes, 1, "expire only the original lease");
        const replacement = await call(hub, "POST", "/v1/queue/lease", { tok: other.token,
          body: { ...leaseBody, operation_id: randomUUID() } });
        const unhold = await call(hub, "POST", `/v1/queue/items/${itemId}/unhold`, { tok: OWNER, body: {} });
        const ownerRead = await call(hub, "GET", `/v1/queue/items/${itemId}`, { tok: OWNER });
        const visible = ownerRead.json.item as { state?: string; ending?: string; held_cause?: string; result?: unknown } | undefined;
        eq([ownerRead.status, visible?.state, visible?.ending, visible?.held_cause, visible?.result, ownerRead.json.goal_assignment_progress],
          [200, "queued", "held", "unknown_act", null, undefined], "the owner reads a held unresolved item without a synthetic committed state");
        const held = sql.query("select state,held_cause,lease_epoch,lease_owner,lease_token_sha256,result,finished_at from queue_items where org_id=? and id=?")
          .get(org, itemId) as { state: string; held_cause: string; lease_epoch: number; lease_owner: string;
            lease_token_sha256: string | null; result: string | null; finished_at: string | null };
        eq([held.state, held.lease_owner, held.lease_token_sha256 === null, held.result, held.finished_at, unhold.json.code],
          ["queued", "offline-merge-worker", true, null, null, "reconciliation_required"], "loss preserves the original worker with no active handle or terminal effect");
        expiredWithoutIntent = { held_cause: held.held_cause, lease_epoch: held.lease_epoch,
          replacement_status: replacement.status, replacement_item: replacement.json.item, unhold_status: unhold.status };
        eq(expiredWithoutIntent, expiredFence, "no replacement or generic retry for a lost paired worker");
        ok(!liveGoalAssignment(sql, assignment), "an expired lease can no longer authorize the original drive");
        eq(effectCounts(sql, receiptTarget), { ...precommitEffects, claim: 0, drives: 0 },
          "even with missing history the replacement cannot lease, drive or manufacture completion");
      } finally { sql.exec("rollback to lost_worker_without_intent; release lost_worker_without_intent"); }
      const intent = signDeployRecord({ schema: "loki.enterprise-worker-finish-intent/1", scope: "offline_local_worker",
        admission_sha256: digest(admissionText), worker_signer_sha256: workerPin,
        receipt_target: receiptTarget,
        receipt_digest: digest(JSON.stringify([itemId, "complete", epoch, token, evidence, null])),
        program_sha256: result.program_sha256, consent_sha256: consent.consent_sha256, result: evidence, readback,
        controls: { lease_status: lease.status, dispatch_heartbeat_status: active.status, lease_replay_status: repeat.status, revoked_lease_status: refused.status } }, key);
      if (!intent) throw new Error("The worker's completion intent could not be sealed.");
      saveEvidence(intentPath, intent);
      const intentBytes = safeText(intentPath);
      const intentAck = await withOfflinePairedIntent(sql, itemId,
        { intent: intentBytes, key: publicKey, trustSha256: workerPin, programTrustSha256: programPin, operation_id: operation.operation_id }, () =>
          call(hub, "POST", `/v1/queue/items/${itemId}/heartbeat`, { tok: worker.token,
            body: { lease_token: token, lease_epoch: epoch, lease_seconds: 3600 } }));
      eq([intentAck.status, intentAck.json.intent_sha256], [200, digest(intentBytes)], "the original authenticated worker sealed its finish intent on the Hub");
      const lossBefore = workerReport + ".loss.before.sqlite", lossStore = workerReport + ".loss.sqlite";
      writeFileSync(lossBefore, "", { flag: "wx", mode: 0o600 });
      sql.query("vacuum into ?").run(lossBefore);
      cpSync(lossBefore, lossStore, { force: false, errorOnExist: true });
      for (const snapshot of [lossBefore, lossStore])
        ok((lstatSync(snapshot).mode & 0o777) === 0o600, "preterminal snapshot remains private");
      // Lose only the Hub before the first finish POST. The original worker
      // still holds its credential, lease handle and operation id in memory.
      hub.close(); hub = openWorkerHub(); db = hub.db; sql = db.$client;
      const intentRaw = safeText(intentPath);
      const { assertEnterpriseStart } = await import(join(ROOT, "tests/min/fixtures/enterprise-program.ts"));
      const checkouts = readdirSync(mergeWork).filter(name => /^enterprise-group-[A-Za-z0-9]{6}$/.test(name));
      eq(checkouts.length, 1, "exactly one original paired program checkout");
      const primary = join(mergeWork, checkouts[0]!);
      ok(realpathSync(primary) === primary && lstatSync(join(primary, ".git")).isDirectory(), "original local primary checkout");
      const reopenPending = (raw: string) => {
        const { intent: pending } = openIntent(raw);
        if (safeText(installationInput) !== admissionText || pending.receipt_target !== receiptTarget ||
            pending.receipt_digest !== digest(JSON.stringify([itemId, "complete", epoch, token, pending.result, null])) ||
            JSON.stringify(pending.result) !== JSON.stringify(completion.result) || raw !== intentRaw ||
            liveGoalAssignment(sql, assignment)?.assignment_sha256 !== start.assignment_sha256 ||
            !retainedGoalCheckouts(sql, assignment, primary, { GH_HOST: admission.host }))
          throw new Error("The original paired finish is no longer authorized.");
        const reopened = offlineProgramConsent(db, itemId, admission.invocation_id, pending.program_sha256, { result: JSON.stringify(pending.result) });
        eq([reopened.consent_sha256, reopened.output_sha256], [pending.consent_sha256, pending.result.output_sha256],
          "the restarted Hub validates the same operator, owner, receiver and worker output");
        return { ...operation, result: pending.result };
      };
      let invalidIntentRefused = false;
      try { reopenPending(JSON.stringify({ ...intent, receipt_digest: digest("changed finish") })); } catch { invalidIntentRefused = true; }
      ok(invalidIntentRefused, "an altered finish intent cannot cross a Hub restart");
      assertEnterpriseStart(mergeWork, admission, evidence.claim_sha256, primary);
      ok(retainOfflineGoalClaim(sql, assignment, proof), "the original signed worker claim survived Hub restart");
      const pendingCompletion = reopenPending(intentRaw);
      const writesAfterRestart = effectCounts(sql, receiptTarget);
      eq([finishAttempts, writesAfterRestart], [0, precommitEffects], "Hub restart has no additional lease, drive, output or finish");
      let beforeCommitRefused = false;
      try { reopenTerminal(intentRaw); } catch { beforeCommitRefused = true; }
      ok(beforeCommitRefused, "a signed intent alone is not a committed completion");
      // A distinct rejected operation exercises the precondition before the
      // only nominal finish attempt. Restore only the manipulated fixture row.
      const absentOperation = randomUUID();
      const absentReceipt = digest(JSON.stringify(["worker:" + digest(org + ":" + worker.id), absentOperation]));
      let missingOutputFinishStatus: number;
      sql.exec("savepoint missing_output_before_finish");
      try {
        eq(sql.query("delete from actions where org_id=? and target=? and kind='goal.output'").run(org, itemId).changes,
          1, "remove exactly the intended worker output");
        const refused = await call(hub, "POST", `/v1/queue/items/${itemId}/complete`, {
          tok: worker.token, body: { ...completion, operation_id: absentOperation },
        });
        missingOutputFinishStatus = refused.status;
        eq([refused.status, refused.json.code], [409, "goal_output_unconfirmed"], "missing output cannot create completion");
        eq(sql.query("select state,result,finished_at from queue_items where org_id=? and id=?").get(org, itemId),
          { state: "leased", result: null, finished_at: null }, "denied finish preserves the lease and leaves no result");
        const counts = effectCounts(sql, absentReceipt);
        eq([counts.outputs, counts.completions, counts.finish_receipts], [0, 0, 0], "denied finish did not record any terminal effect");
      } finally { sql.exec("rollback to missing_output_before_finish; release missing_output_before_finish"); }
      // Only the original in-process worker may present the signed intent.
      // Its HTTP body contains no verifier, key or checkout path.
      const pin = { org, item: itemId, lease_epoch: epoch, assignment_sha256: start.assignment_sha256, intent: intentRaw,
        receiver_sha256: admission.receiver_sha256, receipt_target: receiptTarget,
        receipt_digest: digest(JSON.stringify([itemId, "complete", epoch, token, evidence, null])), result: JSON.stringify(evidence) };
      const guarded = (observe: () => void, post: () => ReturnType<typeof call>) =>
        withOfflinePairedFinish(sql, pin, () => {
          observe();
          const restored = reopenPending(safeText(intentPath));
          return JSON.stringify(restored) === JSON.stringify(pendingCompletion);
        }, post);
      const probe = async (fault: "missing" | "missing_seal" | "changed_intent" | "replaced_receiver") => {
        const send = () => call(hub, "POST", `/v1/queue/items/${itemId}/complete`, { tok: worker.token, body: pendingCompletion });
        const state = () => digest(JSON.stringify(sql.query("select * from queue_items where id=? and org_id=?").get(itemId, org)));
        const before = state();
        const receiver = join(mergeWork, "receiver-checkout"), original = receiver + ".original-" + randomUUID();
        const saved = intentPath + ".original-" + randomUUID();
        const moved: string[] = [];
        let replaced = false, changed = false, attempts = 0;
        sql.exec("savepoint paired_guard_refusal");
        try {
          if (fault === "missing_seal") {
            eq(sql.query("delete from actions where org_id=? and target=? and kind='goal.finish_intent'").run(org, itemId).changes,
              1, "remove the original authenticated seal while retaining the exact signed intent file");
          } else if (fault === "changed_intent") {
            renameSync(intentPath, saved);
            changed = true;
            writeFileSync(intentPath, JSON.stringify({ ...intent, receipt_digest: digest("unapproved finish") }) + "\n",
              { flag: "wx", mode: 0o600 });
          } else if (fault === "replaced_receiver") {
            // Same path, Git metadata, origin, checkout bytes and commit.
            // Only the physical checkout directory is different.
            ok(realpathSync(receiver) === receiver && lstatSync(receiver).isDirectory(), "original synthetic receiver");
            renameSync(receiver, original);
            replaced = true;
            mkdirSync(receiver, { mode: 0o700 });
            for (const entry of readdirSync(original)) {
              renameSync(join(original, entry), join(receiver, entry));
              moved.push(entry);
            }
            ok(!retainedGoalCheckouts(sql, assignment, primary, { GH_HOST: admission.host }), "replacement receiver identity withheld");
          }
          const presented = safeText(intentPath);
          const denied = fault === "missing" ? await send() : await guarded(() => { attempts++; }, send);
          eq([denied.status, denied.json.code, attempts], [409, "goal_output_unconfirmed", fault === "missing" || fault === "missing_seal" ? 0 : 1],
            fault + " rejected at the paired finish barrier");
          eq([state(), effectCounts(sql, receiptTarget), finishAttempts], [before, precommitEffects, 0],
            "rejected " + fault + " made no lease, drive, output, finish or terminal change before rollback");
          ok(!existsSync(controlsPath) && !existsSync(workerReport) && safeText(intentPath) === presented && safeText(installationInput) === admissionText &&
            safeText(claimPath) === claimBytes && safeText(mergeReport) === mergeText &&
            digest(readFileSync(result.artifact.archive)) === evidence.artifact_sha256,
            "rejected " + fault + " wrote no outside completion or changed artifact");
          return denied.status;
        } finally {
          sql.exec("rollback to paired_guard_refusal; release paired_guard_refusal");
          if (changed) renameSync(saved, intentPath);
          if (replaced) {
            for (const entry of moved) renameSync(join(receiver, entry), join(original, entry));
            if (existsSync(receiver)) rmdirSync(receiver);
            renameSync(original, receiver);
          }
        }
      };
      const missing_status = await probe("missing");
      const missing_seal_status = await probe("missing_seal");
      const changed_intent_status = await probe("changed_intent");
      const replaced_receiver_status = await probe("replaced_receiver");
      const pendingDetached = detachPending();
      eq(pendingDetached, { state: "reconcile", item_id: itemId }, "independent owner view cannot convert an unfinished intent into a commit");
      eq([effectCounts(sql, receiptTarget), finishAttempts], [precommitEffects, 0], "pending detached readback made no queue progress");
      let preflight_calls = 0;
      const complete = await guarded(() => { preflight_calls++; }, () => finish("complete", pendingCompletion));
      const server_guard = { missing_status, missing_seal_status, changed_intent_status, replaced_receiver_status, preflight_calls };
      eq(server_guard, expectedGuard, "one authorized in-transaction preflight after isolated refusals");
      const pairedPrecommit = { hub_reopened: true, original_worker: true, intent_sha256: digest(intentRaw),
        invalid_intent_refused: invalidIntentRefused, server_guard, expired_without_intent: expiredWithoutIntent, ...firstLeaseFences,
        writes_before: writesBeforeRestart, writes_after: writesAfterRestart };
      // Deliberately withhold the response from reconciliation. The readback
      // precedes the separate, explicit replay and revoked-credential checks.
      const opened = reopenTerminal(intentRaw);
      eq(finishAttempts, 1, "lost reply readback used the retained result before a second nominal finish");
      eq(readFinishControls(opened), null, "a committed result without durable HTTP controls cannot claim observed statuses");
      const lostFinish = { ...terminalPin(opened), finish_attempts_before_readback: finishAttempts };
      const viewer = ten.createToken(db, { orgId: org, userId: admission.actor, name: `offline-progress-${randomUUID().slice(0, 8)}`,
        scopes: ["runs:read"], expiresMs: 15 * 60_000 });
      const itemPath = `/v1/queue/items/${encodeURIComponent(itemId)}`;
      const readQueue = (tok: string) => call(hub, "GET", itemPath, { tok });
      const writesBefore = effectCounts(sql, opened.intent.receipt_target);
      eq(writesBefore, originalEffects, "one lease, one planning drive, one execution and one completion");
      let writesAfter: ReturnType<typeof effectCounts>;
      let missingReadback: string | undefined, missingReplay: number | undefined, changedHeadReplay: number | undefined;
      try {
        const reopened = openWorkerHub();
        try {
          const restored = reopenTerminal(safeText(intentPath), reopened.db);
          eq([restored.paired, terminalPin(restored)], [opened.paired, terminalPin(opened)], "separate Hub reopens the exact paired result from disk");
          const fromOwner = await call(reopened, "GET", itemPath, { tok: OWNER });
          const fromOperator = await call(reopened, "GET", itemPath, { tok: viewer.token });
          for (const from of [fromOwner, fromOperator]) {
            const item = from.json.item as Record<string, unknown>;
            eq([from.status, item.id, item.repo, item.ref, item.trace_id, item.result], [200, itemId, repo, admission.change, traceId, evidence],
              "owner and original operator reopen exactly the committed queue item");
            eq(from.json.goal_assignment_progress, {
              lease_epoch: epoch, worker_claim_sha256: evidence.claim_sha256, phase: "committed", updated_at: opened.finishedAt,
              start_watch: opened.consent.watch_id, resume_watch: opened.consent.resume_watch_id, plan_revision: opened.consent.plan_revision,
              hub_plan_sha256: opened.consent.hub_plan_sha256, result_sha256: digest(opened.resultText),
            }, "ordinary queue GET corroborates exactly the committed worker trace");
          }
          writesAfter = effectCounts(reopened.db.$client, restored.intent.receipt_target);
          eq(writesAfter, writesBefore, "reopen performed no lease, drive, output or finish");
        } finally { reopened.close(); }
        for (const damaged of ["missing completion", "stale output", "missing output", "changed integrated head"]) {
          sql.exec("savepoint damaged_terminal_readback");
          try {
            const changed = damaged === "missing completion"
              ? sql.query("delete from actions where org_id=? and target=? and kind='queue.complete'").run(org, itemId)
              : damaged === "missing output"
                ? sql.query("delete from actions where org_id=? and target=? and kind='goal.output'").run(org, itemId)
                : damaged === "changed integrated head"
                  ? sql.query("update actions set detail=json_set(detail,'$.integrated_head',?) where org_id=? and target=? and kind='goal.output'")
                    .run((opened.paired.integrated_head[0] === "a" ? "b" : "a") + opened.paired.integrated_head.slice(1), org, itemId)
                : sql.query("update actions set detail=json_set(detail,'$.watch_id',?) where org_id=? and target=? and kind='goal.output'")
                .run("rq-20260101000000-00000001", org, itemId);
            eq(changed.changes, 1, "changed one retained fixture action");
            const held = await readQueue(viewer.token);
            const p = held.json.goal_assignment_progress as { phase?: string; result_sha256?: string } | undefined;
            eq([held.status, p?.phase, p?.result_sha256], [200, "reconcile", undefined], `${damaged} cannot expose a committed result`);
            const denied = await call(hub, "POST", `/v1/queue/items/${itemId}/complete`, { tok: worker.token, body: completion });
            eq(denied.status, 409, `${damaged} blocks exact receipt replay`);
            eq(effectCounts(sql, opened.intent.receipt_target), {
              ...writesBefore, outputs: damaged === "missing output" ? 0 : 1, completions: damaged === "missing completion" ? 0 : 1,
            }, "damaged readbacks did not add terminal effects");
            if (damaged === "missing output") {
              missingReadback = p?.phase;
              let blocked = false;
              try { reopenTerminal(intentRaw); } catch { blocked = true; }
              ok(blocked, "terminal row and receipt cannot replace the paired worker output");
              missingReplay = denied.status;
            }
            if (damaged === "changed integrated head") {
              let deniedLearning = false;
              try { offlineProgramConsent(db, itemId, admission.invocation_id, result.program_sha256); } catch { deniedLearning = true; }
              ok(deniedLearning, "a substituted valid commit ID cannot inherit the worker's signed terminal output");
              changedHeadReplay = denied.status;
            }
          } finally { sql.exec("rollback to damaged_terminal_readback; release damaged_terminal_readback"); }
        }
      } finally { ten.revokeToken(db, { ref: viewer.id, orgId: org }); }
      const pairedLostFinish = { reopened: true, ...opened.paired,
        missing_output_finish_status: missingOutputFinishStatus, missing_output_terminal_readback: missingReadback,
        missing_output_replay_status: missingReplay, changed_head_replay_status: changedHeadReplay,
        writes_before: writesBefore, writes_after: writesAfter };
      eq(finishAttempts, 1, "ordinary scoped readbacks made no finish attempt");
      let editedIntentRefused = false;
      try { reopenTerminal(JSON.stringify({ ...intent, receipt_digest: digest("changed finish") })); } catch { editedIntentRefused = true; }
      ok(editedIntentRefused, "an edited intent cannot claim the completed result");
      const replay = await finish("complete", completion);
      eq(preflight_calls, 1, "committed replay never consumes a second paired permit");
      const noWork = await call(hub, "POST", "/v1/queue/lease", { tok: worker.token, body: { ...leaseBody, operation_id: randomUUID() } });
      const { actorStore } = await import(join(CP, "server/actor.ts"));
      const { recordAction } = await import(join(CP, "server/audit.ts"));
      const retiredAt = new Date();
      actorStore.run({ kind: "owner", label: "owner" }, () => sql.transaction(() => {
        const retained = sql.query("select lease_actor,lease_owner from queue_items where id=? and org_id=? and state='done' and lease_epoch=1").get(itemId, org);
        eq(retained, { lease_actor: "worker:" + digest(org + ":" + worker.id), lease_owner: worker.name }, "retire only the original worker identity");
        eq(ten.revokeToken(db, { ref: worker.id, orgId: org, at: retiredAt }), worker.id, "original credential revoked");
        recordAction(sql, { ts: retiredAt.toISOString(), org, target: itemId, kind: "goal.worker_retired", result: "revoked",
          detail: JSON.stringify({ worker: worker.name, lease_epoch: epoch }) });
      }).immediate());
      liveWorkerId = null;
      const revoked = await finish("complete", completion);
      eq([complete.status, replay.status, replay.json.replayed, noWork.status, noWork.json.item, revoked.status],
        [200, 200, true, 200, null, 401], "completion replay and withdrawal leave one terminal dispatch");
      const itemResponse = complete.json.item as { id?: unknown; state?: unknown; result?: unknown; finished_at?: unknown } | undefined;
      eq([itemResponse?.id, itemResponse?.state, itemResponse?.result, itemResponse?.finished_at],
        [itemId, "done", evidence, opened.finishedAt], "the original response matches the independently retained terminal result");
      eq(replay.json.item, complete.json.item, "the exact replay returns the original item");
      const retainedControls = signDeployRecord({ schema: "loki.enterprise-worker-controls/1", scope: "offline_local_worker",
        intent_sha256: opened.intentSha256, worker_signer_sha256: workerPin, item_id: itemId, lease_epoch: epoch, ...terminalPin(opened),
        finish: { status: complete.status, item_id: itemResponse?.id, state: itemResponse?.state,
          result_sha256: digest(JSON.stringify(itemResponse?.result)), response_sha256: digest(complete.text) },
        replay: { status: replay.status, replayed: replay.json.replayed, response_sha256: digest(replay.text) },
        no_work: { status: noWork.status, item: noWork.json.item, response_sha256: digest(noWork.text) },
        revoked: { status: revoked.status, response_sha256: digest(revoked.text) }, lost_finish_readback: lostFinish,
        paired_precommit: pairedPrecommit, paired_lost_finish: pairedLostFinish, detached_pending: pendingDetached }, key);
      if (!retainedControls) throw new Error("The original worker HTTP observations could not be sealed.");
      saveEvidence(controlsPath, retainedControls);
      emitTerminal(reopenTerminal(intentRaw));
    } finally {
      if (liveWorkerId) ten.revokeToken(hub.db, { ref: liveWorkerId });
      hub.close();
    }
  });
  process.stdout.write = realOut;
  for (const line of out) realOut(line + "\n");
  process.exit(out.some(line => line.startsWith("FAIL ")) ? 1 : 0);
}
if (offlineLearningReport) {
  await leg("linked signed rehearsal is visible only through its scoped Hub observation", async () => {
    const mergeInput = process.env.LOKI_ENTERPRISE_MERGE_INPUT, recheck = process.env.LOKI_ENTERPRISE_RECHECK_REPORT;
    const keyInput = process.env.LOKI_ENTERPRISE_LEARNING_PUBLIC_KEY, keyPin = process.env.LOKI_ENTERPRISE_TRUST_SHA256;
    if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !installationInput || !mergeInput || !recheck || !keyInput || !keyPin || !workerReport)
      throw new Error("linked learning requires all local evidence and an independently pinned public key");
    const { createHash, createPublicKey } = await import("node:crypto");
    const { parseOnce, signedRecordProblem } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
    const { enableOfflineLearning, attachOfflineLearning, offlineProgramConsent } = await import(join(CP, "server/routes/improve.ts"));
    const digest = (data: string): string => createHash("sha256").update(data).digest("hex");
    const text = (path: string): string => {
      const st = lstatSync(path);
      if (!st.isFile() || st.nlink !== 1 || st.size > 2_000_000) throw new Error("Unexpected offline evidence file.");
      return readFileSync(path, "utf8");
    };
    const admissionText = text(installationInput), link = parseOnce(admissionText, "offline intake") as Record<string, unknown>;
    const merge = parseOnce(text(mergeInput), "offline merge") as Record<string, unknown>;
    const review = parseOnce(text(recheck), "offline outcome review") as Record<string, unknown>;
    const publicPem = text(keyInput);
    eq([digest(publicPem), review.machine_public_key_sha256], [keyPin, keyPin], "independently pinned journal key");
    eq([link.schema, link.scope, review.schema, review.scope], ["loki.enterprise-installation-link/1", "linked_local_onboarding_intake",
      "loki.linked-learning-review/1", "offline_simulation"], "separate offline evidence schemas");
    eq([merge.admission_sha256, merge.repo, merge.change, merge.intake_queue_item, merge.expectation_sha256],
      [digest(admissionText), link.repo, link.change, link.queue_item_id, link.expectation_sha256], "merge reuses exact scoped intake");
    const claimed = review.learning_credit as Record<string, unknown>;
    const { signature: _signature, evidence_sha256, ...body } = claimed;
    const details = { change: review.change, order_ref: review.order_ref, boundary_sha256: review.boundary_sha256,
      retained_failure: review.retained_failure, measurement: review.measurement, broker: review.broker, credit: review.credit };
    eq([review.change, review.evidence_sha256, digest(JSON.stringify({ body, details }))], [link.change, evidence_sha256, evidence_sha256],
      "signed credit commits to the separately reviewed evidence");
    eq([claimed.measurement_sha256, claimed.retained_failure_sha256, claimed.broker_sha256],
      [(details.measurement as { sha256: string }).sha256, (details.retained_failure as { sha256: string }).sha256, digest(JSON.stringify(details.broker))],
      "exact measurement, retained failure and broker digests");
    for (const field of ["invocation_id", "trace_id", "request_sha256", "expectation_sha256", "host", "org", "repo", "actor", "installation_id", "repository_id"] as const)
      eq(claimed[field], link[field], `credit preserves ${field}`);
    eq(claimed.item_id, link.queue_item_id, "credit preserves queue item");
    const recovery = claimed.recovery as Record<string, string>;
    const orderRef = digest(JSON.stringify([link.invocation_id, link.request_sha256, "A"]));
    eq([recovery.project, recovery.actor, recovery.order_ref, recovery.move, recovery.release_sha256,
      recovery.boundary_sha256, recovery.miss, details.order_ref],
      [link.project, (link.approval as { actor: string }).actor, orderRef, "offline-order-" + orderRef.slice(0, 24),
        (merge.artifact as { archive_sha256: string }).archive_sha256, details.boundary_sha256,
        (details.retained_failure as { record: string }).record, orderRef], "recovery belongs to the original order, release and admin");
    const org = String(link.org), repo = String(link.repo), actor = String(link.actor), item = String(link.queue_item_id);
    const dir = join(T, "linked-installation"), dbPath = join(dir, "control.db"), dbFile = lstatSync(dbPath);
    ok(dbFile.isFile() && dbFile.nlink === 1, "original fixture database");
    const uiDir = process.env.LOKI_UI_DIST;
    if (offlineLearningUiReport) {
      if (!uiDir || !existsSync(join(uiDir, "index.html")))
        throw new Error("Linked Learning browser readback needs the built Hub via LOKI_UI_DIST.");
      eq([link.host, repo, link.change], ["github.enterprise.test", "enterprise-01/repo-001", "enterprise-01/repo-001#8"],
        "browser readback stays on the linked #8 intake");
    }
    const hub = createApp({ uiDir: offlineLearningUiReport ? uiDir : undefined, dbPath, repoDir: join(dir, "repo"), token: OWNER, tenancy: true, loopbackOnly: true,
      answerDir: join(dir, "answers"), queue: true,
      ghImpl: offlineLearningUiReport ? async () => ({ code: 1, stdout: "", stderr: "" }) : undefined });
    try {
      const { db } = hub, sql = db.$client;
      const pem = text(workerReport + ".pub.pem"), pin = process.env.LOKI_ENTERPRISE_WORKER_TRUST_SHA256;
      eq(digest(pem), pin, "worker public key independently pinned");
      const workerKey = createPublicKey(pem);
      const worker = parseOnce(text(workerReport), "worker completion") as Record<string, unknown>;
      eq(signedRecordProblem(worker, "worker completion", workerKey), null, "worker report signature holds");
      eq([worker.schema, worker.state, worker.dispatches, worker.item_id, worker.trace_id, worker.request_sha256, worker.admission_sha256,
        worker.merge_sha256, worker.org, worker.repo, worker.claim_sha256, digest(text(workerReport + ".claim.json")), worker.artifact_sha256],
        ["loki.enterprise-worker/1", "done", 1, item, link.trace_id, link.request_sha256, digest(admissionText), digest(text(mergeInput)), org, repo,
          merge.worker_claim_sha256, merge.worker_claim_sha256, recovery.release_sha256],
        "worker report identifies this exact terminal operation and recovered release");
      const workerProof = JSON.stringify(worker.completion_proof);
      const completion = worker.completion_proof as { program_sha256: string; consent_sha256: string };
      const retainedConsent = () => offlineProgramConsent(db, item, String(link.invocation_id), completion.program_sha256);
      const consent = retainedConsent();
      eq([completion.program_sha256, worker.program_sha256, completion.consent_sha256, worker.output_sha256],
        [merge.program_sha256, digest(JSON.stringify(merge.program)), consent.consent_sha256, consent.output_sha256],
        "owner consent and worker output belong to the signed merged program");
      enableOfflineLearning(db, createPublicKey(publicPem), workerKey);
      // A retried learning leg reopens this same store. Avoid reusing an
      // earlier run's credential or colliding with its retained token name.
      const tokenSuffix = randomUUID().slice(0, 8), expiresMs = 15 * 60_000;
      const intended = ten.createToken(db, { orgId: org, userId: actor, name: `offline-readback-${tokenSuffix}`, expiresMs });
      const foreignUser = matrixPerson(73, true).userId, revokedUser = matrixPerson(72, true).userId;
      const foreignOrg = matrixOrgs()[1]!.id;
      ok(foreignOrg !== org && [ [foreignOrg, foreignUser], [org, revokedUser] ].every(([tenant, user]) =>
        sql.query("select 1 from memberships where org_id = ? and user_id = ? and role = 'viewer'").get(tenant, user)),
        "learning controls use existing matrix viewers");
      const outsider = ten.createToken(db, { orgId: foreignOrg, userId: foreignUser, name: `offline-isolation-${tokenSuffix}`, expiresMs });
      const revokedToken = ten.createToken(db, { orgId: org, userId: revokedUser, name: `offline-revocation-${tokenSuffix}`, expiresMs });
      ten.revokeToken(db, { ref: revokedToken.id });
      const path = `/v1/learning/rehearsals?repo=${encodeURIComponent(repo)}&item=${encodeURIComponent(item)}`;
      const { signature: _sig, ...expected } = claimed;
      const pending = await call(hub, "GET", path, { tok: intended.token });
      const replay = pending.json.state === "observed";
      eq([pending.status, pending.json.state, pending.json.observations], replay ? [200, "observed", [expected]] : [200, "pending", []],
        "readback is pending or already shows the exact credit after an interrupted reply");
      const [empty, duplicate] = await Promise.all([
        call(hub, "GET", path.replace(/&item=.*/, "&item="), { tok: intended.token }),
        call(hub, "GET", path + "&item=" + encodeURIComponent(item), { tok: intended.token }),
      ]);
      eq([empty.status, duplicate.status], [400, 400], "empty or duplicate item never falls back to repository readback");
      const edited = JSON.stringify({ ...claimed, evidence_sha256: digest("edited") });
      let editedRefused = false;
      try { attachOfflineLearning(db, edited, workerProof); } catch { editedRefused = true; }
      ok(editedRefused, "edited credit cannot certify the request");
      const proofRows = () => sql.query("select kind, result from actions where org_id = ? and target = ? and actor = 'service:offline-rehearsal' and kind in ('learning.offline_rehearsal', 'learning.offline_recovery', 'learning.offline_worker') order by kind")
        .all(org, item);
      if (!replay) eq(proofRows(), [], "failed attachment leaves no worker or credit rows behind");
      const signed = JSON.stringify(claimed);
      attachOfflineLearning(db, signed, workerProof);
      attachOfflineLearning(db, signed, workerProof);
      attachOfflineLearning(db, signed);
      eq(proofRows(), ["learning.offline_recovery", "learning.offline_rehearsal", "learning.offline_worker"]
        .map(kind => ({ kind, result: "observed" })), "exact retries retain one complete proof");
      sql.exec("savepoint orphan_worker");
      try {
        sql.query("delete from actions where org_id = ? and target = ? and actor = 'service:offline-rehearsal' and kind in ('learning.offline_rehearsal', 'learning.offline_recovery')")
          .run(org, item);
        const incomplete = await call(hub, "GET", path, { tok: intended.token });
        eq([incomplete.status, incomplete.json.state, incomplete.json.observations], [200, "held", []], "orphan worker receipt cannot appear pending or observed");
      } finally { sql.exec("rollback to orphan_worker; release orphan_worker"); }
      sql.exec("savepoint changed_deployment");
      try {
        const changed = sql.query("update queue_items set result = json_set(result, '$.artifact_sha256', ?) where id = ? and org_id = ? and repo = ?")
          .run(digest("unrelated deployment"), item, org, repo);
        eq(changed.changes, 1, "changed only the selected fixture deployment");
        const hidden = await call(hub, "GET", path, { tok: intended.token });
        eq([hidden.status, hidden.json.state, hidden.json.observations], [200, "held", []], "a different terminal deployment cannot inherit the observation");
      } finally { sql.exec("rollback to changed_deployment; release changed_deployment"); }
      const controls = () => sql.query(`select id,ts,actor,kind,target,org_id,result,detail from actions where org_id=? and
        ((kind='goal.plan' and result='ok' and json_extract(detail,'$.item')=?) or (kind='goal.drive' and target=?)) order by id`)
        .all(org, item, item) as { id: number; kind: string }[];
      const original = controls();
      eq(original.map(row => row.kind), ["goal.drive", "goal.plan", "goal.drive"], "the owner decided between planning and building");
      for (const missing of [true, false]) {
        const reason = missing ? "missing owner approval" : "changed worker drive";
        sql.exec("savepoint disputed_consent");
        try {
          const altered = missing
            ? sql.query("delete from actions where id=? and org_id=? and kind='goal.plan'").run(original[1]!.id, org)
            : sql.query("update actions set detail=json_set(detail,'$.watch_id',?) where id=? and org_id=? and kind='goal.drive'")
              .run(consent.watch_id, original[2]!.id, org);
          eq(altered.changes, 1, reason + " changes one record");
          let refused = false;
          try { attachOfflineLearning(db, signed, workerProof); } catch { refused = true; }
          ok(refused, reason + " prevents reattachment");
          const hidden = await call(hub, "GET", path, { tok: intended.token });
          eq([hidden.status, hidden.json.state, hidden.json.observations], [200, "held", []], reason + " hides the signed observation");
        } finally { sql.exec("rollback to disputed_consent; release disputed_consent"); }
        eq(controls(), original, "rollback restored the original owner and worker records");
        eq(retainedConsent(), consent, "the same signed chain is available again");
      }
      // An intact signed credit must still lose its standing without the exact
      // authority. Roll back only this fixture's temporary audit change.
      sql.exec("savepoint missing_recovery_authority");
      try {
        const absent = sql.query("update actions set result = 'unavailable' where org_id = ? and target = ? and kind = 'ship.recovery.approve' and result = 'ok' and 'hub-recovery-' || id = ?")
          .run(org, item, recovery.authority_id);
        eq(absent.changes, 1, "exactly one retained Hub authorization");
        const hidden = await call(hub, "GET", path, { tok: intended.token });
        eq([hidden.status, hidden.json.state, hidden.json.observations], [200, "held", []], "missing authority hides the signed observation");
      } finally { sql.exec("rollback to missing_recovery_authority; release missing_recovery_authority"); }
      const [got, denied, revoked, ownerWrite] = await Promise.all([
        call(hub, "GET", path, { tok: intended.token }),
        call(hub, "GET", path, { tok: outsider.token }),
        call(hub, "GET", path, { tok: revokedToken.token }),
        call(hub, "POST", path, { tok: OWNER, body: claimed }),
      ]);
      eq([got.status, got.json.state, denied.status, revoked.status], [200, "observed", 404, 401], "scoped readback, foreign denial and revoked denial");
      ok(ownerWrite.status >= 400, "owner cannot self-certify through HTTP");
      eq(got.json.observations, [expected], "returned observation is exact and contains no signature or private path");
      const itemState = sql.query("select state, attempts from queue_items where id = ?").get(item) as { state: string; attempts: number };
      eq([itemState.state, itemState.attempts], ["done", 0], "learning cannot mutate completed work");
      const evidence = { schema: "loki.enterprise-learning/1", scope: "offline_simulation", host: link.host, org, repo, actor, item_id: item,
        invocation_id: link.invocation_id, trace_id: link.trace_id, request_sha256: link.request_sha256,
        expectation_sha256: link.expectation_sha256, credit_sha256: digest(signed), evidence_sha256, recovery,
        consent_evidence: { program_sha256: completion.program_sha256, consent_sha256: completion.consent_sha256,
          missing_plan_held: true, changed_drive_held: true, restored: true },
        recovery_evidence: { authority_rechecked: true, absent_authority_held: true },
        attachment_before: replay ? "observed_exact" : "pending",
        checks: { pending: pending.status, authorized: got.status, wrong_tenant: denied.status, revoked: revoked.status,
          owner_write_refused: ownerWrite.status, edited_credit_refused: editedRefused } };
      if (offlineLearningUiReport) {
        const executablePath = [process.env.LOKI_UI_BROWSER, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(p => p && existsSync(p));
        if (!executablePath) throw new Error("Linked Learning browser readback needs Chromium via LOKI_UI_BROWSER.");
        const { chromium } = await import(join(ROOT, "packages/control-plane/node_modules/playwright-core/index.mjs"));
        const browser = await chromium.launch({ executablePath, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"] });
        try {
          const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
            fetch: (request, peer) => hub.app.fetch(request, { requestIP: peer.requestIP.bind(peer) }) });
          try {
            const origin = `http://127.0.0.1:${server.port}`;
            const pageUrl = (id: string) => `${origin}/#repo/${encodeURIComponent(repo)}/knowledge?item=${encodeURIComponent(id)}`;
            const open = async (token: string) => {
              const context = await browser.newContext({ serviceWorkers: "block" });
              await context.addInitScript(value => localStorage.setItem("loki-control-token", value), token);
              await context.route("**/*", route => {
                const request = route.request();
                return new URL(request.url()).origin === origin && ["GET", "HEAD"].includes(request.method())
                  ? route.continue() : route.abort();
              });
              const page = await context.newPage();
              page.setDefaultTimeout(10_000);
              return page;
            };
            const findProof = (page: Awaited<ReturnType<typeof open>>) => page.getByRole("region", { name: "Offline rehearsal" });
            const authorizedPage = await open(intended.token);
            const [response] = await Promise.all([
              authorizedPage.waitForResponse(r => r.url() === origin + path),
              authorizedPage.goto(pageUrl(item)),
            ]);
            eq(response.status(), 200, "browser received the exact scoped observation");
            eq(await response.json(), got.json, "browser used the authorized Hub response");
            const proof = findProof(authorizedPage);
            await proof.getByText("Simulated order recovery", { exact: true }).waitFor();
            await proof.getByText("The observer found 1 order error. Promotion was held.", { exact: true }).waitFor();
            await proof.getByText(`Hub authenticated ${recovery.actor} and recorded approval for this repair.`, { exact: true }).waitFor();
            await proof.getByText("The local payment adapter applied the repair and read back the corrected amount.", { exact: true }).waitFor();
            await proof.getByText("The independent observer found 0 order errors in a fresh 1-second window.", { exact: true }).waitFor();
            await proof.getByText("This simulation grants no permission to promote a release.", { exact: true }).waitFor();
            await proof.getByText("Recovery records", { exact: true }).click();
            const originalIds = [item, claimed.invocation_id, claimed.trace_id, evidence_sha256,
              claimed.retained_failure_sha256, claimed.measurement_sha256, ...Object.values(recovery)].map(String);
            for (const id of originalIds) await proof.getByText(id, { exact: true }).waitFor();

            const otherItem = item.replace(/[a-f0-9]$/, digit => digit === "0" ? "1" : "0");
            const otherPath = `/v1/learning/rehearsals?repo=${encodeURIComponent(repo)}&item=${encodeURIComponent(otherItem)}`;
            let release = () => {};
            const held = new Promise<void>(resolve => { release = resolve; });
            await authorizedPage.route(url => url.href === origin + otherPath, async route => { await held; await route.continue(); });
            try {
              await Promise.all([
                authorizedPage.waitForRequest(origin + otherPath),
                authorizedPage.evaluate(url => { location.hash = new URL(url).hash; }, pageUrl(otherItem)),
              ]);
              await proof.waitFor({ state: "hidden" });
              const otherResponse = authorizedPage.waitForResponse(origin + otherPath);
              release();
              eq((await otherResponse).status(), 404, "other queue item does not inherit evidence");
              await proof.waitFor({ state: "hidden" });
            } finally { release(); }

            const foreignPage = await open(outsider.token);
            let foreignLearningRequested = false;
            foreignPage.on("request", request => {
              if (request.url() === origin + path) foreignLearningRequested = true;
            });
            const workProbe = `/v1/work?${new URLSearchParams({ repo, limit: "1" })}`;
            const [foreignResponse] = await Promise.all([
              foreignPage.waitForResponse(r => r.url() === origin + workProbe),
              foreignPage.goto(pageUrl(item)),
            ]);
            eq([foreignResponse.status(), (await foreignResponse.json()).code], [404, "repo_unknown"],
              "the browser's scoped repository guard refuses the foreign tenant");
            await foreignPage.getByText("There is no repository with this name that you can see.", { exact: true }).waitFor();
            await findProof(foreignPage).waitFor({ state: "hidden" });
            eq(foreignLearningRequested, false, "the refused route never requests the signed observation");
            for (const id of originalIds)
              eq(await foreignPage.getByText(id, { exact: true }).count(), 0, "foreign browser must not retain an evidence identifier");
            const revokedPage = await open(revokedToken.token);
            const [revokedResponse] = await Promise.all([
              revokedPage.waitForResponse(r => r.url().startsWith(origin + "/v1/") && r.status() === 401),
              revokedPage.goto(pageUrl(item)),
            ]);
            eq(revokedResponse.status(), 401, "revoked browser rejected by Hub");
            await findProof(revokedPage).waitFor({ state: "hidden" });

            const uiEvidence = { schema: "loki.enterprise-learning-ui/1", scope: "offline_simulation",
              org, repo, change: link.change, item_id: item, invocation_id: claimed.invocation_id, trace_id: claimed.trace_id,
              evidence_sha256, measurement_sha256: claimed.measurement_sha256, retained_failure_sha256: claimed.retained_failure_sha256,
              metric: claimed.metric, before_errors: claimed.before_errors, after_errors: claimed.after_errors, window_seconds: claimed.window_seconds,
              recovery, recovery_evidence: { hold_shown: true, operator_shown: true, repair_shown: true, effect_shown: true, observer_shown: true },
              checks: { authorized: response.status(), foreign: foreignResponse.status(), revoked: revokedResponse.status(), stale_hidden: true } };
            writeFileSync(offlineLearningUiReport, JSON.stringify(uiEvidence) + "\n", { flag: "wx", mode: 0o600 });
            out.push("ENTERPRISE_LEARNING_UI " + JSON.stringify(uiEvidence));
          } finally { server.stop(true); }
        } finally { await browser.close(); }
      }
      writeFileSync(offlineLearningReport, JSON.stringify(evidence) + "\n", { flag: "wx", mode: 0o600 });
      out.push("ENTERPRISE_LEARNING " + JSON.stringify(evidence));
    } finally { hub.close(); }
  });
  process.stdout.write = realOut;
  for (const line of out) realOut(line + "\n");
  process.exit(out.some(line => line.startsWith("FAIL ")) ? 1 : 0);
}
if (installationInput || installationLink) {
  await leg("linked enterprise installation authorizes exactly one scoped Hub intake", async () => {
    if (process.env.LOKI_ENTERPRISE_SIMULATION !== "1" || !installationInput || !installationLink)
      throw new Error("linked installation requires enterprise mode and both artifact paths");
    const { programKey } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
    const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
    const raw = readFileSync(installationInput);
    type Repo = { installation_id: number; repository_id: number; owner_id: number; owner: string; repository: string; installation_state: string; state: string };
    const app = JSON.parse(raw.toString("utf8")) as {
      schema: string; evidence: string; host: string; inventory_sha256: string; repository_names_sha256: string;
      repositories: Repo[]; signed_delivery: Repo & { delivery_id: string; event: string; status: number; invalid_signature_status: number; payload_sha256: string };
    };
    ok(app.schema === "loki.enterprise-installation/1" && app.evidence === "offline_synthetic_app_fixture" &&
      app.host === "github.enterprise.test", "scoped synthetic installation artifact required");
    const rows = app.repositories, names = rows.map(r => r.repository);
    ok(rows.length === 300 && new Set(names).size === 300 && new Set(rows.map(r => r.repository_id)).size === 300 &&
      new Set(rows.map(r => r.installation_id)).size === 24 &&
      rows.every(r => [r.installation_id, r.repository_id, r.owner_id].every(n => Number.isSafeInteger(n) && n > 0) &&
        /^enterprise-\d{2}$/.test(r.owner) && r.repository.startsWith(r.owner + "/") &&
        r.installation_state === "active" && ["active", "archived", "disabled", "fork"].includes(r.state)), "complete scoped inventory");
    eq(names, [...names].sort(), "canonical repository order");
    eq([digest(JSON.stringify(rows)), digest(names.join("\n"))], [app.inventory_sha256, app.repository_names_sha256], "inventory digest");
    const anchor = rows.find(r => r.repository === "enterprise-01/repo-001")!;
    const receiverRepo = rows.find(r => r.repository === "enterprise-01/repo-002")!;
    const outsider = rows.find(r => r.owner !== anchor.owner && r.state === "active")!;
    const delivery = app.signed_delivery;
    ok(anchor && outsider && receiverRepo && anchor.state === "active" && receiverRepo.state === "active" &&
      receiverRepo.owner === anchor.owner && receiverRepo.installation_id === anchor.installation_id,
      "distinct primary and receiver in the same active installation");
    const selected = JSON.stringify({ action: "created", installation: { id: anchor.installation_id, repository_selection: "selected" },
      repositories: [{ id: anchor.repository_id, full_name: anchor.repository }] });
    eq(Object.fromEntries(Object.keys(anchor).map(k => [k, delivery[k as keyof Repo]])), anchor, "signed delivery equals authoritative API tuple");
    eq([delivery.event, delivery.status, delivery.invalid_signature_status, delivery.payload_sha256],
      ["installation.created", 202, 401, digest(selected)], "verified webhook request");
    ok(/^enterprise-link-[0-9a-f]{24}$/.test(delivery.delivery_id), "specific delivery reference");

    const dir = join(T, "linked-installation");
    const store = join(dir, "control.db");
    ok(portfolioDir === dir && realpathSync(dir) === dir && (lstatSync(dir).mode & 0o777) === 0o700 &&
      lstatSync(store).isFile() && lstatSync(store).nlink === 1 && ["repo", "answers"].every(name => lstatSync(join(dir, name)).isDirectory()),
      "linked installation requires the original private matrix database");
    // Non-loopback routing in-process enables the actual scoped queue entry. No server socket, worker or model is started.
    const hub = createApp({ dbPath: store, repoDir: join(dir, "repo"),
      answerDir: join(dir, "answers"), loopbackOnly: false, token: OWNER, tenancy: true, queue: true });
    const { db } = hub, sql = db.$client, org = anchor.owner, repo = anchor.repository, project = checkout;
    const { owner, approver, revoked } = matrixActors;
    const change = repo + "#8", invocation_id = randomUUID();
    const request_ref = "req-" + invocation_id;
    const goal = "Restore correct order handling after an interruption, with one refund and no shipment for the cancelled order.";
    const observer = process.env.LOKI_ENTERPRISE_OBSERVER_PIN;
    if (!observer || !/^[a-f0-9]{64}$/.test(observer) || /^0+$/.test(observer))
      throw new Error("The public observation key is required at intake.");
    const expectation = { goal_sha256: programKey(goal), request_ref, owner, metric: "order_errors",
      baseline: 1, direction: "decrease", target: 0, window_seconds: 1,
      observer: { public_key: observer, max_age_s: 300, min_samples: 2, target: "order-monitor", environment: "staging" } } as const;
    const expectation_sha256 = digest(JSON.stringify(expectation));
    const metric_sha256 = digest(JSON.stringify({ metric: expectation.metric, baseline: expectation.baseline,
      direction: expectation.direction, target: expectation.target, window_seconds: expectation.window_seconds }));
    const previousHost = process.env.GH_HOST;
    process.env.GH_HOST = app.host;
    try {
      const matrix = await matrixRecord(db, false);
      eq([matrix.org, matrix.project, matrix.repo, matrix.inventory_sha256], [org, project, repo, app.repository_names_sha256],
        "GitHub inventory matches the retained Hub projects");
      const syntheticGit = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null",
        "-c", "user.name=Installation Fixture", "-c", "user.email=installation@example.test", "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" } }).trim();
      const receiverDir = join(dir, "receiver-checkout");
      mkdirSync(receiverDir, { mode: 0o700 });
      const receiverGit = (...args: string[]) => syntheticGit(receiverDir, ...args);
      const peerRepo = receiverRepo.repository, base_ref = "refs/heads/main";
      receiverGit("init", "-q", "-b", "main");
      receiverGit("remote", "add", "origin", `https://${app.host}/${peerRepo}.git`);
      writeFileSync(join(receiverDir, "receiver-contract.json"), JSON.stringify({ schema: "loki.enterprise-receiver-contract/1",
        repository: peerRepo, expected_amount: 100, quoted_amount: 97, cancelled_may_ship: false, ready_may_ship: true }) + "\n",
      { flag: "wx", mode: 0o600 });
      receiverGit("add", "--", "receiver-contract.json");
      receiverGit("commit", "-qm", "Record the read-only receiver contract before intake");
      const head = receiverGit("rev-parse", base_ref), tree = receiverGit("rev-parse", `${head}^{tree}`);
      const { receiverDigest } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
      const receiver_sha256 = receiverDigest(app.host, peerRepo, base_ref, head);
      ok(/^[a-f0-9]{40}$/.test(head) && /^[a-f0-9]{40}$/.test(tree) && /^[a-f0-9]{64}$/.test(receiver_sha256) &&
        receiverGit("status", "--porcelain") === "", "original receiver checkpoint is committed and clean");
      const receiver = { host: app.host, org, project, repo: peerRepo, installation_id: receiverRepo.installation_id,
        repository_id: receiverRepo.repository_id, base_ref, head, tree, receiver_sha256 };
      ok(sql.query("select 1 from project_repos where org_id=? and project_id=? and repo=?").get(org, project, peerRepo),
        "the installed receiver is registered to the same exact project");
      const runPath = (r: Repo) => {
        const run = sql.query("select source_id, run_id from runs where org_id = ? and origin_repo = ?").get(r.owner, r.repository);
        if (!run) throw new Error("original portfolio run missing");
        return `/v1/runs/${run.source_id}/${run.run_id}`;
      };
      const admin = ten.createToken(db, { orgId: org, userId: approver, name: "scope-admin" });
      const scope = async (user: string, target = repo) => call(hub, "PUT", `/v1/org/members/${user}/scope`, {
        tok: admin.token, body: { repos: [target], teams: [] },
      });
      const adminIdentity = await call(hub, "GET", "/v1/whoami", { tok: admin.token });
      eq([adminIdentity.status, adminIdentity.json.org, adminIdentity.json.user, adminIdentity.json.role], [200, org, approver, "admin"], "distinct authenticated scope approver");
      for (const user of [owner, revoked]) {
        const grant = await scope(user);
        const held = grant.json.held_to as { repos?: string[] } | null | undefined;
        eq([grant.status, grant.json.org, grant.json.user, held?.repos], [200, org, user, [repo]], "repository scope granted by administrator");
      }
      const audit = sql.query("select id, actor, kind, ts from actions where org_id = ? and target = ? and kind = 'member.scope' and result = 'ok'")
        .all(org, owner) as { id: number; actor: string; kind: string; ts: string }[];
      ok(audit.length === 1 && audit[0]!.actor === adminIdentity.json.actor && Number.isFinite(Date.parse(audit[0]!.ts)), "named scope grant persisted");
      const grant = audit[0]!;
      const approval = { id: String(grant.id), actor: approver, action: grant.kind, approved_at: grant.ts };
      const projectGrant = sql.query("select org_id, project_id, repo from project_repos where org_id = ? and project_id = ? and repo = ?")
        .get(org, project, repo);
      ok(projectGrant, "exact Hub project repository registration");
      const seat = ten.createToken(db, { orgId: org, userId: owner, name: "request-owner" });
      const offboarded = ten.createToken(db, { orgId: org, userId: revoked, name: "revocation-control" });
      const viewerId = matrixPerson(72, true).userId;
      const viewerGrant = await scope(viewerId, peerRepo);
      const viewerHeld = viewerGrant.json.held_to as { repos?: string[] } | undefined;
      eq([viewerGrant.status, viewerHeld?.repos], [200, [peerRepo]], "receiver viewer is explicitly scoped");
      const viewer = ten.createToken(db, { orgId: org, userId: viewerId, name: "receiver-read-only" });
      const viewerIdentity = await call(hub, "GET", "/v1/whoami", { tok: viewer.token });
      ok(viewerIdentity.status === 200 && viewerIdentity.json.role === "viewer" &&
        Array.isArray(viewerIdentity.json.scopes) && !viewerIdentity.json.scopes.includes("work:start"), "receiver viewer has no dispatch capability");
      const readReceiver = await call(hub, "GET", runPath(receiverRepo), { tok: viewer.token });
      const writeReceiver = await call(hub, "POST", "/v1/start", { tok: viewer.token, body: { target: peerRepo + "#8", request_id: randomUUID() } });
      eq([readReceiver.status, readReceiver.json.origin_repo, writeReceiver.status], [200, peerRepo, 403], "receiver viewer can inspect but cannot dispatch the receiver");
      // Both repositories share one installation and one project. The new
      // viewer scope replaces the original matrix grant to the primary.
      const formerPrimary = await call(hub, "GET", runPath(anchor), { tok: viewer.token });
      const peerRead = await call(hub, "GET", runPath(receiverRepo), { tok: seat.token });
      const peerStart = await call(hub, "POST", "/v1/start", { tok: seat.token, body: { target: peerRepo + "#8" } });
      eq([formerPrimary.status, formerPrimary.json.code, peerRead.status, peerRead.json.code, peerStart.status, peerStart.json.item_id],
        [404, "run_not_found", 404, "run_not_found", 403, undefined],
        "the primary operator and receiver viewer cannot inherit each other's repository rights");
      const receiverGrant = sql.query("select id,actor from actions where org_id=? and kind='member.scope' and result='ok' and target=? order by id desc limit 1")
        .get(org, viewerId);
      ok(receiverGrant && receiverGrant.actor === adminIdentity.json.actor, "receiver read-only grant has distinct administrator attribution");
      const receiver_authorization = { actor: viewerId, role: "viewer", grant_id: receiverGrant.id, granted_by: approver,
        scope: "repository_read_only", read_status: readReceiver.status, start_status: writeReceiver.status };
      const allowed = await call(hub, "GET", "/v1/whoami", { tok: seat.token });
      eq([allowed.status, allowed.json.org, allowed.json.user, allowed.json.role, allowed.json.held_to],
        [200, org, owner, "operator", [repo]], "current scoped request owner");
      ok(Array.isArray(allowed.json.scopes) && allowed.json.scopes.includes("work:start"), "request owner actually has work:start");
      const [ownRead, outsideRead, formerlyAllowed] = await Promise.all([
        call(hub, "GET", runPath(anchor), { tok: seat.token }),
        call(hub, "GET", runPath(outsider), { tok: seat.token }),
        call(hub, "GET", runPath(anchor), { tok: offboarded.token }),
      ]);
      eq([ownRead.status, outsideRead.status, outsideRead.json.code, formerlyAllowed.status],
        [200, 404, "run_not_found", 200], "positive scope, cross-tenant isolation, and pre-revocation access");
      ok(ownRead.json.origin_repo === repo, "Hub read must name the artifact repository");
      const preRevoke = await call(hub, "GET", "/v1/whoami", { tok: offboarded.token });
      ok(Array.isArray(preRevoke.json.scopes) && preRevoke.json.scopes.includes("work:start"), "revoked control initially authorized to start");
      const removed = await call(hub, "DELETE", `/v1/org/members/${revoked}`, { tok: admin.token });
      const deniedRequest = randomUUID();
      const [denied, deniedRead] = await Promise.all([
        call(hub, "POST", "/v1/start", { tok: offboarded.token, body: { target: change, request_id: deniedRequest } }),
        call(hub, "GET", runPath(anchor), { tok: offboarded.token }),
      ]);
      eq([removed.status, denied.status, deniedRead.status], [200, 401, 401], "removed operator cannot read or enqueue the same repository");
      const active_scopes = matrixScopes(db, true);
      eq((sql.query("select count(*) n from queue_items").get() as { n: number }).n, 0, "denied request created no work");
      const { withOfflinePairedAdmission } = await import(join(CP, "server/routes/queue.ts"));
      const reservation = { org, repo, project, requester: owner, invocation: invocation_id, change,
        host: "github.enterprise.test" as const, receiver_sha256, approval_id: approval.id };
      eq(app.host, reservation.host, "the private reservation is limited to the isolated Git host");
      const accepted = await withOfflinePairedAdmission(sql, reservation, () =>
        call(hub, "POST", "/v1/start", { tok: seat.token, body: { target: change, request_id: invocation_id } }));
      eq([accepted.status, accepted.json.ok, accepted.json.state, accepted.json.deduped], [200, true, "queued", false], "specific authorized request accepted by Hub queue");
      const row = sql.query("select id, org_id, repo, ref, state, attempts, trace_id from queue_items where id = ?")
        .get(String(accepted.json.item_id)) as { id: string; org_id: string; repo: string; ref: string; state: string; attempts: number; trace_id: string } | null;
      ok(row && /^[0-9a-f]{32}$/.test(row.trace_id) && !/^0+$/.test(row.trace_id), "nonzero trace minted from the accepted request");
      const admitted = row!;
      eq([admitted.org_id, admitted.repo, admitted.ref, admitted.state, admitted.attempts], [org, repo, change, "queued", 0], "persisted issue admission, no dispatch");
      eq((sql.query("select count(*) n from queue_items").get() as { n: number }).n, 1, "one exact accepted intake");
      const [reserved, extraReservation] = sql.query("select id,ts,actor,result,detail from actions where org_id=? and target=? and kind='goal.paired_reserved' limit 2")
        .all(org, admitted.id) as { id: number; ts: string; actor: string; result: string; detail: string }[];
      const queued = sql.query("select id,ts from actions where org_id=? and target=? and kind='queue.enqueue' and result='ok'").get(org, admitted.id) as
        { id: number; ts: string } | null;
      ok(reserved && !extraReservation && queued && Number(approval.id) < queued.id && queued.id < reserved.id &&
        approval.approved_at <= queued.ts && queued.ts <= reserved.ts, "the first queue transaction left one ordered paired reservation");
      eq([reserved!.actor, reserved!.result, JSON.parse(reserved!.detail)],
        [`user:${owner}@${org}`, "reserved", { scope: "offline_local_worker", ...reservation }], "reservation identifies the exact operator, request and intended receiver");
      ok(!sql.query("select 1 from actions where org_id=? and target=? and kind in ('learning.offline_admission','goal.receiver_scope')").get(org, admitted.id),
        "the first-poll refusal must exercise the interval before binding the receiver or intake");
      sql.exec("savepoint paired_intake_probe");
      try {
        const probe = ten.createToken(db, { orgId: org, name: "paired-intake-probe", role: "worker" });
        const poll = () => call(hub, "POST", "/v1/queue/lease", { tok: probe.token,
          body: { owner: probe.name, operation_id: randomUUID(), kinds: ["start"], repo, lease_seconds: 120 } });
        const unbound = await poll();
        eq([unbound.status, unbound.json.item], [200, null], "ordinary polling cannot take the unbound paired item");
        const ordinary = await call(hub, "POST", "/v1/start", { tok: seat.token,
          body: { target: repo + "#9", request_id: randomUUID() } });
        const lease = await poll(), ordinaryItem = lease.json.item as { id?: string; ref?: string } | undefined;
        eq([ordinary.status, lease.status, ordinaryItem?.id, ordinaryItem?.ref], [200, 200, ordinary.json.item_id, repo + "#9"],
          "ordinary single-repository work remains leasable through the same endpoint");
        ok(ordinaryItem?.id && ordinaryItem.id !== admitted.id, "the positive control is a distinct work item");
        eq(sql.query("select state,lease_epoch,result from queue_items where id=?").get(admitted.id),
          { state: "queued", lease_epoch: 0, result: null }, "neither probe touched the paired item");
      } finally { sql.exec("rollback to paired_intake_probe; release paired_intake_probe"); }
      const receiptPath = `/v1/start-receipts/${invocation_id}`;
      const [receipt, outsideReceipt, revokedReceipt] = await Promise.all([
        call(hub, "GET", receiptPath, { tok: seat.token }),
        call(hub, "GET", receiptPath, { tok: admin.token }),
        call(hub, "GET", receiptPath, { tok: offboarded.token }),
      ]);
      eq([receipt.status, receipt.json.state, receipt.json.item_id, outsideReceipt.status, revokedReceipt.status],
        [200, "accepted", admitted.id, 404, 401], "exact request receipt owned by requesting actor");
      const machineOwner = await call(hub, "GET", "/v1/whoami", { tok: OWNER });
      eq([machineOwner.status, machineOwner.json.kind], [200, "owner"], "machine owner authorizes the selected read-only peer");
      const { actorStore } = await import(join(CP, "server/actor.ts"));
      const { recordAction } = await import(join(CP, "server/audit.ts"));
      const receiver_scope_id = actorStore.run({ kind: "owner", label: "owner" }, () =>
        sql.transaction(() => recordAction(sql, { org, kind: "goal.receiver_scope", target: admitted.id, result: "bound",
          detail: JSON.stringify(receiver) })).immediate());
      ok(receiver_scope_id > reserved!.id, "machine owner receiver binding follows the operator's paired reservation");
      // The installed repository is inspected from a synthetic checkout only.
      // The scoped Hub route admits that inspection; its worker stand-in never
      // clones, installs dependencies, or runs the discovered commands.
      const inspection = await (async () => {
        const priorHost = process.env.GH_HOST;
        process.env.GH_HOST = app.host;
        const checkoutDir = join(dir, "readiness-checkout");
        const probePath = join(dir, "readiness-probe.json");
        let local: App | undefined;
        try {
          mkdirSync(checkoutDir, { mode: 0o700 });
          const git = (...args: string[]) => syntheticGit(checkoutDir, ...args);
          git("init", "-q", "-b", "main");
          git("remote", "add", "origin", `https://${app.host}/${repo}.git`);
          const source = "package.json";
          writeFileSync(join(checkoutDir, source), JSON.stringify({ private: true, scripts: { test: "node --test" } }), { flag: "wx", mode: 0o600 });
          git("add", "--", source);
          git("commit", "-qm", "Pin the synthetic readiness manifest");
          const revision = git("rev-parse", "HEAD"), manifest = git("show", `${revision}:${source}`);
          const { approvedSlugOnHost } = await import(join(ROOT, "loki-ts/src/util/code_host.ts"));
          eq(approvedSlugOnHost(git("remote", "get-url", "origin")), repo, "static inspection origin matches the installed repository");
          ok(/^[a-f0-9]{40}$/.test(revision), "committed static inspection revision");
          const selector = { repo, org, project, host: app.host };
          const launches: { argv: string[]; generation: string | undefined }[] = [];
          local = createApp({ dbPath: store, repoDir: checkoutDir, answerDir: join(dir, "answers"), loopbackOnly: true,
            token: OWNER, tenancy: true, spawnImpl: async (argv, _cwd, _onExit, env) => {
              launches.push({ argv, generation: env?.LOKI_CONTROL_SCAN_GENERATION });
              return { pid: process.pid };
            } });
          const path = `/v1/org/ready?org=${org}&repo=${encodeURIComponent(repo)}`;
          const foreignIndex = matrixOrgs().findIndex(o => o.id === outsider.owner);
          ok(foreignIndex > 0, "distinct registered foreign tenant");
          const foreign = ten.createToken(db, { orgId: outsider.owner, userId: matrixPerson(24 + foreignIndex, true).userId,
            name: "readiness-foreign" }).token;
          const read = (tok = OWNER) => call(local!, "GET", path, { tok });
          const requestScan = (tok: string) => call(local!, "POST", "/v1/org/ready/scan", { tok, body: { only: selector } });
          const baseline = await read();
          const baselineRows = baseline.json.rows as { state: string }[];
          eq([baseline.status, baseline.json.scan_scope, baselineRows[0]?.state],
            [200, selector, "not_read"], "machine owner previews one installed unread repository");
          const receiverRead = await call(local, "GET", `/v1/org/ready?org=${org}&repo=${encodeURIComponent(peerRepo)}`, { tok: viewer.token });
          const receiverRows = receiverRead.json.rows as Record<string, unknown>[];
          const receiverCaps = receiverRead.json.can as Record<string, unknown>;
          eq([receiverRead.status, receiverRows[0]?.repo, receiverRows[0]?.state, receiverRows[0]?.inspection,
            receiverRead.json.scan_scope, receiverCaps.scan_repo], [200, peerRepo, "not_read", undefined, undefined, undefined],
          "the receiver viewer can read their own unread state without seeing another inspection or scan controls");
          const [foreignRead, foreignStart, revokedRead, revokedStart] = await Promise.all([
            read(foreign), requestScan(foreign), read(offboarded.token), requestScan(offboarded.token),
          ]);
          eq([foreignRead.status, foreignStart.status, revokedRead.status, revokedStart.status, launches.length],
            [404, 403, 401, 401, 0], "foreign and revoked sign-ins cannot read or dispatch the scan");
          const start = await requestScan(OWNER), generation = start.json.generation as string;
          ok(/^ready_[a-f0-9]{24}$/.test(generation), "Hub issued one scan generation");
          const argv = ["loki", "onboard", "org", `${app.host}/${org}`, "--only", repo];
          eq([start.status, start.json.scoped_scan, launches], [200, selector, [{ argv, generation }]], "owner dispatches only the pinned repository");
          const { manifestCommands } = await import(join(ROOT, "loki-ts/src/runner/repo_profile.ts"));
          const checks = manifestCommands(checkoutDir, checkoutDir, (name: string) => name === join(checkoutDir, source) ? manifest : "")
            .filter(({ source: seen }: { source: string }) => seen === source)
            .map(({ kind, cmd, source: file }: { kind: string; cmd: string; source: string }) => ({ kind, command: cmd, source: file }));
          const testHint = checks.find((check: { kind: string }) => check.kind === "test");
          ok(testHint && git("rev-parse", "HEAD") === revision && git("show", `${revision}:${source}`) === manifest,
            "the native profile reader discovered a test hint on the selected unchanged commit");
          const probe = { schema: "loki.enterprise-readiness-probe/1", scope: "offline_static_manifest", host: app.host, repo, org, project,
            change, revision, source, manifest_sha256: digest(manifest), checks, executed: false };
          const probeRaw = JSON.stringify(probe) + "\n";
          writeFileSync(probePath, probeRaw, { flag: "wx", mode: 0o600 });
          const report = (body: object) => call(local!, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: org, generation, partial: true, ...body } });
          eq((await report({ begin: true, rows: [], scan: { repo: "", step: null, host: hostname(), pid: process.pid } })).status,
            200, "inspection binds its original generation");
          const readbackNote = "Static inspection only. The build and tests were not run.";
          const reportRow = { repo, state: "not_read", commit: revision, test_cmd: testHint.command, first_error: readbackNote,
            inspection: "static_manifest", inspection_sha256: digest(probeRaw) };
          eq((await report({ done: true, rows: [{ ...reportRow, state: "ready" }] })).status, 409,
            "a static inspection cannot report runnable readiness");
          eq((await report({ done: true, rows: [reportRow] })).status, 200, "only static evidence is submitted to readiness");
          const current = await read(), currentRows = current.json.rows as Record<string, unknown>[], currentRow = currentRows[0];
          eq([current.status, currentRows.length, current.json.scanning, currentRow?.repo, currentRow?.state,
            currentRow?.commit, currentRow?.test_cmd, currentRow?.completed_scan_id, currentRow?.first_error, currentRow?.inspection],
          [200, 1, false, repo, "not_read", revision, testHint.command, generation, readbackNote, "static_manifest"],
          "stored scoped hint and generation read back without promoting runnable readiness");
          const operatorRead = await read(seat.token);
          const operatorRows = operatorRead.json.rows as Record<string, unknown>[];
          const operatorCaps = operatorRead.json.can as Record<string, unknown>;
          eq([operatorRead.status, operatorRows[0]?.inspection, operatorRows[0]?.state, operatorRead.json.scan_scope,
            operatorCaps.scan_repo], [200, "static_manifest", "not_read", undefined, undefined],
          "primary operator can read current evidence and cannot dispatch a scan");
          const retained = sql.query("select org_id, repo, state, commit_sha, scan_id, test_cmd from org_ready").all();
          eq(retained, [{ org_id: org, repo, state: "not_read", commit_sha: revision, scan_id: `repo:${generation}`, test_cmd: testHint.command }],
            "exactly one inspection row persisted, all other repositories remain untouched");
          const scopeAudit = sql.query("select id, actor, org_id, result, detail from actions where kind='org.scan_scope' and target=?").all(generation);
          const [scopeRow] = scopeAudit;
          ok(scopeAudit.length === 1 && scopeRow.actor === "owner" && scopeRow.org_id === org && scopeRow.result === "bound", "durable owner scope decision");
          const scoped = JSON.parse(scopeRow.detail), grantRevision = scoped.grant_revision;
          eq(scoped, { ...selector, grant_revision: grantRevision }, "audit retains the exact selected scope");
          const grantRow = sql.query("select id,org_id from actions where kind='repo.scope_changed' and target=? order by id desc limit 1").get(repo);
          eq([grantRow?.id, grantRow?.org_id], [grantRevision, org], "scope is bound to the current repository grant revision");
          const resultAudit = sql.query("select id,actor,org_id,detail from actions where kind='org.scan_result' and target=? and result='recorded'").all(generation);
          const [resultRow] = resultAudit;
          ok(resultAudit.length === 1 && resultRow.actor === "owner" && resultRow.org_id === org && resultRow.id > scopeRow.id, "one retained completion for this generation");
          eq(JSON.parse(resultRow.detail), { ...selector, grant_revision: grantRevision, commit: revision, state: "not_read",
            inspection: "static_manifest", inspection_sha256: digest(probeRaw) },
            "result audit binds the same checkout revision and grant");
          const readiness = await call(local, "GET", `/v1/company?company=${company}`, { tok: OWNER });
          const totals = readiness.json.readiness as Record<string, unknown> | undefined;
          eq([readiness.status, totals?.repos, totals?.ready, totals?.not_read, totals?.static_manifest_observed, totals?.static_manifest_unread],
            [200, 300, 0, 300, 1, 299], "company readback keeps static coverage separate from runnable readiness");
          return { schema: "loki.enterprise-readiness-inspection/1", scope: "offline_simulation", ...selector, change, revision,
            repository_id: anchor.repository_id, installation_id: anchor.installation_id, generation,
            scope_audit_id: scopeRow.id, result_audit_id: resultRow.id, grant_revision: grantRevision,
            probe_sha256: digest(probeRaw), command_hint: testHint.command,
            static_manifest_observed: 1, static_manifest_unread: 299, runnable_ready: 0, runnable_unread: 300,
            native_checks_executed: false, readback_state: "not_read", foreign_read: foreignRead.status, foreign_start: foreignStart.status,
            revoked_read: revokedRead.status, revoked_start: revokedStart.status };
        } finally {
          local?.close();
          if (priorHost === undefined) delete process.env.GH_HOST;
          else process.env.GH_HOST = priorHost;
        }
      })();
      const request = { invocation_id, request_ref, owner, org, project, host: app.host, installation_id: anchor.installation_id,
        repository_id: anchor.repository_id, repo, change, trace_id: admitted.trace_id, expectation_sha256 };
      const evidence = { schema: "loki.enterprise-installation-link/1", scope: "linked_local_onboarding_intake", matrix, active_scopes,
        host: app.host, repo, change, org, project, actor: owner, installation_id: anchor.installation_id,
        repository_id: anchor.repository_id, installation_owner_id: anchor.owner_id, installation_sha256: digest(raw),
        inventory_sha256: app.inventory_sha256, repository_names_sha256: app.repository_names_sha256, delivery_id: delivery.delivery_id,
        invocation_id, request_ref, trace_id: admitted.trace_id, request, request_sha256: digest(JSON.stringify(request)),
        goal, expectation, expectation_sha256, metric_sha256, approval, queue_item_id: admitted.id, readiness_inspection: inspection,
        receiver, receiver_authorization, receiver_sha256, receiver_scope_id,
        paired_intake: { reservation_id: reserved!.id, unbound_poll_refused: true, ordinary_single_repo_leased: true },
        authorization: { owner, role: allowed.json.role, scope: "work:start", repository: repo, granted_by: approver, revoked_control: revoked },
        checks: { grant: 200, owner_read: ownRead.status, foreign_read: outsideRead.status, before_revocation: formerlyAllowed.status,
          revoke: removed.status, after_revocation_read: deniedRead.status, after_revocation_start: denied.status,
          authorized_start: accepted.status, owner_receipt: receipt.status, other_actor_receipt: outsideReceipt.status, revoked_receipt: revokedReceipt.status } };
      const { bindOfflineAdmission } = await import(join(CP, "server/routes/improve.ts"));
      bindOfflineAdmission(db, evidence);
      writeFileSync(installationLink, JSON.stringify(evidence) + "\n", { flag: "wx", mode: 0o600 });
      out.push("ENTERPRISE_INSTALLATION_LINK " + JSON.stringify(evidence));
    } finally {
      if (previousHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = previousHost;
      hub.close();
    }
  });
  process.stdout.write = realOut;
  for (const line of out) realOut(line + "\n");
  process.exit(out.some(line => line.startsWith("FAIL ")) ? 1 : 0);
}

await leg("switch off (with a token set): every 11.208.0 route answers the same with or without tenancy data in the store, and a valid scoped token is a 401", async () => {
  const off = mk({ token: OWNER }), offData = mk({ token: OWNER });
  await seed(off, OWNER); await seed(offData, OWNER);
  const tk = tenants(offData.db);
  offData.db.$client.query("delete from actions where kind in ('repo.scope_changed', 'tenancy.history_moved')").run(); // the seeding's own rows, not a route's difference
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
  // switching on writes one row of the Hub's own, which the audit list shows; it is set aside so the rest compares
  // in a transaction, as every deletion of the Hub's own is: on Postgres an audit log that shrank outside one reads as a database that went back, and stops the Hub
  eq(on.db.$client.transaction(() => on.db.$client.query("delete from actions where kind = 'authority.boundary' returning actor").all())(), [{ actor: ten.AUTHORITY_ACTOR }], "the one row switching on writes");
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
  // The Hub's own rows: one boundary at the first start, then a withdrawal for the downgrade and one for the removal.
  eq(u.db.$client.query("select kind, target, detail from actions where actor = ? order by id").all(ten.AUTHORITY_ACTOR),
    [{ kind: "authority.boundary", target: null, detail: "this Hub began keeping withdrawn permissions: a consent agreed before this is not carried over" }, { kind: "member.scope", target: "alice", detail: "consent withdrawn: role member became viewer" },
      { kind: "member.scope", target: "alice", detail: "consent withdrawn: membership removed" }], "what the Hub recorded itself");
  const rows = u.db.$client.query("select actor, kind, target, result, detail from actions where actor <> ? and kind not in ('repo.scope_changed', 'tenancy.history_moved') order by id").all(ten.AUTHORITY_ACTOR) as { actor: string; kind: string; target: string; result: string; detail: string }[];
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
  const { PgDatabase } = await import(join(CP, "db/pg.ts"));
  const client = t.db.$client, postgres = client instanceof PgDatabase;
  ok(process.env.LOKI_TEST_PG ? postgres : client instanceof Database, "the scope checks ran on the requested store");
  const catalog = client.query(postgres
    ? "select table_name as name from information_schema.tables where table_schema = current_schema() and table_name = ?"
    : "select name from sqlite_master where type = 'table' and name = ?");
  eq(catalog.get("orgs"), { name: "orgs" }, "the active tenancy schema is visible");
  for (const tb of ["source_orgs", "scoped_runs"]) eq(catalog.get(tb), null, `table ${tb} is gone`);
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
  const rows = u.db.$client.query("select actor, kind, target, result from actions where actor <> ? and kind not in ('repo.scope_changed', 'tenancy.history_moved') order by id").all(ten.AUTHORITY_ACTOR);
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
  eq([(await seen(k.bob.token))[0], (await seen(mia.token))[0]], [["rb1", "rb2"], ["rn1"]], "a repository taken out of an organisation leaves its history with the organisation that made it");
  eq(u.db.$client.query("select count(*) n from runs where org_id is null").get(), { n: 0 }, "no run without a tenant");
  u.close();
});
await sqliteLeg("migration-991", "#991 upgrade: a 12.0.0 store keeps every row, each one gets a tenant, the start says so once, and the local owner is let in", async () => {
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
  // Plant: prune.ts without these: a live allowance forgets what it was used for, two switches forget who turned them on, a waiting repair never starts.
  const stands: [string, string, string][] = [["grant.used", ago(40), "ok"], ["switch.after_restart_by", "after", "ok"], ["switch.estate_by", "estate", "ok"], ["delivery.repair", "acme/api#c1", "waiting"]];
  for (const [kind, target, result] of stands) sq.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'x', ?, ?, ?, 'acme')").run(ago(40), kind, target, result);
  const left = () => [sq.query("select run_id from runs order by run_id").all().map((r: { run_id: string }) => r.run_id), sq.query("select count(*) n from actions where kind = 'run.answer'").get().n, sq.query("select count(*) n from actions where kind in ('hub.queue_settings', 'switch.repair_by')").get().n];
  const all = left(); eq([applyRetention(sq, NOW), left()], [[], all], "nothing set: nothing goes");
  eq([(await call(u, "GET", "/v1/org/retention", { tok: k.ada.token })).json, (await call(u, "PUT", "/v1/org/retention", { tok: k.alice.token, body: { runs: 1 } })).json.code], [{ org: "acme", retention: { runs: null, events: null, audit: null, facts: null } }, "scope_missing"], "read by an admin; a member sets nothing");
  for (const bad of [{ runs: 0 }, { runs: 1.5 }, { logs: 3 }, {}]) eq((await call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body: bad })).status, 400, JSON.stringify(bad));
  eq((await call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body: { runs: 90, audit: 30 } })).json.retention, { runs: 90, events: null, audit: 30, facts: null }, "set");
  const done = applyRetention(sq, NOW); eq(done.map((d: { org: string; kind: string; removed: object }) => [d.org, d.kind, d.removed]), [["acme", "audit", { actions: 1, audit: 0 }], ["acme", "runs", { runs: 1, events: 2 }]], "what went");
  eq(left(), [["sa-exact", "sa-going", "sb-exact", "sb-going", "sb-older"], 3, 4], "the exact ones, the run still going, the settings and beta's are all there");
  eq(sq.query("select count(*) n from actions where kind = 'grant.by'").get().n, 1, "who gave an allowance that still stands is kept");
  eq(stands.map(([kind]) => sq.query("select count(*) n from actions where kind = ?").get(kind).n), [1, 1, 1, 1], "what a live allowance, a switch or a waiting repair still reads is kept");
  const rows = sq.query("select actor, target, detail, org_id from actions where kind = 'retention.prune' order by id").all() as { actor: string; target: string; detail: string; org_id: string }[];
  eq(rows.map((r) => [r.actor, r.target, r.org_id, r.detail]), [["service:retention", "audit", "acme", `removed 1 actions: older than 30 days (before ${ago(30)})`], ["service:retention", "runs", "acme", `removed 1 runs, 2 events: older than 90 days (before ${ago(90)})`]], "one audit row per prune");
  eq([applyRetention(sq, NOW), sq.query("select count(*) n from actions where kind = 'retention.set' and result = 'ok' and actor = 'user:ada@acme'").get().n], [[], 1], "a second pass finds nothing and writes nothing; who set it is known");
  // two admins: a save that names what it read is refused once another has saved since
  const expected = { runs: 90, events: null, audit: 30, facts: null }, put = (body: object) => call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body });
  eq((await put({ facts: 60, expected })).status, 200, "what was read still stands");
  const stale = await put({ runs: 7, expected }); eq([stale.status, stale.json.code, stale.json.current], [409, "changed", { ...expected, facts: 60 }], "changed since: nothing saved");
  eq((await call(u, "GET", "/v1/org/retention", { tok: k.ada.token })).json.retention.runs, 90, "the other admin's settings stand"); u.close();
});
// A company's own numbers (routes/montrics.ts). Plants: maySendNumbers returning false, or numbersOrg reading viewOf -> the first leg; montrics.business added to
// prune.ts KEPT_ACTIONS -> the second.
const numberBody = (goal: string, more: Record<string, unknown> = {}) => ({ source: "bi", numbers: [{ goal, metric: "signups", value: 5, measured_at: new Date().toISOString() }], ...more });
const numberKey = (goal: string, more: Record<string, unknown> = {}) => ({ goal, metric: "signups", source: "bi", ...more });
const numbersOf = async (t: App, tok: string) => ((await call(t, "GET", "/v1/montrics", { tok })).json.company as { rows: { goal: string }[] }).rows.map((r) => r.goal).sort();
await leg("the owner's page names every organisation, one with no work too, and an organisation's admin is given no other's name", async () => {
  const u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db);
  const named = async (tok: string) => Object.keys(((await call(u, "GET", "/v1/montrics", { tok })).json.names as { orgs: Record<string, string> }).orgs);
  const owners = await named(OWNER);
  eq([owners.includes("acme"), owners.includes("beta")], [true, true], "the owner reads whose limits are whose");
  eq((await named(k.ada.token)).includes("beta"), false, "no other organisation's name");
});
await leg("a company's own numbers: an org:admin token and a signed-in admin send and remove them, also on a Hub other machines reach; a runs:read token, a held admin and a sibling organisation are refused", async () => {
  const { openSession } = await import(join(CP, "db/people.ts")), { setCompanyMember } = await import(join(CP, "db/company.ts"));
  for (const loopbackOnly of [true, false]) {
    const u = mk({ token: OWNER, tenancy: true, loopbackOnly }), k = tenants(u.db), peer = loopbackOnly ? undefined : "10.0.0.5";
    const send = async (method: string, tok: string, body: unknown) => { const r = await call(u, method, "/v1/montrics/business", { tok, body, peer }); return [r.status, r.json.code ?? null]; };
    const made = (name: string, scopes: string[]) => ten.createToken(u.db, { orgId: "acme", name, userId: "ada", scopes }).token;
    const admin = made("bi", ["org:admin"]), signedIn = openSession(u.db, "acme", "ada", "link").token;
    for (const [who, tok] of [["token", admin], ["signed in", signedIn]] as const) {
      eq(await send("PUT", tok, numberBody("g1")), [200, null], `${who} sends, loopback ${loopbackOnly}`);
      eq(await numbersOf(u, k.ada.token), ["g1"], `${who}: the number stands`);
      eq(await send("DELETE", tok, numberKey("g1")), [200, null], `${who} removes`);
      eq(await numbersOf(u, k.ada.token), [], `${who}: the number is gone`);
    }
    eq(await send("PUT", admin, numberBody("g1")), [200, null], "acme's own");
    eq(await send("PUT", k.bob.token, numberBody("g2")), [200, null], "beta's own");
    eq([await send("PUT", OWNER, numberBody("g3", { org: "nope" })), await send("DELETE", OWNER, numberKey("g1", { org: "nope" }))], [[404, "org_not_found"], [404, "org_not_found"]], "an unknown organisation");
    const reader = made("reader", ["runs:read"]);
    eq([await send("PUT", reader, numberBody("g3")), await send("DELETE", reader, numberKey("g1"))], [[403, "scope_missing"], [403, "scope_missing"]], "a runs:read token");
    // the same company, and a company role that reads beta, gives no write there
    createCompany(u.db, { id: "co" }); placeOrg(u.db, "acme", "co"); placeOrg(u.db, "beta", "co"); setCompanyMember(u.db, { company: "co", userId: "ada", role: "admin" });
    for (const tok of [admin, signedIn]) eq([await send("PUT", tok, numberBody("g3", { org: "beta" })), await send("DELETE", tok, numberKey("g2", { org: "beta" }))], [[404, "org_not_found"], [404, "org_not_found"]], "a sibling organisation");
    holdTo(u.db, { org: "acme", userId: "ada", teams: [], repos: ["acme/api"], by: "owner" });
    for (const tok of [admin, signedIn]) eq([await send("PUT", tok, numberBody("g3")), await send("DELETE", tok, numberKey("g1"))], [[403, "whole_organisation"], [403, "whole_organisation"]], "an org:admin held to a repository");
    eq([await numbersOf(u, OWNER), await numbersOf(u, k.bob.token)], [["g1", "g2"], ["g2"]], "nothing refused changed anything");
    u.close();
  }
});
await leg("audit retention of 30 days removes a number sent 31 days ago, and a removed number does not come back", async () => {
  const { applyRetention } = await import(join(CP, "db/prune.ts")), u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db), sq = u.db.$client;
  const put = async (goal: string) => eq((await call(u, "PUT", "/v1/montrics/business", { tok: k.ada.token, body: numberBody(goal) })).status, 200, `send ${goal}`);
  const remove = async (goal: string) => eq((await call(u, "DELETE", "/v1/montrics/business", { tok: k.ada.token, body: numberKey(goal) })).status, 200, `remove ${goal}`);
  const aged = (goal: string, kind: string, days: number) => sq.query("update actions set ts = ? where kind = ? and target = ?").run(new Date(Date.now() - days * 86_400_000).toISOString(), kind, goal);
  for (const g of ["old", "gone-long", "gone-late", "fresh"]) await put(g);
  await remove("gone-long"); await remove("gone-late");
  aged("old", "montrics.business", 31); aged("fresh", "montrics.business", 29);
  aged("gone-long", "montrics.business", 40); aged("gone-long", "montrics.business_removed", 31);
  aged("gone-late", "montrics.business", 31); aged("gone-late", "montrics.business_removed", 1);
  eq(await numbersOf(u, k.ada.token), ["fresh", "old"], "before retention");
  eq((await call(u, "PUT", "/v1/org/retention", { tok: k.ada.token, body: { audit: 30 } })).status, 200, "set");
  applyRetention(sq);
  eq(await numbersOf(u, k.ada.token), ["fresh"], "after retention");
  u.close();
});
await leg("#992 retention passes over a repository under a team's own retention and still prunes the rest", async () => {
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts")), u = mk({ token: OWNER, tenancy: true }), sq = u.db.$client, old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  tenants(u.db); ten.addProjectRepos(u.db, { orgId: "acme", repos: ["acme/held"] });
  for (const [run, repo] of [["held", "acme/held"], ["plain", "acme/api"]] as const) await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "s", run_id: run, events: [{ ...started(run, repo), ts: old }, { ...ev(run, 1, "run.completed", { verdict: "FAILED" }), ts: old }] } });
  // as after `org repos --remove` moved an enrolled repository here: the team's mark, and no team application of this organisation
  sq.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'x', 'retention.team_repo', 'acme/held', 'ok', 'beta')").run(old);
  eq(setRetention(sq, "acme", { events: 10, runs: 10 }, "test"), null, "set");
  applyRetention(sq);
  eq(sq.query("select run_id, (select count(*) from events e where e.run_id = runs.run_id) n from runs order by run_id").all(), [{ run_id: "held", n: 2 }], "the enrolled run and its log stay, the other goes");
  u.close();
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
await leg("routes declared for the owner alone open nothing to a token, and the journey links and customer effect reads are open to a reader of runs (plant: a row given org:admin or runs:read; journeyLinks or customerEffect left out of routeModules)", async () => {
  const rows = [["POST", "/v1/learning/lessons/c-1/replay"], ["POST", "/v1/learning/lessons/c-1/keep"], ["PUT", "/v1/montrics/cost-limit"], ["DELETE", "/v1/montrics/cost-limit"], ["GET", "/v1/holes/drift"],
    ["GET", "/v1/goals/g/challenges"], ["POST", "/v1/goals/g/challenges"], ["POST", "/v1/goals/g/challenges/1/resolve"], ["POST", "/v1/goals/g/runbook-proposals/m/decide"],
    ["POST", "/v1/journey-links"]] as const;
  eq(rows.map(([m, p]) => auth.requiredScope(m, p)), Array(rows.length).fill("machine"), "scopes");
  const v = mk({ token: OWNER, tenancy: true }), k = tenants(v.db);
  for (const who of [k.ada, k.alice, k.vic]) for (const [m, p] of rows) eq((await call(v, m, p, { tok: who.token, body: m === "GET" ? undefined : {} })).status, 403, `${m} ${p}`);
  // Plant: routes/targets.ts offering can.set to whoever administers the organisation, while the write is the owner's alone.
  for (const who of [k.ada, k.alice, k.vic]) eq((await call(v, "GET", "/v1/montrics/cost-limit", { tok: who.token })).json.can?.set ?? false, false, "nobody is offered a limit the Hub refuses");
  eq((await call(v, "GET", "/v1/montrics/cost-limit", { tok: OWNER })).json.can.set, true, "the owner is offered it");
  eq(["/v1/journey-links", "/v1/customer-effect"].map((p) => auth.requiredScope("GET", p)), ["runs:read", "runs:read"], "the two reads");
  eq((await call(v, "GET", "/v1/journey-links", { tok: OWNER })).json.code, "repo_required", "journey links are mounted");
  const effect = await call(v, "GET", "/v1/customer-effect", { tok: OWNER });
  eq([effect.status, effect.json.lines, effect.json.total], [200, [], 0], "customer effect is mounted");
  v.close();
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
await leg("revoke from the Hub: an admin ends a member's key and it is refused next; owner and service keys, the caller's own, another organisation's and a member are refused", async () => {
  const u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db);
  const worker = ten.createToken(u.db, { orgId: "acme", name: "box-worker", role: "worker" }), boss = ten.createToken(u.db, { orgId: "acme", name: "boss-key", role: "owner" });
  const revoke = (id: string, tok: string) => call(u, "POST", `/v1/org/tokens/${id}/revoke`, { tok, body: {} });
  const rows = () => u.db.$client.query("select count(*) n from actions where kind = 'tenancy.token.revoke'").get() as { n: number };
  eq((await revoke(k.vic.id, k.alice.token)).json.code, "scope_missing", "a member cannot revoke");
  for (const x of [worker, boss]) eq([(await revoke(x.id, k.ada.token)).status, (await call(u, "GET", "/v1/whoami", { tok: x.token })).status !== 401], [403, true], `${x.name} is the Hub owner's to revoke`);
  const own = await revoke(k.ada.id, k.ada.token);
  eq([own.status, own.json.error], [400, "This is the sign-in you are using. Sign out instead."], "the caller's own");
  eq([(await revoke(k.bob.id, k.ada.token)).status, (await call(u, "GET", "/v1/whoami", { tok: k.bob.token })).status], [404, 200], "another organisation's key is unknown");
  eq((await call(u, "GET", "/v1/whoami", { tok: k.alice.token })).status, 200, "alice before");
  const r = await revoke(k.alice.id, k.ada.token);
  ok(r.status === 200 && r.json.org === "acme" && (r.json.tokens as { id: string; revoked_at: string | null }[]).some((x) => x.id === k.alice.id && x.revoked_at), "the answer holds the revoked row");
  eq((await call(u, "GET", "/v1/whoami", { tok: k.alice.token })).status, 401, "alice after");
  const before = rows().n;
  eq(before, 4, "one row for each revoke that found a key: three refused, one done");
  eq([(await revoke(k.alice.id, k.ada.token)).status, rows().n - before], [200, 0], "a second revoke writes no row");
  u.close();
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
  eq(rows.filter((x) => x.kind === "authority.boundary").map((x) => x.actor), [ten.AUTHORITY_ACTOR], "the list shows that earlier consents stopped counting");
  eq([rows.filter((x) => x.kind === "run.answer").length, [...new Set(rows.filter((x) => x.kind !== "authority.boundary").map((x) => x.actor))]], [1, [execFileSync("id", ["-un"], { encoding: "utf8" }).trim()]], "actions: the account, not the USER this server was started with");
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
await leg("a store whose tenancy tables cannot be read: the workspace is read from the file, and a save whose access cannot be checked is refused", async () => {
  const u = mk({ token: OWNER, tenancy: true }); tenants(u.db);
  u.db.$client.exec("drop table project_repos");
  const g = await call(u, "GET", "/v1/workspace", { tok: OWNER });
  eq([g.status, (g.json.orgs as { id: string }[]).map((o) => o.id)], [200, ["acme"]], "read falls back to workspace.json");
  const put = await call(u, "PUT", "/v1/workspace", { tok: OWNER, body: { account: { name: "me" }, orgs: [{ id: "acme", name: "Acme 2", projects: [{ id: "p", name: "P", repos: ["acme/api"] }] }] } });
  eq([put.status, put.json.code, Object.keys(put.json).sort()], [503, "workspace_unconfirmed", ["action", "code", "error", "plain", "raw", "who_fixes"]], "refused: the answer holds the error and its plain parts, and no workspace data");
  ok(!readFileSync(join(T, "workspace.json"), "utf8").includes("Acme 2"), "nothing written");
  ok(/workspace access could not be checked/.test(String(u.db.$client.query("select detail from actions where kind = 'workspace.save' order by id desc").get()?.detail)), "the store failure is recorded");
  u.close();
});
await leg("review 2: a previously valid scoped token fails closed with the tenancy tables gone", async () => {
  const u = mk({ token: OWNER, tenancy: true });
  try {
    const k = tenants(u.db);
    const runs = () => call(u, "GET", "/v1/runs", { tok: k.alice.token });
    await seed(u, OWNER);
    const before = await runs();
    eq([before.status, before.json.total], [200, 1], "scoped access before losing the tenancy tables");
    for (const tb of ["api_tokens", "team_members", "memberships", "project_repos", "projects", "teams", "users", "orgs"])
      u.db.$client.exec(`drop table if exists ${tb}`);
    const denied = await runs();
    ok([401, 403, 500, 503].includes(denied.status) && typeof denied.json?.error === "string" &&
      !("runs" in denied.json) && !["ra1", "rb1", "rn1", "rf1"].some(id => denied.text.includes(id)),
      "a scoped request gets only a refusal or store error");
  } finally { u.close(); }
});
await leg("missing tenancy: only a fresh machine-owner start can create an isolated run and Change", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db.$client;
  try {
    tenants(u.db);
    await seed(u, OWNER);
    const send = (run: string, tok = OWNER, source = "srcF", event = started(run, "acme/api"), peer?: string) =>
      call(u, "POST", "/v1/ingest", { tok, peer, body: { source, run_id: run, events: [event] } });
    const counts = () => ["sources", "events", "runs", "changes"].map(table => db.query(`select count(*) n from ${table}`).get().n);
    const held = async (reply: ReturnType<typeof send>, why: string) => eq((await reply).status, 403, why);
    const before = counts();
    db.exec("drop table project_repos");
    eq((await send("rf1")).status, 500, "a partial schema remains a store error");
    eq(counts(), before, "partial schema writes nothing");
    for (const tb of ["api_tokens", "team_members", "memberships", "projects", "teams", "users", "orgs"])
      db.exec(`drop table ${tb}`);
    db.exec("create view orgs as select 'acme' as id, 1 as owner");
    try {
      eq((await send("rf1")).status, 500, "a shadow relation is not proof that tenancy is absent");
    } finally { db.exec("drop view orgs"); }
    const now = new Date().toISOString();
    db.query("insert into queue_items (id,kind,ref,request,state,created_at,updated_at) values ('q-test-legacy','start','x','{}','leased',?,?)").run(now, now);
    const token = ten.mintRunToken(OWNER, "q-test-legacy", new Date(Date.now() + 60000));
    ok(token, "fixture worker has an active run token");
    await held(send("rf1", token, "srcF", started("rf1")), "a run token cannot use machine-owner fallback even without a repo");
    await held(send("rf1", OWNER, "srcF", started("rf1"), "192.0.2.10"), "the owner bearer and a loopback Host cannot substitute for a loopback socket peer");
    await held(send("ra1", OWNER, "srcA", ev("ra1", 2, "stage.started", {})), "an existing scoped run cannot be appended");
    await held(send("rf1", OWNER, "srcF", ev("rf1", 0, "run.started", { change_id: "ra1" })), "an existing Change cannot be adopted");
    eq(counts(), before, "refusals leave no event, run, source or Change");
    eq(db.query("select org_id from runs where run_id='ra1'").get(), { org_id: "acme" }, "original tenant preserved");
    const accepted = await send("rf1");
    eq([accepted.status, accepted.json.accepted], [200, 1], "owner starts one new run");
    eq(db.query("select r.org_id as run_org, c.org_id as change_org from runs r join changes c on r.change_id=c.change_id where r.source_id='srcF' and r.run_id='rf1' and c.change_id='rf1'").all(),
      [{ run_org: null, change_org: null }], "both projections exist without assigning an organisation");
    const after = counts();
    eq(after, before.map(n => n + 1), "one source, event, run and Change");
    await held(send("rf1"), "fallback cannot be used again on an existing stream");
    eq(counts(), after, "no duplicate write");
    db.query("update sources set last_seen = ? where id = 'srcA'").run("2026-01-01T00:00:00.000Z");
    const sourcesBefore = db.query("select id, first_seen, last_seen from sources order by id").all();
    const sameSource = await send("rf2", OWNER, "srcA");
    eq([sameSource.status, sameSource.json.accepted], [200, 1], "a fresh standalone run can refer to an existing source");
    eq(counts(), [after[0], after[1] + 1, after[2] + 1, after[3] + 1], "only the new event, run and Change are written");
    eq(db.query("select id, first_seen, last_seen from sources order by id").all(), sourcesBefore,
      "the existing source and unrelated source timestamps stay untouched");
  } finally { u.close(); }
});

await leg("missing tenancy: a LAN listener cannot use the machine-owner fallback", async () => {
  const u = mk({ token: OWNER, tenancy: true, loopbackOnly: false }), db = u.db.$client;
  try {
    await seed(u, OWNER);
    for (const tb of ["api_tokens", "team_members", "memberships", "project_repos", "projects", "teams", "users", "orgs"])
      db.exec(`drop table ${tb}`);
    const refused = await call(u, "POST", "/v1/ingest", { tok: OWNER,
      body: { source: "srcF", run_id: "rf-lan", events: [started("rf-lan")] } });
    eq([refused.status, db.query("select id from sources where id='srcF'").get()], [403, null],
      "even an actual loopback peer with the owner bearer cannot use the fallback on a LAN listener");
  } finally { u.close(); }
});
// ---------------------------------------------------------------------------------------------------------------------------------------------
// The tamper check (server/integrity.ts). Plants, each restored: the file as it was before (a first completion ends the run); endOf takes any completion as
// resumable; the two seal checks dropped; keyed always true (the no-key run reads tampered); the rules left out of the fingerprint (the stored-row leg).
const { createPublicKey, generateKeyPairSync, sign } = await import("node:crypto");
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
await sqliteLeg("migration-order", "migration order with lane A1: a store at 0008, at 0009 only, and a fresh one each end with 0009 and 0010 applied, old rows kept", async () => {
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

await leg("a permission taken away and given back never revives what was agreed before: removal, demotion, scope, team, pruning, and the upgrade boundary", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client;
  tenants(db);
  const newest = (who: string) => sq.query("select id, actor from actions where org_id = 'acme' and target = ? and kind = 'member.scope' and result = 'ok' order by id desc limit 1").get(who) as { id: number; actor: string } | null;
  const role = (r: string) => ten.setMembership(db, { orgId: "acme", userId: "alice", role: r });
  const agree = () => sq.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'user:ada@acme', 'member.scope', 'alice', 'ok', 'acme') returning id").get(new Date().toISOString()) as { id: number };
  const revived = (g: { id: number }) => newest("alice")!.id === g.id || !ten.consentWithdrawn(sq, "acme", "alice", g.id);
  role("operator");
  let g = agree();
  role("operator"); role("admin");
  ok(revived(g), "the same role again, or a wider one, takes nothing away");
  role("operator"); g = agree();
  role("viewer"); role("operator");
  ok(revived(g) === false, "demoted and promoted back");
  eq(newest("alice")!.actor, ten.AUTHORITY_ACTOR, "the newest grant is the Hub's own, which no hold matches");
  g = agree();
  const at = new Date().toISOString();
  ten.removeMembership(db, { orgId: "acme", userId: "alice", at: new Date(at) }); role("operator");
  ok(!revived(g), "removed and added back");
  ok(ten.consentWithdrawn(sq, "acme", "alice", at), "a consent in the same millisecond counts as withdrawn");
  holdTo(db, { org: "acme", userId: "alice", teams: [], repos: ["acme/api"], by: "ada" });
  g = agree();
  const hold = (...args: string[]) => ten.runTenancyCommand(db, ["scope", "acme", "alice", ...args], { out: () => {}, err: () => {} });
  eq(hold("--repo", "acme/api"), 0, "the same hold again");
  ok(revived(g), "an unchanged re-save withdraws nothing");
  let why = "";
  eq(ten.runTenancyCommand(db, ["scope", "acme", "alice", "--whole", "--repo", "acme/api"], { out: () => {}, err: (x: string) => { why += x; } }), 1, "a real conflict still fails");
  ok(why.includes("--whole gives everything back") && revived(g), `with its reason, changing nothing: ${why}`);
  eq([hold("--whole"), hold("--repo", "acme/api")], [0, 0], "scope taken off and set again");
  ok(!revived(g), "scope rows deleted and inserted again");
  const group = putGroup(db, "acme", null, { name: "builders", members: [] })!;
  putPerson(db, "acme", { userId: "gil", active: true });
  putGroup(db, "acme", group.id, { name: "builders", members: ["gil"] });
  const since = (sq.query("select coalesce(max(id), 0) n from actions").get() as { n: number }).n;
  putGroup(db, "acme", group.id, { name: "builders", members: [] }); putGroup(db, "acme", group.id, { name: "builders", members: ["gil"] });
  ok(ten.consentWithdrawn(sq, "acme", "gil", since), "left a group and came back");
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts"));
  eq(setRetention(sq, "acme", { audit: 1 }, "test"), null, "retention set");
  applyRetention(sq, new Date(Date.now() + 10 * 86_400_000));
  ok(!revived(g) && newest("alice")?.actor === ten.AUTHORITY_ACTOR, "pruning keeps every withdrawal");
  const decided = ["delivery.merge_asked", "delivery.merge_withdrawn", "queue.goal_closed_unknown", "learning.production_repair_authorized", "learning.production_example", "learning.production_example_erased"];
  for (const kind of decided) sq.query("insert into actions (ts, actor, kind, target, result, org_id) values ('2020-01-01T00:00:00.000Z', 'owner', ?, 'x', 'ok', 'acme')").run(kind);
  applyRetention(sq, new Date(Date.now() + 10 * 86_400_000));
  eq(decided.filter((kind) => sq.query("select 1 from actions where kind = ?").get(kind)), decided, "retention keeps who decided");
  sq.query("delete from actions where kind = 'authority.boundary' or actor = ?").run(ten.AUTHORITY_ACTOR);
  g = agree();
  ten.ensureOwnerTenant(db, "owner");
  ok(!revived(g), "the first start of this version carries no earlier consent over");
  const count = () => (sq.query("select count(*) n from actions where actor = ?").get(ten.AUTHORITY_ACTOR) as { n: number }).n;
  const once = count(); ten.ensureOwnerTenant(db, "owner"); eq(count(), once, "the boundary is drawn once");
});

await leg("a person held to one repository reads no card, note or shared view of another, and still gets their own", async () => {
  const { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const tokens: string[] = [];
  const hub = (slug: string) => {
    const u = mk({ token: OWNER, tenancy: true }), db = u.db, dir = join(T, `app-${n}`, "repo");
    for (const a of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) eq(Bun.spawnSync(["git", "-C", dir, ...a]).exitCode, 0, `git ${a[0]}`);
    // a delivery file that cannot be read is enough for a card of this repository
    mkdirSync(join(shipRecordDir(dir), "deliver"), { recursive: true }); writeFileSync(join(shipRecordDir(dir), "deliver", "1.json"), "not a record");
    tenants(db); ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/web"] });
    ten.setMembership(db, { orgId: "acme", userId: "alice", role: "operator" }); // a member may not start work, so is shown no delivery card
    holdTo(db, { org: "acme", userId: "alice", teams: [], repos: ["acme/api"], by: "ada" });
    tokens.push(ten.createToken(db, { orgId: "acme", name: "alice-held", userId: "alice" }).token, ten.createToken(db, { orgId: "acme", name: "ada-whole", userId: "ada" }).token);
    return u;
  };
  const own = hub("acme/api"), other = hub("acme/web");
  const needs = async (u: App, tok: string) => (await call(u, "GET", "/v1/needs", { tok })).text;
  ok((await needs(own, tokens[0]!)).includes("delivery:review:acme/api"), "their own delivery card shows");
  ok((await needs(other, tokens[3]!)).includes("delivery:review:acme/web"), "the card is there for a whole member");
  ok(!(await needs(other, tokens[2]!)).includes("acme/web"), "and names nothing to the held one");

  const sq = other.db.$client, at = new Date().toISOString();
  const put = await call(other, "PUT", "/v1/estate/rules", { tok: tokens[3], body: { key: "runtime:node", version: "20" } });
  const rule = (put.json.rules as { id: string }[])[0]!.id;
  sq.query("insert into estate_starts (id, org_id, rule_id, wide_id, repos, by, at, state, note) values ('es-1', 'acme', ?, null, '[\"acme/web\"]', 'the rule, turned on by ada', ?, 'refused', 'acme/web could not be opened')").run(rule, at);
  ok((await call(other, "GET", "/v1/estate", { tok: tokens[3] })).text.includes("acme/web could not be opened"), "a whole member reads the note");
  ok(!(await call(other, "GET", "/v1/estate", { tok: tokens[2] })).text.includes("acme/web could not be opened"), "no note or alone text");

  eq((await call(other, "PUT", "/v1/views", { tok: tokens[3], body: { page: "work", name: "web only", query: { repo: "acme/web" }, shared: true } })).status, 200, "shared");
  ok(!(await call(other, "GET", "/v1/views", { tok: tokens[2] })).text.includes("acme/web"), "no shared view of another repository");
  own.close(); other.close();
});

await leg("a named approver who may not start work gets the one card of their yes, and a person held to a repository gets no button that would be refused", async () => {
  const { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { deliveryIo } = await import(join(CP, "server/routes/ship.ts"));
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, dir = join(T, `app-${n}`, "repo");
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/api.git"]]) eq(Bun.spawnSync(["git", "-C", dir, ...a]).exitCode, 0, `git ${a[0]}`);
  mkdirSync(join(shipRecordDir(dir), "deliver"), { recursive: true }); writeFileSync(join(shipRecordDir(dir), "deliver", "1.json"), "not a record");
  const t = tenants(db), at = "2026-12-22T09:00:00Z";
  const view = { repo: "github.com/acme/api", state: { on: true, targets: ["web"] }, say: "", failing: [], can: [],
    changes: [{ change: "7", title: "Add an export", state: "waiting_for_yes", pr_url: "https://github.com/acme/api/pull/7", steps: [], waits: null }],
    batches: [{ target: "web", commit: "3".repeat(40), target_sha256: "d".repeat(64), changes: ["7"], approvers: ["alice"], say: "" }],
    taken_back: [{ change: "6", pr_url: "https://github.com/acme/api/pull/6", at, say: "Taken back.", revert_url: null, answered: false }] };
  const real = deliveryIo.deliveryAsks;
  deliveryIo.deliveryAsks = () => structuredClone(view) as never;
  try {
    type Card = { id: string; actions: { id: string; method: string; instead: string | null }[] };
    const cards = async (tok: string) => ((await call(u, "GET", "/v1/needs", { tok })).json.queue as Card[]).filter((c) => c.id.startsWith("delivery:"));
    const mine = await cards(t.alice.token);
    eq(mine.map((c) => [c.id, c.actions.map((a) => [a.id, a.instead])]), [[`delivery:acme/api:web:${"3".repeat(40)}`, [["put_batch_live", null]]]], "a member who is named gets their card only");
    const press = await call(u, "POST", "/v1/ship/delivery/yes", { tok: t.alice.token, body: { repo: "acme/api", target: "web", commit: "3".repeat(40), target_sha256: "d".repeat(64), digest: "0".repeat(64), confirm: "production" } });
    eq([press.status, press.json.code], [409, "batch_changed"], "the route takes their role, and still checks what they saw");
    eq((await cards(t.vic.token)).length, 0, "a viewer gets none");
    view.batches[0]!.approvers = ["ada"];
    eq(await cards(t.alice.token), [], "a member who is not named gets none");
    ten.setMembership(db, { orgId: "acme", userId: "alice", role: "operator" });
    holdTo(db, { org: "acme", userId: "alice", teams: [], repos: ["acme/api"], by: "ada" });
    const operator = ten.createToken(db, { orgId: "acme", name: "alice-operator", userId: "alice" }).token; // a token's scopes are those of the role it was made under
    const held = (await cards(operator)).flatMap((c) => c.actions).filter((a) => a.method === "POST");
    ok(held.length > 0 && held.every((a) => a.instead === "Someone who sees the whole organisation does this."), `held: ${JSON.stringify(held)}`);
    ok((await cards(t.ada.token)).flatMap((c) => c.actions).some((a) => a.id === "wrong_call" && a.instead === null), "a person who sees the whole organisation keeps the button");
  } finally { deliveryIo.deliveryAsks = real; u.close(); }
});

await leg("a handed goal is listed for the person who has it now, on the Hub and in loki queue list, until they start it, and never for the one who had it before", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client;
  tenants(db);
  ten.setMembership(db, { orgId: "acme", userId: "alice", role: "operator" });
  const { handOver } = await import(join(CP, "server/routes/queue.ts"));
  const { runQueue } = await import(join(ROOT, "loki-ts/src/commands/queue.ts"));
  const goal = (id: string, by: string, state = "queued", at = new Date().toISOString()) => sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'goal', 'acme/api', ?, ?, ?, ?, ?, ?, 'acme')")
    .run(id, id, JSON.stringify({ by, local_goal: { agreement: { goal_sha256: "b".repeat(64) } } }), id, state, at, at);
  const token = (userId: string) => ten.createToken(db, { orgId: "acme", name: `${userId}-handed`, userId }).token;
  const alice = token("alice"), ada = token("ada");
  const listed = async (tok: string) => ((await call(u, "GET", "/v1/queue/items?handed_to=me", { tok })).json.items as { id: string }[]).map((i) => i.id);
  goal("h-past", "alice", "done", "2020-01-01T00:00:00.000Z");
  goal("h-old", "alice", "queued", "2020-01-02T00:00:00.000Z");
  eq(handOver(sq, "h-old", { to: "ada" }).status, 200, "alice to ada");
  eq([await listed(ada), await listed(alice)], [["h-old"], []], "the receiver's, not the earlier holder's");
  goal("h-new", "ada");
  eq(await listed(ada), [], "started by the receiver");
  eq(handOver(sq, "h-new", { to: "alice" }).status, 200, "back to alice before planning");
  eq([await listed(alice), await listed(ada)], [["h-new"], []], "handed back, with older requests of the same text by alice");
  let said = "";
  const fetchImpl = (async (url: string, init: RequestInit) => u.app.fetch(new Request(url, { ...init, headers: { ...(init.headers as Record<string, string>), host: "127.0.0.1" } }), LOOP)) as unknown as typeof fetch;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LOKI_QUEUE: "control", LOKI_CONTROL_URL: "http://127.0.0.1:9", LOKI_CONTROL_TOKEN: alice };
  await runQueue(["list"], { lokiDir: join(T, "handed-cli"), out: (s: string) => { said += s; }, err: () => {}, control: { env, fetchImpl, cwd: T } });
  ok(said.includes("Handed to you: acme/api (h-new), from ada"), `loki queue list with their own token: ${said}`);
  goal("h-third", "alice");
  for (const state of ["queued", "cancelled", "done"]) {
    sq.query("update queue_items set state = ? where id = 'h-third'").run(state);
    eq(await listed(alice), [], `started, then ${state}`);
  }
  u.close();
});

await leg("handed_to=me lists a goal for the person who has it now and nobody else, until they start it in that repository", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client, k = tenants(db);
  const { handOver } = await import(join(CP, "server/routes/queue.ts"));
  ten.createUser(db, { id: "cyd" }); ten.setMembership(db, { orgId: "acme", userId: "cyd", role: "operator" });
  const cyd = ten.createToken(db, { orgId: "acme", name: "cyd-laptop", userId: "cyd" }).token;
  const goal = (id: string, by: string, repo = "acme/api") => sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'goal', ?, ?, ?, ?, 'queued', ?, ?, 'acme')")
    .run(id, repo, id, JSON.stringify({ by, local_goal: { agreement: { goal_sha256: "b".repeat(64) } } }), id, new Date().toISOString(), new Date().toISOString());
  const listed = async (tok: string) => ((await call(u, "GET", "/v1/queue/items?handed_to=me", { tok })).json.items as { id: string }[]).map((i) => i.id);
  const everyone = async () => [await listed(k.alice.token), await listed(k.ada.token), await listed(cyd), await listed(k.vic.token), await listed(k.bob.token), await listed(OWNER)];
  goal("g-goes", "alice");
  eq(handOver(sq, "g-goes", { to: "ada" }).status, 200, "A to B");
  eq(await everyone(), [[], ["g-goes"], [], [], [], []], "only the recipient sees it");
  eq(handOver(sq, "g-goes", { to: "cyd" }).status, 200, "B to C");
  eq(await everyone(), [[], [], ["g-goes"], [], [], []], "only the last recipient sees it");
  goal("g-elsewhere", "cyd", "acme/web");
  eq(await listed(cyd), ["g-goes"], "the same words in another repository are not its start");
  goal("g-started", "cyd");
  eq(await listed(cyd), [], "their own start of the same goal in that repository takes it off the list");
  u.close();
});

await leg("a goal handed over and started again refuses a second handover of the old request and names the new one", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, at = new Date().toISOString();
  tenants(db);
  const { handOver } = await import(join(CP, "server/routes/queue.ts"));
  const goal = (id: string, by: string) => sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'goal', 'acme/api', ?, ?, ?, 'queued', ?, ?, 'acme')")
    .run(id, id, JSON.stringify({ by, local_goal: { agreement: { goal_sha256: "a".repeat(64) } } }), id, at, at);
  goal("g-old", "alice");
  eq(handOver(sq, "g-old", { to: "ada" }).status, 200, "handed over");
  goal("g-new", "ada");
  const again = handOver(sq, "g-old", { to: "alice" });
  eq([again.status, again.body.code, String(again.body.error).includes("g-new")], [409, "handed_over", true], "the old request names the new one");
  u.close();
});

await leg("a handed goal shows only inside the person's repositories, the new request names the old one, and a long repository list still reads", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client, at = new Date().toISOString();
  tenants(db);
  const { handOver } = await import(join(CP, "server/routes/queue.ts"));
  const { workspaceWriterDigest } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  // 30 repositories of long names: more than the audit row keeps
  const many = Array.from({ length: 30 }, (_, i) => `acme/${"service-".repeat(8)}${String(i).padStart(2, "0")}`);
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/web", ...many] });
  ten.setMembership(db, { orgId: "acme", userId: "alice", role: "operator" });
  const goal = (id: string, repo: string, by: string, words: string) => sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'goal', ?, ?, ?, ?, 'queued', ?, ?, 'acme')")
    .run(id, repo, id, JSON.stringify({ by, local_goal: { agreement: { goal_sha256: words.repeat(64) } } }), id, at, at);
  goal("g-api", "acme/api", "vic", "a"); goal("g-web", "acme/web", "vic", "b"); goal("g-many", many[0]!, "vic", "c"); goal("g-none", "acme/api", "vic", "d");
  const members = many.map((repo, i) => ({ alias: i ? `r${String(i).padStart(2, "0")}` : ".", host: "github.com", repo, base_ref: "refs/heads/main", base_sha: "1".repeat(40), start_sha: "1".repeat(40) }));
  sq.query("insert into queue_operation_keys (digest, start_receipt) values (?, ?)").run(sha256(JSON.stringify(["loki.goal.writer-grant/1", "g-many"])),
    JSON.stringify({ members, workspace_sha256: workspaceWriterDigest(members), workspace_checkout_sha256: "2".repeat(64), access_sha256: "3".repeat(64) }));
  for (const id of ["g-api", "g-web", "g-many"]) eq(handOver(sq, id, { to: "alice" }).status, 200, `handed over ${id}`);
  const tok = ten.createToken(db, { orgId: "acme", name: "alice-handed", userId: "alice" }).token;
  const get = async (path: string) => (await call(u, "GET", path, { tok })).json;
  const mine = async () => ((await get("/v1/queue/items?handed_to=me")).items as { id: string }[]).map((i) => i.id).sort();
  eq(await mine(), ["g-api", "g-many", "g-web"], "all three before the hold, the long list among them");
  holdTo(db, { org: "acme", userId: "alice", teams: [], repos: ["acme/api"], by: "ada" });
  eq(await mine(), ["g-api"], "held to one repository: no handed goal outside it");
  goal("g-new", "acme/api", "alice", "a");
  eq(((await get("/v1/queue/items/g-new")).handovers as { item: string }[] | undefined)?.map((h) => h.item), ["g-api"], "the new request names the old item");
  const none = await get("/v1/queue/items/g-none");
  eq([(none.item as { id: string }).id, "handovers" in none], ["g-none", false], "never handed over: no handovers field");
  u.close();
});

await leg("the team table counts a team's own organisation, as its page does, for a repository two organisations list", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, at = "2026-12-10T00:00:00Z";
  tenants(db);
  const { metering } = await import(join(CP, "server/routes/cost.ts"));
  ten.createTeam(db, { orgId: "acme", id: "core" }); ten.createTeam(db, { orgId: "beta", id: "web" });
  db.insert(schema.teamRepos).values([{ orgId: "acme", teamId: "core", repo: "acme/api" }, { orgId: "beta", teamId: "web", repo: "acme/api" }]).run();
  const sq = db.$client;
  sq.query("insert into runs (source_id, run_id, org_id, origin_repo, started_at, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', 'r1', 'acme', 'acme/api', ?, 2, 0, 1, 1, 0, 0, 0, 0)").run(at);
  const rows = metering(db, "team", "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z").rows.map((r: Record<string, unknown>) => [r.team, r.runs]);
  eq(rows, [["acme/core", 1]], "the other organisation's team of the same repository counts none of it");
  u.close();
});

await leg("what is said after a removal or an upgrade is what happened", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, own = ten.ownerOrg(db)!, at = new Date().toISOString();
  ten.addProjectRepos(db, { orgId: own, repos: ["me/solo"] });
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('q-own', 'start', 'me/solo', 'me/solo#1', '{}', 'q-own', 'queued', ?, ?, ?)").run(at, at, own);
  let said = "";
  eq(ten.runTenancyCommand(db, ["org", "repos", own, "--remove", "me/solo"], { out: (x: string) => { said += x; }, err: () => {} }), 0, "removed");
  ok(said.includes("1 open item(s) for them stay with this organisation and still run"), `the owner's work is not held: ${said}`);
  ok(said.includes("Their past runs, changes and figures stay with this organisation.") && !said.includes("Hub owner's organisation"), `nothing left or came back: ${said}`);
  tenants(db);
  ten.withdrawConsent(db, "acme", "alice", "recorded before this Hub kept withdrawals");
  eq(ten.onlyBeforeRecords(sq, "acme", "alice", at), true, "only the upgrade boundary");
  ten.withdrawConsent(db, "acme", "alice", "role lowered");
  eq(ten.onlyBeforeRecords(sq, "acme", "alice", at), false, "a real withdrawal");
  u.close();
});

await leg("deleting an organisation removes what its runners sent to the Hub, and no one else's", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db;
  tenants(db); await seed(u, OWNER);
  // a Postgres Hub has no store folder beside its database: what runners send is kept in the home's own
  const store = process.env.LOKI_TEST_PG ? join(process.env.HOME!, ".loki", "control") : join((db.$client as unknown as { filename: string }).filename, "..");
  const at = (source: string, run: string) => join(store, "seen", source, run);
  for (const [s, r] of [["srcA", "ra1"], ["srcB", "rb1"]] as const) { mkdirSync(at(s, r), { recursive: true }); writeFileSync(join(at(s, r), "seen.json"), "{}"); }
  const gone = ten.deleteOrg(db, { org: "acme", by: "cli:test", env: {}, confirm: "acme" });
  eq([gone.folders, existsSync(at("srcA", "ra1")), existsSync(at("srcB", "rb1"))], [{ removed: 1, left: [] }, false, true], "only its own folder");
  u.close();
});

await leg("deleting an organisation: a dry run, refusals, one typed confirmation, a record that stays, and a table nobody classified stops it", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, own = ten.ownerOrg(db)!;
  tenants(db);
  const del = (o: { org?: string; confirm?: string; env?: NodeJS.ProcessEnv } = {}) => ten.deleteOrg(db, { org: "acme", by: "cli:test", env: {}, ...o });
  const refused = (o: Parameters<typeof del>[0]) => { try { del(o); return ""; } catch (e) { return (e as Error).message; } };
  const n = (t: string, org = "acme") => (sq.query(`select count(*) n from ${t} where org_id = ?`).get(org) as { n: number }).n;
  const dry = del();
  eq([dry.deleted, dry.blocked, dry.tables.find((x: { table: string }) => x.table === "memberships")?.rows, n("memberships")], [false, [], 3, 3], "a dry run counts and changes nothing");
  ok(refused({ org: own, confirm: own }).includes("cannot be deleted"), "the Hub's own organisation");
  ok(refused({ confirm: "acm" }).includes("--confirm"), "the id typed exactly");
  ok(refused({ confirm: "acme", env: { LOKI_E10_STAGE: "build" } }).includes("agent"), "an agent's session");
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('q-del', 'start', 'acme/api', 'acme/api#1', '{}', 'del', 'leased', ?, ?, 'acme')").run(new Date().toISOString(), new Date().toISOString());
  ok(refused({ confirm: "acme" }).includes("leased"), "leased work");
  sq.query("update queue_items set state = 'queued', held_cause = 'unknown_act' where id = 'q-del'").run();
  ok(refused({ confirm: "acme" }).includes("unconfirmed"), "an unconfirmed effect");
  sq.query("delete from queue_items where id = 'q-del'").run();
  sq.query("create table stray (x text)").run();
  ok(refused({ confirm: "acme" }).includes("stray"), "an unclassified table stops it");
  eq(n("memberships"), 3, "every refusal left the organisation whole");
  sq.query("drop table stray").run();
  // saved request values: one of each way of being this organisation's, one of another organisation, one that names none
  const hex = (c: string) => c.repeat(64), act = sq.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, 'owner', 'learning.production_repair_authorized', 'program-x', ?, null, 'acme')");
  act.run(new Date().toISOString(), hex("a"));
  const keep = sq.query("insert into queue_operation_keys (digest, start_receipt) values (?, ?)");
  keep.run("production", JSON.stringify({ authorized: [{ sha256: hex("a"), target: "prod" }], examples: [] }));
  keep.run("receipt", JSON.stringify({ state: "accepted", mode: "wide", repo: "acme/api" }));
  keep.run(hex("a"), JSON.stringify({ binding: "kept-by-key" }));
  keep.run("other", JSON.stringify({ repo: "beta/web" }));
  keep.run("nobody", JSON.stringify({ note: "no organisation named" }));
  keep.run("both", JSON.stringify({ repo: "acme/api", from: "beta/web" }));
  eq(del().receipts, { cleared: 3, untied: 1, shared: 1 }, "the dry run counts what it can tie, what it cannot, and what another organisation needs");
  const done = del({ confirm: "acme" });
  eq([done.deleted, done.receipts], [true, { cleared: 3, untied: 1, shared: 1 }], "deleted, and it says what stays");
  eq(sq.query("select digest from queue_operation_keys where start_receipt is null and digest in ('production', 'receipt', ?, 'other', 'nobody', 'both') order by digest").all(hex("a")), [{ digest: hex("a") }, { digest: "production" }, { digest: "receipt" }], "keys stay, values go");
  eq([n("memberships"), n("api_tokens"), n("project_repos"), n("actions"), n("memberships", "beta")], [0, 0, 0, 0, 1], "only this organisation");
  eq(sq.query("select count(*) n from users where id in ('alice', 'bob')").get(), { n: 1 }, "people of no other organisation go; others stay");
  const kept = sq.query("select org_id, actor, target, detail from actions where kind = 'tenancy.org.deleted'").get() as { org_id: string; actor: string; target: string; detail: string };
  ok(JSON.parse(kept.detail).saved_values_untied === 1, "the record counts what stayed");
  eq([kept.org_id, kept.actor, kept.target, Object.values(JSON.parse(kept.detail)).every((v) => typeof v === "number")], [own, "cli:test", "acme", true], "who deleted what, counts only");
});

await leg("disconnecting: a removed person's devices and chat link go, a removed repository's open work is held where it was asked for, and both say what stays", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client;
  tenants(db);
  const at = new Date().toISOString(), one = (q: string) => sq.query(q).get();
  sq.query("insert into push_subs (id, org_id, person, endpoint, label, at, ends) values ('p1', 'acme', 'alice', 'https://push.example/1', 'phone', ?, 1)").run(at);
  sq.query("insert into chat_people (org_id, adapter, chat_user, person, by, at) values ('acme', 'slack', 'U1', 'alice', 'owner', ?)").run(at);
  for (const [id, by] of [["q-a", "alice"], ["q-b", "vic"]]) sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'start', 'acme/api', 'acme/api#1', ?, ?, 'queued', ?, ?, 'acme')").run(id, JSON.stringify({ by }), id, at, at);
  let said = "";
  const run = (...a: string[]) => { said = ""; return ten.runTenancyCommand(db, a, { out: (x: string) => { said += x; }, err: () => {} }); };
  eq(run("member", "remove", "acme", "alice"), 0, "removed");
  eq([one("select count(*) n from push_subs where person = 'alice'"), one("select count(*) n from chat_people where person = 'alice'")], [{ n: 0 }, { n: 0 }], "nothing reaches or speaks for them");
  eq(sq.query("select id, state from queue_items order by id").all(), [{ id: "q-a", state: "cancelled" }, { id: "q-b", state: "queued" }], "their open work is cancelled, and only theirs");
  eq(run("org", "repos", "acme", "--remove", "acme/api"), 0, "repository removed");
  eq(sq.query("select org_id, held_cause from queue_items order by id").all(), [{ org_id: "acme", held_cause: null }, { org_id: "acme", held_cause: "access_refused" }], "held, not handed to the owner; a finished one stays too");
  ok(said.includes("1 open item(s) for them are held"), "it says what stays of the repository");
  const released = await call(u, "POST", "/v1/queue/items/q-b/unhold", { tok: OWNER, body: {} });
  eq([released.status, released.json.code], [409, "repository_left"], "the organisation cannot release work of a repository it no longer has");
  const off = mk({ token: OWNER, tenancy: true }), none = await call(off, "POST", "/v1/queue/items/q-b/unhold", { tok: OWNER, body: {} });
  eq([none.status, none.json?.code], [404, "route_not_served"], "with the queue off the answer is still JSON with a reason");
  off.close();
});

await leg("disconnecting: the command the Organisations page shows, run as written, takes the repository out of the Hub's store and prints what stays", async () => {
  const ui = join(ROOT, "packages/control-plane/ui");
  const { Tenants } = await import(join(ui, "src/components/Admin.tsx"));
  const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js")), { createElement } = await import(join(ui, "node_modules/react/index.js"));
  const html = renderToStaticMarkup(createElement(Tenants, { tenants: [{ id: "acme", name: "Acme", owner: false, people: 3, repos: ["acme/api"] }], onAdd: null, onRepo: null }));
  const shown = [...html.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">")).find((c) => c.includes("--remove"));
  ok(shown?.startsWith("loki control tenancy org repos <org> --remove owner/name"), `the page shows no removal command: ${shown}`);

  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client, path = join(T, `app-${n}`, "control.db");
  // the Hub's store as the person names it: the file, or on Postgres its address
  const store = (globalThis as { lokiTestStore?: (p: string) => string }).lokiTestStore?.(path) ?? path;
  tenants(db);
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/two"] });
  const at = new Date().toISOString();
  for (const [id, repo] of [["q-api", "acme/api"], ["q-two", "acme/two"]]) sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'start', ?, ?, ?, ?, 'queued', ?, ?, 'acme')").run(id, repo, `${repo}#1`, JSON.stringify({ by: "vic" }), id, at, at);
  const bin = join(T, "as-written"); mkdirSync(bin, { recursive: true });
  symlinkSync(join(ROOT, "bin/loki"), join(bin, "loki"));
  const { LOKI_CONTROL_DB: _inherited, ...bare } = process.env;
  const typed = (repo: string, flag: boolean) => {
    const command = shown!.replace("<org>", "acme").replace("owner/name", repo) + (flag ? ' --db "$STORE"' : "");
    const r = Bun.spawnSync(["bash", "-c", command], { env: { ...bare, PATH: `${bin}:${bare.PATH}`, STORE: store, ...(flag ? {} : { LOKI_CONTROL_DB: store }) } });
    return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() };
  };
  const mistyped = Bun.spawnSync(["bash", "-c", `${shown!.replace("<org>", "acme").replace("owner/name", "acme/api")} --dry-run`], { env: { ...bare, PATH: `${bin}:${bare.PATH}`, LOKI_CONTROL_DB: store } });
  eq(mistyped.exitCode, 2, `an option the command does not have is refused: ${mistyped.stdout}${mistyped.stderr}`);
  ok(mistyped.stderr.toString().includes("unknown option --dry-run"), `the refusal names the option: ${mistyped.stderr}`);
  eq(sq.query("select count(*) n from project_repos where repo in ('acme/api', 'acme/two')").get(), { n: 2 }, "a refused command removed nothing");
  for (const [repo, flag] of [["acme/api", false], ["acme/two", true]] as const) {
    const r = typed(repo, flag), how = flag ? "with --db" : "with LOKI_CONTROL_DB";
    eq(r.code, 0, `${how}: ${r.said}`);
    ok(r.said.includes("1 open item(s) for them are held"), `${how}, it does not print what stays: ${r.said}`);
  }
  eq(sq.query("select count(*) n from project_repos where repo in ('acme/api', 'acme/two')").get(), { n: 0 }, "both repositories left the Hub's own store");
  eq(sq.query("select id, held_cause from queue_items order by id").all(), [{ id: "q-api", held_cause: "access_refused" }, { id: "q-two", held_cause: "access_refused" }], "their open work is held");
  u.close();
});

await leg("a hold that stops a lease says when the lease was to end, a queued one does not, and both can still be released or cancelled", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client;
  tenants(db);
  const Q = await import(join(CP, "server/routes/queue.ts"));
  const at = new Date().toISOString(), end = "2030-01-02T03:04:05.000Z", said = " The old lease was to end at 2030-01-02 03:04 UTC. Its runner may work until it hears that it lost the item.";
  const add = (id: string, state: "queued" | "leased", until: string | null, by: string, dedupe = id, cause: string | null = null) =>
    sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, lease_owner, lease_token_sha256, lease_expires_at, held_cause, created_at, updated_at, org_id) values (?, 'start', 'acme/api', 'acme/api#1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'acme')")
      .run(id, JSON.stringify({ by }), dedupe, state, state === "leased" ? "r" : null, state === "leased" ? "x" : null, until, cause, at, at);
  const run = (...a: string[]) => ten.runTenancyCommand(db, a, { out: () => {}, err: () => {} });
  const reason = (id: string) => (sq.query("select held_reason from queue_items where id = ?").get(id) as { held_reason: string | null }).held_reason;
  const recorded = (id: string) => JSON.parse((sq.query("select detail from actions where target = ? and kind = 'queue.hold'").get(id) as { detail: string }).detail).reason;
  // a lost provider operation refuses a cancel, leased or waiting for its not-before time
  add("q-p", "leased", end, "alice", "provider-op:1", "unknown_act");
  add("q-n", "queued", end, "alice", "provider-op:2", "unknown_act");
  eq(run("member", "remove", "acme", "alice"), 0, "removed");
  const gone = reason("q-n")!;
  ok(gone.includes("no longer has access") && !gone.includes("old lease"), `a queued item has no lease to speak of: ${gone}`);
  eq([reason("q-p"), recorded("q-p")], [gone + said, gone + said], "access ended on a leased item whose cancel was refused");
  add("q-l", "leased", end, "vic");
  add("q-c", "leased", end, "vic");
  add("q-w", "queued", end, "vic");
  eq(run("org", "repos", "acme", "--remove", "acme/api"), 0, "repository removed");
  eq([reason("q-l"), recorded("q-l"), reason("q-w"), recorded("q-w")], [ten.REPO_LEFT_RUNNING + said, ten.REPO_LEFT_RUNNING + said, ten.REPO_LEFT, ten.REPO_LEFT], "only the leased one says it");
  eq(Q.cancel(sq, "q-c").status, 200, "it can still be cancelled");
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api"] });
  eq([Q.unhold(sq, "q-l").status, reason("q-l")], [200, null], "and released once the repository is back");
  u.close();
});

await leg("a person whose groups stop giving a role loses their running work with it", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, at = new Date().toISOString();
  tenants(db);
  const { putGroup, putPerson, setProvider } = await import(join(CP, "db/people.ts"));
  setProvider(db, "acme", { kind: "oidc", issuer: "https://id.example", client_id: "c", group_roles: { builders: "member" }, base_url: "https://hub.example" });
  putPerson(db, "acme", { userId: "gil", active: true });
  const group = putGroup(db, "acme", null, { name: "builders", members: ["gil"] })!;
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('q-g', 'start', 'acme/api', 'acme/api#2', ?, 'q-g', 'leased', ?, ?, 'acme')").run(JSON.stringify({ by: "gil" }), at, at);
  putGroup(db, "acme", group.id, { name: "builders", members: [] });
  eq(sq.query("select state from queue_items where id = 'q-g'").get(), { state: "cancelled" }, "the running item does not go on");
  u.close();
});

await leg("history stays with the organisation that made it: its runs, Change and card do not follow the repository", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, k = tenants(db);
  const { rebuildRun } = await import(join(CP, "server/runs.ts"));
  const send = async (run: string) => eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcH", run_id: run, events: [
    ev(run, 0, "run.started", { provider: "claude", task_source: "issue", origin_repo: "acme/api", issue_ref: "acme/api#7" }), ev(run, 1, "run.completed", { cost_usd: 1 })] } })).status, 200, run);
  const card = async () => eq((await call(u, "PUT", "/v1/scorecards", { tok: OWNER, body: { repo: "acme/api", rows: [], people: [], unread: 0, open: 0 } })).status, 200, "card");
  await send("h1"); await card();
  eq(ten.runTenancyCommand(db, ["org", "repos", "acme", "--remove", "acme/api"], { out: () => {}, err: () => {} }), 0, "removed");
  ten.addProjectRepos(db, { orgId: "beta", repos: ["acme/api"] });
  await send("h2"); await card(); rebuildRun(db, "srcH", "h1");
  eq(sq.query("select run_id, org_id from runs order by run_id").all(), [{ run_id: "h1", org_id: "acme" }, { run_id: "h2", org_id: "beta" }], "a re-projection keeps the first holder");
  eq(sq.query("select org_id, run_count, cost_usd from changes").all(), [{ org_id: "acme", run_count: 1, cost_usd: 1 }], "one row, its own organisation's runs only");
  eq(sq.query("select org_id from scorecards order by org_id").all(), [{ org_id: "acme" }, { org_id: "beta" }], "each keeps its card");
  eq((await call(u, "GET", "/v1/runs/srcH/h2", { tok: k.bob.token })).status, 200, "the new holder reads its own run");
  const id = (sq.query("select change_id from changes").get() as { change_id: string }).change_id;
  eq((await call(u, "GET", `/v1/changes/${encodeURIComponent(id)}`, { tok: k.bob.token })).json.code, "change_not_found", "and no change row of the other's");
  u.close();
});

await leg("an assignment made by mistake takes none of the owner's history", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, own = ten.ownerOrg(db)!, at = new Date().toISOString();
  tenants(db);
  const send = async (run: string) => eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcO", run_id: run, events: [
    ev(run, 0, "run.started", { provider: "claude", task_source: "issue", origin_repo: "me/solo", issue_ref: "me/solo#4" }), ev(run, 1, "run.completed", { cost_usd: 1 })] } })).status, 200, run);
  await send("o1");
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('q-o', 'start', 'me/solo', 'me/solo#4', '{}', 'q-o', 'queued', ?, ?, ?)").run(at, at, own);
  const run = (...a: string[]) => ten.runTenancyCommand(db, a, { out: () => {}, err: () => {} });
  eq(run("org", "repos", "beta", "--add", "me/solo"), 0, "added");
  eq(sq.query("select org_id from runs union all select org_id from changes union all select org_id from queue_items").all(), [{ org_id: "beta" }, { org_id: "beta" }, { org_id: "beta" }], "a first assignment moves them");
  await send("b1");
  eq(run("org", "repos", "beta", "--remove", "me/solo"), 0, "taken out");
  eq(sq.query("select run_id, org_id from runs order by run_id").all(), [{ run_id: "b1", org_id: "beta" }, { run_id: "o1", org_id: own }], "only what was moved goes back");
  eq(sq.query("select org_id, run_count, cost_usd from changes").all(), [{ org_id: own, run_count: 1, cost_usd: 1 }], "and its Change adds up no run of the other's");
  eq(sq.query("select org_id, held_reason from queue_items").all(), [{ org_id: own, held_reason: null }], "the owner's work is the owner's again");
  u.close();
});

// me/solo has one owner run, one queued item and one card before any assignment
const solo = async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, own = ten.ownerOrg(db)!, at = new Date().toISOString();
  tenants(db);
  const send = async (run: string) => eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcO", run_id: run, events: [
    ev(run, 0, "run.started", { provider: "claude", task_source: "issue", origin_repo: "me/solo", issue_ref: "me/solo#4" }), ev(run, 1, "run.completed", { cost_usd: 1 })] } })).status, 200, run);
  await send("o1");
  sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values ('q-o', 'start', 'me/solo', 'me/solo#4', '{}', 'q-o', 'queued', ?, ?, ?)").run(at, at, own);
  sq.query("insert into scorecards (org_id, repo, body, sent_at, sent_by) values (?, 'me/solo', '{}', '2026-12-01T00:00:00Z', 'suite')").run(own);
  const cli = (...a: string[]) => eq(ten.runTenancyCommand(db, ["org", "repos", "beta", ...a], { out: () => {}, err: () => {} }), 0, a.join(" "));
  const rows = () => sq.query("select 'run' as k, run_id as id, org_id from runs union all select 'item', id, org_id from queue_items union all select 'card', repo, org_id from scorecards where repo = 'me/solo' order by 1, 2").all();
  const owners = () => sq.query("select run_count, cost_usd from changes where org_id = ?").all(own);
  return { u, db, sq, own, send, cli, rows, owners };
};

await leg("assigned, removed, assigned and removed again, the owner ends with exactly its rows and a settled record does nothing", async () => {
  const { u, sq, own, send, cli, rows, owners } = await solo();
  for (const run of ["b1", "b2"]) { cli("--add", "me/solo"); await send(run); cli("--remove", "me/solo"); }
  eq(rows(), [{ k: "card", id: "me/solo", org_id: own }, { k: "item", id: "q-o", org_id: own }, { k: "run", id: "b1", org_id: "beta" }, { k: "run", id: "b2", org_id: "beta" }, { k: "run", id: "o1", org_id: own }], "exactly its rows");
  eq(owners(), [{ run_count: 1, cost_usd: 1 }], "and its Change");
  eq(sq.query("select result, count(*) as n from actions where kind = 'tenancy.history_moved' group by result").all(), [{ result: "returned", n: 2 }], "both records kept, neither pending");
  // a refold would rewrite this count
  sq.query("update changes set run_count = 99 where org_id = ?").run(own);
  cli("--add", "beta/other");
  eq(owners(), [{ run_count: 99, cost_usd: 1 }], "a restamp with nothing to move refolds nothing");
  u.close();
});

await leg("deleting an organisation returns the history an assignment moved there, and deletes what was made after it", async () => {
  const { u, db, sq, own, send, cli, rows, owners } = await solo();
  cli("--add", "me/solo");
  await send("b1");
  const before = rows();
  const runsCounted = (r: ReturnType<typeof ten.deleteOrg>) => r.tables.find((t: { table: string }) => t.table === "runs")!.rows;
  eq(runsCounted(ten.deleteOrg(db, { org: "beta", by: "suite" })), 1, "the dry run counts only what would be deleted");
  eq(rows(), before, "and changes nothing");
  // the same refused write on either store, each in its own trigger form
  if (process.env.LOKI_TEST_PG) sq.exec("create function no_return() returns trigger language plpgsql as $$ begin raise exception 'held for the case'; end $$; create trigger no_return before update of org_id on runs for each row execute function no_return()");
  else sq.exec("create trigger no_return before update of org_id on runs begin select raise(abort, 'held for the case'); end");
  let said = "";
  try { ten.deleteOrg(db, { org: "beta", confirm: "beta", by: "suite" }); } catch (e) { said = (e as Error).message; }
  ok(said.includes("could not be returned to its owner") && said.includes("nothing was deleted"), `refused with why: ${said}`);
  eq(rows(), before, "nothing was deleted or moved");
  sq.exec(process.env.LOKI_TEST_PG ? "drop trigger no_return on runs" : "drop trigger no_return");
  eq(ten.deleteOrg(db, { org: "beta", confirm: "beta", by: "suite" }).deleted, true, "deleted");
  eq(rows(), [{ k: "card", id: "me/solo", org_id: own }, { k: "item", id: "q-o", org_id: own }, { k: "run", id: "o1", org_id: own }], "the earlier rows are the owner's, the later run is gone");
  eq(owners(), [{ run_count: 1, cost_usd: 1 }], "and its Change adds up its own run");
  eq(sq.query("select count(*) as n from changes where org_id = 'beta'").get(), { n: 0 }, "none left behind");
  u.close();
});

await leg("a person held to some repositories reaches the goal choices, and reads only their own", async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true, loopbackOnly: false }), before = process.env.LOKI_HUB_GOALS;
  try {
    process.env.LOKI_HUB_GOALS = "1";
    const k = tenants(u.db);
    ten.addProjectRepos(u.db, { orgId: "acme", repos: ["acme/other"] });
    ten.setMembership(u.db, { orgId: "acme", userId: "alice", role: "operator" });
    eq((await call(u, "PUT", "/v1/org/members/alice/scope", { tok: k.ada.token, body: { repos: ["acme/api"], teams: [] } })).status, 200, "held to one repository");
    const own = ten.createToken(u.db, { orgId: "acme", name: "alice-goals", userId: "alice" }).token;
    const r = await call(u, "GET", "/v1/goal-options", { tok: own });
    eq(r.status, 200, `offered: ${JSON.stringify(r.json)}`);
    eq((r.json.destinations as { repo: string }[]).map((d) => d.repo), ["acme/api"], "only theirs");
  } finally {
    if (before === undefined) delete process.env.LOKI_HUB_GOALS; else process.env.LOKI_HUB_GOALS = before;
    u.close();
  }
});

await leg("a repository removed while the other organisation's worker runs the owner's item starts no second run", async () => {
  const { u, sq, own, cli } = await solo();
  const Q = await import(join(CP, "server/routes/queue.ts"));
  cli("--add", "me/solo");
  const leased = Q.lease(sq, { owner: "beta-worker" }, { org: "beta" }).body;
  eq(leased.item?.id, "q-o", "beta's worker has it");
  const until = (sq.query("select lease_expires_at from queue_items where id = 'q-o'").get() as { lease_expires_at: string }).lease_expires_at;
  cli("--remove", "me/solo");
  const why = `${ten.RETURNED_RUNNING} The old lease was to end at ${until.slice(0, 10)} ${until.slice(11, 16)} UTC. Its runner may work until it hears that it lost the item.`;
  const held = () => sq.query("select org_id, held_reason from queue_items where id = 'q-o'").get();
  eq(held(), { org_id: own, held_reason: why }, "the hold says when the old lease was to end");
  eq(JSON.parse((sq.query("select detail from actions where target = 'q-o' and kind = 'queue.hold'").get() as { detail: string }).detail).reason, why, "and so does the record");
  eq(sq.query("select org_id, state, held_cause, lease_token_sha256 from queue_items").all(), [{ org_id: own, state: "queued", held_cause: "unknown_act", lease_token_sha256: null }], "fenced, and the owner's");
  eq(Q.heartbeat(sq, "q-o", { lease_token: leased.lease_token, lease_epoch: leased.lease_epoch }).status, 409, "that worker is refused");
  eq([Q.lease(sq, { owner: "w" }, { org: own }).body.item, Q.lease(sq, { owner: "w2" }, {}).body.item], [null, null], "no second run");
  eq(sq.query("select kind, org_id from actions where target = 'q-o' and kind = 'queue.hold'").all(), [{ kind: "queue.hold", org_id: own }], "and it is recorded");
  ten.addProjectRepos(u.db, { orgId: "acme", repos: ["me/solo"] });
  eq(held(), { org_id: "acme", held_reason: why }, "a third organisation gets the item with the same words");
  ok(!why.includes("this organisation") && !why.includes("beta"), `the words name no holder: ${why}`);
  eq([Q.unhold(sq, "q-o").status, held()], [200, { org_id: "acme", held_reason: null }], "and it can be released");
  u.close();
});

// The page's disconnect (DELETE /v1/orgs/:id/repos) says where the owner's work is once the repository is theirs again.
const disconnect = async (u: ReturnType<typeof mk>, org: string, repo: string, tok: string = OWNER) => {
  const r = await call(u, "DELETE", `/v1/orgs/${org}/repos?repo=${encodeURIComponent(repo)}`, { tok, body: {} });
  return { ...r, remains: (r.json?.remains ?? []) as string[] };
};
const OPEN_BACK = "open item(s) for them are under the Hub owner's organisation, not held,", HELD_BACK = "held item(s) for them are under the Hub owner's organisation", GOES_BACK = "when they were assigned goes back to it.";

await leg("disconnecting an assigned repository gives the owner's queued item back and counts it as open and not held", async () => {
  const { u, sq, own, cli } = await solo();
  cli("--add", "me/solo");
  const r = await disconnect(u, "beta", "me/solo");
  eq(r.status, 200, r.text);
  eq(sq.query("select org_id, state, held_reason from queue_items").all(), [{ org_id: own, state: "queued", held_reason: null }], "the item is the owner's");
  ok(r.remains.some((l) => l.startsWith(`1 ${OPEN_BACK}`)) && !r.remains.some((l) => l.includes(HELD_BACK)), JSON.stringify(r.remains));
  ok(r.remains.at(-1)!.includes(GOES_BACK), `the closing line: ${r.remains.at(-1)}`);
  u.close();
});

await leg("disconnecting an assigned repository with a leased item leaves it held under the owner and counts it as held", async () => {
  const { u, sq, own, cli } = await solo();
  const Q = await import(join(CP, "server/routes/queue.ts"));
  cli("--add", "me/solo");
  eq(Q.lease(sq, { owner: "beta-worker" }, { org: "beta" }).body.item?.id, "q-o", "beta's worker has it");
  const r = await disconnect(u, "beta", "me/solo");
  eq(r.status, 200, r.text);
  eq(sq.query("select org_id, state, held_cause from queue_items").all(), [{ org_id: own, state: "queued", held_cause: "unknown_act" }], "held under the owner");
  ok(r.remains.some((l) => l.startsWith(`1 ${HELD_BACK}`)) && !r.remains.some((l) => l.includes(OPEN_BACK)), JSON.stringify(r.remains));
  u.close();
});

await leg("only the Hub's owner disconnects a repository, and with nothing returned no line speaks of the owner's items", async () => {
  const u = mk({ token: OWNER, tenancy: true }), k = tenants(u.db);
  const refused = await disconnect(u, "beta", "beta/web", k.bob.token);
  eq([refused.status, refused.json.code, ten.orgRepos(u.db, "beta")], [403, "scope_missing", ["beta/web"]], "that organisation's own admin token");
  const r = await disconnect(u, "beta", "beta/web");
  eq([r.status, ten.orgRepos(u.db, "beta")], [200, []], r.text);
  ok(r.remains.length > 0 && !r.remains.some((l) => l.includes(OPEN_BACK) || l.includes(HELD_BACK)), JSON.stringify(r.remains));
  u.close();
});

// An organisation with everything a disconnect touches: a queued and a leased item, a team and two held people, and a past run.
const working = async () => {
  const u = mk({ token: OWNER, tenancy: true, queue: true }), db = u.db, sq = db.$client, k = tenants(db), at = new Date().toISOString();
  const Q = await import(join(CP, "server/routes/queue.ts"));
  eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcD", run_id: "d1", events: [
    ev("d1", 0, "run.started", { provider: "claude", task_source: "issue", origin_repo: "acme/api", issue_ref: "acme/api#7" }), ev("d1", 1, "run.completed", { cost_usd: 1 })] } })).status, 200, "past run");
  const add = (id: string) => sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'start', 'acme/api', 'acme/api#1', '{}', ?, 'queued', ?, ?, 'acme')").run(id, id, at, at);
  add("q-run");
  const leased = Q.lease(sq, { owner: "box" }, { org: "acme" }).body;
  eq(leased.item?.id, "q-run", "a worker has one");
  add("q-wait");
  ten.createTeam(db, { orgId: "acme", id: "core" }); ten.addTeamRepos(db, { orgId: "acme", teamId: "core", repos: ["acme/api"] });
  for (const [user, body] of [["alice", { repos: ["acme/api"], teams: [] }], ["vic", { repos: [], teams: ["core"] }]] as const)
    eq((await call(u, "PUT", `/v1/org/members/${user}/scope`, { tok: k.ada.token, body })).status, 200, `${user} is held`);
  const items = () => sq.query("select id, org_id, state, held_cause, lease_token_sha256 is null as fenced from queue_items order by id").all();
  return { u, db, sq, k, Q, leased, items };
};

await leg("disconnecting a repository holds its queued item, ends a lease, empties its teams and withdraws consent; after another organisation adds it, nothing of the first moves", async () => {
  const { u, db, sq, Q, leased, items } = await working();
  const mark = Number((sq.query("select max(id) as n from actions").get() as { n: number }).n);
  eq(["alice", "vic"].map((p) => ten.consentWithdrawn(sq, "acme", p, mark)), [false, false], "consent stands before");
  const r = await disconnect(u, "acme", "acme/api");
  eq(r.status, 200, r.text);
  const held = [{ id: "q-run", org_id: "acme", state: "queued", held_cause: "unknown_act", fenced: 1 }, { id: "q-wait", org_id: "acme", state: "queued", held_cause: "access_refused", fenced: 1 }];
  eq((items() as { fenced: unknown }[]).map((x) => ({ ...x, fenced: Number(x.fenced) })), held, "both held, neither leased");
  eq(Q.heartbeat(sq, "q-run", { lease_token: leased.lease_token, lease_epoch: leased.lease_epoch }).status, 409, "the worker is refused");
  eq(sq.query("select count(*) as n from team_repos where org_id = 'acme'").get(), { n: 0 }, "the team no longer names it");
  eq(["alice", "vic"].map((p) => ten.consentWithdrawn(sq, "acme", p, mark)), [true, true], "the held person's and the team member's consent");
  eq([r.json.stopped, r.json.not_reached], [["1 running item(s) lost their lease: a runner that can reach this Hub stops its run at its next check-in."], []], "what was stopped");
  ok(r.remains.some((l) => l.startsWith("2 open item(s) for them are held.")) && r.remains.at(-1)!.startsWith("The runs, changes and figures this organisation made"), JSON.stringify(r.remains));
  const past = () => sq.query("select run_id, org_id from runs order by run_id").all();
  eq(past(), [{ run_id: "d1", org_id: "acme" }], "the past run stays");
  const before = items();
  ten.addProjectRepos(db, { orgId: "beta", repos: ["acme/api"] });
  eq([items(), past()], [before, [{ run_id: "d1", org_id: "acme" }]], "another organisation takes neither the held items nor the past run");
  u.close();
});

await leg("a disconnect is the Hub owner's alone, and one that cannot be done is refused and changes nothing", async () => {
  const { u, db, sq, k, items } = await working(), own = ten.ownerOrg(db)!, before = items();
  const service = ten.createToken(db, { orgId: "acme", name: "svc", role: "admin" }).token;
  const state = () => [ten.orgRepos(db, "acme"), items(), sq.query("select count(*) as n from team_repos").get()];
  const was = state();
  for (const [who, tok] of [["a service token", service], ["that organisation's admin", k.ada.token], ["another organisation's admin", k.bob.token]] as const) {
    const r = await disconnect(u, "acme", "acme/api", tok);
    eq([r.status, r.json.code], [403, "scope_missing"], who);
  }
  const owner = await disconnect(u, own, "acme/api");
  ok(owner.status === 400 && String(owner.json.error).includes("holds every repository no other organisation has"), owner.text);
  const other = await disconnect(u, "acme", "beta/web");
  eq([other.status, other.json.error], [400, "beta/web is not a repository of acme"], "not this organisation's");
  eq([state(), before], [was, before], "nothing changed");
  eq((await disconnect(u, "acme", "acme/api")).status, 200, "the Hub owner");
  const after = state(), again = await disconnect(u, "acme", "acme/api");
  eq([again.status, again.json.error, state()], [400, "acme/api is not a repository of acme", after], "a second identical request");
  u.close();
});

await leg("a disconnect ends the scan reading that repository, and names one it cannot reach", async () => {
  const dir = join(T, "disconnect-scan");
  mkdirSync(join(dir, "repo"), { recursive: true });
  // the stand-in carries the words a scan's command line has, so the Hub signals it; only these two are started and ended here
  const scan = () => Bun.spawn(["bash", "-c", "exec -a 'loki onboard org stand-in' sleep 60"]);
  const whole = scan(), scoped = scan(), priorHost = process.env.GH_HOST;
  delete process.env.GH_HOST;
  const u = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true,
    token: OWNER, tenancy: true, spawnImpl: async () => ({ pid: scoped.pid }) });
  try {
    tenants(u.db);
    ten.addProjectRepos(u.db, { orgId: "acme", repos: ["acme/web", "acme/cli"] });
    const sq = u.db.$client, running = () => sq.query("select repo, state from org_scans where state = 'running' and repo <> '' order by repo").all();
    const put = (body: object) => call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "acme", partial: true, rows: [], ...body } });
    const step = (repo: string, host: string) => ({ repo, step: "clone", pid: whole.pid, host });
    eq((await put({ scan: step("acme/api", hostname()) })).status, 200, "a scan of this machine");
    eq((await put({ scan: step("acme/web", "elsewhere") })).status, 200, "a scan of another machine");
    const far = await disconnect(u, "acme", "acme/web");
    eq([far.status, far.json.stopped, far.json.not_reached], [200, [], ["the scan reading acme/web runs on another machine, or has only just started: stop it there"]], "named, not claimed");
    eq(running(), [{ repo: "acme/api", state: "running" }, { repo: "acme/web", state: "running" }], "neither is recorded as stopped");
    const near = await disconnect(u, "acme", "acme/api");
    eq([near.status, near.json.stopped, near.json.not_reached], [200, ["The scan reading it was stopped."], []], near.text);
    await whole.exited;
    eq(sq.query("select state from org_scans where repo = 'acme/api'").get(), { state: "stopped" }, "recorded");
    const selector = (await call(u, "GET", "/v1/org/ready?org=acme&repo=acme%2Fcli", { tok: OWNER })).json.scan_scope;
    const generation = (await call(u, "POST", "/v1/org/ready/scan", { tok: OWNER, body: { only: selector } })).json.generation;
    eq((await put({ generation, begin: true, scan: { repo: "", step: null, pid: scoped.pid, host: hostname() } })).status, 200, "the one-repository scan is bound");
    const one = await disconnect(u, "acme", "acme/cli");
    eq([one.status, one.json.stopped, one.json.not_reached], [200, ["The scan reading it was stopped."], []], one.text);
    await scoped.exited;
    eq(sq.query("select state from org_scans where id = ?").get(generation), { state: "stopped" }, "recorded");
    eq((await put({ generation, rows: [{ repo: "acme/cli", state: "ready", commit: "a".repeat(40) }] })).status, 409, "and its late result is refused");
  } finally {
    whole.kill(); scoped.kill();
    if (priorHost !== undefined) process.env.GH_HOST = priorHost;
    u.close();
  }
});

await leg("a scan try a retry replaced is counted only for who may see that repository", async () => {
  const u = mk({ token: OWNER, tenancy: true }), sq = u.db.$client, k = tenants(u.db);
  ten.addProjectRepos(u.db, { orgId: "acme", repos: ["acme/other"] });
  ten.addProjectRepos(u.db, { orgId: "beta", repos: ["acme/web"] });
  eq((await call(u, "PUT", "/v1/org/members/alice/scope", { tok: k.ada.token, body: { repos: ["acme/other"], teams: [] } })).status, 200, "held elsewhere");
  const alice = ten.createToken(u.db, { orgId: "acme", name: "alice-held", userId: "alice" }).token;
  for (const [id, org, repo, state] of [["sc-1", "acme", "acme/api", "stopped"], ["sc-2", "beta", "acme/web", "closed"]] as const) {
    sq.query("insert into org_scans (id, org_id, owner, repo, state, pid, started_at) values (?, ?, 'acme', ?, ?, 4194000, '2026-12-01T00:00:00Z')").run(id, org, repo, state);
    eq((await call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "acme", partial: true, rows: [], scan: { repo, step: "clone", host: "elsewhere" } } })).status, 200, `retried ${repo}`);
  }
  const earlier = async (tok: string, q = "owner=acme") => { const r = await call(u, "GET", `/v1/org/ready?${q}`, { tok }); return r.json?.attempts?.earlier ?? r.text; };
  const n = (stopped: number, closed: number) => ({ total: stopped + closed, finished: 0, stopped, closed_without_result: closed });
  eq(await earlier(OWNER), n(1, 1), "the owner");
  eq(await earlier(k.ada.token), n(1, 0), "an organisation admin");
  const held = await call(u, "GET", "/v1/org/ready?owner=acme", { tok: alice });
  eq([held.status, held.json.code, held.json.attempts], [403, "whole_organisation", undefined], "a member held to another repository is shown no count");
  const own = await call(u, "GET", "/v1/org/ready?org=acme&repo=acme%2Fother", { tok: alice });
  eq([own.status, own.json.code], [403, "whole_organisation"], "nor one repository at a time");
  eq(await earlier(OWNER, "org=acme&repo=acme%2Fapi"), n(1, 0), "one repository");
  u.close();
});

await leg("a large move is recorded in pieces, and a piece that cannot be read is said and costs no other piece", async () => {
  const { u, db, sq, own, cli } = await solo(), at = new Date().toISOString();
  const add = sq.query("insert into queue_items (id, kind, repo, ref, request, dedupe_key, state, created_at, updated_at, org_id) values (?, 'start', 'me/solo', 'me/solo#4', '{}', ?, 'queued', ?, ?, ?)");
  sq.transaction(() => { for (let i = 0; i < 2400; i++) add.run(`q-${i}`, `q-${i}`, at, at, own); })();
  cli("--add", "me/solo");
  const records = () => sq.query("select id, result from actions where kind = 'tenancy.history_moved' order by id").all() as { id: number; result: string }[];
  eq(records().length, 3, "2401 items in three records");
  sq.query("update actions set detail = '{' where id = ?").run(records()[2]!.id);
  cli("--remove", "me/solo");
  eq(sq.query("select org_id, count(*) as n from queue_items group by org_id order by org_id = 'beta'").all(), [{ org_id: own, n: 2000 }, { org_id: "beta", n: 401 }], "the readable pieces went back");
  eq(records().map((r) => r.result), ["returned", "returned", "unreadable"], "and the other is marked");
  ok(String((sq.query("select detail from actions where kind = 'tenancy.history_unreadable'").get() as { detail: string }).detail).includes("was not returned"), "and recorded");
  let said = "";
  try { ten.deleteOrg(db, { org: "beta", confirm: "beta", by: "suite" }); } catch (e) { said = (e as Error).message; }
  ok(said.includes("cannot be read") && said.includes("nothing was deleted"), `the delete is refused: ${said}`);
  ok(said.includes(`record ${records()[2]!.id} `) && said.includes("loki control tenancy org history beta"), `the refusal names the record and where to read it: ${said}`);
  u.close();
});

// `org history` over records written as recordTaken writes them: said() runs the command, record() plants one and returns its id
const histories = async () => {
  const s = await solo();
  const record = (org: string, result: string, detail: string) => {
    s.sq.query("insert into actions (ts, actor, kind, target, result, org_id, detail) values (?, 'service:tenancy', 'tenancy.history_moved', ?, ?, ?, ?)").run(new Date().toISOString(), org, result, s.own, detail);
    return Number((s.sq.query("select max(id) as id from actions").get() as { id: number }).id);
  };
  const said = (...a: string[]) => {
    let out = "", err = "";
    const code = ten.runTenancyCommand(s.db, a, { out: (t: string) => { out += t; }, err: (t: string) => { err += t; } });
    return { code, out, err };
  };
  const listed = (org: string) => [...said("org", "history", org).out.matchAll(/^record (\d+), written/gm)].map((m) => Number(m[1]));
  const readable = JSON.stringify({ repo: "me/other", runs: [], changes: [], items: [], card: null });
  return { ...s, record, said, listed, readable };
};

await leg("org history lists a record marked unreadable and a recorded one with damaged detail, and no readable or other organisation's record", async () => {
  const { u, record, said, listed, readable } = await histories();
  record("beta", "recorded", readable);
  const theirs = record("acme", "recorded", "{theirs");
  eq(said("org", "history", "beta").out, "beta: every record of what moved there can be read\n", "a readable record is not listed, nor another organisation's");
  const marked = record("beta", "unreadable", "{marked"), damaged = record("beta", "recorded", JSON.stringify({ repo: "me/solo", runs: "all", changes: [], card: null }));
  eq(listed("beta"), [marked, damaged], "both kinds");
  eq(listed("acme"), [theirs], "each organisation its own");
  ok(said("org", "history", "beta").out.includes(JSON.stringify("{marked")), "with the stored text");
  u.close();
});

await leg("org history --leave with a wrong id, another organisation's record, a readable one or from an agent's session is refused and changes nothing", async () => {
  const { u, sq, record, said, readable } = await histories();
  const fine = record("beta", "recorded", readable), theirs = record("acme", "recorded", "{theirs"), damaged = record("beta", "recorded", "{damaged");
  const all = () => sq.query("select id, kind, target, result, org_id, detail from actions order by id").all(), before = all();
  for (const id of [999_999, theirs, fine]) {
    const r = said("org", "history", "beta", "--leave", String(id));
    eq([r.code, r.out, r.err.includes(`beta has no unreadable record ${id}`)], [1, "", true], `record ${id}: ${r.err}`);
  }
  const seat = process.env.LOKI_AGENT_ROLE;
  try {
    process.env.LOKI_AGENT_ROLE = "judge";
    const r = said("org", "history", "beta", "--leave", String(damaged));
    eq([r.code, r.out, r.err.includes("an agent's session cannot")], [1, "", true], `an agent: ${r.err}`);
  } finally { if (seat === undefined) delete process.env.LOKI_AGENT_ROLE; else process.env.LOKI_AGENT_ROLE = seat; }
  eq(all(), before, "nothing changed");
  u.close();
});

// Plant: db/tenancy.ts `else if (!left.length)` to `else`, and `left.map(` to `[].map(`: a left record then reads as gone.
await leg("org history shows a record left by a person with its text and the delete line, beside one still unreadable", async () => {
  const { u, record, said } = await histories();
  const first = record("beta", "recorded", "{first");
  eq(said("org", "history", "beta", "--leave", String(first)).code, 0, "left");
  const only = said("org", "history", "beta").out;
  ok(only.includes(`record ${first}, written`) && only.includes("left in place by a person") && only.includes(JSON.stringify("{first")), `the left record and its text: ${only}`);
  ok(only.includes(`Record(s) ${first} of what moved to beta`) && !only.includes("every record of what moved there can be read"), `the delete line, and no all-clear: ${only}`);
  const second = record("beta", "unreadable", "{second");
  const both = said("org", "history", "beta").out;
  ok(both.includes(`record ${first}, written`) && both.includes(`record ${second}, written`) && both.includes("org history beta --leave RECORD"), `both and the hint: ${both}`);
  u.close();
});

await leg("after --leave the dry run names the record, the delete succeeds, and both rows outlive the delete and retention", async () => {
  const { u, sq, own, cli, said } = await histories();
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts"));
  cli("--add", "me/solo");
  const id = Number((sq.query("select id from actions where kind = 'tenancy.history_moved'").get() as { id: number }).id);
  sq.query("update actions set detail = '{' where id = ?").run(id);
  eq(said("org", "history", "beta", "--leave", String(id)).code, 0, "left");
  const dry = said("org", "delete", "beta");
  ok(dry.code === 0 && dry.out.includes(`Record(s) ${id} of what moved to beta could not be read and were left in place by a person`), `the dry run names it: ${dry.out}${dry.err}`);
  const gone = said("org", "delete", "beta", "--confirm", "beta");
  eq([gone.code, sq.query("select count(*) as n from orgs where id = 'beta'").get()], [0, { n: 0 }], `deleted: ${gone.err}`);
  sq.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'x', 'run.answer', 'ordinary', 'ok', ?)").run(new Date().toISOString(), own);
  eq(setRetention(sq, own, { audit: 1 }, "test"), null, "retention set");
  applyRetention(sq, new Date(Date.now() + 10 * 86_400_000));
  eq(sq.query("select count(*) as n from actions where target = 'ordinary'").get(), { n: 0 }, "retention did run");
  eq(sq.query("select kind, result, org_id from actions where kind in ('tenancy.history_moved', 'tenancy.history_left') order by id").all(),
    [{ kind: "tenancy.history_moved", result: "left", org_id: own }, { kind: "tenancy.history_left", result: "ok", org_id: own }], "both kept");
  u.close();
});

await leg("the delete preview says what an earlier version moved and left no record of", async () => {
  const { u, db, sq, cli } = await solo();
  cli("--add", "me/solo");
  // as an assignment made before the records existed
  sq.query("delete from actions where kind = 'tenancy.history_moved'").run();
  const preview = () => ten.deleteOrg(db, { org: "beta", by: "suite" }).unrecorded ?? "";
  ok(preview().includes("cannot tell which of its 1 run(s)"), `no record at all: ${preview()}`);
  sq.query("insert into actions (ts, actor, kind, target, result, org_id, detail) values ('2999-01-01T00:00:00.000Z', 'service:tenancy', 'tenancy.history_moved', 'acme', 'returned', 'local', '{}')").run();
  ok(preview().startsWith("1 of its run(s) are older"), `older than the first record: ${preview()}`);
  eq(ten.deleteOrg(db, { org: "beta", confirm: "beta", by: "suite" }).deleted, true, "and the delete is not blocked");
  u.close();
});

await leg("an unscoped Montrics read counts a pull request two organisations' cards name once, by the newest card", async () => {
  const u = mk({ token: OWNER, tenancy: true }), db = u.db, sq = db.$client, url = "https://github.com/acme/api/pull/8";
  tenants(db);
  const { factsOf } = await import(join(CP, "server/montrics_facts.ts"));
  eq((await call(u, "POST", "/v1/ingest", { tok: OWNER, body: { source: "srcM", run_id: "m1", events: [
    ev("m1", 0, "run.started", { provider: "claude", task_source: "issue", origin_repo: "acme/api", issue_ref: "acme/api#8" }), ev("m1", 1, "run.completed", { pr_url: url })] } })).status, 200, "run");
  for (const [org, reverted, at] of [["beta", false, "2026-12-02T00:00:00Z"], ["acme", true, "2026-12-01T00:00:00Z"]] as const) sq.query("insert into scorecards (org_id, repo, body, sent_at, sent_by) values (?, 'acme/api', ?, ?, 'suite')")
    .run(org, JSON.stringify({ repo: "acme/api", rows: [{ pr_url: url, outcome: { state: "merged", reverted }, stayed: null }] }), at);
  const found = (factsOf(db, undefined, Date.now()).pieces as { pr: { url: string; reverted: boolean | null } | null }[]).filter((p) => p.pr?.url === url);
  eq(found.map((p) => p.pr!.reverted), [false], "one piece, the newer card's word");
  u.close();
});

await leg("forgetting a readiness row does not lower the count of attempts", async () => {
  const u = mk({ token: OWNER, tenancy: true }), sq = u.db.$client;
  for (const [id, repo, state] of [["sc-1", "solo/a", "stopped"], ["sc-2", "solo/b", "done"], ["sc-3", "solo/c", "closed"]]) sq.query("insert into org_scans (id, org_id, owner, repo, state, started_at) values (?, '', 'solo', ?, ?, '2026-12-01T00:00:00Z')").run(id, repo, state);
  sq.query("insert into org_ready (org_id, owner, repo, state, scan_id, at) values ('', 'solo', 'solo/b', 'ready', 'sc-2', '2026-12-01T00:01:00Z')").run();
  const want = { total: 3, running: 0, finished: 1, stopped: 1, closed_without_result: 1, earlier: { total: 0, finished: 0, stopped: 0, closed_without_result: 0 } };
  eq((await call(u, "GET", "/v1/org/ready?owner=solo", { tok: OWNER })).json.attempts, want, "counted");
  eq((await call(u, "DELETE", "/v1/org/ready?repo=solo%2Fb", { tok: OWNER })).json.attempts, want, "still counted after the row is forgotten");
  u.close();
});

await leg("a scan that could not list the owner says why on the readiness page, not that nothing was ever scanned", async () => {
  const u = mk({ token: OWNER, tenancy: true });
  const begun = (await call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "solo", partial: true, rows: [], begin: true, scan: { repo: "", step: null, pid: process.pid, host: "elsewhere" } } })).json.generation;
  const why = "gh is not signed in on this machine";
  eq((await call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "solo", partial: true, rows: [], done: true, error: why, generation: begun } })).status, 200, "taken");
  const read = (await call(u, "GET", "/v1/org/ready?owner=solo", { tok: OWNER })).json;
  eq([read.say, read.scanning, (read.can as { scan: boolean }).scan], [`${why}. No repository has been scanned yet.`, false, true], "the reason is its own sentence and another scan can be asked for");
  u.close();
});

await leg("the reason the owner's scan ended is not shown to another organisation, on the headline or on a repository row", async () => {
  const u = mk({ token: OWNER, tenancy: true }), tk = tenants(u.db);
  const put = (body: object) => call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "beta", partial: true, rows: [], ...body } });
  const step = (repo: string) => ({ repo, step: null, pid: process.pid, host: "elsewhere" });
  const generation = (await put({ begin: true, scan: step("") })).json.generation;
  eq((await put({ generation, scan: step("beta/web") })).status, 200, "a repository is being read");
  eq((await put({ generation, done: true, error: "None of secretrepo was listed for beta. EACCES /Users/someone/private" })).status, 200, "taken");
  ok((await call(u, "GET", "/v1/org/ready?owner=beta", { tok: OWNER })).json.say.toString().includes("secretrepo"), "the owner reads it");
  for (const tok of [tk.bob.token, tk.vic.token]) for (const path of ["/v1/org/ready", "/v1/org/ready?owner=beta"]) {
    const read = await call(u, "GET", path, { tok });
    ok(read.status === 200 && !read.text.includes("secretrepo") && !read.text.includes("/Users/someone"), `another organisation is told nothing of it: ${read.text}`);
    ok(String(read.json.say).startsWith("The scan ended before this was finished."), `it is still told the scan ended: ${read.json.say}`);
  }
  u.close();
});

await leg("a scoped scan that cannot list its repository records a failed scan beside the one that was asked for", async () => {
  const dir = join(T, "scoped-failure");
  mkdirSync(join(dir, "repo"), { recursive: true });
  const u = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true,
    token: OWNER, tenancy: true, spawnImpl: async () => ({ pid: process.pid }) });
  const priorHost = process.env.GH_HOST;
  delete process.env.GH_HOST;
  try {
    tenants(u.db);
    const selector = (await call(u, "GET", "/v1/org/ready?org=acme&repo=acme%2Fapi", { tok: OWNER })).json.scan_scope;
    const generation = (await call(u, "POST", "/v1/org/ready/scan", { tok: OWNER, body: { only: selector } })).json.generation;
    const put = (body: object) => call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "acme", generation, partial: true, rows: [], ...body } });
    const acts = () => u.db.$client.query("select result, org_id from actions where kind='org.scan' and target='acme' order by id").all();
    const failure = { done: true, error: "gh is not signed in on this machine" };
    eq((await put({ begin: true, scan: { repo: "", step: null, pid: process.pid, host: hostname() } })).status, 200, "bound to its process");
    eq([(await put(failure)).status, acts()], [200, [{ result: "asked", org_id: "acme" }, { result: "failed", org_id: "acme" }]], "the asked scan has an outcome");
  } finally {
    if (priorHost !== undefined) process.env.GH_HOST = priorHost;
    u.close();
  }
});

await leg("a stopped scan still counts every repository it listed", async () => {
  const u = mk({ token: OWNER, tenancy: true });
  const put = (body: object) => call(u, "PUT", "/v1/org/ready", { tok: OWNER, body: { owner: "solo", partial: true, rows: [], ...body } });
  const generation = (await put({ begin: true, scan: { repo: "", step: null, pid: process.pid, host: "elsewhere" } })).json.generation;
  eq((await put({ generation, listed: ["solo/a", "solo/b", "solo/c"] })).status, 200, "listed");
  eq((await put({ generation, rows: [{ repo: "solo/a", state: "ready", commit: "a".repeat(40) }] })).status, 200, "one read");
  eq((await put({ generation, done: true, error: "stopped part way" })).status, 200, "ended");
  const read = (await call(u, "GET", "/v1/org/ready?owner=solo", { tok: OWNER })).json;
  eq(read.counts, { ready: 1, not_yet: 0, not_read: 2 }, "the two never reached are still shown");
  u.close();
});

await leg("a Hub scan that dies before it reports says what the command printed", async () => {
  const dir = join(T, "scan-died");
  mkdirSync(join(dir, "repo"), { recursive: true });
  const u = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true,
    spawnImpl: async (_argv, _cwd, onExit, _env, o) => {
      writeFileSync(o!.logFile!, "loki onboard org: the Hub did not start this scan (HTTP 403).\n");
      setTimeout(() => onExit?.(1, null), 0);
      return { pid: process.pid };
    } });
  eq((await call(u, "POST", "/v1/org/ready/scan", { tok: OWNER, body: { owner: "solo" } })).status, 200, "started");
  await new Promise((done) => setTimeout(done, 10));
  const read = (await call(u, "GET", "/v1/org/ready?owner=solo", { tok: OWNER })).json;
  ok(String(read.say).includes("the Hub did not start this scan (HTTP 403)"), `the reason is shown: ${read.say}`);
  u.close();
});

await leg("solo repository readiness keeps legacy records read-only and unqualified", async () => {
  const dir = join(T, "solo-readiness");
  mkdirSync(dir, { recursive: true });
  const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: dir, answerDir: join(dir, "answers"),
    loopbackOnly: true, token: OWNER, tenancy: false });
  try {
    const path = "/v1/org/ready", repo = "solo-owner/checkout", commit = "a".repeat(40);
    const body = { owner: "solo-owner", rows: [{ repo, state: "ready", commit }, { repo: "solo-owner/sibling", state: "not_yet", commit }], partial: true };
    eq((await call(hub, "PUT", path, { tok: OWNER, body })).status, 200, "retain legacy readback");
    const saved = await call(hub, "GET", `${path}?repo=${encodeURIComponent(repo)}`, { tok: OWNER });
    eq([saved.status, saved.json.retained_only, saved.json.read_host, saved.json.scan_scope, saved.json.can],
      [200, true, undefined, undefined, { scan: false, forget: false }], "history cannot confer host or project authority");
    const rows = saved.json.rows as { repo: string; state: string; retained_state?: string; commit: string }[];
    eq(rows.map(row => [row.repo, row.state, row.retained_state, row.commit]), [[repo, "not_read", "ready", commit]], "only the exact prior result is visible as history");
    const unread = await call(hub, "GET", `${path}?repo=solo-owner%2Fmissing`, { tok: OWNER });
    eq([unread.status, unread.json.retained_only, unread.json.rows], [200, true, []], "no sibling fallback");
    eq((await call(hub, "POST", `${path}/scan`, { tok: OWNER, body: { only: { repo, org: "solo-owner", project: "made-up", host: "github.com" } } })).status,
      403, "solo readback never enables scoped execution");
  } finally { hub.close(); }
});

await leg("one-repository readiness scan fences scope, stale callbacks and sibling evidence", async () => {
  const dir = join(T, "scoped-readiness");
  mkdirSync(dir, { recursive: true });
  const launches: { argv: string[]; generation: string | undefined }[] = [];
  const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: dir, answerDir: join(dir, "answers"),
    loopbackOnly: true, token: OWNER, tenancy: true, spawnImpl: async (argv, _cwd, _onExit, env) => {
      launches.push({ argv, generation: env?.LOKI_CONTROL_SCAN_GENERATION });
      return { pid: process.pid };
    } });
  try {
    const { ghHost } = await import(join(ROOT, "loki-ts/src/util/code_host.ts"));
    const host = ghHost(), owner = "shared-org", repo = owner + "/checkout", sibling = owner + "/fulfillment";
    const org = "alpha", project = "shop";
    const pin = { repo, org, project, host };
    for (const id of [org, "beta"]) ten.createOrg(hub.db, { id });
    const companyId = "scoped-scan-company";
    createCompany(hub.db, { id: companyId });
    for (const id of [org, "beta"]) placeOrg(hub.db, id, companyId);
    ten.addProjectRepos(hub.db, { orgId: org, projectId: project, repos: [repo] });
    ten.addProjectRepos(hub.db, { orgId: "beta", projectId: "warehouse", repos: [sibling] });
    ten.createUser(hub.db, { id: "outsider" });
    ten.setMembership(hub.db, { orgId: "beta", userId: "outsider", role: "operator" });
    const outsider = ten.createToken(hub.db, { orgId: "beta", userId: "outsider", name: "outsider" }).token;
    const endpoint = "/v1/org/ready", path = endpoint + "?org=" + org + "&repo=" + encodeURIComponent(repo);
    const get = (url: string, tok = OWNER) => call(hub, "GET", url, { tok });
    const start = (body: object, tok = OWNER) => call(hub, "POST", endpoint + "/scan", { tok, body });
    const report = (body: object) => call(hub, "PUT", endpoint, { tok: OWNER, body: { owner, ...body } });
    // Stand-in readiness callbacks exercise Hub storage, without running or claiming native readiness.
    const commit = "a".repeat(40);
    const observed = (name: string) => ({ repo: name, state: "not_yet", first_error: "Fixture setup incomplete", commit });
    eq((await report({ rows: [observed(sibling)], partial: true })).status, 200, "retain an existing sibling result");
    const preview = await get(path);
    eq([preview.status, preview.json.scan_scope, (preview.json.rows as { state: string }[])[0]?.state],
      [200, pin, "not_read"], "the owner sees an exact unread registered repository");
    eq(preview.json.read_host, host, "repo page readback retains the registered host");
    eq((await get(path, outsider)).status, 404, "operator cannot inspect foreign readiness");
    eq((await start({ only: pin }, outsider)).status, 403, "operator cannot dispatch a scan");
    for (const forged of [{ ...pin, org: "beta" }, { ...pin, project: "warehouse" }, { ...pin, host: "wrong.example" },
      { ...pin, repo: owner + "/missing" }])
      eq((await start({ only: forged })).status, 403, "a forged selector cannot start a scan");
    eq((await start({ owner, only: pin })).status, 400, "the scoped form has no legacy owner fallback");
    eq((await start({ owner, host: "wrong.example" })).status, 409, "a pinned broad request refuses a different host");
    eq((await start({ only: { ...pin, repo: repo + "," + sibling } })).status, 400, "one repository only");
    eq(launches.length, 0, "no refused request starts a process");
    const started = await start({ only: pin });
    const generation = started.json.generation as string;
    eq([started.status, started.json.scoped_scan, launches[0]],
      [200, pin, { argv: ["loki", "onboard", "org", host + "/" + owner, "--only", repo], generation }], "exact scoped scan argv");
    eq((await start({ only: pin })).status, 409, "active consent does not start a second scan");
    const scan = (name: string, step: string | null) => ({ repo: name, step, host: hostname(), pid: process.pid });
    const current = { generation, partial: true, rows: [] };
    eq((await report({ ...current, begin: true, scan: scan("", null) })).status, 200, "the original process binds its generation");
    eq((await report({ ...current, scan: scan(sibling, "clone") })).status, 403, "foreign repository step rejected");
    eq((await report({ ...current, rows: [observed(sibling)], done: true })).status, 403, "foreign repository result rejected");
    eq((await report({ ...current, rows: [observed(repo)], done: true, partial: false })).status, 409, "scoped result cannot prune other rows");
    eq((await report({ ...current, scan: scan(repo, "test") })).status, 200, "selected repository step");
    ten.saveWorkspaceOrgs(hub.db, [{ id: org, name: "Alpha", projects: [{ id: project, name: "Shop", repos: [repo] }] }]);
    eq((await report({ ...current, rows: [observed(repo)] })).status, 200, "intermediate observations await scoped completion");
    const pending = (await get(path)).json.rows as { state: string; completed_scan_id?: string }[];
    eq([pending[0]?.state, pending[0]?.completed_scan_id], ["not_read", undefined], "an intermediate callback cannot establish readiness");
    eq((await report({ ...current, rows: [observed(repo)], done: true })).status, 200, "one scoped result");
    eq((await report({ ...current, rows: [observed(repo)], done: true })).status, 409, "finished generation is stale");
    const committed = (await get(path)).json.rows as { state: string; commit: string; completed_scan_id?: string }[];
    eq([committed[0]?.state, committed[0]?.commit, committed[0]?.completed_scan_id],
      ["not_yet", commit, generation], "completed result pins the scanned revision and original request");
    const all = await get(endpoint + "?owner=" + owner);
    eq((all.json.rows as { repo: string; state: string }[]).map(row => [row.repo, row.state]),
      [[repo, "not_yet"], [sibling, "not_yet"]], "scoped finish keeps the sibling result");
    const portfolioReadiness = async () => (await get("/v1/company?company=" + companyId)).json.readiness;
    eq(await portfolioReadiness(), { repos: 2, ready: 0, not_yet: 2, not_read: 0, teams: 0, incomplete_teams: 0 },
      "company counts include the exact current scoped result");
    const regrant = () => {
      eq(ten.runTenancyCommand(hub.db, ["org", "repos", org, "--remove", repo], { out: () => {}, err: () => {} }),
        0, "the real admin path removes the repository grant");
      ten.addProjectRepos(hub.db, { orgId: org, projectId: project, repos: [repo] });
    };
    regrant();
    const historical = (await get(path)).json.rows as { state: string; commit: string | null; completed_scan_id?: string }[];
    eq([historical[0]?.state, historical[0]?.commit, historical[0]?.completed_scan_id],
      ["not_read", null, undefined], "identical regrant cannot revive a historical scoped result");
    eq(await portfolioReadiness(), { repos: 2, ready: 0, not_yet: 1, not_read: 1, teams: 0, incomplete_teams: 0 },
      "company counts leave the regranted repository unread and retain the sibling result");
    const replacement = await start({ only: pin });
    eq(replacement.status, 200, "a fresh owner request can start a new generation");
    const lost = { ...current, generation: replacement.json.generation };
    regrant();
    eq((await report({ ...lost, begin: true, scan: scan("", null) })).status, 409, "identical regrant between callbacks closes the scan");
    eq((await report({ ...lost, begin: true, scan: scan("", null) })).status, 409, "a repeated callback cannot reopen an invalid generation");
  } finally { hub.close(); }
});

if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") {
  await leg("enterprise tenancy checks 100 people, 24 organisations and 300 repositories through Hub routes", async () => {
    const timeout = setTimeout(() => {
      realOut("FAIL enterprise tenancy exceeded 60 seconds\n");
      process.exit(1);
    }, 60_000);
    if (portfolioDir !== undefined) {
      ok(portfolioDir.endsWith("/tenancy-install/linked-installation"), "dedicated enterprise portfolio directory");
      mkdirSync(portfolioDir, { mode: 0o700 });
      ok(realpathSync(portfolioDir) === portfolioDir && (lstatSync(portfolioDir).mode & 0o777) === 0o700,
        "private matrix directory without path redirection");
      for (const folder of ["repo", "answers"]) mkdirSync(join(portfolioDir, folder), { mode: 0o700 });
    }
    const hub = portfolioDir ? createApp({ dbPath: join(portfolioDir, "control.db"), repoDir: join(portfolioDir, "repo"),
      answerDir: join(portfolioDir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true }) : mk({ token: OWNER, tenancy: true });
    let requests = 0;
    const ask: typeof call = (...args) => { requests++; return call(...args); };
    const orgs = matrixOrgs(), roles = matrixRoles;
    const checked = { identity: 0, list: 0, detail: 0, permission: 0, isolated: 0, revoked: 0 };
    const access_controls = { same_person_foreign_refused: 0, role_review: [] as number[] };
    const operatorRepos = new Map<string, string[]>();
    const visibility: [string, string, string, string[]][] = [];
    const detailReads: [string, string, number, string, number][] = [];
    let ownOrgReads = 0, ownOrgEmpty = 0, foreignOrgRefusals = 0, observedRows = 0;
    const name = (repo: typeof orgs[number]["repos"][number]) => `${repo.source}/${repo.run}`;
    const path = (repo: typeof orgs[number]["repos"][number]) => `/v1/runs/${name(repo)}`;
    try {
      createCompany(hub.db, { id: company });
      for (const org of orgs) {
        ten.createOrg(hub.db, { id: org.id });
        placeOrg(hub.db, org.id, company);
        ten.addProjectRepos(hub.db, { orgId: org.id, ...(portfolioDir ? { projectId: checkout } : {}), repos: org.repos.map(r => r.name) });
        for (const [teamId, repos] of [["core", org.repos.slice(0, 6)], ["operations", org.repos.slice(6)]] as const) {
          ten.createTeam(hub.db, { orgId: org.id, id: teamId });
          ten.addTeamRepos(hub.db, { orgId: org.id, teamId, repos: repos.map(r => r.name) });
        }
        for (const repo of org.repos) {
          const seeded = await ask(hub, "POST", "/v1/ingest", { tok: OWNER, body: {
            source: repo.source, run_id: repo.run, events: [started(repo.run, repo.name)],
          } });
          eq(seeded.status, 200, `seed ${repo.name}`);
        }
      }
      const people = Array.from({ length: 100 }, (_, i) => {
        const org = orgs[i % orgs.length]!, { role, userId } = matrixPerson(i, !!portfolioDir);
        ten.createUser(hub.db, { id: userId });
        ten.setMembership(hub.db, { orgId: org.id, userId, role });
        if (role === "member") holdTo(hub.db, { org: org.id, userId, teams: [i % 2 ? "operations" : "core"], repos: [], by: "owner" });
        if (role === "viewer") holdTo(hub.db, { org: org.id, userId, teams: [], repos: [org.repos[0]!.name], by: "owner" });
        const visible = role === "member" ? (i % 2 ? org.repos.slice(6) : org.repos.slice(0, 6)) : role === "viewer" ? org.repos.slice(0, 1) : org.repos;
        return { org, role, userId, visible, token: ten.createToken(hub.db, { orgId: org.id, userId, name: userId }) };
      });
      const collaborators = people.slice(0, 12).map((person, i) => {
        const org = orgs[i + 12]!, userId = person.userId;
        ten.setMembership(hub.db, { orgId: org.id, userId, role: "viewer" });
        holdTo(hub.db, { org: org.id, userId, teams: ["operations"], repos: [], by: "owner" });
        return { org, role: "viewer" as const, userId, visible: org.repos.slice(6),
          token: ten.createToken(hub.db, { orgId: org.id, userId, name: userId + "-secondary" }) };
      });
      for (const actor of [...people, ...collaborators]) {
        const { org, role, userId, visible } = actor;
        const tok = actor.token.token;
        const identity = await ask(hub, "GET", "/v1/whoami", { tok });
        eq([identity.status, identity.json.org, identity.json.role, identity.json.actor], [200, org.id, role, `user:${userId}@${org.id}`], "tenant-bound identity");
        checked.identity++;
        const listed = await ask(hub, "GET", "/v1/runs", { tok });
        const runIds = (listed.json.runs as { source_id: string; run_id: string }[]).map(r => `${r.source_id}/${r.run_id}`).sort();
        eq([listed.status, listed.json.total, runIds], [200, visible.length, visible.map(name).sort()], "exact repository visibility");
        const repositoryNames = (listed.json.runs as { origin_repo: string }[]).map(r => r.origin_repo).sort();
        eq(repositoryNames, visible.map(r => r.name).sort(), "list visibility matches the actor's complete repository grant");
        visibility.push([org.id, userId, role, repositoryNames]);
        if (role === "operator") {
          eq(repositoryNames, org.repos.map(r => r.name).sort(), `operator repository inventory for ${org.id}`);
          const prior = operatorRepos.get(org.id);
          if (prior) {
            ok(userId === matrixActors.revoked && org.id === orgs[0]!.id, "only the revocation control repeats an operator inventory");
            eq(repositoryNames, prior, "the second operator sees the same registered inventory before restriction");
          } else {
            // One owning and one foreign operator per repository. A list result
            // alone cannot establish that the detail endpoint applies the same scope.
            const neighbour = orgs[(orgs.indexOf(org) + 1) % orgs.length]!;
            const peer = people.find(p => p.org === neighbour && p.role === "operator")!;
            for (const repository of org.repos) {
              const local = await ask(hub, "GET", path(repository), { tok });
              const hidden = await ask(hub, "GET", path(repository), { tok: peer.token.token });
              eq([local.status, local.json.source_id, local.json.run_id, local.json.origin_repo],
                [200, repository.source, repository.run, repository.name], "operator reads the exact registered run");
              eq([hidden.status, hidden.json.code, hidden.json.source_id, hidden.json.origin_repo],
                [404, "run_not_found", undefined, undefined], "foreign operator cannot open that run");
              detailReads.push([repository.name, userId, local.status, peer.userId, hidden.status]);
            }
            operatorRepos.set(org.id, repositoryNames);
            const ownReady = await ask(hub, "GET", `/v1/org/ready?org=${org.id}&owner=${org.id}`, { tok });
            const ownRows = ownReady.json.rows as unknown[];
            eq([ownReady.status, ownReady.json.owner, ownReady.json.counts, ownReady.json.scanning],
              [200, org.id, { ready: 0, not_yet: 0, not_read: 0 }, false], "operator readiness has no completed scan");
            ownOrgReads++;
            eq(ownRows, [], "registered inventory did not create readiness rows");
            ownOrgEmpty++;
            observedRows += ownRows.length;
            const foreign = orgs[(orgs.indexOf(org) + 1) % orgs.length]!.id;
            const absent = await ask(hub, "GET", `/v1/org/ready?org=${foreign}&owner=${foreign}`, { tok });
            eq([absent.status, absent.json.code, absent.json.rows, absent.json.counts],
              [404, "org_not_found", undefined, undefined], "operator cannot read foreign organisation readiness");
            foreignOrgRefusals++;
          }
        }
        checked.list++;
        const own = visible[0]!;
        eq((await ask(hub, "GET", path(own), { tok })).status, 200, "permitted run");
        checked.detail++;
        const outside = orgs[(orgs.indexOf(org) + 1) % orgs.length]!.repos[0]!;
        const pruned = [outside, ...org.repos.filter(r => !visible.includes(r)).slice(0, 1)];
        for (const hidden of pruned) {
          const refused = await ask(hub, "GET", path(hidden), { tok });
          eq([refused.status, refused.json.code], [404, "run_not_found"], "tenant and repository boundaries");
          checked.isolated++;
        }
        const tokens = await ask(hub, "GET", "/v1/org/tokens", { tok });
        eq(tokens.status, role === "admin" ? 200 : 403, "admin-only token inventory");
        if (role === "admin") ok((tokens.json.tokens as { org_id: string }[]).every(x => x.org_id === org.id), "inventory stays in the tenant");
        const write = await ask(hub, "POST", path(own) + "/mark", { tok, body: {} });
        const mayWrite = role === "admin" || role === "operator";
        eq([write.status, write.json.code], mayWrite ? [400, "bad_body"] : [403, "scope_missing"], "write scopes are checked ahead of validation");
        checked.permission += 2;
      }
      for (const [i, secondary] of collaborators.entries()) {
        const { userId } = secondary;
        const primary = people[i]!;
        const hidden = await ask(hub, "GET", `${path(primary.visible[0]!)}?org=${primary.org.id}`, { tok: secondary.token.token });
        eq([hidden.status, hidden.json.code], [404, "run_not_found"], "the same person cannot change the tenant pinned by this token");
        access_controls.same_person_foreign_refused++;
        const admin = people[i + 12]!.token.token;
        eq((await ask(hub, "DELETE", `/v1/org/members/${userId}`, { tok: admin })).status, 200, "secondary membership removed");
        eq((await ask(hub, "GET", "/v1/whoami", { tok: secondary.token.token })).status, 401, "removed tenant token refused");
        eq((await ask(hub, "GET", "/v1/whoami", { tok: people[i]!.token.token })).status, 200, "primary tenant token still works");
        checked.revoked++;
      }
      const transitioning = people[26]!, admin = people[2]!, individual = people.at(-1)!;
      const probe = () => ask(hub, "POST", path(transitioning.visible[0]!) + "/mark", { tok: transitioning.token.token, body: {} });
      const changeRole = (role: "viewer" | "operator") => ask(hub, "PUT", `/v1/org/members/${transitioning.userId}`, { tok: admin.token.token, body: { role } });
      const { beforeRole, lowered, held, heldIdentity, restored, afterRole } = await auth.withOfflineRoleReview(hub.db, async () => {
        const peer = people[27]!, run = transitioning.visible[0]!, actor = `user:${transitioning.userId}@${transitioning.org.id}`;
        const distrust = async (who: typeof transitioning, target: typeof run, status: number) => {
          const why = "role-review-" + randomUUID();
          const response = await ask(hub, "POST", path(target) + "/distrust", { tok: who.token.token, body: { why } });
          eq(response.status, status, "role-scoped trust request");
          if (status === 200) eq([response.json.state, response.json.by, response.json.why, response.json.local],
            ["not_trusted", actor, why, false], "only the simulated Hub trust row changed");
          else eq([response.json.code, response.json.by, response.json.why],
            [status === 403 ? "scope_missing" : "run_not_found", undefined, undefined], "denied request reveals no trust row");
          return why;
        };
        const beforeRole = await probe();
        const first = await distrust(transitioning, run, 200);
        const lowered = await changeRole("viewer");
        const held = await probe();
        const heldIdentity = await ask(hub, "GET", "/v1/whoami", { tok: transitioning.token.token });
        await distrust(transitioning, run, 403);
        const state = await ask(hub, "GET", path(run) + "/trust", { tok: transitioning.token.token });
        eq([state.status, state.json.why, state.json.by], [200, first, actor], "the viewer cannot replace the operator's mark");
        const restored = await changeRole("operator");
        const afterRole = await probe();
        await distrust(transitioning, run, 200);
        await distrust(transitioning, peer.visible[0]!, 404);
        await distrust(peer, run, 404);
        // End the disposable matrix sign-in after the outer guard, while the Hub reads its JSON.
        const evidence = () => hub.db.$client.query(`select id, kind from actions
          where kind in ('enterprise.role_request','run.distrust') order by id`).values();
        const before = evidence();
        eq(before.filter(row => row[1] === "enterprise.role_request").length, 5, "five authenticated role observations");
        const late = new Request("http://127.0.0.1" + path(individual.visible[0]!) + "/distrust", {
          method: "POST", headers: { host: "127.0.0.1", authorization: "Bearer " + individual.token.token, "content-type": "application/json" },
          body: JSON.stringify({ why: "role-review-" + randomUUID() }),
        });
        const read = late.text.bind(late);
        let ended = false;
        late.text = async () => {
          ended = ten.revokeToken(hub.db, { ref: individual.token.id }) === individual.token.id;
          return read();
        };
        requests++;
        const denied = await hub.app.fetch(late, LOOP);
        eq([ended, denied.status, (await denied.json() as { code?: string }).code, evidence()],
          [true, 401, "token_required", before], "the second guard refuses the ended sign-in without recording a stale observation or write");
        for (const user of [admin, people[3]!]) {
          const scoped = await ask(hub, "GET", "/v1/audit?kind=enterprise.role_request", { tok: user.token.token });
          eq([scoped.status, scoped.json.total, scoped.json.actions], [200, 0, []], "tenant audit excludes cross-tenant probes");
        }
        return { beforeRole, lowered, held, heldIdentity, restored, afterRole };
      });
      eq([beforeRole.json.code, lowered.json.role, held.json.code, heldIdentity.json.role, restored.json.role, afterRole.json.code],
        ["bad_body", "viewer", "scope_missing", "viewer", "operator", "bad_body"], "one credential follows current role without changing tenant or writing a run");
      eq([heldIdentity.json.org, heldIdentity.json.actor], [transitioning.org.id, `user:${transitioning.userId}@${transitioning.org.id}`],
        "downgrade preserves the exact signed-in person and tenant");
      access_controls.role_review = [beforeRole.status, lowered.status, held.status, heldIdentity.status, restored.status, afterRole.status];
      eq(access_controls.role_review, [400, 200, 403, 200, 200, 400], "membership change applies immediately to the original token");
      eq((await ask(hub, "GET", "/v1/runs", { tok: individual.token.token })).status, 401, "revoked token refused");
      checked.revoked++;
      const registered = orgs.flatMap(org => ten.orgRepos(hub.db, org.id)).sort();
      eq(registered, orgs.flatMap(org => org.repos.map(r => r.name)).sort(), "registered enterprise inventory");
      const repoCount = registered.length;
      const companyPath = `/v1/company?company=${company}`;
      const companyRead = await ask(hub, "GET", companyPath, { tok: OWNER });
      const organisations = (companyRead.json.company.organisations as { id: string }[]).map(org => org.id);
      eq([companyRead.status, companyRead.json.company.id, organisations], [200, company, orgs.map(org => org.id)], "company contains the same 24 organisations");
      const observed = organisations.map(org => [org, operatorRepos.get(org)!] as const);
      eq(operatorRepos.size, organisations.length, "operator visibility covers each company organisation");
      eq(observed.flatMap(([, repos]) => repos).sort(), registered, "operator-visible and registered repository inventories agree");

      const operator = people.find(person => person.role === "operator" && person.userId !== matrixActors.owner)!;
      const outsider = people.find(person => person.role === "admin")!;
      const nonmember = await ask(hub, "GET", companyPath, { tok: outsider.token.token });
      eq([nonmember.status, nonmember.json.code], [404, "no_company"], "an organisation admin has no implicit portfolio access");
      const operatorWithoutGrant = await ask(hub, "GET", companyPath, { tok: operator.token.token });
      eq([operatorWithoutGrant.status, operatorWithoutGrant.json.code, operatorWithoutGrant.json.readiness],
        [404, "no_company", undefined], "an operator cannot read company readiness before a company grant");
      const grant = await ask(hub, "PUT", `/v1/company/members/${operator.userId}?company=${company}`, { tok: OWNER, body: { role: "viewer" } });
      eq(grant.status, 200, "company portfolio viewer explicitly granted");
      const viewer = await ask(hub, "GET", companyPath, { tok: operator.token.token });
      eq([viewer.status, viewer.json.role, viewer.json.company.id, viewer.json.company.members],
        [200, "viewer", company, undefined], "operator sees the authorised portfolio without member inventory");
      eq((viewer.json.company.organisations as { id: string }[]).map(org => org.id), organisations,
        "authorised operator sees the exact company organisation mapping");
      if (portfolioDir) {
        const privateRun = await ask(hub, "GET", path(orgs[0]!.repos[0]!), { tok: operator.token.token });
        eq([privateRun.status, privateRun.json.code], [404, "run_not_found"],
          "portfolio visibility does not grant this other tenant access to the primary run");
      }
      const readiness = { repos: repoCount, ready: 0, not_yet: 0, not_read: repoCount, teams: orgs.length * 2, incomplete_teams: orgs.length * 2 };
      eq(companyRead.json.readiness, readiness, "unscanned company repositories retain unknown readiness");
      eq(viewer.json.readiness, companyRead.json.readiness, "authorised operator sees the same readiness counts");
      const portfolio = {
        schema: "loki.enterprise-portfolio/1", scope: "offline_simulation", organisations: organisations.length, repositories: repoCount,
        inventory_sha256: sha256(observed.flatMap(([, repos]) => repos).sort().join("\n")),
        organisation_mapping_sha256: sha256(JSON.stringify(observed)), operator_org_reads: operatorRepos.size,
        company_viewer_status: viewer.status, company_nonmember_status: nonmember.status, readiness: viewer.json.readiness,
      };
      eq([people.length, orgs.length, repoCount, checked.identity, checked.revoked], [100, 24, 300, 112, 13], "enterprise matrix coverage");
      eq([visibility.length, detailReads.map(r => r[0])], [112, registered], "every scoped list and both detail outcomes for every registered repository");
      const accessDigest = sha256(JSON.stringify([visibility, detailReads]));
      const matrix = portfolioDir ? await matrixRecord(hub.db, true, accessDigest) : undefined;
      if (matrix) eq([matrix.inventory_sha256, matrix.organisation_mapping_sha256],
        [portfolio.inventory_sha256, portfolio.organisation_mapping_sha256], "retained project and operator inventories agree");
      const readiness_scope = { schema: "loki.enterprise-readiness/1", scope: "offline_simulation",
        inventory_sha256: portfolio.inventory_sha256, own_org_reads: ownOrgReads, own_org_empty: ownOrgEmpty,
        foreign_org_refusals: foreignOrgRefusals, ungranted_operator_company_status: operatorWithoutGrant.status,
        granted_operator_company_status: viewer.status, observed_rows: observedRows };
      eq([ownOrgReads, ownOrgEmpty, foreignOrgRefusals, observedRows], [organisations.length, organisations.length, organisations.length, 0],
        "every registered organisation has a read and an independently refused foreign read");
      out.push("ENTERPRISE_TENANCY " + JSON.stringify({ users: people.length, organisations: orgs.length, repositories: repoCount,
        inventory_sha256: sha256(registered.join("\n")), teams: orgs.length * 2, roles, cross_org_users: collaborators.length, requests, checks: checked,
        portfolio, readiness_scope, access_controls, matrix }));
    } finally {
      clearTimeout(timeout);
      hub.close();
    }
  });
}

t.close();
process.stdout.write = realOut;
for (const l of out) realOut(`${l}\n`);
if (process.env.LOKI_TEST_PG) realOut("PG_FIXTURE_COMPLETE\n"); // console.log stays captured for the secrecy checks
process.exit(out.some(l => l.startsWith("FAIL ")) ? 1 : 0); // open timers must not keep the driver alive after its results
