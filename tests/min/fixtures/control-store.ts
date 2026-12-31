import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Hub's store on Postgres (#1000, #835). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: the other control-*.ts drivers prove the routes on whichever store they are given (on-postgres.ts gives them this one); none owns the store.
// Usage: bun control-store.ts <repo root> <temp dir> <postgres://user@host:port of a server this suite started>
// With "" for the server only the cases that need none run (upgrade, fileLeg), on a file: a machine without Postgres is the usual one-person install.
//
// Plants (each alone, its leg red, then restored): pg.ts transaction without the advisory lock (two servers); pg.ts toPg without the desc rule (SQL);
// migrate.ts storeRefusal always null (refusal); pg_worker.ts without its error listener's reset (lost connection); pg.ts copyStore without setval (copy);
// pg.ts PG_LOCAL_REPOS without the where clause (machines); work.ts refusedRuns with json_each in its SQL again, pg.ts PG_TIME as a plain sql cast,
// unreadable.ts look without `age >= 0` (damaged records and dates).
// pg.ts transaction keeping `seen` after a 25P02 read, or stopBehind without its open-stop return (went back); tenancy.ts deleteOrg without its row (removed rows).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { Database } from "bun:sqlite";
const [, , ROOT, T, PG] = process.argv as [string, string, string, string, string];
const CP = join(ROOT, "packages/control-plane/src");
const { hasColumn, openDb, openReadOnly, storeLabel } = await import(join(CP, "db/migrate.ts"));
const { PgDatabase, toPg, copyStore } = await import(join(CP, "db/pg.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const { goalPlanCandidate, lease } = await import(join(CP, "server/routes/queue.ts"));
const { refusedRuns } = await import(join(CP, "server/routes/work.ts"));
const { damagedRuns } = await import(join(CP, "db/unreadable.ts"));
const { ensureOwnerTenant } = await import(join(CP, "db/tenancy.ts"));

mkdirSync(T, { recursive: true });
const out: string[] = [];
const upgrade = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const leg = (name: string, f: () => void | Promise<void>) => (PG ? upgrade(name, f) : Promise.resolve());
const fileLeg = upgrade;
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
  const only = /\b(?:ifnull|iif|instr|json_(?:extract|set|valid|type|each|insert|remove|replace|patch|array_length|group_array|group_object)|strftime|datetime|unixepoch|julianday|group_concat|typeof|randomblob|last_insert_rowid)\s*\(/i;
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
await leg("a short statement is planned once for the session, a long list of values is not kept, and a changed column costs one refusal", () => { // load: planning was most of a write's time
  const pg = new PgDatabase(database()), kept = () => (pg.query("select count(*) n from pg_prepared_statements where name like 'q%'").get() as { n: number }).n;
  try {
    pg.exec("create table kept (id integer)"); pg.query("insert into kept values (?)").run(1);
    const read = () => pg.query("select * from kept where id = ?").all(1);
    eq([read(), read()], [[{ id: 1 }], [{ id: 1 }]], "same answer twice");
    eq(kept(), 2, "one for each text");
    pg.query(`select id from kept where id in (${"?,".repeat(40)}?)`).all(...Array(41).fill(1));
    eq(kept(), 2, "41 values are planned each time");
    pg.exec("alter table kept add column more integer");
    let said = ""; try { read(); } catch (e) { said = (e as Error).message; }
    eq([/cached plan/.test(said), read()], [true, [{ id: 1, more: null }]], "the next question is answered on a new session");
  } finally { pg.close(); }
});
await leg("folders are one machine's: a second machine on the same database sees none of the first's, so it never acts on them", () => {
  const url = database(), { sqlite: here } = openDb(url), add = "insert into local_repos (source_id, realpath, name, discovered_at) values (?, '/workspace', 'api', '1') on conflict (source_id) do update set name = 'api'";
  here.query(add).run("s-here"); here.query(add).run("s-here");
  const there = new PgDatabase(url); there.exec("set loki.machine = 'another'"); there.query(add).run("s-there");
  eq([here.query("select source_id from local_repos").all(), there.query("select source_id from local_repos").all()], [[{ source_id: "s-here" }], [{ source_id: "s-there" }]], "each its own");
  here.close(); there.close();
});
// The events of one body are looked up and stored together, so what a line by line store did has to hold: the first of two lines with one number is kept.
const oneBody = async (dbPath: string): Promise<void> => {
  const app = createApp({ dbPath, token: TOKEN }), post = async (events: unknown[]) => { const r = await app.app.request("http://hub/v1/ingest", { method: "POST", headers: J, body: JSON.stringify({ source: "s", run_id: "b1", events }) }); return { status: r.status, body: await r.json() as { accepted: number; duplicate: number; conflict: number; last_seq: number } }; };
  try {
    eq(await post([ev("b1", 0), ev("b1", 1), ev("b1", 1)]), { status: 200, body: { accepted: 2, duplicate: 1, conflict: 0, last_seq: 1 } }, "a number twice in one body");
    const again = await post([ev("b1", 1), ev("b1", 2), ev("b1", 2, "stage.completed")]);
    eq([again.status, again.body.accepted, again.body.duplicate, again.body.conflict, again.body.last_seq], [409, 1, 1, 1, 2], "a stored line again, and two lines that disagree on one number");
    const many = Array.from({ length: 500 }, (_, i) => ev("b1", i));
    eq((await post(many)).body, { accepted: 497, duplicate: 3, conflict: 0, last_seq: 499 }, "the most one body holds");
    eq((await post([])).body, { accepted: 0, duplicate: 0, conflict: 0, last_seq: 499 }, "an empty body");
    eq(app.db.$client.query("select count(*) n, count(distinct seq) s, min(type) t from events where run_id = 'b1' and seq = 2").get(), { n: 1, s: 1, t: "stage.started" }, "the first of the two is the one kept");
  } finally { app.close(); app.db.$client.close(); }
};
await fileLeg("one body of events is stored as line by line: none twice, a disagreement is told, on a file", () => oneBody(join(T, "one-body.db")));
await leg("one body of events is stored as line by line: none twice, a disagreement is told, on Postgres", () => oneBody(database()));

await leg("loki control copy moves a file store into an empty database: every row the same, new rows still get numbers, and a second copy is refused", async () => {
  const dir = join(T, "copy"); mkdirSync(join(dir, "repo"), { recursive: true });
  const file = join(dir, "control.db"), app = createApp({ dbPath: file, repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: TOKEN, tenancy: true, owner: "ana" });
  for (const r of ["c1", "c2"]) eq((await app.app.request("http://hub/v1/ingest", { method: "POST", headers: J, body: JSON.stringify({ source: "s", run_id: r, events: [ev(r, 0), ev(r, 1)] }) })).status, 200, "ingest");
  await app.app.request("http://hub/v1/runs/s/c1/answer", { method: "POST", headers: J, body: JSON.stringify({ answer: "x" }) }); app.close();
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), freePort = String(probe.port); probe.stop(true); // the copy asks whether a Hub answers: never the default port
  const url = database(), run = () => Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "copy", "--to", url, "--db", file], { env: { TMPDIR: T, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", PATH: process.env.PATH ?? "", HOME: dir, LOKI_CONTROL_PORT: freePort }, stdin: "ignore" });
  const first = run(); eq([first.exitCode, /copied 2 runs, 4 events, 2 actions/.test(String(first.stdout))], [0, true], `${first.stdout}${first.stderr}`);
  const a = openReadOnly(file), { sqlite: b, db } = openDb(url);
  for (const t of ["runs", "events", "changes", "actions", "audit", "orgs", "users", "memberships", "sources"]) { const rows = (h: typeof a) => (h.query(`select * from ${t}${t === "actions" ? " where kind != 'hub.queue_settings'" : ""}`).all() as object[]).map((r) => JSON.stringify(Object.entries(r).sort())).sort(); eq(rows(b), rows(a), t); }
  const { audit } = await import(join(CP, "server/audit.ts")); eq(audit(db, { kind: "after.copy", result: "ok" }), true, "a new action is numbered after the copied ones");
  a.close(); b.close(); const again = run(); eq([again.exitCode, /already holds runs/.test(String(again.stderr))], [1, true], "a second copy"); ok(existsSync(file), "the file stays");
});
await leg("a store changed by a newer Loki is refused at start and left as it was, on a file and on Postgres", async () => {
  for (const store of [join(T, "newer.db"), ...(PG ? [database()] : [])]) {
    const { sqlite } = openDb(store), when = 9_999_999_999_999;
    sqlite.query("insert into __drizzle_migrations (hash, created_at) values ('later', ?)").run(when);
    sqlite.close();
    let said = "";
    try { openDb(store).sqlite.close(); } catch (e) { said = (e as Error).message; }
    ok(said.includes("newer version of Loki"), "refused with what to do");
    const db = openReadOnly(store);
    try { eq((db.query("select max(created_at) m from __drizzle_migrations").get() as { m: number }).m, when, "unchanged"); } finally { db.close(); }
  }
});

await leg("after loki control copy, a command run with LOKI_CONTROL_DB naming the database changes it and not the old file", async () => {
  const dir = join(T, "moved"), file = join(dir, ".loki", "control", "control.db"); mkdirSync(join(dir, "repo"), { recursive: true }); // the default store: where a command that ignored the variable would write
  mkdirSync(join(dir, ".loki", "control"), { recursive: true });
  createApp({ dbPath: file, repoDir: join(dir, "repo"), answerDir: join(dir, "a"), loopbackOnly: false, token: TOKEN, tenancy: true, owner: "ana" }).close();
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), freePort = String(probe.port); probe.stop(true); // never the default port
  const url = database(), env = { TMPDIR: T, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", PATH: process.env.PATH ?? "", HOME: dir, LOKI_CONTROL_PORT: freePort };
  const cli = (args: string[], extra: Record<string, string> = {}) => Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { cwd: dir, env: { ...env, ...extra }, stdin: "ignore" });
  const moved = cli(["copy", "--to", url]); eq(moved.exitCode, 0, `${moved.stdout}${moved.stderr}`);
  const made = cli(["tenancy", "org", "create", "after-move"], { LOKI_CONTROL_DB: url }); eq(made.exitCode, 0, `${made.stdout}${made.stderr}`);
  const has = (store: string) => { const db = openReadOnly(store); try { return db.query("select id from orgs where id = 'after-move'").all().length; } finally { db.close(); } };
  eq([has(url), has(file)], [1, 0], "the database, then the file");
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
      sqlite.query("insert into spend_caps (org_id,scope,subject,usd_micros,warn_pct,set_by,set_at) values (?,'person','*',1,80,'me','1')").run(org);
      sqlite.query("insert into model_endpoints (org_id,host,set_by,set_at) values (?,'llm.example.com','me','1')").run(org);
      sqlite.query("insert into teams (id,org_id,name,created_at) values (?,?,'t','1')").run(`t-${org}`, org);
      sqlite.query("insert into team_pools (org_id,team,usd,owner,by,at) values (?,?,100,'me','me','1')").run(org, `t-${org}`);
      // a person who was removed: no member any more, and known only here
      sqlite.query("insert into users (id,created_at) values (?,'1')").run(`gone-${org}@example.com`);
      sqlite.query("insert into identities (org_id,user_id,active,created_at,updated_at) values (?,?,0,'1','1')").run(org, `gone-${org}@example.com`);
      sqlite.query("insert into stops (id,kind,target,org_id,stopped_by,stopped_at) values (?,'org',?,?,'me','1')").run(`s-${org}`, org, org);
      sqlite.query("insert into retention (org_id,kind,days,set_by,set_at) values (?,'events',30,'me','1')").run(org);
      sqlite.query("insert into run_notes (id,org_id,source_id,run_id,actor,body,sha256,created_at) values (?,?,?,'same','me','go left','h','1')").run(`n-${org}`, org, org);
      sqlite.query("insert into run_answers (id,org_id,source_id,run_id,question_sha256,answer,actor,created_at,state) values (?,?,?,'same','q','yes','me','1','taken')").run(id, org, org);
    }
    sqlite.close();
  }
  const rows = (path: string, org: string) => {
    const db = openReadOnly(path);
    try { return ["orgs", "sources", "runs", "events", "actions", "audit", "spend_caps", "model_endpoints", "team_pools", "stops", "retention", "run_notes", "run_answers", "identities"].map(t =>
      db.query(`select * from ${t} where ${t === "events" ? "source_id" : ["orgs", "sources"].includes(t) ? "id" : "org_id"}=?`).all(org)); }
    finally { db.close(); }
  };
  const call = (code: number, ...args: string[]) => {
    const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { env: { HOME: T, PATH: process.env.PATH ?? "", LOKI_CONTROL_DB: src, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" } });
    eq(p.exitCode, code, `${args[0]} ${p.stderr}`);
    return String(p.stderr);
  };
  call(1, "restore", "--loaded"); // a file store is restored from a file, never stopped in place
  const restore = ["restore", file, "--org", "a", "--into", dst], before = rows(dst, "b"), empty = rows(dst, "a");
  ok(/carries its queue items .* does not carry campaigns/.test(call(0, "backup", file, "--org", "a")), "the copy says what it leaves out when it is made");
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
/** A store with acme pinned to eu-west. The pin and one ordinary action beside it are years old. */
const pinnedStore = async (path: string): Promise<string> => {
  const ten = await import(join(CP, "db/tenancy.ts")), { db, sqlite } = openDb(path), at = new Date("2020-01-01T00:00:00.000Z");
  ensureOwnerTenant(db, "owner");
  ten.createOrg(db, { id: "acme" });
  ten.addProjectRepos(db, { orgId: "acme", repos: ["acme/api"] });
  ten.setRegionPin(db, "acme", "eu-west", "t", at, {});
  sqlite.query("insert into actions (ts, actor, kind, target, result, org_id) values (?, 'me', 'run.answer', 's/r', 'ok', 'acme')").run(at.toISOString());
  sqlite.close();
  return path;
};
const pinOfStore = async (path: string): Promise<string | null> => {
  const { regionPin } = await import(join(CP, "db/tenancy.ts")), db = openReadOnly(path);
  try { return regionPin(db, "acme"); } finally { db.close(); }
};
const controlCli = (dir: string, store: string, region: string | undefined, ...args: string[]) => {
  const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { env: { HOME: dir, PATH: process.env.PATH ?? "", LOKI_CONTROL_DB: store, LOKI_CONTROL_PORT: "1", LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", ...(region ? { LOKI_HUB_REGION: region } : {}) } });
  return { code: p.exitCode, out: String(p.stdout), err: String(p.stderr) };
};
await fileLeg("a region pin outlives audit retention, goes with the organisation's copy, and is gone when the organisation is deleted", async () => {
  const dir = join(T, "pin-keeps"); mkdirSync(dir, { recursive: true });
  const src = await pinnedStore(join(dir, "src.db")), dst = join(dir, "dst.db"), file = join(dir, "acme.json");
  const { setRetention, applyRetention } = await import(join(CP, "db/prune.ts")), ten = await import(join(CP, "db/tenancy.ts"));
  const kept = openDb(src).sqlite;
  try {
    eq(setRetention(kept, "acme", { audit: 30 }, "t"), null, "retention is set");
    applyRetention(kept);
    eq(kept.query("select count(*) n from actions where org_id = 'acme' and kind = 'run.answer'").get(), { n: 0 }, "the old ordinary action was pruned");
  } finally { kept.close(); }
  eq(await pinOfStore(src), "eu-west", "the pin, as old, was not");
  openDb(dst).sqlite.close();
  eq(controlCli(dir, src, undefined, "backup", file, "--org", "acme").code, 0, "the organisation is copied");
  const got = controlCli(dir, src, "eu-west", "restore", file, "--org", "acme", "--into", dst);
  eq([got.code, await pinOfStore(dst)], [0, "eu-west"], `the pin travels with the copy: ${got.err}`);
  const { db, sqlite } = openDb(src);
  try {
    eq(ten.deleteOrg(db, { org: "acme", confirm: "acme", by: "t", env: { HOME: dir } }).deleted, true, "deleted");
    eq([sqlite.query("select count(*) n from actions where kind = ?").get(ten.REGION_KIND), ten.heldByRegion(sqlite, {}).size], [{ n: 0 }, 0], "no pin is left");
  } finally { sqlite.close(); }
});
await fileLeg("a copy of a pinned organisation is restored only in its region: the whole copy, the organisation copy and its dry run", async () => {
  const dir = join(T, "pin-restore"); mkdirSync(dir, { recursive: true });
  const src = await pinnedStore(join(dir, "src.db")), whole = join(dir, "whole.db"), target = join(dir, "target.db"), file = join(dir, "acme.json"), into = join(dir, "into.db");
  const s = openDb(src).sqlite;
  try { s.query("vacuum into ?").run(whole); } finally { s.close(); }
  writeFileSync(`${whole}.sha256`, createHash("sha256").update(readFileSync(whole)).digest("hex"));
  openDb(into).sqlite.close();
  eq(controlCli(dir, src, undefined, "backup", file, "--org", "acme").code, 0, "the organisation is copied");
  const held = () => { const db = openReadOnly(into); try { return db.query("select count(*) n from orgs where id = 'acme'").get(); } finally { db.close(); } };
  const org = ["restore", file, "--org", "acme", "--into", into];
  for (const region of [undefined, "us-east"]) {
    for (const args of [["restore", whole], org, [...org, "--dry-run"]]) {
      const no = controlCli(dir, args.includes("--org") ? src : target, region, ...args);
      eq([no.code, /acme is pinned to region eu-west/.test(no.err)], [1, true], `refused: ${args.join(" ")} with ${region ?? "no region"}: ${no.err}`);
    }
  }
  eq([existsSync(target), held()], [false, { n: 0 }], "nothing was restored");
  eq([controlCli(dir, src, "eu-west", ...org, "--dry-run").code, held()], [0, { n: 0 }], "the dry run passes in the region and writes nothing");
  eq([controlCli(dir, src, "eu-west", ...org).code, held()], [0, { n: 1 }], "the organisation copy restores there");
  eq([controlCli(dir, target, "eu-west", "restore", whole).code, existsSync(target)], [0, true], "and so does the whole copy");
});
await leg("restore --loaded on a Hub outside a pinned organisation's region says which organisation it may not hold", async () => {
  const dir = join(T, "pin-loaded"); mkdirSync(dir, { recursive: true });
  const store = await pinnedStore(database());
  const away = controlCli(dir, store, "us-east", "restore", "--loaded");
  eq([away.code, /acme is pinned to region eu-west, and this Hub keeps its records in us-east/.test(away.out)], [0, true], away.out + away.err);
  const home = controlCli(dir, store, "eu-west", "restore", "--loaded");
  eq([home.code, /is pinned to region/.test(home.out)], [0, false], home.out + home.err);
});
// Plants: migrate.ts migrateFile reading what is pending only outside the immediate transaction (start together); without the transaction (dies halfway); toWal without its
// retry (restored copy); openDb without either second refuseNewer (newer version arrives).
const { drizzle } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite", CP));
const { migrate } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite/migrator", CP));
const applied = (h: { query: (q: string) => { get: () => unknown } }) => (h.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n;
const all = JSON.parse(readFileSync(join(ROOT, "packages/control-plane/drizzle/meta/_journal.json"), "utf8")).entries as { idx: number; tag: string; when: number }[];
/** A store as the release whose last migration was `last` left it, with one queued item. 60 is 13.121.1. */
const older = (path: string, last = 60): string => {
  const mig = join(T, `mig-older-${++n}`); cpSync(join(ROOT, "packages/control-plane/drizzle"), mig, { recursive: true });
  const j = JSON.parse(readFileSync(join(mig, "meta/_journal.json"), "utf8")); j.entries = j.entries.filter((e: { idx: number }) => e.idx <= last);
  writeFileSync(join(mig, "meta/_journal.json"), JSON.stringify(j));
  const put = "insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at) values ('q1', 'start', 'acme/api', 'acme/api#1', '{}', 'queued', '1', '1')";
  if (path.startsWith("postgres")) {
    const pg = new PgDatabase(path);
    pg.migrate(all.filter((e) => e.idx <= last).map((e) => ({ ...e, sql: readFileSync(join(mig, `${e.tag}.sql`), "utf8") }))); pg.exec(put); pg.close();
    // WAL, as openDb of that release left it
  } else { const s = new Database(path, { create: true }); s.exec("PRAGMA journal_mode = WAL"); migrate(drizzle(s), { migrationsFolder: mig }); s.exec(put); s.close(); }
  return path;
};
/** The stores a case runs on: the file, and Postgres when this machine has one. */
const stores = (file: string, last = 60): string[] => [older(join(T, file), last), ...(PG ? [older(database(), last)] : [])];
const opening = (store: string) => Bun.spawn(["bun", "-e", "const { openDb } = await import(process.argv[1]); openDb(process.argv[2]).sqlite.close();", join(CP, "db/migrate.ts"), store], { stdout: "ignore", stderr: "pipe" });
await upgrade("a 13.121.1 store and a 13.128.0 one (the previous release) open with this source on a file and on Postgres: every later migration applied once, the old queue item read as it was", () => {
  for (const store of [...stores("up-13121.db"), ...stores("up-13128.db", 65)]) {
    for (const time of ["first", "second"]) {
      const { sqlite } = openDb(store);
      eq([applied(sqlite), sqlite.query("select id, state, held_reason from queue_items").all(), sqlite.query("select count(*) n from budget_reservations").get()], [all.length, [{ id: "q1", state: "queued", held_reason: null }], { n: 0 }], `${time} open of ${storeLabel(store).slice(0, 12)}`);
      sqlite.close();
    }
  }
});
await upgrade("processes that start together on a 13.121.1 store all open it, and each migration is applied once", async () => {
  const code = `const { openDb } = await import(process.argv[1]); await Bun.sleep(Math.max(0, Number(process.argv[3]) - Date.now())); openDb(process.argv[2]).sqlite.close();`;
  // thirty-one migrations pending, so the first holds the lock while the others arrive
  for (const store of stores("together.db", 30)) {
    const at = String(Date.now() + 3000);
    const procs = [1, 2, 3, 4].map(() => Bun.spawn(["bun", "-e", code, join(CP, "db/migrate.ts"), store, at], { stdout: "ignore", stderr: "pipe" }));
    const ends = await Promise.all(procs.map(async (p) => [await p.exited, (await new Response(p.stderr).text()).replace(/^loki control: the database is about to be changed for this version\..*\n/m, "").slice(0, 300)])); // a Postgres store says once that it is changing
    eq(ends, [[0, ""], [0, ""], [0, ""], [0, ""]], storeLabel(store).slice(0, 12));
    const { sqlite } = openDb(store); eq(applied(sqlite), all.length, "applied once"); sqlite.close();
  }
});
await upgrade("a migration that fails halfway leaves a file and a Postgres store as they were, and the next start finishes the upgrade", () => {
  for (const store of stores("halfway.db", 30)) {
    const block = (sql: string) => { const h = store.startsWith("postgres") ? new PgDatabase(store) : new Database(store); h.exec(sql); h.close(); };
    block("create table budget_reservations (x text)"); // the last migration fails after thirty earlier ones ran
    let failed = false;
    try { openDb(store).sqlite.close(); } catch { failed = true; }
    const h = openReadOnly(store);
    try { eq([failed, applied(h), hasColumn(h, "queue_items", "lease_actor")], [true, 31, false], "nothing of it stayed"); } finally { h.close(); }
    block("drop table budget_reservations");
    const { sqlite } = openDb(store); eq([applied(sqlite), hasColumn(sqlite, "queue_items", "lease_actor")], [all.length, true], "finished"); sqlite.close();
  }
});

await upgrade("a restored copy, not yet in WAL, opens while another opener holds its write lock", async () => {
  // made by another process: a close here can leave the connection open until its statements are collected, and the holder below is then refused
  const store = join(T, "restored.db"); eq(await opening(store).exited, 0, "the store is made");
  const holder = new Database(store); holder.exec("PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE");
  const p = opening(store);
  await Bun.sleep(2000); holder.exec("COMMIT"); holder.close();
  eq([await p.exited, (await new Response(p.stderr).text()).slice(0, 300)], [0, ""], "opened after the lock was let go");
});
await upgrade("a newer version that commits while this one waits to migrate is refused", async () => {
  for (const store of stores("overtaken.db", 30)) {
    const holder = store.startsWith("postgres") ? new PgDatabase(store) : new Database(store);
    let p!: ReturnType<typeof opening>;
    holder.transaction(() => {
      holder.exec("insert into __drizzle_migrations (hash, created_at) values ('newer', 9999999999999)");
      p = opening(store); Bun.sleepSync(2000);
    }).immediate();
    holder.close();
    eq([await p.exited !== 0, /changed by a newer version of Loki/.test(await new Response(p.stderr).text())], [true, true], storeLabel(store).slice(0, 12));
  }
});
// Only that the item is held and not leased: the sentence it is held with says a permission was withdrawn, and queue.ts owns it.
await upgrade("after the upgrade of a team Hub a member's waiting item is held at lease time, not leased, and the owner's is leased", () => {
  for (const store of stores("team.db")) {
    const h = store.startsWith("postgres") ? new PgDatabase(store) : new Database(store);
    h.exec("insert into orgs (id, name, created_at, owner) values ('main', 'This Hub', '1', 1)");
    h.exec("insert into users (id, created_at) values ('alice', '1')");
    h.exec("insert into memberships (org_id, user_id, role, created_at) values ('main', 'alice', 'member', '1')");
    h.exec(`update queue_items set org_id = 'main', request = '{"by":"alice"}' where id = 'q1'`);
    h.exec(`insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at, org_id) values ('q2', 'start', 'acme/api', 'acme/api#2', '{"by":"owner"}', 'queued', '2', '2', 'main')`);
    h.close();
    const { db, sqlite } = openDb(store);
    try {
      ensureOwnerTenant(db, "owner");
      const got = lease(sqlite, { owner: "w" }).body.item as { id: string } | null;
      const held = sqlite.query("select state, held_cause, held_reason is not null as said from queue_items where id = 'q1'").get() as Record<string, unknown>;
      eq([got?.id, held.state, held.held_cause, !!held.said], ["q2", "queued", "access_refused", true], storeLabel(store).slice(0, 12));
    } finally { sqlite.close(); }
  }
});

// Assigning a repository moved the owner's history before this version wrote down what it moved, so nothing says which rows to give back.
await upgrade("a 13.121.1 store with an assigned repository and moved history opens with every row kept, and taking the repository out later moves nothing and holds its open work", async () => {
  const ten = await import(join(CP, "db/tenancy.ts"));
  for (const store of stores("assigned.db")) {
    const h = store.startsWith("postgres") ? new PgDatabase(store) : new Database(store);
    h.exec("insert into orgs (id, name, created_at, owner) values ('main', 'This Hub', '1', 1)");
    h.exec("insert into orgs (id, name, created_at, owner) values ('beta', 'beta', '1', 0)");
    h.exec("insert into projects (org_id, id, name, created_at) values ('beta', 'default', 'default', '1')");
    h.exec("insert into project_repos (org_id, project_id, repo) values ('beta', 'default', 'me/solo')");
    h.exec("insert into sources (id, first_seen, last_seen) values ('s', '1', '1')");
    h.exec("insert into runs (source_id, run_id, org_id, origin_repo, change_id, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values ('s', 'o1', 'beta', 'me/solo', 'c1', 0, 0, 0, 0, 0, 0, 0)");
    h.exec("insert into changes (change_id, org_id, repo, status, run_count, tampered, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, decision_count, approval_count) values ('c1', 'beta', 'me/solo', 'running', 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)");
    h.exec("insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at, org_id) values ('q-s', 'start', 'me/solo', 'me/solo#4', '{}', 'queued', '2', '2', 'beta')");
    h.close();
    const { db, sqlite } = openDb(store);
    try {
      ensureOwnerTenant(db, "owner");
      const rows = () => ["select run_id as id, org_id from runs", "select change_id as id, org_id from changes", "select id, org_id from queue_items where id = 'q-s'"].map((q) => sqlite.query(q).all());
      const before = [[{ id: "o1", org_id: "beta" }], [{ id: "c1", org_id: "beta" }], [{ id: "q-s", org_id: "beta" }]];
      eq(rows(), before, "no row lost or moved by the upgrade");
      eq(ten.runTenancyCommand(db, ["org", "repos", "beta", "--remove", "me/solo"], { out: () => {}, err: () => {} }), 0, "taken out");
      eq(rows(), before, "no record says what was moved, so the history stays with its holder");
      eq(sqlite.query("select count(*) as n from actions where kind = 'tenancy.history_moved'").get(), { n: 0 }, "no record is made up");
      eq(sqlite.query("select state, held_cause from queue_items where id = 'q-s'").get(), { state: "queued", held_cause: "access_refused" }, "its open work is held");
      eq(ten.deleteOrg(db, { org: "beta", by: "suite" }).tables.find((t: { table: string }) => t.table === "runs")?.rows, 1, "a deletion's dry run counts that history before anything is deleted");
    } finally { sqlite.close(); }
  }
});

await upgrade("the marker that a pull request's checks hold Loki back is written twice and stays one row with the later time, on either store", async () => {
  const text = readFileSync(join(CP, "server/routes/backlog.ts"), "utf8");
  const put = /"(insert into comment_acts [^"]*'held'[^"]*)"/.exec(text)?.[1];
  ok(put, "the statement was found");
  for (const store of [join(T, "held.db"), ...(PG ? [database()] : [])]) {
    const { sqlite } = openDb(store);
    try {
      for (const at of ["1", "2"]) sqlite.query(put!).run("main", "https://github.com/acme/api/pull/1", at);
      eq(sqlite.query("select words_sha, at from comment_acts").all(), [{ words_sha: "held", at: "2" }], storeLabel(store).slice(0, 12));
    } finally { sqlite.close(); }
  }
});

// The statements the estate, preview, chat and book routes read with, run as written: each answers and keeps its order on either store.
await upgrade("the estate, preview, chat and book reads answer on either store and give the newest, or the book's sections, in order", async () => {
  const { rowTie } = await import(join(CP, "db/pg.ts"));
  const read = (route: string, has: string) => {
    const text = readFileSync(join(CP, `server/routes/${route}.ts`), "utf8");
    const got = [...text.matchAll(/\.query\((`(?:[^`])*`|"(?:[^"\\]|\\.)*")\)/g)].map((m) => m[1]!).filter((q) => q.includes(has));
    ok(got.length >= 1, `${route}: the statement was found`);
    return (client: unknown) => got[got.length - 1]!.slice(1, -1).replace(/\$\{rowTie\([^}]*\)\}/g, rowTie(client)).replace(/\\\\/g, "\\");
  };
  const estate = read("estate", "select wide_id, state, at, by, note, repos from estate_starts"), previews = read("preview", "select * from previews where org_id = ? order by at"),
    chat = read("chat", "lower(rtrim(text, '.!')) != 'yes'"), book = read("book", "select id, title, text, sources, made_at from book_sections");
  for (const store of [join(T, "reads.db"), ...(PG ? [database()] : [])]) {
    const { sqlite } = openDb(store), where = storeLabel(store).slice(0, 12);
    try {
      for (const [id, at] of [["1", "2026-01-01"], ["2", "2026-01-02"]]) {
        sqlite.query("insert into estate_starts (id, org_id, rule_id, repos, by, at, state) values (?, 'o', 'r', '[]', 'ada', ?, 'started')").run(`es-${id}`, at);
        sqlite.query("insert into previews (id, org_id, repo, address, state, by, at) values (?, 'o', 'a/b', '', 'up', 'ada', ?)").run(`p-${id}`, at);
        sqlite.query("insert into chat_lines (id, org_id, adapter, channel, thread, chat_user, kind, text, trace_id, at) values (?, 'o', 'a', 'c', 't', 'u', 'ask', ?, 'x', ?)").run(`l-${id}`, `line ${id}`, at);
        sqlite.query("insert into book_sections (org_id, repo, id, title, text, sources, made_at) values ('o', 'a/b', ?, '', '', '[]', '1')").run(`what-${id}`);
      }
      eq((sqlite.query(estate(sqlite)).get("o", "r") as { at: string }).at, "2026-01-02", `estate ${where}`);
      eq((sqlite.query(previews(sqlite)).all("o") as { id: string }[]).map((r) => r.id), ["p-2", "p-1"], `preview ${where}`);
      eq((sqlite.query(chat(sqlite)).get("o", "a", "c", "t", "u", "2027") as { id: string }).id, "l-2", `chat ${where}`);
      eq((sqlite.query(book(sqlite)).all("o", "a/b") as { id: string }[]).map((r) => r.id), ["what-1", "what-2"], `book ${where}`);
    } finally { sqlite.close(); }
  }
});

await upgrade("an alert with the same words as one of another repository is found on either store, unless a deployment tells them apart or it is another organisation's", async () => {
  const text = readFileSync(join(CP, "server/routes/signals.ts"), "utf8"), q = /const saidElsewhere = [^`]*`([^`]+)`/.exec(text)?.[1];
  ok(q, "the statement was found");
  for (const store of [join(T, "said.db"), ...(PG ? [database()] : [])]) {
    const { sqlite } = openDb(store), where = storeLabel(store).slice(0, 12);
    const key = (repo: string, words: string, dep: string | null = null, target: string | null = null) => JSON.stringify([repo, dep, target, null, words]);
    let k = 0;
    const put = (org: string, id: string, stored: string, kind: string | null = null) => {
      sqlite.query("insert into proposals (id, org_id, repo, title, why, state, at, updated_at, kind) values (?, ?, 'a/b', 't', '', 'proposed', '1', '1', ?)").run(id, org, kind);
      sqlite.query("insert into signals (id, org_id, source, text, count, proposal_id, stand_in, at, key) values (?, ?, 's', 't', 1, ?, 0, ?, ?)").run(`s-${++k}`, org, id, `2026-01-0${k}`, stored);
    };
    const found = (org: string, words: string) => (sqlite.query(q!).get(org, key("c/d", words)) as { id: string } | null)?.id ?? null;
    try {
      put("o", "p-same", key("a/b", "disk full"));
      put("o", "p-deployed", key("a/b", "slow", "dep-1"));
      put("o", "p-target", key("a/b", "down", null, "prod"));
      put("o", "p-plain", "words:not json");
      put("o", "p-incident", key("a/b", "gone"), "incident");
      put("other", "p-theirs", key("a/b", "theirs"));
      eq([found("o", "disk full"), found("o", "slow"), found("o", "down"), found("o", "gone"), found("o", "theirs"), found("o", "nothing")], ["p-same", null, null, null, null, null], where);
    } finally { sqlite.close(); }
  }
});

await fileLeg("an organisation copy carries its queue, grants and knowledge, revives nothing, leaves every held item an exit and campaigns out, and adds nothing twice", async () => {
  const { unhold, cancel, closeWithoutReplay } = await import(join(CP, "server/routes/queue.ts"));
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  mkdirSync(T, { recursive: true });
  const src = join(T, "work-both.db"), dst = join(T, "work-new.db"), old = join(T, "work-old.db"), file = join(T, "work.json"), key = "hub-retry:one";
  const { sqlite } = openDb(src);
  const add = (table: string, row: Record<string, string | number | null>) =>
    sqlite.query(`insert into ${table} (${Object.keys(row).join(",")}) values (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
  add("orgs", { id: "hub", name: "hub", created_at: "1", owner: 1 });
  for (const org of ["a", "b"]) {
    add("orgs", { id: org, name: org, created_at: "1" });
    const item = (id: string, more: Record<string, string | number | null>) => add("queue_items",
      { id: `${org}-${id}`, kind: "start", ref: `acme/${org}#${id}`, request: "{}", state: "queued", priority: 0, attempts: 0, max_attempts: 3, created_at: "1", updated_at: "1", org_id: org, ...more });
    const leased = { state: "leased", lease_owner: "w1", lease_token_sha256: "c".repeat(64), lease_expires_at: "2999-01-01T00:00:00.000Z", lease_epoch: 1 };
    const drove = (id: string) => add("actions", { ts: "2", actor: "service:loki-hub", org_id: org, kind: "goal.drive", target: `${org}-${id}`, result: "ok", detail: JSON.stringify({ assignment_sha256: "a".repeat(64) }) });
    item("waits", {});
    item("runs", leased);
    item("unknown", { held_reason: "nobody knows if it arrived", held_cause: "unknown_act", held_at: "2" });
    item("done", { state: "done", finished_at: "3", dedupe_key: `${key}:${org}` });
    item("goal", { kind: "goal" });
    item("plan", { ...leased, kind: "goal" });
    drove("plan");
    item("drove", leased);
    drove("drove");
    item("op", { dedupe_key: `provider-op:${org}-1`, max_attempts: 1 });
    item("oprun", { ...leased, dedupe_key: `provider-op:${org}-2`, max_attempts: 1, attempts: 1 });
    item("part", { kind: "part", request: '{"origin":"/somewhere/repo"}' });
    // campaigns as createCampaign writes them: the owner's, whatever repositories their items name
    add("campaigns", { id: `c-${org}`, name: `camp-${org}`, spec_sha256: "s", state: "running", items_expected: 1, concurrency: 1, created_at: "1", updated_at: "1", org_id: "hub" });
    item("task", { kind: "task", request: JSON.stringify({ campaign: `c-${org}`, path: "/somewhere/checkout" }) });
    add("queue_operation_keys", { digest: createHash("sha256").update(`${key}:${org}`).digest("hex"), start_receipt: org === "a" ? '["saved request value"]' : null });
    add("grants", { id: `g-${org}`, org_id: org, goal: "goal", actions: "[]", repos: "[]", targets: "[]", until: "2999-01-01T00:00:00.000Z", limit_count: 5, given_by: "ana", given_at: "1" });
    add("knowledge_sources", { tenant: org, id: "s", kind: "code", name: org, location: "/somewhere/checkout", config: '{"shared":["org"],"branch":"main"}', added_at: "1" });
    add("knowledge_items", { tenant: org, id: "r", source_id: "s", kind: "rule", title: `rule of ${org}`, body: "holds", at: "1", check_cmd: "true", state: "current", access_key: "source" });
  }
  sqlite.close();
  openDb(dst).sqlite.close();
  const call = (code: number, ...args: string[]) => {
    const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { env: { HOME: T, PATH: process.env.PATH ?? "", LOKI_CONTROL_DB: src, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" } });
    eq(p.exitCode, code, `${args[0]} ${p.stderr}`);
    return String(p.stdout);
  };
  const read = (path: string) => {
    const db = openReadOnly(path);
    try {
      const all = (q: string) => db.query(q).all() as Record<string, any>[];
      return { items: all("select id,state,held_cause,held_reason why,lease_token_sha256 t from queue_items order by id"), fences: all("select start_receipt r from queue_operation_keys"),
        campaigns: all("select id from campaigns"), grants: all("select id,taken_back_at is not null ended,given_by from grants"),
        sources: all("select tenant,location,config from knowledge_sources"), rules: all("select tenant,state,check_cmd from knowledge_items"),
        found: all("select i.tenant from knowledge_fts f join knowledge_items i on i.n=f.rowid where knowledge_fts match 'holds'"),
        access: all("select 1 from knowledge_snapshots union all select 1 from knowledge_identities") };
    } finally { db.close(); }
  };
  call(0, "backup", file, "--org", "a");
  const data = readFileSync(file, "utf8");
  ok(!data.includes("saved request value") && !data.includes("c".repeat(64)) && !data.includes("/somewhere/"), "no saved value, lease token or local folder in the file");
  ok(call(0, "restore", file, "--org", "a", "--into", dst).includes("Campaigns are not in"), "the restore says what it did not bring");
  const got = read(dst);
  eq(got.items.map((i) => [i.id, i.state, i.held_cause, i.t]), [["a-done", "done", null, null], ["a-drove", "cancelled", null, null], ["a-goal", "queued", null, null],
    ["a-op", "queued", null, null], ["a-oprun", "queued", "unknown_act", null], ["a-part", "cancelled", null, null], ["a-plan", "queued", "unknown_act", null],
    ["a-runs", "queued", "unknown_act", null], ["a-task", "cancelled", null, null], ["a-unknown", "queued", "unknown_act", null], ["a-waits", "queued", null, null]],
    "held or ended, never running, this organisation only");
  const why = (id: string) => String(got.items.find((i) => i.id === id)!.why);
  ok(why("a-goal").includes("cancel it and ask again") && why("a-op").includes("cancel it and ask again"), "advice the Hub accepts");
  ok(why("a-oprun").includes("provider receipt"), "a sent operation waits for its receipt");
  eq([got.fences, got.campaigns, got.grants], [[{ r: null }], [], [{ id: "g-a", ended: 1, given_by: "ana" }]], "fence, campaign and grant");
  eq([got.sources, got.rules, got.found, got.access], [[{ tenant: "a", location: "/dev/null/restored-from-a-copy", config: '{"branch":"main"}' }], [{ tenant: "a", state: "retired", check_cmd: null }], [{ tenant: "a" }], []], "knowledge");
  call(1, "restore", file, "--org", "a", "--into", dst);
  eq(read(dst), got, "the same copy twice adds nothing");
  // every held item can leave the queue of the receiving Hub; a sent provider operation alone waits for its receipt
  const exits = openDb(join(T, "work-new.db")).sqlite;
  try {
    const stuck = actorStore.run({ kind: "owner", label: "owner" }, () => got.items.filter((i) => i.state === "queued").map((i) => i.id as string).filter((id) => {
      if (unhold(exits, id).status === 200 || cancel(exits, id).status === 200) return false;
      const review = closeWithoutReplay(exits, id, {}).body.close_without_replay as Record<string, unknown> | undefined;
      return !review || closeWithoutReplay(exits, id, { ...review, reason: "checked by hand" }).status !== 200;
    }));
    eq(stuck, ["a-oprun"], "only the operation that needs its receipt stays");
  } finally { exits.close(); }
  // a copy made before work was carried
  const older = JSON.parse(data);
  for (const t of ["identities", "queue_items", "queue_operation_keys", "grants", "knowledge_sources", "knowledge_items"]) { delete older.rows[t]; delete older.counts[t]; }
  const bytes = JSON.stringify(older);
  writeFileSync(file, bytes); writeFileSync(`${file}.sha256`, createHash("sha256").update(bytes).digest("hex"));
  openDb(old).sqlite.close();
  const lacking = call(0, "restore", file, "--org", "a", "--into", old);
  ok(/carries no .*queue_items/.test(lacking) && lacking.includes("does not say who was removed"), "an older copy says what it lacks");
});
// Plants: routes/backup.ts fill without the receipt-keys or settings blocks, or taking runner keys of any state; backup.ts checkCopy without checkReceipts
// (or answering 0 when unchecked); orgCopy without the not-carried line, restoreFiles or the .sha256 rewrite; control_exit.ts without the seen/ check.
await fileLeg("leaving: an organisation copy verifies its receipts on a computer with no key, says what it does not carry, restores with a true checksum, and delete sees what is left", async () => {
  const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
  const { signReceipt, kidOf } = await import(join(ROOT, "loki-ts/src/util/receipt_signer.ts"));
  const first = join(T, "leave-first"), second = join(T, "leave-second"), hub = join(first, "hub"), store = join(hub, "src.db");
  mkdirSync(hub, { recursive: true }); mkdirSync(join(second, "hub"), { recursive: true });
  const [own, runner, claimed, revoked, stranger] = [0, 1, 2, 3, 4].map(() => generateKeyPairSync("ed25519"));
  const pem = (k: { privateKey: KeyObject }) => k.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const { sqlite } = openDb(store);
  sqlite.exec("insert into orgs (id,name,created_at) values ('a','a','1'); insert into sources values ('src','1','2'); insert into projects (org_id,id,name,created_at) values ('a','p','p','1'); insert into project_repos (org_id,project_id,repo) values ('a','p','acme/a'); insert into org_switches (org_id,name,state,\"by\",at) values ('a','autostart','off','me','1')");
  for (const run of ["r-own", "r-runner", "r-stranger"]) sqlite.query("insert into runs (org_id,source_id,run_id,origin_repo,started_at,last_seq,partial_usd,measured_sessions,total_sessions,input_tokens,output_tokens,tampered) values ('a','src',?,'acme/a','1',0,0,0,0,0,0,0)").run(run);
  // the owner's trust is kept on the Hub's own rows (org ''), as routes/runners.ts setRunnerKey writes it
  for (const [org, id, key, state] of [["", "m1", runner!, "trusted"], ["a", "m2", claimed!, "claimed"], ["", "m3", revoked!, "revoked"]] as const) sqlite.query("insert into runners (org_id,id,name,kind,key_kid,key_jwk,key_state,first_seen,last_heard_at) values (?,?,?,'machine',?,?,?,'1','1')").run(org, id, id, kidOf(key.publicKey), JSON.stringify(key.publicKey.export({ format: "jwk" })), state);
  sqlite.close();
  const receipt = (run: string, key: { privateKey: KeyObject }) => {
    const dir = join(hub, "seen", "src", run), log = `${JSON.stringify(ev(run, 0))}\n`;
    const body = { schema: "loki.v10.receipt/1", run_id: run, verdict: "VERIFIED", events_sha256: createHash("sha256").update(log).digest("hex"), time: { stages: {} } };
    const hash = computeReceiptHash(body), was = process.env.LOKI_RECEIPT_SIGNING_KEY;
    process.env.LOKI_RECEIPT_SIGNING_KEY = pem(key);
    const verification = signReceipt(run, hash);
    if (was === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY; else process.env.LOKI_RECEIPT_SIGNING_KEY = was;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), log);
    writeFileSync(join(dir, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: hash, verification }));
  };
  const call = (code: number, home: string, db: string, args: string[], more: Record<string, string> = {}) => {
    const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", ...args], { env: { HOME: home, PATH: process.env.PATH ?? "", LOKI_CONTROL_DB: db, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", ...more } });
    const said = `${p.stdout}${p.stderr}`;
    eq(p.exitCode, code, `${args.join(" ")}: ${said}`);
    return said;
  };
  const copy = (name: string) => { const file = join(first, name); return { file, said: call(0, first, store, ["backup", file, "--org", "a"], { LOKI_RECEIPT_SIGNING_KEY: pem(own!) }) }; };
  const newHub = join(second, "hub", "control.db"), check = (code: number, file: string) => call(code, second, newHub, ["backup", file, "--check"]);

  receipt("r-own", own!); receipt("r-runner", runner!);
  const good = copy("good.json");
  const behind = /Not carried in the records of this copy.*/.exec(good.said)?.[0] ?? "";
  ok(behind.includes("org_switches (1)") && behind.includes("runners (1)"), `what is left behind is named: ${good.said}`);
  ok(readFileSync(join(`${good.file}.files`, "settings", "org_switches.json"), "utf8").includes("autostart"), "the settings travel to be read");
  const keys = join(`${good.file}.files`, "receipt-keys");
  eq(readdirSync(keys).sort(), [own!, runner!].map((k) => `${kidOf(k.publicKey)}.pem`).sort(), "this computer's key and the trusted runner's, not a claimed or revoked one");
  ok(readdirSync(keys).every((f) => !readFileSync(join(keys, f), "utf8").includes("PRIVATE")), "public halves only");
  ok(/Receipts: ([1-9]\d*) of \1 verify/.test(check(0, good.file)), "verified on a computer with no key");

  receipt("r-stranger", stranger!);
  ok(/Not verified:[\s\S]*r-stranger[\s\S]*UNCHECKED/.test(check(3, copy("unknown-signer.json").file)), "a signer the copy has no key for is not shown as good");
  rmSync(join(hub, "seen", "src", "r-stranger"), { recursive: true });
  const mine = join(hub, "seen", "src", "r-own", "receipt.json"), sound = readFileSync(mine, "utf8");
  writeFileSync(mine, sound.replace('"verdict":"VERIFIED"', '"verdict":"BLOCKED"'));
  ok(/r-own.*receipt_sha256 mismatch/.test(check(1, copy("tampered.json").file)), "an edited receipt, faithfully copied, is found");
  writeFileSync(mine, sound);

  openDb(newHub).sqlite.close();
  const into = join(second, "hub", "incoming.db"); openDb(into).sqlite.close();
  call(0, second, newHub, ["restore", good.file, "--org", "a", "--into", into]);
  eq(readFileSync(`${into}.sha256`, "utf8").trim(), createHash("sha256").update(readFileSync(into)).digest("hex"), "the restored copy has the checksum restore asks for");
  eq(readFileSync(join(second, "hub", "seen", "src", "r-own", "receipt.json"), "utf8"), sound, "the files are put back beside the new Hub");

  const left = () => {
    const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "leave", "delete", "--db", store, "--json"], { env: { HOME: first, PATH: process.env.PATH ?? "", LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true" } });
    return (JSON.parse(String(p.stdout)) as { checks: { what: string; state: string }[] }).checks.find((c) => /pictures and proof pages/.test(c.what))?.state;
  };
  for (const t of ["", "-wal", "-shm"]) rmSync(store + t, { force: true });
  eq(left(), "not done", "the store is gone and seen/ is not");
  rmSync(join(hub, "seen"), { recursive: true });
  eq(left(), "done", "nothing kept beside the store");
});
const connections = async (store: string): Promise<void> => {
  const lib = await import(join(CP, "db/tool_tokens.ts")), db = openDb(store).sqlite;
  const refused = (f: () => unknown): string => { try { f(); return ""; } catch (e) { return (e as Error).message; } };
  try {
    const sealed = lib.sealFor("acme", "n", "s3cret-value");
    eq(lib.openFor("acme", "n", sealed), "s3cret-value", "seal then open");
    for (const [org, name] of [["beta", "n"], ["acme", "other"]] as const) { const said = refused(() => lib.openFor(org, name, sealed)); ok(said && !said.includes("s3cret"), `${org}/${name} opened it, or the refusal names the value`); }
    eq(lib.readToken(db, "acme", "s1"), null, "none yet");
    ok(lib.writeToken(db, "acme", "s1", { access: "a" }, null), "first write");
    eq(lib.readToken(db, "acme", "s1"), { doc: { access: "a" }, version: 0, expiresAt: null }, "read");
    eq([lib.writeToken(db, "acme", "s1", { access: "b" }, null, 0), lib.writeToken(db, "acme", "s1", { access: "c" }, null, 0)], [true, false], "an old version answers false");
    eq(lib.readToken(db, "acme", "s1"), { doc: { access: "b" }, version: 1, expiresAt: null }, "the first write stands");
    eq(lib.readToken(db, "beta", "s1"), null, "another organisation reads nothing");
    db.query("update tool_tokens set org_id = 'beta' where org_id = 'acme'").run();
    ok(refused(() => lib.readToken(db, "beta", "s1")).includes("cannot be opened"), "a row moved to another organisation is reported as one that cannot be opened, not as none");
    lib.dropToken(db, "beta", "s1"); eq(db.query("select sealed from tool_tokens").get(), { sealed: "" }, "dropped");
    ok(lib.writeToken(db, "acme", "s2", { access: "a" }, null), "connected"); lib.dropToken(db, "acme", "s2"); lib.writeToken(db, "acme", "s2", { access: "new" }, null);
    eq(lib.writeToken(db, "acme", "s2", { access: "old" }, null, 0), false, "a refresh of the dropped token does not replace the new one");
    const s = { state: "st-1", org: "acme", serverId: "s1", by: "ana", doc: { verifier: "v" } };
    lib.keepSignIn(db, s);
    eq(lib.takeSignIn(db, "st-1"), { org: "acme", serverId: "s1", by: "ana", doc: { verifier: "v" } }, "taken");
    eq(lib.takeSignIn(db, "st-1"), null, "only once");
    lib.keepSignIn(db, { ...s, state: "st-2" }); db.query("update tool_sign_ins set at = ?").run(new Date(Date.now() - 3_600_000).toISOString());
    eq(lib.takeSignIn(db, "st-2"), null, "too old");
  } finally { db.close(); }
};
// Plants: app.ts /health reporting the address as given, or controlDb returning it: the same Postgres database spelled with a password reads as another.
const recognised = async (store: string, spelled: string, other: string): Promise<void> => {
  const { controlDb, hubIsOurs } = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
  const app = createApp({ dbPath: store, loopbackOnly: false, token: TOKEN, repoDir: T });
  try {
    const h = await (await app.app.request("http://hub/health", { headers: J })).json() as { db?: string };
    const ours = (at: string) => hubIsOurs({ h, rec: null, port: 1 }, controlDb({ HOME: T, LOKI_CONTROL_DB: at }), { logged: [], throwaway: false });
    eq([ours(spelled), ours(other)], [true, false], `the store ${h.db}`);
    ok(!String(h.db).includes("pgsecret"), "no password in the name");
  } finally { app.close(); }
};
await fileLeg("a Hub is recognised by the store it is on, and one on another store is not", () => recognised(join(T, "seen.db"), `${T}/./seen.db`, join(T, "unseen.db")));
await leg("a Hub on Postgres is recognised however its address is spelled, and one on another database is not", () => { const url = database(); return recognised(url, url.replace("postgres://loki@", "postgresql://loki:pgsecret@"), `${url}_other`); });
await fileLeg("connections to outside tools: a token opens only for its organisation and name, a stale version writes nothing, a sign-in is taken once", () => connections(join(T, "connect.db")));
await leg("connections to outside tools on Postgres: the same", () => connections(database()));
// A company's own numbers (routes/montrics.ts): send, read and remove are the same on a file and on Postgres.
const numbers = async (store: string, name: string) => {
  const a = createApp({ dbPath: store, token: "owner-token", answerDir: join(T, name) });
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: "Bearer owner-token", ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    return { status: r.status, body: await r.json() };
  };
  const rows = async (): Promise<number[]> => ((await call("GET", "/v1/montrics")).body.company?.rows ?? []).map((r: { value: number }) => r.value);
  const put = await call("PUT", "/v1/montrics/business", { source: "crm", numbers: [{ goal: "g-1", metric: "signups", value: 7, measured_at: "2026-01-01" }] });
  const read = await rows();
  const gone = await call("DELETE", "/v1/montrics/business", { goal: "g-1", metric: "signups", source: "crm" });
  eq([put.status, read, gone.status, await rows()], [200, [7], 200, []], "send, read, remove");
};
await fileLeg("a company's numbers are sent, read and removed", () => numbers(join(T, "numbers.db"), "answers-numbers"));
await leg("a company's numbers on Postgres: the same", () => numbers(database(), "answers-numbers-pg"));
// What a failover to a copy that was behind leaves: the newest audit rows gone and their numbers given again.
const goBack = (url: string, to: number): void => {
  const admin = new PgDatabase(url);
  try { admin.query("delete from actions where id > ?").run(to); admin.exec(`select setval(pg_get_serial_sequence('actions', 'id'), ${to + 1}, false)`); } finally { admin.close(); }
};
const newest = (h: { query: (q: string) => { get: () => unknown } }) => Number((h.query("select coalesce(max(id), 0) m from actions").get() as { m: number }).m);
await leg("a database that goes back under a running Hub gives one stop and halt: lifting clears both, a person's halt stays, and a detection rolled back is made again", async () => {
  const { openStops, liftStop } = await import(join(CP, "server/stopper.ts"));
  const { queueSettings, setQueueSettings } = await import(join(CP, "server/routes/queue.ts"));
  const { recordAction } = await import(join(CP, "server/audit.ts"));
  for (const person of [false, true]) {
    const url = database(), { sqlite } = openDb(url), other = openDb(url).sqlite;
    try {
      const write = (h = sqlite) => h.transaction(() => recordAction(h, { kind: "suite.write", target: null, result: "ok" }))();
      const state = () => [openStops(sqlite).map((s: { by: string }) => s.by), queueSettings(sqlite).halted];
      if (person) eq(setQueueSettings(sqlite, { halt: true, reason: "a person" }).status, 200, "halt");
      write(); const to = newest(sqlite); write(); write(); for (let i = 0; i < 8; i++) write(other); // the other Hub has read further, so it sees the loss too
      goBack(url, to);
      try { sqlite.transaction(() => { throw new Error("no"); })(); } catch { /* the detection is undone with it */ }
      eq(state(), [[], person], "nothing kept from a transaction that threw");
      sqlite.transaction(() => { try { sqlite.query("select nope").get(); } catch { /* caught: the commit undoes everything */ } })();
      eq(state(), [[], person], "nothing kept from a transaction with a failed statement");
      write(); write(); write(other);
      eq(state(), [["service:hub"], true], "one stop and halt, from either Hub");
      const again = newest(sqlite); write(); goBack(url, again); write();
      eq(openStops(sqlite).length, 2, "going back again while the stop is open is recorded too");
      for (const s of openStops(sqlite).reverse()) liftStop(sqlite, s.id, "ana"); // the older first
      write();
      eq(state(), [[], person], person ? "the person's halt stays" : "lifting clears it");
    } finally { sqlite.close(); other.close(); }
  }
});
await leg("removing audit rows is not a database that went back: an organisation deleted, old records pruned, a queue sweep, a second Hub writing at the same moment, a copy into an empty database", async () => {
  const ten = await import(join(CP, "db/tenancy.ts"));
  const { applyRetention, setRetention } = await import(join(CP, "db/prune.ts"));
  const { openStops } = await import(join(CP, "server/stopper.ts"));
  const { recordAction } = await import(join(CP, "server/audit.ts"));
  const url = database(), a = openDb(url), b = openDb(url), file = join(T, "behind.db");
  try {
    const rows = (org: string) => a.sqlite.transaction(() => { for (let i = 0; i < 3; i++) recordAction(a.sqlite, { ts: "2020-01-01T00:00:00.000Z", actor: "ana", kind: "suite.write", target: null, result: "ok", org }); })();
    const both = (w: string) => { b.sqlite.transaction(() => {})(); a.sqlite.transaction(() => {})(); eq(openStops(a.sqlite), [], w); };
    ensureOwnerTenant(a.db, "ana"); ten.createOrg(a.db, { id: "gone" }); ten.createOrg(a.db, { id: "old" });
    eq(setRetention(a.sqlite, "old", { audit: 1 }, "ana"), null, "retention");
    rows("gone"); b.sqlite.transaction(() => {})();
    eq(ten.deleteOrg(a.db, { org: "gone", confirm: "gone", by: "ana", env: { HOME: T } }).deleted, true, "deleted");
    both("after an organisation is deleted");
    rows("old"); b.sqlite.transaction(() => {})();
    eq(applyRetention(a.sqlite).map((p: { removed: { actions?: number } }) => p.removed.actions), [3], "pruned");
    both("after retention");
    // a queue sweep: an expired lease goes back to queued at the next lease
    const hub = createApp({ dbPath: url, token: TOKEN, repoDir: T, loopbackOnly: true, queue: true }), post = async (path: string, body: unknown) => (await hub.app.request(`http://127.0.0.1${path}`, { method: "POST", headers: { ...J, host: "127.0.0.1" }, body: JSON.stringify(body) }, { requestIP: () => ({ address: "127.0.0.1" }) })).json() as Promise<any>;
    try {
      await post("/v1/queue/items", { kind: "start", ref: "acme/api#1", repo: "acme/api" });
      const put = await post("/v1/queue/items", { kind: "start", ref: "acme/api#2", repo: "acme/api" }), first = await post("/v1/queue/lease", { owner: "w1" }), held = first.item;
      ok(held, `nothing leased: ${JSON.stringify([put, first])}`);
      a.sqlite.query("update queue_items set lease_expires_at = ? where id = ?").run("2020-01-01T00:00:00.000Z", held.id);
      eq((await post("/v1/queue/lease", { owner: "w2" })).item?.id, held.id, "swept and leased again");
      eq(Number((a.sqlite.query("select count(*) n from actions where kind = 'queue.expire'").get() as { n: number }).n), 1, "the sweep ran");
      both("after a queue sweep");
    } finally { hub.close(); }
    // a second Hub in its own process, writing at the same moment
    const code = `const { openDb } = await import(process.argv[1]); const { recordAction } = await import(process.argv[2]); const { sqlite } = openDb(process.argv[3]); console.log("up"); for (let i = 0; i < 200; i++) sqlite.transaction(() => recordAction(sqlite, { kind: "suite.write", target: null, result: "ok" }))(); sqlite.close();`;
    const child = Bun.spawn(["bun", "-e", code, join(CP, "db/migrate.ts"), join(CP, "server/audit.ts"), url], { env: { PATH: process.env.PATH ?? "", HOME: T }, stdout: "pipe", stderr: "pipe" });
    const up = child.stdout.getReader(); await up.read();
    for (let i = 0; i < 200; i++) a.sqlite.transaction(() => recordAction(a.sqlite, { kind: "suite.write", target: null, result: "ok" }))();
    eq([await child.exited, await new Response(child.stderr).text()], [0, ""], "the second writer");
    both("after a second Hub wrote at the same moment");
    openDb(file).sqlite.close();
    const from = openReadOnly(file), empty = openDb(database()).sqlite;
    try { copyStore(from, empty); empty.transaction(() => {})(); eq(openStops(empty), [], "after a copy"); } finally { from.close(); empty.close(); }
  } finally { a.sqlite.close(); b.sqlite.close(); }
});
for (const l of out) console.log(l);
if (process.env.LOKI_TEST_PG) console.log("PG_FIXTURE_COMPLETE");
process.exit(0);
