// Driver for tests/min/control-ui.sh: the Hub's store on Postgres (#1000, #835). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: the other control-*.ts drivers prove the routes on whichever store they are given (on-postgres.ts gives them this one); none owns the store.
// Usage: bun control-store.ts <repo root> <temp dir> <postgres://user@host:port of a server this suite started>
//
// Plants (each alone, its leg red, then restored): pg.ts transaction without the advisory lock (two servers); pg.ts toPg without the desc rule (SQL);
// migrate.ts storeRefusal always null (refusal); pg_worker.ts without its error listener's reset (lost connection); pg.ts copyStore without setval (copy);
// pg.ts PG_LOCAL_REPOS without the where clause (machines); work.ts refusedRuns with json_each in its SQL again, pg.ts PG_TIME as a plain sql cast,
// unreadable.ts look without `age >= 0` (damaged records and dates).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
const [, , ROOT, T, PG] = process.argv as [string, string, string, string, string];
const CP = join(ROOT, "packages/control-plane/src");
const { openDb, openReadOnly, storeLabel } = await import(join(CP, "db/migrate.ts"));
const { PgDatabase, toPg, copyStore } = await import(join(CP, "db/pg.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const { goalPlanCandidate } = await import(join(CP, "server/routes/queue.ts"));
const { refusedRuns } = await import(join(CP, "server/routes/work.ts"));
const { damagedRuns } = await import(join(CP, "db/unreadable.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
let n = 0;
const database = (): string => {
  const name = `store_${process.pid}_${++n}`, admin = new PgDatabase(`${PG}/postgres`);
  try { admin.exec(`create database ${name}`); } finally { admin.close(); }
  return `${PG}/${name}`;
};
const TOKEN = "store-suite-owner-token", J = { "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
const ev = (run: string, seq: number, type = seq === 0 ? "run.started" : "stage.started") => ({ v: 1, seq, ts: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(), run, type, stage: null, data: seq === 0 ? { origin_repo: "acme/api", provider: "claude", ...(run === "run-0" ? { origin_host: "ghe.example.test:8443" } : {}) } : { n: seq } });

await leg("two Hub servers on one database, both written to at once: no event is lost, none is kept twice, and every run's row is up to date", async () => {
  const store = database(), dir = join(T, "two"), env = { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", PORT: "0", LOKI_CONTROL_DB: store, LOKI_CONTROL_REQUIRE_POSTGRES: "1", LOKI_CONTROL_TOKEN: TOKEN, LOKI_QUEUE: "control", LOKI_QUEUE_MAX_ACTIVE: "100", LOKI_QUEUE_MAX_ACTIVE_PER_REPO: "100", LOKI_CONTROL: "0" };
  mkdirSync(dir, { recursive: true });
  const servers = [1, 2].map(() => Bun.spawn(["bun", join(CP, "server/serve.ts")], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })); // both make the empty database's tables at once
  try {
    const urls = await Promise.all(servers.map(async (s) => {
      const rd = s.stdout.getReader(), dec = new TextDecoder(); let text = "";
      for (;;) { const x = await rd.read(); if (x.done) throw new Error(`a server did not start: ${text} ${await new Response(s.stderr).text()}`); text += dec.decode(x.value); const m = /listening on (http:\S+?)\/?\s/.exec(text); if (m) { void (async () => { while (!(await rd.read()).done); })(); return m[1]!; } }
    }));
    const RUNS = 30, BATCHES = 8, PER = 5, post = async (at: number, path: string, body: unknown) => { const r = await fetch(`${urls[at % 2]}${path}`, { method: "POST", headers: J, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as Record<string, any> }; };
    // each batch of a run goes to the two servers at the same moment, and its neighbour batches of the same run with it
    const sent = await Promise.all(Array.from({ length: RUNS }, async (_, r) => {
      const run = `run-${r}`, all = await Promise.all(Array.from({ length: BATCHES }, (_, b) => { const events = Array.from({ length: PER }, (_, i) => ev(run, b * PER + i)); return Promise.all([0, 1].map((s) => post(s, "/v1/ingest", { source: "src", run_id: run, events }))); }));
      return all.flat();
    }));
    eq([...new Set(sent.flat().map((x) => x.status))], [200], "every batch was taken");
    eq([sent.flat().reduce((a, x) => a + x.body.accepted, 0), sent.flat().reduce((a, x) => a + x.body.duplicate, 0)], [RUNS * BATCHES * PER, RUNS * BATCHES * PER], "each event accepted once, by one of the two, and known to the other");
    const db = openReadOnly(store);
    eq(db.query("select count(*) n, count(distinct run_id) r from events where source_id = 'src'").get(), { n: RUNS * BATCHES * PER, r: RUNS }, "events in the store");
    eq(db.query("select run_id from runs where source_id = 'src' and last_seq != ?").all(BATCHES * PER - 1), [], "rows that missed the last event");
    eq(db.query("select run_id, origin_host from runs where source_id='src' and origin_host is not null").all(),
      [{ run_id: "run-0", origin_host: "ghe.example.test:8443" }], "both servers preserve the exact original host and leave legacy rows unqualified");
    for (const u of urls) eq(((await (await fetch(`${u}/v1/runs?limit=200`, { headers: J })).json()) as { total: number }).total, RUNS, "each server shows every run");
    // read, then write: 60 items leased through both servers by 8 workers, never one item to two of them
    await Promise.all(Array.from({ length: 60 }, (_, i) => post(i, "/v1/queue/items", { kind: "start", ref: `acme/api#${i + 1}`, repo: "acme/api" })));
    const got = (await Promise.all(Array.from({ length: 8 }, async (_, w) => { const mine: string[] = []; for (;;) { const r = await post(w, "/v1/queue/lease", { owner: `w${w}` }); if (!r.body.item) return mine; mine.push(r.body.item.id); } }))).flat();
    eq([got.length, new Set(got).size], [60, 60], "leases, and items leased");
    eq(Number((db.query("select count(*) n from actions where kind = 'queue.lease'").get() as { n: number }).n), 60, "one audit row per lease");
    db.close();
  } finally { for (const s of servers) s.kill(); await Promise.all(servers.map((s) => s.exited)); }
});
await leg("SQLite's SQL means the same on Postgres: order of nulls, letter case, rounding, missing values and automatic numbers", () => {
  const { sqlite: pg } = openDb(database()), { sqlite: lite } = openDb(":memory:");
  const both = (q: string, ...a: unknown[]) => { eq(pg.query(q).all(...a), lite.query(q).all(...a), q); return pg.query(q).all(...a); };
  for (const h of [pg, lite]) for (const [id, title, at] of [["a", "Zed", null], ["b", "alpha", "2026"], ["c", null, "2025"], ["d", "Beta", "2025"]]) h.query("insert into ask_threads (id, created_at, updated_at, provider, title, model) values (?, '1', '1', 'claude', ?, ?)").run(id, title, at);
  both("select id from ask_threads order by model desc, id asc"); both("select id from ask_threads order by model asc, id asc"); both("select id from ask_threads where title like 'b%'"); both("select id from ask_threads where title is ? order by id", null); both("select id from ask_threads where title is not ? order by id", "Zed");
  both("select title from ask_threads where title is not null order by title asc"); both("select count(*) n, sum(case when title is null then 1 else 0 end) none from ask_threads");
  both("select cast(round(0.0000005 * 1000000) as integer) x"); both("select exists (select 1 from ask_threads where id = 'a') known");
  both("select group_concat(id, char(1)) ids from (select id from ask_threads order by id asc) t");
  for (const h of [pg, lite]) { h.query("insert or ignore into ask_threads (id, created_at, updated_at, provider) values (?, '2', '2', 'x')").run("a"); h.query("insert into audit (ts, action, actor, detail) values ('1', 'x', 'y', '{\"change_id\":\"c1\"}')").run(); }
  both("select created_at from ask_threads where id = 'a'"); both("select id, json_extract(detail, '$.change_id') c, json_extract(detail, '$.none') d from audit where action = 'x'");
  for (const h of [pg, lite]) h.query("insert into audit (ts, action, actor, detail) values ('1', 'deep', 'y', '{\"resume\":{\"run_id\":\"r1\"}}')").run();
  both("select json_extract(detail, '$.resume.run_id') r from audit where action = 'deep'"); both("select json_extract(detail, '$.resume.run_id') r from audit where action = 'x'"); // a value inside another: routes/queue.ts itemOfRun
  const digest = "a".repeat(64);
  const approval = (pin: string) => JSON.stringify({ item: "other", decision: { request_ref: "other", assignment_sha256: pin }, receipt_sha256: digest });
  for (const h of [pg, lite]) for (const detail of [approval(digest), approval(digest.toUpperCase()), "{"]) {
    h.query("insert into actions (ts, actor, kind, target, result, detail) values ('1','owner','goal.plan','program-one','ok',?)").run(detail);
  }
  eq(both(`select json_extract(case when json_valid(detail) then detail end, '$.receipt_sha256') receipt
    from actions where ${goalPlanCandidate} order by id`, "program-one", "wanted-item", "wanted-request", digest),
    [{ receipt: digest }, { receipt: null }], "exact assignment pins match on both stores and damaged decisions stay visible for refusal");
  for (const path of ["$.1receipt", "$.decision.2pin", "$.decision..pin", "$.decision[0]", "$.decision.*"]) {
    const unsupported = `select json_extract(detail, '${path}') from actions`;
    eq(toPg(unsupported), unsupported, "no translation of unsupported paths");
  }
  both("select ifnull(model, 'none') m, instr(ifnull(title, ''), 'e') at from ask_threads order by id"); both("select id from audit where json_valid(detail) and action = ?", "deep");
  for (const h of [pg, lite]) h.query("update audit set detail = json_set(detail, '$.via', ?) where action = 'deep'").run("was:take:1");
  both("select json_extract(detail, '$.via') v, json_extract(detail, '$.resume.run_id') r from audit where action = 'deep'");
  eq(toPg("select '?' q, \"a?\" from t where x = ? and y = ?"), "select '?' q, \"a?\" from t where x = $1 and y = $2", "a question mark inside quotes is text");
  let threw = false; try { pg.transaction(() => { pg.query("insert into audit (ts, action, actor, detail) values ('1', 'undone', 'y', '{}')").run(); try { pg.transaction(() => { pg.query("select nope").get(); })(); } catch { /* the inner one alone is undone */ } eq((pg.query("select count(*) n from audit where action = 'undone'").get() as { n: number }).n, 1, "after an inner failure"); throw new Error("stop"); })(); } catch { threw = true; }
  eq([threw, (pg.query("select count(*) n from audit where action = 'undone'").get() as { n: number }).n], [true, 0], "a failed transaction leaves nothing");
  pg.close(); lite.close();
});
// Plants: pg.ts toPg without its ifnull line (13.39.1 to 13.64.0 a Hub on Postgres with its queue off did not start); runners.ts waitRows asking "?1 is null or" again (13.54.0 to 13.64.0 no runner could report there).
await leg("no Hub statement holds a function only SQLite has that toPg leaves in: refused requests are counted on both stores, past a damaged record", () => {
  const only = /\b(?:ifnull|iif|instr|json_(?:set|valid|type|each|insert|remove|replace|patch|array_length|group_array|group_object)|strftime|datetime|unixepoch|julianday|group_concat|typeof|randomblob|last_insert_rowid)\s*\(/i;
  const left = (q: string): boolean => only.test(toPg(q)) || /\$\d+ is (?:not )?null\b/i.test(toPg(q)) /* a parameter with no type */, sent: string[] = [];
  refusedRuns({ $client: { query: (q: string) => { sent.push(q); return { all: () => [] }; } } } as never);
  const files = (readdirSync(CP, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && f !== "db/unreadable.ts"); // that one writes each query for the store it reads
  const literal = files.flatMap((f) => [...readFileSync(join(CP, f), "utf8").matchAll(/\.(?:query|prepare)(?:<[^>]*>)?\(\s*(`[^`]*`|"(?:[^"\\]|\\.)*")/g)].map((m) => m[1]!.slice(1, -1))).filter((q) => /^\s*(select|with|insert|update|delete)\b/i.test(q));
  ok(sent.length === 1 && literal.length > 200, `statements read: ${sent.length}, ${literal.length}`);
  eq([...sent, ...literal].filter(left), [], "statements Postgres cannot read");
  for (const store of [":memory:", database()]) {
    const { sqlite, db } = openDb(store), at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const row = sqlite.query("select json_set(?, '$.revision', ?, '$.last_unstarted', ?) as updated")
      .get('{"revision":"old","keep":1}', "fresh", "item-42") as { updated: string };
    const { revision, last_unstarted, keep } = JSON.parse(row.updated);
    eq([revision, last_unstarted, keep], ["fresh", "item-42", 1], "both feedback updates preserve the other fields");
    const put = (run: string, seq: number, ts: string, data: string) => sqlite.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values ('s', ?, ?, ?, 'network.summary', null, ?, '', '')").run(run, seq, ts, data);
    put("good", 1, at(9), JSON.stringify({ refused: [{ host: "a.example", count: 2 }, { host: "b.example" }] })); put("good", 2, at(5), JSON.stringify({ refused: [{ host: "b.example", count: 4 }] }));
    put("bad", 1, at(4), "{\"refused\": [{"); put("none", 1, at(3), JSON.stringify({ refused: [] })); put("odd", 1, at(2), JSON.stringify({ refused: "x" })); put("old", 1, at(31 * 1440), JSON.stringify({ refused: [{ host: "a.example", count: 1 }] }));
    eq([...refusedRuns(db)], [["s/good", { n: 7, places: ["b.example", "a.example"] }]], `refused on ${storeLabel(store).slice(0, 12)}`);
    sqlite.close();
  }
});
// red when wentOn orders by rowid again, or reconcileDeadRuns asks SQLite how many rows it changed
await leg("going on after a restart is read on both stores: its rows are ordered by a column Postgres has, and no Hub statement asks SQLite's changes()", async () => {
  const { wentOn } = await import(join(CP, "server/reconcile.ts"));
  const { recordAction } = await import(join(CP, "server/audit.ts"));
  eq(/\bchanges\(\)/.test(readFileSync(join(CP, "server/reconcile.ts"), "utf8")), false, "a function Postgres does not have");
  for (const store of [":memory:", database()]) {
    const { sqlite, db } = openDb(store);
    for (const result of ["intent", "ok"]) {
      const id = recordAction(sqlite, { ts: "2026-12-01T00:00:00Z", actor: "test", kind: "run.went_on", target: "s/r", result, detail: "settled 1" });
      eq(sqlite.query("select result from actions where id = ?").get(id), { result }, "the exact action inserted");
    }
    eq(wentOn(db, "s", "r")?.result, "ok", `the newest row on ${storeLabel(store).slice(0, 12)}`);
    sqlite.close();
  }
});
// red when reconcileDeadRuns skips a run whose source has no local_repos row, or calls a run that was quiet while the Hub went on writing cut off by the restart
await leg("a dead run in a managed worktree with no local_repos row is ended on both stores, a live one and one of no record are left alone", async () => {
  const { reconcileDeadRuns } = await import(join(CP, "server/reconcile.ts")), rr = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const { sourceId } = await import(join(CP, "shipper/ship.ts")), had = process.env.HOME, home = join(T, "deadhome"), key = "github.com/acme/api", rec = join(home, ".loki", "repos", key);
  mkdirSync(join(rec, "worktrees"), { recursive: true, mode: 0o700 }); writeFileSync(join(rec, "VERSION"), "1\n");
  writeFileSync(join(rec, "record.json"), JSON.stringify({ v: 1, id: key, remote: null, display: "acme/api", node_id: null, upstream: null, aliases: [], created_at: "t", legacy: {} }));
  const tree = (run: string, there = true) => { const p = join(realpathSync(rec), "worktrees", run); if (there) mkdirSync(p);
    rr.appendRun(rec, { ev: "start", run_id: run, host_id: "h", source_id: sourceId(p), path: p, kind: "managed", issue: null, branch: "b", started_at: "t" }); return sourceId(p); };
  const sources = { dead: tree("dead"), gone: tree("gone", false), live: tree("live"), stranger: "0123456789abcdef" };
  process.env.HOME = home;
  try {
    for (const store of [":memory:", database()]) {
      const { sqlite, db } = openDb(store), at = "2026-12-01T10:00:00.000Z", on = storeLabel(store).slice(0, 12), cut: string[] = [];
      for (const [run, source] of Object.entries(sources)) sqlite.query("insert into runs (source_id, run_id, started_at, last_event_at, last_seq, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, tampered) values (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0)").run(source, run, at, at);
      sqlite.query("insert into actions (ts, actor, kind, target, result) values ('2026-12-01T12:00:00.000Z', 'test', 'hub.note', 'x', 'ok')").run(); // the Hub was still writing two hours after the runs went quiet
      const n = reconcileDeadRuns(db, { now: Date.parse("2030-01-01T00:00:00Z"), bootAt: Date.parse("2026-12-01T13:00:00Z"), verify: (_: string, run: string) => ({ ok: run === "live" }) as never, cut: (c: { runId: string }) => { cut.push(c.runId); } });
      eq([n, sqlite.query("select run_id, verdict from runs where ended_at is not null order by run_id").all(), cut], [2, [{ run_id: "dead", verdict: "STOPPED" }, { run_id: "gone", verdict: "STOPPED" }], []], `ended on ${on}`);
      sqlite.close();
    }
  } finally { process.env.HOME = had; }
});
await leg("a damaged date reads as no date on both stores, in a store of an older version too, and a clock set back does not hide a newly damaged record", () => {
  const url = database(), first = openDb(url).sqlite;
  first.exec("create or replace function to_timestamptz_loki(t text) returns timestamptz language sql stable as $$ select t::timestamptz $$"); first.close(); // as an older version made it
  for (const store of [":memory:", url]) {
    const { sqlite } = openDb(store), add = (ts: string) => sqlite.query("insert into audit (ts, action, actor, detail) values (?, 'date', 'y', '{}')").run(ts);
    add("2020-01-01T00:00:00.000Z"); add("not a date"); add("2030-01-01T00:00:00.000Z");
    eq(sqlite.query("select ts from audit where action = 'date' and julianday(ts) < julianday(?)").all("2025-01-01T00:00:00.000Z"), [{ ts: "2020-01-01T00:00:00.000Z" }], "older than the date");
    const now = Date.now;
    try {
      eq([...damagedRuns(sqlite)], [], "before");
      sqlite.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values ('s', 'torn', 1, '2026-12-01T00:00:00.000Z', 'stage.started', null, '{', '', '')").run();
      const back = now() - 3_600_000; Date.now = () => back;
      eq([...damagedRuns(sqlite)], ["s/torn"], "after the clock was set back");
    } finally { Date.now = now; }
    sqlite.close();
  }
});
await leg("a migration with a full-text table works on both stores: words are found, the best match first, and a changed row counts at once", () => {
  const up = ["CREATE TABLE `notes` (\n\t`n` integer PRIMARY KEY AUTOINCREMENT,\n\t`tenant` text NOT NULL DEFAULT '',\n\t`title` text NOT NULL,\n\t`body` text NOT NULL\n);", "CREATE VIRTUAL TABLE `notes_fts` USING fts5(title, body, content='notes', content_rowid='n', tokenize='porter unicode61');",
    "CREATE TRIGGER `notes_ai` AFTER INSERT ON `notes` BEGIN\n\tINSERT INTO notes_fts(rowid, title, body) VALUES (new.n, new.title, new.body);\nEND;", "CREATE TRIGGER `notes_au` AFTER UPDATE OF title, body ON `notes` BEGIN\n\tINSERT INTO notes_fts(notes_fts, rowid, title, body) VALUES ('delete', old.n, old.title, old.body);\n\tINSERT INTO notes_fts(rowid, title, body) VALUES (new.n, new.title, new.body);\nEND;"];
  const pg = new PgDatabase(database()), lite = new Database(":memory:"), handles = [pg, lite] as (typeof pg)[];
  pg.migrate([{ tag: "x", when: 1, sql: up.join("\n--> statement-breakpoint\n") }], []);
  for (const s of up) lite.exec(s);
  const find = (h: typeof pg, w: string) => (h.query("select i.title from notes_fts f join notes i on i.n = f.rowid where notes_fts match ? and i.tenant in (select value from json_each(?)) order by bm25(notes_fts, 4.0, 1.0), i.n desc limit ?").all(w, JSON.stringify([""]), 5) as { title: string }[]).map((r) => r.title);
  for (const h of handles) {
    for (const [t0, a, b] of [["", "Retry rules", "a payment is retried twice"], ["", "Payments", "payment payment payments are taken here"], ["x", "Other", "payment"]]) h.query("insert into notes (tenant, title, body) values (?, ?, ?)").run(t0, a, b);
    eq([find(h, "payment"), find(h, "retried"), find(h, "nothing")], [["Payments", "Retry rules"], ["Retry rules"], []], "found");
    h.query("update notes set title = 'Refunds', body = 'money back' where title = 'Payments'").run();
    eq([find(h, "payment"), find(h, "money")], [["Retry rules"], ["Refunds"]], "after a row changed");
  }
  pg.close(); lite.close();
});
await leg("a database URL connects or refuses with one line that holds no password, and never becomes a file (#835)", async () => {
  const dir = join(T, "refuse"); mkdirSync(join(dir, "home"), { recursive: true });
  for (const [url, why] of [["postgres://u:pgsecret@127.0.0.1:1/loki", "postgres://127.0.0.1:1/loki did not open"], ["mysql://u:pgsecret@h/loki", "a URL of neither"]] as const) for (const cmd of [["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "serve"], ["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "tenancy", "org", "list"], ["bun", join(CP, "server/serve.ts")]]) {
    const p = Bun.spawnSync(cmd, { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home"), TMPDIR: join(dir, "home"), LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", LOKI_CONTROL_DB: url, LOKI_CONTROL_PORT: "0", PORT: "0" }, stdin: "ignore", timeout: 30_000 }), text = `${p.stdout}${p.stderr}`;
    eq([p.exitCode, text.trim().split("\n").length, text.includes(why), text.includes("pgsecret")], [2, 1, true, false], `${cmd.slice(1).join(" ").replace(ROOT, "")} with ${storeLabel(url).slice(0, 12)}: ${text.slice(0, 300)}`);
  }
  eq(readdirSync(dir), ["home"], "no file named after the URL");
});
await leg("a Hub requiring Postgres refuses missing or mistaken Secrets before opening a file, including a CLI override", () => {
  const dir = join(T, "required"); mkdirSync(dir, { recursive: true });
  const cli = ["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "serve"];
  for (const cmd of [cli, ["bun", join(CP, "server/serve.ts")]]) {
    for (const value of [undefined, "", "pgsecret.db", "postgres://user:pgsecret@localhost", "bad-flag", ...(cmd === cli ? ["override"] : [])]) {
      const env = { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", LOKI_CONTROL_PORT: "0", PORT: "0",
        LOKI_CONTROL_REQUIRE_POSTGRES: value === "bad-flag" ? "pgsecret" : "1", ...(value !== undefined ? { LOKI_CONTROL_DB: value === "override" ? `${PG}/postgres` : value } : {}) };
      const p = Bun.spawnSync(value === "override" ? [...cmd, "--db", "pgsecret.db"] : cmd, { cwd: dir, env, stdin: "ignore", timeout: 10_000 });
      const text = `${p.stdout}${p.stderr}`;
      eq([p.exitCode, text.includes("LOKI_CONTROL_REQUIRE_POSTGRES"), text.includes("pgsecret")], [2, true, false], cmd === cli ? "CLI" : "server");
    }
  }
  eq([join(dir, "pgsecret.db"), join(dir, "control.db"), join(dir, ".loki/control/control.db")].some((f) => existsSync(f)), false, "no fallback database");
});
await leg("a local store can serve a standalone Hub but never replace the configured Postgres writer", async () => {
  const local = createApp({ dbPath: ":memory:", loopbackOnly: true, repoDir: T });
  const shared = { db: local.db, sqlite: local.db.$client };
  const remote = createApp({ dbPath: "postgres://u:pgsecret@writer.invalid/hub", far: { names: ["localhost"], public_url: null, shared }, repoDir: T });
  try {
    for (const [server, status] of [[local, 200], [remote, 503]] as const) {
      const res = await server.app.request("http://localhost/ready", { headers: { host: "localhost" } });
      eq([res.status, await res.json()], [status, { ready: status === 200 }], "only the standalone listener is ready");
    }
  } finally { remote.close(); local.close(); }
});
await leg("readiness rejects another database, a read-only session and a blocked table, then reconnects without restarting the Hub", async () => {
  const url = database(), lock = new PgDatabase(url);
  const hub = createApp({ dbPath: url, loopbackOnly: true, tenancy: true, queue: true, token: TOKEN, repoDir: T });
  const probe = async (p: string) => {
    const r = await hub.app.request(`http://localhost${p}`, { headers: { host: "localhost" } });
    eq(r.headers.get("cache-control"), "no-store", "probe cannot be served from cache");
    return [r.status, await r.json()];
  };
  try {
    eq(await probe("/ready"), [200, { ready: true }], "writer");
    // Keep the actual session and SQL probe. Simulate a relay sending a
    // healthy connection to a different named database on the same host.
    Object.assign(hub.db.$client, { expectedDatabase: "other_writer" });
    eq(await probe("/ready"), [503, { ready: false }], "wrong writer");
    Object.assign(hub.db.$client, { expectedDatabase: new URL(url).pathname.slice(1) });
    eq(await probe("/ready"), [200, { ready: true }], "correct writer restored");
    hub.db.$client.exec("set default_transaction_read_only = on");
    eq(await probe("/ready"), [503, { ready: false }], "read-only connection");
    eq(await probe("/ready"), [200, { ready: true }], "new writer connection");
    hub.db.$client.exec("set statement_timeout = 6000");
    const { pid } = hub.db.$client.query("select pg_backend_pid() as pid").get();
    lock.exec("begin"); lock.exec("lock table sources in access exclusive mode");
    const start = Date.now();
    eq(await probe("/ready"), [503, { ready: false }], "blocked query");
    ok(Date.now() - start < 4000, "readiness must beat the shorter chart timeout");
    eq(await probe("/live"), [200, { live: true }], "a blocked store cannot fail liveness");
    lock.exec("rollback");
    eq(await probe("/ready"), [200, { ready: true }], "after unblock");
    const oldSession = () => lock.query("select 1 from pg_stat_activity where pid = ?").get(pid);
    for (let i = 0; i < 40 && oldSession(); i++) await Bun.sleep(50);
    ok(!oldSession(), "the timed-out database session was retired");
    hub.db.$client.close();
    eq(await probe("/live"), [200, { live: true }], "process is alive without the store");
    eq(await probe("/ready"), [503, { ready: false }], "store closed");
    const [status, health] = await probe("/health");
    eq([status, "db" in health, "install_path" in health, health.sign_in], [200, false, false, null], "unknown tenancy hides owner details");
  } finally { lock.close(); hub.close(); }
});
await leg("a connection the database drops is made again: the next call answers, and /ready says so", async () => {
  const url = database(), dir = join(T, "drop"); mkdirSync(join(dir, "repo"), { recursive: true });
  const app = createApp({ dbPath: url, repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: TOKEN, tenancy: true });
  const get = async (p: string) => (await app.app.request(`http://hub${p}`, { headers: J })).status;
  eq([await get("/ready"), await get("/v1/runs")], [200, 200], "before");
  const admin = new PgDatabase(`${PG}/postgres`), name = new URL(url).pathname.slice(1);
  admin.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = ?").all(name); await Bun.sleep(200);
  eq([await get("/v1/runs"), await get("/ready")], [200, 200], "after the drop");
  admin.close(); app.close();
});
await leg("losing the writer inside a transaction rolls back its work and never reconnects inside the callback", () => {
  const pg = new PgDatabase(database()), admin = new PgDatabase(`${PG}/postgres`);
  try {
    pg.exec("create table effects (id integer)");
    let calls = 0, pid = 0, lost = false, failed = false;
    try {
      pg.transaction(() => {
        calls++;
        pid = (pg.query("select pg_backend_pid() pid").get() as { pid: number }).pid;
        pg.exec("insert into effects values (1)");
        eq(admin.query("select pg_terminate_backend(?) killed").get(pid), { killed: 1 }, "only the transaction's backend");
        const until = performance.now() + 3000;
        while (admin.query("select 1 from pg_stat_activity where pid = ?").get(pid)) {
          ok(performance.now() < until, "interrupted backend did not exit");
          admin.exec("select pg_sleep(0.01)");
        }
        // Even if the callback handles a failed statement, the next one
        // must never run on a replacement connection outside its lock.
        try { pg.query("select 1").get(); } catch { lost = true; }
        pg.exec("insert into effects values (2)");
      })();
    } catch { failed = true; }
    eq([lost, failed, calls], [true, true, 1], "the statement and transaction both failed without replay");
    ok((pg.query("select pg_backend_pid() pid").get() as { pid: number }).pid !== pid, "fresh session outside the callback");
    eq(pg.query("select id from effects").all(), [], "no partial or replayed writes");
    pg.transaction(() => pg.exec("insert into effects values (3)"))();
    eq(pg.query("select id from effects").all(), [{ id: 3 }], "a new transaction can write");
  } finally { pg.close(); admin.close(); }
});
await leg("a question to a closed database is refused at once, as a closed file refuses it: a timer that ticks once more never holds the process", () => { // plant: PgDatabase without `closed` (120 s of silence)
  const pg = new PgDatabase(database()), t0 = Date.now(); pg.close(); let said = "";
  try { pg.query("select 1").all(); } catch (e) { said = (e as Error).message; }
  eq([/ is closed$/.test(said), Date.now() - t0 < 5000], [true, true], said);
});
await leg("folders are one machine's: a second machine on the same database sees none of the first's, so it never acts on them", () => {
  const url = database(), { sqlite: here } = openDb(url), add = "insert into local_repos (source_id, realpath, name, discovered_at) values (?, '/workspace', 'api', '1') on conflict (source_id) do update set name = 'api'";
  here.query(add).run("s-here"); here.query(add).run("s-here");
  const there = new PgDatabase(url); there.exec("set loki.machine = 'another'"); there.query(add).run("s-there");
  eq([here.query("select source_id from local_repos").all(), there.query("select source_id from local_repos").all()], [[{ source_id: "s-here" }], [{ source_id: "s-there" }]], "each its own");
  here.close(); there.close();
});
await leg("loki control copy moves a file store into an empty database: every row the same, new rows still get numbers, and a second copy is refused", async () => {
  const dir = join(T, "copy"); mkdirSync(join(dir, "repo"), { recursive: true });
  const file = join(dir, "control.db"), app = createApp({ dbPath: file, repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: TOKEN, tenancy: true, owner: "ana" });
  for (const r of ["c1", "c2"]) eq((await app.app.request("http://hub/v1/ingest", { method: "POST", headers: J, body: JSON.stringify({ source: "s", run_id: r, events: [ev(r, 0), ev(r, 1)] }) })).status, 200, "ingest");
  await app.app.request("http://hub/v1/runs/s/c1/answer", { method: "POST", headers: J, body: JSON.stringify({ answer: "x" }) }); app.close();
  const url = database(), run = () => Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "copy", "--to", url, "--db", file], { env: { TMPDIR: T, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", PATH: process.env.PATH ?? "", HOME: dir }, stdin: "ignore" });
  const first = run(); eq([first.exitCode, /copied 2 runs, 4 events, 1 actions/.test(String(first.stdout))], [0, true], `${first.stdout}${first.stderr}`);
  const a = openReadOnly(file), { sqlite: b, db } = openDb(url);
  for (const t of ["runs", "events", "changes", "actions", "audit", "orgs", "users", "memberships", "sources"]) { const rows = (h: typeof a) => (h.query(`select * from ${t}`).all() as object[]).map((r) => JSON.stringify(Object.entries(r).sort())).sort(); eq(rows(b), rows(a), t); }
  const { audit } = await import(join(CP, "server/audit.ts")); eq(audit(db, { kind: "after.copy", result: "ok" }), true, "a new action is numbered after the copied ones");
  a.close(); b.close(); const again = run(); eq([again.exitCode, /already holds runs/.test(String(again.stderr))], [1, true], "a second copy"); ok(existsSync(file), "the file stays");
});
await leg("an offline organisation restore checks references and audit links, preserves the other tenant and rolls back collisions", () => {
  const src = join(T, "both.db"), dst = join(T, "only-b.db"), file = join(T, "a.json");
  for (const path of [src, dst]) {
    const { sqlite } = openDb(path);
    for (const org of path === src ? ["a", "b"] : ["b"]) {
      const id = org === "a" ? 1 : 2;
      sqlite.query("insert into orgs (id,name,created_at) values (?,?,'1')").run(org, org);
      sqlite.query("insert into sources values (?,'1','2')").run(org);
      sqlite.query("insert into runs (org_id,source_id,run_id,started_at,last_seq,partial_usd,measured_sessions,total_sessions,input_tokens,output_tokens,tampered) values (?,?,'same','1',0,0,0,0,0,0,0)").run(org, org);
      sqlite.query("insert into events (source_id,run_id,seq,ts,type,data,line_sha256,received_at) values (?,'same',0,'1','policy.decided',?,'','1')").run(org, JSON.stringify({ subject: org }));
      sqlite.query("insert into actions (id,org_id,ts,actor,kind,target,result) values (?,?,'2','me','run.answer',?,'ok')").run(id, org, org + "/same");
      // Hub removal leaves the stop action after the run and its source are gone.
      if (org === "a") sqlite.exec("insert into actions (id,org_id,ts,actor,kind,target,result) values (3,'a','2','service','run.stopped','s/r','ok')");
      sqlite.query("insert into audit (id,org_id,ts,actor,action,detail) values (?,?,'3','me','prune','{}')").run(id, org);
    }
    sqlite.close();
  }
  const rows = (path: string, org: string) => {
    const db = openReadOnly(path);
    try { return ["orgs", "sources", "runs", "events", "actions", "audit"].map(t =>
      db.query(`select * from ${t} where ${t === "events" ? "source_id" : ["orgs", "sources"].includes(t) ? "id" : "org_id"}=?`).all(org)); }
    finally { db.close(); }
  };
  const call = (code: number, ...args: string[]) => {
    const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { env: { HOME: T, PATH: process.env.PATH ?? "", LOKI_CONTROL_DB: src, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" } });
    eq(p.exitCode, code, `${args[0]} ${p.stderr}`);
  };
  const restore = ["restore", file, "--org", "a", "--into", dst], before = rows(dst, "b"), empty = rows(dst, "a");
  call(0, "backup", file, "--org", "a");
  const original = readFileSync(file, "utf8"), copy = JSON.parse(original);
  eq([copy.rows.events.map((e: { source_id: string }) => e.source_id), copy.audit.count], [["a"], 5], "only A and its audit");
  const replace = (data: string) => {
    writeFileSync(file, data);
    writeFileSync(file + ".sha256", createHash("sha256").update(data).digest("hex"));
  };
  for (const damage of ["reference", "audit"]) {
    const bad = JSON.parse(original);
    if (damage === "reference") bad.rows.events[0].source_id = "b";
    else bad.rows.actions[0].actor = "changed";
    replace(JSON.stringify(bad));
    call(1, ...restore);
    eq([rows(dst, "a"), rows(dst, "b")], [empty, before], damage);
  }
  replace(original);
  call(0, ...restore, "--dry-run");
  eq([rows(dst, "a"), rows(dst, "b")], [empty, before], "dry run");
  const collision = new Database(dst);
  collision.exec("update audit set id=1 where org_id='b'");
  call(1, ...restore);
  eq(rows(dst, "a"), empty, "a late audit id collision rolls back every insert");
  collision.exec("update audit set id=2 where org_id='b'");
  collision.close();
  call(0, ...restore);
  call(1, ...restore);
  eq([rows(dst, "a"), rows(dst, "b")], [rows(src, "a"), before], "all rows and original audit ids");
});
for (const l of out) console.log(l);
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(0);
