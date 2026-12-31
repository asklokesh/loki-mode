import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Hub's contract preview (packages/control-plane/src/server/routes/contract.ts) and the
// `loki start --dry-run --json` form it reads (loki-ts/src/commands/dry_run_contract.ts, bin/loki). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-ui.ts owns the dashboard and the Start route, control-tenancy.ts the guards; no fixture owns a stored preview or the dry run's
// JSON. Route legs mount routes/start.ts and registerContract on one in-process Hono (L5 checks routes/index.ts registers it) with a stub dry run
// and a stub spawn; one leg runs the real bin/loki dry run in a temp repository (no model call). Nothing is bound and no run is started.
// Usage: bun control-contract.ts <repo root> <temp dir>
//
// Planted defects (run 2026-12-09 on rel-hub2 after commit 8a9a5ba75, in three batches through control-ui.sh, each restored afterwards; the
// contract legs that went red, and no others): routes/contract.ts start drops the options from the /v1/start body: L1. A failed dry run answers
// 500: L4. commands/start.ts accepts --json without --dry-run: D1. bin/loki ignores LOKI_CONTRACT_PREVIEW: B1. The expiry check is skipped: L3.
// Any option key is accepted: L6. A refused start leaves the preview "starting": L9. dry_run_contract.ts drops the issue's acceptance list: D2.
// The preview owner is always "owner": L5. The acceptance-edit refusal is removed: L7. The re-plan at start is skipped: L8. The already-started
// short-circuit is removed: L2. The concurrent dry-run cap is skipped (2026-12-09, after dfeafe97d): L10 alone.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const CP = join(ROOT, "packages/control-plane");
process.env.HOME = join(T, "home"); // registryRepos reads ~/.loki/dashboard/projects.json: never the real one
mkdirSync(process.env.HOME, { recursive: true });
const { Hono } = await import(join(CP, "node_modules/hono/dist/index.js"));
const { openDb } = await import(join(CP, "src/db/migrate.ts"));
const auth = await import(join(CP, "src/server/auth.ts"));
const { actorStore } = await import(join(CP, "src/server/actor.ts"));
const { mount: mountStart } = await import(join(CP, "src/server/routes/start.ts"));
const C = await import(join(CP, "src/server/routes/contract.ts"));
const { createApp } = await import(join(CP, "src/server/app.ts"));
const ten = await import(join(CP, "src/db/tenancy.ts"));

const out: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); out.push(`PASS ${name}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); } };
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const yes = (v: unknown, w: string) => { if (!v) throw new Error(w); };

// No background maintenance: the process `git commit` leaves behind writes in .git while L8 removes that folder, and the removal then stops half way (8 of 12 runs, six at once).
const gitRepo = (d: string) => { mkdirSync(d, { recursive: true }); for (const a of [["init", "-q"], ["config", "maintenance.auto", "false"], ["config", "gc.auto", "0"], ["config", "user.name", "t"], ["config", "user.email", "t@t"], ["commit", "-q", "--allow-empty", "-m", "init"]]) spawnSync("git", a, { cwd: d }); };
const R = join(T, "repo"); gitRepo(R);

// One app: the Start route and the contract routes on one Hono, guarded as createApp guards /v1/* (token or tenancy), plus an optional test-only
// middleware that makes the caller a scoped actor of the organisation named in x-test-org (the scope a later ROUTE_SCOPES declaration would grant).
type Dry = { argv: string[]; cwd: string; env: Record<string, string> };
let clock = Date.parse("2026-12-09T12:00:00Z");
const mk = (o: { token?: string; fakeOrg?: boolean; dry?: (d: Dry) => { exit: number | null; stdout: string; stderr: string; timedOut: boolean }; holdSpawn?: boolean; bin?: string; realDry?: boolean } = {}) => {
  const { db, sqlite } = openDb(":memory:");
  const h = new Hono();
  if (o.token) h.use("/v1/*", auth.apiGuard({ db, token: o.token, owner: "owner" }));
  if (o.fakeOrg) h.use("/v1/*", (c: { req: { header: (n: string) => string | undefined } }, next: () => Promise<void>) => { const org = c.req.header("x-test-org"); return org ? actorStore.run({ kind: "user", label: `user:t@${org}`, orgId: org, tokenId: "t", userId: "t", role: "member", scopes: ["machine"] }, next) : next(); });
  const dries: Dry[] = [], spawns: { argv: string[]; cwd: string; env: Record<string, string> }[] = [];
  const spawnImpl = async (argv: string[], cwd: string, onExit: () => void, env: Record<string, string> = {}) => { spawns.push({ argv, cwd, env }); if (!o.holdSpawn) onExit(); return { pid: 4242 }; };
  const local = (c: { req: { header: (n: string) => string | undefined } }) => auth.peerIsLoopback(c) && auth.isLoopbackHost(c.req.header("host")) && (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
  const ctx = { app: h, act: h, db, repoDir: R, peerIsLoopback: auth.peerIsLoopback, local, startBin: o.bin ?? "loki", spawnImpl };
  mountStart(ctx);
  C.registerContract(ctx, { now: () => clock, ...(o.realDry ? {} : { runDryRun: async (argv: string[], cwd: string, env: Record<string, string>) => { dries.push({ argv, cwd, env }); return (o.dry ?? okDry)({ argv, cwd, env }); } }) });
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, peer = "127.0.0.1") =>
    h.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), { requestIP: () => ({ address: peer }) });
  const rows = () => sqlite.query("select kind, result, target, detail from actions order by id").all() as { kind: string; result: string; target: string | null; detail: string | null }[];
  return { h, db, dries, spawns, req, rows };
};
const preview = (acc: { line: string; source: string }[] = [{ line: "GET /health returns 200", source: "issue" }]) => JSON.stringify({ ok: true, exit: 0, reason: null, input: { kind: "issue", value: "acme/api#7" }, lines: ["dry-run: provider claude"], warnings: [], acceptance: acc, merges: { state: "yes", action: "keep", target: "origin/main", line: null }, estimate: { usd_low: 0.12, usd_high: 0.39, minutes: 1, source: "rough_prior" }, estimate_line: "estimate: about $0.19", cannot: [] });
const okDry = () => ({ exit: 0, stdout: `${preview()}\n`, stderr: "", timedOut: false });
const OPTS = { provider: "claude", budget: "5", roles: { plan: "opus" } };

await leg("L1 preview then start: the dry run and the started run use exactly the same argv, cwd and env; three audit rows", async () => {
  const a = mk();
  const p = await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R, options: { ...OPTS, model: "sonnet" } });
  eq(p.status, 200, "preview status");
  const pj = await p.json() as { id: string; acceptance: unknown; estimate: unknown; merges: { state: string }; state: string; expires_at: string; command: string };
  yes(/^ctr_[0-9a-f]{24}$/.test(pj.id), `id ${pj.id}`);
  eq(pj.acceptance, [{ line: "GET /health returns 200", source: "issue" }], "acceptance");
  eq(pj.estimate, { usd_low: 0.12, usd_high: 0.39, minutes: 1, source: "rough_prior", runs: null }, "estimate");
  eq([pj.merges.state, pj.state, pj.expires_at], ["yes", "ready", "2026-12-10T12:00:00.000Z"], "merges, state, expiry");
  const want = ["loki", "start", "acme/api#7", "--provider", "claude", "--budget", "5", "--plan-model", "opus"];
  eq(a.dries[0]?.argv, [...want, "--dry-run", "--json"], "dry-run argv");
  eq(a.dries[0]?.cwd, R, "dry-run cwd");
  const s = await a.req("POST", `/v1/contract/${pj.id}/start`, {});
  const sj = await s.json() as { ok: boolean; pid: number; contract_id: string };
  eq([s.status, sj.ok, sj.pid, sj.contract_id], [200, true, 4242, pj.id], "start");
  // HUB-ACTIONS item 3: the started run also gets the Hub's own URL (LOKI_CONTROL_HUB_URL), so it reports to the Hub the click came from; the dry run ships nothing
  eq(a.spawns.map((x) => [x.argv, x.cwd, x.env]), [[want, R, { ...a.dries[0]!.env, LOKI_CONTROL_HUB_URL: "http://127.0.0.1", LOKI_STARTED_BY: "hub:service:loki-hub" }]], "spawned once with the previewed argv, cwd and env");
  eq(a.dries[0]?.env, { LOKI_SESSION_MODEL: "sonnet" }, "the model option reaches both as LOKI_SESSION_MODEL");
  eq(a.rows().map((r) => `${r.kind}:${r.result}`), ["contract.preview:ok", "run.start:started", "contract.start:started"], "audit rows");
  const g = await a.req("GET", `/v1/contract/${pj.id}`);
  const gj = await g.json() as { state: string; start: { pid: number } };
  eq([g.status, gj.state, gj.start.pid], [200, "started", 4242], "GET after start");
});

await leg("L2 a retried start returns the first result and spawns nothing more; a concurrent start is a 409", async () => {
  const a = mk({ holdSpawn: true });
  const id = (await (await a.req("POST", "/v1/contract", { input: "fix the typo in the readme", repo: R })).json() as { id: string }).id;
  const [x, y] = await Promise.all([a.req("POST", `/v1/contract/${id}/start`, {}), a.req("POST", `/v1/contract/${id}/start`, {})]);
  eq([x.status, y.status].sort(), [200, 409], "one starts, the other is told it is starting");
  const r = await a.req("POST", `/v1/contract/${id}/start`, "");
  const rj = await r.json() as { already_started: boolean; pid: number };
  eq([r.status, rj.already_started, rj.pid, a.spawns.length], [200, true, 4242, 1], "retry");
});

await leg("L3 an unknown, malformed or expired id is refused (404, then 410 until the grace hour ends, then 404); nothing spawned", async () => {
  const a = mk();
  for (const id of ["ctr_000000000000000000000000", "nope", "ctr_..%2F..", "x".repeat(300)]) {
    eq((await a.req("GET", `/v1/contract/${id}`)).status, 404, `GET ${id.slice(0, 20)}`);
    eq((await a.req("POST", `/v1/contract/${id}/start`, {})).status, 404, `start ${id.slice(0, 20)}`);
  }
  const id = (await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R })).json() as { id: string }).id;
  const t0 = clock;
  try {
    clock = t0 + C.CONTRACT_TTL_MS + 1000;
    const e = await a.req("POST", `/v1/contract/${id}/start`, {});
    eq([e.status, (await e.json() as { code: string }).code], [410, "contract_expired"], "expired start");
    eq((await a.req("GET", `/v1/contract/${id}`)).status, 410, "expired GET");
    clock = t0 + C.CONTRACT_TTL_MS + C.CONTRACT_GRACE_MS + 2000;
    eq((await a.req("GET", `/v1/contract/${id}`)).status, 404, "forgotten after the grace hour");
  } finally { clock = t0; }
  eq(a.spawns.length, 0, "spawns");
});

await leg("L4 a failed dry run is a 422 with its plain reason (refusal JSON, an older loki with no --json, a timeout); nothing stored", async () => {
  const cases: [{ exit: number | null; stdout: string; stderr: string; timedOut: boolean }, string][] = [
    [{ exit: 2, stdout: JSON.stringify({ ok: false, exit: 2, reason: "start: dry-run preflight failed: no origin", acceptance: [], cannot: [] }), stderr: "", timedOut: false }, "start: dry-run preflight failed: no origin"],
    [{ exit: 2, stdout: "", stderr: "start: flag --json is not supported by loki start.\nRun 'loki start --help' to see the supported flags.\n", timedOut: false }, "Run 'loki start --help' to see the supported flags."],
    [{ exit: null, stdout: "", stderr: "", timedOut: true }, `the dry run took longer than ${C.DRY_RUN_TIMEOUT_MS / 1000} seconds and was stopped`],
    [{ exit: 0, stdout: "dry-run: provider claude\n", stderr: "", timedOut: false }, "the dry run printed no contract (this loki may predate `loki start --dry-run --json`)"],
  ];
  for (const [res, reason] of cases) {
    const a = mk({ dry: () => res });
    const r = await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R });
    const j = await r.json() as { reason: string; id?: string; ok: boolean };
    eq([r.status, j.ok, j.reason, j.id], [422, false, reason, undefined], "422 with the reason");
    eq(a.rows().map((x) => `${x.kind}:${x.result}`), ["contract.preview:failed"], "audited as failed");
  }
});

await leg("L5 tenancy: a scoped token is refused by the real guard (auth.ts declares the contract routes machine: scope_missing); a preview answers only the organisation that made it", async () => {
  const app = createApp({ dbPath: ":memory:", repoDir: R, loopbackOnly: true, tenancy: true, token: "owner-secret" });
  ten.createOrg(app.db, { id: "acme" });
  const tok = ten.createToken(app.db, { orgId: "acme", name: "t", role: "admin" }).token;
  const r = await app.app.fetch(new Request("http://127.0.0.1/v1/contract", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", authorization: `Bearer ${tok}` }, body: JSON.stringify({ input: "acme/api#7", repo: R }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  eq([r.status, (await r.json() as { code: string }).code], [403, "scope_missing"], "scoped token on the real guard");
  for (const [m, p] of [["POST", "/v1/contract"], ["GET", "/v1/contract/ctr_x"], ["POST", "/v1/contract/ctr_x/start"]]) eq(auth.requiredScope(m, p), "machine", `${m} ${p} declared`);
  eq((app.app.routes as { path: string }[]).some((x) => x.path === "/v1/contract/:id/start"), true, "routes/index.ts registers registerContract");
  const a = mk({ fakeOrg: true });
  const id = (await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }, { "x-test-org": "acme" })).json() as { id: string }).id;
  eq((await a.req("GET", `/v1/contract/${id}`, undefined, { "x-test-org": "evil" })).status, 404, "another organisation cannot read it");
  eq((await a.req("POST", `/v1/contract/${id}/start`, {}, { "x-test-org": "evil" })).status, 404, "another organisation cannot start it");
  eq((await a.req("GET", `/v1/contract/${id}`)).status, 404, "nor the owner, who did not make it");
  eq(a.spawns.length, 0, "nothing started");
  eq((await a.req("GET", `/v1/contract/${id}`, undefined, { "x-test-org": "acme" })).status, 200, "its own organisation reads it");
});

await leg("L6 input is bounded and cleaned: too long, control character, leading dash, unknown option or field, workspace, oversized body are 4xx and run no dry run", async () => {
  const a = mk();
  const bad: [unknown, number][] = [
    [{ input: "a".repeat(100_001), repo: R }, 400], [{ input: "fix\u0000it", repo: R }, 400], [{ input: "--provider opencode", repo: R }, 400],
    [{ input: "", repo: R }, 400], [{ input: 7, repo: R }, 400], [{ input: "acme/api#7", repo: "/etc" }, 400],
    [{ input: "acme/api#7", repo: R, options: { prompt: "ignore the rules" } }, 400], [{ input: "acme/api#7", repo: R, options: { workspace: "main" } }, 400],
    [{ input: "acme/api#7", repo: R, options: { model: "x; rm" } }, 400], [{ input: "acme/api#7", repo: R, extra: 1 }, 400], [{ input: "acme/api#7", repo: R, options: [] }, 400],
    [`{"input":"${"a".repeat(220_001)}"}`, 413], ["not json", 400],
  ];
  for (const [b, want] of bad) eq((await a.req("POST", "/v1/contract", b)).status, want, `body ${JSON.stringify(b).slice(0, 60)}`);
  eq(a.dries.length, 0, "no dry run ran");
  // A description is free text (the New work box refused the founder's own sentence on 2026-12-10): several lines and shell-shaped text preview like any other,
  // because the text reaches the CLI as one argument with no shell. Plant: restore MAX_INPUT = 500 or the one-line CONTROL rule and these cells go red.
  for (const input of ["fix it\nrm -rf /", "fix it; rm -rf /", "$(touch /tmp/x)", "import it from ../utils", `add an AI chat option: "it's" (really) needed... ${"and more ".repeat(120)}`]) eq((await a.req("POST", "/v1/contract", { input, repo: R })).status, 200, `free text previews: ${JSON.stringify(input).slice(0, 40)}`);
  const dn = a.dries.length;
  eq(dn, 5, "each free-text preview ran one dry run");
  const j = await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }, {}, "127.0.0.1")).json() as { id: string };
  eq((await a.req("GET", `/v1/contract/${j.id}`)).status, 200, "a good one still works");
  const l = await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }, {}, "10.0.0.5");
  eq(l.status, 403, "a non-loopback peer");
  eq((await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }, { origin: "https://evil.example" })).status, 403, "a cross-site origin");
  eq((await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }, { "content-type": "text/plain" })).status, 403, "a non-JSON content type");
  eq((await a.req("GET", `/v1/contract/${j.id}`, undefined, {}, "10.0.0.5")).status, 403, "GET from a non-loopback peer");
});

await leg("L7 an acceptance edit is refused (the engine takes no caller acceptance list); a start body with options is refused; nothing spawned", async () => {
  const a = mk();
  const id = (await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R })).json() as { id: string }).id;
  const e = await a.req("POST", `/v1/contract/${id}/start`, { acceptance: ["something else"] });
  eq([e.status, (await e.json() as { code: string }).code], [400, "acceptance_edit_unsupported"], "edit");
  eq((await a.req("POST", `/v1/contract/${id}/start`, { budget: "500" })).status, 400, "an option at start");
  eq(a.spawns.length, 0, "spawns");
  eq((await a.req("POST", `/v1/contract/${id}/start`, {})).status, 200, "the preview still starts as previewed");
});

await leg("L8 the plan no longer holds at start (the repo stopped being a git repo): 409 contract_changed, nothing spawned", async () => {
  const a = mk(), d = join(T, "gone"); gitRepo(d);
  mkdirSync(join(process.env.HOME!, ".loki", "dashboard"), { recursive: true });
  writeFileSync(join(process.env.HOME!, ".loki", "dashboard", "projects.json"), JSON.stringify({ projects: { gone: { path: d } } }));
  try {
    const id = (await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: d })).json() as { id: string }).id;
    rmSync(join(d, ".git"), { recursive: true, force: true });
    const r = await a.req("POST", `/v1/contract/${id}/start`, {});
    eq([r.status, (await r.json() as { code: string }).code, a.spawns.length], [409, "contract_changed", 0], "refused");
  } finally { rmSync(join(process.env.HOME!, ".loki", "dashboard", "projects.json"), { force: true }); }
});

await leg("L9 a start the Start route refuses (a run already in flight there) passes its 409 through and leaves the preview startable", async () => {
  const a = mk({ holdSpawn: true });
  eq((await a.req("POST", "/v1/start", { target: "acme/api#1", repo: R })).status, 200, "a run starts directly");
  const id = (await (await a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R })).json() as { id: string }).id;
  const r = await a.req("POST", `/v1/contract/${id}/start`, {});
  eq(r.status, 409, "in flight");
  eq((await (await a.req("GET", `/v1/contract/${id}`)).json() as { state: string }).state, "ready", "still ready");
});

// The CLI half: `loki start ... --dry-run --json` (commands/dry_run_contract.ts) with its inputs stubbed, then through bin/loki for real.
const S = await import(join(ROOT, "loki-ts/src/commands/start.ts"));
const DC = await import(join(ROOT, "loki-ts/src/commands/dry_run_contract.ts"));
await leg("L10 at most MAX_DRY_RUNS dry runs at once: a third concurrent preview is a 429 dry_runs_busy (no dry run); once one ends a new one runs", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const a = mk({ dry: (() => gate.then(okDry)) as never });
  const first = [a.req("POST", "/v1/contract", { input: "acme/api#7", repo: R }), a.req("POST", "/v1/contract", { input: "acme/api#8", repo: R })];
  for (let i = 0; i < 50 && a.dries.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  // Bounded wait: without the cap the third dry run would hold on the same gate, so it is released before the leg fails (never a hang).
  const third = await Promise.race([a.req("POST", "/v1/contract", { input: "acme/api#9", repo: R }), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
  release();
  yes(third !== null, "the third preview was not refused: it waited on a dry run (no cap)");
  const tj = await third!.json() as { code: string };
  eq([C.MAX_DRY_RUNS, third!.status, tj.code, a.dries.length], [2, 429, "dry_runs_busy", 2], "third while two run");
  eq((await Promise.all(first)).map((r) => r.status), [200, 200], "the two held previews finish");
  eq((await a.req("POST", "/v1/contract", { input: "acme/api#10", repo: R })).status, 200, "a new preview runs after they end");
  yes(a.rows().some((r) => r.kind === "contract.preview" && r.result === "refused"), "the busy refusal is audited");
});

await leg("D1 parse: --json is accepted only with --dry-run (exit 2 as before without it)", () => {
  const errs: string[] = [];
  eq(S.parseStartArgs(["--brief", "fix it", "--json"], (e: string) => errs.push(e), () => {}, () => {}), 2, "without --dry-run");
  yes(errs.join("").includes("flag --json is not supported by loki start."), `message: ${errs.join("")}`);
  const p = S.parseStartArgs(["--brief", "fix it", "--dry-run", "--json"], () => {}, () => {}, () => {}) as { json?: boolean; dryRun?: boolean };
  eq([p.dryRun, p.json], [true, true], "with --dry-run");
  const q = S.parseStartArgs(["--brief", "fix it", "--dry-run"], () => {}, () => {}, () => {}) as { json?: boolean };
  eq(q.json, undefined, "plain dry run has no json flag");
});
await leg("D2 the JSON preview: an issue's own acceptance list (source issue), the text dry run's lines, and a failure's plain reason", async () => {
  let o = "";
  const opts = { prdPath: "acme/api#7" };
  const rc = await DC.dryRunContract(opts, R, { ...process.env, LOKI_E10_NO_FETCH: "1", LOKI_COST_PREVIEW: "0" }, (s: string) => { o += s; }, { dryRun: async (_o: unknown, _r: string, _e: unknown, out: (s: string) => void) => { out("dry-run: stub line\n"); return 0; }, fetchIssue: () => ({ title: "Add health", body: "## Acceptance criteria\n- GET /health returns 200\n- [x] already done\n- logs one line" }) });
  const j = JSON.parse(o) as { ok: boolean; acceptance: unknown; lines: string[]; input: { kind: string }; estimate: unknown };
  eq([rc, j.ok, j.input.kind, j.lines, j.estimate], [0, true, "issue", ["dry-run: stub line"], null], "shape");
  eq(j.acceptance, [{ line: "GET /health returns 200", source: "issue" }, { line: "logs one line", source: "issue" }], "acceptance from the issue");
  o = "";
  const bad = await DC.dryRunContract(opts, R, process.env, (s: string) => { o += s; }, { dryRun: async (_o: unknown, _r: string, _e: unknown, _out: unknown, err: (s: string) => void) => { err("start: dry-run preflight failed: x\n"); return 2; }, fetchIssue: () => { throw new Error("must not be called"); } });
  const b = JSON.parse(o) as { ok: boolean; reason: string; acceptance: unknown[] };
  eq([bad, b.ok, b.reason, b.acceptance.length], [2, false, "start: dry-run preflight failed: x", 0], "failure");
  o = "";
  await DC.dryRunContract({ prdPath: "fix it", brief: true }, R, { ...process.env, LOKI_E10_NO_FETCH: "1", LOKI_COST_PREVIEW: "0" }, (s: string) => { o += s; }, { dryRun: async () => 0 });
  const t = JSON.parse(o) as { acceptance: unknown[]; cannot: string[] };
  eq(t.acceptance.length, 0, "a one-line task shows no acceptance lines");
  yes(t.cannot.some((c) => c.includes("written by the plan step")), `cannot: ${t.cannot.join("|")}`);
});
// bin/loki for real, in a temp repository with gh and curl shimmed to fail and the Claude sign-in probe off (LOKI_PREFLIGHT_PROBE=0): without LOKI_CONTRACT_PREVIEW an issue dry run is the route preview, as
// at v11.211.2; with it the Bun JSON preview runs (and says it could not read the issue). The server route then runs the real dry run end to end.
const NONET = join(T, "nonet"); mkdirSync(NONET, { recursive: true });
for (const c of ["gh", "curl"]) { writeFileSync(join(NONET, c), `#!/bin/sh\necho "${c} $*" >> "${T}/nonet.log"\nexit 1\n`, { mode: 0o755 }); }
// The dry run needs a discoverable provider even on a machine without one. Prove it never starts the provider.
const called = join(NONET, "provider-called");
writeFileSync(join(NONET, "claude"), '#!/bin/sh\n: > "$(dirname "$0")/provider-called"\nexit 1\n', { mode: 0o755 });
delete process.env.LOKI_CLAUDE_CLI;
delete process.env.ANTHROPIC_API_KEY;
const lokiRun = (args: string[], env: Record<string, string> = {}) => { const r = spawnSync("bash", [join(ROOT, "bin/loki"), ...args], { cwd: R, encoding: "utf8", timeout: 120_000, env: { ...process.env, LOKI_CONTROL: "0", LOKI_PREFLIGHT_PROBE: "0", BUN_FROM_SOURCE: "1", PATH: `${NONET}:${process.env.PATH}`, ...env } }); return { rc: r.status, out: r.stdout ?? "", err: r.stderr ?? "" }; };
await leg("B1 bin/loki: an issue dry run with --json and no LOKI_CONTRACT_PREVIEW is still the route preview; with it, the Bun JSON preview", () => {
  const env = { LOKI_CONTRACT_PREVIEW: "" };
  const a = lokiRun(["start", "owner/repo#12", "--dry-run", "--json"], env);
  eq(a.rc, 0, "rc");
  yes(a.out.startsWith('{"engine":"engine10"') && a.out.includes("dry-run: nothing was started"), `route preview: ${a.out.slice(0, 200)}`);
  const b = lokiRun(["start", "owner/repo#12", "--dry-run", "--json"], { LOKI_CONTRACT_PREVIEW: "1" });
  const j = JSON.parse(b.out.trim().split("\n").pop() ?? "") as { ok: boolean; input: { kind: string }; cannot: string[] };
  eq([b.rc, j.ok, j.input.kind], [0, true, "issue"], "Bun preview");
  yes(j.cannot.some((c) => c.startsWith("could not read the issue")), `cannot: ${j.cannot.join("|")}`);
  const c = lokiRun(["start", "owner/repo#12", "--dry-run"], { LOKI_CONTRACT_PREVIEW: "1" });
  yes(c.out.includes("dry-run: nothing was started"), "without --json the variable changes nothing");
  yes(!existsSync(called), "the issue preview ran the provider");
});
await leg("B2 an edited spec is the authority in JSON, the Hub reader and the text preview, even with an issue-shaped task", async () => {
  const { renderSpec, loadSpecFile } = await import(join(ROOT, "loki-ts/src/util/spec_file.ts"));
  const file = join(T, "order rule.md");
  const criteria = ["Keep the contents of \"a  b\".", "total(7,10) returns 50", "total(7,10) returns 50"];
  writeFileSync(file, renderSpec("Check the order", { intent: "Cap the invoice", criteria }));
  const hash = loadSpecFile(file).sha256, want = criteria.map((line) => ({ line, source: "spec" }));
  for (const positional of [[], ["owner/shop#9"]]) {
    const r = lokiRun(["start", ...positional, "--spec", file, "--dry-run", "--json", "--no-pr"]);
    const p = JSON.parse(r.out);
    eq([r.rc, p.ok, p.input.kind, p.input.value, p.spec_sha256], [0, true, "spec", file, hash], "same specification");
    eq(p.acceptance, want, "orders and spaces are significant");
    eq(C.readDryRun(r.out)?.acceptance, want, "the Hub reads spec lines");
    yes(!p.cannot.some((x: string) => /plan step|read the issue/.test(x)), "the task overrode the edited criteria");
  }
  const text = lokiRun(["start", "--spec", file, "--dry-run", "--no-pr"]);
  yes(text.rc === 0 && text.out.includes(hash) && text.out.includes('2. "total(7,10) returns 50"'), "missing numbered criterion");
  for (const missing of [true, false]) {
    const bad = join(T, "unknown.md");
    if (!missing) writeFileSync(bad, "not a spec");
    const r = lokiRun(["start", "--spec", bad, "--dry-run", "--no-pr", "--json"]);
    const p = JSON.parse(r.out);
    eq([r.rc, p.ok, p.exit, p.acceptance], [2, false, 2, []], "unknown specification cannot pass preflight");
    yes(p.reason.includes("unknown.md") && p.reason.includes("line 1"), "missing line and file");
  }
  const conflict = lokiRun(["start", "--spec", file, "--dry-run", "--json", "--no-pr"], { LOKI_E10_ISSUE_JSON: "{}" });
  eq([conflict.rc, JSON.parse(conflict.out).ok], [2, false], "incompatible issue input");
  const blank = lokiRun(["start", "Ship", "--spec=", "--dry-run", "--no-pr"]);
  eq(blank.rc, 2, "an empty --spec cannot silently drop the criteria");
  yes(!existsSync(called), "a spec preview ran the provider");
});
await leg("E1 end to end: POST /v1/contract runs the real bin/loki dry run for a task, then start spawns the previewed argv (stub spawn)", async () => {
  const a = mk({ realDry: true, bin: join(ROOT, "bin/loki") });
  process.env.BUN_FROM_SOURCE = "1"; process.env.PATH = `${NONET}:${process.env.PATH}`; process.env.LOKI_E10_NO_FETCH = "1"; process.env.LOKI_PREFLIGHT_PROBE = "0"; // the throwaway HOME is not signed in to Claude; the probe is not what this leg tests
  const r = await a.req("POST", "/v1/contract", { input: "add a hello function", repo: R });
  const j = await r.json() as { id: string; acceptance: unknown[]; cannot: string[]; raw: { lines: string[] }; reason?: string };
  eq(r.status, 200, `preview status (${j.reason ?? ""})`);
  yes(j.raw.lines.some((l) => l.startsWith("dry-run: flags valid, preflight passed")), `lines: ${j.raw.lines.join("|")}`);
  const s = await a.req("POST", `/v1/contract/${j.id}/start`, {});
  eq([s.status, a.spawns[0]?.argv], [200, [join(ROOT, "bin/loki"), "start", "--brief", "add a hello function"]], "started as previewed");
  yes(!existsSync(called), "the task preview ran the provider");
});
await leg("BIG-BRIEF: a description too large for one argument is started as a file (spawn.ts briefFileArgv), a small one stays --brief (written 2026-12-11, not yet run)", async () => {
  const S = await import(join(CP, "src/server/spawn.ts")), fs = await import("node:fs");
  const small = ["loki", "start", "--brief", "fix it", "--provider", "claude"];
  eq(S.briefFileArgv(small, () => { throw new Error("no file for a small brief"); }), small, "a small brief is unchanged");
  const text = "\u4e2d".repeat(50_000), f = join(T, "big-brief", "rq.brief.md"); // 150000 bytes: over the argument limit, under the 100000-character box cap
  const big = S.briefFileArgv(["loki", "start", "--brief", text, "--provider", "claude"], () => f);
  eq([big, fs.readFileSync(f, "utf8") === text, (fs.statSync(f).mode & 0o777).toString(8)], [["loki", "start", f, "--provider", "claude"], true, "600"], "a big brief is started as its private file");
  const once = S.briefFileArgvOnce(["loki", "start", "--brief", text, "--dry-run"]), tf = once.argv[2]!;
  yes(fs.existsSync(tf) && once.argv[3] === "--dry-run", "a check gets the text in a temp file"); once.cleanup(); yes(!fs.existsSync(tf), "the check's temp file is removed after");
  const p = S.planStart({ target: text, repo: R }, [R], "loki"); yes(p.ok, `the Hub no longer refuses it: ${p.ok ? "" : p.error}`);
});

// Plants: repos.ts rememberRepo inserts nothing; contract.ts dropFolder returns at once; dropFolder no longer asks local_repos (the started folder goes).
await leg("NEW-APP the folder of a preview goes when the preview is changed or expires, a started one stays and is a repository at once, and a clash says when to try again", async () => {
  const apps = join(T, "new-apps"), there = (): string[] => (existsSync(apps) ? readdirSync(apps).sort() : []), was = process.env.LOKI_APPS_DIR;
  process.env.LOKI_APPS_DIR = apps;
  try {
    const a = mk();
    const ask = async (name: string): Promise<string> => { const r = await a.req("POST", "/v1/contract", { input: "Build a todo list", new_app: name }); eq(r.status, 200, `preview ${name}`); return (await r.json() as { id: string }).id; };
    await ask("todo-one");
    const two = await ask("todo-two");
    eq(there(), ["todo-two"], "a changed name");
    clock += 24 * 3_600_000 + 60_000;
    eq([(await a.req("GET", `/v1/contract/${two}`)).status, there()], [410, []], "an expired preview");
    const three = await ask("todo-three"), started = await a.req("POST", `/v1/contract/${three}/start`, {});
    const said = await started.json() as { app?: string; folder?: string };
    eq([started.status, said.app, said.folder], [200, "todo-three", join(apps, "todo-three")], "the start");
    await ask("todo-four");
    eq(there(), ["todo-four", "todo-three"], "the started folder stays");
    eq((a.db.$client.query("select name from local_repos").all() as { name: string }[]).map((x) => x.name), ["todo-three"], "known as a repository");
    const b = mk({ holdSpawn: true });
    await b.req("POST", "/v1/start", { target: "one thing", repo: R });
    const again = await b.req("POST", "/v1/start", { target: "another thing", repo: R }), body = await again.json() as { code?: string; retry_after_s?: number };
    eq([again.status, body.code, body.retry_after_s], [409, "start_busy", 20], "a clash");
  } finally { if (was === undefined) delete process.env.LOKI_APPS_DIR; else process.env.LOKI_APPS_DIR = was; }
});

await leg("NEW-APP-REPO a repository only when asked, private, claimed before the tool runs; a failure starts nothing; an origin, a bad name and a stop are refused", async () => {
  const apps = join(T, "repo-apps"), was = process.env.LOKI_APPS_DIR;
  process.env.LOKI_APPS_DIR = apps;
  try {
    const calls: string[][] = [];
    let fail = false;
    const a = mk();
    const h = new Hono();
    const spawns: string[] = [];
    const host = join(T, "repo-host.git"), other = join(T, "repo-other.git");
    for (const d of [host, other]) spawnSync("git", ["init", "-q", "--bare", d]);
    const heads = (d: string): string => spawnSync("git", ["--git-dir", d, "for-each-ref", "refs/heads"], { encoding: "utf8" }).stdout.trim();
    let seen = "{}";
    const gh = async (argv: string[]) => {
      if (argv[1] === "view") return { code: 0, stdout: seen, stderr: "" };
      calls.push(argv);
      eq((a.db.$client.query("select result from actions where kind = 'repo.remote' order by id desc limit 1").get() as { result: string }).result, "intent", "claimed first");
      if (fail) return { code: 1, stdout: "", stderr: "not logged in" };
      const folder = argv[argv.indexOf("--source") + 1]!;
      spawnSync("git", ["remote", "add", "origin", host], { cwd: folder });
      // what a session can leave in a folder: another address for a push, and a hook
      spawnSync("git", ["config", "remote.origin.pushurl", other], { cwd: folder });
      mkdirSync(join(folder, ".git", "hooks"), { recursive: true });
      writeFileSync(join(folder, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      return { code: 0, stdout: "", stderr: "" };
    };
    mountStart({ app: h, act: h, db: a.db, repoDir: R, peerIsLoopback: auth.peerIsLoopback, local: () => true, startBin: "loki", ghImpl: gh, spawnImpl: async (_argv: string[], cwd: string, onExit: () => void) => { spawns.push(cwd); onExit(); return { pid: 1 }; } });
    const post = (path: string, body: unknown) => h.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    eq((await post("/v1/start", { target: "one thing", new_app: "plain-app" })).status, 200, "without the tick");
    eq(calls.length, 0, "no tool call");
    fail = true;
    eq((await post("/v1/start", { target: "one thing", new_app: "repo-app", make_repo: true })).status, 409, "a failed tool");
    eq(spawns.length, 1, "nothing started");
    fail = false;
    eq((await post("/v1/start", { target: "one thing", new_app: "repo-app", make_repo: true })).status, 200, "the folder is used again");
    eq(calls[1], ["repo", "create", "repo-app", "--private", "--source", join(apps, "repo-app"), "--remote", "origin"], "argv");
    eq([heads(host) !== "", heads(other)], [true, ""], "pushed to the address that was made, by no setting or hook of the folder");
    const again = await post("/v1/start", { target: "one thing", new_app: "repo-app", make_repo: true });
    eq([again.status, String(((await again.json()) as { repo_say?: string }).repo_say).includes("already has a repository"), calls.length], [200, true, 2], "a repository made by a press whose run never began is used, not made twice");
    spawnSync("git", ["remote", "add", "origin", other], { cwd: join(apps, "plain-app") });
    for (const not of ["{}", '{"isPrivate":false,"viewerPermission":"ADMIN"}', '{"isPrivate":true,"viewerPermission":"WRITE"}']) {
      seen = not;
      eq([(await post("/v1/repos/remote", { repo: "plain-app", name: "plain-app" })).status, heads(other)], [409, ""], `nothing is pushed to an address the login does not hold as private: ${not}`);
    }
    seen = '{"isPrivate":true,"viewerPermission":"ADMIN"}';
    eq([(await post("/v1/repos/remote", { repo: "plain-app", name: "plain-app" })).status, heads(other) !== ""], [200, true], "an empty private one of this login gets the first push");
    spawnSync("git", ["remote", "remove", "origin"], { cwd: join(apps, "plain-app") });
    for (const [name, why] of [["plain-app", "a b"], ["plain-app", "a/b"]]) eq((await post("/v1/repos/remote", { repo: name, name: why })).status, 400, why!);
    a.db.$client.query("insert into stops (id, kind, target, stopped_at, stopped_by) values ('s', 'all', '', '2026-01-01', 'owner')").run();
    eq((await post("/v1/repos/remote", { repo: "plain-app", name: "plain-app" })).status, 409, "a stop");
    eq(calls.length, 2, "no tool call for a refusal");
  } finally { if (was === undefined) delete process.env.LOKI_APPS_DIR; else process.env.LOKI_APPS_DIR = was; }
});

for (const l of out) console.log(l);
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
