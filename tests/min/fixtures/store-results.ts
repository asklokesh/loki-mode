import "./home-guard.ts";
// Driver for the store, the commands and the figures of the three pieces of work kept by migration 0067. Every leg fails when the guard it names is taken out.
//   S1 SQLite, S2 Postgres (only with LOKI_TEST_PG, else SKIP): a store made up to 0063, one that also has 0064, and one that also has 0066
//      open with their old rows unchanged, owner and review_by null, expires_on set only for a fact already noted as expired, the four tables present,
//      and a second open changes nothing
//   N1 a store without the new tables still answers "not available" (server/drift_facts.ts, server/routes/targets.ts)
//   F1 no sample is "not known"; a server without upper_95 draws the counts alone
//   F2 "improved" is never said while a list of missing, shrunk or unknown checks has a row, and each row (missing work first) is drawn
//   C1 compare-fixes with no container refuses and runs no candidate code, on the host or anywhere
// Prints "PASS <leg>", "FAIL <leg>: <why>" or "SKIP <leg>: <why>". No outside network.
// Usage: HOME=<throwaway> bun store-results.ts <repo root> <tmp>
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, TMP = process.argv[3]!;
const cp = (p: string): string => join(ROOT, "packages/control-plane/src", p);
const ui = join(ROOT, "packages/control-plane/ui");
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|LOKI_VPR|_LOKI)/.test(k)) delete process.env[k];
process.env.LOKI_CONTROL = "0";

let bad = 0;
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try { await f(); console.log(`PASS ${name}`); } catch (e) { bad++; console.log(`FAIL ${name}: ${(e as Error).message.slice(0, 600)}`); }
};
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const same = (a: unknown, b: unknown, w: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${w}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);

const { openDb, hasTable } = await import(cp("db/migrate.ts"));
const schema = await import(cp("db/schema.ts"));

// ---- the stores an older version left behind ----
const folder = join(ROOT, "packages/control-plane/drizzle");
type Migration = { tag: string; when: number; sql: string };
const entries: Migration[] = (JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] }).entries
  .map((e) => ({ ...e, sql: readFileSync(join(folder, `${e.tag}.sql`), "utf8") }));
const upTo63 = entries.filter((e) => Number(e.tag.slice(0, 4)) <= 63);
const added = entries.find((e) => e.tag === "0067_store_results");
const m64 = entries.find((e) => e.tag === "0064_tool_effects")!, m66 = entries.find((e) => e.tag === "0066_knowledge_terms")!;

const NEW_TABLES = ["hole_packages", "cost_limits", "tool_results", "tool_status_reads"];
const VARIANTS: { name: string; applied: () => Migration[] }[] = [
  { name: "made up to 0063", applied: () => upTo63 },
  { name: "made up to 0064", applied: () => [...upTo63, m64] },
  { name: "made up to 0066", applied: () => [...upTo63, m64, m66] },
];

const INSERT_ITEM = "insert into knowledge_items (tenant, id, source_id, kind, title, body, url, at, state, access_key) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
function plant(sqlite: any, applied: Migration[]): { items: Record<string, unknown>[]; result: unknown } {
  sqlite.query(INSERT_ITEM).run("", "k1", "s1", "fact", "Deploys", "Deploys go out on Tuesdays.", null, "2026-10-01T00:00:00Z", "current", "all");
  sqlite.query(INSERT_ITEM).run("org-2", "k2", "s2", "fact", "Owners", "The ledger has two owners.", "https://example.invalid/2", "2026-11-01T00:00:00Z", "stale", "all");
  sqlite.query("update knowledge_items set state_note = ? where id = ?").run("expired on 2026-01-02", "k2");
  const had = applied.some((e) => e === m64);
  if (had) sqlite.query("insert into tool_results (call_id, org_id, text, at) values (?, ?, ?, ?)").run("c1", "o", "done", "2026-12-01T00:00:00Z");
  return { items: sqlite.query("select * from knowledge_items order by id").all(), result: had ? sqlite.query("select * from tool_results").all() : null };
}

/** Opens the older store with this version, twice, and holds it to what was planted. */
function upgraded(url: string, before: ReturnType<typeof plant>, shape: (sqlite: any) => unknown): void {
  const first = openDb(url);
  const q = (sql: string): any[] => first.sqlite.query(sql).all() as any[];
  for (const t of NEW_TABLES) ok(hasTable(first.sqlite, t), `no table ${t}`);
  const items = q("select * from knowledge_items order by id");
  same(items.length, before.items.length, "the old rows are all there");
  items.forEach((row, i) => {
    for (const k of ["owner", "review_by"]) ok(k in row && row[k] === null, `${row.id}: ${k} is ${JSON.stringify(row[k])}, not null`);
    same(row.expires_on, row.id === "k2" ? "2026-01-02" : null, `${row.id}: its last day`);
    const kept = Object.keys(before.items[i]!).filter((k) => k !== "expires_on");
    same(kept.map((k) => row[k]), kept.map((k) => before.items[i]![k]), `${row.id} changed`);
  });
  if (before.result) same(q("select * from tool_results"), before.result, "a kept tool answer changed");
  // the tables of db/schema.ts are the ones the migration made
  const db = first.db, at = "2026-12-31T00:00:00Z";
  const trips: [unknown, Record<string, unknown>][] = [
    [schema.holePackages, { orgId: "o", repo: "r", ecosystem: "npm", name: "left-pad", version: "1.0.0", file: "package-lock.json", firstSeen: at, scanId: "scan" }],
    [schema.costLimits, { orgId: "o", usd: 2.5, by: "ann", at }],
    [schema.toolResults, { callId: "c2", orgId: "o", text: "ok", at }],
    [schema.toolStatusReads, { serverId: "s", tool: "send", statusTool: "read", by: "ann", at }],
  ];
  for (const [table, row] of trips) {
    db.insert(table as any).values(row as any).run();
    ok((db.select().from(table as any).all() as any[]).some((r) => Object.entries(row).every(([k, v]) => r[k] === v)), `a row written through schema.ts does not read back: ${JSON.stringify(row)}`);
  }
  const made = shape(first.sqlite);
  first.sqlite.close();
  const second = openDb(url);
  try {
    same(shape(second.sqlite), made, "a second open changed the store");
    same(second.sqlite.query("select * from knowledge_items order by id").all(), items, "a second open changed the rows");
  } finally { second.sqlite.close(); }
}

// a migration older than one a store has already run is skipped there
await leg("S0: each entry of the journal from 0067 on is newer than every entry before it", () => ok(!!added && entries.every((e, i) => entries.indexOf(added) > i || entries.slice(0, i).every((b) => b.when < e.when)) && upTo63.length > 60, "no 0067 entry, or it or a later one is older than one before it"));

for (const [i, v] of VARIANTS.entries()) await leg(`S1: SQLite, ${v.name}`, () => {
  ok(added, "no 0067 migration");
  const path = join(TMP, `older-${i}.db`), old = new Database(path, { create: true }), applied = v.applied();
  // as db/migrate.ts migrateFile writes it: one statement per part, the hash and the journal time
  old.exec("CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  for (const e of applied) {
    for (const s of e.sql.split("--> statement-breakpoint")) old.prepare(s).run();
    old.query("insert into __drizzle_migrations (hash, created_at) values (?, ?)").run(createHash("sha256").update(e.sql).digest("hex"), e.when);
  }
  const before = plant(old, applied);
  old.close();
  upgraded(path, before, (s) => [s.query("select type, name, sql from sqlite_master order by type, name").all(), s.query("select hash, created_at from __drizzle_migrations order by created_at").all()]);
});

const server = process.env.LOKI_TEST_PG;
if (!server) console.log("SKIP S2: Postgres: LOKI_TEST_PG is not set");
else {
  const { PgDatabase } = await import(cp("db/pg.ts"));
  for (const v of VARIANTS) await leg(`S2: Postgres, ${v.name}`, () => {
    ok(added, "no 0067 migration");
    const name = `t_${randomBytes(10).toString("hex")}`, admin = new PgDatabase(`${server}/postgres`);
    try { admin.exec(`create database ${name}`); } finally { admin.close(); }
    const url = `${server}/${name}`, old = new PgDatabase(url), applied = v.applied();
    let before: ReturnType<typeof plant>;
    try { old.migrate(applied); before = plant(old, applied); } finally { old.close(); }
    upgraded(url, before, (s) => [
      s.query("select table_name, column_name, data_type, is_nullable from information_schema.columns where table_schema = current_schema() order by table_name, column_name").all(),
      s.query("select hash, created_at from __drizzle_migrations order by created_at").all(),
    ]);
  });
}

// ---- a store without the tables ----
await leg("N1: without the tables the package list, the drift answer and the cost limit say not available", async () => {
  const { hasTable: there, keepPackages, versionDrift } = await import(cp("server/drift_facts.ts"));
  const empty = new Database(":memory:");
  ok(!there(empty, "hole_packages") && !there(empty, "cost_limits"), "a missing table is read as there");
  same(keepPackages(empty, "o", "r", [], [], "scan", "2026-12-31T00:00:00Z"), false, "a list was kept without a table");
  const d = versionDrift(empty, undefined, [{ org: "o", repo: "acme/api", scanId: "scan" }], Date.now());
  ok(d.known === false && String(d.why).startsWith("Not available") && d.rows.length === 0, JSON.stringify(d));
  same(d.repos_without_list, ["acme/api"], "the repository is not named");

  const { createApp } = await import(cp("server/app.ts"));
  const dir = join(TMP, "no-tables"), token = "synthetic-owner";
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  const h = createApp({ dbPath: join(dir, "control.db"), answerDir: join(dir, "answers"), repoDir: dir, loopbackOnly: true, token });
  h.db.$client.exec("drop table cost_limits");
  const call = async (method: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const r = await h.app.fetch(new Request("http://127.0.0.1/v1/montrics/cost-limit", { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    return { status: r.status, json: await r.json() };
  };
  const got = await call("GET");
  ok(got.status === 200 && got.json.available === false && got.json.limit_usd === null && got.json.can.set === false && /not available/.test(got.json.say), JSON.stringify(got));
  for (const [method, body] of [["PUT", { usd: 5 }], ["DELETE", undefined]] as const) {
    const r = await call(method, body);
    ok(r.status === 503 && r.json.code === "not_available", `${method}: ${JSON.stringify(r)}`);
  }
});

// ---- the figures ----
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const { Outside } = await import(join(ui, "src/components/Montrics.tsx"));
const run = (id: string) => ({ source: "s", run: id, title: `run ${id}`, label: "VERIFIED" });
const rule = (name: string) => ({ name, rule: "a rule." });
const draw = (decisions: Record<string, unknown>, compare: Record<string, unknown> = {}): string => {
  const page = {
    outside: { holds: [], verified_taken_back: [], definitions: { wrong_holds: rule("Held wrongly"), right_holds: rule("Held rightly"), flipped: rule("Flipped"), wrong_approvals: rule("Wrong approvals"), wrong_holds_of_correct: rule("Wrong holds") }, decisions },
    compare: { versions: ["1.0", "2.0"], a: "1.0", b: "2.0", flipped: [], both: 3, ...compare },
  };
  return renderToStaticMarkup(createElement(Outside as never, { page, onFilter: () => undefined } as never)).replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([,.:])/g, "$1").trim();
};
const none = { n: 0, of: 0, upper_95: null };

await leg("F1: no sample reads not known, and a server without upper_95 draws the counts alone", () => {
  const empty = draw({ wrong_approvals: none, wrong_holds: { n: 0, of: 0 }, undecided: 0 });
  ok(empty.includes("Wrong approvals: not known, no sample") && empty.includes("Wrong holds: not known, no sample"), empty);
  ok(!empty.includes("0 of 0") && !empty.includes("%"), `no sample is drawn as a number: ${empty}`);
  const counts = draw({ wrong_approvals: { n: 1, of: 4 }, wrong_holds: { n: 0, of: 7, upper_95: null }, undecided: 2 });
  ok(counts.includes("Wrong approvals: 1 of 4") && counts.includes("Wrong holds: 0 of 7") && !/%|bound|NaN|undefined/.test(counts), counts);
  const bound = draw({ wrong_approvals: { n: 1, of: 4, upper_95: 0.5 }, wrong_holds: none, undecided: 0 });
  ok(bound.includes("1 of 4, at most 50.0% (one-sided 95% bound)"), bound);
});

await leg("F2: missing work, shrunk and unknown check lists are drawn, and improved is not said while one has a row", () => {
  const d = { wrong_approvals: none, wrong_holds: none, undecided: 0 };
  const pair = (title: string) => ({ title, a: run(`${title}-a`), b: run(`${title}-b`) });
  const said = /2\.0 improved on/;
  const clean = draw(d, { improved: true, missing: [], shrunk: [], checks_unknown: [] });
  ok(said.test(clean), `with nothing listed the server's improved is said: ${clean}`);
  const rows: [string, Record<string, unknown>, string][] = [
    ["missing", { missing: [{ title: "fix the cart", lacks: "b", run: run("m1") }] }, "fix the cart: no finished run of 2.0"],
    ["shrunk", { shrunk: [{ ...pair("fix the tax"), lost: ["unit tests", "lint"] }] }, "did not run unit tests, lint"],
    ["checks_unknown", { checks_unknown: [pair("fix the search")] }, "fix the search: check list not recorded"],
  ];
  for (const [name, list, line] of rows) {
    const t = draw(d, { improved: true, ...list });
    ok(t.includes(line), `${name} is not listed: ${t}`);
    ok(!said.test(t) && t.includes("Not shown as improved"), `improved is said beside a ${name} row: ${t}`);
  }
  ok(!/improved/i.test(draw(d)), "a server that judges nothing gets no sentence");
});

// ---- compare-fixes with no container ----
await leg("C1: with no container compare-fixes refuses, and no candidate code runs", async () => {
  const { runCompareFixes } = await import(join(ROOT, "loki-ts/src/features/compare_fixes.ts"));
  const dir = join(TMP, "compare"), marker = join(dir, "ran-on-host"), out = join(dir, "out");
  mkdirSync(dir, { recursive: true });
  const patches = ["two", "three"].map((to) => {
    const file = join(dir, `${to}.patch`);
    writeFileSync(file, `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+${to}\n`);
    return file;
  });
  const argv = ["--repo", "acme/api", "--base", "a".repeat(40), "--check", `touch '${marker}'`, "--patch", patches[0]!, "--patch", patches[1]!, "--out", out];
  // only the checkout is stood in (it would fetch); the image and the sandbox are the real ones, with a docker that is not there
  const checkout = (_ref: unknown, _meta: unknown, work: string) => {
    const baseDir = join(work, "base");
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, "a.txt"), "one\n");
    return { baseDir, headDir: baseDir, changed: [], renames: [], merge: { state: "same" } };
  };
  const env = { ...process.env, LOKI_VPR_DOCKER: join(dir, "no-docker-here") };
  let entered = 0, said = "";
  const code = await runCompareFixes(argv, { checkout: checkout as never, sandbox: () => { entered++; return { status: "BLOCKED", exit_code: null, detail: "stand-in" }; } }, env, () => undefined, (s: string) => { said += s; });
  ok(code === 2 && /nothing was run/.test(said) && /docker not found/.test(said), `${code}: ${said}`);
  ok(entered === 0 && !existsSync(out), `the sandbox was entered ${entered} times, or a comparison was written`);
  // and were the image check passed by, the real sandbox blocks: every check is unknown, and none falls back to the host
  await runCompareFixes(argv, { checkout: checkout as never, ensure: () => ({ ok: true }) }, env, () => undefined, () => undefined);
  ok(!existsSync(marker), "candidate checks ran on the host");
  const report = JSON.parse(readFileSync(join(out, "compare.json"), "utf8")) as { base_results: { outcome: string }[]; candidates: { results: { outcome: string }[] }[] };
  const reads = [...report.base_results, ...report.candidates.flatMap((c) => c.results)];
  ok(reads.length === 3 && reads.every((r) => r.outcome === "unknown"), `a check with no container has a result: ${JSON.stringify(reads)}`);
});

process.exit(bad ? 1 : 0);
