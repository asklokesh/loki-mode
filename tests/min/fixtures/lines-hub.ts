// Lines in the Hub (routes/lines.ts, lines_keeper.ts, db/lines.ts) through the real Hub app, a throwaway store and a spawn stub. New file: no fixture
// owns a job that repeats. Run with a throwaway HOME: bun lines-hub.ts <repo root> <scratch dir>
// What each leg holds to (a leg turns red only on its own plant):
//   L1 a due time fires once across two keepers on one store and across a restart (the unique row of line and due time)
//   L2 a Hub that was down for three periods fires once, late, and says how many were missed
//   L3 an Off line gets no firing, and turned On it does not fire the span it was off for
//   L4 Run once now is one firing with the person's name, and the start carries LOKI_TRACE_ID, LOKI_LINE and LOKI_LINE_FIRING
//   L5 a refused start turns the lamp red with the reason
//   L6 a line of another organisation is 404 to list, off and run
//   L7 an agent's credential and a service cannot press Off or Run
//   L8 the same signed web call twice is one firing, and an unsigned one starts nothing
//   L9 a moved schedule shows with moved_from, and an old schedule that was disabled arrives Off
//   L11 a line whose file is gone starts nothing, is not listed, and Run answers 404
//   L12 leave.limit and leave.until are held: when used up the line starts nothing, says why, and Run answers 409
//   L13 a line's work opens drafts unless its file names pr.open, and work for a repository outside the line's organisation is refused
//   L10 the cost is runs.cost_usd only, and pace is the mean of the last costed runs times the due times in a week
// Plants (each restored): lines_keeper.ts insert without the unique row -> L1/L2; fireNow ignoring line.off -> L3; routes/lines.ts mayAct without the
// agent check -> L7; org filter dropped in db/lines.ts getLine -> L6.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const scratch = process.argv[3]!;
const cp = `${root}/packages/control-plane/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
process.env.LOKI_LINES_TICK_MS = "3600000";

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const { createApp } = await import(`${cp}/server/app.ts`);
const { openDb } = await import(`${cp}/db/migrate.ts`);
const { startKeeper } = await import(`${cp}/server/lines_keeper.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const { lineId } = await import(`${cp}/db/lines.ts`);

const repo = join(scratch, "repo");
mkdirSync(join(repo, "loki/lines"), { recursive: true });
mkdirSync(join(repo, ".loki/triggers"), { recursive: true });
execFileSync("git", ["init", "-q", repo]);
execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"]);
const lineFile = (name: string, extra: Record<string, unknown> = {}) => writeFileSync(join(repo, "loki/lines", `${name}.json`), JSON.stringify({ version: 1, name, when: { kind: "schedule", cron: "0 * * * *", zone: "utc" }, what: `do the ${name} chores`, where: ".", leave: { actions: [] }, owner: "ann", stand_in: "bob", ...extra }));
lineFile("hourly");
lineFile("quiet");
lineFile("hook", { when: { kind: "webhook", senders: ["lines/test.key"] } });
writeFileSync(join(repo, ".loki/triggers/schedules.json"), JSON.stringify([{ name: "old-nightly", cron_expr: "30 2 * * *", action: "run", args: ["tidy the repo"], enabled: true, last_run: null }, { name: "old-paused", cron_expr: "0 3 * * *", action: "run", args: ["paused work"], enabled: false, last_run: null }, { name: "old-report", cron_expr: "0 4 * * *", action: "status", args: [], enabled: true, last_run: null }]));

const H = 3600_000;
const T0 = Math.floor((Date.now() - 12 * H) / H) * H; // every fake time is in the past of the real clock the routes use
const iso = (ms: number) => new Date(T0 + ms).toISOString().replace(".000Z", "Z");
const spawned: { argv: string[]; env: Record<string, string> }[] = [];
let refuse: string | null = null;
const spawnImpl = async (argv: string[], _cwd: string, _onExit: unknown, env: Record<string, string> = {}) => { if (refuse) return { error: refuse }; spawned.push({ argv, env }); return { pid: 4242 }; };

const store = join(scratch, "hub.db");
const pre = openDb(store);
for (const sql of [
  "create table if not exists lines (id text primary key not null, org_id text, repo text not null, name text not null, file text not null, spec text not null, spec_sha256 text not null, off integer not null default 0, off_by text, off_at text, moved_from text, first_read_at text not null, read_at text not null)",
  "create unique index if not exists lines_repo_name on lines (repo, name)",
  "create table if not exists line_firings (id text primary key not null, line_id text not null, org_id text, due_at text not null, fired_at text, cause text not null, by text, late integer not null default 0, state text not null, note text, item_id text, trace_id text, source_id text, run_id text)",
  "create unique index if not exists line_firings_once on line_firings (line_id, due_at)",
]) pre.sqlite.exec(sql);
pre.sqlite.close();
const a = createApp({ dbPath: store, token: "owner-token", tenancy: true, owner: "me", repoDir: repo, startBin: "loki", spawnImpl, answerDir: join(scratch, "answers") }) as any;
const sqlite = a.db.$client;
sqlite.query("update lines set first_read_at = ?").run(iso(1000)); // the Hub read the files just after an hour, one hour before the first due time
tn.createOrg(a.db, { id: "red" });
tn.addProjectRepos(a.db, { orgId: "red", repos: ["red/api"] });
tn.createUser(a.db, { id: "ann" });
tn.setMembership(a.db, { orgId: "red", userId: "ann", role: "admin" });
const annToken = tn.createToken(a.db, { orgId: "red", name: "ann", userId: "ann" }).token;

async function call(method: string, path: string, token: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}
const ctxOf = (db: any) => ({ db, sqlite: db.$client, repoDir: repo, startBin: "loki", spawnImpl, local: () => true, peerIsLoopback: () => true } as any);
const at = (ms: number) => () => new Date(T0 + ms);
const count = (id: string) => (sqlite.query("select count(*) n from line_firings where line_id = ?").get(id) as { n: number }).n;

// The first read, one hour before the first due time, by a keeper with a fake clock
const k1 = startKeeper(ctxOf(a.db), { tickMs: 20000, now: at(0) });
await k1.tick();
const lines = (await call("GET", "/v1/lines", "owner-token")).body;
const key = (sqlite.query("select repo from lines limit 1").get() as { repo: string }).repo;
const hourly = lineId(key, "hourly"), quiet = lineId(key, "quiet"), hook = lineId(key, "hook");
const names = lines.lines.map((l: any) => l.name).sort();

// L9
const moved = lines.lines.find((l: any) => l.name === "old-nightly"), paused = lines.lines.find((l: any) => l.name === "old-paused");
say("L9 an old schedule shows as a line with moved_from, a report schedule is skipped", moved?.moved_from === "schedules.json:old-nightly" && !names.includes("old-report"), [names, moved?.moved_from]);
say("L9 a disabled old schedule arrives Off", paused?.off === true && paused.lamp === "off", paused);
say("L9 a line with no owner says so in its own words", moved?.owner === "Nobody owns this line yet. Name an owner and a stand-in in its file.", moved?.owner);

// L1: one due time, three keepers (one is a restart, one is a second Hub on the same store)
const k1b = startKeeper(ctxOf(a.db), { tickMs: 20000, now: at(H + 5000) });
const second = openDb(store).db;
const k2 = startKeeper(ctxOf(second), { tickMs: 20000, now: at(H + 5000) });
await Promise.all([k1b.tick(), k2.tick(), k1.stop(), k1b.tick()]);
const afterFirst = spawned.filter((s) => s.env.LOKI_LINE === hourly).length;
say("L1 a due time fires once across two keepers and a restart", count(hourly) === 1 && afterFirst === 1, [count(hourly), afterFirst]);
const f1 = sqlite.query("select * from line_firings where line_id = ?").get(hourly) as any;
say("L1 the row names the due time and the trace id is the worked-out one", f1.due_at === iso(H) && /^[0-9a-f]{32}$/.test(f1.trace_id) && f1.late === 0 && f1.state === "fired", f1);
const first = spawned.find((s) => s.env.LOKI_LINE === hourly)!;
say("L1 the start carries the trace, the line and the firing", first.env.LOKI_TRACE_ID === f1.trace_id && first.env.LOKI_LINE_FIRING === f1.id && first.argv.includes("--brief") && !first.argv.includes("--budget"), first);
const acts = sqlite.query("select detail from actions where kind = 'line.fired' and target = ?").all(hourly) as { detail: string }[];
say("L1 the audit line has the contract's shape", acts.length === 1 && Object.keys(JSON.parse(acts[0]!.detail)).join() === "trace_id,source,run,goal,work,session,say" && JSON.parse(acts[0]!.detail).trace_id === f1.trace_id, acts);

// L2: the Hub is down for three periods
const k3 = startKeeper(ctxOf(a.db), { tickMs: 20000, now: at(4 * H + 10 * 60_000) });
await k3.tick();
const rows = sqlite.query("select * from line_firings where line_id = ? order by due_at").all(hourly) as any[];
say("L2 three missed periods are one late firing that says how many were missed", rows.length === 2 && rows[1].due_at === iso(4 * H) && rows[1].late === 1 && /2 earlier times were missed/.test(rows[1].note ?? ""), rows);
k3.stop();

// L3: an Off line gets no firing, and On does not fire the span it was off for
const quietBefore = count(quiet);
const off = await call("POST", `/v1/lines/${quiet}/off`, "owner-token", "{}");
say("L3 Off answers the line as off with who turned it off", off.status === 200 && off.body.line.off === true && off.body.line.lamp === "off" && typeof off.body.line.off_by === "string", off);
const k4 = startKeeper(ctxOf(a.db), { tickMs: 20000, now: at(6 * H + 1000) });
await k4.tick();
say("L3 an Off line has no new row", count(quiet) === quietBefore, [quietBefore, count(quiet)]);
await call("POST", `/v1/lines/${quiet}/on`, "owner-token", "{}");
await k4.tick();
say("L3 turned On, it does not fire the span it was off for", count(quiet) === quietBefore, [quietBefore, count(quiet)]);
k4.stop();

// L4
const before = spawned.length;
const once = await call("POST", `/v1/lines/${hourly}/run`, "owner-token", "{}");
const onceRow = sqlite.query("select * from line_firings where line_id = ? and cause = 'once'").all(hourly) as any[];
say("L4 Run once now is one firing with the person's name", once.status === 200 && onceRow.length === 1 && onceRow[0].by === "me" && spawned.length === before + 1, [once, onceRow]);
say("L4 the start carries its own trace", spawned.at(-1)!.env.LOKI_TRACE_ID === onceRow[0].trace_id && spawned.at(-1)!.env.LOKI_LINE === hourly, spawned.at(-1));

// L5
refuse = "the folder is in use by another run";
const bad = await call("POST", `/v1/lines/${moved.id}/run`, "owner-token", "{}");
refuse = null;
const red = (await call("GET", "/v1/lines", "owner-token")).body.lines.find((l: any) => l.id === moved.id);
say("L5 a refused start turns the lamp red with the reason", bad.status === 409 && red.lamp === "red" && red.lamp_why.includes("the folder is in use by another run") && red.runs[0].state === "refused", [bad, red]);

// L6: a line of another organisation
const mine = (await call("GET", "/v1/lines", annToken)).body;
const o1 = await call("POST", `/v1/lines/${hourly}/off`, annToken, "{}");
const o2 = await call("POST", `/v1/lines/${hourly}/run`, annToken, "{}");
say("L6 a line of another organisation is 404 to list, off and run", mine.lines.length === 0 && o1.status === 404 && o2.status === 404, [mine.lines.length, o1.status, o2.status]);

// L7
const agent = a.db.$client; void agent;
const svc = tn.createToken(a.db, { orgId: "red", name: "svc", role: "operator" }).token;
const s1 = await call("POST", `/v1/lines/${hourly}/off`, svc, "{}");
const s2 = await call("POST", `/v1/lines/${hourly}/run`, svc, "{}");
say("L7 a service credential cannot press Off or Run", s1.status === 403 && s2.status === 403 && s1.body.code === "agent_refused", [s1, s2]);
const still = (await call("GET", "/v1/lines", "owner-token")).body.lines.find((l: any) => l.id === hourly);
say("L7 nothing changed and a person is offered Off and Run once now", still.off === false && still.actions.map((x: any) => x.id).join() === "run_once,off", still.actions);

// L8
const body = JSON.stringify({ event: "push" });
const { secretStore } = await import(`${root}/loki-ts/src/ship/secret_stores.ts`);
secretStore(process.env).write("lines/test.key", "whsec_test");
const sign = (id: string, ts: number, text: string) => ({ "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${createHmac("sha256", Buffer.from("test", "base64") /* the key after whsec_ is base64 */).update(`${id}.${ts}.${text}`).digest("base64")}` });
const ts = Math.floor(Date.now() / 1000);
const w0 = spawned.length;
const w1 = await call("POST", `/v1/lines/${hook}/fire`, "owner-token", body, sign("msg_1", ts, body));
const w2 = await call("POST", `/v1/lines/${hook}/fire`, "owner-token", body, sign("msg_1", ts, body));
const w3 = await call("POST", `/v1/lines/${hook}/fire`, "owner-token", body, { "webhook-id": "msg_2", "webhook-timestamp": String(ts), "webhook-signature": "v1,AAAA" });
const w4 = await call("POST", `/v1/lines/${hook}/fire`, "owner-token", body);
say("L8 the same signed call twice is one firing", w1.status === 200 && w1.body.fired === true && w2.body.fired === false && count(hook) === 1 && spawned.length === w0 + 1, [w1, w2, count(hook)]);
say("L8 an unsigned or wrongly signed call starts nothing", w3.status === 401 && w4.status === 401 && count(hook) === 1 && spawned.length === w0 + 1, [w3.status, w4.status]);

// L10: cost is runs.cost_usd only
const tr = (sqlite.query("select trace_id t from line_firings where line_id = ? and cause = 'schedule' order by due_at limit 2").all(hourly) as { t: string }[]).map((x) => x.t);
const ins = (id: string, t: string, usd: number) => sqlite.query("insert into runs (source_id, run_id, started_at, ended_at, cost_usd, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered, trace_id, verdict) values ('s', ?, '2026-12-22T11:00:00Z', '2026-12-22T11:05:00Z', ?, 0, 1, 1, 0, 0, 0, 0, ?, 'verified')").run(id, usd, t);
ins("r1", tr[0]!, 2); ins("r2", tr[1]!, 4);
const priced = (await call("GET", "/v1/lines", "owner-token")).body.lines.find((l: any) => l.id === hourly);
const weekly = 7 * 24;
say("L10 usd comes from runs.cost_usd, the total is the sum, pace is the mean times the due times in a week", priced.runs.some((r: any) => r.usd === 4 && r.run?.run_id === "r2") && priced.usd_total === 6 && Math.round(priced.pace_usd_week) === 3 * weekly, [priced.usd_total, priced.pace_usd_week]);
say("L10 a line with no cost says not measured yet", (await call("GET", "/v1/lines", "owner-token")).body.lines.find((l: any) => l.id === hook).pace_say === "not measured yet", null);

// L13, L12, L11: the leave a file writes, and a file that is taken away
say("L13 without pr.open in its file a line's work opens drafts", first.env.LOKI_PR_DRAFT === "1", first.env);
lineFile("opener", { leave: { actions: ["pr.open"], limit: 1 } });
lineFile("ended", { leave: { actions: [], until: "2020-01-31" } });
lineFile("afar", { what: "red/api#7" });
lineFile("doomed");
const read = await call("POST", "/v1/lines/read", "owner-token", "{}");
const run = (name: string) => call("POST", `/v1/lines/${lineId(key, name)}/run`, "owner-token", "{}");
const shown = async (name: string) => (await call("GET", "/v1/lines", "owner-token")).body.lines.find((l: any) => l.name === name);
const opened = await run("opener"), again = await run("opener");
say("L13 with pr.open it may open a ready one", read.status === 200 && opened.status === 200 && !("LOKI_PR_DRAFT" in spawned.at(-1)!.env), [opened, spawned.at(-1)]);
say("L12 a used up limit starts nothing and says why", again.status === 409 && again.body.code === "leave_ended" && (await shown("opener")).lamp === "off" && /has used the 1 start /.test((await shown("opener")).lamp_why), again);
const past = await run("ended");
say("L12 a date that has passed starts nothing", past.status === 409 && /ended on 2020-01-31/.test(past.body.error), past);
const n0 = spawned.length, afar = await run("afar");
say("L13 work for another organisation's repository is refused", afar.status === 409 && spawned.length === n0 && /not a repository of this line's organisation/.test(afar.body.error ?? ""), afar);
rmSync(join(repo, "loki/lines/doomed.json"));
await call("POST", "/v1/lines/read", "owner-token", "{}");
const gone = await run("doomed");
say("L11 a line whose file is gone is not listed and cannot be run", gone.status === 404 && (await shown("doomed")) === undefined && spawned.length === n0, gone);
a.close?.();
