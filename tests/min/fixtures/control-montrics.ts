// Montrics through the real Hub app: 25 runs made by hand in three organisations, then the page, its rows, its split and its settings asked as each person would ask.
// What each leg holds to (a leg turns red only on its own plant):
//   M1 every figure the page shows has n equal to the total of the rows its address lists, for the owner and for each of the three organisations
//   M2 an organisation never sees another's rows, filters, or pieces; asking for another organisation by name is a 404
//   M3 by=person is refused until an admin turns names on, a member cannot turn them on, and turning them off refuses it again
//   M4 the run columns trace_id, goal_id and label_version come from run.started and stay when the run's events are deleted
//   M5 the page answers a store of 10,000 runs; its time is printed (the target is under 300 ms)
// Plants (each restored): routes/montrics.ts total taken from a second rowsOf with another period -> M1; viewFor() returning undefined for everyone -> M2; the names_off test removed -> M3;
// runs.ts projectRun without traceId -> M4.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const scratch = process.argv[3]!;
const cp = `${root}/packages/control-plane/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const schema = await import(`${cp}/db/schema.ts`);
type App = ReturnType<typeof createApp>;
type Answer = { status: number; body: any };
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };

const ORGS = [["red", "red/api", ["ann", "bob"]], ["blue", "blue/api", ["cat"]], ["green", "green/api", ["dan"]]] as const;
function hub(): { a: App; tokens: Record<string, string> } {
  const a = createApp({ dbPath: ":memory:", token: "owner-token", tenancy: true, owner: "me", answerDir: join(scratch, `answers-${Math.random().toString(36).slice(2)}`) }) as App;
  const tokens: Record<string, string> = {};
  for (const [org, repo, people] of ORGS) {
    tn.createOrg(a.db, { id: org });
    tn.addProjectRepos(a.db, { orgId: org, repos: [repo] });
    for (const p of people) {
      tn.createUser(a.db, { id: p });
      tn.setMembership(a.db, { orgId: org, userId: p, role: p === "bob" ? "member" : "admin" });
      tokens[p] = tn.createToken(a.db, { orgId: org, name: p, userId: p }).token;
    }
  }
  return { a, tokens };
}
async function call(a: App, method: string, path: string, token: string, body?: unknown): Promise<Answer> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}

const NOW = Date.now(), DAY = 86_400_000;
const at = (daysAgo: number, minutes = 0): string => new Date(NOW - daysAgo * DAY + minutes * 60_000).toISOString();
const ev = (run: string, seq: number, ts: string, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts, run, type, stage, data });
type Kind = "merged_old" | "merged_new" | "open_pr" | "verified_no_pr" | "failed" | "running" | "failed_again" | "not_proven" | "retry";
/** One run of the hand store: where it came from, what it opened and how it ended, `daysAgo` days before now. */
function eventsOf(run: string, repo: string, kind: Kind, daysAgo: number, extra: Record<string, unknown> = {}) {
  const start = at(daysAgo), e = [ev(run, 0, start, "run.started", { provider: "claude", model: "haiku", task_source: "text", origin_repo: repo, ...extra })];
  e.push(ev(run, 1, at(daysAgo, 1), "stage.completed", { title: `Work ${run}`, task: `Work ${run}` }, "intake"));
  if (kind === "running") return e;
  const pr = kind === "merged_old" || kind === "merged_new" || kind === "open_pr" ? `https://github.com/${repo}/pull/${Math.abs([...run].reduce((n, c) => n * 31 + c.charCodeAt(0), 7)) % 9000}` : null;
  const verdict = kind === "failed" || kind === "failed_again" ? "FAILED" : kind === "not_proven" ? "NOT_PROVEN" : "VERIFIED";
  if (pr) e.push(ev(run, e.length, at(daysAgo, 8), "pr.opened", { url: pr, draft: false }));
  e.push(ev(run, e.length, at(daysAgo, 9), "receipt.sealed", { verdict, signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal"));
  e.push(ev(run, e.length, at(daysAgo, 10), "run.completed", { verdict, not_proven: kind === "not_proven" ? ["a check did not run"] : [], ...(pr ? { pr_url: pr } : {}), cost_usd: 0.5, wall_s: 600 }));
  return e;
}
async function ingest(a: App, source: string, run: string, events: unknown[]): Promise<number> {
  const r = await a.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", authorization: "Bearer owner-token" }, body: JSON.stringify({ source, run_id: run, events }) }), LOOP);
  return r.status;
}

// ---- the 25-run hand store ----
const KINDS: Kind[] = ["merged_old", "merged_new", "open_pr", "verified_no_pr", "failed", "running", "failed_again", "not_proven", "merged_old"];
const { a, tokens } = hub();
let made = 0, bad = 0;
const kindOf = new Map<string, Kind>();
const plan: [string, string, Kind, number][] = [];
for (const [oi, [org, repo]] of ORGS.entries()) for (let i = 0; i < (org === "red" ? 9 : 8); i++) plan.push([org, repo, KINDS[i % KINDS.length]!, 3 + i + oi]);
for (const [org, repo, kind, daysAgo] of plan) {
  const run = `${org}-${made}`;
  kindOf.set(run, kind);
  const status = await ingest(a, `src-${org}`, run, eventsOf(run, repo, kind, daysAgo, made === 0 ? { trace_id: "a".repeat(32), goal_id: "goal-1" } : {}));
  if (status !== 200) bad++;
  made++;
}
// what GitHub said of the pull requests the runs opened
for (const r of a.db.select().from(schema.runs).all()) {
  if (!r.prUrl) continue;
  const k = kindOf.get(r.runId)!, merged = k === "merged_old" || k === "merged_new";
  a.db.insert(schema.prState).values({ prUrl: r.prUrl, state: merged ? "merged" : "open", mergedAt: merged ? at(k === "merged_old" ? 20 : 2) : null, checkedAt: new Date(NOW).toISOString() }).onConflictDoNothing().run();
}
say("M0 the hand store holds 25 runs, every one ingested", made === 25 && bad === 0 && a.db.select().from(schema.runs).all().length === 25, { made, bad });

// ---- M1: n equals the rows total, for the owner and for each organisation ----
const figuresIn = (v: unknown, out: any[] = []): any[] => {
  if (Array.isArray(v)) { for (const x of v) figuresIn(x, out); return out; }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.rows === "string" && o.rows.startsWith("/v1/montrics/rows") && typeof o.n === "number") out.push(o);
    for (const x of Object.values(o)) figuresIn(x, out);
  }
  return out;
};
const askers: [string, string][] = [["owner", "owner-token"], ["red", tokens.ann!], ["blue", tokens.cat!], ["green", tokens.dan!]];
for (const [who, token] of askers) {
  const page = await call(a, "GET", "/v1/montrics", token);
  const figs = figuresIn(page.body);
  const off: unknown[] = [];
  for (const f of figs) {
    const rows = await call(a, "GET", f.rows, token);
    if (rows.status !== 200 || rows.body.total !== f.n) off.push([f.id, f.n, rows.status, rows.body.total]);
  }
  say(`M1 ${who}: every figure on the page (${figs.length}) counts the rows its address lists`, page.status === 200 && figs.length >= 9 && off.length === 0, { status: page.status, figs: figs.length, off });
  if (who === "owner") {
    const csv = await a.app.fetch(new Request("http://127.0.0.1/v1/montrics.csv", { headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), LOOP);
    const text = await csv.text();
    say("M1 the CSV opens with its header and holds a line per measure", csv.status === 200 && text.startsWith("measure,name,value,text,from,to,definition") && text.trim().split("\n").length > 7, text.slice(0, 200));
  }
}

// ---- M2: one organisation never sees another's rows ----
{
  const seen: Record<string, Set<string>> = {};
  for (const [who, token] of askers.slice(1)) {
    const page = await call(a, "GET", "/v1/montrics", token);
    const rows = await call(a, "GET", "/v1/montrics/rows?measure=sessions", token);
    seen[who] = new Set((rows.body.rows ?? []).map((r: any) => r.org));
    const filters = page.body.filters;
    say(`M2 ${who} sees its own organisation's rows and filters only`, rows.status === 200 && rows.body.total > 0 && seen[who]!.size === 1 && seen[who]!.has(who) && JSON.stringify(filters?.orgs) === JSON.stringify([who]) && (filters?.repos ?? []).every((r: string) => r.startsWith(`${who}/`)), { status: rows.status, orgs: [...seen[who]!], filters });
  }
  const other = await call(a, "GET", "/v1/montrics?org=blue", tokens.ann!);
  const ownerAll = await call(a, "GET", "/v1/montrics/rows?measure=sessions", "owner-token");
  say("M2 asking for another organisation by name is a 404, and the owner's session rows are the three organisations' together", other.status === 404 && new Set(ownerAll.body.rows.map((r: any) => r.org)).size === 3, [other.status, ownerAll.body.total]);
}

// ---- M3: names ----
{
  const asked = async (token: string) => call(a, "GET", "/v1/montrics/split?by=person", token);
  const before = await asked(tokens.ann!);
  const member = await call(a, "PUT", "/v1/montrics/settings", tokens.bob!, { people_names: true });
  const turned = await call(a, "PUT", "/v1/montrics/settings", tokens.ann!, { people_names: true });
  const after = await asked(tokens.ann!);
  const elsewhere = await asked(tokens.cat!);
  await call(a, "PUT", "/v1/montrics/settings", tokens.ann!, { people_names: false });
  const again = await asked(tokens.ann!);
  say("M3 by=person is refused until an admin turns names on, a member cannot, another organisation is not affected, and off refuses it again",
    before.status === 403 && before.body.code === "names_off" && member.status === 403 && turned.status === 200 && after.status === 200 && elsewhere.status === 403 && again.status === 403,
    [before.status, member.status, turned.status, after.status, elsewhere.status, again.status]);
}

// ---- M4: the run columns come from run.started ----
{
  const row = a.db.select().from(schema.runs).all().find((r: any) => r.runId === "red-0");
  const ok1 = row?.traceId === "a".repeat(32) && row?.goalId === "goal-1";
  a.db.$client.query("delete from events where run_id = 'red-0'").run();
  const kept = a.db.select().from(schema.runs).all().find((r: any) => r.runId === "red-0");
  say("M4 trace_id and goal_id come from run.started and the run row keeps them when its events are deleted", ok1 && kept?.traceId === "a".repeat(32) && kept?.goalId === "goal-1" && (row?.labelVersion === null || typeof row?.labelVersion === "number"), [row?.traceId, row?.goalId, kept?.traceId]);
}

// ---- M5: a store of 10,000 runs ----
{
  const big = hub();
  const rows = Array.from({ length: 10_000 }, (_, i) => {
    const [org, repo] = ORGS[i % 3]!;
    const start = new Date(NOW - ((i % 28) + 1) * DAY - (i % 1440) * 60_000).toISOString();
    return { sourceId: `big-${i % 7}`, runId: `r-${i}`, originRepo: repo, issueRef: `${repo}#${(i % 4000) + 1}`, taskSource: "issue", provider: "claude", model: i % 2 ? "haiku" : "sonnet", startedAt: start, endedAt: i % 50 === 0 ? null : new Date(Date.parse(start) + 600_000).toISOString(),
      verdict: i % 50 === 0 ? null : i % 3 === 0 ? "FAILED" : "VERIFIED", prUrl: i % 3 === 0 ? null : `https://github.com/${repo}/pull/${i}`, costUsd: 0.4, partialUsd: 0.4, measuredSessions: 3, totalSessions: 3, inputTokens: 1000, outputTokens: 500, lastSeq: 5, tampered: 0, changeId: `issue:${repo}#${(i % 4000) + 1}`, orgId: org };
  });
  for (let i = 0; i < rows.length; i += 500) big.a.db.insert(schema.runs).values(rows.slice(i, i + 500)).run();
  const t0 = performance.now();
  const page = await call(big.a, "GET", "/v1/montrics", "owner-token");
  const ms = Math.round(performance.now() - t0);
  const t1 = performance.now();
  await call(big.a, "GET", "/v1/montrics", "owner-token");
  console.log(`TIME GET /v1/montrics on 10000 runs: ${ms} ms first answer, ${Math.round(performance.now() - t1)} ms with the facts kept`);
  say("M5 the page answers a store of 10,000 runs under its 300 ms target (the time is printed above)", page.status === 200 && ms < 300, { status: page.status, ms });
}
