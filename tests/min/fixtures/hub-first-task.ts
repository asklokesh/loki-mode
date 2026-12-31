import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the first task of a person who joins a Hub that already has work. GET /v1/me `started` and the section Home shows
// for each of its values. In-process: nothing bound, nothing spawned. Prints "PASS <leg>" or "FAIL <leg>: <why>" and exits 1 on a failure.
// New file: no driver holds the first-hour screen of a second person.
// Usage: HOME=<scratch> bun hub-first-task.ts <repo root> <scratch folder>
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!;
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane"), src = join(CP, "src"), ui = join(CP, "ui/src");
const { createApp } = await import(join(src, "server/app.ts"));
const { actorStore } = await import(join(src, "server/actor.ts"));
const { enqueue } = await import(join(src, "server/routes/queue.ts"));
const ten = await import(join(src, "db/tenancy.ts"));
const schema = await import(join(src, "db/schema.ts"));
const { createElement } = await import(join(CP, "ui/node_modules/react/index.js"));
const { renderToStaticMarkup } = await import(join(CP, "ui/node_modules/react-dom/server.js"));
(globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined }; // Home reads its address
const { HomeView } = await import(join(ui, "components/Home.tsx"));
const { Button } = await import(join(ui, "components/Controls.tsx"));

let failed = 0;
const leg = (name: string, f: () => void | Promise<void>): Promise<void> => Promise.resolve().then(f).then(() => console.log(`PASS ${name}`), (e: Error) => { failed++; console.log(`FAIL ${name}: ${String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 600)}`); });
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };

// ---- server ----
const OWNER = "owner-test-token-first-task";
let n = 0;
/** acme (acme/api) and beta (beta/web); alice is a member of both, amy, al_ce, alxce, casey and Casey of acme; one service token of acme. */
const hub = () => {
  const dir = join(T, `app-${++n}`); mkdirSync(join(dir, "repo"), { recursive: true });
  const h = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
  const db = h.db;
  ten.createOrg(db, { id: "acme", name: "Acme" }); ten.createOrg(db, { id: "beta", name: "Beta" });
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(db, { orgId: "beta", repos: ["beta/web"] });
  for (const u of ["alice", "amy", "al_ce", "alxce", "casey", "Casey"]) { ten.createUser(db, { id: u }); ten.setMembership(db, { orgId: "acme", userId: u, role: "member" }); }
  ten.setMembership(db, { orgId: "beta", userId: "alice", role: "member" });
  let k = 0;
  const token = (org: string, user: string): string => ten.createToken(db, { orgId: org, name: `t-${++k}`, userId: user }).token;
  return { h, db, token, service: ten.createToken(db, { orgId: "acme", name: "reader-bot", role: "member", scopes: ["org:read"] }).token as string };
};
type Hub = ReturnType<typeof hub>;
const started = async (t: Hub, tok: string): Promise<unknown> => {
  const r = await t.h.app.fetch(new Request("http://127.0.0.1/v1/me", { headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const text = await r.text();
  ok(r.status === 200, `GET /v1/me ${r.status} ${text}`);
  const j = JSON.parse(text) as Record<string, unknown>;
  ok("started" in j, "GET /v1/me has no `started`");
  return j.started;
};
let runs = 0;
const run = (t: Hub, org: string, actor: string): void => {
  const id = `r${++runs}`;
  t.db.insert(schema.runs).values({ sourceId: "src1", runId: id, originRepo: org === "acme" ? "acme/api" : "beta/web", orgId: org, actor, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 0, tampered: 0 }).run();
};
/** A Hub start as the signed-in person makes one, before any run exists: enqueue() writes request.by itself. */
const queued = (t: Hub, org: string, user: string, issue: number): void => {
  const repo = org === "acme" ? "acme/api" : "beta/web";
  const r = actorStore.run({ kind: "user", userId: user, orgId: org, label: user, tokenId: "test", role: "member", scopes: [], repos: null, company: null },
    () => enqueue(t.db.$client, { kind: "start", ref: `${repo}#${issue}`, repo, request: {} }, { org }));
  ok(r.status === 200 || r.status === 201, `enqueue ${r.status} ${JSON.stringify(r.body)}`);
};

await leg("started is false for a new member on a Hub that has other people's work", async () => {
  const t = hub(); run(t, "acme", "amy"); queued(t, "acme", "amy", 1);
  eq(await started(t, t.token("acme", "alice")), false, "alice");
  eq(await started(t, t.token("acme", "amy")), true, "amy, whose work it is");
});
await leg("started is true after a first start that is only a queue item, and with only a run", async () => {
  const t = hub(), alice = t.token("acme", "alice"), amy = t.token("acme", "amy");
  eq([await started(t, alice), await started(t, amy)], [false, false], "before");
  queued(t, "acme", "alice", 1);
  eq(t.db.select().from(schema.runs).all().length, 0, "a run exists, so the queue item is not what is tested");
  eq(await started(t, alice), true, "after a queued start");
  run(t, "acme", "amy");
  eq(await started(t, amy), true, "after a run");
  const casey = t.token("acme", "casey"), now = new Date().toISOString();
  t.db.insert(schema.queueItems).values({ id: "q-goal", kind: "goal", repo: "acme/api", ref: "goal", request: JSON.stringify({ by: "casey" }), state: "queued", createdAt: now, updatedAt: now, orgId: "acme" }).run();
  eq(await started(t, casey), true, "after a goal start");
});
await leg("a run under the member's e-mail address counts, and casey and Casey stay separate", async () => {
  const t = hub();
  ten.createUser(t.db, { id: "jane", email: "jane@acme.com" }); ten.setMembership(t.db, { orgId: "acme", userId: "jane", role: "member" });
  const jane = t.token("acme", "jane");
  eq(await started(t, jane), false, "jane before");
  run(t, "acme", "Jane@Acme.com");
  eq(await started(t, jane), true, "jane by e-mail address");
  run(t, "acme", "Casey");
  eq([await started(t, t.token("acme", "casey")), await started(t, t.token("acme", "Casey"))], [false, true], "a run by Casey");
});
await leg("started is null for the owner of the Hub and for a service token", async () => {
  const t = hub(); run(t, "acme", "amy"); run(t, "acme", "owner");
  eq(await started(t, OWNER), null, "owner");
  eq(await started(t, t.service), null, "service");
});
await leg("another organisation's work never makes started true", async () => {
  const t = hub(), acme = t.token("acme", "alice"), beta = t.token("beta", "alice");
  run(t, "beta", "alice");
  eq([await started(t, acme), await started(t, beta)], [false, true], "a run in beta");
  const u = hub(), ua = u.token("acme", "alice"), ub = u.token("beta", "alice");
  queued(u, "beta", "alice", 1);
  eq([await started(u, ua), await started(u, ub)], [false, true], "a queued start in beta");
});
await leg("another person's queued start never makes started true, wildcard and letter case included", async () => {
  const t = hub(); queued(t, "acme", "alxce", 1); queued(t, "acme", "Casey", 2);
  eq(await started(t, t.token("acme", "al_ce")), false, "al_ce against alxce");
  eq(await started(t, t.token("acme", "casey")), false, "casey against Casey");
  eq(await started(t, t.token("acme", "Casey")), true, "Casey");
});

// ---- the screen ----
const noop = (): void => {};
const needs = (owed: number) => ({ a: { items: [], total: owed, next_cursor: null, can: { answer: true }, others: 0 }, error: null, loading: false, onRetry: noop, onDone: noop });
const list = { rows: [], asOf: null, error: null, onRetry: noop };
/** Home on a Hub that has three pieces of work. */
const home = (o: Record<string, unknown> = {}): string => renderToStaticMarkup(createElement(HomeView, { needs: needs(0), running: list, done: list, total: 3, canStart: true, repos: ["acme/api"], onStarted: noop, onMore: noop, ...o }));
const section = (h: string): string | null => /<section[^>]*aria-labelledby="home-first-work"[\s\S]*?<\/section>/.exec(h)?.[0] ?? null;
const classOf = (h: string): string => /class="([^"]*)"/.exec(h)?.[1] ?? "";
const MAIN = classOf(renderToStaticMarkup(createElement(Button, { kind: "main" }, "x"))), QUIET = classOf(renderToStaticMarkup(createElement(Button, {}, "x")));
/** The class of the first task's button. */
const taskButton = (h: string): string => classOf(/<a [^>]*>Review issues in acme\/api<\/a>/.exec(section(h) ?? "")?.[0] ?? "");

await leg("the first task shows on a Hub with work only when started is false", () => {
  const h = home({ started: false });
  ok(section(h)?.includes('id="home-first-work"') && section(h)!.includes("Find your first task"), "no first task for started false");
  const today = home();
  for (const [name, x] of [["true", home({ started: true })], ["null", home({ started: null })], ["absent", today]] as const) {
    eq(section(x), null, `section for started ${name}`);
    eq(x, today, `started ${name} is not today's page`);
  }
});
await leg("the first task stays away when something stops Loki, when the check failed and for a person who cannot start work", () => {
  for (const [name, o] of [["missing", { missing: { say: "git is not installed.", do: null, command: false, more: 0 } }], ["checkFailed", { checkFailed: true }], ["canStart false", { canStart: false }]] as const) {
    eq(section(home({ started: false, ...o })), null, name);
  }
});
await leg("the first task leaves the start box closed", () => {
  const h = home({ started: false });
  ok(section(h), "no first task");
  ok(/<div hidden=""><div class="lk-blocks"><h2 class="lk-ask"/.test(h), "the start box is open");
});
await leg("the first task has the main button only when no decision waits", () => {
  ok(MAIN && QUIET && MAIN !== QUIET, "the two button kinds cannot be told apart");
  eq(taskButton(home({ started: false })), MAIN, "nothing waits");
  eq(taskButton(home({ started: false, needs: needs(1) })), QUIET, "one decision waits");
});

process.exit(failed ? 1 : 0);
