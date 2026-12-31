import "./home-guard.ts";
// A change across several repositories, deployed in its order and taken back in reverse (loki-ts/src/ship/program_deploy.ts, `loki deploy program`,
// `loki deploy yes --via`). Every leg runs on rehearsal targets: a stand-in pass, nothing leaves this machine. Hermetic: throwaway HOME and repositories,
// loopback servers for the live app. Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: tests/min/fixtures/ship.ts has one owner and six lanes write legs at once.
// Usage: HOME=<tmp>/home bun ship-program.ts <repo root> <tmp dir> [--drain-only | --incident-rehearsal]
// --incident-rehearsal runs one story: P51's payment bench with only the interrupted sandbox payment, then a Hub, a stand-in on-call receiver and a
// customer report on that one incident, and prints "MEASURE <name> <value>" rows. `bash tests/min/delivery.sh --incident-rehearsal` is the one command.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign as signReport } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { missingPostgres, withPostgres } from "./pg-cluster.ts";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const HOME = process.env["HOME"]!;
if (!HOME.startsWith(T)) {
  console.log(`FAIL home guard: ${HOME} is not under ${T}`);
  process.exit(1);
}
process.env["LOKI_JUDGE"] = "off";
process.env["LOKI_DEPLOY_HEALTH_ATTEMPTS"] = "1";
process.env["LOKI_DEPLOY_HEALTH_INTERVAL"] = "0";
process.env["LOKI_GOAL_ID"] = "goal-order-1";
delete process.env["LOKI_E10_STAGE"];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const envs = await import(src("ship/environments.ts"));
const ledger = await import(src("ship/ledger.ts"));
const { deployProgram, rollBackProgram, readProgramBuilds, monitorProgram } = await import(src("ship/program_deploy.ts"));
const { runDeployCli } = await import(src("ship/cli.ts"));
const { sealProgramComposite } = await import(src("util/composite_seal.ts"));
const { findBrowser } = await import(src("util/own_browser.ts"));

const REHEARSAL = process.argv[4] === "--incident-rehearsal";
const share = REHEARSAL ? null : /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env["SHIP_PART"] ?? ""); // as ship.ts: every k-th leg from the p-th, each one named
let listed = 0;
const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  if (REHEARSAL && !name.startsWith("P51 ")) return;
  const last = lines.at(-1); // the previous leg's result, read before this part's own markers cover it
  if (share) {
    lines.push(`LEG_LISTED ${name}`);
    if (listed++ % Number(share[2]) !== Number(share[1]) - 1) return;
    lines.push(`LEG_RAN ${name}`);
  }
  process.stderr.write(`LEG ${new Date().toISOString().slice(11,19)} ${last?.slice(0,300) ?? ""} || ${name}\n`);
  try {
    await f();
    lines.push(`PASS ${name}`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.split("\n").slice(0, 3).join(" / ").slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const said = async (f: () => Promise<number>): Promise<{ code: number; out: string; err: string }> => {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  let out = "";
  let err = "";
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  try {
    return { code: await f(), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
};

await leg("SQLite reversal readback compares the original physical database and exact storage classes", async () => {
  const { rehearsalDatabase: db } = await import(src("ship/providers.ts"));
  const { applyMigrations, readReversalPreimage, reverseData } = await import(src("ship/migrations.ts"));
  const { renameSync } = await import("node:fs");
  const recordDir = join(realpathSync(T), "read-only-reversal");
  mkdirSync(recordDir, { mode: 0o700 });
  const p = { recordDir, target: { name: "orders", provider: "rehearsal", database: { provider: "rehearsal" } },
    environment: "preview", secrets: {} };
  const { id } = await db.create(p);
  const file = join(recordDir, "rehearsal", id + ".sqlite");
  await db.run(p, id, "CREATE TABLE orders (id INTEGER, label, bytes, optional); INSERT INTO orders VALUES (9007199254740992, 'a', x'61', NULL)");
  const step = await applyMigrations(db, p, id, [{ name: "extra", up: "CREATE TABLE extra (id INTEGER)", down: "DROP TABLE extra" }]);
  yes(step.applied && step.proof.reversal_preimage, "retain one exact pre-write witness");
  eq(readReversalPreimage(db, p, step), null, "the forward state is not its preimage");
  yes((await reverseData(db, p, step)).ok, "ordinary reversal restores the original data");
  eq(readReversalPreimage(db, p, step), step.proof.reversal_preimage, "same file and exact original data");
  eq(readReversalPreimage(db, p, { ...step, proof: { ...step.proof, reversal_preimage: undefined } }), null, "legacy record has no exact identity");
  await db.run(p, id, "UPDATE orders SET id=9007199254740993");
  eq(readReversalPreimage(db, p, step), null, "large integer drift");
  await db.run(p, id, "UPDATE orders SET id=9007199254740992, label=x'61', optional=''");
  eq(readReversalPreimage(db, p, step), null, "text, blob and null remain distinct");
  await db.run(p, id, "UPDATE orders SET label='a', optional=NULL; CREATE VIEW order_view AS SELECT id FROM orders");
  eq(readReversalPreimage(db, p, step), null, "same rows with a different catalog");
  await db.run(p, id, "DROP VIEW order_view");
  eq(readReversalPreimage(db, p, step), step.proof.reversal_preimage, "reopen current SQLite proof");
  renameSync(file, file + ".original");
  writeFileSync(file, readFileSync(file + ".original"), { mode: 0o600 });
  eq(readReversalPreimage(db, p, step), null, "identical replacement file is a different database");
  eq(db.reversalState(p, "../../missing"), null, "unknown or foreign database ID is unavailable");
});

await leg("schema retirement requires every sealed partition and a successful previous reader on reversal", async () => {
  const { rehearsalDatabase: db, retirementFence, digest } = await import(src("ship/providers.ts"));
  const { applyMigrations, reverseData, drainReadiness } = await import(src("ship/migrations.ts"));
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const root = join(T, "drain-" + process.pid);
  mkdirSync(join(root, ".loki"), { recursive: true });
  const drain = { schema: "v1", compatible_schemas: ["v2"], partitions: ["west", "east"], table: "orders", column: "legacy" };
  const policy = (d: unknown, provider = "rehearsal") => {
    const target = { name: "drain", provider, environments: ["preview"], database: { provider, drain: d } };
    writeFileSync(join(root, ".loki/policies.json"), JSON.stringify({ production: { targets: [target] } }));
    return productionPolicy(root).targets[0];
  };
  for (const bad of [{ ...drain, partitions: [] }, { ...drain, partitions: ["east", "east"] }, { ...drain, column: "legacy; select" }, null]) {
    let refused = false;
    try { policy(bad); } catch { refused = true; }
    yes(refused, "invalid drain policy accepted");
  }
  let live = false;
  try { policy(drain, "postgres"); } catch { live = true; }
  yes(live, "live queue lacks an adapter");
  const { targetCurrent, migrationReady } = await import(src("ship/database.ts"));
  const target = policy(drain);
  const place = { recordDir: root, target, environment: "preview", secrets: {}, targetCurrent: targetCurrent(root, target) };
  const { databaseConformance } = await import(src("ship/adapters/conformance.ts"));
  eq(await databaseConformance(db, place), [], "provider conformance");
  const { id } = await db.create(place);
  const run = (sql: string) => db.run(place, id, sql);
  await run("create table orders (id integer, backup text, legacy text); insert into orders values (1, 'old', 'old');" +
    "create table loki_queue_partitions (partition text, generation integer, schema_version text, sealed integer);" +
    "create table loki_queue_jobs (partition text, schema_version text, state text, due integer);" +
    "insert into loki_queue_partitions values ('east',1,'v1',1), ('west',3,'v1',1)");
  const migrations = [{ name: "retire", up: "alter table orders drop column legacy",
    down: "alter table orders add column legacy text; update orders set legacy = backup" }];
  const before = (await db.facts(place, id)).orders;
  const held = async (why: string, provider = db, p = place) => {
    const step = await applyMigrations(provider, p, id, migrations);
    yes(!step.applied, why);
    eq((await db.facts(place, id)).orders, before, why);
  };
  await held("no adapter", { ...db, drain: undefined });
  await held("missing guard", { ...db, drain: { read: db.drain.read } });
  await held("incomplete evidence", { ...db, drain: { ...db.drain, read: async () => ({}) } });
  await held("production", db, { ...place, environment: "production" });
  await run("insert into loki_queue_jobs values ('west','v1','delayed',4102444800), ('east','v1','leased',0)");
  const preflight = () => migrationReady({ recordDir: root, repoDir: root,
    lines: [{ trusted: true, kind: "database", target: "drain", environment: "preview", data: { id } }] }, target, "preview", migrations);
  yes(!await preflight(), "preflight catches a delayed job");
  await held("old jobs across partitions");
  await run("delete from loki_queue_jobs where partition = 'east'");
  await held("delayed job left after another partition drained");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("DRAIN_CHECK delayed_held");
  await run("update loki_queue_jobs set state = 'leased'");
  await held("leased job");
  await run("delete from loki_queue_jobs; delete from loki_queue_partitions where partition = 'east'");
  await held("missing partition");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("DRAIN_CHECK missing_held");
  await run("insert into loki_queue_partitions values ('west',4,'v1',1)");
  await held("duplicate coverage");
  await run("update loki_queue_partitions set partition = 'east', sealed = 0 where generation = 4");
  await held("old producers still active");
  await run("update loki_queue_partitions set sealed = 1");
  await run("insert into loki_queue_jobs values ('east','unreviewed','delayed',4102444800)");
  await held("an unreviewed newer schema cannot pass as compatible");
  await run("update loki_queue_jobs set schema_version = 'v2', partition = 'untracked'");
  await held("an approved schema in an untracked partition still blocks retirement");
  await run("update loki_queue_jobs set partition = 'east'");
  yes(await preflight(), "a known compatible job can remain in a covered partition");
  await run("delete from loki_queue_jobs");
  yes(await preflight() && await drainReadiness(db, place, id, migrations), "drained and sealed");
  await run("insert into loki_queue_partitions values ('unknown',1,'v1',1)");
  await held("a sealed partition outside the approved inventory still blocks retirement");
  await run("delete from loki_queue_partitions where partition = 'unknown'");
  let tried = 0;
  await held("a stale queue snapshot cannot supply the migration proof", { ...db,
    snapshot: async (...args: unknown[]) => {
      const snapshot = await db.snapshot(...args);
      await db.run(place, snapshot, "insert into loki_queue_jobs values ('west','v1','delayed',4102444800)");
      return snapshot;
    },
    run: async (...args: unknown[]) => { tried++; return db.run(...args); },
  });
  eq(tried, 0, "no statement runs on a copy with stale partition evidence");
  await held("reader changed on disk during copy", { ...db, copyOf: async (...args: unknown[]) => {
    const copy = await db.copyOf(...args);
    policy({ ...drain, column: "backup" });
    return copy;
  } });
  policy(drain);
  const race = (change: () => Promise<void>) => ({ ...db, drain: { ...db.drain,
    retire: async (...args: unknown[]) => { await change(); return db.drain.retire(...args); } } });
  await held("generation changed during proof", race(() => run("update loki_queue_partitions set generation = generation + 1")));
  await held("leased during proof", race(() => run("insert into loki_queue_jobs values ('east','v1','leased',0)")));
  await run("delete from loki_queue_jobs");
  await held("reader changed during proof", race(async () => { place.target.database.drain.column = "backup"; }));
  place.target.database.drain.column = "legacy";
  const veto = await db.drain.retire(place, id, migrations[0]!.up, () => false);
  yes(!veto, "provider honors the final veto");
  const { copyFileSync, existsSync, linkSync, renameSync, symlinkSync, unlinkSync } = await import("node:fs");
  const file = join(root, "rehearsal", id + ".sqlite");
  for (const swap of [symlinkSync, linkSync, copyFileSync]) {
    const saved = file + ".saved";
    try {
      const swapped = await applyMigrations(race(async () => {
        renameSync(file, saved);
        swap(saved, file);
      }), place, id, migrations);
      yes(!swapped.applied, "a replacement file cannot inherit the drain proof");
      eq((await db.facts(place, id)).orders, before, "replacement file untouched");
    } finally {
      if (existsSync(saved)) {
        if (existsSync(file)) unlinkSync(file);
        renameSync(saved, file);
      }
    }
  }
  const step = await applyMigrations(db, place, id, migrations);
  yes(step.applied && step.proof.drain?.reader && /^[a-f0-9]{64}$/.test(step.proof.drain_fence_sha256), step.note);
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("DRAIN_CHECK retirement_applied");
  // Each call opens another SQLite connection after retirement has committed.
  const refusedJob = async (sql: string) => {
    let refused = false;
    try { await run(sql); } catch (e) { refused = String(e).includes("Retired or unapproved queue"); }
    yes(refused, "a later writer cannot introduce unapproved queue work: " + sql);
  };
  const delayed = "insert into loki_queue_jobs values ('west','v1','delayed',4102444800)";
  const { Database } = await import("bun:sqlite");
  // Withdraw authority at the adapter boundary, then between entry and
  // the final check. Both vetoes must leave the retired catalog intact.
  for (const phase of ["before", "during"]) {
    const contender = new Database(file, { readwrite: true, create: false });
    let withdrawn = false, locked = false, vetoed = false;
    try {
      contender.run("pragma busy_timeout=0");
      const guarded = { ...db, drain: { ...db.drain, reverse: (p: { beforeForwardWrite: () => void }, ...args: unknown[]) =>
        db.drain.reverse({ ...p, beforeForwardWrite() {
          try { contender.run("begin immediate"); contender.run("rollback"); }
          catch (error) {
            const sqlite = error as { code?: string; errno?: number };
            locked = sqlite.code === "SQLITE_BUSY" || sqlite.errno === 5;
          }
          if (phase === "before") withdrawn = true;
          p.beforeForwardWrite();
          withdrawn = true;
        } }, ...args) } };
      const held = await reverseData(guarded, place, step, () => {
        if (!withdrawn) return null;
        vetoed = true;
        return "The rollback owner changed";
      });
      yes(locked && vetoed && !held.ok && !held.write_unconfirmed && !held.waits &&
        !!held.blocked_before_write === (phase === "before"), phase + " reversal veto under the writer lock");
    } finally { contender.close(); }
    eq(digest(await db.facts(place, id)), step.proof.after, phase + " veto preserves retired data");
    eq(await db.catalog(place, id), step.proof.catalog.after, phase + " veto preserves the retirement fence");
    await refusedJob(delayed);
  }
  // Reprove a separate file so a committed reversal cannot change the
  // installation or the signed file identity used by the later controls.
  const lostPlace = { ...place, recordDir: join(root, "lost-reply") };
  mkdirSync(join(lostPlace.recordDir, "rehearsal"), { recursive: true });
  copyFileSync(join(root, "rehearsal", step.snapshot + ".sqlite"), join(lostPlace.recordDir, "rehearsal", id + ".sqlite"));
  const lostStep = await applyMigrations(db, lostPlace, id, migrations);
  yes(lostStep.applied && lostStep.proof.drain.file !== step.proof.drain.file, "distinct guarded retirement");
  let attempts = 0, committed = false;
  const lostReply = { ...db, drain: { ...db.drain, reverse: async (...args: unknown[]) => {
    attempts++;
    committed = await db.drain.reverse(...args);
    if (!committed) return false;
    throw new Error("Lost the committed reversal reply");
  } } };
  const unknown = await reverseData(lostReply, lostPlace, lostStep, () => null);
  yes(committed && attempts === 1 && !unknown.ok && unknown.write_unconfirmed === true &&
    !unknown.blocked_before_write && !unknown.waits && unknown.how === "none", "lost commit cannot authorize a retry");
  eq((await db.facts(lostPlace, id)).orders, before, "lost reply followed a real committed reversal");
  eq(await db.catalog(lostPlace, id), lostStep.proof.catalog.before, "the committed reversal removed only its own fence");
  await refusedJob(delayed);
  await refusedJob("insert into loki_queue_jobs values ('west',null,'leased',0)");
  await refusedJob("insert into loki_queue_jobs values ('unknown','v2','leased',0)");
  await run("insert into loki_queue_jobs values ('east','v2','delayed',4102444800)");
  for (const sql of [
    "delete from loki_queue_partitions where partition='east'",
    "update loki_queue_partitions set sealed=0 where partition='east'",
    "update loki_queue_partitions set generation=generation+1 where partition='west'",
    "insert into loki_queue_partitions values ('north',1,'v1',1)",
  ]) {
    let fenced = false;
    try { await run(sql); } catch (error) { fenced = String(error).includes("Retired queue partition inventory is sealed"); }
    yes(fenced, "a later writer cannot change the sealed retirement inventory: " + sql);
  }
  await refusedJob("update loki_queue_jobs set schema_version='v1', state='leased'");
  await refusedJob("update loki_queue_jobs set partition='unknown'");
  await run("update loki_queue_jobs set state='leased'");
  yes(!(await reverseData(db, place, step)).ok, "rollback cannot discard a later compatible job");
  await run("delete from loki_queue_jobs");
  const concurrent = { ...db, drain: { ...db.drain, reverse: async (...args: unknown[]) => {
    await run("update orders set backup = 'later'");
    return db.drain.reverse(...args);
  } } };
  yes(!(await reverseData(concurrent, place, step)).ok, "changed data blocks reversal under the write lock");
  const check = new Database(file, { readonly: true });
  try { eq(check.query("select * from orders").get(), { id: 1, backup: "later" }, "later write preserved"); }
  finally { check.close(); }
  await run("update orders set backup = 'old'");
  // An intervening controller cannot silently remove one of the durable
  // guards and present the original signed migration proof for reversal.
  const installed = new Database(file, { readonly: true });
  let trigger: string;
  try {
    trigger = (installed.query("select sql from sqlite_schema where type='trigger' and name='loki_queue_retired_update'").get() as { sql: string }).sql;
  } finally { installed.close(); }
  await run("drop trigger loki_queue_retired_update");
  yes(!(await reverseData(db, place, step)).ok, "an incomplete post-retirement catalog cannot authorize reversal");
  await run(trigger + ";");
  const legacyFence = retirementFence(place, true);
  yes(legacyFence, "older signed retirements retain their original trigger SQL");
  if (!legacyFence) throw new Error("Missing historical retirement fence");
  const legacyProof = { ...step.proof, drain_fence_sha256: digest(legacyFence) };
  yes(!(await reverseData(db, place, { ...step, proof: legacyProof })).ok,
    "legacy evidence cannot authorize removal of the current inventory fence");
  yes(!(await reverseData(db, place, { ...step, proof: { ...step.proof, drain_fence_sha256: "0".repeat(64) } })).ok,
    "a changed guard policy cannot reuse this reversal");
  yes((await reverseData(db, place, step)).ok, "rollback");
  eq((await db.facts(place, id)).orders, before, "previous reader data restored");
  await run("update loki_queue_partitions set sealed=0 where partition='east'");
  await run("update loki_queue_partitions set sealed=1 where partition='east'");
  await run(migrations[0]!.up + ";" + legacyFence.install);
  const legacyCatalog = await db.catalog(place, id);
  yes((await reverseData(db, place, { ...step, proof: { ...legacyProof,
    catalog: { ...step.proof.catalog, after: legacyCatalog } } })).ok, "older catalog and fence digest still reverse");
  eq((await db.facts(place, id)).orders, before, "legacy reversal restores the same reader");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("DRAIN_CHECK old_reader_restored");
  await run(delayed);
  await held("the previous queue is restored and must drain again on the next retirement");
  await run("delete from loki_queue_jobs");
  // Reopen as a restarted worker using the previous application query.
  const previous = new Database(file, { readonly: true });
  try { eq(previous.query("select legacy from orders where id = ?").get(1), { legacy: "old" }, "old reader after rollback"); }
  finally { previous.close(); }
  const unguarded = { ...place, target: { ...target, database: { provider: "rehearsal" } } };
  const ordinary = await applyMigrations(db, unguarded, id, [{ name: "ordinary", up: "create table extra (id integer)", down: "drop table extra" }]);
  yes(ordinary.applied && !ordinary.proof.drain && (await reverseData(db, unguarded, ordinary)).ok, "ordinary migration and reversal");
  await run("delete from orders");
  yes(!(await applyMigrations(db, place, id, migrations)).applied, "empty old reader cannot prove rollback");
  await run("drop table orders; create table orders (id integer, backup text, legacy integer);" +
    "insert into orders values (1, '9007199254740993', 9007199254740992)");
  const large = [{ ...migrations[0]!, down: "alter table orders add column legacy integer; update orders set legacy = backup" }];
  const lossy = await applyMigrations(db, place, id, large);
  yes(!lossy.applied && lossy.proof.forward.ok, "the previous reader must distinguish adjacent 64-bit integers");
  await run("update orders set backup = '9007199254740992'");
  const exact = await applyMigrations(db, place, id, large);
  yes(exact.applied && (await reverseData(db, place, exact)).ok, "an exact 64-bit reader round trip is admissible");
});
// The same retirement on a real Postgres of this machine (database.engine "postgres" on a rehearsal target): old jobs in the old format drain one
// partition at a time, then the column goes and a reversal brings it back for the previous reader. Our own synthetic data, not a customer's.
const measured: [string, string][] = [];
const PARTITIONS = ["p0", "p1", "p2", "p3"], ORDERS = 1000, JOBS_EACH = 25;
if (missingPostgres().length && process.env.LOKI_ENTERPRISE_SIMULATION !== "1") {
  lines.push("SKIP schema retirement on a real Postgres: missing local " + missingPostgres().join(", "));
} else await leg("schema retirement on a real Postgres drains every partition, retires the column and reverses to readable data", async () => {
  yes(missingPostgres().length === 0, "missing required local PostgreSQL tools: " + missingPostgres().join(", "));
  const { digest } = await import(src("ship/providers.ts"));
  const { applyMigrations, reverseData, drainReadiness, DRAIN_HOLD } = await import(src("ship/migrations.ts"));
  const { databaseProvider, targetCurrent, migrationReady } = await import(src("ship/database.ts"));
  const { databaseConformance } = await import(src("ship/adapters/conformance.ts"));
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const { putSecret } = await import(src("ship/secrets.ts"));
  const { SQL } = await import("bun");
  const version = Bun.spawnSync(["postgres", "--version"]).stdout.toString().trim();
  await withPostgres(T, async (url) => {
    const started = Date.now();
    const root = join(T, "pg-drain-" + process.pid);
    mkdirSync(join(root, ".loki"), { recursive: true });
    const drain = { schema: "v1", compatible_schemas: ["v2"], partitions: PARTITIONS, table: "orders", column: "legacy" };
    const policy = (database: Record<string, unknown>, provider = "rehearsal", environments = ["preview"]) => {
      writeFileSync(join(root, ".loki/policies.json"), JSON.stringify({ production: { targets: [{ name: "drain", provider, environments, database }] } }));
      return productionPolicy(root).targets[0];
    };
    const approved = { provider: "rehearsal", engine: "postgres", drain };
    for (const bad of [() => policy({ ...approved, engine: "mysql" }), () => policy({ provider: "rehearsal", engine: "postgres" }),
      () => policy(approved, "rehearsal", ["preview", "production"]), () => policy({ ...approved, provider: "postgres" }, "postgres")]) {
      let refused = false;
      try { bad(); } catch { refused = true; }
      yes(refused, "an engine outside a preview or staging rehearsal was accepted");
    }
    const target = policy(approved);
    const db = databaseProvider(target);
    const place = { recordDir: root, target, environment: "preview", secrets: { POSTGRES_ADMIN_URL: url }, targetCurrent: targetCurrent(root, target) };
    eq(await databaseConformance(db, place), [], "provider conformance");
    for (const away of [url.replace("127.0.0.1", "db.example.invalid"), url + "?host=db.example.invalid"]) {
      let why = "";
      try { await db.create({ ...place, secrets: { POSTGRES_ADMIN_URL: away } }); } catch (e) { why = (e as Error).message; }
      yes(why.includes("only on a server of this machine"), "an address off this machine must be refused: " + why);
    }
    const made = await db.create(place), id = made.id;
    const run = (sql: string) => db.run(place, id, sql);
    const app = async <R>(f: (sql: InstanceType<typeof SQL>) => Promise<R>): Promise<R> => {
      const sql = new SQL(made.secrets.DATABASE_URL, { max: 1 });
      try { return await f(sql); } finally { await sql.close(); }
    };
    const previousReader = () => app(async (sql) => digest((await sql.unsafe("select id, legacy from orders order by id") as unknown[]).map((r) => ({ ...(r as object) }))));
    await run(`create table orders (id integer primary key, backup text, legacy text);
      insert into orders select g, 'row ' || g, 'row ' || g from generate_series(1, ${ORDERS}) g;
      create table loki_queue_partitions (partition text primary key, generation integer, schema_version text, sealed integer);
      create table loki_queue_jobs (id serial, partition text, schema_version text, state text, run_at timestamptz);
      insert into loki_queue_partitions select p, 1, 'v1', 1 from unnest(array['p0','p1','p2','p3']) p;
      insert into loki_queue_jobs (partition, schema_version, state, run_at)
        select p, 'v1', 'delayed', now() + interval '1 day' from unnest(array['p0','p1','p2','p3']) p, generate_series(1, ${JOBS_EACH})`);
    const migrations = [{ name: "retire", up: "alter table orders drop column legacy",
      down: "alter table orders add column legacy text; update orders set legacy = backup" }];
    const facts = async () => digest(await db.facts(place, id));
    const column = async () => (await app((sql) => sql.unsafe("select 1 from information_schema.columns where table_name='orders' and column_name='legacy'")) as unknown[]).length;
    const readBefore = await previousReader();
    let attempts = 0, holds = 0;
    const held = async (why: string, provider = db) => {
      const before = await facts();
      attempts++;
      const step = await applyMigrations(provider, place, id, migrations);
      yes(!step.applied && !step.left, why);
      eq(step.note, DRAIN_HOLD, why + ": held by the queue guard");
      eq(await column(), 1, why + ": the column stays");
      eq(await facts(), before, why + ": nothing changed");
      holds++;
    };
    // The preflight a deploy runs reads the address from the secrets store, as a team's would.
    putSecret({ recordDir: root, target: "drain", environment: "preview" }, { name: "POSTGRES_ADMIN_URL", value: url, steps: ["migrations"], by: "Dana", lifetime_s: null });
    const preflight = () => migrationReady({ recordDir: root, repoDir: root, env: process.env, now: () => new Date(),
      lines: [{ trusted: true, kind: "database", target: "drain", environment: "preview", data: { id } }] }, target, "preview", migrations);
    yes(!await preflight(), "preflight catches delayed jobs in the old format");
    await held("delayed jobs in every partition");
    for (const p of PARTITIONS.slice(0, -1)) {
      await run(`delete from loki_queue_jobs where partition = '${p}'`);
      await held("delayed jobs left after " + p + " drained");
    }
    await run("delete from loki_queue_jobs where id <> (select max(id) from loki_queue_jobs)");
    await held("one delayed job in the old format");
    await run("delete from loki_queue_jobs");
    await run("delete from loki_queue_partitions where partition = 'p1'");
    await held("missing queue partition");
    await run("insert into loki_queue_partitions values ('p1', 2, 'v1', 0)");
    await held("a partition whose producers are not stopped");
    await run("update loki_queue_partitions set sealed = 1; insert into loki_queue_partitions values ('extra', 1, 'v1', 1)");
    await held("a partition outside the approved list");
    await run("delete from loki_queue_partitions where partition = 'extra'; alter table loki_queue_jobs enable row level security");
    await held("row security could hide a job");
    await run("alter table loki_queue_jobs disable row level security; insert into loki_queue_jobs (partition, schema_version, state) values ('p2', 'v9', 'delayed')");
    await held("an unreviewed format");
    await run("delete from loki_queue_jobs; insert into loki_queue_jobs (partition, schema_version, state) values ('p2', 'v2', 'delayed')");
    yes(await preflight() && await drainReadiness(db, place, id, migrations), "every partition drained, one job in a reviewed format left");
    // A producer that is still in its transaction when the drop would run: its job cannot be seen yet, and its lock holds the drop.
    const producer = new SQL(url.replace(/\/postgres$/, "/" + id), { max: 1 });
    try {
      let release!: () => void, inserted!: () => void;
      const done = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { inserted = r; });
      let open: Promise<unknown> | undefined, waited = false;
      const racing = { ...db, drain: { ...db.drain, retire: async (...args: unknown[]) => {
        open = producer.begin(async (tx) => {
          await tx.unsafe("insert into loki_queue_jobs (partition, schema_version, state) values ('p3', 'v1', 'delayed')");
          inserted();
          await done;
        });
        await ready;
        // Let go by itself too, so a retirement that waits for the producer is seen as a failure and not as a hang.
        const let_go = setTimeout(() => { waited = true; release(); }, 3000);
        try { return await db.drain.retire(...args); } finally { clearTimeout(let_go); release(); await open; }
      } } };
      attempts++;
      const step = await applyMigrations(racing, place, id, migrations);
      yes(!step.applied && !step.left && step.note === DRAIN_HOLD && await column() === 1, "an uncommitted old job holds the drop: " + step.note);
      yes(!waited, "the retirement must refuse at once, never wait behind a producer");
      holds++;
    } finally { await producer.close(); }
    await run("delete from loki_queue_jobs where schema_version = 'v1'");
    // The app's login makes a queue of its own name, which its unqualified queries would reach first.
    await app((c) => c.unsafe(`create schema "${id}"; create table "${id}".loki_queue_jobs (partition text, schema_version text)`));
    await held("a second queue in the login's own schema");
    await run(`drop schema "${id}" cascade`);
    // A job committed after the retirement's transaction began, under a database whose default isolation keeps one snapshot.
    const { postgresRehearsalDatabase } = await import(src("ship/adapters/postgres.ts"));
    let injected = false;
    const late = postgresRehearsalDatabase((address: string) => {
      const real = new SQL(address, { max: 1 });
      return new Proxy(real, { get(t, k) {
        if (k !== "begin") { const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v; }
        return (...args: unknown[]) => {
          const body = args.pop() as (tx: unknown) => Promise<unknown>;
          return (t.begin as (...a: unknown[]) => Promise<unknown>).call(t, ...args, (tx: InstanceType<typeof SQL>) => body({ unsafe: async (q: string) => {
            if (q.startsWith("lock table") && !injected) {
              injected = true;
              await app((c) => c.unsafe("insert into loki_queue_jobs (partition, schema_version, state) values ('p3','v1','delayed')"));
            }
            return tx.unsafe(q);
          } }));
        };
      } });
    });
    await run(`alter database "${id}" set default_transaction_isolation = 'repeatable read'`);
    attempts++;
    const raced = await applyMigrations({ ...db, drain: { ...db.drain, retire: late.drain!.retire } }, place, id, migrations);
    yes(injected && !raced.applied && !raced.left && raced.note === DRAIN_HOLD && await column() === 1, "a job committed just before the lock holds the drop: " + raced.note);
    holds++;
    await run(`alter database "${id}" reset default_transaction_isolation; delete from loki_queue_jobs where schema_version = 'v1'`);
    attempts++;
    const oneWay = await applyMigrations(db, place, id, [{ ...migrations[0]!, down: migrations[0]!.down + " /* do not abort */" }]);
    yes(!oneWay.applied && oneWay.note === DRAIN_HOLD && await column() === 1, "a reversal that would be refused later holds the drop now");
    holds++;
    const beforeFacts = await facts(), beforeCatalog = await db.catalog(place, id);
    attempts++;
    const step = await applyMigrations(db, place, id, migrations);
    yes(step.applied && step.proof.drain?.reader, step.note);
    eq(await column(), 0, "the column is gone");
    let refused = 0;
    for (const [sql, said] of [["insert into loki_queue_jobs (partition, schema_version, state) values ('p0','v1','delayed')", "Retired or unapproved queue"],
      ["update loki_queue_jobs set schema_version = 'v1'", "Retired or unapproved queue"],
      ["delete from loki_queue_partitions where partition = 'p0'", "inventory is sealed"],
      ["truncate loki_queue_partitions", "inventory is sealed"]] as const) {
      try { await app((c) => c.unsafe(sql)); } catch (e) { if (String(e).includes(said)) refused++; }
    }
    eq(refused, 4, "old writers are refused after the drop");
    const lost = await reverseData(db, { ...place, secrets: {} }, step);
    yes(!lost.ok && lost.blocked_before_write === true && !lost.write_unconfirmed && await column() === 0, "a reversal with no stored address is blocked before any write: " + lost.note);
    await run("update orders set backup = 'later' where id = 1");
    yes(!(await reverseData(db, place, step)).ok && await column() === 0, "changed data holds the reversal");
    await run("update orders set backup = 'row 1' where id = 1");
    const back = await reverseData(db, place, step);
    yes(back.ok && back.how === "reversal", back.note);
    eq(await previousReader(), readBefore, "the previous reader reads every value");
    eq(await db.catalog(place, id), beforeCatalog, "the schema is as it was, fence removed");
    eq(await facts(), beforeFacts, "rows as they were");
    await app((c) => c.unsafe("insert into loki_queue_jobs (partition, schema_version, state) values ('p0','v1','delayed')"));
    await held("after the reversal the old queue must drain again");
    measured.push(["Server", `${version}, private loopback cluster, ${process.platform}`],
      ["Synthetic data", `${ORDERS} rows, ${PARTITIONS.length} partitions, ${JOBS_EACH * PARTITIONS.length} delayed old-format jobs`],
      ["Retirement attempts held", `${holds} of ${holds} that had to hold`],
      ["Retirements applied", `1 of ${attempts} attempts`],
      ["Old writes refused after the drop", `${refused} of 4`],
      ["Values the previous reader got back", `${ORDERS} of ${ORDERS} (digest equal)`],
      ["Leg wall time, 1 run", `${((Date.now() - started) / 1000).toFixed(1)} s`]);
  });
}, "local PostgreSQL");
if (process.argv[4] === "--drain-only") {
  for (const line of lines) console.log(line);
  if (measured.length) console.log(["", "Our own rehearsal on synthetic data, not a customer's.", "| measured | result |", "|---|---|",
    ...measured.map(([name, value]) => `| ${name} | ${value} |`)].join("\n"));
  process.exit(lines.some(line => line.startsWith("FAIL")) ? 1 : 0);
}

const good = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/health" ? "ok" : "page") });
let recovering = false;
const bad = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(recovering ? "ok" : "down", { status: recovering ? 200 : 500 }) });
const GOOD = `http://127.0.0.1:${good.port}`;
const BAD = `http://127.0.0.1:${bad.port}`;

let n = 0;
const policy = (url: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ production: { targets: [{ name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal", url: { preview: url, staging: url, production: url }, health_path: "/health" }], ...extra } });
const commitFile = (dir: string, text: string): string => {
  writeFileSync(join(dir, "app.js"), text);
  git(dir, "add", "app.js");
  git(dir, "commit", "-qm", text);
  return git(dir, "rev-parse", "HEAD");
};
/** A repository with an earlier build already on preview, so a take-back has somewhere to go, and the builds the program deploys. */
const mkRepo = async (name: string, builds: number, p = policy(GOOD), seed = true): Promise<{ dir: string; before: string; heads: string[] }> => {
  const dir = join(T, `prog-${++n}-${name}`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  const before = commitFile(dir, `// ${name} before\n`);
  writeFileSync(join(dir, ".loki", "policies.json"), p);
  const r = seed ? await envs.moveTo(envs.placeOf(dir), { target: "web", environment: "preview", commit: before }) : { end: "accepted" };
  if (r.end !== "accepted") throw new Error(`seed of ${name}: ${JSON.stringify(r)}`);
  return { dir, before, heads: Array.from({ length: builds }, (_, i) => commitFile(dir, `// ${name} build ${i + 1}\n`)) };
};
interface Made { home: string; program: string; repos: Record<string, { dir: string; before: string; heads: string[] }> }
const step = (name: string, head: string, label = "VERIFIED"): Record<string, unknown> => ({ name, title: name, origin: null, branch: `loki/${name}`, base: null, head, label, owners: [], proofs: [] });
/** A library (expand, then contract) and two callers, with the program's signed statement: expand, callers, contract. */
const program = async (o: { label?: string; failCaller?: boolean; failSecond?: boolean; /** the first caller has no earlier build, so a build that does not answer is held */ holdCaller?: boolean; sign?: "yes" | "no" | "changed"; noTarget?: boolean; about?: string; /** a goal id of the shape a measurement request names */ id?: string } = {}): Promise<Made> => {
  const id = o.id ?? `prog-${++n}`;
  const lib = await mkRepo("lib", 2);
  recovering = true; // seed a healthy baseline on the same target the candidate will use
  const a = await mkRepo("caller-a", 1, policy(o.holdCaller || o.failCaller ? BAD : GOOD), !o.holdCaller);
  const b = await mkRepo("caller-b", 1, o.noTarget ? JSON.stringify({ production: { targets: [] } }) : policy(o.failSecond ? BAD : GOOD), !o.noTarget);
  recovering = false;
  const steps = [step(".", lib.heads[0]!), step("caller-a", a.heads[0]!, o.label), step("caller-b", b.heads[0]!), step("home~contract", lib.heads[1]!)];
  const dir = join(lib.dir, ".loki", "milestones");
  mkdirSync(join(dir, `${id}.composite`), { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ repos: { "caller-a": { path: a.dir }, "caller-b": { path: b.dir } } }));
  const sealed = sealProgramComposite({ run_id: o.about ?? id, goal_sha256: "0".repeat(64), steps, rollback_order: ["home~contract", "caller-b", "caller-a", "."], calls: [], interface_tests: [] });
  const body = o.sign === "no" ? Object.fromEntries(Object.entries(sealed).filter(([k]) => k !== "verification")) : o.sign === "changed" ? { ...sealed, steps: steps.map((s) => ({ ...s, label: "VERIFIED", head: "f".repeat(40) })) } : sealed;
  writeFileSync(join(dir, `${id}.composite`, "composite.json"), `${JSON.stringify(body, null, 2)}\n`);
  return { home: lib.dir, program: id, repos: { lib, a, b } };
};
const at = (dir: string, environment = "preview"): string | null => ledger.standings(envs.placeOf(dir).lines).find((s: { environment: string }) => s.environment === environment)?.commit ?? null;
const nothingMoved = (m: Made): void => eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["lib"]!.before, m.repos["a"]!.before, m.repos["b"]!.before], "what is on preview");
const ask = (m: Made) => ({ program: m.program, target: "web", environment: "preview", by: "Dana" });

await leg("P1 stand-in pass: a library and two callers deploy expand, callers, contract in that order, and one program line says so with ids", async () => {
  const m = await program();
  const r = await deployProgram(m.home, ask(m));
  yes(r.ok, `not ok: ${JSON.stringify(r)}`);
  eq(r.order, [".", "caller-a", "caller-b", "home~contract"], "order");
  eq(r.moved.map((x: { end: string }) => x.end), ["accepted", "accepted", "accepted", "accepted"], "ends");
  yes(r.rehearsal === true, "a rehearsal is said to be one");
  const shipIds = r.moved.map((x: { ship_id: string }) => x.ship_id);
  const times = shipIds.map((id: string) => id.slice(5, 20));
  eq([...times].sort(), times, "the moves happened in that order");
  eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["lib"]!.heads[1], m.repos["a"]!.heads[0], m.repos["b"]!.heads[0]], "what is on preview");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  yes(line?.trusted, "the program line is signed");
  eq(r.move_id, line.id, "the signed program id is returned");
  eq([line.target, line.environment, line.commit, line.by, line.data.reverse, line.data.rehearsal, line.data.ids.goal, line.data.ids.run], ["web", "preview", null, "Dana", false, true, m.program, `prog-${m.program}`], "line");
  eq(line.data.moved.map((x: { step: string }) => x.step), r.order, "the line names the order");
});

await leg("P2 stand-in pass: a planted failure at the second step takes the first back and leaves the rest not reached", async () => {
  const m = await program({ failCaller: true });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok, "a failed program is not ok");
  eq(r.moved.map((x: { end: string }) => (x.end === "accepted" ? "accepted" : x.end === "not reached" ? "not reached" : "not accepted")), ["accepted", "not accepted", "not reached", "not reached"], "ends");
  eq(r.rolled_back.map((x: { step: string; end: string }) => [x.step, x.end]), [[".", "rolled back"]], "taken back");
  eq(at(m.repos["lib"]!.dir), m.repos["lib"]!.before, "the first step is back where it was");
  eq(at(m.repos["b"]!.dir), m.repos["b"]!.before, "the third was never touched");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  eq([line.data.ok, line.data.moved.length, line.data.rolled_back.length], [false, 4, 1], "one line holds all of it");
});

await leg("P2b stand-in pass: a signed statement of another program is refused, and a later build is not taken back", async () => {
  const other = await program({ about: "prog-somebody-else" });
  const no = await deployProgram(other.home, ask(other));
  yes(!no.ok && no.refused.join(" ").includes("about another one"), `another program's statement: ${JSON.stringify(no.refused)}`);
  nothingMoved(other);
  const m = await program();
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const later = commitFile(m.repos["a"]!.dir, "// a later build\n");
  eq((await envs.moveTo(envs.placeOf(m.repos["a"]!.dir), { target: "web", environment: "preview", commit: later })).end, "accepted", "the later build");
  const back = await rollBackProgram(m.home, { ...ask(m), reason: "bad" });
  yes(!back.ok && back.refused.join(" ").includes("so it is not taken back"), `the later build: ${JSON.stringify(back.refused)}`);
  eq(at(m.repos["a"]!.dir), later, "the later build stays");
});

await leg("P3 stand-in pass: --rollback walks the reverse order and the line says it is a rollback", async () => {
  const m = await program();
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const o = await said(() => runDeployCli(["program", m.program, "--rollback", "--target", "web", "--environment", "preview", "--by", "Dana", "--reason", "bad", "--json", "--dir", m.home]));
  eq(o.code, 0, `exit (${o.err})`);
  const r = JSON.parse(o.out);
  eq(r.order, ["home~contract", "caller-b", "caller-a", "."], "order");
  eq(r.rolled_back.map((x: { end: string }) => x.end), ["rolled back", "rolled back", "rolled back", "rolled back"], "ends");
  eq([at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)], [m.repos["a"]!.before, m.repos["b"]!.before], "the callers are back");
  const line = ledger.readShip(envs.placeOf(m.home).recordDir).findLast((l: { kind: string }) => l.kind === "program");
  eq(line.data.reverse, true, "reverse");
  eq(r.move_id, line.id, "the signed rollback id is returned");
});

for (const change of ["subset", "reordered", "redirected", "cloned"] as const) await leg("P3b rollback refuses a " + change + " program before any write", async () => {
  const m = await program(), a = m.repos["a"]!, b = m.repos["b"]!;
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const dir = join(m.home, ".loki", "milestones"), file = join(dir, m.program + ".composite", "composite.json"), record = join(dir, m.program + ".json");
  const original = readFileSync(file, "utf8"), paths = readFileSync(record, "utf8");
  const checkouts = [m.home, a.dir, b.dir];
  if (change === "redirected" || change === "cloned") {
    const other = join(T, m.program + "-other");
    git(m.home, "clone", "-q", a.dir, other);
    // A local clone retains the same journal by root commit. A distinct
    // repository identity with the same commits must fail independently.
    if (change === "redirected") git(other, "remote", "set-url", "origin", "https://example.invalid/other/service.git");
    mkdirSync(join(other, ".loki"), { recursive: true });
    writeFileSync(join(other, ".loki", "policies.json"), policy(GOOD));
    checkouts.push(other);
    const next = JSON.parse(paths);
    next.repos["caller-a"].path = other;
    writeFileSync(record, JSON.stringify(next));
  } else {
    const { steps, goal_sha256 } = JSON.parse(original);
    const next = change === "subset" ? [steps[1]] : [steps[0], steps[2], steps[1], steps[3]];
    const replacement = sealProgramComposite({ run_id: m.program, goal_sha256, steps: next,
      rollback_order: next.map(s => s.name).reverse(), calls: [], interface_tests: [] });
    writeFileSync(file, JSON.stringify(replacement));
  }
  const snapshot = () => checkouts.map(d => [at(d), envs.placeOf(d).lines.map((l: any) => l.id)]);
  const before = snapshot();
  const rollback = () => said(() => runDeployCli(["program", m.program, "--rollback", "--target", "web", "--environment", "preview", "--by", "Dana",
    "--sha256", JSON.parse(readFileSync(file, "utf8")).composite_sha256, "--reason", "recover", "--json", "--dir", m.home]));
  const denied = await rollback(), result = JSON.parse(denied.out);
  eq([denied.code, result.ok, result.rolled_back.some((x: any) => x.ship_id)], [1, false, false], "replacement cannot take ownership");
  yes(result.refused.length > 0, "reason for refusal");
  if (change === "subset" || change === "reordered") {
    const retry = await deployProgram(m.home, ask(m));
    yes(!retry.ok && !retry.move_id && retry.refused.length, "a different signed order cannot adopt the running group");
  }
  eq(snapshot(), before, "every service and journal stayed put");
  writeFileSync(file, original); writeFileSync(record, paths);
  const done = await rollback();
  eq([done.code, JSON.parse(done.out).ok], [0, true], "original order still works");
  nothingMoved(m);
});

await leg("P3c older preview history needs the exact signed digest and intact service journals", async () => {
  const m = await program(), deploy = await deployProgram(m.home, ask(m));
  const dir = envs.placeOf(m.home).recordDir, file = ledger.shipFile(dir), rows = ledger.readShip(dir);
  const proof = JSON.parse(readFileSync(join(m.home, ".loki", "milestones", m.program + ".composite", "composite.json"), "utf8")).composite_sha256;
  yes(deploy.ok && proof && deploy.composite_sha256 === proof, "the new move identifies its exact signed statement");
  const back = () => rollBackProgram(m.home, { ...ask(m), reason: "recover" });
  for (const preview_sha256 of [undefined, "0".repeat(64), proof]) {
    writeFileSync(file, "");
    for (const row of rows) {
      const { trusted, data, ...rest } = row;
      if (rest.kind !== "program") { ledger.appendShip(dir, { ...rest, data }); continue; }
      const { composite_sha256, checkouts_sha256: _paths, ...legacy } = data;
      eq(composite_sha256, proof, "every forward entry binds the same order");
      ledger.appendShip(dir, { ...rest, data: preview_sha256 ? { ...legacy, preview_sha256 } : legacy });
    }
    const prior = readFileSync(file, "utf8");
    if (preview_sha256 !== proof) {
      const refused = await back();
      yes(!refused.ok && !refused.move_id && refused.refused.length && prior === readFileSync(file, "utf8"), "no unbound history");
      continue;
    }
    const log = ledger.shipFile(envs.placeOf(m.repos["a"]!.dir).recordDir), saved = readFileSync(log, "utf8");
    writeFileSync(log, saved.split("\n").filter(l => !l.includes(deploy.moved[1].ship_id)).join("\n"));
    const broken = await back();
    yes(!broken.ok && !broken.move_id && broken.refused.join(" ").includes("recorded deployment") && prior === readFileSync(file, "utf8"), "missing accepted move blocks every write");
    writeFileSync(log, saved);
  }
  const done = await back();
  yes(done.ok && done.composite_sha256 === proof, "bound historical preview can be reversed " + JSON.stringify(done.refused));
  nothingMoved(m);
});

await leg("P4 stand-in pass: an unsigned or a changed statement refuses before anything moves", async () => {
  for (const sign of ["no", "changed"] as const) {
    const m = await program({ sign });
    const r = await deployProgram(m.home, ask(m));
    yes(!r.ok && r.refused.length > 0, `${sign}: not refused ${JSON.stringify(r)}`);
    yes(r.moved.length === 0, `${sign}: something moved`);
    nothingMoved(m);
  }
});

await leg("P5 stand-in pass: a step that is not VERIFIED refuses all of them before the first moves", async () => {
  const m = await program({ label: "NOT_PROVEN" });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.refused.some((x: string) => x.includes("not VERIFIED")), JSON.stringify(r.refused));
  nothingMoved(m);
});

await leg("P6 stand-in pass: a repository without the target refuses all of them before the first moves", async () => {
  const m = await program({ noTarget: true });
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.refused.some((x: string) => x.includes("caller-b") && x.includes("no target web")), JSON.stringify(r.refused));
  eq([at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir)], [m.repos["lib"]!.before, m.repos["a"]!.before], "what is on preview");
});

await leg("Program retries require the current service owner's approval before any step moves", async () => {
  const m = await program({ noTarget: true }), b = m.repos["b"]!;
  const config = JSON.parse(policy(GOOD));
  config.production.targets[0].approvers = ["Lee"];
  writeFileSync(join(b.dir, ".loki/policies.json"), JSON.stringify(config));
  for (const by of ["Dana", "Lee"]) {
    const yesBuild = await said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview",
      "--commit", b.heads[0]!, "--by", by, "--dir", b.dir]));
    eq(yesBuild.code, 0, yesBuild.err);
    const r = await deployProgram(m.home, ask(m));
    if (by === "Dana") {
      yes(!r.ok && r.refused.some((why: string) => why.includes("service owner")), JSON.stringify(r.refused));
      eq(at(m.home), m.repos["lib"]!.before, "no earlier dispatch");
    } else {
      yes(r.ok, JSON.stringify(r.refused));
      eq(at(b.dir), b.heads[0], "approved build");
    }
  }
});

for (const reason of ["owner", "window"]) {
  await leg(reason === "owner" ? "A later service's withdrawn approval stops the first queued dispatch"
    : "A later service's closed window stops the first queued dispatch", async () => {
    const m = await program({ noTarget: true }), b = m.repos["b"]!;
    const config = JSON.parse(policy(GOOD)), target = config.production.targets[0];
    target.approvers = ["Lee"];
    target.change_windows = [{ start: "2000-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" }];
    writeFileSync(join(b.dir, ".loki/policies.json"), JSON.stringify(config));
    const approve = () => said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview",
      "--commit", b.heads[0]!, "--by", "Lee", "--dir", b.dir]));
    eq((await approve()).code, 0, "initial approval");
    const clock = Date.now, root = envs.placeOf(m.home).recordDir;
    let reached = false, reading = false;
    Date.now = () => {
      if (reading) return clock();
      reading = true;
      const started = !reached && ledger.readShip(root).some((l: any) => l.kind === "deploy" && l.data.end === "started" && l.data.program_move);
      reading = false;
      if (started) {
        reached = true;
        if (reason === "owner") {
          const p = envs.placeOf(b.dir);
          ledger.appendShip(p.recordDir, { id: ledger.newShipId(p.now()), kind: "yes", at: p.now().toISOString(),
            target: "web", environment: "preview", commit: b.heads[0], by: "Other", data: envs.yesTo(target) });
        }
      }
      return reached && reason === "window" ? Date.parse(target.change_windows[0].end) : clock();
    };
    try {
      const result = await deployProgram(m.home, ask(m));
      yes(reached && !result.ok, reason);
      eq(at(m.home), m.repos["lib"]!.before, "first service never activated");
    } finally {
      Date.now = clock;
    }
    eq((await approve()).code, 0, "fresh decision");
    const retried = await deployProgram(m.home, ask(m));
    yes(retried.ok, JSON.stringify(retried.refused));
    eq(envs.placeOf(b.dir).lines.filter((l: any) => l.kind === "deploy" && l.data.end === "accepted").length, 1, "one dispatch");
  });
}

await leg("P7 yes --via with a name that is not an approver is refused; with a named one it is recorded with via", async () => {
  const dir = join(T, `prog-${++n}-yes`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  commitFile(dir, "// yes\n");
  writeFileSync(join(dir, ".loki", "policies.json"), policy(GOOD, { approvers: [{ name: "Dana" }] }));
  const base = ["yes", "--target", "web", "--environment", "preview", "--via", "slack:U123", "--dir", dir];
  const no = await said(() => runDeployCli([...base, "--by", "Mallory"]));
  yes(no.code !== 0 && `${no.err}${no.out}`.includes("Mallory is not a named approver for web, so no yes was recorded"), `${no.code} ${no.err}`);
  yes(!ledger.readShip(envs.placeOf(dir).recordDir).some((l: { kind: string }) => l.kind === "yes"), "no yes was recorded");
  const ok = await said(() => runDeployCli([...base, "--by", "Dana"]));
  eq(ok.code, 0, ok.err);
  const l = ledger.readShip(envs.placeOf(dir).recordDir).findLast((x: { kind: string }) => x.kind === "yes");
  eq([l.by, l.data.via, l.trusted], ["Dana", "slack:U123", true], "the yes");
  const plain = await said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview", "--by", "Anyone", "--dir", dir]));
  eq(plain.code, 0, "without --via nothing changes");
});

await leg("P8 stand-in pass: every act of a program deploy, its yes and its take-back stand in the one trace of the goal, sent once, with no name or reason in it", async () => {
  const m = await program(), folder = join(T, "trace-out");
  // the goal record names the run that built a step, and that run's own log names the trace of the goal
  const tid = "ab".repeat(16), record = join(m.home, ".loki", "milestones", `${m.program}.json`), rec = JSON.parse(readFileSync(record, "utf8"));
  const statement = join(m.home, ".loki", "milestones", `${m.program}.composite`, "composite.json"), sealed = JSON.parse(readFileSync(statement, "utf8"));
  const proof = { candidates: [{ id: "old.test.ts", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] }; // the record a VERIFIED part carries (util/label_gate.ts)
  mkdirSync(join(statement, "..", "receipts"), { recursive: true });
  const steps = sealed.steps.map((s: { name: string; head: string }, i: number) => {
    const receipt = `receipts/p${i}.json`, data = JSON.stringify({ part: i, verdict: "VERIFIED", head_sha: s.head, proof });
    writeFileSync(join(statement, "..", receipt), data);
    return { ...s, proofs: [{ part: `p${i}`, phase: null, verdict: "VERIFIED", proof, receipt, receipt_sha256: createHash("sha256").update(data).digest("hex") }] };
  });
  writeFileSync(statement, JSON.stringify(sealProgramComposite({ run_id: m.program, goal_sha256: "0".repeat(64), steps, rollback_order: sealed.rollback_order, calls: [], interface_tests: [] })));
  writeFileSync(record, JSON.stringify({ ...rec, waves: [{ parts: { p0: { run_id: "run-lib", result: { receipt: null } }, p1: { run_id: "run-a", result: { receipt: null } } } }] }));
  mkdirSync(join(m.home, ".loki", "runs", "run-lib"), { recursive: true });
  writeFileSync(join(m.home, ".loki", "runs", "run-lib", "events.jsonl"), `${JSON.stringify({ v: 1, seq: 0, ts: "2026-01-01T00:00:00.000Z", run: "run-lib", type: "run.started", stage: null, data: { trace_id: tid } })}\n`);
  process.env["LOKI_TRACE_FILE"] = folder;
  try {
    const r = await deployProgram(m.home, ask(m));
    yes(r.ok, `not ok: ${JSON.stringify(r)}`);
    const said1 = await said(() => runDeployCli(["yes", "--target", "web", "--environment", "preview", "--by", "Dana", "--commit", m.repos["a"]!.heads[0]!, "--dir", m.repos["a"]!.dir]));
    eq(said1.code, 0, said1.err);
    yes((await rollBackProgram(m.home, { ...ask(m), reason: "slow-pages" })).ok, "taken back");
  } finally { delete process.env["LOKI_TRACE_FILE"]; }
  const mine = [m.home, m.repos["a"]!.dir, m.repos["b"]!.dir].flatMap((d) => ledger.readShip(envs.placeOf(d).recordDir)).filter((l: { data: { ids?: { goal?: string } } }) => l.data.ids?.goal === m.program);
  yes(mine.every((l: { trusted: boolean; data: { trace_id: string; ids: { work: string } } }) => l.trusted && l.data.trace_id === tid && l.data.ids.work === `program-${m.program}`), `lines: ${JSON.stringify(mine.map((l: { kind: string; data: unknown }) => [l.kind, l.data]))}`);
  const runsOf = (k: string): unknown[] => [...new Set(mine.filter((l: { kind: string }) => l.kind === k).map((l: { data: { ids: { run: string } } }) => l.data.ids.run))];
  eq([runsOf("deploy"), runsOf("program"), runsOf("yes")], [["run-lib", null, "run-a"], [`prog-${m.program}`], ["run-a"]], "the runs the lines name");
  const text = readFileSync(join(folder, "traces.jsonl"), "utf8"), spans = text.split("\n").filter(Boolean).flatMap((l) => JSON.parse(l).resourceSpans[0].scopeSpans[0].spans) as { traceId: string; spanId: string; attributes: { key: string; value: { stringValue?: string } }[] }[];
  const acts = spans.filter((s) => s.traceId === tid).map((s) => s.attributes.find((a) => a.key === "loki.act")?.value.stringValue).sort();
  eq(acts, ["deploy", "deploy", "deploy", "deploy", "deploy.program", "deploy.program.take_back", "deploy.take_back", "deploy.take_back", "deploy.take_back", "deploy.take_back", "deploy.yes"], "the acts in the trace");
  eq(new Set(spans.map((s) => s.spanId)).size, spans.length, "each sent once");
  yes(!/Dana|slow-pages|127\.0\.0\.1/.test(text) && !text.includes(T), "a name, a reason, an address or a path left this machine");
});

const programLines = (m: Made) => ledger.settled(ledger.readShip(envs.placeOf(m.home).recordDir)).filter((l: { kind: string }) => l.kind === "program");
const onNow = (m: Made): (string | null)[] => [at(m.repos["lib"]!.dir), at(m.repos["a"]!.dir), at(m.repos["b"]!.dir)];
await leg("P9 stand-in pass: a held step leaves the steps before it in place; after a person accepts it the same command goes on, and moves no step again", async () => {
  const m = await program({ holdCaller: true }), [lib, a, b] = [m.repos["lib"]!, m.repos["a"]!, m.repos["b"]!];
  const r = await deployProgram(m.home, ask(m));
  eq([r.ok, r.waits, r.moved.map((x: { end: string }) => x.end), r.rolled_back], [false, "caller-a", ["accepted", "held", "not reached", "not reached"], []], "the first run");
  eq(onNow(m), [lib.heads[0], a.heads[0], b.before], "the held caller stands on the new library");
  eq(ledger.stepsNow(programLines(m).at(-1), [m.home, a.dir, b.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir))), { ".": "live", "caller-a": "held" }, "what the places hold now");
  const o = await said(() => runDeployCli(["program", m.program, "--target", "web", "--environment", "preview", "--by", "Dana", "--dir", m.home]));
  const held = ledger.standings(envs.placeOf(a.dir).lines).find((s: { target: string; environment: string }) => s.target === "web" && s.environment === "preview");
  yes(held?.state === "held" && o.out.includes(`loki deploy accept --dir "${a.dir}"`) && o.out.includes(`--expected-deploy ${held.deploy}`) &&
    o.out.includes(`loki deploy program ${m.program} --rollback`), `what to do next: ${o.out}`);
  recovering = true;
  eq((await envs.acceptHeld(envs.placeOf(a.dir), { target: "web", environment: "preview", by: "Dana", reason: "seen by hand" })).end, "accepted", "the yes");
  const moves = (d: string): number => ledger.settled(ledger.readShip(envs.placeOf(d).recordDir)).filter((l: { kind: string }) => l.kind === "deploy").length, was = [moves(m.home), moves(a.dir)];
  const on = await deployProgram(m.home, ask(m));
  recovering = false;
  eq([on.ok, on.moved.map((x: { end: string }) => x.end)], [true, ["accepted", "accepted", "accepted", "accepted"]], "it goes on");
  eq([moves(m.home) - was[0]!, moves(a.dir) - was[1]!], [1, 0], "only the last step of the library moved there");
  eq(onNow(m), [lib.heads[1], a.heads[0], b.heads[0]], "all of it is there");
});

await leg("P10 stand-in pass: a change that waits is taken back from where it got to, also after one step was taken back by itself", async () => {
  recovering = false;
  const m = await program({ holdCaller: true }), a = m.repos["a"]!;
  await envs.moveTo(envs.placeOf(a.dir), { target: "web", environment: "preview", commit: a.before }); // held as well: nothing healthy is under the caller
  await deployProgram(m.home, ask(m));
  const stuck = await rollBackProgram(m.home, { ...ask(m), reason: "bad" });
  eq([stuck.ok, stuck.rolled_back.map((x: { end: string }) => x.end)], [false, ["not there", "not there", "refused", "not reached"]], "a caller with nothing to go back to keeps its library");
  yes(stuck.rolled_back[2].say.join(" ").includes("no earlier healthy version"), "the original held caller remains in place and no new move starts");
  eq(at(m.home), m.repos["lib"]!.heads[0], "the library stays under it");
  const n2 = await program({ failSecond: true });
  eq((await deployProgram(n2.home, ask(n2))).rolled_back.length, 2, "a failed step still takes back those before it");
  nothingMoved(n2);
  const held = await rollBackProgram(n2.home, { ...ask(n2), reason: "bad" });
  yes(!held.ok && held.refused.join(" ").includes("health could not be confirmed"), "restored files do not clear a failed health check");
  const caller = n2.repos["b"]!.dir, there = ledger.standings(envs.placeOf(caller).lines).find((r: any) => r.environment === "preview");
  eq([there.state, there.healthy], ["held", false], "the restored caller is held");
  recovering = true;
  yes((await envs.acceptHeld(envs.placeOf(caller), { target: "web", environment: "preview", by: "Dana", reason: "health recovered" })).ok, "accept the healthy baseline");
  recovering = false;
  const none = await rollBackProgram(n2.home, { ...ask(n2), reason: "bad" });
  yes(!none.ok && none.refused.join(" ").includes("there is nothing to take back"), JSON.stringify(none.refused));
  const w = await program();
  yes((await deployProgram(w.home, ask(w))).ok, "deployed");
  yes((await envs.rollBack(envs.placeOf(w.repos["a"]!.dir), { target: "web", environment: "preview", by: "Dana", reason: "alone" })).ok, "one step by itself");
  eq(ledger.stepsNow(programLines(w).at(-1), [w.home, w.repos["a"]!.dir, w.repos["b"]!.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir))), { ".": "live", "caller-a": "gone", "caller-b": "live", "home~contract": "live" }, "the record says which step is not there any more");
  const rest = await rollBackProgram(w.home, { ...ask(w), reason: "the rest" });
  eq([rest.ok, rest.rolled_back.map((x: { end: string }) => x.end)], [true, ["rolled back", "rolled back", "not there", "rolled back"]], "the rest goes back");
  nothingMoved(w);
});

await leg("P11 stand-in pass: a move that is cut off leaves how far it got, a second one is refused while the first runs, and the Hub answers at once and tells the end", async () => {
  const m = await program(), dir = envs.placeOf(m.home).recordDir;
  // another process moves the program: it stops in the second step, whose app does not answer until it is told to
  let hang = true, asked = 0;
  const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async () => { asked++; while (hang) await Bun.sleep(50); return new Response("ok"); } });
  writeFileSync(join(m.repos["a"]!.dir, ".loki", "policies.json"), policy(`http://127.0.0.1:${slow.port}`));
  const bin = join(T, "loki-stand-in");
  writeFileSync(bin, `#!/bin/sh\nshift\nexec "${process.execPath}" -e 'const { runDeployCli } = await import("${src("ship/cli.ts")}"); process.exitCode = await runDeployCli(process.argv.slice(1));' -- "$@"\n`, { mode: 0o755 });
  const { Hono } = await import(join(ROOT, "packages/control-plane/node_modules/hono"));
  const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
  const { mount } = await import(join(ROOT, "packages/control-plane/src/server/routes/ship.ts"));
  const { StartRequests } = await import(join(ROOT, "packages/control-plane/src/server/spawn.ts"));
  const { repoId } = await import(src("util/repo_record.ts"));
  const app = new Hono();
  mount({ app, act: app, db: openDb(join(T, "ship-hub.db")).db, repoDir: m.home, startBin: bin, startWatchMs: 300, requests: new StartRequests(join(T, "requests")), peerIsLoopback: () => true, local: () => true } as never);
  const repo = repoId(m.home).key, call = async (path: string, body?: unknown) => { const r = await app.request(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); return { status: r.status, json: await r.json() as any }; };
  const body = { repo, program: m.program, target: "web", environment: "preview" };
  const started = Date.now(), first = await call("/v1/ship/program", body);
  eq([first.status, first.json.moving, typeof first.json.id], [202, true, "string"], `the answer: ${JSON.stringify(first.json)}`);
  yes(Date.now() - started < 5000, "the Hub waited for the move");
  for (let i = 0; i < 300 && asked === 0; i++) await Bun.sleep(50);
  const mid = programLines(m).at(-1);
  eq([mid.data.end, mid.data.ok, mid.data.moved], ["started", false, [{ step: ".", ship: mid.data.moved[0]?.ship, end: "accepted" }]], "how far it got is on record");
  const page = (await call("/v1/ship/history")).json.repos.find((x: { repo: string }) => x.repo === repo).programs.at(-1);
  eq([page.running, page.now], [true, { ".": "live" }], "the page reads that it runs");
  const second = await deployProgram(m.home, ask(m));
  yes(!second.ok && second.refused.join(" ").includes("wait for it to end"), `a second one: ${JSON.stringify(second.refused)}`);
  eq((await call(`/v1/ship/program/${first.json.id}`)).status, 202, "still moving");
  process.kill(mid.data.pid, "SIGKILL");
  let end = await call(`/v1/ship/program/${first.json.id}`);
  for (let i = 0; i < 100 && end.status === 202; i++) { await Bun.sleep(50); end = await call(`/v1/ship/program/${first.json.id}`); }
  yes(end.status === 409 && end.json.error.includes("was stopped before it ended"), `cut off: ${JSON.stringify(end)}`);
  eq([(await call("/v1/ship/history")).json.repos.find((x: { repo: string }) => x.repo === repo).programs.at(-1).running, programLines(m).length], [false, 1], "cut off, and one line of it");
  hang = false;
  // A started line is no completed deployment. Retry only this exact unfinished program and run the checks again.
  const caller = m.repos["a"]!, p = envs.placeOf(caller.dir), pending = p.lines.at(-1);
  const site = join(p.recordDir, "rehearsal/web.preview.json"), owner = JSON.parse(readFileSync(site, "utf8"));
  eq([pending.data.program_move, pending.data.end, pending.id, pending.commit], [mid.id, "started", owner.id, owner.commit], "the interrupted write belongs to this step");
  const direct = await envs.moveTo(p, { target: "web", environment: "preview", commit: pending.commit });
  yes(!direct.id && direct.refused.length, "a direct command cannot inherit this intent");
  const deny = async (file: string, change: (saved: string) => void, reason: string) => {
    const saved = readFileSync(file, "utf8");
    try {
      change(saved);
      const previous = readFileSync(site, "utf8");
      const refused = await deployProgram(m.home, ask(m));
      yes(!refused.ok && !refused.move_id && refused.refused.length && readFileSync(site, "utf8") === previous, reason);
    } finally { writeFileSync(file, saved); }
  };
  for (const folder of [dir, p.recordDir]) {
    const log = ledger.shipFile(folder), prior = ledger.readShip(folder);
    for (const fault of ["partial", "unterminated", "unsigned"]) await deny(log, (s) => {
      const edited = fault === "partial" ? s + '{"v":1,"id":"unfinished"\n' : fault === "unterminated" ? s.trimEnd()
        : s + JSON.stringify({ ...prior.at(-1), signature: null }) + "\n";
      writeFileSync(log, edited);
      const view = ledger.readShipJournal(folder);
      eq([view.complete, view.lines.filter((l: any) => l.trusted), view.lines], [false, prior, ledger.readShip(folder)], "history is readable but incomplete");
    }, "incomplete journal: " + fault);
    await deny(log, (s) => writeFileSync(log, s.trimEnd().split("\n").at(-1)! + "\n", { flag: "a" }), "duplicate signed intent");
  }
  const member = ledger.shipFile(p.recordDir), setup = join(caller.dir, ".loki/policies.json");
  await deny(member, () => ledger.appendShip(p.recordDir, { ...pending, id: ledger.newShipId(new Date()), kind: "yes" }), "a later action");
  await deny(member, (s) => {
    writeFileSync(member, s.trimEnd().split("\n").slice(0, -1).join("\n") + "\n");
    const { trusted: _, ...intent } = pending;
    ledger.appendShip(p.recordDir, { ...intent, data: { ...pending.data, data: { applied: true } } });
  }, "a step that touched data");
  await deny(setup, () => writeFileSync(setup, policy(GOOD)), "a different target");
  await deny(site, () => writeFileSync(site, JSON.stringify({ ...owner, id: "another" })), "another owner of the same build");
  const spec = join(m.home, ".loki", "milestones", m.program + ".composite", "composite.json");
  await deny(spec, (s) => {
    const { composite_sha256: _, verification: _sig, ...other } = JSON.parse(s);
    other.steps[1].title = "a different signed statement";
    writeFileSync(spec, JSON.stringify(sealProgramComposite(other)));
  }, "an independently re-signed order");
  for (const folder of [dir, p.recordDir]) {
    const file = ledger.shipFile(folder);
    const observed = { v: 1, id: "legacy", kind: "journey", at: mid.at, target: null, environment: null, commit: null, by: null, data: {} };
    writeFileSync(file, JSON.stringify(observed) + "\n" + readFileSync(file, "utf8"));
    yes(!ledger.readShip(folder)[0].trusted, "earlier unsigned observations do not move a build");
  }
  // A coordinator may die after installing a child but before recording it.
  // Swapping the unfinished checkout must not let either direction skip it.
  const metadata = join(m.home, ".loki", "milestones", m.program + ".json");
  const saved = readFileSync(metadata, "utf8"), redirect = JSON.parse(saved);
  const substitute = join(T, "redirected-pending");
  git(m.home, "clone", "-q", caller.dir, substitute);
  git(substitute, "remote", "set-url", "origin", "https://example.invalid/other/pending.git");
  mkdirSync(join(substitute, ".loki"), { recursive: true });
  writeFileSync(join(substitute, ".loki", "policies.json"), readFileSync(setup));
  redirect.repos["caller-a"].path = substitute;
  writeFileSync(metadata, JSON.stringify(redirect));
  try {
    const journals = () => [m.home, caller.dir, m.repos["b"]!.dir, substitute].map(d => envs.placeOf(d).lines.map((l: any) => l.id));
    const before = journals();
    for (const reverse of [false, true]) {
      const blocked = reverse ? await rollBackProgram(m.home, { ...ask(m), reason: "recover" }) : await deployProgram(m.home, ask(m));
      yes(!blocked.ok && !blocked.move_id && blocked.refused.join(" ").includes("checkout"), "the unfinished service cannot be redirected");
      eq(journals(), before, "no side effects on retry or reversal");
    }
  } finally { writeFileSync(metadata, saved); }
  const beforeResume = asked;
  eq((await call("/v1/ship/program", body)).status, 409, "a retry must identify the statement shown by the Hub");
  yes(page.data.composite_sha256 === JSON.parse(readFileSync(spec, "utf8")).composite_sha256, "the Hub shows the signed order");
  let done = await call("/v1/ship/program", { ...body, composite_sha256: page.data.composite_sha256 });
  for (let i = 0; i < 400 && done.status === 202; i++) { await Bun.sleep(50); done = await call(`/v1/ship/program/${done.json.id ?? first.json.id}`); }
  eq([done.status, done.json.move?.moved.map((x: { end: string }) => x.end)], [200, ["accepted", "accepted", "accepted", "accepted"]], `it goes on after the cut: ${JSON.stringify(done.json).slice(0, 300)}`);
  const restored = JSON.parse(readFileSync(site, "utf8"));
  yes(asked > beforeResume && restored.id !== owner.id && restored.commit === owner.commit, "fresh deployment and health check after restart");
  let no = await call("/v1/ship/program", { ...body, program: "prog-none" });
  for (let i = 0; i < 200 && no.status === 202; i++) { await Bun.sleep(50); no = await call(`/v1/ship/program/${no.json.id}`); }
  yes(no.status === 409 && no.json.error.includes("has no signed statement here") && no.json.command.includes("prog-none"), `a refusal: ${JSON.stringify(no)}`);
  eq((await call("/v1/ship/program/rq-none")).status, 404, "an unknown move");
  eq(dir, envs.placeOf(m.home).recordDir, "one record");
  slow.stop(true);
});

await leg("P12 stand-in pass: a step that is live because a newer build was taken off it reads live on the card of the change, and gone once it is taken back itself", async () => {
  const m = await program(), a = m.repos["a"]!, place = { target: "web", environment: "preview" };
  const now = () => ledger.stepsNow(programLines(m).at(-1), [m.home, a.dir, m.repos["b"]!.dir].map((d) => ledger.readShip(envs.placeOf(d).recordDir)));
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  eq((await envs.moveTo(envs.placeOf(a.dir), { ...place, commit: commitFile(a.dir, "// a newer build\n") })).end, "accepted", "the newer build");
  eq(now()["caller-a"], "gone", "under the newer build");
  yes((await envs.rollBack(envs.placeOf(a.dir), { ...place, by: "Dana", reason: "the newer one is bad" })).ok, "the newer build is taken off");
  const again = await deployProgram(m.home, ask(m));
  eq([again.ok, at(a.dir)], [true, a.heads[0]], "put live again");
  eq(now(), { ".": "live", "caller-a": "live", "caller-b": "live", "home~contract": "live" }, "every step");
  yes((await envs.rollBack(envs.placeOf(a.dir), { ...place, by: "Dana", reason: "alone" })).ok, "one step by itself");
  eq([at(a.dir), now()["caller-a"]], [a.before, "gone"], "taken back");
});

await leg("P13 a later failure never rolls back a step already live before this run", async () => {
  const m = await program({ failCaller: true }), commit = m.repos["lib"]!.heads[0]!;
  eq((await envs.moveTo(envs.placeOf(m.home), { target: "web", environment: "preview", commit })).end, "accepted", "the library already runs");
  const r = await deployProgram(m.home, ask(m));
  eq([r.ok, r.rolled_back.length, at(m.home)], [false, 0, commit], "only new moves can be reversed");
});

await leg("P14 a changed target cannot reuse the earlier deployment or take it back in the new place", async () => {
  const m = await program();
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const dir = m.repos["a"]!.dir;
  writeFileSync(join(dir, ".loki", "policies.json"), policy(BAD));
  const check = await rollBackProgram(m.home, { ...ask(m), reason: "wrong place" });
  yes(!check.ok && check.refused.join(" ").includes("changed"), "the old rollback cannot run at a different address");
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.moved[1]?.end !== "accepted", "a healthy build at the old address cannot count as live");
  eq(r.rolled_back, [], "no prior deployment taken back");
});

await leg("P15 a target changed while another repository moves cannot receive the next step", async () => {
  const m = await program(), b = m.repos["b"]!, a = m.repos["a"]!;
  const swap = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    writeFileSync(join(b.dir, ".loki", "policies.json"), policy(BAD));
    return new Response("ok");
  } });
  try {
    writeFileSync(join(a.dir, ".loki", "policies.json"), policy(`http://127.0.0.1:${swap.port}`));
    const r = await deployProgram(m.home, ask(m));
    eq([r.ok, r.moved[2]?.end, r.moved[2]?.ship_id, at(b.dir)], [false, "refused", null, b.before], "the prepared plan did not authorize a changed endpoint");
  } finally { swap.stop(true); }
});

await leg("P16 recovery refuses when another deployment has replaced the step being reversed", async () => {
  const m = await program(), a = m.repos["a"]!, b = m.repos["b"]!;
  const newer = commitFile(a.dir, "// a newer build\n");
  let ready = false, moved = false, blocked = false;
  const swap = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => {
    if (!ready || moved) return new Response("ok");
    moved = true;
    blocked = (await envs.moveTo(envs.placeOf(m.home), { target: "web", environment: "preview", commit: m.repos["lib"]!.before })).refused.join(" ").includes("is moving");
    await envs.moveTo(envs.placeOf(a.dir), { target: "web", environment: "preview", commit: newer });
    return new Response("down", { status: 500 });
  } });
  try {
    writeFileSync(join(b.dir, ".loki", "policies.json"), policy(`http://127.0.0.1:${swap.port}`));
    eq((await envs.moveTo(envs.placeOf(b.dir), { target: "web", environment: "preview", commit: b.before })).end, "accepted", "healthy on this target");
    ready = true;
    const r = await deployProgram(m.home, ask(m));
    eq([r.ok, r.rolled_back[0]?.end, at(a.dir)], [false, "refused", newer], "the newer deployment survives");
    yes(blocked, "the home repository still has the program lock");
    eq(at(m.home), m.repos["lib"]!.heads[0], "the dependency remains in place");
  } finally { swap.stop(true); }
});

await leg("P17 a partial rehearsal cannot describe an entire program as a rehearsal", async () => {
  const m = await program(), dir = m.repos["b"]!.dir;
  const config = JSON.parse(policy(GOOD));
  Object.assign(config.production.targets[0], { provider: "command", command: { deploy: ["echo", "stand-in"], rollback: ["echo", "back"] } });
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify(config));
  const r = await deployProgram(m.home, ask(m));
  yes(!r.ok && r.refused.join(" ").includes("rehearsal"), "refused before mixing providers");
  nothingMoved(m);
});

await leg("P18 a later redeployment of the same commit is a different move", async () => {
  const m = await program(), a = m.repos["a"]!;
  yes((await deployProgram(m.home, ask(m))).ok, "deployed");
  const before = onNow(m);
  eq((await envs.moveTo(envs.placeOf(a.dir), { target: "web", environment: "preview", commit: a.heads[0] })).end, "accepted", "another deployment");
  const back = await rollBackProgram(m.home, { ...ask(m), reason: "old deployment" });
  yes(!back.ok && back.refused.join(" ").includes("deployment"), "this program no longer owns the deployment");
  eq(onNow(m), before, "all steps stay where they are");
});

/** Two real candidate refs. The local part records are fixtures. The joint assertion runs on detached commits. */
const joint = async (url = GOOD, second = GOOD, depFirst = false, ownerReview = false, writers = false) => {
  const root = await mkRepo("root", 0, policy(url), false), dep = await mkRepo("dep", 0, policy(second), false), other = await mkRepo("other", 0, policy(GOOD), false);
  const home = root.dir, goal = "Show both revisions together";
  const spec = createHash("sha256").update(goal).digest("hex"), program = spec.slice(0, 16);
  const branch = ownerReview ? "loki/prog-" + program : "loki/goal";
  const record = join(home, ".loki", "milestones", program + ".json"), dir = record.replace(/\.json$/, ".composite");
  mkdirSync(join(dir, "receipts"), { recursive: true });
  writeFileSync(join(home, "loki.yaml"), `workspaces:
  pair:
    repos:
      - {repo: local/root, path: .${depFirst ? ", after: [local/dep]" : ""}}
      - {repo: local/dep, path: ../${basename(dep.dir)}${depFirst ? "" : ", after: [local/root]"}}
      ${writers ? "" : `- {repo: local/other, path: ../${basename(other.dir)}}`}
    integration:
      proof: {script: check.sh, assertion: "${goal}"}
`);
  const unchanged = writers ? "" : ' && grep -q before "$LOKI_WS_DIR_LOCAL_OTHER/app.js"';
  writeFileSync(join(home, "check.sh"), `if grep -q build app.js && grep -q build "$LOKI_WS_DIR_LOCAL_DEP/app.js"${unchanged}; then echo 'PASS ${goal}'; else echo 'FAIL ${goal}'; exit 1; fi\n`);
  git(home, "add", "loki.yaml", "check.sh");
  if (writers) for (const service of [root, dep]) {
    writeFileSync(join(service.dir, "check-part.sh"), "grep -q build app.js\n");
    git(service.dir, "add", "check-part.sh");
    if (service === dep) {
      git(dep.dir, "commit", "-qm", "fixture standalone check");
      dep.before = git(dep.dir, "rev-parse", "HEAD");
    }
  }
  git(home, "commit", "-qm", "joint test");
  root.before = git(home, "rev-parse", "HEAD");
  if (ownerReview) for (const [name, r] of Object.entries({ root, dep, other })) {
    git(r.dir, "branch", "-M", "main");
    git(r.dir, "remote", "add", "origin", `https://github.com/local/${name}.git`);
  }
  const { workspaceOf } = await import(src("plan/orders.ts")), { verifyWorkspace } = await import(src("plan/integrate.ts"));
  const { readProof } = await import(src("util/label_gate.ts"));
  const sealWriterPart = writers ? await (async () => {
    const { RunBuilder, runIdOf, writeRun } = await import(join(ROOT, "tests/min/fixtures/improve/runs.ts"));
    const { computeReceiptHash } = await import(src("engine10/verify_cmd.ts"));
    const { proofBlock } = await import(src("util/label_gate.ts"));
    const { loadSigningKey, signReceipt } = await import(src("util/receipt_signer.ts"));
    return (dir: string, i: number, base_sha: string, head_sha: string) => {
      const run_id = runIdOf(i + 1, "a018"), tree = git(dir, "rev-parse", head_sha + "^{tree}"), verdict = "VERIFIED";
      const log = new RunBuilder(run_id).started().intake(spec, { task: goal, base_sha });
      const eventsHash = () => createHash("sha256").update(log.events.map(e => JSON.stringify(e)).join("\n") + "\n").digest("hex");
      const proof = proofBlock([{ id: "check-part.sh", reading: "old-test", author: "old", before: "assertion", standin: "not needed",
        after: "pass", statement: { text: "grep -q build app.js", line: 1 }, rests_on: { kept: ["app.js"], invented: [] }, kept_lines_ran: null }], { defects: [], tree });
      const body = { schema: "loki.v10.receipt/1", run_id, base_sha, head_sha, tree, proof, verdict,
        events_sha256: eventsHash(), time: { stages: {} } };
      const receipt_sha256 = computeReceiptHash(body), verification = signReceipt(run_id, receipt_sha256), kid = verification.kid;
      const data = JSON.stringify({ ...body, receipt_sha256, verification });
      log.add("receipt.sealed", "seal", { verdict, signed: true, kid, receipt_sha256, path: `.loki/runs/${run_id}/receipt.json` });
      log.completed(verdict);
      const events_sha256 = eventsHash();
      log.add("log.sealed", null, { tampered: false, kid, events_sha256,
        sig: signReport(null, Buffer.from(events_sha256 + ":false"), loadSigningKey(false)!).toString("base64url") });
      writeRun(join(dir, ".loki", "runs"), run_id, { events: log.events, receiptRaw: data });
      return { data, run_id };
    };
  })() : undefined;
  const ws = workspaceOf(home, process.env, "pair");
  yes(ws && !ws.outside.length && !ws.missing.length, "all declared checkouts");
  const decision = ownerReview ? await (async () => {
    const rg = await import(src("plan/record.ts")), plan = await import(src("plan/ledger.ts"));
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const local = { owner: "owner", request_ref: writers ? randomUUID() : "2d9bf381-37fd-4dac-84f6-a613ef4d13bd",
      checkout_sha256: hash(realpathSync(home)), goal_sha256: spec };
    const observer = writers ? { public_key: "a".repeat(64), max_age_s: 120, min_samples: 2, target: "web", environment: "preview" } : undefined;
    const outcome = rg.outcomeInput({ goal_sha256: spec, owner: writers ? "orders-operator" : "owner",
      request_ref: writers ? "req-" + local.request_ref : local.request_ref,
      metric: "missed_updates", baseline: 1, direction: "decrease", target: 0, window_seconds: 60, ...(observer ? { observer } : {}) }, spec);
    const writerPin = writers ? rg.workspaceWriterDigest([
      { alias: ".", host: "github.com", repo: "local/root", base_ref: "refs/heads/main", base_sha: root.before, start_sha: root.before },
      { alias: "dep", host: "github.com", repo: "local/dep", base_ref: "refs/heads/main", base_sha: dep.before, start_sha: dep.before },
    ]) : null;
    if (writers) yes(writerPin, "exact writer roster");
    const request = { ...local, ...(writerPin ? { assignment: { owner: outcome.owner, request_ref: outcome.request_ref,
      expectation_sha256: rg.outcomeId(outcome), assignment_sha256: hash("local terminal worker"), workspace_sha256: writerPin } } : {}) };
    const p = rg.openProgram(home, goal, undefined, request);
    git(home, "branch", branch);
    rg.addAcceptance(p, 0, [{ text: goal }]);
    plan.freezeLines(p, "owner review");
    const orders = [{ id: "root", title: "Root build", slice: "Update producer" },
      { id: "dep", title: "Read the new result", slice: "Update consumer", depends_on: ["root"] }];
    const wave = rg.addProgramWave(p, orders);
    wave.parts.root.repo = ".";
    wave.parts.dep.repo = "dep";
    const at = rg.nowIso(), product = { parts: [{ name: "Order", lines: ["L1"], must_do: [goal] }] }, technical = { orders };
    Object.assign(p.rec, { first_opened: at, branch, base_branch: "main", wanted: "held",
      workspace: { name: ws.name, home: ws.home, revision: ws.revision, members: { dep: "local/dep", ...(!writers ? { other: "local/other" } : {}) } },
      plan: { at, product, technical, depth: { level: "light", reason: "joint", by: "rule" },
        sha256: hash(JSON.stringify([product, technical])), shown: { at, on: "record", waits: true, until: null } } });
    const scope = rg.captureWorkspaceApproval(home, p.rec);
    yes(scope?.members.length === (writers ? 2 : 3), "all reviewed heads");
    p.rec.workspace_approval = scope;
    p.rec.workspace_heads = Object.fromEntries(scope.members.map((m: { alias: string; start_sha: string }) => [m.alias, m.start_sha]));
    p.rec.workspace_advances = [];
    plan.ask(p, { kind: "plan", text: "Review the service and consumer" });
    rg.writeProgram(p.path, p.rec);
    const revision = hash(JSON.stringify([p.rec.plan, scope]));
    yes(outcome, "canonical success agreement");
    eq(rg.recordPlanAnswer(p.path, spec, revision, "go", "the owner in the Loki Hub",
      (r: typeof p.rec) => hash(JSON.stringify([r.plan, r.workspace_approval])), { outcome }), "ok", "owner decision");
    const opened = rg.readProgram(home, goal);
    yes(plan.applyAnswers(opened).go, "only the applied decision is signed");
    eq(rg.bindExecutionOutcome(opened), null, "execution owns the reviewed agreement before either service changes");
    const rec = opened.rec, expected = rg.outcomeId(outcome);
    eq([(await rg.programOutcome(opened))?.id, rec.outcome_boundary], [expected, expected], "agreement and execution boundary");
    const approval = rg.hubApproval(rec, expected);
    eq(approval?.approved_revision, revision, "signed revision of the owner decision");
    return { rec, statement: { expectation_sha256: expected, goal_context: { opened_at: at, plan_sha256: rec.plan.sha256,
      frozen_sha256: rec.frozen.sha256, workspace_approval: scope, ...approval } } };
  })() : null;
  const changed = [root, dep].map((r, i) => {
    git(r.dir, "branch", "-M", "main");
    if (decision && !i) git(r.dir, "checkout", "-q", branch);
    else git(r.dir, "checkout", "-qb", branch);
    const part = i ? "dep" : "root", name = i ? "dep" : ".";
    const before = git(r.dir, "rev-parse", "HEAD");
    if (writers) eq(spawnSync("sh", ["check-part.sh"], { cwd: r.dir }).status, 1, "the writer's base fails its standalone assertion");
    const head = commitFile(r.dir, "// build " + part);
    if (writers) eq(spawnSync("sh", ["check-part.sh"], { cwd: r.dir }).status, 0, "the approved writer head passes");
    if (decision) {
      eq(before, decision.rec.workspace_heads[name], "checked out the reviewed head for " + name);
      eq(git(r.dir, "rev-parse", "HEAD^"), before, "advanced the reviewed branch for " + name);
      decision.rec.workspace_advances.push({ alias: name, before, after: head });
      decision.rec.workspace_heads[name] = head;
    }
    git(r.dir, "checkout", "-q", "main");
    const sealed = sealWriterPart?.(r.dir, i, before, head);
    const receipt = "receipts/" + part + ".json", data = sealed?.data ?? JSON.stringify({ verdict: "VERIFIED", head_sha: head, proof: { candidates: [
      { id: "local.test", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }
    ] } });
    writeFileSync(join(dir, receipt), data);
    const proofs = [{ part, phase: null, verdict: "VERIFIED", proof: readProof(JSON.parse(data)), receipt, receipt_sha256: createHash("sha256").update(data).digest("hex") }];
    return { member: { dir: r.dir, id: "local/" + part, key: name, base: r.before, head }, run_id: sealed?.run_id,
      step: { ...step(name, head), ...(writers ? { origin: "local/" + part } : {}), branch, base: "main", name, proofs, head, owners: [] as string[] },
      saved: { path: r.dir, branch, base_branch: "main", label_on: { base: r.before, tree: head } } };
  });
  const members = changed.map(c => c.member);
  if (!writers) members.push({ dir: other.dir, id: "local/other", key: "other", base: other.before, head: other.before });
  const got = await verifyWorkspace(ws, members, join(T, "joint-check"), async (cwd: string, cmd: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
  });
  eq(got.check.exitCode, 0, got.evidence.held ?? "verified joint check");
  const workspace = { ...got.evidence, pull_requests: false, goal_verdict: "VERIFIED" };
  const body = { run_id: "prog-" + program, goal_sha256: spec, steps: changed.map((c) => c.step), rollback_order: ["dep", "."], calls: [], interface_tests: [], workspace };
  if (depFirst) { body.steps.reverse(); body.rollback_order.reverse(); }
  const parts = Object.fromEntries(changed.map(({ step: s, run_id }) => [s.proofs[0]!.part, { state: "done", repo: s.name,
    ...(run_id ? { run_id } : {}), result: { head_sha: s.head, verdict: "VERIFIED" } }]));
  const saved = { ...changed[0]!.saved, complete: true, spec_sha256: spec, goal, repos: { dep: changed[1]!.saved }, waves: [{ parts }], workspace_result: workspace,
    workspace: { name: ws.name, revision: ws.revision, home: ws.home, members: { dep: "local/dep", ...(!writers ? { other: "local/other" } : {}) } } };
  if (decision) {
    for (const [name, built] of Object.entries(parts)) Object.assign(decision.rec.waves[0].parts[name], built);
    Object.assign(saved, { ...decision.rec, ...saved, waves: decision.rec.waves });
    Object.assign(body, decision.statement);
  }
  const write = (b = body, r = saved) => {
    const sealed = sealProgramComposite(b);
    writeFileSync(record, JSON.stringify(r));
    writeFileSync(join(dir, "composite.json"), JSON.stringify(sealed));
    return sealed;
  };
  eq(write().verdict, "VERIFIED", "fixture outcome");
  return { home, dep, other, branch, body, saved, write, ask: { program, target: "web", environment: "preview", by: "Dana" } };
};

await leg("P18b workspace delivery retains the owner's approved service identities and starting commits", async () => {
  const m = await joint(GOOD, GOOD, false, true);
  const read = () => readProgramBuilds(m.home, m.ask, process.env, { target: "web", inspected: new Map() });
  const ready = await read();
  eq(ready.refused, [], "reviewed heads advanced to the jointly proven descendants");
  yes(ready.workspace && !ready.workspace.hold(), "workspace current before delivery");
  git(m.other.dir, "checkout", "-qb", "same-bytes-other-branch");
  yes(ready.workspace.hold() && (await read()).refused.length, "a moved dependency ref remains held with identical bytes");
  git(m.other.dir, "checkout", "-q", "main");
  git(m.dep.dir, "remote", "set-url", "origin", "https://another.invalid/local/dep.git");
  yes(ready.workspace.hold() && (await read()).refused.length, "same slug on a different host cannot receive a move");
  git(m.dep.dir, "remote", "set-url", "origin", "https://github.com/local/dep.git");
  // Keep both endpoints intact. The invented intermediate commit really
  // exists in dep but was never merged into the signed candidate.
  git(m.dep.dir, "checkout", "-qb", "unmerged-history");
  const unmerged = commitFile(m.dep.dir, "// separate change");
  git(m.dep.dir, "checkout", "-q", "main");
  for (const damage of ["missing advances", "different predecessor", "unmerged intermediate commit",
    "record ends at reviewed base", "missing agreement boundary"]) {
    const saved = structuredClone(m.saved) as any;
    if (damage === "missing advances") delete saved.workspace_advances;
    if (damage === "different predecessor") saved.workspace_advances[1].before = m.other.before;
    if (damage === "unmerged intermediate commit") {
      const dep = saved.workspace_advances.pop();
      saved.workspace_advances.push({ ...dep, after: unmerged }, { ...dep, before: unmerged });
    }
    if (damage === "record ends at reviewed base") {
      const removed = saved.workspace_advances.pop();
      saved.workspace_heads[removed.alias] = removed.before;
    }
    if (damage === "missing agreement boundary") delete saved.outcome_boundary;
    m.write(m.body, saved);
    yes((await read()).refused.length, damage + " cannot authorize the signed result");
  }
  // An additional ref at the same commit cannot replace the branch whose
  // starting point the owner reviewed, even when both records name that ref.
  const alternate = "loki/prog-" + (m.ask.program === "a".repeat(16) ? "b" : "a").repeat(16);
  git(m.dep.dir, "branch", alternate, m.branch);
  const redirected = structuredClone(m.saved), redirectedBody = structuredClone(m.body);
  redirected.repos.dep.branch = alternate;
  redirectedBody.steps[1]!.branch = alternate;
  eq(m.write(redirectedBody, redirected).verdict, "VERIFIED", "unchanged proof with a substituted program branch");
  yes((await read()).refused.length, "a different program branch at the same commit lacks owner consent");
  for (const drift of ["start_sha", "base_sha", "base_ref", "host"]) {
    const saved = structuredClone(m.saved), body = structuredClone(m.body);
    const change = (member: Record<string, string>) => { member[drift] = drift === "host" ? "another.invalid" :
      drift === "base_ref" ? "refs/heads/other" : "e".repeat(40); };
    change((saved as any).workspace_approval.members[1]);
    change((body as any).goal_context.workspace_approval.members[1]);
    m.write(body, saved);
    yes((await read()).refused.length, "identical substituted " + drift + " in the local file and signed statement is not consent");
  }
  m.write();
  eq((await read()).refused, [], "original decision and exact origins restored");
});

await leg("P18w delegated writer rehearsal requires the retained exact Hub terminal scope", async () => {
  const { planProgram, programMeasurement } = await import(src("ship/program_deploy.ts"));
  const { workspaceWriterHeadsDigest } = await import(src("util/composite_seal.ts"));
  const { readInstalledWriterArchive } = await import(src("ship/providers.ts"));
  const m = await joint(GOOD, GOOD, false, true, true);
  const compositePath = join(m.home, ".loki", "milestones", m.ask.program + ".composite", "composite.json");
  const file = readFileSync(compositePath), body = JSON.parse(file.toString("utf8"));
  const workspace_sha256 = body.goal_context.workspace_sha256;
  const heads_sha256 = workspaceWriterHeadsDigest(workspace_sha256, body.goal_context.workspace_approval, body.workspace, body.steps);
  yes(heads_sha256, "two verified writer heads");
  const saved = JSON.parse(readFileSync(join(m.home, ".loki", "milestones", m.ask.program + ".json"), "utf8"));
  const expected = { assignment_sha256: saved.hub_request.assignment.assignment_sha256, workspace_sha256, heads_sha256,
    composite_sha256: createHash("sha256").update(file).digest("hex") };
  const receipt = { item_id: "q-" + randomUUID(), result_sha256: "b".repeat(64) };
  const artifacts = body.goal_context.workspace_approval.members.map(({ alias, repo }: { alias: string; repo: string }) => {
    const step = body.steps.find((s: { name: string }) => s.name === alias);
    const cwd = step.name === "." ? m.home : m.dep.dir;
    const archived = spawnSync("git", ["archive", "--format=tar", step.head], { cwd });
    eq(archived.status, 0, "exact protected commit archives locally");
    const archive = archived.stdout;
    return { repo, head: step.head, tree: git(cwd, "rev-parse", step.head + "^{tree}"),
      archive_sha256: createHash("sha256").update(archive).digest("hex"), archive };
  });
  const protectedReceipt = createHash("sha256").update(JSON.stringify(artifacts.map(({ archive, ...pin }: { archive: Buffer }) => pin))).digest("hex");
  let state: "planned" | "merged" | undefined = undefined;
  const stageReviews = { preview: "6".repeat(64), staging: "7".repeat(64) };
  let reviews: Partial<typeof stageReviews> | undefined;
  let current = true;
  const authority = (pin: unknown) => current && JSON.stringify(pin) === JSON.stringify(expected) ? {
    ...receipt, ...(state ? { protected: { state, receipt_sha256: protectedReceipt, members: artifacts, reviews } } : {}),
  } : null;
  const request = { ...m.ask, by: "owner", composite_sha256: body.composite_sha256 };
  for (const [name, dir] of [["root", m.home], ["dep", m.dep.dir]]) {
    const path = join(dir, ".loki", "policies.json"), config = JSON.parse(policy(GOOD));
    config.production.targets[0].url = Object.fromEntries(["preview", "staging", "production"].map(e => [e, `${GOOD}/${name}/${e}`]));
    writeFileSync(path, JSON.stringify(config));
  }
  const env = { ...process.env, LOKI_TRACE_ENDPOINT: undefined, LOKI_OTEL_ENDPOINT: undefined, LOKI_TRACE_FILE: undefined };
  const review = { target: "web", inspected: new Map() };
  const retained = await readProgramBuilds(m.home, request, env, review, authority);
  eq(retained.refused, [], "exact Hub terminal receipt and valid workspace");
  current = false;
  yes(retained.workspace?.hold()?.includes("terminal receipt"), "reopen authority after read");
  current = true;
  yes(!(await deployProgram(m.home, request, env)).ok, "CLI defaults cannot move a writer group");
  yes(!(await planProgram(m.home, request, env, authority)).ok, "terminal result without a protected group is evidence only");
  state = "planned";
  yes((await planProgram(m.home, request, env, authority)).ok, "protected plan is inspectable before its merge");
  yes(!(await deployProgram(m.home, request, env, authority)).ok, "a planned group cannot install archives");
  state = "merged";
  reviews = {};
  yes(!(await deployProgram(m.home, request, env, authority)).ok, "merged bytes do not replace the current stage review");
  reviews = stageReviews;
  yes(!(await deployProgram(m.home, { ...request, by: "Dana" }, env, authority)).ok, "the protected rehearsal never attributes a move to an arbitrary actor");
  yes(!(await deployProgram(m.home, request, env, () => ({ ...receipt, result_sha256: "wrong" }))).ok, "invalid terminal journal result");
  yes(!(await deployProgram(m.home, { ...request, environment: "production" }, env, authority)).ok, "production denied");
  yes(!(await deployProgram(m.home, { ...request, environment: "staging" }, env, authority)).ok, "no staging before the preview is installed");
  yes(!(await deployProgram(m.home, { ...request, composite_sha256: undefined }, env, authority)).ok, "the command must name the reviewed composite");
  eq([at(m.home), at(m.dep.dir)], [null, null], "refused paths wrote no preview");

  const candidate = body.steps.find((s: any) => s.name === "dep").head;
  git(m.dep.dir, "update-ref", "refs/heads/main", candidate, m.dep.before);
  yes(!(await deployProgram(m.home, request, env, authority)).ok, "even a base advanced to the verified head is outside the exact writer review");
  git(m.dep.dir, "update-ref", "refs/heads/main", m.dep.before, candidate);
  const raw = readFileSync(compositePath, "utf8");
  writeFileSync(compositePath, raw + "\n");
  yes(!(await deployProgram(m.home, request, env, authority)).ok, "the canonical signature alone does not match different terminal bytes");
  writeFileSync(compositePath, raw);

  const preview = await deployProgram(m.home, request, env, authority);
  yes(preview.ok && preview.rehearsal && preview.move_id, "only the exact full group opens local preview " + JSON.stringify(preview.refused));
  eq([at(m.home), at(m.dep.dir)], [body.steps.find((s: any) => s.name === ".").head, candidate], "both verified heads on local preview");
  for (const [i, cwd] of [m.home,m.dep.dir].entries()) {
    const record = envs.placeOf(cwd).recordDir;
    const installed = readInstalledWriterArchive(record, "web", "preview");
    const pin = artifacts[i]!;
    eq([installed?.commit, installed?.tree, installed?.receipt_sha256, installed?.archive_sha256],
      [pin.head, pin.tree, protectedReceipt, pin.archive_sha256], "installed archive binds the signed protected group");
    yes(installed?.archive.equals(pin.archive), "provider readback reads the actual private installed bytes");
  }
  const readback = await planProgram(m.home, request, env, authority);
  eq([readback.ok, readback.authorized, readback.confirmed_move], [true, false, preview.move_id], "lost reply reopens original complete signed move");
  const reviewed = ledger.readShip(envs.placeOf(m.home).recordDir).filter((line: { id: string }) => line.id === preview.move_id);
  yes(reviewed.length > 1 && reviewed.every((line: { data: Record<string, unknown> }) =>
    line.data.writer_review_sha256 === stageReviews.preview), "the started, progress and completed records bind this stage's review");
  reviews = { preview: stageReviews.staging, staging: "8".repeat(64) };
  eq((await planProgram(m.home, request, env, authority)).confirmed_move, undefined, "a valid but stale review cannot claim the exact deployed archive");
  yes(!(await deployProgram(m.home, request, env, authority)).ok, "a mismatched review cannot redeploy an existing archive");
  reviews = stageReviews;
  eq((await deployProgram(m.home, request, env, authority)).move_id, preview.move_id, "exact rehearsal retry never redeploys");
  const measurement = { ...request, move: preview.move_id };
  const view = await programMeasurement(m.home, measurement, env, undefined, undefined, authority);
  eq([view.boundary.scope, view.boundary.release_sha256, view.observation], ["rehearsal", protectedReceipt, "pending"],
    "authoritative local cohort binds the protected release and has no observation yet");
  const depRecord = envs.placeOf(m.dep.dir).recordDir;
  const served = readInstalledWriterArchive(depRecord, "web", "preview")!;
  const artifact = join(depRecord, "rehearsal", `writer-${served.deployment}.tar`);
  writeFileSync(artifact, Buffer.from("unrelated installed bytes"));
  try {
    eq(readInstalledWriterArchive(depRecord, "web", "preview"), null, "changed installation bytes are rejected");
    eq((await planProgram(m.home, request, env, authority)).confirmed_move, undefined, "no terminal replay for changed bytes");
    eq(await programMeasurement(m.home, measurement, env, undefined, undefined, authority).then(() => "allowed", () => "held"),
      "held", "a healthy URL cannot mask a changed protected archive");
  } finally { writeFileSync(artifact, served.archive); }
  yes(!(await deployProgram(m.home, { ...request, environment: "staging" }, env, authority)).ok, "healthy local preview does not replace an agreed observation");
  current = false;
  eq((await planProgram(m.home, request, env, authority)).confirmed_move, undefined, "revoked terminal scope cannot claim lost reply");
  eq(await programMeasurement(m.home, measurement, env, undefined, undefined, authority).then(() => "allowed", () => "held"),
    "held", "revoked writer receipts cannot reopen measurement or repair");
});

await leg("P18s a single assigned repository needs its exact terminal receipt and protected archive through preview and staging", async () => {
  const { planProgram, programMeasurement, writerTerminalDigest } = await import(src("ship/program_deploy.ts"));
  const { readInstalledWriterArchive } = await import(src("ship/providers.ts"));
  const rg = await import(src("plan/record.ts")), plan = await import(src("plan/ledger.ts"));
  const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const m = await joint(GOOD, GOOD, false, true, true);
  const home = m.home, goal = "Independently review the original order service";
  // P18w deployed under the same origin name, and a deploy record follows that name (util/repo_record.ts), not the folder. Start this project's own.
  rmSync(envs.placeOf(home).recordDir, { recursive: true, force: true });
  const goal_sha256 = rg.programKey(goal), program = goal_sha256.slice(0, 16), request_ref = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const observer = { public_key: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    max_age_s: 120, min_samples: 1, target: "web", environment: "staging" };
  const outcome = rg.outcomeInput({ goal_sha256, owner: "orders-operator", request_ref: "req-" + request_ref,
    metric: "missed_updates", baseline: 1, direction: "decrease", target: 0, window_seconds: 1, observer }, goal_sha256)!;
  const expectation_sha256 = rg.outcomeId(outcome), assignment_sha256 = hash("one assigned terminal worker");
  const request = { owner: "owner", request_ref, goal_sha256, checkout_sha256: hash(realpathSync(home)),
    assignment: { owner: outcome.owner, request_ref: outcome.request_ref, expectation_sha256, assignment_sha256 } };
  const p = rg.openProgram(home, goal, undefined, request);
  rg.addAcceptance(p, 0, [{ text: goal }]);
  plan.freezeLines(p, "owner review");
  const original = m.body.steps.find(s => s.name === ".")!, proof = original.proofs[0]!;
  const source = join(home, ".loki", "milestones", m.ask.program + ".composite", proof.receipt);
  const child = readFileSync(source), childRec = JSON.parse(child.toString("utf8"));
  const branch = "loki/prog-" + program, step = { ...original, branch };
  git(home, "branch", branch, step.head);
  const base = git(home, "rev-parse", "refs/heads/main");
  const orders = [{ id: proof.part, title: "Order service", slice: goal }];
  rg.addProgramWave(p, orders);
  const { run_id } = childRec;
  const builtPart = { state: "done", run_id, result: { verdict: "VERIFIED", head_sha: childRec.head_sha } };
  const atTime = rg.nowIso(), product = { parts: [{ name: "Order", lines: ["L1"], must_do: [goal] }] }, technical = { orders };
  Object.assign(p.rec, { first_opened: atTime, branch, base_branch: "main", wanted: "held",
    plan: { at: atTime, product, technical, depth: { level: "light", reason: "single", by: "rule" },
      sha256: hash(JSON.stringify([product, technical])), shown: { at: atTime, on: "record", waits: true, until: null } } });
  plan.ask(p, { kind: "plan", text: "Review the exact one-repository scope" });
  rg.writeProgram(p.path, p.rec);
  const revision = (r: typeof p.rec) => hash(JSON.stringify(r.plan));
  eq(rg.recordPlanAnswer(p.path, goal_sha256, revision(p.rec), "go", "the owner in the Loki Hub", revision, { outcome }),
    "ok", "exact original owner approval");
  const opened = rg.readProgram(home, goal)!;
  yes(plan.applyAnswers(opened).go, "owner consent applied");
  eq(rg.bindExecutionOutcome(opened), null, "execution owns that agreement");
  const rec = opened.rec;
  Object.assign(rec.waves[0]!.parts[proof.part], builtPart);
  Object.assign(rec, { complete: true, label_on: { base, tree: step.head } });
  rg.writeProgram(p.path, rec);
  const approval = rg.hubApproval(rec, expectation_sha256);
  yes(approval, "original agreement survives single sealing");
  const sealed = sealProgramComposite({ run_id: "prog-" + program, goal_sha256, expectation_sha256, steps: [step],
    rollback_order: ["."], calls: [], interface_tests: [], goal_context: { ...approval, opened_at: atTime,
      plan_sha256: rec.plan!.sha256, frozen_sha256: rec.frozen!.sha256 } });
  eq(sealed.verdict, "VERIFIED", "verified original child's exact tree sealed with goal");
  const dir = p.path.replace(/\.json$/, ".composite");
  mkdirSync(join(dir, "receipts"), { recursive: true });
  writeFileSync(join(dir, proof.receipt), child);
  const text = JSON.stringify(sealed);
  writeFileSync(join(dir, "composite.json"), text);
  const config = JSON.parse(policy(GOOD));
  config.production.targets[0].url = Object.fromEntries(["preview", "staging", "production"].map(e => [e, `${GOOD}/single/${e}`]));
  writeFileSync(join(home, ".loki", "policies.json"), JSON.stringify(config));
  const env = { ...process.env, GH_HOST: "github.com", LOKI_TRACE_ENDPOINT: undefined, LOKI_OTEL_ENDPOINT: undefined, LOKI_TRACE_FILE: undefined };
  const ask = { program, by: "owner", target: "web", environment: "preview" as const, composite_sha256: String(sealed.composite_sha256) };
  const pin = { assignment_sha256, scope_kind: "single_repository" as const,
    single_sha256: rg.singleWriterDigest({ alias: ".", host: "github.com", repo: "local/root", base_ref: "refs/heads/main",
      base_sha: base, start_sha: base, head: step.head })!, composite_sha256: hash(text) };
  const receipt = { item_id: "q-" + randomUUID(), result_sha256: hash("completed request") };
  eq(writerTerminalDigest(pin, receipt.item_id, receipt.result_sha256),
    hash(JSON.stringify(["loki.goal.writer-terminal/1", pin, receipt.item_id, receipt.result_sha256])), "distinct canonical single receipt");
  const archived = spawnSync("git", ["archive", "--format=tar", step.head], { cwd: home });
  eq(archived.status, 0, "exact one-commit archive");
  const archive = archived.stdout, archive_sha256 = hash(archive);
  const member = { repo: "local/root", head: step.head, tree: childRec.tree, archive_sha256, archive };
  const receipt_sha256 = hash("protected one-repository group"), reviews = { preview: hash("preview"), staging: hash("staging") };
  let state: "planned" | "merged" = "planned", exact = true, members = [member];
  const authority = (got: unknown) => exact && JSON.stringify(got) === JSON.stringify(pin) ? {
    ...receipt, protected: { receipt_sha256, state, members, ...(state === "merged" ? { reviews } : {}) },
  } : null;
  const review = await planProgram(home, ask, env, authority);
  yes(review.ok && review.workspace === null, "one real repo can be reviewed without a synthetic workspace");
  eq(review.steps.map(({ service, commit }) => [service, commit]), [["local/root", step.head]],
    "Hub can corroborate the exact protected repo and head from the plan");
  yes(!(await deployProgram(home, ask, env, authority)).ok, "planned archive cannot install");
  state = "merged";
  yes(!(await deployProgram(home, ask, env)).ok, "ordinary direct command has no terminal authority");
  yes(!(await deployProgram(home, { ...ask, environment: "production" }, env, authority)).ok, "production held");
  yes(!(await deployProgram(home, { ...ask, environment: "staging" }, env, authority)).ok, "preview prerequisite");
  members = [member, member];
  yes(!(await deployProgram(home, ask, env, authority)).ok, "extra archive cannot enter single scope");
  members = [member];
  const preview = await deployProgram(home, ask, env, authority);
  yes(preview.ok && preview.rehearsal && preview.move_id, "exact isolated archive preview " + JSON.stringify(preview.refused));
  const stagingAsk = { ...ask, environment: "staging" as const };
  const staging = await deployProgram(home, stagingAsk, env, authority);
  yes(staging.ok && staging.rehearsal && staging.move_id, "exact preview authorizes local staging " + JSON.stringify(staging.refused));
  const installed = readInstalledWriterArchive(envs.placeOf(home).recordDir, "web", "staging");
  yes(installed?.archive.equals(archive), "actual installed bytes match one protected archive");
  const measurement = { ...stagingAsk, move: staging.move_id! };
  eq((await programMeasurement(home, measurement, env, undefined, undefined, authority)).boundary.release_sha256,
    receipt_sha256, "observer boundary binds protected one-repository release");
  // The Hub's collector holds no writer authority: a window it finds for an assigned goal records nothing.
  const { collectProgramOutcome, outcomeInbox } = await import(src("ship/program_deploy.ts"));
  const { outcomeMessage } = await import(src("ship/business_outcome.ts"));
  const open = await programMeasurement(home, measurement, env, undefined, undefined, authority);
  const start = Date.now();
  await Bun.sleep(1100);
  const fields = { schema: "loki.outcome-window/1" as const, boundary_sha256: open.boundary.boundary_sha256, generation: open.next_generation,
    started_at: new Date(start).toISOString(), ended_at: new Date(start + 1000).toISOString(), observed_at: new Date().toISOString(),
    samples: 1, value: 0, complete: true as const };
  const inbox = outcomeInbox(home, program, env).path;
  mkdirSync(join(inbox, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(inbox, JSON.stringify({ ...fields, signature: signReport(null, Buffer.from(outcomeMessage(fields)), privateKey).toString("hex") }), { mode: 0o600 });
  const journal = () => readFileSync(ledger.shipFile(envs.placeOf(home).recordDir), "utf8"), before = journal();
  eq((await collectProgramOutcome(home, program, env))?.state, "refused", "a collected window cannot speak for an assigned writer");
  eq(journal(), before, "nothing is admitted");
  rmSync(inbox);
  exact = false;
  eq(await programMeasurement(home, measurement, env, undefined, undefined, authority).then(() => "allowed", () => "held"),
    "held", "revoked terminal scope cannot observe an installed archive");
});

await leg("P19 workspace delivery needs the current verified joint result, even for preview", async () => {
  const m = await joint(), accepted: string[] = [];
  const read = () => readProgramBuilds(m.home, m.ask, process.env);
  eq((await read()).refused, [], "the checked commits are eligible");
  const reject = async (why: string) => { if (!(await read()).refused.length) accepted.push(why); };
  const change = async (why: string, f: (body: typeof m.body, saved: typeof m.saved) => void) => {
    const body = structuredClone(m.body), saved = structuredClone(m.saved);
    f(body, saved);
    if (why !== "old saved vector") saved.workspace_result = body.workspace;
    m.write(body, saved);
    await reject(why);
  };
  await change("unfinished goal", (_, r) => { r.complete = false; });
  await change("unproven goal", (b, r) => { b.workspace.goal_verdict = r.workspace_result.goal_verdict = "NOT_PROVEN"; });
  await change("wrong goal", (_, r) => { r.goal = "new goal"; });
  await change("old saved vector", (_, r) => { r.workspace_result.members[1].head = r.workspace_result.members[1].base; });
  await change("other saved service", (_, r) => { r.workspace.members.other = "local/fourth"; });
  await change("stale label", (_, r) => { r.repos.dep.label_on.tree = r.repos.dep.label_on.base; });
  await change("wrong saved branch", (_, r) => { r.repos.dep.branch = "main"; });
  await change("unknown member", (b) => { b.workspace.members[1].id = ""; });
  await change("missing member", (b) => { b.workspace.members.pop(); });
  await change("missing proof", (b) => { b.steps[1]!.proofs = []; });
  await change("borrowed proof", (b) => { b.steps[1]!.proofs = b.steps[0]!.proofs; });
  await change("swapped parts", (b) => { [b.steps[1]!.proofs, b.steps[0]!.proofs] = [b.steps[0]!.proofs, b.steps[1]!.proofs]; });
  await change("empty checks", (b) => { b.workspace.observations = []; });
  await change("one member only", (b) => { b.workspace.proof.essential.pop(); b.workspace.observations.pop(); });
  await change("wrong final commit vector", (b) => { b.workspace.observations[1].commits["local/dep"] = b.workspace.members[1].base; });
  await change("wrong output hash", (b) => { b.workspace.observations[1].output_sha256 = "0".repeat(64); });
  await change("unnamed service", (b) => { Object.assign(b, { interface_tests: [{ needs: [".", "missing"], line: "x", passed: true }] }); });
  await change("expansion without a matching step", (b) => { b.workspace.members[0].expanded = b.workspace.members[0].base; });
  await change("steps violate the configured order", (b) => { b.steps.reverse(); b.rollback_order.reverse(); });
  await change("wrong rollback order", (b) => { b.rollback_order.reverse(); });
  const red = structuredClone(m.body);
  red.workspace.held = "the assertion failed";
  eq(m.write(red, { ...m.saved, workspace_result: red.workspace }).verdict, "NOT_PROVEN", "the signature records a failure");
  if ((await deployProgram(m.home, m.ask)).ok || at(m.home) || at(m.dep.dir)) accepted.push("deployed a signed hold");
  m.write();
  git(m.dep.dir, "branch", "-f", m.branch, m.dep.before);
  await reject("moved program branch");
  git(m.dep.dir, "branch", "-f", m.branch, m.body.steps[1]!.head);
  git(m.dep.dir, "merge", "-q", "--no-ff", "-m", "merge verified change", m.branch);
  eq((await read()).refused, [], "a merge retaining the exact checked tree is eligible");
  commitFile(m.dep.dir, "// different base");
  await reject("moved base");
  git(m.dep.dir, "checkout", "-q", m.branch);
  git(m.dep.dir, "branch", "-f", "main", m.dep.before);
  git(m.dep.dir, "checkout", "-q", "main");
  commitFile(m.other.dir, "// unrelated revision");
  await reject("unchanged dependency moved");
  eq(accepted, [], "incorrectly eligible");
});

await leg("P20 a signed workspace must remain current while the next service prepares", async () => {
  let once: (() => void) | null = null;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { once?.(); once = null; return new Response("ok"); } });
  try {
    const m = await joint("http://127.0.0.1:" + srv.port);
    once = () => commitFile(m.other.dir, "// new dependency");
    const r = await deployProgram(m.home, m.ask);
    eq([r.ok, r.moved[0]?.end, r.moved[1]?.end, at(m.dep.dir)], [false, "accepted", "refused", null], "no second move after dependency drift");
  } finally { srv.stop(true); }
});

await leg("P21 a different signed workspace order cannot promote or reverse another rollout of the same commits", async () => {
  const m = await joint();
  for (const [i, dir] of [m.home, m.dep.dir].entries()) eq((await envs.moveTo(envs.placeOf(dir),
    { target: "web", environment: "preview", commit: m.body.workspace.members[i].base })).end, "accepted", "rollback baseline");
  const preview = await deployProgram(m.home, m.ask);
  yes(preview.ok, "preview: " + JSON.stringify(preview.refused));
  const pin = preview.composite_sha256;
  yes(/^[a-f0-9]{64}$/.test(pin), "signed digest is visible");
  const cmd = (args: string[], pins = ["--sha256", pin]) => said(() => runDeployCli(["program", m.ask.program, "--target", "web", "--dir", m.home, "--json", "--by", "Dana", "--require-workspace-digest", ...pins, ...args]));
  eq((await cmd(["--environment", "staging"], [])).code, 1, "the Hub requires a digest for this workspace");
  eq((await cmd(["--environment", "staging", "--sha256", pin])).code, 2, "a repeated digest is refused");
  const edit = structuredClone(m.body);
  edit.steps[0]!.owners = ["another team"];
  eq(m.write(edit).verdict, "VERIFIED", "new statement also passes");
  for (const args of [[], ["--rollback", "--reason", "test"]]) {
    const r = await cmd(["--environment", "preview", ...args]);
    yes(r.code === 1 && JSON.parse(r.out).refused.join(" ").includes("reviewed statement"), "CLI holds a stale pin");
  }
  const stage = await deployProgram(m.home, { ...m.ask, environment: "staging" });
  const back = await rollBackProgram(m.home, { ...m.ask, reason: "different order" });
  eq([stage.ok, at(m.home, "staging"), back.ok, back.rolled_back.some((s: any) => s.ship_id)], [false, null, false, false], "old rollout was not reused");
  m.write();
  const right = await cmd(["--environment", "staging"]);
  yes(right.code === 0 && JSON.parse(right.out).ok, "the original order can move to staging: " + right.out);
  const original = JSON.parse((await cmd(["--environment", "preview", "--rollback", "--reason", "original rollout"])).out);
  eq(original.rolled_back.map((s: any) => s.end), ["rolled back", "rolled back"], "the original order can recover its deployments");
});

await leg("P22 a partial workspace cannot be called complete after a previous rollout changed during the last health check", async () => {
  let once: (() => Promise<void>) | null = null;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => { const doOnce = once; once = null; await doOnce?.(); return new Response("ok"); } });
  try {
    const m = await joint(GOOD, "http://127.0.0.1:" + srv.port);
    const ask = { target: "web", environment: "preview" };
    for (const [i, dir] of [m.home, m.dep.dir].entries()) eq((await envs.moveTo(envs.placeOf(dir),
      { ...ask, commit: m.body.workspace.members[i].base })).end, "accepted", "healthy baseline");
    const step = await deployProgram(m.home, m.ask);
    yes(step.ok, "preview succeeds");
    let intervened = false;
    once = async () => {
      const r = await envs.moveTo(envs.placeOf(m.dep.dir), { ...ask, commit: m.body.steps[1]!.head });
      intervened = r.end === "accepted";
    };
    const stage = await deployProgram(m.home, { ...m.ask, environment: "staging" });
    yes(intervened && !stage.ok && stage.refused.length, "this is no longer the tested rollout");
    const status = ledger.settled(envs.placeOf(m.home).lines).findLast((l: any) => l.kind === "program");
    eq([status.data.ok, stage.move_id], [false, status.id], "the signed completion records a partial result");
  } finally { srv.stop(true); }
});

for (const reverse of [false, true]) for (const environment of ["preview", "staging"]) {
  await leg(`${reverse ? "P24" : "P23"} another operation replaced the first service during the last ${environment} ${reverse ? "reversal" : "deployment"}`, async () => {
    let once: (() => Promise<void>) | null = null;
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => { const doOnce = once; once = null; await doOnce?.(); return new Response("ok"); } });
    try {
      const m = await joint("http://127.0.0.1:" + srv.port, GOOD, !reverse);
      const ask = { ...m.ask, environment }, base = m.body.workspace.members[0].base;
      for (const [i, dir] of [m.home, m.dep.dir].entries()) {
        for (const phase of environment === "preview" ? ["preview"] : ["preview", "staging"]) {
          eq((await envs.moveTo(envs.placeOf(dir), { target: "web", environment: phase, commit: m.body.workspace.members[i].base })).end, "accepted", "rollback baseline");
        }
      }
      if (environment === "staging") yes((await deployProgram(m.home, m.ask)).ok, "previous environment stands");
      if (reverse) yes((await deployProgram(m.home, ask)).ok, "the original rollout succeeds");
      // Staging also tests an independent deployment of the very same commit. Only its deployment ID distinguishes it.
      const commit = !reverse && environment === "preview" ? m.dep.before : m.body.workspace.members[1].head;
      let replaced = false;
      once = async () => {
        const r = await envs.moveTo(envs.placeOf(m.dep.dir), { target: "web", environment, commit });
        replaced = r.end === "accepted";
      };
      const run = reverse ? await rollBackProgram(m.home, { ...ask, reason: "candidate failed" }) : await deployProgram(m.home, ask);
      yes(replaced, "independent move completed during the last check");
      eq([run.ok, at(m.home, environment), at(m.dep.dir, environment)], [false, base, commit], "the independent move stands");
      eq(run.rolled_back.map((r: any) => r.end), ["rolled back", reverse ? "rolled back" : "refused"], "the record preserves each actual reversal");
      const status = ledger.settled(envs.placeOf(m.home).lines).findLast((l: any) => l.kind === "program");
      eq([status.data.ok, status.id, status.data.reverse], [false, run.move_id, reverse], "the signed result cannot claim both services were ready");
    } finally { srv.stop(true); }
  });
}

for (const environment of ["preview", "staging"]) await leg("P25 a retry cannot skip a held rollback in " + environment, async () => {
  let healthy = true;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(healthy ? "ok" : "down", { status: healthy ? 200 : 500 }) });
  try {
    const m = await joint(GOOD, "http://127.0.0.1:" + srv.port);
    const home = m.body.workspace.members[0]!;
    for (const [i, dir] of [m.home, m.dep.dir].entries()) {
      for (const phase of environment === "preview" ? ["preview"] : ["preview", "staging"]) {
        eq((await envs.moveTo(envs.placeOf(dir), { target: "web", environment: phase, commit: m.body.workspace.members[i].base })).end, "accepted", "rollback baseline");
      }
    }
    if (environment === "staging") yes((await deployProgram(m.home, m.ask)).ok, "preview");
    const rollout = await deployProgram(m.home, { ...m.ask, environment });
    yes(rollout.ok, "rollout");
    const cmd = () => said(() => runDeployCli(["program", m.ask.program, "--target", "web", "--dir", m.home, "--json", "--by", "Dana", "--sha256", rollout.composite_sha256, "--environment", environment, "--rollback", "--reason", "candidate failed"]));
    const state = async () => JSON.parse((await said(() => runDeployCli(["environments", "--dir", m.dep.dir, "--json"]))).out).targets.find((x: any) => x.environment === environment);
    const last = () => ledger.settled(envs.placeOf(m.home).lines).findLast((l: any) => l.kind === "program");
    healthy = false;
    const first = await cmd(), result = JSON.parse(first.out), held = await state();
    eq([first.code, result.rolled_back.map((r: any) => r.end), held.commit, held.state, held.healthy], [1, ["held", "not reached"], m.dep.before, "held", false], "restored but unhealthy");
    eq([(await cmd()).code, at(m.home, environment), last().id, last().data.ok], [1, home.head, result.move_id, false], "no further reversal or signed success");
    healthy = true;
    eq((await cmd()).code, 1, "an unrecorded health change is not acceptance");
    yes((await envs.acceptHeld(envs.placeOf(m.dep.dir), { target: "web", environment, by: "Dana", reason: "health recovered" })).ok, "accept restored build");
    const serving = join(envs.placeOf(m.dep.dir).recordDir, "rehearsal", "web."+environment+".json"), owned = readFileSync(serving);
    try {
      writeFileSync(serving, JSON.stringify({...JSON.parse(owned.toString()),id:"other-owner"}));
      eq([(await cmd()).code, at(m.home, environment)], [1, home.head], "a new owner after acceptance stops recovery");
    } finally { writeFileSync(serving,owned); }
    const file = join(m.dep.dir, ".loki", "policies.json"), prior = readFileSync(file, "utf8");
    writeFileSync(file, policy(GOOD));
    eq([(await state()).current_target, (await cmd()).code, at(m.home, environment)], [false, 1, home.head], "a changed target cannot count as recovered");
    writeFileSync(file, prior);
    const done = await cmd(), after = await state();
    eq([done.code, JSON.parse(done.out).rolled_back.map((r: any) => r.end), last().data.ok, after.deploy, after.healthy, at(m.home, environment)], [0, ["not there", "rolled back"], true, held.deploy, true, home.base], "only the remaining step reverses");
    eq([(await cmd()).code, at(m.home, environment), at(m.dep.dir, environment)], [1, home.base, m.dep.before], "a repeat moves nothing");
  } finally { srv.stop(true); }
});

await leg("P26 a held caller stops a legacy program retry between contract and expansion", async () => {
  const m = await program({ failSecond: true });
  const back = () => rollBackProgram(m.home, { ...ask(m), reason: "candidate failed" });
  try {
    recovering = true;
    yes((await deployProgram(m.home, ask(m))).ok, "four steps deployed");
    recovering = false;
    eq((await back()).rolled_back.map((r: any) => r.end), ["rolled back", "held", "not reached", "not reached"], "contract reversed before the held caller");
    eq([(await back()).ok, at(m.repos["a"]!.dir), at(m.home)], [false, m.repos["a"]!.heads[0], m.repos["lib"]!.heads[0]], "dependencies stay while a caller is held");
    recovering = true;
    yes((await envs.acceptHeld(envs.placeOf(m.repos["b"]!.dir), { target: "web", environment: "preview", by: "Dana", reason: "health recovered" })).ok, "caller healthy");
    const done = await back();
    eq([done.ok, done.rolled_back.map((r: any) => r.end)], [true, ["not there", "not there", "rolled back", "rolled back"]], "only the remaining caller and expansion reverse");
    eq((await back()).ok, false, "already back");
    nothingMoved(m);
  } finally { recovering = false; }
});

await leg("P27 a legacy single-service retry resumes at expansion after contract rolled back", async () => {
  recovering = true;
  try {
    const lib = await mkRepo("lib", 2, policy(BAD)), m = { home: lib.dir, program: "single", repos: { lib } };
    const dir = join(lib.dir, ".loki", "milestones", "single.composite");
    mkdirSync(dir, { recursive: true });
    const steps = [step(".", lib.heads[0]!), step("home~contract", lib.heads[1]!)];
    writeFileSync(join(dir, "composite.json"), JSON.stringify(sealProgramComposite({ run_id: m.program, goal_sha256: "0".repeat(64), steps, rollback_order: ["home~contract", "."], calls: [], interface_tests: [] })));
    const back = () => rollBackProgram(m.home, { ...ask(m), reason: "candidate failed" });
    yes((await deployProgram(m.home, ask(m))).ok, "expanded and contracted");
    recovering = false;
    eq([(await back()).ok, at(m.home), (await back()).ok, at(m.home)], [false, lib.heads[0], false, lib.heads[0]], "expansion held");
    recovering = true;
    yes((await envs.acceptHeld(envs.placeOf(m.home), { target: "web", environment: "preview", by: "Dana", reason: "health recovered" })).ok, "expansion healthy");
    const done = await back();
    eq([done.ok, done.rolled_back.map((r: any) => r.end), at(m.home)], [true, ["not there", "rolled back"], lib.before], "expansion alone reversed");
    eq([(await back()).ok, at(m.home)], [false, lib.before], "a repeat leaves the baseline alone");
  } finally { recovering = false; }
});

await leg("P28 a signed workspace cannot stage, repeat or reverse after its rehearsal site or deploy statement changed", async () => {
  const m = await joint(), stage = { ...m.ask, environment: "staging" };
  for (const [i, dir] of [m.home, m.dep.dir].entries()) for (const environment of ["preview","staging"]) {
    const got = await envs.moveTo(envs.placeOf(dir), { target: "web", environment, commit: m.body.workspace.members[i].base });
    eq(got.end,"accepted","seed a healthy rollback baseline");
  }
  yes((await deployProgram(m.home,m.ask)).ok,"the first preview stands");
  const before = [m.home,m.dep.dir].map((d) => envs.placeOf(d).lines.length);
  const p = envs.placeOf(m.home), file = join(p.recordDir,"rehearsal/web.preview.json");
  const site = JSON.parse(readFileSync(file,"utf8"));
  const statement = join(p.recordDir,"deploys",site.id+".json"), doc = JSON.parse(readFileSync(statement,"utf8"));
  const check = async (path: string, wrong?: object) => {
    const bytes = readFileSync(path);
    try {
      const changed = wrong ? JSON.stringify(wrong) : bytes.toString() + '{"v":1,"kind":"deploy"\n';
      writeFileSync(path,changed);
      for (const run of [() => deployProgram(m.home,stage), () => deployProgram(m.home,m.ask),
        () => rollBackProgram(m.home,{...m.ask, reason:"restore"})]) {
        const held = await run();
        yes(!held.ok && !held.move_id && held.refused.length,"hold before any service moves");
      }
      eq([m.home,m.dep.dir].map((d) => envs.placeOf(d).lines.length),before,"neither ledger changed");
      yes(readFileSync(path,"utf8") === changed,"the other deployment was not overwritten");
    } finally { writeFileSync(path,bytes); }
  };
  await check(file,{...site,id:"another-owner"});
  await check(file,{...site,commit:m.body.workspace.members[0].base});
  await check(statement,{...doc,signature:undefined});
  await check(ledger.shipFile(envs.placeOf(m.dep.dir).recordDir));
  yes((await deployProgram(m.home,stage)).ok,"matching sites and statements allow promotion");
  yes((await rollBackProgram(m.home,{...stage,reason:"restore"})).ok,"the signed owner can reverse");
});
await leg("P29 a changed preview owner during the first staging probe blocks the second service and reverses the first", async () => {
  let once: (() => void) | null = null;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { const fire = once; once = null; fire?.(); return new Response("ok"); } });
  try {
    const m = await joint("http://127.0.0.1:"+srv.port), stage = { ...m.ask, environment: "staging" };
    for (const [i, dir] of [m.home, m.dep.dir].entries()) for (const environment of ["preview","staging"]) {
      const got = await envs.moveTo(envs.placeOf(dir), { target: "web", environment, commit: m.body.workspace.members[i].base });
      eq(got.end,"accepted","healthy rollback baseline");
    }
    yes((await deployProgram(m.home,m.ask)).ok,"preview");
    const file = join(envs.placeOf(m.home).recordDir,"rehearsal/web.preview.json"), site = readFileSync(file);
    once = () => writeFileSync(file, JSON.stringify({...JSON.parse(site.toString()),id:"another-owner"}));
    const held = await deployProgram(m.home,stage);
    eq([held.ok,held.moved.map((x:any)=>x.end),held.rolled_back.map((x:any)=>x.end)],
      [false,["accepted","refused"],["rolled back"]],"the second move was stopped and the first recovered");
    eq([at(m.home,"staging"),at(m.dep.dir,"staging")],m.body.workspace.members.slice(0,2).map((x:any)=>x.base),"both baselines");
    eq(JSON.parse(readFileSync(file,"utf8")).id,"another-owner","the other installation is left alone");
  } finally { srv.stop(true); }
});


/** The coordinator keeps the signed order but neither service deploys there. */
async function callers() {
  const m = await program(), a = m.repos["a"]!, b = m.repos["b"]!;
  const steps = [step("caller-a", a.heads[0]!), step("caller-b", b.heads[0]!)];
  const signed = sealProgramComposite({ run_id: m.program, goal_sha256: "0".repeat(64), steps,
    rollback_order: ["caller-b", "caller-a"], calls: [], interface_tests: [] });
  writeFileSync(join(m.home, ".loki", "milestones", m.program + ".composite", "composite.json"), JSON.stringify(signed));
  return { m, a, b };
}

async function interruptAfterOne(home: string, program: string, reverse: boolean, digest = "") {
  // Intercept only the return from the real signed append in a child process. Exit after the first durable step.
  const worker = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e", `
    import { mock } from "bun:test";
    const [file, cli, dir, program, reverse, digest] = process.argv.slice(1);
    const ledger = await import(file), append = ledger.appendShip;
    mock.module(file, () => ({ ...ledger, appendShip: (d, line) => {
      const saved = append(d, line);
      if (line.kind === "program" && line.data.end === "started" && line.data.moved.length + line.data.rolled_back.length === 1) process.exit(85);
      return saved;
    }}));
    const { runDeployCli } = await import(cli);
    process.exit(await runDeployCli(["program", program, "--dir", dir, "--target", "web", "--environment", "preview", "--by", "Dana", "--json",
      ...(digest ? ["--sha256", digest, "--require-workspace-digest"] : []),
      ...(reverse === "true" ? ["--rollback", "--reason", "restore"] : [])]));
  `, "--", src("ship/ledger.ts"), src("ship/cli.ts"), home, program, String(reverse), digest], { stdout: "ignore", stderr: "ignore" });
  eq(await worker.exited, 85, "cut after the signed progress line");
  const prior = envs.placeOf(home).lines.at(-1);
  eq([prior.kind, prior.trusted, prior.data.end, prior.data.pid, prior.data.reverse], ["program", true, "started", worker.pid, reverse], "valid prior attempt");
  return prior;
}

for (const reverse of [false, true]) {
  const verb = reverse ? "rollback" : "deploy";
  await leg(`P30 a separate coordinator must still own the ${verb} after each local write`, async () => {
    const local = (await import(src("ship/providers.ts"))).rehearsalDeploy;
    for (const fault of ["partial", "removed", "duplicate"]) {
      const { m, a, b } = await callers();
      if (reverse) yes((await deployProgram(m.home, ask(m))).ok, "seed both services");
      const file = ledger.shipFile(envs.placeOf(m.home).recordDir), send = local[verb];
      let calls = 0, damaged = "";
      local[verb] = async (request: unknown) => {
        const outcome = await send(request);
        if (++calls === 1) {
          const before = readFileSync(file, "utf8"), last = before.trimEnd().split("\n").at(-1)!;
          eq([outcome.ok, JSON.parse(last).kind, JSON.parse(last).data.end], [true, "program", "started"], "interrupt the coordinator's own attempt");
          damaged = fault === "partial" ? before + '{"v":1,"kind":"program"\n' : fault === "duplicate" ? before + last + "\n" : before.slice(0, -last.length - 1);
          writeFileSync(file, damaged);
        }
        return outcome;
      };
      try {
        const run = reverse ? await rollBackProgram(m.home, { ...ask(m), reason: "restore" }) : await deployProgram(m.home, ask(m));
        yes(!run.ok && run.refused.length && run.move_id && calls === 1, "stop after " + fault);
        eq(reverse ? at(a.dir) : at(b.dir), reverse ? a.heads[0] : b.before, "the second service stayed put");
        yes(readFileSync(file, "utf8") === damaged, "no further progress or completion was recorded");
      } finally { local[verb] = send; }
    }
  });

  await leg(`P31 a new ${verb} can finish an interrupted attempt of the same signed release`, async () => {
    const { m, a, b } = await callers();
    if (reverse) yes((await deployProgram(m.home, ask(m))).ok, "seed both services");
    const prior = await interruptAfterOne(m.home, m.program, reverse);
    const last = (dir: string) => envs.placeOf(dir).lines.at(-1);
    eq([at(a.dir), at(b.dir)], [a.heads[0], b.before], "one service moved");
    const first = reverse ? b : a, owner = last(first.dir).id;
    const retry = reverse ? await rollBackProgram(m.home, { ...ask(m), reason: "restore" }) : await deployProgram(m.home, ask(m));
    yes(retry.ok && retry.move_id !== prior.id && retry.move_id === last(m.home).id && last(m.home).trusted, "a new signed completion");
    eq(last(first.dir).id, owner, "the completed service was not moved twice");
    eq([at(a.dir), at(b.dir)], reverse ? [a.before, b.before] : [a.heads[0], b.heads[0]], "both steps completed");
  });
}

type OutcomePins = { expected_operations_sha256: string; expected_outcomes_sha256: string; report_keys: { sender: string; receiver: string } };

/** Three services with real commits and a named operator contract. Each fixture run seals a tracked
 * test after observing its failure on the source revision and success on the candidate. */
async function phased(url: string, landing: "direct" | "merged" | "edited" | "ordinary" | "nonphased" = "direct", repeatedProbe = false,
    observe: boolean | "pair" | { public_key: string } = false, intake?: string | OutcomePins) {
  const { RunBuilder, runIdOf, writeRun } = await import(join(ROOT, "tests/min/fixtures/improve/runs.ts"));
  const { sign } = await import("node:crypto"), { signReceipt, loadSigningKey } = await import(src("util/receipt_signer.ts"));
  const { computeReceiptHash } = await import(src("engine10/verify_cmd.ts")), { proofBlock } = await import(src("util/label_gate.ts"));
  const { programKey } = await import(src("plan/record.ts")), { workspaceOf } = await import(src("plan/orders.ts"));
  const { verifyWorkspace, checkEnv } = await import(src("plan/integrate.ts"));
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const ordinary = landing === "ordinary" || landing === "nonphased";
  const goal = ordinary ? "Invoices use the new price while labels keep working" : "Invoices and labels both use the new price", spec = programKey(goal), program = spec.slice(0, 16);
  const names = ["pricing", "invoices", "labels"], order = ordinary ? [".", "invoices"] : [".", "invoices", "labels", "home~contract"];
  const services: Awaited<ReturnType<typeof mkRepo>>[] = [];
  for (const name of names) {
    const config = JSON.parse(policy(GOOD)), target = config.production.targets[0];
    for (const e of target.environments) target.url[e] = url + "/" + name + "/" + e;
    if (observe === true || observe === "pair") target.phase_effects = { version: 1, max_age_s: 300, ...(observe === "pair" ? { match_operations: true } : {}),
      ...(typeof intake === "string" ? { expected_operations_sha256: intake } : intake) };
    if (repeatedProbe && name === "labels") target.url.preview = url + "/pricing/preview/";
    services.push(await mkRepo(name, 0, JSON.stringify(config), false));
  }
  const home = services[0]!.dir, files = join(home, ".loki", "milestones", program);
  mkdirSync(files + ".composite/receipts", { recursive: true });
  let expectation_sha256: string | undefined;
  if (typeof observe === "object") {
    const { openProgram, attachProgramOutcome, bindExecutionOutcome } = await import(src("plan/record.ts"));
    const opened = openProgram(home, goal), input = join(T, basename(home) + "-agreement.json");
    writeFileSync(input, JSON.stringify({ goal_sha256: spec, request_ref: "pricing-review", owner: "billing",
      metric: "wrong_prices", baseline: 1, direction: "decrease", target: 0, window_seconds: 1,
      observer: { public_key: observe.public_key, min_samples: 2, max_age_s: 120, target: "web", environment: "preview" } }),
      { mode: 0o600, flag: "wx" });
    expectation_sha256 = await attachProgramOutcome(home, input);
    eq(bindExecutionOutcome(opened), null, "pin the preview agreement before the first build");
  }
  const repos = services.map((r, i) => ({ repo: "local/" + names[i], path: i ? "../" + basename(r.dir) : ".", ...(i ? { after: ["local/" + names[i - 1]] } : {}) }));
  const integration = { proof: { script: "joint.sh", assertion: goal },
    ...(landing !== "nonphased" ? { compatibility: { script: "compat.sh", assertion: "Both callers still charge 302 cents" } } : {}) };
  writeFileSync(join(home, "loki.yaml"), JSON.stringify({ workspaces: { checkout: { repos, integration } } }));
  for (const [check, s] of Object.entries(integration)) {
    const api = check === "proof" ? "{price: p.price ?? (() => 0), old: () => 0}" : "p";
    const run = 'const p = require("./app.js"); for (const key of ["INVOICES","LABELS"]) if (require(process.env["LOKI_WS_DIR_LOCAL_" + key] + "/app.js")(' + api + ') !== 302) process.exit(1)';
    // An evaluation can end before the comparison with no failure exit. Require both callers to reach the final marker.
    writeFileSync(join(home, s.script), "if checked=$(bun --no-install --no-env-file -e '" + run + "; console.log(\"both\")') && [ \"$checked\" = both ]; then echo 'PASS " + s.assertion + "'; else echo 'FAIL " + s.assertion + "'; exit 1; fi\n");
  }
  mkdirSync(join(home, "dist"));
  writeFileSync(join(home, "dist", "index.html"), "<title>Pricing</title>");
  git(home, "add", "loki.yaml", ...Object.values(integration).map(check => check.script), "dist/index.html");
  const old = "exports.old = () => 302;", price = "exports.price = () => 302;";
  for (const [i, r] of services.entries()) {
    git(r.dir, "branch", "-M", "main");
    writeFileSync(join(r.dir, "test.js"), 'const a = require("./app.js");\nconst ok = typeof a === "function" ? a({old: () => 0, price: () => 302}) === 302 : a.price?.() === 302 && (process.argv[2] === "expand" ? a.old?.() === 302 : !a.old);\nif (!ok) { console.log("FAIL price"); process.exit(1); }\nconsole.log("PASS price");\n');
    git(r.dir, "add", "test.js");
    r.before = commitFile(r.dir, ordinary && i === 2 ? "module.exports = p => (p.price ?? p.old)();" : i ? "module.exports = p => p.old();" : old);
  }
  const ws = workspaceOf(home, process.env, "checkout");
  yes(ws && !ws.outside.length && !ws.missing.length, "all three repositories");
  const changes = order.map((name, i) => {
    const r = services[i % 3]!, dir = r.dir, part = ["expand", "bills", "post", "retire"][i]!, run_id = runIdOf(i + 1, "c032");
    const branch = i === 3 ? "loki/retire" : "loki/goal", base = i === 3 ? "loki/goal" : "main";
    const merge = i === 1 && !ordinary && landing !== "direct";
    git(dir, "checkout", "-qb", merge ? "loki/worker" : branch, base);
    const base_sha = git(dir, "rev-parse", "HEAD");
    const run = () => {
      const t = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "test.js", part], { cwd: dir });
      return [t.exitCode, t.stdout.toString().trim(), t.stderr.toString()];
    };
    eq(run(), [1, "FAIL price", ""], part + " fails first");
    const worker = commitFile(dir, i === 0 ? old + "\n" + price : i === 3 ? price : "module.exports = p => p.price();");
    eq(run(), [0, "PASS price", ""], part + " now passes");
    const tree = git(dir, "rev-parse", "HEAD^{tree}"), verdict = "VERIFIED";
    const proof = proofBlock([{ id: "test.js", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass",
      statement: { text: "if (!ok)", line: 3 }, rests_on: { kept: ["app.js"], invented: [] }, kept_lines_ran: null }], { defects: [], tree });
    const seal = (run_id: string) => {
      const log = new RunBuilder(run_id).started().intake(spec, { task: goal, base_sha });
      const hash = () => sha(log.events.map((e: any) => JSON.stringify(e)).join("\n") + "\n");
      const body = { schema: "loki.v10.receipt/1", run_id, base_sha, head_sha: worker, tree, proof, verdict, events_sha256: hash(), time: { stages: {} } };
      const receipt_sha256 = computeReceiptHash(body), verification = signReceipt(run_id, receipt_sha256), kid = verification.kid;
      const data = JSON.stringify({ ...body, receipt_sha256, verification });
      log.add("receipt.sealed", "seal", { verdict, signed: true, kid, receipt_sha256, path: ".loki/runs/" + run_id + "/receipt.json" });
      log.completed(verdict);
      const events_sha256 = hash();
      log.add("log.sealed", null, { tampered: false, kid, events_sha256, sig: sign(null, Buffer.from(events_sha256 + ":false"), loadSigningKey(false)!).toString("base64url") });
      writeRun(join(dir, ".loki", "runs"), run_id, { events: log.events, receiptRaw: data });
      return data;
    };
    const receipt = "receipts/" + part + ".json", data = seal(run_id);
    // A later independent run with identical files must not replace or mask the signed run.
    if (ordinary && i === 0) seal(runIdOf(51, "c032"));
    writeFileSync(join(files + ".composite", receipt), data);
    let head = worker;
    if (merge) {
      git(dir, "checkout", "-qb", branch, base);
      git(dir, "merge", "--no-commit", "--no-ff", worker);
      if (landing === "edited") {
        writeFileSync(join(dir, "extra.txt"), "outside the verified worker tree\n");
        git(dir, "add", "extra.txt");
      }
      git(dir, "commit", "-qm", "integrate worker");
      head = git(dir, "rev-parse", "HEAD");
      git(dir, "merge-base", "--is-ancestor", worker, head);
      eq([head === worker, git(dir, "rev-parse", "HEAD^{tree}") === tree], [false, landing === "merged"], "verified ancestor and full tree");
    }
    git(dir, "checkout", "-q", "main");
    r.heads.push(head);
    const proofs = [{ part, phase: ordinary ? null : i === 0 ? "expand" : i === 3 ? "contract" : "migrate", verdict, proof, receipt, receipt_sha256: sha(data) }];
    return { step: { ...step(name, head), name, head, branch, base, proofs }, dir, run_id, worker,
      parts: { [part]: { state: "done", repo: name, run_id, result: { head_sha: worker, verdict } } },
      saved: { path: dir, branch, base_branch: base, label_on: { base: base_sha, tree: head } } };
  });
  const members = services.map((r, i) => ({ dir: r.dir, id: repos[i]!.repo, key: i ? names[i]! : ".", base: r.before, head: r.heads.at(-1) ?? r.before, ...(i || ordinary ? {} : { expanded: r.heads[0]! }) }));
  const got = await verifyWorkspace(ws, members, join(T, "phase-check"), async (cwd: string, cmd: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: checkEnv(process.env) });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
  }, undefined, order);
  eq([got.check?.exitCode, got.evidence.observations.length], [0, landing === "nonphased" ? 4 : ordinary ? 9 : 15], got.evidence.held ?? "all detached checks");
  const workspace = { ...got.evidence, pull_requests: false, goal_verdict: "VERIFIED" };
  const sealed = sealProgramComposite({ run_id: "prog-" + program, goal_sha256: spec, steps: changes.map(c => c.step),
    rollback_order: [...order].reverse(), calls: [], interface_tests: [], workspace, ...(expectation_sha256 ? { expectation_sha256 } : {}) });
  eq(sealed.verdict, "VERIFIED", "phased program");
  const saved = { ...changes[0]!.saved, complete: true, acceptance: [], spec_sha256: spec, goal, workspace_result: workspace,
    ...(expectation_sha256 ? { outcome_boundary: expectation_sha256, answers: [] } : {}),
    repos: Object.fromEntries(changes.slice(1).map(c => [c.step.name, c.saved])), waves: changes.map(c => ({ parts: c.parts })),
    workspace: { name: ws.name, revision: ws.revision, home: ws.home, members: { invoices: "local/invoices", labels: "local/labels" } } };
  writeFileSync(files + ".json", JSON.stringify(saved));
  writeFileSync(files + ".composite/composite.json", JSON.stringify(sealed));
  const request = { program, target: "web", by: "Dana" }, built = await readProgramBuilds(home, request, process.env);
  if (landing === "edited") {
    yes(!built.workspace && built.refused.some((why: string) => why.includes("verification receipt")), "a changed tree has no matching build");
  } else {
    eq(built.refused, [], "current signed branches");
    yes(built.workspace?.digest === sealed.composite_sha256 && !built.workspace.hold(), "current signed proof");
  }
  for (const { dir, step, run_id, worker } of changes)
    eq((await envs.verifiedReceipt(dir, envs.placeOf(dir).recordDir, worker)).run_id,
      ordinary && step.name === "." ? runIdOf(51, "c032") : run_id, "latest verified worker for " + step.name);
  const pin = { ...request, composite_sha256: sealed.composite_sha256, require_workspace_digest: true };
  const seed = async (environment: string, list = members) => {
    for (const m of list) {
      const r = await envs.moveTo(envs.placeOf(m.dir), { target: pin.target, environment, commit: m.base });
      eq(r.end, "accepted", "healthy " + environment + " baseline for " + m.id + " " + r.refused);
    }
  };
  const records = members.map(m => envs.placeOf(m.dir).recordDir);
  const held = async (environment: string, why: string, reverse = false) => {
    const log = () => records.map(d => sha(JSON.stringify(ledger.readShip(d))));
    const before = log(), ask = { ...pin, environment };
    const stopped = reverse ? await rollBackProgram(home, { ...ask, reason: "rehearsal" }) : await deployProgram(home, ask);
    yes(!stopped.ok && stopped.refused.length && !stopped.move_id, why + " stops before the first write");
    eq(log(), before, "all journals unchanged after " + why);
  };
  return { home, goal, order, members, changes, records, request: pin, seed, held };
}

await leg("P32o an ordinary compatibility sequence must include the unchanged receiver at every rehearsal boundary", async () => {
  let probe: ((path: string) => void) | undefined;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
    probe?.(new URL(req.url).pathname);
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port, "ordinary");
    const receiver = m.members[2]!, preview = { ...m.request, environment: "preview" };
    const other = git(receiver.dir, "rev-parse", "HEAD^");
    await m.seed("preview", m.members.slice(0, 2));
    await m.seed("preview", [{ ...receiver, base: other }]);
    eq([at(receiver.dir), git(receiver.dir, "rev-parse", "HEAD")], [other, receiver.base], "only the installation differs");
    await m.held("preview", "healthy receiver at an untested revision");
    await m.seed("preview", [receiver]);
    await m.seed("staging");
    const pinned = join(m.home, ".loki/runs", m.changes[0]!.run_id, "receipt.json"), bytes = readFileSync(pinned);
    try {
      writeFileSync(pinned, "{}");
      await m.held("preview", "same-tree proof cannot replace a missing signed run");
    } finally { writeFileSync(pinned, bytes); }
    const run = await deployProgram(m.home, preview);
    yes(run.ok && run.moved.length === 2, "the tested pair deploys " + JSON.stringify(run.refused));
    eq(run.phase_health?.map((x: any) => [x.service, x.commit]), m.members.map(x => [x.id, x.head]), "the group includes the unchanged receiver");
    const watch = await monitorProgram(m.home, { ...preview, move: run.move_id, samples: 1, interval_s: 1, auto_rollback: false });
    yes(watch.ok, "the ordinary sequence can be monitored " + watch.why);
    const file = join(m.records[2]!, "rehearsal/web.preview.json"), saved = readFileSync(file);
    let drift = false;
    probe = path => {
      if (path !== "/labels/preview/health") return;
      drift = true;
      writeFileSync(file, JSON.stringify({ ...JSON.parse(saved.toString()), commit: other }));
    };
    try {
      await m.held("staging", "receiver changed during the preview probe");
      yes(drift, "staging rechecked the receiver in preview");
      await m.held("preview", "changed receiver before rollback", true);
    } finally { probe = undefined; writeFileSync(file, saved); }
    const stage = { ...m.request, environment: "staging" };
    yes((await deployProgram(m.home, stage)).ok, "restored preview allows staging");
    for (const a of [stage, preview]) {
      const back = await rollBackProgram(m.home, { ...a, reason: "exercise reversal" });
      yes(back.ok, "the signed order reverses " + back.refused);
      eq(m.members.map(x => at(x.dir, a.environment)), m.members.map(x => x.base), "all baselines restored");
    }
  } finally { srv.stop(true); }
});

for (const missed of [false, true]) await leg("P32r a same-commit receiver reinstall cannot reset " +
    (missed ? "a signed miss" : "an unobserved installation"), async () => {
  const { rejects } = await import("node:assert/strict");
  const { programMeasurement } = await import(src("ship/program_deploy.ts"));
  const { outcomeMessage } = await import(src("ship/business_outcome.ts"));
  const observer = reportKey();
  const m = await phased(GOOD, "ordinary", false, { public_key: observer.raw });
  const receiver = m.members[2]!, preview = { ...m.request, environment: "preview" };
  const standing = () => ledger.standings(envs.placeOf(receiver.dir).lines)
    .find((s: { environment: string }) => s.environment === "preview");
  await m.seed("preview");
  await m.seed("staging");
  const original = standing();
  yes(original?.healthy && original.deploy && original.commit === receiver.head, "the reviewed receiver is live");
  const run = await deployProgram(m.home, preview);
  yes(run.ok && run.move_id && run.moved.length === 2, "the approved pair moved " + JSON.stringify(run.refused));
  const ask = { ...preview, move: run.move_id };
  const read = (report?: unknown, repair?: unknown) => programMeasurement(m.home, ask, process.env, report, repair);
  const { boundary, observation, next_generation } = await read();
  eq([observation, next_generation, standing().deploy], ["pending", 1, original.deploy], "original measurement starts empty");
  if (!missed) { // the command itself says each agreed condition; with no window admitted it is unknown
    const goal = join(m.home, ".loki", "milestones", `${preview.program}.json`), kept = readFileSync(goal, "utf8"), rec = JSON.parse(kept);
    writeFileSync(goal, JSON.stringify({ ...rec, agreement: { ...rec.agreement, conditions: [{ id: "C1", text: "no update is missed" }] } }));
    try {
      const p = Bun.spawn(["bun", src("cli.ts"), "deploy", "outcome", preview.program, "--move", run.move_id!, "--target", preview.target,
        "--environment", "preview", "--sha256", preview.composite_sha256!, "--json"], { cwd: m.home, stdout: "pipe", stderr: "pipe", env: { ...process.env, LOKI_NO_BROWSER: "1" } });
      const [said, errors] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      await p.exited;
      yes(said.includes('"conditions"') && said.includes("no window has been admitted"), "deploy outcome reads the agreed conditions: " + said + errors);
    } finally { writeFileSync(goal, kept); }
  }
  // Signed synthetic readings exercise admission only. The service policy and
  // the receiver's commit are the same throughout both scenarios.
  const start = Date.now(), end = start + 1000 * boundary.expectation.window_seconds;
  while (Date.now() < end) await Bun.sleep(end - Date.now());
  const fields = { schema: "loki.outcome-window/1", boundary_sha256: boundary.boundary_sha256, generation: 1,
    started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(), observed_at: new Date().toISOString(),
    value: missed ? 1 : 0, samples: 2, complete: true };
  const signed = { ...fields, signature: observer.sign(JSON.parse(outcomeMessage(fields))) };
  const incident = missed ? (await read(signed)).measurement?.incident : undefined;
  if (missed) yes(incident?.state === "open" && incident.miss, "a signed miss is open on the original move");
  const journal = () => m.records.map(d => ledger.readShip(d));
  const changed = /installation|receiver|current|changed|outcome/i;
  const receiverJournal = ledger.shipFile(m.records[2]!), retained = readFileSync(receiverJournal);
  try {
    const now = new Date();
    ledger.appendShip(m.records[2]!, { id: ledger.newShipId(now), at: now.toISOString(), kind: "deploy", target: preview.target,
      environment: "preview", commit: receiver.head, by: null,
      data: { end: "started", pid: process.pid, provider: "rehearsal", rehearsal: true } });
    eq(standing()?.deploy, original.deploy, "a started receiver operation leaves the last visible pointer in place");
    const pending = journal();
    await rejects(() => read(), changed, "pending same-commit receiver change blocks readback");
    await rejects(() => read(signed), changed, "pending receiver change blocks observation admission");
    if (missed) await rejects(() => read(undefined, { miss: incident.miss, reference: "pricing-fix", by: "Dana" }),
      changed, "pending receiver change blocks repair reference");
    eq(journal(), pending, "a pending receiver reservation authorizes no writes");
    await m.held("staging", "the preview receiver has a pending deployment");
    await m.held("preview", "the receiver has a pending deployment before rollback", true);
  } finally { writeFileSync(receiverJournal, retained); }
  await m.seed("preview", [receiver]);
  const replacement = standing();
  yes(replacement?.healthy && replacement.commit === original.commit && replacement.deploy !== original.deploy,
    "a new healthy deployment serves the exact same receiver commit");
  const before = journal();
  await rejects(() => read(), changed, "the same move cannot open a new observation boundary");
  await rejects(() => read(signed), changed, "the previous observer signature cannot cover the replacement");
  if (missed) await rejects(() => read(undefined, { miss: incident.miss, reference: "pricing-fix", by: "Dana" }),
    changed, "a repair cannot follow the receiver onto another installation");
  eq(journal(), before, "rejected reads, observations and repairs preserve the original journals");
  await m.held("staging", "the old move cannot promote after receiver replacement");
  await m.held("preview", "the old order cannot reverse a different installation", true);
});

await leg("P32r a nonphased guarded move stops at a receiver reservation before activating the next writer", async () => {
  let arm: (() => void) | undefined;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (new URL(request.url).pathname === "/pricing/preview/health") arm?.();
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port, "nonphased", false, { public_key: reportKey().raw });
    const receiver = m.members[2]!, preview = { ...m.request, environment: "preview" };
    await m.seed("preview");
    const before = ledger.standings(envs.placeOf(receiver.dir).lines).find(row => row.environment === "preview");
    const receiverJournal = ledger.shipFile(m.records[2]!), retained = readFileSync(receiverJournal);
    let reserved = false;
    arm = () => {
      if (reserved || !ledger.readShip(m.records[0]!).some(row => row.kind === "program" && row.data.end === "started")) return;
      reserved = true;
      const now = new Date();
      ledger.appendShip(m.records[2]!, { id: ledger.newShipId(now), at: now.toISOString(), kind: "deploy", target: preview.target,
        environment: "preview", commit: receiver.head, by: null,
        data: { end: "started", pid: process.pid, provider: "rehearsal", rehearsal: true } });
    };
    try {
      const moved = await deployProgram(m.home, preview);
      yes(reserved, "the receiver was reserved after the program reserved its own move");
      yes(!moved.ok, "loss of the receiver fence holds the full move");
      eq(at(m.members[1]!.dir), m.members[1]!.base, "the next writer never replaces its baseline");
      eq(ledger.standings(envs.placeOf(receiver.dir).lines).find(row => row.environment === "preview")?.deploy,
        before?.deploy, "the receiver still reports the earlier pointer");
    } finally { writeFileSync(receiverJournal, retained); }
  } finally { srv.stop(true); }
});

await leg("P32 the same signed expansion, two caller changes and retirement can be staged and taken back", async () => {
  let probe: ((path: string) => void) | undefined;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
    const path = new URL(req.url).pathname;
    if (!path.endsWith("/health")) return new Response("unknown", { status: 404 });
    probe?.(path);
    return new Response("ok");
  } });
  try {
    const { home, order, members, changes, records, request, seed, held } = await phased("http://127.0.0.1:" + srv.port);
    await seed("preview");
    await seed("staging");
    const probes: string[][] = [], bases = members.map(m => m.base), vectors = [bases];
    for (const c of changes) vectors.push(members.map((m, i) => c.dir === m.dir ? c.step.head : vectors.at(-1)![i]!));
    // Observe the actual files on each health request, including the short-lived expanded build.
    probe = path => {
      const environment = path.split("/")[2]!;
      probes.push([path, ...records.map(d => JSON.parse(readFileSync(join(d, "rehearsal/web." + environment + ".json"), "utf8")).commit)]);
    };
    const sweep = (environment: string, vector = vectors.at(-1)!) =>
      members.map(m => ["/" + m.id.slice(6) + "/" + environment + "/health", ...vector]);
    const prerequisite = (environment: string) => environment === "staging" ? sweep("preview") : [];
    const play = async (environment: string, reverse = false) => {
      const ask = { ...request, environment };
      const run = reverse ? await rollBackProgram(home, { ...ask, reason: "rehearsal" }) : await deployProgram(home, ask);
      const list = reverse ? [...changes].reverse() : changes, states = reverse ? [...vectors].reverse() : vectors;
      const moves = reverse ? run.rolled_back : run.moved;
      yes(run.ok && run.rehearsal, environment + " " + JSON.stringify([run.refused, moves.map((s: any) => s.say)]));
      eq(run.order, reverse ? [...order].reverse() : order, "signed order");
      eq(moves.map((s: any) => [s.step, s.commit, s.end]), list.map(c => [c.step.name, c.step.head, reverse ? "rolled back" : "accepted"]), "each deployment");
      const ids = moves.map((s: any) => s.ship_id);
      eq(new Set(ids.filter(Boolean)).size, 4, "different deployment for each step");
      const installed = list.map((c, i) => ["/" + members.find(m => m.dir === c.dir)!.id.slice(6) + "/" + environment + "/health", ...states[i + 1]!]);
      eq(probes.splice(0), [...(reverse ? [] : prerequisite(environment)), ...installed, ...sweep(environment, states.at(-1)!)],
        "all health probes see the prerequisite, each installed step and every final service at the expected versions");
      eq(members.map(m => at(m.dir, environment)), states.at(-1), "all three actual commits");
      const done = envs.completed(ledger.readShip(records[0]), run.move_id);
      eq([done?.trusted, done?.data.ok, done?.data.reverse, done?.data.composite_sha256], [true, true, reverse, request.composite_sha256], "signed completion");
      eq((reverse ? done.data.rolled_back : done.data.moved).map((row: any) => row.ship), ids, "signed child ids");
      eq(done.data.phase_health, run.phase_health, "the signed record includes every group check");
      for (const stage of !reverse && environment === "staging" ? ["preview", environment] : [environment]) {
        const samples = done.data.phase_health.filter((h: any) => h.environment === stage);
        eq(samples.map((h: any) => [h.service, h.commit, h.status, h.http]), members.map(m => [m.id, reverse ? m.base : m.head, "healthy", 200]), "healthy service versions");
        const owners = records.map(d => ledger.standings(ledger.readShip(d)).find((s: any) => s.target === "web" && s.environment === stage)?.deploy);
        eq(samples.map((h: any) => h.deploy), owners, "every result belongs to the serving deployment");
      }
      return ids;
    };
    const inspect = async (environment: string, code: number, pin = true) => {
      const logs = () => records.map(d => readFileSync(join(d, "ship.jsonl"), "utf8"));
      const before = logs();
      const r = await said(() => runDeployCli(["--plan", "program", request.program, "--dir", home, "--json", "--target", "web",
        "--environment", environment, ...(pin ? ["--sha256", request.composite_sha256] : [])]));
      const p = JSON.parse(r.out);
      eq([r.code, p.order, p.authorized, p.steps.map((s: any) => s.commit)], [code, order, false, changes.map(c => c.step.head)], environment + " plan " + p.refused);
      yes(p.workspace.compatibility_sha256 && (code ? p.refused.length : p.steps.every((s: any) => s.checked)), "phased review evidence");
      eq(logs(), before, "plan did not record any deployment");
      eq(probes, [], "plan did not contact any service");
    };
    await inspect("preview", 1, false);
    await inspect("staging", 1);
    await inspect("preview", 0);
    const preview = await play("preview");
    await inspect("staging", 0);
    const staging = await play("staging");
    const deployed = ledger.readShip(records[0]).findLast((l: any) => l.kind === "program" && l.environment === "staging");
    const watched = await said(() => runDeployCli(["program", request.program, "--target", "web", "--dir", home,
      "--environment", "staging", "--sha256", request.composite_sha256, "--by", "Dana", "--monitor", deployed.id, "--samples=1"]));
    eq([watched.code, watched.out.includes("healthy after 1 of 1"), probes.splice(0)], [0, true, sweep("staging")],
      "monitor checks only the requested staging deployments " + watched.err + watched.out);
    for (const [environment, ids] of [["preview", preview], ["staging", staging]] as const) {
      const retry = await deployProgram(home, { ...request, environment });
      eq([retry.ok, retry.moved.map((s: any) => s.ship_id), probes.splice(0)],
        [true, ids, [...prerequisite(environment), ...sweep(environment)]], "a retry reuses the original moves but checks current health");
    }
    await held("production", "unapproved production");
    eq(members.map(m => at(m.dir, "production")), [null, null, null], "production untouched");
    await play("staging", true);
    const fresh = await play("staging");
    yes(fresh.every((id: string) => !staging.includes(id)), "restaging used new deployments");
    await play("staging", true);
    await play("preview", true);
  } finally { srv.stop(true); }
});

await leg("P32b a degraded preview caller blocks a repeat and promotion until it recovers", async () => {
  const probes: string[] = [];
  let degraded = false;
  let afterRestore: (() => boolean) | undefined;
  const caller = "/invoices/preview/health";
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    probes.push(path);
    return path === caller && (degraded || afterRestore?.()) ? new Response("unavailable", { status: 503 }) : new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port);
    await m.seed("preview");
    await m.seed("staging");
    const preview = { ...m.request, environment: "preview" }, staging = { ...m.request, environment: "staging" };
    const first = await deployProgram(m.home, preview);
    yes(first.ok, "all preview services started healthy");
    const snapshot = () => m.records.map(d => ["ship.jsonl", "rehearsal/web.preview.json", "rehearsal/web.staging.json"]
      .map(file => readFileSync(join(d, file), "utf8")));
    const before = snapshot();
    degraded = true;
    probes.length = 0;
    const plan = await said(() => runDeployCli(["program", m.request.program, "--dir", m.home, "--target", m.request.target,
      "--environment", "staging", "--sha256", m.request.composite_sha256, "--plan", "--json"]));
    eq([plan.code, JSON.parse(plan.out).authorized, probes], [0, false, []], "a local plan neither probes nor authorizes staging");
    await m.held("staging", "a previously healthy preview caller stopped responding successfully");
    yes(probes.includes(caller) && probes.every(path => path.includes("/preview/")), "no request reached staging");
    probes.length = 0;
    const retry = await deployProgram(m.home, preview);
    yes(!retry.ok && probes.includes(caller), "a retry cannot reuse yesterday's healthy result");
    eq(snapshot(), before, "both rejected operations preserve the deployments and their journals");
    degraded = false;
    const recovered = await deployProgram(m.home, preview);
    eq([recovered.ok, recovered.move_id, snapshot()], [true, first.move_id, before], "healthy preview is reused without reinstalling it");
    const promoted = await deployProgram(m.home, staging);
    yes(promoted.ok && promoted.moved.length === m.order.length, "the same signed program can advance after recovery");
    eq(m.members.map(s => at(s.dir, "staging")), m.members.map(s => s.head), "staging received the final set of builds");
    const back = await rollBackProgram(m.home, { ...staging, reason: "exercise recovery" });
    yes(back.ok, "restore staging first");
    // Individual reversals pass. The caller fails only once pricing returns to its original build.
    afterRestore = () => at(m.home, "preview") === m.members[0]!.base;
    const restored = await rollBackProgram(m.home, { ...preview, reason: "exercise recovery" });
    const end = envs.completed(ledger.readShip(m.records[0]), restored.move_id);
    eq(restored.rolled_back.map((s: any) => s.end), m.order.map(() => "rolled back"), "all reversals completed");
    eq([restored.ok, end?.trusted, end?.data.ok, end?.data.phase_health.at(-1)?.http], [false,true,false,503],
      "restored commits alone cannot confirm service recovery");
  } finally { srv.stop(true); }
});

await leg("P32c a caller that fails only after retirement invalidates the rollout and restores the old services", async () => {
  let pricing = "", retired = "", healthyBefore = false, failedAfter = false;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (pricing && new URL(req.url).pathname === "/invoices/preview/health") {
      if (JSON.parse(readFileSync(pricing, "utf8")).commit === retired) {
        failedAfter = true;
        return new Response("old interface unavailable", { status: 503 });
      }
      healthyBefore = true;
    }
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port);
    await m.seed("preview");
    pricing = join(m.records[0]!, "rehearsal/web.preview.json");
    retired = m.members[0]!.head;
    const run = await deployProgram(m.home, { ...m.request, environment: "preview" });
    yes(healthyBefore && failedAfter, "invoices worked during migration and failed after pricing retired the old interface");
    eq(run.moved.map((s: any) => s.end), m.order.map(() => "accepted"), "the individual install checks all passed");
    const end = envs.completed(ledger.readShip(m.records[0]), run.move_id);
    eq([run.ok, end?.trusted, end?.data.ok], [false, true, false], "the signed outcome cannot declare the combined deployment healthy");
    const failure = end.data.phase_health.at(-1);
    eq([failure.service, failure.status, failure.http, failure.commit, failure.deploy], [m.members[1]!.id, "FAILED_HEALTH", 503, m.members[1]!.head, run.moved[1].ship_id], "the signed group failure identifies the affected service and build");
    yes(!JSON.stringify(failure).includes("127.0.0.1"), "no health URL in the signed check");
    eq(run.rolled_back.map((s: any) => [s.step, s.end]), [...m.order].reverse().map(name => [name, "rolled back"]), "all applied steps reversed in order");
    eq(m.members.map(s => at(s.dir)), m.members.map(s => s.base), "every service returned to its original build");
  } finally { srv.stop(true); }
});

await leg("P32d only two fresh failures of the same caller can trigger an authorized reversal of the monitored move", async () => {
  let round = 0, requests = 0, failures: string[] = [];
  const invoiceFailures: number[] = [];
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const service = new URL(req.url).pathname.split("/")[1];
    requests++;
    if (service === "pricing") round++;
    if (service !== failures[round - 1]) return new Response("ok");
    if (service === "invoices") invoiceFailures.push(performance.now());
    return new Response("unavailable", { status: 503 });
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port), preview = { ...m.request, environment: "preview" };
    await m.seed("preview");
    const started = await deployProgram(m.home, preview);
    yes(started.ok, "healthy initial rollout");
    const ask = { ...preview, move: started.move_id, samples: 2, interval_s: 1, auto_rollback: true };
    const journal = () => ledger.readShip(m.records[0]);
    const installed = () => m.records.map(d => readFileSync(join(d, "rehearsal/web.preview.json"), "utf8"));
    const original = installed();
    const refused = async (change: object, why: string) => {
      const count = requests, before = installed();
      const r = await monitorProgram(m.home, { ...ask, ...change }, process.env);
      eq([r.ok, r.state, !!r.rollback, requests, installed()], [false, "held", false, count, before], why);
    };
    await refused({ by: "" }, "a named operator must authorize rollback");
    await refused({ composite_sha256: "0".repeat(64) }, "monitoring needs the reviewed composite");
    await refused({ interval_s: 0 }, "back-to-back requests are not sustained failures");
    await refused({ environment: "production" }, "no production checks or writes");
    const args = ["program", preview.program, "--target", "web", "--environment", "preview", "--dir", m.home,
      "--by", "Dana", "--sha256", preview.composite_sha256, "--json"];
    const monitor = ["--monitor", started.move_id, "--interval", "1", "--samples", "2"];
    const snapshot = () => [requests, journal().length, installed()];
    const untouched = snapshot();
    for (const flags of [["--auto-rollback"], ["--samples", "1"], ["--interval", "2"], ["--monitor"],
      ["--", ...monitor], ["--reason", ...monitor], [...monitor, "--rollback"], [...monitor, "--plan"],
      [...monitor, "--auto-rollback=false"], [...monitor, "--samples=1"], ["--monitor", started.move_id, "--interval=1e2"],
      ["--monitor", started.move_id, "--samples=1", "--auto-rollback"]]) {
      const r = await said(() => runDeployCli([...args, ...flags]));
      eq([r.code, snapshot()], [2, untouched], "invalid monitoring request cannot deploy or probe " + flags.join(" "));
    }
    const sample = (services: string[], automatic = true) => {
      round = 0;
      invoiceFailures.length = 0;
      failures = services;
      return monitorProgram(m.home, { ...ask, auto_rollback: automatic }, process.env);
    };
    const down = ["invoices", "invoices"];
    failures = down;
    round = 0;
    const cli = await said(() => runDeployCli([...args, ...monitor]));
    eq(cli.code, 1, "degraded observation returns nonzero " + cli.err);
    const observed = JSON.parse(cli.out);
    eq([observed.state, observed.samples, !!observed.rollback, round, installed()], ["degraded", 2, false, 2, original],
      "observing a sustained failure alone preserves every deployment");
    const transient = await sample(["invoices"]);
    eq([transient.ok, transient.state, transient.samples, !!transient.rollback, round, installed()], [true, "healthy", 2, false, 2, original],
      "a previous watch cannot supply the first failure and one failed request clears on recovery");
    const changing = await sample(["labels", "invoices"]);
    eq([changing.ok, !!changing.rollback, round, installed()], [false, false, 2, original], "two different failures cannot authorize a reversal");
    const before = journal().length;
    const reversed = await sample(down);
    eq([reversed.state, reversed.samples, reversed.rollback?.ok], ["rolled_back", 2, true], reversed.why);
    yes(invoiceFailures.length === 2 && invoiceFailures[1]! - invoiceFailures[0]! >= 950, "two separate invoice requests a sampling interval apart");
    eq(reversed.rollback.rolled_back.map((s: any) => [s.step, s.end]), [...m.order].reverse().map(s => [s, "rolled back"]), "one full reversal");
    eq(m.members.map(s => at(s.dir)), m.members.map(s => s.base), "the original versions are healthy again");
    const checks = journal().slice(before).filter((r: any) => r.kind === "program_check");
    eq(checks.length, 2, "each observation has a signed record of its own");
    yes(checks[0].id !== checks[1].id, "two distinct checks");
    for (const c of checks) {
      const h = c.data.phase_health.find((x: any) => x.service === m.members[1]!.id);
      eq([c.trusted, c.data.move, c.environment, c.target, h?.deploy, h?.commit, h?.http],
        [true, started.move_id, "preview", "web", started.moved[1].ship_id, m.members[1]!.head, 503], "the same failing caller on the same deployment");
    }
    const receipt = envs.completed(journal(), reversed.rollback.move_id);
    eq([receipt?.trusted, receipt?.data.monitor], [true, checks[1].id], "signed reversal names the second fresh failure");
    const history = (...options: string[]) => said(() => runDeployCli(["history", "--target", "web", "--dir", m.home, ...options]));
    const listed = JSON.parse((await history("--json")).out).filter((l: any) => l.kind === "program_check");
    eq(listed.map((l: any) => l.id), journal().filter((l: any) => l.kind === "program_check").map((l: any) => l.id), "history includes every signed sample in order");
    const report = (await history()).out;
    yes(report.includes(checks[1].id) && report.includes("2/2 degraded") && report.includes("automatic rollback off"), "readable monitoring history");
    failures = [];
    const latest = await deployProgram(m.home, preview);
    yes(latest.ok && latest.move_id !== ask.move, "a fresh deployment of the same commits");
    await refused({}, "the old monitor cannot act on a superseding deployment");
  } finally { srv.stop(true); }
});

await leg("P33 the receiving environment needs the healthy exact base of every service", async () => {
  const m = await phased(GOOD), labels = m.members[2]!;
  await m.seed("preview", m.members.slice(0, 2));
  await m.held("preview", "missing last caller");
  const other = await envs.moveTo(envs.placeOf(labels.dir), { target: m.request.target, environment: "preview", commit: labels.head });
  eq(other.end, "accepted", "independent healthy caller");
  await m.held("preview", "last caller is already on a different deployment");
  await m.seed("preview", [labels]);
  await m.seed("staging", m.members.slice(0, 2));
  yes((await deployProgram(m.home, { ...m.request, environment: "preview" })).ok, "correct preview baseline");
  await m.held("staging", "missing last staging baseline");
});

/** Drop previously valid records without resigning a replacement. */
const damaged = async (path: string, change: (s: string) => string, why: string, check: (why: string) => Promise<void>) => {
  const before = readFileSync(path, "utf8"), altered = change(before);
  yes(before !== altered, why + " happened");
  try {
    writeFileSync(path, altered);
    await check(why);
  } finally { writeFileSync(path, before); }
};
const omitStart = (id: string, count?: number) => (raw: string) => raw.trimEnd().split("\n").filter(line => {
  const row = JSON.parse(line);
  return row.id !== id || row.data.end !== "started" || (count !== undefined && row.data.moved.length + row.data.rolled_back.length !== count);
}).join("\n") + "\n";
const dropSignature = (raw: string) => JSON.stringify({ ...JSON.parse(raw), signature: undefined });

await leg("P32e a lost intermediate receipt or an unreachable health endpoint cannot authorize a reversal", async () => {
  let fail: (() => void) | undefined, closed = false;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (fail && new URL(req.url).pathname === "/invoices/preview/health") {
      fail();
      return new Response("unavailable", { status: 503 });
    }
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port), preview = { ...m.request, environment: "preview" };
    await m.seed("preview");
    const started = await deployProgram(m.home, preview);
    yes(started.ok, "healthy initial rollout");
    const monitor = () => monitorProgram(m.home, { ...preview, move: started.move_id, samples: 2, interval_s: 1, auto_rollback: true }, process.env);
    const file = join(m.records[0]!, "deploys", started.moved[0].ship_id + ".json"), signed = readFileSync(file, "utf8");
    let calls = 0;
    fail = () => { if (++calls === 2) writeFileSync(file, dropSignature(signed)); };
    const drift = await monitor();
    eq([calls, drift.ok, drift.state, !!drift.rollback], [2, false, "held", false], "even the final failed probe must revalidate the superseded expansion");
    writeFileSync(file, signed);
    await srv.stop(true);
    closed = true;
    const unreachable = await monitor();
    yes(!unreachable.ok && !unreachable.rollback && unreachable.samples > 0, "connection loss is not evidence against a service");
    eq(m.members.map(s => at(s.dir)), m.members.map(s => s.head), "all deployments stayed in place");
    yes(!m.records.some(d => ledger.readShip(d).some((l: any) => l.kind === "rollback")), "no reversal was even reserved");
  } finally { if (!closed) srv.stop(true); }
});

/** Simulate independent, signed drift even though the local CLI now refuses to
 * replace this caller directly. Keep both the original and the new records. */
function replaceCaller(dir: string, commit: string): string {
  const p = envs.placeOf(dir), rows = p.lines.filter((l: any) => l.kind === "deploy" && l.commit === commit && l.environment === "preview");
  const last = rows.at(-1), id = ledger.newShipId(new Date());
  yes(last?.trusted && last.data.end === "accepted" && last.data.phased, "signed phased source");
  const { signature: _signature, ...fields } = JSON.parse(readFileSync(join(p.recordDir, last.data.statement), "utf8"));
  ledger.writeStatement(p.recordDir, id, { ...fields, id });
  for (const { v, trusted, data, ...r } of rows.filter((l: any) => l.id === last.id)) {
    const { phased, program_move, ...rest } = data;
    ledger.appendShip(p.recordDir, { ...r, id, data: { ...rest, ...(data.statement ? { statement: "deploys/" + id + ".json" } : {}) } });
  }
  writeFileSync(join(p.recordDir, "rehearsal/web.preview.json"), JSON.stringify({ commit, id }));
  const changed = envs.placeOf(dir), active = ledger.standings(changed.lines).find((s: any) => s.environment === "preview");
  yes(active?.deploy === id && active.healthy && envs.rehearsalMatches(changed, { target: "web", environment: "preview" }, active), "independent owner is healthy");
  return id;
}

await leg("P34 staging requires the whole preview history and its original owners", async () => {
  const m = await phased(GOOD);
  await m.seed("preview");
  await m.seed("staging");
  const preview = await deployProgram(m.home, { ...m.request, environment: "preview" });
  yes(preview.ok, "healthy preview");
  const file = ledger.shipFile(m.records[0]), first = preview.moved[0].ship_id;
  const check = async (why: string) => {
    await m.held("staging", why);
    await m.held("preview", why);
    await m.held("preview", why, true);
  };
  await damaged(file, omitStart(preview.move_id, 1), "missing program progress after expansion", check);
  await damaged(file, omitStart(first), "missing start for expansion", check);
  await damaged(join(m.records[0], "deploys", first + ".json"), dropSignature, "changed expansion receipt", check);
  const caller = m.members[1]!;
  const other = await envs.moveTo(envs.placeOf(caller.dir), { target: m.request.target, environment: "preview", commit: caller.head });
  yes(!other.ok && other.refused.join(" ").includes("signed phased program"), "no direct replacement of a phased build");
  replaceCaller(caller.dir, caller.head);
  await m.held("staging", "another operation replaced the first caller");
  await m.held("preview", "another operation owns the first caller");
  await m.held("preview", "another operation owns the first caller", true);
});

await leg("P35 an interrupted reverse can continue without undoing retirement twice", async () => {
  const m = await phased(GOOD), ask = { ...m.request, environment: "preview" };
  await m.seed(ask.environment);
  await m.seed("staging");
  const rollout = await deployProgram(m.home, ask);
  yes(rollout.ok, "healthy preview " + JSON.stringify(rollout.refused));
  const prior = await interruptAfterOne(m.home, ask.program, true, ask.composite_sha256);
  const pricing = m.members[0]!, undone = prior.data.rolled_back[0];
  eq([undone.step, undone.end, at(m.home)], ["home~contract", "rolled back", pricing.expanded], "both callers still use the expanded build");
  eq(m.members.slice(1).map(m => at(m.dir)), m.members.slice(1).map(m => m.head), "neither caller moved yet");
  await m.held("preview", "a fresh deploy during an interrupted rollback");
  await m.held("staging", "promotion of an interrupted preview");
  const file = ledger.shipFile(m.records[0]), check = (why: string) => m.held("preview", why, true);
  await damaged(join(m.records[0], "deploys", undone.ship + ".json"), dropSignature, "unsigned reversal statement", check);
  await damaged(file, omitStart(prior.id, 0), "missing start of the interrupted reversal", check);
  await damaged(file, omitStart(undone.ship), "missing start of the first reversed step", check);
  const back = await rollBackProgram(m.home, { ...ask, reason: "continue rehearsal" });
  yes(back.ok && back.move_id !== prior.id, "the next owner completes the reversal " + JSON.stringify(back.refused));
  const history = ledger.settled(ledger.readShip(m.records[0])).filter((l: any) => l.kind === "rollback");
  eq(history.map((l: any) => [l.trusted, l.data.program_move, l.commit]), [[true, prior.id, pricing.head], [true, back.move_id, pricing.expanded]], "each pricing step reversed exactly once");
  eq(history[0].id, undone.ship, "the first reversal was retained");
  eq(history.map((l: any) => l.data.rolled_back_deploy), [rollout.moved[3].ship_id, undone.ship], "each reversal takes back the current owner");
  eq(m.members.map(m => at(m.dir)), m.members.map(m => m.base), "all baselines restored");
});

for (const [reverse, probe, unhealthy] of [[false,2,false], [true,2,false], [false,3,false], [true,3,false], [false,3,true]] as const)
await leg("P36 a changed earlier " + (reverse ? "reversal" : "deployment") + " blocks success at probe " + probe + (unhealthy ? " even with a failed response" : ""), async () => {
  let onPrice: (() => boolean) | undefined;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
    if (new URL(req.url).pathname === "/pricing/preview/health" && onPrice?.() && unhealthy) return new Response("down", {status:503});
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port);
    await m.seed("preview");
    const request = { ...m.request, environment: "preview" };
    if (reverse) yes((await deployProgram(m.home, request)).ok, "healthy preview");
    let seen = 0, changed = false;
    onPrice = () => {
      if (++seen !== probe) return false;
      const first = ledger.settled(ledger.readShip(m.records[0])).find((r: any) => r.kind === (reverse ? "rollback" : "deploy") &&
        r.commit === (reverse ? m.members[0]!.head : m.members[0]!.expanded));
      eq([first?.trusted, first?.data.end], [true, reverse ? "rolled back" : "accepted"], "the expansion was installed");
      const file = join(m.records[0], "deploys", first.id + ".json");
      writeFileSync(file, dropSignature(readFileSync(file, "utf8")));
      changed = true;
      return true;
    };
    const result = reverse ? await rollBackProgram(m.home, { ...request, reason: "rehearsal" }) : await deployProgram(m.home, request);
    yes(changed, "the pricing probe changed the earlier deployment statement");
    if (!reverse) eq(result.rolled_back, [], "no reversal without verified history");
    const end = envs.completed(ledger.readShip(m.records[0]), result.move_id);
    yes(!result.ok && end?.data.ok !== true, "no successful rollout with missing signed evidence");
  } finally { srv.stop(true); }
});

await leg("P37 a phased merge and an unsigned build need fresh verification", async () => {
  const m = await phased(GOOD);
  await m.seed("preview");
  const { verifyMergedRehearsal } = await import(src("ship/program_deploy.ts"));
  const host = () => { throw new Error("a retirement needs its own verified merge before observing or building"); };
  const review = await verifyMergedRehearsal(m.home, m.request, { observe: host, snapshot: host, run: host, build: host }, process.env);
  yes(!review.ok && review.why.includes("retirement"), "hold a phased merge before contacting the host");
  const { runFront } = await import(src("ship/front.ts")), { typeAt } = await import(src("ship/adapters/hosted_preview.ts"));
  const { finishedGoal } = await import(src("workspace/index.ts"));
  const result = await finishedGoal(m.home, m.goal);
  eq(result?.composite_sha256, m.request.composite_sha256, "hand off the verified goal");
  const b = result.builds[0];
  eq(typeAt(b.dir, b.commit), "static", "the first build really is previewable");
  const calls: string[] = [];
  const front = await said(() => runFront(["--workspace", "checkout", "--deploy", "--destination", "preview", "--github", m.goal], {
    workspace: async () => { calls.push("workspace"); return { rc: 0, goal: result }; },
    build: async () => { calls.push("build"); return 0; },
    deploy: async () => { calls.push("deploy"); return 0; },
    preview: async () => { calls.push("preview"); return { rc: 0, url: GOOD }; },
    publish: async () => { calls.push("publish"); return 0; },
  }, { ...process.env }));
  eq([front.code, calls], [1, ["workspace"]], "a targetless phased preview stops before preview or publication");
  yes(front.err.includes("local rehearsal target"), "the refusal explains how to run the local rehearsal");
  const c = m.changes[2]!;
  await damaged(join(c.dir, ".loki", "runs", c.run_id, "receipt.json"), raw => JSON.stringify({ ...JSON.parse(raw), verification: undefined }),
    "a caller lost its original signed receipt", why => m.held("preview", why));
});

await leg("P38 an independent owner of the same caller commit stops a phased reversal", async () => {
  let interrupt: (() => Promise<void>) | undefined;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
    if (new URL(req.url).pathname === "/pricing/preview/health") {
      const once = interrupt;
      interrupt = undefined;
      await once?.();
    }
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port), ask = { ...m.request, environment: "preview" };
    await m.seed("preview");
    yes((await deployProgram(m.home, ask)).ok, "healthy preview");
    let owner: string | undefined;
    const caller = m.members[1]!;
    interrupt = async () => {
      owner = replaceCaller(caller.dir, caller.head);
    };
    const back = await rollBackProgram(m.home, { ...ask, reason: "rehearsal" });
    yes(owner, "an independent deployment finished while restoring expansion");
    eq([back.ok, back.rolled_back.map((s: any) => s.end)], [false, ["held", "not reached", "not reached", "not reached"]], "stop before either caller moves");
    eq(envs.placeOf(caller.dir).lines.at(-1).id, owner, "the other deployment stands");
    eq(m.members.map(m => at(m.dir)), m.members.map(m => m.expanded ?? m.head), "the original contract remains available");
    await m.held("preview", "unrelated owner on a retry", true);
  } finally { srv.stop(true); }
});

await leg("P39 a merge may change the commit ID only if it keeps the worker's entire verified tree", async () => {
  for (const landing of ["merged", "edited"] as const) {
    const m = await phased(GOOD, landing);
    await m.seed("preview");
    if (landing === "edited") await m.held("preview", "an untested file on the merge commit");
    else {
      const preview = await deployProgram(m.home, { ...m.request, environment: "preview" });
      yes(preview.ok && preview.moved[1].commit === m.members[1]!.head, "deploy the integrated commit with the sealed worker tree");
    }
  }
});

await leg("P40 different phased locations cannot rely on the same health response", async () => {
  const m = await phased(GOOD, "direct", true);
  await m.seed("preview");
  await m.held("preview", "the same preview probe with and without a trailing slash");
});

await leg("P41 program --plan reads signed order, checks and blockers without writing or asking a provider", async () => {
  const { chmodSync, lstatSync, readdirSync, renameSync } = await import("node:fs");
  const m = await joint("http://127.0.0.1:1", "http://127.0.0.1:2");
  const { RECEIPT_SIGNER_BASENAME } = await import(src("util/receipt_signer.ts"));
  const home = join(T, "review-home"), keys = join(home, ".loki", "keys"), key = join(keys, RECEIPT_SIGNER_BASENAME);
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const pem = String(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
  writeFileSync(key, pem, { mode: 0o600 });
  const cfg = join(home, ".gitconfig");
  writeFileSync(cfg, '[trace2]\n eventTarget = ' + join(home, "git-config-trace") + '\n');
  const prior = process.env["LOKI_RECEIPT_SIGNING_KEY"];
  const sign = () => {
    process.env["LOKI_RECEIPT_SIGNING_KEY"] = pem;
    try { return m.write().composite_sha256; }
    finally {
      if (prior === undefined) delete process.env["LOKI_RECEIPT_SIGNING_KEY"];
      else process.env["LOKI_RECEIPT_SIGNING_KEY"] = prior;
    }
  };
  m.body.steps[0]!.owners.push("orders-team");
  const digest = sign();
  const state = () => {
    const hash = createHash("sha256");
    const visit = (file: string): void => {
      const s = lstatSync(file);
      hash.update(JSON.stringify([file, s.mode, s.mtimeMs, s.size]));
      if (s.isDirectory()) for (const name of readdirSync(file).sort()) visit(join(file, name));
      else if (s.isFile()) hash.update(readFileSync(file));
    };
    for (const dir of [home, m.home, m.dep.dir, m.other.dir]) visit(dir);
    return hash.digest("hex");
  };
  const check = (expected: number, extra: string[] = ["--plan", "--json"], environment = "preview", entry: "bin" | "legacy" | "source" = "bin") => {
    const before = state();
    const words = ["program", m.ask.program, "--target", "web", "--environment", environment];
    const command = entry === "source" ? [process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", src("cli.ts")]
      : [join(ROOT, entry === "legacy" ? "autonomy/loki" : "bin/loki")];
    const r = spawnSync(command[0]!, [...command.slice(1), "deploy", ...(entry === "legacy" ? [...extra, ...words] : [...words, ...extra])],
      { cwd: m.home, encoding: "utf8", timeout: 25000, env: { PATH: process.env["PATH"], HOME: home, TMPDIR: T,
        BUN_FROM_SOURCE: "1", ...(entry === "source" ? { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } : {}), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: cfg, LOKI_POLICY_RECORD: "1",
        GIT_DIR: join(m.home, ".git"), GIT_TRACE: join(home, "git-trace"), GIT_TRACE2_EVENT: join(home, "git-trace2"), GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false" } });
    eq(r.status, expected, "plan exit " + r.stderr.slice(0, 120));
    eq(state(), before, "a checkout, record, policy, key or profile changed with " + JSON.stringify(extra));
    yes(!/PRIVATE KEY|127\.0\.0\.1|test-secret/.test(r.stdout + r.stderr), "private target or key leaked");
    return extra.includes("--json") ? JSON.parse(r.stdout) : r.stdout;
  };
  yes(check(0, ["--plan", "--help"]).includes("--plan"), "discoverable usage");
  const p = check(0);
  eq(check(0, ["--plan", "--json"], "preview", "source"), p, "direct policy reads use the sanitized Git environment");
  eq([p.mode, p.authorized, p.composite_sha256, p.order, p.rollback_order], ["local_review", false, digest, [".", "dep"], ["dep", "."]], "reviewed signed order");
  eq(p.steps.map((s: any) => s.commit), m.body.steps.map(s => s.head), "exact commits");
  eq(p.steps[0].owners, ["orders-team"], "named owners");
  yes(p.unchecked.some((s: string) => s.includes("Pending messages")) && p.steps.every((s: any) => s.checked && s.target_sha256), "local and deferred checks");
  const human = check(0, ["--plan", "--sha256", digest]);
  yes(human.includes(digest) && human.includes("orders-team") && human.includes("Nothing moved") && human.includes("Pending messages"), "review wording");
  yes(check(1, undefined, "staging").refused.some((s: string) => /preview/.test(s)), "preview prerequisite");
  yes(check(1, undefined, "production").refused.some((s: string) => /named person/.test(s)), "approval prerequisite");
  eq(check(1, ["--plan", "--json", "--sha256", "0".repeat(64)]).order, [], "mismatched digest");
  check(1, ["--plan", "--json", "--require-workspace-digest"]);
  for (const flags of [["--rollback", "--plan", "--by", "A", "--reason", "B"], ["--plan=0"], ["--", "--plan"], ["--by", "--plan"], ["--plan", "--commit", "HEAD"]]) check(2, flags);
  eq(check(0, ["--plan", "--json"], "preview", "legacy"), p, "either launcher and flag position");
  check(2, ["--plan=0"], "preview", "legacy");
  check(2, ["--plan", "--rollback"], "preview", "legacy");
  const global = join(home, ".loki", "policies.json");
  writeFileSync(global, JSON.stringify({ actions: { deploy: "deny" } }));
  yes(check(1).refused.some((s: string) => /policy/.test(s)), "global deploy denial still applies");
  renameSync(global, global + ".away");
  const config = join(m.dep.dir, ".loki", "policies.json"), saved = readFileSync(config, "utf8");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(saved), actions: { deploy: "deny" } }));
  yes(check(1).refused.some((s: string) => /policy/i.test(s)), "local deploy policy refusal");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(saved), actions: { deploy: "require_approval" } }));
  yes(check(1).refused.some((s: string) => /requires approval/.test(s)), "unanswered policy approval");
  writeFileSync(config, policy("https://outside.invalid/test-secret"));
  yes(check(1).refused.some((s: string) => /loopback/.test(s)), "remote health is unknown even on a rehearsal provider");
  writeFileSync(config, saved);
  m.body.workspace.goal_verdict = "NOT_PROVEN";
  sign();
  const held = check(1);
  eq([held.outcome, held.order, held.steps.some((s: any) => s.checked)], ["NOT_PROVEN", p.order, false], "intact signature cannot lift a held goal");
  m.body.workspace.goal_verdict = "VERIFIED";
  sign();
  chmodSync(key, 0o644);
  yes(check(1).refused.some((s: string) => /permission/.test(s)), "unsafe key held without changing its mode");
  chmodSync(key, 0o600);
  chmodSync(keys, 0o755);
  check(1);
  chmodSync(keys, 0o700);
  renameSync(key, key + ".away");
  eq(check(1).order, [], "no key and no silent creation");
  renameSync(key + ".away", key);
  // A trusted start is no proof that a local write finished or was healthy. Even
  // with a matching file an inspection cannot retry, probe the process or give permission.
  const { recordDir, repoId } = await import(src("util/repo_record.ts"));
  const { linkSync, symlinkSync, unlinkSync } = await import("node:fs");
  const dir = recordDir(repoId(m.home), { HOME: home, LOKI_DATA_DIR: join(home, ".loki") });
  const folder = join(dir, "rehearsal"), site = join(folder, "web.preview.json");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "faults.json"), '{"fail":1}'); // a provider call would consume the fault
  const common = { at: new Date().toISOString(), target: "web", environment: "preview", by: null };
  const start = { end: "started", pid: process.pid, rehearsal: true }, commit = p.steps[0].commit;
  const parent = "ship-private-parent", id = "ship-private-child";
  process.env["LOKI_RECEIPT_SIGNING_KEY"] = pem;
  try {
    ledger.appendShip(dir, { ...common, id: parent, kind: "program", commit: null,
      data: { ...start, program: m.ask.program, order: p.order, reverse: false, moved: [], rolled_back: [], composite_sha256: digest } });
    ledger.appendShip(dir, { ...common, id, kind: "deploy", commit, data: { ...start, program_move: parent, provider: "rehearsal",
      target_sha256: p.steps[0].target_sha256, data: null, now: { state: "unknown", commit, healthy: false, url: null } } });
  } finally {
    if (prior === undefined) delete process.env["LOKI_RECEIPT_SIGNING_KEY"];
    else process.env["LOKI_RECEIPT_SIGNING_KEY"] = prior;
  }
  const pending = (matches: boolean) => {
    const result = check(1), row = result.steps[0].recorded;
    eq([result.ok, result.authorized, row.state, row.healthy, row.pointer],
      [false, false, "unknown", false, matches ? "matches_unconfirmed_start" : "different_or_unreadable"], "incomplete preview is held");
    yes(!JSON.stringify(result).includes("ship-private-"), "pending deployment identifiers stay private");
  };
  writeFileSync(site, JSON.stringify({ commit, id }) + "\n");
  pending(true);
  pending(true);
  const note = check(1, ["--plan"]);
  yes(note.includes("unconfirmed") && !note.includes("ship-private-"), "an owner sees uncertainty without identifiers");
  renameSync(site, site + ".saved");
  pending(false);
  symlinkSync(site + ".saved", site);
  pending(false);
  unlinkSync(site);
  linkSync(site + ".saved", site);
  pending(false);
  unlinkSync(site);
  writeFileSync(site, JSON.stringify({ commit, id: "test-secret" }));
  pending(false);
  writeFileSync(site, JSON.stringify({ commit: "0".repeat(40), id }));
  pending(false);
  writeFileSync(site, '{"id":"test-secret","id":"' + id + '","commit":"' + commit + '"}');
  pending(false);
  writeFileSync(site, "{");
  pending(false);
  renameSync(site + ".saved", site);
  m.body.steps[0]!.owners.push("another-owner");
  sign();
  eq(check(1).steps[0].recorded.pointer, null, "another signed order cannot claim the write");
  m.body.steps[0]!.owners.pop();
  sign();
  const file = ledger.shipFile(dir);
  writeFileSync(file, '{"v":1', { flag: "a" });
  eq(check(1).steps[0].recorded, null, "a torn record cannot validate a local file");
  git(m.dep.dir, "branch", "-f", m.branch, "main");
  yes(check(1).refused.some((s: string) => /branch/.test(s)), "moved signed ref");
  const proof = join(m.home, ".loki", "milestones", m.ask.program + ".composite", "receipts", "root.json");
  writeFileSync(proof, "test-secret");
  eq(check(1).order, [], "tampered proof never yields a trusted plan");
});

await leg("P42 phased customer observations bind completed preview, retries and reversal to exact local state", async () => {
  const { planProgram } = await import(src("ship/program_deploy.ts"));
  const { unlinkSync, symlinkSync, linkSync } = await import("node:fs");
  let probes = 0, incident = false;
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    probes++;
    if (incident && new URL(req.url).pathname === "/invoices/staging/health") {
      incident = false;
      return new Response("lost acknowledgement", { status: 503 });
    }
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port, "direct", false, true);
    await m.seed("preview");
    await m.seed("staging");
    const preview = { ...m.request, environment: "preview" }, staging = { ...m.request, environment: "staging" };
    const source = join(m.records[0]!, "rehearsal", "effects");
    const file = (env: string) => join(source, "web." + env + ".json");
    const snap = () => [probes, ...m.records.map(d => ledger.readShip(d).length)];
    const review = async (ask: typeof preview, ok: boolean) => {
      const before = snap();
      const r = await planProgram(m.home, ask, process.env);
      eq([r.ok, r.authorized, snap()], [ok, false, before], "local review only " + JSON.stringify(r.refused));
      return r;
    };
    const record = (challenge: string, more: object = {}) => ({ version: 1, boundary_sha256: challenge,
      observed_at: new Date().toISOString(), generation: 1, complete: true,
      expected: 3, settled: 3, pending: 0, failed: 0, duplicate: 0, unknown: 0, ...more });
    const put = (environment: string, body: object) => writeFileSync(file(environment), JSON.stringify(body), { mode: 0o600 });
    const first = await deployProgram(m.home, preview);
    yes(first.ok && first.moved.length === 4, "all four preview installs " + JSON.stringify(first.refused));
    eq(first.reconciliation?.[0]?.state, "waiting", "infrastructure accepted, observations due");
    const challenge = first.reconciliation[0].boundary_sha256, before = snap();
    const watch = await monitorProgram(m.home, { ...preview, move: first.move_id, samples: 2, interval_s: 1, auto_rollback: true }, process.env);
    eq([watch.state, !!watch.rollback, snap()], ["held", false, before], "customer effects prohibit automatic recovery before any probe or write");
    await m.held("staging", "no preview observation");
    await m.held("preview", "completed sequence cannot bypass the check");
    const missing = await review(staging, false);
    eq(missing.reconciliation[0].boundary_sha256, challenge, "challenge stays stable while the application reports");
    const cli = ["program", m.request.program, "--dir", m.home, "--target", "web", "--environment", "staging", "--sha256", m.request.composite_sha256, "--plan"];
    const json = await said(() => runDeployCli([...cli, "--json"]));
    const waiting = JSON.parse(json.out).reconciliation[0];
    eq([json.code, waiting.boundary_sha256, join(HOME, waiting.file)], [1, challenge, file("preview")], "read-only reporter contract");
    eq(snap(), before, "no provider request or move on missing evidence");
    mkdirSync(source, { mode: 0o700 });
    for (const delta of [{ pending: 1, settled: 2 }, { failed: 1, settled: 2 }, { duplicate: 1, settled: 2 }, { unknown: 1, settled: 2 },
      { observed_at: new Date(0).toISOString() }, { observed_at: new Date(Date.now() + 3600000).toISOString() },
      { boundary_sha256: "a".repeat(64) }, { complete: false }, { generation: 0 }, { expected: 4 }, { settled: -1 },
      { unknown: "0" }, { pending: null }, { more: 1 }]) {
      put("preview", record(challenge, delta));
      await review(staging, false);
    }
    for (const bytes of ['{"version":1,' + JSON.stringify(record(challenge)).slice(1), " ".repeat(8192), "{"]) {
      writeFileSync(file("preview"), bytes);
      await review(staging, false);
    }
    put("staging", record(challenge));
    unlinkSync(file("preview"));
    symlinkSync(file("staging"), file("preview"));
    await review(staging, false);
    unlinkSync(file("preview"));
    linkSync(file("staging"), file("preview"));
    await review(staging, false);
    unlinkSync(file("preview"));
    put("preview", record(challenge));
    await review(staging, true);
    const words = await said(() => runDeployCli(cli));
    yes(words.code === 0 && words.out.includes("operator controlled") && words.out.includes(challenge), "bounded human summary");
    eq(snap(), before, "reading all the application reports makes no requests or moves");
    const repeat = await deployProgram(m.home, preview);
    eq([repeat.ok, repeat.move_id, snap()], [true, first.move_id, [before[0]! + m.members.length, ...before.slice(1)]],
      "a clear observation permits a retry with fresh health checks and no writes");
    incident = true;
    const failure = await deployProgram(m.home, staging);
    yes(!failure.ok && failure.rolled_back.length > 0 && !incident, "automatic reversal still runs");
    const used = envs.completed(ledger.readShip(m.records[0]), failure.move_id);
    yes(used?.trusted && used.data.observations?.[0]?.boundary_sha256 === challenge, "failed attempt retained its observation");
    const retry = failure.reconciliation.find((r: any) => r.environment === "staging");
    yes(retry && retry.boundary_sha256 !== challenge, "restored staging requires its own observation");
    const { customerReview } = await import(join(ROOT, "packages/control-plane/src/server/routes/ship.ts"));
    const { repoId } = await import(src("util/repo_record.ts"));
    const hub = async (move: string, state: string, clear: boolean, pending?: number) => {
      const before = snap();
      const view = await customerReview(join(ROOT, "bin/loki"), { key: repoId(m.home).key, dir: m.home }, move, "web", "staging");
      eq([view?.state, view?.plan_passed, view?.totals?.pending, snap()], [state, clear, pending, before], "read-only Hub matches staged service report");
      yes(!JSON.stringify(view).includes("rehearsal/effects"), "report file stays private");
    };
    put("staging", record(retry.boundary_sha256, { pending: 2, settled: 1 }));
    await hub(failure.move_id, "outstanding", false, 2);
    await m.held("staging", "outstanding messages on restored service");
    put("staging", record(retry.boundary_sha256, { generation: 2 }));
    put("preview", record(challenge));
    await m.held("staging", "same generation cannot replace a previously admitted observation");
    put("preview", record(challenge, { generation: 2 }));
    const staged = await deployProgram(m.home, staging);
    yes(staged.ok && staged.moved.length === 4, "retry after reconciliation " + JSON.stringify(staged.refused));
    await review(staging, false);
    const accepted = staged.reconciliation.find((r: any) => r.environment === "staging");
    yes(accepted.boundary_sha256 !== retry.boundary_sha256, "old clear result cannot certify new staging");
    await hub(staged.move_id, "waiting", false);
    put("staging", record(accepted.boundary_sha256, { generation: 3 }));
    await hub(staged.move_id, "observed_clear", true, 0);
    await review(staging, true);
    unlinkSync(file("preview"));
    unlinkSync(file("staging"));
    await m.held("staging", "completed staging still requires application evidence");
    const undo = await rollBackProgram(m.home, { ...staging, reason: "local recovery" });
    yes(undo.ok && undo.rolled_back.length === 4 && undo.reconciliation.some((r: any) => r.environment === "staging" && r.state === "waiting"), "rollback needs no application record and leaves a new observation due");
  } finally { srv.stop(true); }
});

await leg("P43 a changed observation during activation cannot advance a pointer", async () => {
  const m = await phased(GOOD, "direct", false, true), primary = m.records[0]!;
  await m.seed("preview");
  await m.seed("staging");
  const first = await deployProgram(m.home, { ...m.request, environment: "preview" });
  const root = join(primary, "rehearsal"), folder = join(root, "effects");
  mkdirSync(folder, { mode: 0o700 });
  const observation = join(folder, "web.preview.json");
  const pointers = () => m.records.map(d => readFileSync(join(d, "rehearsal/web.staging.json"), "utf8"));
  const before = pointers(), stage = { ...m.request, environment: "staging" };
  const clear = (file: string, digest: string, generation: number) => writeFileSync(file, JSON.stringify({ version: 1,
    boundary_sha256: digest, observed_at: new Date().toISOString(), generation, complete: true,
    expected: 1, settled: 1, pending: 0, failed: 0, duplicate: 0, unknown: 0 }), { mode: 0o600 });
  for (const i of [0, 1]) {
    clear(observation, first.reconciliation[0].boundary_sha256, i + 1);
    const dir = m.records[i]!, fault = join(dir, "rehearsal", "faults.json");
    writeFileSync(fault, JSON.stringify({ slow_ms: 1000 }));
    let replaced = false;
    const watch = setInterval(() => {
      if (!replaced && ledger.readShip(dir).some((r: any) => r.kind === "deploy" && r.environment === "staging" && r.data.program_move && r.data.end === "started")) {
        writeFileSync(observation, "{}");
        replaced = true;
      }
    }, 20);
    try {
      const result = await deployProgram(m.home, stage);
      yes(replaced && !result.ok && result.refused.some((line: string) => /observation/.test(line)), "recheck at provider activation");
      eq(pointers().slice(i), before.slice(i), "no change at or after withdrawn reservation");
      eq(result.rolled_back.map((s: any) => s.end), i ? ["rolled back"] : [], "restore only the applied prefix");
      const lines = ledger.readShip(dir), last = lines.findLast((l: any) => l.kind === "deploy");
      yes(last?.trusted && last.data.end === "withdrawn" && last.data.retained === JSON.parse(before[i]!).id, "signed reason for preserved owner");
      clear(join(folder, "web.staging.json"), result.reconciliation.find((o: any) => o.environment === "staging").boundary_sha256, 1);
    } finally { clearInterval(watch); writeFileSync(fault, "{}"); }
  }
  clear(observation, first.reconciliation[0].boundary_sha256, 3);
  const retry = await deployProgram(m.home, stage);
  yes(retry.ok && retry.moved.length === 4, "fresh observations permit a complete retry " + JSON.stringify(retry.refused));

  const { rehearsalDeploy, refusedBeforeWrite } = await import(src("ship/providers.ts"));
  const held = await rehearsalDeploy.deploy({ recordDir: primary, id: "no-write", environment: "preview", target: { name: "web" }, rehearsalGuard: () => false, commit: "a".repeat(40) });
  eq([refusedBeforeWrite(rehearsalDeploy, held), refusedBeforeWrite({ ...rehearsalDeploy }, held),
    refusedBeforeWrite(rehearsalDeploy, { ...held }), refusedBeforeWrite({ name: "remote", rehearsal: false }, held)], [true, false, false, false],
    "no non-write credit for another adapter, a lookalike, or remote claims");
});

function reportKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { raw: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    sign: (fields: unknown[]) => signReport(null, Buffer.from(JSON.stringify(fields)), privateKey).toString("hex") };
}

await leg("P44 application records opt in only via an exact simple local policy", async () => {
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const dir = join(T, "phase-policy"), file = join(dir, ".loki", "policies.json");
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  const base = JSON.parse(policy(GOOD)).production.targets[0];
  for (const e of base.environments) base.url[e] = GOOD + "/web/" + e;
  const valid = { version: 1, max_age_s: 300 };
  const read = (extra: Record<string, unknown>) => {
    writeFileSync(file, JSON.stringify({ production: { targets: [{ ...base, phase_effects: valid, ...extra }] } }));
    try { productionPolicy(dir); return true; } catch { return false; }
  };
  yes(read({}), "typed rehearsal policy");
  yes(read({ phase_effects: { ...valid, match_operations: true } }), "explicit per-operation policy");
  const pin = "a".repeat(64);
  yes(read({ phase_effects: { ...valid, match_operations: true, expected_operations_sha256: pin } }), "pinned expectation");
  const sender = reportKey().raw, receiver = reportKey().raw;
  const signed = { ...valid, match_operations: true, expected_operations_sha256: pin,
    expected_outcomes_sha256: "b".repeat(64), report_keys: { sender, receiver } };
  yes(read({ phase_effects: signed }), "outcomes require an intake and distinct source keys");
  for (const field of ["match_operations", "expected_operations_sha256", "expected_outcomes_sha256", "report_keys"]) {
    yes(!read({ phase_effects: { ...signed, [field]: undefined } }), "incomplete outcome policy without " + field);
  }
  for (const report_keys of [null, [], { sender }, { sender, receiver: sender }, { sender, receiver, other: sender },
    { sender: sender.slice(1), receiver }, { sender, receiver: "A".repeat(64) }, { sender, receiver: "g".repeat(64) }])
    yes(!read({ phase_effects: { ...signed, report_keys } }), "malformed or ambiguous report keys");
  for (const expected_outcomes_sha256 of [null, 1, pin.slice(1), pin.toUpperCase(), " " + pin])
    yes(!read({ phase_effects: { ...signed, expected_outcomes_sha256 } }), "invalid outcome pin");
  yes(!read({ phase_effects: { ...valid, expected_operations_sha256: pin } }), "no pin on aggregate mode");
  for (const invalid of [null, 1, true, pin.slice(1), pin.toUpperCase(), " " + pin])
    yes(!read({ phase_effects: { ...valid, match_operations: true, expected_operations_sha256: invalid } }), "reject malformed pin");
  for (const flag of [false, "true", 1, null]) yes(!read({ phase_effects: { ...valid, match_operations: flag } }), "strict operation mode");
  for (const phase_effects of [null, true, { version: 1 }, { ...valid, version: 2 }, { ...valid, max_age_s: "1" },
    { ...valid, max_age_s: 0 }, { ...valid, max_age_s: 3601 }, { ...valid, path: "use-this-instead" }])
    yes(!read({ phase_effects }), "reject malformed observation policy");
  for (const extra of [{ provider: "cli" }, { url: { ...base.url, preview: "https://example.invalid" } }, { read_only_checks: [] }, { database: { provider: "rehearsal" } }])
    yes(!read(extra), "reject nonlocal or integrated observation targets");
});

for (const pair of [false, true]) await leg(pair ? "P47 mismatched operation IDs stop mid-rollout and trigger reversal" :
  "P45 a phased customer gate binds direct commands and every forward activation", async () => {
  let change: (() => void) | undefined;
  // Apart from the probes: what the browser of this computer, when it has one, reads for the accessibility report after an accepted deploy.
  const probes: string[] = [], pages: string[] = [];
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    (req.headers.get("user-agent")?.includes("Chrome/") ? pages : probes).push(path);
    if (path === "/pricing/staging/health" && change) {
      const once = change;
      change = undefined;
      once();
    }
    return new Response("ok");
  } });
  try {
    const m = await phased("http://127.0.0.1:" + srv.port, "direct", false, pair ? "pair" : true);
    const api = m.members[0]!, caller = m.members[1]!;
    const snapshot = () => [probes.length, pages.length, ...m.records.map(d => ledger.readShip(d).length)];
    const checked = async (dir: string, ...args: string[]) => {
      const before = snapshot(), r = await said(() => runDeployCli([...args, "--target", "web", "--dir", dir]));
      yes(r.code === 1 && r.err.includes("signed phased program"), args.join(" ") + " refused " + JSON.stringify(r));
      eq(snapshot(), before, "no deploy, journal write or probe");
    };
    // In particular, the retained compatibility script must fail on a real broken vector.
    const mixed = join(T, pair ? "retirement-pair" : "retirement-only");
    mkdirSync(mixed);
    writeFileSync(join(mixed, "app.js"), git(api.dir, "show", api.head + ":app.js"));
    const r = Bun.spawnSync(["sh", join(api.dir, "compat.sh")], { cwd: mixed, env: { ...process.env,
      LOKI_WS_DIR_LOCAL_INVOICES: caller.dir, LOKI_WS_DIR_LOCAL_LABELS: m.members[2]!.dir } });
    eq([r.exitCode, r.stdout.toString().trim()], [1, "FAIL Both callers still charge 302 cents"], "retirement before either caller breaks compatibility");
    await checked(api.dir, "to", "preview", "--commit", api.head);
    await m.seed("preview");
    await checked(api.dir, "to", "staging", "--commit", api.head);
    await checked(api.dir, "to", "preview", "--commit", api.base);
    const policy = join(api.dir, ".loki/policies.json"), saved = readFileSync(policy, "utf8"), edited = JSON.parse(saved);
    delete edited.production.targets[0].phase_effects;
    writeFileSync(policy, JSON.stringify(edited));
    await checked(api.dir, "to", "preview", "--commit", api.head);
    writeFileSync(policy, saved);
    await m.seed("staging");
    const first = await deployProgram(m.home, { ...m.request, environment: "preview" });
    yes(first.ok, "preview accepted");
    const root = join(m.records[0]!, "rehearsal", "effects");
    mkdirSync(root, { mode: 0o700 });
    const put = (generation: number, pending: number) => {
      const common = { version: 1, boundary_sha256: first.reconciliation[0].boundary_sha256, observed_at: new Date().toISOString(), generation, complete: true };
      const file = (name: string, data: object) => writeFileSync(join(root, name), JSON.stringify({ ...common, ...data }), { mode: 0o600 });
      if (pair) {
        const ids = ["a", "b"].map(s => s.repeat(64));
        file("web.preview.sender.json", { role: "sender", operations: ids });
        file("web.preview.receiver.json", { role: "receiver",
          operations: (pending ? [ids[0],ids[0]] : ids).map(id => ({id, status:"settled"})) });
      } else file("web.preview.json", { expected:5, pending, settled:5-pending, failed:0, duplicate:0, unknown:0 });
    };
    put(1, 2);
    await m.held("staging", "pending preview");
    await checked(api.dir, "to", "staging", "--commit", api.head);
    await checked(caller.dir, "to", "staging", "--commit", caller.head);
    const deployment = (dir: string) => ledger.standings(envs.placeOf(dir).lines).find((s: { environment: string }) =>
      s.environment === "preview")?.deploy ?? "ship-20261222T100000Z-000001";
    await checked(caller.dir, "rollback", "--environment", "preview", "--expected-deploy", deployment(caller.dir), "--by", "Dana", "--reason", "single service");
    await checked(api.dir, "accept", "--environment", "preview", "--expected-deploy", deployment(api.dir), "--by", "Dana", "--reason", "single service");
    const planned = await said(() => runDeployCli(["plan", "staging", "--target", "web", "--commit", api.head, "--dir", api.dir, "--json"]));
    yes(JSON.parse(planned.out).plans[0].blocked.join(" ").includes("signed phased program"), "the direct plan explains the hold");
    put(2, 0);
    change = () => put(3, 2);
    probes.length = 0;
    pages.length = 0;
    const result = await deployProgram(m.home, { ...m.request, environment: "staging" });
    yes(!result.ok && !change && result.refused.some((s: string) => s.includes("observation")), "a newer preview report stopped staging");
    eq(probes, ["/pricing/preview/health", "/invoices/preview/health", "/labels/preview/health",
      "/pricing/staging/health", "/pricing/staging/health"], "after checking preview, only expansion and its reversal");
    eq(pages.filter(p => p !== "/favicon.ico"), findBrowser().browser ? ["/pricing/staging"] : [], "only the accepted expansion's page is read");
    eq(result.rolled_back.map((s: any) => s.end), ["rolled back"], "safe reversal despite pending operations");
    eq(result.reconciliation.map((o: any) => [o.environment, o.state, o.generation ?? null]), [["preview", "outstanding", 3], ["staging", "waiting", null]], "report current status");
    const end = envs.completed(ledger.readShip(m.records[0]), result.move_id);
    yes(end?.trusted && end.data.ok === false && end.data.observations[0].generation === 2, "history retains what admitted the first step");
    eq(m.members.map(x => at(x.dir, "staging")), m.members.map(x => x.base), "all services restored");
    await checked(api.dir, "to", "staging", "--commit", api.head);
  } finally { srv.stop(true); }
});

await leg("P46 a local rollout checks operation identity even when counts and service health agree", async () => {
  const { planProgram } = await import(src("ship/program_deploy.ts"));
  const { unlinkSync, symlinkSync } = await import("node:fs");
  const m = await phased(GOOD, "direct", false, "pair");
  await m.seed("preview");
  await m.seed("staging");
  const preview = { ...m.request, environment: "preview" }, staging = { ...m.request, environment: "staging" };
  const first = await deployProgram(m.home, preview);
  yes(first.ok, "install preview " + JSON.stringify(first.refused));
  const o = first.reconciliation[0], folder = join(m.records[0], "rehearsal", "effects");
  eq([o.source, o.state, join(HOME, o.file), join(HOME, o.receiver_file)], ["operation_pair", "waiting",
    join(folder, "web.preview.sender.json"), join(folder, "web.preview.receiver.json")], "two distinct sources");
  mkdirSync(folder, { mode: 0o700 });
  const [a,b,c] = ["order-a","order-b","order-c"].map(k => createHash("sha256").update(k).digest("hex"));
  const sender = join(HOME, o.file), receiver = join(HOME, o.receiver_file);
  const base = { version: 1, complete: true, boundary_sha256: o.boundary_sha256, generation: 1, observed_at: new Date().toISOString() };
  const put = (role: string, operations: unknown[], delta = {}) => writeFileSync(role === "sender" ? sender : receiver,
    JSON.stringify({ ...base, role, operations, ...delta }), { mode: 0o600 });
  const settled = (id: string) => ({ id, status: "settled" });
  const counts = () => m.records.map(d => ledger.readShip(d).length);
  const review = async (state: string) => {
    const before = counts(), r = await planProgram(m.home, staging, process.env);
    eq([r.ok, r.reconciliation[0].state, counts()], [state === "observed_clear", state, before], "no moves on read " + JSON.stringify(r.refused));
    yes(![a,b,c].some(id => JSON.stringify(r).includes(id)), "private operation IDs stay outside plans");
    return r.reconciliation[0];
  };
  writeFileSync(join(folder,"web.preview.json"), JSON.stringify({ ...base, expected: 2, settled: 2, pending: 0, failed: 0, unknown: 0, duplicate: 0 }), {mode:0o600});
  await review("waiting");
  put("sender",[a,b]);
  await review("waiting");
  put("receiver",[settled(a),settled(c)]);
  await review("waiting");
  await m.held("staging","same number of operations, wrong recipient");
  put("receiver",[settled(a),settled(a)]);
  eq((await review("outstanding")).totals,{expected:2,settled:0,pending:0,failed:0,duplicate:1,unknown:1},"duplicate and omission do not cancel");
  for (const status of ["unknown","pending","failed"]) {
    put("receiver",[settled(a),{ id:b,status }]);
    eq((await review("outstanding")).totals[status],1,"unsettled effect");
  }
  for (const delta of [{ generation:2 }, { observed_at:new Date(0).toISOString() }, { boundary_sha256:"0".repeat(64) },
    { role:"sender" }, { complete:false }, { unexpected:1 }]) {
    put("receiver",[settled(a),settled(b)],delta);
    await review("waiting");
  }
  unlinkSync(receiver); symlinkSync(sender,receiver); await review("waiting"); unlinkSync(receiver);
  put("receiver",[]); put("sender",[]); await review("waiting");
  put("receiver",[settled(a),settled(b)]);
  for (const ids of [[a,a],["raw",b],[a,b,...Array(255).fill(a)]]) { put("sender",ids); await review("waiting"); }
  put("sender",[a,b]);
  put("receiver",[settled(b),settled(a)],{observed_at:new Date().toISOString()});
  const pass = await review("observed_clear");
  eq([pass.observed_at,pass.totals.settled],[base.observed_at,2],"older report controls expiry, order irrelevant");
  const cli = await said(() => runDeployCli(["program", m.request.program, "--dir", m.home, "--target", "web", "--environment", "staging",
    "--sha256", m.request.composite_sha256, "--plan"]));
  yes(cli.code === 0 && cli.out.includes(o.file) && cli.out.includes(o.receiver_file) && ![a,b,c].some(id => cli.out.includes(id)), "operator sees paths, never IDs");
  const { customerReview } = await import(join(ROOT, "packages/control-plane/src/server/routes/ship.ts"));
  const { repoId } = await import(src("util/repo_record.ts"));
  const live = await customerReview(join(ROOT,"bin/loki"), {key:repoId(m.home).key,dir:m.home}, first.move_id, "web", "preview");
  eq([live?.matched_operations,live?.state,live?.totals?.settled],[true,"observed_clear",2],"owner view reads the real CLI");
  yes(![a,b,c,o.file,o.receiver_file].some(id=>JSON.stringify(live).includes(id)), "CLI to Hub hides IDs and paths");
  const result = await deployProgram(m.home,staging);
  yes(result.ok && result.moved.length === 4, "all services advanced only with a matching pair " + JSON.stringify(result.refused));
  const end = envs.completed(ledger.readShip(m.records[0]),result.move_id);
  yes(end?.trusted && end.data.observations[0].sha256 === pass.sha256 && ![a,b,c].some(id=>JSON.stringify(end).includes(id)), "signed pair digest without private IDs");
  put("receiver",[settled(a),settled(b)]);
  const changed = await planProgram(m.home, staging, process.env);
  yes(changed.reconciliation[0].reason.includes("generation"), "no replacing an admitted snapshot at the same generation");
  const undo = await rollBackProgram(m.home, { ...staging, reason:"missing outcome" });
  yes(undo.ok && undo.rolled_back.length === 4, "recovery must not wait for receipts");
});

await leg("P48 an intake export fixes the expected operations before either service reports", async () => {
  const { readdirSync, symlinkSync, chmodSync } = await import("node:fs");
  const dir = join(T, "expected orders"), file = join(dir, "orders.json"), home = join(dir, "home");
  mkdirSync(home, {recursive:true});
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
  const exportIds = (operations: string[], extra = {}) => writeFileSync(file, JSON.stringify({version:1,role:"intake",complete:true,operations,...extra}),{mode:0o600});
  const cli = (status: number, launcher = "bin/loki", args = [file,"--json"]) => {
    const r = spawnSync(join(ROOT,launcher), ["deploy","expectations",...args], {cwd:dir,encoding:"utf8",timeout:15000,
      env:{PATH:process.env.PATH, HOME:home,TMPDIR:T,LOKI_POLICY_RECORD:"1"}});
    eq(r.status,status,"expectations exit " + r.stderr.slice(0,100));
    yes(![a,b,c,file].some(value => (r.stdout+r.stderr).includes(value)), "no IDs or paths disclosed");
    eq(readdirSync(home),[],"no home writes");yes(!readdirSync(dir).includes(".loki"),"no policy written");
    return r.stdout;
  };
  exportIds([b,a]);
  const pin = createHash("sha256").update(a+"\n"+b+"\n").digest("hex");
  eq(JSON.parse(cli(0)),{authorized:false,count:2,expected_operations_sha256:pin},"sorted intake digest");
  exportIds([a,b]);eq(JSON.parse(cli(0,"autonomy/loki")).expected_operations_sha256,pin,"same via legacy and different order");
  cli(2,"bin/loki",[file,"--execute"]);cli(2,"bin/loki",[file,"--json","--json"]);
  for (const ids of [[],[a,a],[a,"invalid"],Array.from({length:257},(_,i)=>i.toString(16).padStart(64,"0"))]) {exportIds(ids);cli(1);}
  for (const row of [{complete:false},{role:"sender"},{extra:true}]) {exportIds([a,b],row);cli(1);}
  exportIds([a,b]);chmodSync(file,0o644);cli(1);chmodSync(file,0o600);
  const link = join(dir,"link");symlinkSync(file,link);cli(1,"bin/loki",[link]);
  const {planProgram}=await import(src("ship/program_deploy.ts"));
  const m=await phased(GOOD,"direct",false,"pair",pin);
  await m.seed("preview");await m.seed("staging");
  const first=await deployProgram(m.home,{...m.request,environment:"preview"});
  yes(first.ok,"initial preview "+JSON.stringify(first.refused));
  const o=first.reconciliation[0], stage={...m.request,environment:"staging"};
  eq(o.expected_operations_sha256,pin,"the signed target sets the required list");
  mkdirSync(join(m.records[0],"rehearsal","effects"),{mode:0o700});
  const reports=(ids:string[])=>{
    const common={version:1,complete:true,generation:1,boundary_sha256:o.boundary_sha256,observed_at:new Date().toISOString()};
    writeFileSync(join(HOME,o.file),JSON.stringify({...common,role:"sender",operations:ids}),{mode:0o600});
    writeFileSync(join(HOME,o.receiver_file),JSON.stringify({...common,role:"receiver",operations:ids.map(id=>({id,status:"settled"}))}),{mode:0o600});
  };
  for (const ids of [[a],[a,c],[a,b,c]]) {
    reports(ids);const result=await planProgram(m.home,stage,process.env);
    yes(!result.ok && result.reconciliation[0].reason.includes("fixed before rollout"),"two consistent but incorrect reports cannot advance");
  }
  reports([a]);await m.held("staging","both omit the same order");
  const policies=m.members.map(x=>join(x.dir,".loki/policies.json")),originals=policies.map(f=>readFileSync(f,"utf8"));
  for (const [i,f] of policies.entries()) {
    const t=JSON.parse(originals[i]);delete t.production.targets[0].phase_effects.expected_operations_sha256;writeFileSync(f,JSON.stringify(t));
    if (!i) await m.held("staging","mixed policies");
  }
  await m.held("staging","pin removed after baselines");
  policies.forEach((f,i)=>writeFileSync(f,originals[i]));
  reports([b,a]);
  const passed=await deployProgram(m.home,stage);
  yes(passed.ok && passed.moved.length===4,"matching intake advances "+JSON.stringify(passed.refused));
  const end=envs.completed(ledger.readShip(m.records[0]),passed.move_id);
  yes(end?.trusted && end.data.observations[0].expected_operations_sha256===pin,"signed admission binds intake");
});

function expectedCharges() {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const a = { id: "a".repeat(64), outcome_sha256: hash("USD 302 cents") };
  const b = { id: "b".repeat(64), outcome_sha256: hash("USD 604 cents") };
  const pins = { expected_operations_sha256: hash(a.id + "\n" + b.id + "\n"),
    expected_outcomes_sha256: hash(a.id + " " + a.outcome_sha256 + "\n" + b.id + " " + b.outcome_sha256 + "\n") };
  return { a, b, pins };
}

await leg("P49 the intake binds each amount to its own order while preserving the v1 order digest", async () => {
  const { a, b, pins } = expectedCharges(), file = join(T, "charges.json");
  const hidden = [a.id, b.id, a.outcome_sha256, b.outcome_sha256, file];
  const put = (operations: unknown[], version = 2) =>
    writeFileSync(file, JSON.stringify({ version, role: "intake", complete: true, operations }), { mode: 0o600 });
  const cli = async (expected: number, plain = false) => {
    const r = await said(() => runDeployCli(["expectations", file, ...(plain ? [] : ["--json"])]));
    eq(r.code, expected, "expectations status");
    yes(!hidden.some(value => (r.out + r.err).includes(value)), "CLI protects intake rows on success and rejection");
    return r.out;
  };
  put([b, a]);
  const expected = { authorized: false, count: 2, ...pins };
  eq(JSON.parse(await cli(0)), expected, "independent digests for sorted identities and order amounts");
  const printed = await cli(0, true);
  yes(Object.entries(pins).every(([name, value]) => printed.includes(name) && printed.includes(value)), "both pins visible to the operator");
  put([a, b]);
  eq(JSON.parse(await cli(0)), expected, "row order does not change either digest");
  put([a.id, b.id], 1);
  eq(JSON.parse(await cli(0)), { authorized: false, count: 2, expected_operations_sha256: pins.expected_operations_sha256 }, "v1 remains ID only");
  put([a, b], 1);
  await cli(1);
  for (const rows of [[], [a.id, b.id], [a, b.id], [a, { ...b, id: a.id }], [a, { id: b.id }],
    [{ ...a, status: "settled" }], [{ ...a, outcome_sha256: "A".repeat(64) }], [{ ...b, outcome_sha256: null }]]) {
    put(rows);
    await cli(1);
  }
});

await leg("P50 two signed reports must match the intake and the actual result of every order before staging", async () => {
  const { planProgram } = await import(src("ship/program_deploy.ts"));
  const { a, b, pins } = expectedCharges();
  const keys = { sender: reportKey(), receiver: reportKey() };
  const report_keys = { sender: keys.sender.raw, receiver: keys.receiver.raw };
  const m = await phased(GOOD, "direct", false, "pair", { ...pins, report_keys });
  await m.seed("preview");
  await m.seed("staging");
  const first = await deployProgram(m.home, { ...m.request, environment: "preview" });
  yes(first.ok, "preview starts before the first receipts");
  const o = first.reconciliation[0], staging = { ...m.request, environment: "staging" };
  eq([o.outcome_pinned, o.state, !!o.reports_verified], [true, "waiting", false], "a pinned expectation by itself is no evidence");
  mkdirSync(join(m.records[0]!, "rehearsal", "effects"), { mode: 0o700 });
  const hidden = [a.id, b.id, a.outcome_sha256, b.outcome_sha256, report_keys.sender, report_keys.receiver];
  const privateRows = (value: unknown) => yes(!hidden.some(s => JSON.stringify(value).includes(s)), "report keys, IDs, results and signatures stay private");
  const base = { version: 2, complete: true, boundary_sha256: o.boundary_sha256, generation: 1, observed_at: new Date().toISOString() };
  type Role = keyof typeof keys;
  type Row = { id: string; status?: string; outcome_sha256?: string };
  const signed = (role: Role, operations: Row[], signer = keys[role], change: Partial<typeof base> = {}) => {
    const report = { ...base, role, operations, ...change };
    const signature = signer.sign(["loki-outcomes-v2", role, report.boundary_sha256, report.generation, report.observed_at,
      report.complete, operations.map(x => [x.id, x.status ?? null, x.outcome_sha256 ?? null])]);
    hidden.push(signature);
    return { ...report, signature };
  };
  const put = (sender: object, receiver: object) => {
    writeFileSync(join(HOME, o.file), JSON.stringify(sender), { mode: 0o600 });
    writeFileSync(join(HOME, o.receiver_file), JSON.stringify(receiver), { mode: 0o600 });
  };
  const review = async (state: string, why: string) => {
    const plan = await planProgram(m.home, staging, process.env);
    privateRows(plan);
    const report = plan.reconciliation[0];
    eq([plan.ok, report.state, report.outcome_pinned, !!report.reports_verified],
      [state === "observed_clear", state, true, state !== "waiting"], why);
    return report;
  };
  const paid = (row: Row) => ({ ...row, status: "settled" });
  const send = signed("sender", [b, a]), receive = signed("receiver", [paid(a), paid(b)]);
  put({ ...base, version: 1, role: "sender", operations: [a.id, b.id] },
    { ...base, version: 1, role: "receiver", operations: [a, b].map(({ id }) => ({ id, status: "settled" })) });
  await review("waiting", "matching v1 counts cannot downgrade a signed policy");
  put(signed("sender", [b, a], keys.receiver), receive);
  await review("waiting", "receiver cannot stand in for sender");
  put(send, signed("receiver", receive.operations, keys.sender));
  await m.held("staging", "sender cannot stand in for receiver");
  await review("waiting", "the receiver needs its own signature");
  const incomplete = signed("receiver", receive.operations, keys.receiver, { complete: false });
  for (const [why, change] of [
    ["unsigned receipt", { signature: undefined }],
    ["truncated signature", { signature: receive.signature.slice(2) }],
    ["edited completion", { ...incomplete, complete: true }],
    ["edited order", { operations: [...receive.operations].reverse() }],
    ["signed wrong generation", signed("receiver", receive.operations, keys.receiver, { generation: 2 })],
    ["other deployment", signed("receiver", receive.operations, keys.receiver, { boundary_sha256: "0".repeat(64) })],
    ["unknown order", signed("receiver", [paid(a), { ...paid(b), id: "c".repeat(64) }])],
    ["missing result", signed("receiver", [paid(a), { id: b.id, status: "settled" }])],
    ["pending with a result", signed("receiver", [paid(a), { ...b, status: "pending" }])],
    ["unrecognized field", { extra: true }],
  ] as const) {
    put(send, { ...receive, ...change });
    await review("waiting", why);
  }
  const pending = signed("receiver", [paid(a), { id: b.id, status: "pending" }]);
  put(send, pending);
  eq((await review("outstanding", "one unconfirmed order")).totals.pending, 1, "pending is not a wrong amount");
  put(send, { ...pending, operations: receive.operations });
  await review("waiting", "editing a pending order into a settlement invalidates the report");
  // The totals and the set of amounts are exactly right. Each order received the other's charge.
  const swapped = [{ ...a, outcome_sha256: b.outcome_sha256 }, { ...b, outcome_sha256: a.outcome_sha256 }];
  const wrong = signed("receiver", swapped.map(paid));
  put(send, { ...wrong, operations: receive.operations });
  await review("waiting", "the amounts cannot be corrected after signing");
  put(signed("sender", swapped), wrong);
  await review("waiting", "even matching reports cannot change the intake amounts");
  put(send, wrong);
  const mismatch = await review("outstanding", "authentic delivery of the wrong amounts");
  eq([mismatch.totals.expected, mismatch.totals.settled, mismatch.totals.failed], [2, 0, 2], "each wrongly charged order failed");
  await m.held("staging", "settlement alone is insufficient");
  const watch = (auto_rollback = false, samples = 1) => monitorProgram(m.home, { ...m.request, environment: "preview",
    move: first.move_id, by: "Dana", samples, interval_s: 1, auto_rollback }, process.env);
  const history = () => ledger.readShip(m.records[0]).filter((row: any) => row.kind === "program_check");
  const prohibited = await watch(true, 2);
  eq([prohibited.state, prohibited.samples, history().length], ["held", 0, 0], "a bad payment must never trigger automatic reversal");
  const degraded = await watch();
  const sample = history().at(-1);
  privateRows([degraded, sample]);
  eq([degraded.ok, degraded.state, degraded.reconciliation?.[0]?.totals?.failed, sample?.trusted, sample?.data.move,
    sample?.data.observations?.[0]?.reports_verified, sample?.data.observations?.[0]?.sha256],
    [false, "degraded", 2, true, first.move_id, true, mismatch.sha256], "healthy services cannot hide incorrect results from monitoring");
  put(send, receive);
  await review("waiting", "a second pair cannot rewrite a generation recorded during monitoring");
  const held = await watch();
  eq([held.state, held.ok, held.reconciliation?.[0]?.state], ["held", false, "waiting"], "a conflicting pair cannot clear a sample");
  const refreshed = { generation: 2, observed_at: new Date().toISOString() };
  put(signed("sender", send.operations, keys.sender, refreshed), signed("receiver", receive.operations, keys.receiver, refreshed));
  const healthy = await watch();
  privateRows([held, healthy, history()]);
  eq([healthy.ok, healthy.state, healthy.reconciliation?.[0]?.totals?.settled], [true, "healthy", 2], "both corrected orders are visible");
  put(send, receive);
  await review("waiting", "an older pair cannot replace newer monitored evidence");
  put(signed("sender", send.operations, keys.sender, refreshed), signed("receiver", receive.operations, keys.receiver, refreshed));
  const clear = await review("observed_clear", "independent reports may list orders in different sequences");
  eq(clear.totals.settled, 2, "both orders received the exact expected amount");
  const cli = await said(() => runDeployCli(["program", m.request.program, "--dir", m.home, "--target", "web",
    "--environment", "staging", "--sha256", m.request.composite_sha256, "--plan", "--json"]));
  privateRows(cli);
  eq([cli.code, JSON.parse(cli.out).reconciliation[0].reports_verified], [0, true], "the operator sees verified reports");
  const result = await deployProgram(m.home, staging);
  yes(result.ok && result.moved.length === m.order.length, "all staging steps advanced");
  const end = envs.completed(ledger.readShip(m.records[0]), result.move_id);
  const used = end?.data.observations[0];
  eq([end?.trusted, used?.outcome_pinned, used?.reports_verified, used?.sha256], [true, true, true, clear.sha256], "signed admission identifies the authenticated pair");
  privateRows([result, end]);
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("ENTERPRISE_DELIVERY " + JSON.stringify({
    scenario: "program_wrong_amount", scope: "independent_local_fixture", program: m.request.program,
    composite_sha256: m.request.composite_sha256, preview_move: first.move_id, staging_move: result.move_id,
    revisions: m.members.map(({ id, head }) => ({ repo: id, head })),
    boundary_sha256: o.boundary_sha256, rejected_observation_sha256: mismatch.sha256,
    failed_orders: mismatch.totals.failed, settled_orders: clear.totals.settled, signed_admission: end?.trusted === true,
  }));
});

/** The rehearsal's Hub on this machine, with the Signals switch on, one channel (a webhook here, the stand-in on-call) and one team. */
async function incidentRoom(dir: string) {
  const cp = (p: string): string => join(ROOT, "packages/control-plane/src", p);
  for (const k of Object.keys(process.env)) if (/^LOKI_(WEBHOOK|SMTP|SLACK|TEAMS|NOTIFY|CONTROL_URL|CONTROL_PUBLIC)/.test(k)) delete process.env[k];
  process.env["LOKI_CONTROL_ALLOW_TMP"] = "1";
  const { createApp } = await import(cp("server/app.ts"));
  const { tellIncidents } = await import(cp("server/notices.ts"));
  const ten = await import(cp("db/tenancy.ts"));
  const hub = createApp({ dbPath: join(T, "rehearsal-hub.db"), repoDir: dir, token: "own", loopbackOnly: true, tenancy: true, queue: true });
  const pages: { at: number; body: string }[] = [];
  const oncall = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => { pages.push({ at: Date.now(), body: await req.text() }); return new Response("ok"); } });
  const env = { LOKI_CONTROL: "", LOKI_NOTIFY_ORDER: "webhook", LOKI_WEBHOOK_URL: `http://127.0.0.1:${oncall.port}/x`, LOKI_WEBHOOK_SECRET: "stand-in-secret", LOKI_CONTROL_PUBLIC_URL: "http://127.0.0.1:1" };
  // The Hub's channels are its own organisation's, so the team and its repository are in that one.
  const org = ten.ensureOwnerTenant(hub.db, "owner").org;
  ten.addProjectRepos(hub.db, { orgId: org, repos: ["acme/payments"] });
  const person = (id: string) => { ten.createUser(hub.db, { id }); ten.setMembership(hub.db, { orgId: org, userId: id, role: "admin" }); return ten.createToken(hub.db, { orgId: org, name: id, userId: id }).token as string; };
  const reviewer = person("carol"), intake = ten.createToken(hub.db, { orgId: org, name: "desk", role: "intake" }).token as string;
  hub.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values ('rehearsal', ?, 'payments', ?)").run(realpathSync(dir), new Date().toISOString());
  const call = async (who: string, method: string, path: string, body?: object) => {
    const r = await hub.app.fetch(new Request("http://127.0.0.1" + path, { method, headers: { host: "127.0.0.1", authorization: "Bearer " + who, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  eq((await call(reviewer, "PUT", "/v1/switches/signals", { on: true })).status, 200, "Signals switched on by a person");
  const seen = async () => {
    const r = await call("own", "GET", "/v1/ship/incidents?repo=acme%2Fpayments");
    eq(r.status, 200, "the operator reads the incidents");
    return r.json.incidents as any[];
  };
  const onlyOne = async (id: string, what: string) => {
    await tellIncidents(hub.db, env);
    eq([(await seen()).map((i) => i.id), pages.length], [[id], 1], what);
  };
  const rows: string[][] = [];
  return {
    rows,
    async page(opened: any) {
      await onlyOne(opened.id, "the operator sees one incident and on-call is told of it once");
      const said = pages[0]!.body;
      yes(said.includes("A payment does not match its order") && said.includes("billing") && said.includes(opened.release), "the page names the problem, the team and the release");
      // The release and the times are digits of their own; take them out before looking for an amount.
      const rest = said.replaceAll(opened.release, "").replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "");
      yes(!said.includes(opened.orders[0]) && !said.includes("a".repeat(64)) && !/\b(302|604)\b/.test(rest), "no order reference and no amount is sent");
      rows.push(["page received (incident opened -> notice asked for and in)", `${pages[0]!.at - Date.parse(opened.opened)} ms`]);
    },
    still: (opened: any) => onlyOne(opened.id, "the restarted reporter adds no incident and no page"),
    contained: (opened: any) => onlyOne(opened.id, "containment pages nobody again"),
    async closed(restored: any) {
      await onlyOne(restored.id, "a closed incident stays one, with no further page");
      const [shown] = await seen();
      eq([shown.contained_at, shown.recovered_at], [restored.contained_at, restored.recovered_at], "the operator reads the containment and recovery times");
      rows.push(["incidents the operator sees", "1"], ["pages the on-call receiver got", String(pages.length)]);
    },
    async report(restored: any) {
      const one = { consent: true, kind: "customer_feedback", repo: "acme/payments", incident: restored.id, release: restored.release,
        example: "wrong_amount", report_id: "synthetic-report-1", text: "Synthetic Customer says card 4000000000000000 was charged twice" };
      const [first, copy] = await Promise.all([call(intake, "POST", "/v1/signals", one), call(intake, "POST", "/v1/signals", one)]);
      eq([first.status, copy.status, first.json.added + copy.json.added, first.json.id === copy.json.id], [200, 200, 1, true], `two copies, one proposal (${first.text})`);
      const list = await call(reviewer, "GET", "/v1/proposals");
      eq(list.json.proposals.length, 1, "one proposal");
      yes(!list.text.includes("Synthetic Customer") && !list.text.includes("4000000000000000") && !list.text.includes(one.report_id), "the proposal is redacted");
      const no = await call(reviewer, "POST", `/v1/proposals/${first.json.id}/decide`, { act: "reject", card: list.json.proposals[0].feedback.card_sha256 });
      eq(no.status, 200, `the reviewer rejects it (${no.text})`);
      const count = (table: string) => Number((hub.db.$client.query(`select count(*) n from ${table}`).get() as { n: number }).n);
      const after = (await call(reviewer, "GET", "/v1/proposals")).json.proposals;
      eq([after.length, after[0].state, count("queue_items"), count("runs")], [1, "rejected", 0, 0], "rejected, and nothing was queued or run");
      rows.push(["copies of one customer report -> proposals", `2 -> ${after.length}`], ["queued work / runs after the reviewer rejected it", `${count("queue_items")} / ${count("runs")}`]);
    },
    stop() { oncall.stop(true); hub.close(); },
  };
}

await leg("P51 hosted payment reports reconcile each order against both live releases", async () => {
  const { hostedPayments } = await import(src("ship/program_deploy.ts"));
  const { repoId } = await import(src("util/repo_record.ts"));
  const { dir, before } = await mkRepo("payments", 0, policy(GOOD), false);
  git(dir, "remote", "add", "origin", "https://github.com/acme/payments.git");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const sender = reportKey(), receiver = reportKey(), now = Date.now();
  const at = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  let live = true;
  const root = ledger.shipRecordDir(dir);
  const journeys = await import(src("ship/journeys.ts"));
  const check = ".loki/journeys/total.mjs", path = "/payment";
  mkdirSync(join(dir, ".loki", "journeys"), { recursive: true });
  writeFileSync(join(dir, check), `const r = await fetch(process.env.APP_URL + "${path}"); process.exit(r.ok && await r.text() === "page" ? 0 : 1);`);
  const cases = [{ value: "charged", status: 200, body: "302" }, { value: "empty", status: 200, body: "0" }];
  writeFileSync(join(dir, journeys.JOURNEYS_FILE), JSON.stringify({ v: 1, journeys: [{
    id: "total", words: "The customer can read the order total", expected: "the order total", wrong: [],
    kind: "http", routes: ["GET " + path], check, sha256: "",
    coverage: { files: [check], path, input: "order", cases },
  }] }));
  const confirmed = await journeys.confirmJourney(dir, "total", "Dana");
  yes(confirmed.ok, confirmed.say);
  const confirmation = journeys.journeysState(dir).journeys[0]?.confirmation;
  if (!confirmation) throw new Error("The customer example lacks a signed confirmation.");
  // This case exercises admission and monitoring against signed fixture installations.
  // It does not run the staging program from P50 or use its order intake.
  const monitor = (key: string, target: string, environment: "staging" | "preview" | "production" = "staging") => {
    const deploy = ledger.newShipId(new Date(at(120))), setup = hash(target), repo = hash(repoId(dir).key);
    ledger.appendShip(root, { id: deploy, kind: "deploy", at: at(120), target, environment, commit: before,
      by: "fixture-operator", data: { end: "accepted", rehearsal: false, verified: true, target_sha256: setup, now: { state: "live", healthy: true, commit: before, url: GOOD } } });
    const current = () => {
      const journal = ledger.readShipJournal(root);
      const row = journal.complete ? ledger.standings(journal.lines).find(x => x.target === target && x.environment === environment) : null;
      return live && row?.deploy === deploy && row.commit === before && row.state === "live" && row.healthy;
    };
    const request = { repo, target, environment, commit: before, deploy, setup,
      boundary_sha256: hash(JSON.stringify(["loki.journey-report/1", repo, target, environment, setup, deploy, before, at(120), [["total", confirmation]]])),
      not_before: at(120), max_age_s: 60 };
    yes(current(), "monitor installation matches its signed deployment");
    return { public_key: key, current, request };
  };
  const left = monitor(sender.raw, "orders"), right = monitor(receiver.raw, "charges");
  const a = { id: "a".repeat(64), event_id: hash("first"), currency: "USD", amount_minor: 302 };
  const b = { ...a, id: "b".repeat(64), event_id: hash("second"), amount_minor: 604 };
  const outcome = (r: typeof a) => hash(JSON.stringify([r.event_id, r.currency, r.amount_minor]));
  const pins = { expected_operations_sha256: hash(a.id + "\n" + b.id + "\n"),
    expected_outcomes_sha256: hash([a, b].map(r => r.id + " " + outcome(r) + "\n").join("")) };
  writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets: [] } }));
  const pair = hostedPayments(dir, left, right, pins);
  eq(hostedPayments(dir, left, { ...right, public_key: sender.raw }, pins), null, "distinct sources");
  eq(hostedPayments(dir, left, { ...right, request: { ...right.request, repo: hash("other") } }, pins), null, "distinct repos");
  eq(hostedPayments(dir, left, { ...right, request: { ...right.request, target: left.request.target } }, pins), null, "same target");
  mkdirSync(join(HOME, pair.file, ".."), { recursive: true, mode: 0o700 });
  eq(pair.read(), null, "no payment observation without both source files");
  let generation = 1;
  type Negative = { id: string; status: "pending" | "failed" | "unknown" };
  const put = (received: (typeof a | Negative)[], sent = [a, b], sentAt = at(30 - generation), signer = receiver,
    boundary = pair.boundary_sha256, receivedAt = sentAt, channel = pair) => {
    for (const role of ["sender", "receiver"]) {
      const from = role === "sender", rows = from ? sent : received, date = from ? sentAt : receivedAt;
      const operations = from ? rows : rows.map(r => "status" in r ? r : { ...r, status: "settled" });
      const signature = (from ? sender : signer).sign(["loki-payments-v3", role, boundary, generation, date, true,
        rows.map(r => "status" in r ? [r.id, r.status, null] : [r.id, from ? null : "settled", outcome(r)])]);
      writeFileSync(join(HOME, from ? channel.file : channel.receiver_file), JSON.stringify({ version: 3, role, generation,
        boundary_sha256: boundary, observed_at: date, complete: true, operations, signature }), { mode: 0o600 });
    }
    return channel.read();
  };
  const { paymentFinding, paymentIncidents } = await import(src("ship/after_ship.ts"));
  const incidents = () => paymentIncidents(root, repoId(dir).key);
  let mismatch: any;
  if (!REHEARSAL) {
  const swapped = [{ ...a, amount_minor: b.amount_minor }, { ...b, amount_minor: a.amount_minor }];
  eq(swapped.reduce((total, row) => total + row.amount_minor, 0), a.amount_minor + b.amount_minor, "swapping preserves the batch total");
  mismatch = put(swapped);
  eq([mismatch?.state, mismatch?.totals.failed], ["outstanding", 2], "equal total hides neither discrepancy");
  eq((mismatch as { outstanding_orders?: string[] } | null)?.outstanding_orders, [a.id.slice(0, 12), b.id.slice(0, 12)], "a swap the receiver alone reports names both orders");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("P51_CHECK swapped_two_failed");
  {
    // Production is compared only: the same mismatched and clear reports leave the signed journal as it was.
    const kept = generation, live1 = monitor(sender.raw, left.request.target, "production"), live2 = monitor(receiver.raw, right.request.target, "production");
    const production = hostedPayments(dir, live1, live2, pins)!, file = ledger.shipFile(root), before = readFileSync(file, "utf8");
    eq(put(swapped, [a, b], at(29), receiver, production.boundary_sha256, at(29), production)?.state, "outstanding", "production still shows the mismatch");
    generation++;
    eq(put([a, b], [a, b], at(28), receiver, production.boundary_sha256, at(28), production)?.state, "observed_clear", "and the clear reading");
    eq(readFileSync(file, "utf8"), before, "no observation, finding or recovery is written for production");
    generation = kept;
  }
  eq(incidents().map(x => [x.team, x.orders.length, x.deploy_id]), [["billing", 2, left.request.deploy]], "signed payment observations route both affected orders");
  eq(incidents()[0]?.orders, [a.id, b.id].map(id => hash(JSON.stringify(["payment-order", pair.boundary_sha256, id]))).sort(),
    "the incident records both exact opaque order references");
  yes(!JSON.stringify(incidents()).includes(a.id) && !JSON.stringify(incidents()).includes(b.id), "only opaque incident references");
  eq(put([a, b]), null, "cannot rewrite the same generation");
  generation++;
  eq(put(swapped, swapped), null, "both sources still answer to intake");
  const approved = join(T, "approved-charges.json");
  writeFileSync(approved, JSON.stringify({ version: 2, role: "intake", complete: true,
    operations: [a, b].map(r => ({ id: r.id, outcome_sha256: outcome(r) })) }), { mode: 0o600 });
  (await import(src("ship/program_deploy.ts"))).intakeExpectation(approved);
  eq(pair.differing(), [a.id.slice(0, 12), b.id.slice(0, 12)], "swapped amounts in both reports name the orders");
  eq(put([a, b], [a]), null, "partial sender");
  eq(put([a, b], [a, b], at(61)), null, "expired");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("P51_CHECK expired_refused");
  eq(put([a, b], [a, b], at(20), sender), null, "sender cannot sign for receiver");
  eq(put([a, b], [a, b], at(20), receiver, hash("old")), null, "other release");
  eq(put([a, { ...b, event_id: a.event_id }]), null, "reused event");
  const inspect = { ...pair, read: () => pair.read(false) };
  const negative = (ops: (typeof a | Negative)[]) =>
    put(ops, [a, b], at(28), receiver, pair.boundary_sha256, at(28), inspect);
  const open = negative([{ id: a.id, status: "pending" }, { id: b.id, status: "failed" }]);
  eq([open?.state, open?.totals.pending, open?.totals.failed], ["outstanding", 1, 1], "pending and failed reports hold both orders");
  eq(negative([a, { id: b.id, status: "unknown" }])?.totals.unknown, 1, "explicit unknown is outstanding");
  eq(negative([a, { ...b, status: "pending" }]), null, "no unsigned fields on a pending event");
  eq(negative([a, { id: a.id, status: "pending" }, b])?.totals.duplicate, 1, "a settled and pending order is a duplicate");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("P51_CHECK unsettled_held");
  const partial = put([a]);
  eq([partial?.state, partial?.totals.unknown], ["outstanding", 1], "partial receiver");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("P51_CHECK partial_unknown");
  generation++;
  const duplicate = put([a, { ...a, event_id: hash("again") }, b]);
  eq([duplicate?.state, duplicate?.totals.duplicate], ["outstanding", 1], "duplicate order");
  if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("P51_CHECK duplicate_outstanding");
  const admitted = () => ledger.readShipJournal(root).lines.filter(r => r.data.act === "reported" &&
    r.data.boundary_sha256 === pair.boundary_sha256 && r.data.generation === generation).map(r => r.id);
  const beforeRetry = admitted();
  eq(beforeRetry.length, 1, "one retained duplicate-order finding");
  const receiverFile = join(HOME, pair.receiver_file), receiverBytes = readFileSync(receiverFile);
  rmSync(receiverFile);
  eq(pair.read(), null, "a missing receiver report cannot inherit the earlier admission");
  writeFileSync(receiverFile, receiverBytes, { mode: 0o600 });
  const retried = pair.read();
  eq([retried?.state, retried?.totals.duplicate, admitted()], ["outstanding", 1, beforeRetry],
    "exact report retry after interruption reuses the finding without another admission");
  generation++;
  eq(put([{ ...a, currency: "EUR" }, { ...b, event_id: hash("other") }], [a, b], at(26), receiver,
    pair.boundary_sha256, at(25.5))?.totals.failed, 2, "currency and event");
  const retainedFailure = admitted();
  generation++;
  for (const [sentAge, receivedAge] of [[25, 25.75], [25.75, 25], [25, 25.5]]) {
    eq(put([a, b], [a, b], at(sentAge), receiver, pair.boundary_sha256, at(receivedAge)), null,
      "a clear pair whose earliest reading overlaps the last failure cannot supersede it");
    eq(inspect.read(), null, "the same overlap is held for read-only evidence");
    eq(admitted(), [], "overlapping reports never append a clear observation");
    yes(!incidents()[0]?.recovered_at, "overlapping reports leave the incident open");
  }
  const latestFailure = ledger.readShipJournal(root).lines.findLast(r => r.data.boundary_sha256 === pair.boundary_sha256 && r.data.payment_failure);
  eq([latestFailure?.id], retainedFailure, "the newer failed receiver observation stays authoritative");
  live = false;
  eq(put([b, a], [a, b], at(24.9), receiver, pair.boundary_sha256, at(24.8)), null, "superseded deployment");
  live = true;
  eq(pair.read()?.state, "observed_clear", "matching reports in different order are admissible once both passed the prior watermark");
  eq(incidents().map(x => x.orders.length), [2], "repeated alerts keep one incident and two distinct references");
  const recovered = () => incidents()[0]?.recovered_at;
  yes(!recovered(), "settlement alone cannot close the incident");
  yes(incidents()[0]?.contained_at, "every order matching again is recorded as containment");
  const customer = (monitor: any, key: typeof sender, age: number, admit = false) => {
    const r = monitor.request;
    Object.assign(r, { file: pair.file + "." + r.target, setup: hash(r.target),
      checks: [{ id: "total", confirmation, values: ["order"] }] });
    const schema = "loki.journey-report/1", observed_at = at(age), readings = [["total", "order", 200, hash("302")]];
    const fields = [schema, r.boundary_sha256, generation, observed_at, true, readings];
    const report = { generation, observed_at, boundary_sha256: r.boundary_sha256 };
    writeFileSync(join(HOME, r.file), JSON.stringify({ schema, ...report, readings, complete: true, signature: key.sign(fields) }), { mode: 0o600 });
    if (admit) eq(journeys.readJourneyReport(dir, monitor, process.env, true)?.pin.sha256, hash(JSON.stringify(fields)),
      "the independent customer report is durably admitted first");
    ledger.appendShip(ledger.shipRecordDir(dir), { id: ledger.newShipId(new Date()), kind: "journey", at: new Date().toISOString(),
      target: r.target, environment: r.environment, commit: r.commit, by: null, data: { act: "watched", id: "total",
        setup: r.setup, deploy: r.deploy, confirmation, ok: true, report: { ...report, sha256: hash(JSON.stringify(fields)) } } });
  };
  customer(left, sender, 10); customer(right, receiver, 40);
  pair.read(); yes(!recovered(), "a stale customer pass cannot close the incident");
  customer(right, receiver, 10);
  live = false; pair.read(); yes(!recovered(), "an installation change blocks closure");
  live = true;
  generation++;
  put([a]); yes(!recovered(), "an unresolved charge prevents closure");
  generation++;
  customer(left, sender, 14); customer(right, receiver, 14);
  put([a,b], [a,b], at(23), receiver, pair.boundary_sha256, at(11)); yes(!recovered(), "both customer passes must cover the settlement");
  customer(left, sender, 9); customer(right, receiver, 9);
  pair.read(); yes(!recovered(), "unadmitted watches cannot close the incident");
  customer(left, sender, 9, true); customer(right, receiver, 9, true);
  pair.read(); yes(!!recovered(), "fresh customer passes and all charges settled");
  generation++;
  eq(put([a,b], [a,b], at(10))?.state, "observed_clear", "new pair advances beyond the previous receiver watermark"); pair.read();
  const closed = ledger.readShipJournal(root).lines.filter((l: any) => l.data.act === "payment_recovered");
  eq(closed.length, 1, "one signed recovery");
  const file = ledger.shipFile(root), history = readFileSync(file, "utf8");
  const records = history.trim().split("\n");
  const receiverAdmission = ledger.readShipJournal(root).lines.find(l => l.data.act === "reported" && l.data.sha256 === closed[0].data.checks[1]);
  if (!receiverAdmission) throw new Error("The retained receiver admission is missing.");
  for (const id of [closed[0].data.watches[1][0], closed[0].data.failure, receiverAdmission.id]) {
    writeFileSync(file, records.filter(r => JSON.parse(r).id !== id).join("\n") + "\n");
    yes(!recovered(), "removed evidence cannot sustain recovery");
  }
  const admissionLine = records.find(r => JSON.parse(r).id === receiverAdmission.id)!;
  writeFileSync(file, [...records.filter(r => r !== admissionLine), admissionLine].join("\n") + "\n");
  yes(!recovered(), "a receiver admission after the recovery cannot corroborate an earlier watch");
  writeFileSync(file, history);
  const rightWatch = ledger.readShipJournal(root).lines.find(l => l.id === closed[0].data.watches[1][0]);
  if (!rightWatch) throw new Error("The retained receiver watch is missing.");
  const { v: _format, trusted: _trust, ...watch } = rightWatch;
  for (const substitute of [
    { ...watch, target: left.request.target },
    { ...watch, data: { ...watch.data, deploy: left.request.deploy } },
    { ...watch, data: { ...watch.data, setup: left.request.setup } },
    { ...watch, data: { ...watch.data, confirmation: hash("another approved example") } },
    { ...watch, data: { ...watch.data, report: { ...(watch.data.report as object), boundary_sha256: left.request.boundary_sha256 } } },
  ]) {
    writeFileSync(file, history);
    ledger.appendShip(root, substitute);
    const replacement = readFileSync(file, "utf8").trimEnd().split("\n").at(-1)!;
    writeFileSync(file, records.map(r => JSON.parse(r).id === watch.id ? replacement : r).join("\n") + "\n");
    yes(!recovered(), "a separately signed watch must still match the original service, installation, setup, confirmation and boundary");
  }
  writeFileSync(file, history);
  const originalFailure = records.find(r => JSON.parse(r).id === closed[0].data.failure)!;
  const historicalRecovery = recovered();
  writeFileSync(file, history + originalFailure + "\n");
  eq([recovered(), pair.read()?.state], [historicalRecovery, "observed_clear"], "an exact replay of a superseded failure neither reopens it nor replaces the latest report");
  const movedFailure = [...records.filter(r => r !== originalFailure), originalFailure];
  writeFileSync(file, movedFailure.join("\n") + "\n");
  eq(pair.read(), null, "a non-monotonic retained payment journal cannot admit a new result");
  writeFileSync(file, history);
  generation++;
  eq(put([a], [a,b], at(9))?.state, "outstanding", "new failure follows both readings in the previous pair");
  yes(!recovered(), "new failure reopens");
  eq([incidents()[0]?.contained_at, incidents()[0]?.returns], [undefined, 1], "a new failure ends the containment and counts one return");
  const replay = records.find(r => JSON.parse(r).id === closed[0].id)!;
  writeFileSync(file, readFileSync(file, "utf8") + replay + "\n");
  yes(!recovered(), "replaying an earlier recovery cannot close a new failure");

  // Separate synthetic preview watches on the same named targets. The archived staging intake below is unchanged.
  const previewMonitor = (key: string, target: string) => {
    const m = monitor(key, target, "preview");
    const request = journeys.journeyRequest(dir, m.request, m.request.max_age_s, process.env);
    if (!request) throw new Error("The preview watch needs its original confirmed boundary.");
    eq(request.boundary_sha256, m.request.boundary_sha256, "preview watch uses its own installed boundary");
    return { ...m, request };
  };
  const previewSender = previewMonitor(sender.raw, left.request.target), previewReceiver = previewMonitor(receiver.raw, right.request.target);
  eq(hostedPayments(dir, previewSender, right, pins), null, "preview and staging cannot share a payment boundary");
  const preview = hostedPayments(dir, previewSender, previewReceiver, pins);
  yes(preview, "two preview services share a scoped preview intake");
  generation++;
  eq(put(swapped, [a, b], at(8), receiver, preview!.boundary_sha256, at(8), preview!)?.state, "outstanding", "preview exposes the local mismatch");
  generation++;
  eq(put([a, b], [a, b], at(7), receiver, preview!.boundary_sha256, at(7), preview!)?.state, "observed_clear", "preview settlement needs the monitored checks");
  const previewIncident = () => incidents().find(i => i.environment === "preview");
  yes(previewIncident() && !previewIncident()?.recovered_at, "settlement alone leaves preview open");
  const watchPreview = async (m: typeof previewSender, key: typeof sender, scope?: { environment: "preview" | "staging"; deploy: string }) => {
    const r = m.request, schema = "loki.journey-report/1", observed_at = at(6);
    const readings = r.checks.flatMap(c => c.values.map(value => [c.id, value, 200, hash(value === "charged" ? "302" : "0")]));
    const body = { schema, boundary_sha256: r.boundary_sha256, generation, observed_at, complete: true, readings,
      signature: key.sign([schema, r.boundary_sha256, generation, observed_at, true, readings]) };
    writeFileSync(join(HOME, r.file), JSON.stringify(body), { mode: 0o600 });
    return journeys.checkJourneys(dir, { at: "live", url: GOOD, build: r.commit, target: r.target,
      environment: scope?.environment ?? r.environment, deploy: scope?.deploy ?? r.deploy, setup: r.setup,
      monitor: m, observations: new Map(), currentDeployment: m.current });
  };
  yes((await journeys.checkJourneys(dir, { at: before, url: GOOD, prove: true })).may,
    "the customer check is seen to fail without the feature before a watch of it can count");
  eq((await watchPreview(previewSender, sender, { environment: "preview", deploy: left.request.deploy })).passing, 0,
    "a preview observation cannot stand for the staging deployment");
  eq((await watchPreview(previewSender, sender, { environment: "staging", deploy: left.request.deploy })).passing, 0,
    "a preview observation cannot be recorded as a staging watch");
  eq((await watchPreview(previewSender, sender)).passing, 1, "the exact preview sender records one monitored check");
  preview!.read();
  yes(!previewIncident()?.recovered_at, "one preview service alone cannot close recovery");
  live = false;
  eq((await watchPreview(previewReceiver, receiver)).passing, 0, "a changed deployment cannot record the preview result");
  live = true;
  eq((await watchPreview(previewReceiver, receiver)).passing, 1, "the exact preview receiver records one monitored check");
  preview!.read();
  eq([previewIncident()?.deploy_id, !!previewIncident()?.recovered_at, !!recovered()], [previewSender.request.deploy, true, false],
    "only the matched preview incident closes and staging stays open");
  }

  const intake = { expected_operations_sha256: hash(a.id + "\n"), expected_outcomes_sha256: hash(a.id + " " + outcome(a) + "\n") };
  const sandbox = hostedPayments(dir, left, right, intake);
  yes(sandbox, "independent sandbox intake boundary");
  const charges = join(T, "sandbox-charge.json");
  type Charge = { payment: typeof a; attempts: number; committed: number; repair: string | null };
  const savedCharge = (): Charge => JSON.parse(readFileSync(charges, "utf8"));
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url);
    if (req.method === "GET" && path.pathname === "/receipt") return Response.json(savedCharge().payment);
    if (req.method === "GET" && path.pathname === "/stats") return Response.json(savedCharge());
    if (req.method === "GET" && (path.pathname === "/orders/total" || path.pathname === "/charges/total")) {
      const value = path.searchParams.get("order");
      if (value !== "charged" && value !== "empty") return new Response("unknown order", { status: 404 });
      return new Response(String(value === "empty" ? 0 : path.pathname === "/orders/total" ? a.amount_minor : savedCharge().payment.amount_minor));
    }
    if (req.method === "POST" && path.pathname === "/charge") {
      const { id, event_id } = await req.json();
      if (id !== a.id || event_id !== a.event_id) return new Response("unknown order", { status: 409 });
      try {
        const wrong = { ...a, amount_minor: b.amount_minor };
        writeFileSync(charges, JSON.stringify({ payment: wrong, attempts: 1, committed: 1, repair: null }), { flag: "wx", mode: 0o600 });
        return Response.json({ outcome: "committed" }, { status: 201 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const row = savedCharge();
        writeFileSync(charges, JSON.stringify({ ...row, attempts: row.attempts + 1 }));
        return Response.json({ outcome: "already committed" });
      }
    }
    if (req.method === "POST" && path.pathname === "/repair") {
      const { id, expected_outcome_sha256, amount_minor } = await req.json();
      const row = savedCharge();
      if (id !== row.payment.id || expected_outcome_sha256 !== outcome(row.payment) || amount_minor !== a.amount_minor ||
          row.repair || row.payment.amount_minor === amount_minor) return new Response("repair precondition changed", { status: 409 });
      const payment = { ...row.payment, amount_minor };
      const repair = hash(JSON.stringify(["adjust", sandbox.boundary_sha256, id, outcome(row.payment), outcome(payment)]));
      writeFileSync(charges, JSON.stringify({ ...row, payment, repair }));
      return Response.json({ repair, repaired_at: new Date().toISOString() });
    }
    return new Response("unknown route", { status: 404 });
  } });
  const api = async (path: string, payload?: object) => {
    const res = await fetch(new URL(path, provider.url), payload ? { method: "POST", body: JSON.stringify(payload) } : undefined);
    yes(res.ok, `local payment request failed: ${path}, ${res.status}`);
    return res;
  };
  const journal = () => {
    const j = ledger.readShipJournal(root);
    yes(j.complete, "payment lifecycle evidence has a complete signed journal");
    return j.lines;
  };
  const installations = [left, right].map(({ request }) => {
    const installed = journal().filter(row => row.id === request.deploy && row.kind === "deploy" && row.trusted &&
      row.environment === request.environment && row.target === request.target && row.commit === request.commit && row.data.end === "accepted");
    eq(installed.length, 1, "the monitor's named deployment has one signed record");
    eq([installed[0].at, installed[0].data.target_sha256, hash(repoId(dir).key)],
      [request.not_before, request.setup, request.repo], "the approved deployment owns the observed service boundary");
    return { repository_sha256: request.repo, target: request.target, environment: request.environment, revision: request.commit,
      setup: request.setup, not_before: request.not_before, confirmation,
      deployment: request.deploy, signed_record_sha256: hash(JSON.stringify(installed[0])), service_boundary_sha256: request.boundary_sha256 };
  });
  const charge = async () => (await (await api("/charge", { id: a.id, event_id: a.event_id })).json()).outcome;
  let lastReportedAt = "";
  const report = async () => {
    const actual = await (await api("/receipt")).json() as typeof a;
    eq([actual.id, actual.event_id, actual.currency], [a.id, a.event_id, a.currency], "provider keeps the same payment identity");
    if (new Date().toISOString() <= lastReportedAt) await Bun.sleep(2);
    const observed = new Date().toISOString(), boundary = sandbox.boundary_sha256;
    yes(observed > lastReportedAt, "the reporter has a later observation time");
    lastReportedAt = observed;
    const result = put([actual], [a], observed, receiver, boundary, observed, sandbox);
    const receipt = journal().findLast(l => l.kind === "journey" && l.trusted && l.by === null &&
      l.target === left.request.target && l.environment === left.request.environment && l.commit === left.request.commit &&
      l.data.act === "reported" && l.data.deploy === left.request.deploy && l.data.boundary_sha256 === boundary && l.data.generation === generation && l.data.observed_at === observed);
    yes(result && receipt && typeof receipt.data.sha256 === "string" && typeof receipt.data.payment_observed_through === "string",
      "both signed payment reports were admitted on the exact intake");
    return { result: result!, observation: {
      record: receipt!.id, sha256: receipt!.data.sha256, observed_at: receipt!.data.observed_at,
      observed_through: receipt!.data.payment_observed_through, generation, intake: boundary, deployment: receipt!.data.deploy,
      order: paymentFinding(boundary, "billing", [actual.id])!.orders[0],
      outcome_sha256: outcome(actual), state: result!.state,
    } };
  };
  const sandboxIncident = () => incidents().find(x => x.orders.length === 1);
  const room = REHEARSAL ? await incidentRoom(dir) : undefined;
  try {
    eq(await charge(), "committed", "the local provider commits before reporting fails");
    const chargedAt = Date.now();
    generation++;
    const wrong = await report();
    eq([wrong.result.state, wrong.result.totals.failed], ["outstanding", 1], "the receiver reports the wrong amount for the same order");
    const opened = sandboxIncident();
    yes(opened && !opened.recovered_at, "one routed incident identifies the unresolved order");
    eq([opened?.deploy_id, opened?.orders], [left.request.deploy, [wrong.observation.order]], "incident owns the same order reported by the service");
    yes(!opened?.contained_at, "an unmatched order is not contained");
    await room?.page(opened!);
    rmSync(join(HOME, sandbox.receiver_file));
    const interruptedAt = new Date().toISOString();
    eq(sandbox.read(), null, "the interrupted reporter cannot supply a fresh observation");
    eq(await charge(), "already committed", "retry reconciles the provider receipt without charging again");
    generation++;
    const stillWrong = await report();
    eq(stillWrong.result.totals.failed, 1, "the restarted reporter still sees the wrong amount");
    eq(sandboxIncident()?.id, opened?.id, "the reopened reporter keeps the same incident");
    yes(!sandboxIncident()?.contained_at, "a restarted reporter that still sees the wrong amount contains nothing");
    await room?.still(opened!);
    yes((await journeys.checkJourneys(dir, { at: before, url: GOOD, prove: true })).may,
      "the ordinary customer check detects the missing route");
    const checkCustomer = async (monitor: any, key: typeof sender) => {
      const r = monitor.request, schema = "loki.journey-report/1";
      r.file ??= pair.file + "." + r.target;
      r.checks = [{ id: "total", confirmation, values: ["charged", "empty", "empty", "charged"] }];
      const readings = await Promise.all(r.checks[0].values.map(async (value: string) => {
        const observed = await api(`/${r.target}/total?order=${encodeURIComponent(value)}`);
        return ["total", value, observed.status, hash(await observed.text())];
      }));
      const observed_at = new Date().toISOString();
      const signed = [schema, r.boundary_sha256, generation, observed_at, true, readings];
      writeFileSync(join(HOME, r.file), JSON.stringify({ schema, boundary_sha256: r.boundary_sha256, generation,
        observed_at, complete: true, readings, signature: key.sign(signed) }), { mode: 0o600 });
      const result = await journeys.checkJourneys(dir, { at: "live", url: GOOD, build: r.commit, target: r.target,
        environment: r.environment, deploy: r.deploy, setup: r.setup, monitor, observations: new Map(),
        currentDeployment: monitor.current });
      const digest = hash(JSON.stringify(signed));
      const watched = journal().findLast(l => l.kind === "journey" && l.trusted && l.by === null &&
        l.target === r.target && l.environment === r.environment && l.commit === r.commit &&
        l.data.act === "watched" && l.data.deploy === r.deploy && l.data.confirmation === confirmation &&
        (l.data.report as { sha256?: string } | undefined)?.sha256 === digest);
      yes(watched, "customer observation is signed and bound to this installation");
      return { passing: result.passing, observation: {
        record: watched!.id, sha256: digest, observed_at, generation, target: r.target,
        environment: r.environment, revision: r.commit, deployment: r.deploy,
        service_boundary_sha256: r.boundary_sha256, journey: watched!.data.id, ok: watched!.data.ok,
      } };
    };
    const failedSender = await checkCustomer(left, sender), failedReceiver = await checkCustomer(right, receiver);
    eq([failedSender.passing, failedReceiver.passing], [1, 0], "live sender passes and incorrect receiver answer fails");
    sandbox.read();
    yes(!sandboxIncident()?.recovered_at, "a passing check on only one customer target cannot close recovery");
    const repair = await (await api("/repair", { id: a.id, expected_outcome_sha256: outcome({ ...a, amount_minor: b.amount_minor }), amount_minor: a.amount_minor })).json();
    generation++;
    let reconciliation = await report();
    eq([reconciliation.result.state, reconciliation.result.totals.settled], ["observed_clear", 1], "repair reconciles the original intake and charge");
    yes(!sandboxIncident()?.recovered_at, "settlement without fresh customer outcomes still holds");
    if (!REHEARSAL) {
      // With no team to name, an unmatched report carries no finding; it must still end the containment.
      const policies = readFileSync(join(dir, ".loki/policies.json"), "utf8"), now = new Date().toISOString();
      writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ production: { targets: [] } }));
      generation++;
      eq(put([], [a], now, receiver, sandbox.boundary_sha256, now, sandbox)?.state, "outstanding", "a later report is unmatched again");
      eq(sandboxIncident()?.contained_at, undefined, "an unmatched report ends the containment, team or no team");
      writeFileSync(join(dir, ".loki/policies.json"), policies);
      await Bun.sleep(5);
      generation++;
      reconciliation = await report();
    }
    const containedAt = sandboxIncident()?.contained_at;
    yes(containedAt, "the matched charge is recorded as contained while customer checks are still owed");
    await room?.contained(opened!);
    const correctedReceiver = await checkCustomer(right, receiver);
    eq(correctedReceiver.passing, 1, "the restored receiver passes the reviewed customer cases");
    sandbox.read();
    yes(!sandboxIncident()?.recovered_at, "the earlier sender result cannot cover the repair");
    generation++;
    const correctedSender = await checkCustomer(left, sender);
    eq(correctedSender.passing, 1, "fresh sender outcome covers the repair");
    sandbox.read();
    const restored = sandboxIncident();
    eq([restored?.id, restored?.team, !!restored?.recovered_at], [opened?.id, "billing", true], "both fresh checks close the same routed incident");
    yes(Date.parse(restored!.recovered_at!) >= Date.parse(opened!.opened), "recovery follows detection");
    const recovery = journal().findLast(l => l.data.act === "payment_recovered" &&
      l.data.boundary_sha256 === sandbox.boundary_sha256 && l.at === restored!.recovered_at);
    yes(recovery?.trusted, "the restored incident has a signed record on its own intake boundary");
    eq([recovery!.data.deploy, recovery!.data.failure, recovery!.data.sha256, recovery!.data.watches],
      [left.request.deploy, stillWrong.observation.record, reconciliation.observation.sha256, [[correctedSender.observation.record], [correctedReceiver.observation.record]]],
      "the signed recovery names the same latest failure, settlement and service observations");
    eq([restored?.orders, reconciliation.observation.order, stillWrong.observation.order],
      [[wrong.observation.order], wrong.observation.order, wrong.observation.order], "the repaired report and incident still bind the original order");
    yes(Date.parse(String(wrong.observation.observed_at)) <= Date.parse(interruptedAt) &&
      Date.parse(interruptedAt) <= Date.parse(String(stillWrong.observation.observed_at)) &&
      Date.parse(String(stillWrong.observation.observed_through)) <= Date.parse(repair.repaired_at) &&
      Date.parse(repair.repaired_at) <= Date.parse(String(reconciliation.observation.observed_at)) &&
      [correctedSender, correctedReceiver].every(check => Date.parse(check.observation.observed_at) >=
        Date.parse(String(reconciliation.observation.observed_through))), "repair, settlement and fresh service readings follow the interrupted failure on one boundary");
    const stats = await (await api("/stats")).json() as Charge;
    eq([stats.payment, stats.attempts, stats.committed, stats.repair], [a, 2, 1, repair.repair], "repair adjusts the original order without charging again");
    eq(restored?.contained_at, containedAt, "recovery keeps the containment time");
    if (room) {
      await room.closed(restored!);
      await room.report(restored!);
      const ms = (from: number, to: string) => `${to ? Date.parse(to) - from : "unknown"} ms`, from = Date.parse(restored!.opened);
      for (const row of [
        ["provider charges committed / charge requests", `${stats.committed} / ${stats.attempts}`],
        ["customer checks passing: after the failure -> before closing", `${failedSender.passing + failedReceiver.passing} of 2 -> ${correctedSender.passing + correctedReceiver.passing} of 2`],
        ["detection (charge committed -> first wrong report filed)", ms(chargedAt, restored!.opened)],
        ["containment (opened -> charge matched again)", ms(from, restored!.contained_at!)],
        ["recovery (opened -> closed)", ms(from, restored!.recovered_at!)],
        ...room.rows,
      ]) lines.push("MEASURE " + row.join("\t"));
    }
    if (process.env.LOKI_ENTERPRISE_SIMULATION === "1") lines.push("ENTERPRISE_DELIVERY " + JSON.stringify({
      schema: "loki.enterprise-payment-repair/1", scenario: "interrupted_reporter_recovery", scope: "independent_local_fixture", incident: opened?.id,
      installation_evidence: "signed_fixture_installations", interruption_evidence: "receiver_report_missing_then_resampled",
      boundary_sha256: sandbox.boundary_sha256, wrong_amount_boundary_sha256: pair.boundary_sha256,
      installations,
      ...intake, repair: repair.repair, repaired_at: repair.repaired_at,
      repair_action: { kind: "compare_and_set_adjustment", ref: repair.repair, at: repair.repaired_at,
        order_ref: wrong.observation.order, prior_outcome_sha256: stillWrong.observation.outcome_sha256,
        corrected_outcome_sha256: reconciliation.observation.outcome_sha256 },
      failed_report_sha256: stillWrong.observation.sha256, settlement_report_sha256: reconciliation.observation.sha256,
      order_ref: wrong.observation.order, interrupted_at: interruptedAt,
      failed: { incident: opened?.id, revision: opened?.release, target: opened?.target, environment: opened?.environment, deployment: opened?.deploy_id,
        first_payment: wrong.observation, payment: stillWrong.observation, services: [failedSender.observation, failedReceiver.observation] },
      corrected: { incident: restored?.id, revision: restored?.release, target: restored?.target, environment: restored?.environment, deployment: restored?.deploy_id,
        payment: reconciliation.observation, services: [correctedSender.observation, correctedReceiver.observation] },
      committed_charges: stats.committed, duplicate_charges: stats.committed - 1,
      failed_orders: wrong.result.totals.failed, settled_orders: reconciliation.result.totals.settled,
      wrong_amount_orders_on_other_boundary: mismatch!.totals.failed,
      opened_at: opened?.opened, recovered_at: restored?.recovered_at, recovery_record: recovery!.id,
    }));
  } finally { provider.stop(true); room?.stop(); }
});

await leg("GitOps delivery and an ordinary program cannot finish with expired reused serving evidence", async () => {
  const { RunBuilder, runIdOf, writeRun } = await import(join(ROOT, "tests/min/fixtures/improve/runs.ts"));
  const { computeReceiptHash } = await import(src("engine10/verify_cmd.ts"));
  const { proofBlock } = await import(src("util/label_gate.ts"));
  const { loadSigningKey, signReceipt, signDeployRecord } = await import(src("util/receipt_signer.ts"));
  const { deliverOn } = await import(src("ship/merge_policy.ts")), { localDeps } = await import(src("ship/deliver_local.ts"));
  const builder = generateKeyPairSync("ed25519"), controller = generateKeyPairSync("ed25519");
  const pub = (k: typeof builder) => Buffer.from(k.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  const config = join(T, "reused-gitops.git"), image = "registry.example.test/team/web:{commit}", pin = "sha256:" + "d".repeat(64);
  mkdirSync(config);
  git(config, "init", "--bare", "-b", "main");
  const target = { name: "web", environments: ["preview"], url: { preview: GOOD }, health_path: "/health" };
  const root = await mkRepo("reused-gitops", 1, JSON.stringify({ production: { targets: [{ ...target, provider: "gitops",
    gitops: { repo: config, path: "web", image, port: 80, image_signer: pub(builder), controller_signer: pub(controller), controller_id: "fixture" },
  }] } }), false);
  const origin = "https://github.com/example/reused-gitops.git", head = root.heads[0]!;
  git(root.dir, "remote", "add", "origin", origin);
  git(root.dir, "config", "protocol.https.allow", "never");
  git(root.dir, "config", "user.name", "Fixture");
  git(root.dir, "config", "user.email", "fixture@example.invalid");
  const tree = git(root.dir, "rev-parse", head + "^{tree}"), run_id = runIdOf(1, "ab91");
  const goal = "Keep the observed serving image", goal_sha256 = createHash("sha256").update(goal).digest("hex");
  const log = new RunBuilder(run_id).started().intake(goal_sha256, { task: goal, base_sha: root.before });
  const eventsHash = () => createHash("sha256").update(log.events.map(e => JSON.stringify(e)).join("\n") + "\n").digest("hex");
  const proof = proofBlock([{ id: "check.sh", reading: "old-test", author: "old", before: "assertion", standin: "not needed",
    after: "pass", statement: { text: "grep -q build app.js", line: 1 }, rests_on: { kept: ["app.js"], invented: [] }, kept_lines_ran: null }], { defects: [], tree });
  const build = { schema: "loki.v10.receipt/1", run_id, base_sha: root.before, head_sha: head, tree, proof, verdict: "VERIFIED",
    events_sha256: eventsHash(), time: { stages: {} } };
  const receipt_sha256 = computeReceiptHash(build), verification = signReceipt(run_id, receipt_sha256), kid = verification.kid;
  log.add("receipt.sealed", "seal", { verdict: "VERIFIED", signed: true, kid, receipt_sha256, path: `.loki/runs/${run_id}/receipt.json` });
  log.completed("VERIFIED");
  const events_sha256 = eventsHash();
  log.add("log.sealed", null, { tampered: false, kid, events_sha256,
    sig: signReport(null, Buffer.from(events_sha256 + ":false"), loadSigningKey(false)!).toString("base64url") });
  writeRun(join(root.dir, ".loki", "runs"), run_id, { events: log.events, receiptRaw: JSON.stringify({ ...build, receipt_sha256, verification }) });
  const p = () => envs.placeOf(root.dir), spec = () => p().policy.targets[0];
  const doc = join(T, "reused-builder.json");
  writeFileSync(doc, JSON.stringify(signDeployRecord({ schema: "loki.image/1", repo: "github.com/example/reused-gitops",
    application_origin: ledger.gitopsOrigin(origin), commit: head, tree, target: "web", target_sha256: envs.yesTo(spec()).setup,
    image: image.replace("{commit}", head), receipt_sha256, image_digest: pin }, builder.privateKey)), { mode: 0o600 });
  await envs.imageEvidence(p(), spec(), head, doc);
  const moved = await envs.moveTo(p(), { target: "web", environment: "preview", commit: head });
  if (!moved.id || moved.end !== "held") throw new Error("Expected a held GitOps deployment.");
  const request = envs.controllerEvidence(p(), spec(), "preview", moved.id);
  if (!("request" in request) || !request.request) throw new Error("Expected the signed controller challenge.");
  const controllerFile = join(T, "reused-controller.json"), configuration = request.request.configuration_commit;
  writeFileSync(controllerFile, JSON.stringify(signDeployRecord({ schema: "loki.gitops.observation/1", request_sha256: request.request_sha256,
    observed_at: new Date().toISOString(), applied_configuration_commit: configuration, serving_image_digest: pin,
    generation: 1, observed_generation: 1, replicas: 1, updated_replicas: 1, ready_replicas: 1, available_replicas: 1, healthy: true },
  controller.privateKey)), { mode: 0o600 });
  eq(envs.controllerEvidence(p(), spec(), "preview", moved.id, controllerFile).controller_verified, true, "exact serving observation");
  const accepted = await envs.acceptHeld(p(), { target: "web", environment: "preview", expectedDeploy: moved.id, by: "Dana", reason: "Checked " + configuration });
  yes(accepted.ok && (await deliverOn(root.dir, { by: "Dana", targets: ["web"] })).ok, "the exact installation can be reused");
  const deps = localDeps(root.dir);
  yes((await deps.deploy("preview", "web", head)).ok, "delivery reuses the fresh observed installation without a second push");
  const RealDate = Date;
  let offset = 0, probes = 0;
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    probes++;
    offset = 301_000;
    return new Response("ok");
  } });
  try {
    globalThis.Date = new Proxy(RealDate, {
      construct: (C, args) => Reflect.construct(C, args.length ? args : [RealDate.now() + offset]),
      get: (C, prop) => prop === "now" ? () => RealDate.now() + offset : Reflect.get(C, prop),
    });
    const pending = deps.deploy("preview", "web", head);
    offset = 301_000;
    const expired = await pending;
    yes(!expired.ok && expired.reason.includes("controller report changed while delivery was checked"), "expiry after the initial read holds automatic reuse");
    offset = 0;
    const caller = await mkRepo("reused-gitops-peer", 1, JSON.stringify({ production: { targets: [{ ...target, provider: "command",
      url: { preview: `http://127.0.0.1:${peer.port}` }, command: { deploy: ["true"], rollback: ["true"] },
    }] } }), false);
    const program = "reuse-gitops", dir = join(root.dir, ".loki", "milestones");
    mkdirSync(join(dir, program + ".composite"), { recursive: true });
    writeFileSync(join(dir, program + ".json"), JSON.stringify({ repos: { caller: { path: caller.dir } } }));
    const statement = sealProgramComposite({ run_id: program, goal_sha256, steps: [step(".", head), step("caller", caller.heads[0]!)],
      rollback_order: ["caller", "."], calls: [], interface_tests: [] });
    writeFileSync(join(dir, program + ".composite", "composite.json"), JSON.stringify(statement));
    const result = await deployProgram(root.dir, { program, target: "web", environment: "preview", by: "Dana" });
    const parent = p().lines.findLast((line: { kind: string }) => line.kind === "program");
    yes(probes > 0 && result.moved[0]?.ship_id === moved.id && !result.ok && parent?.data.ok === false,
      "expiry during the later service prevents terminal success without repeating the reused deployment");
    eq(git(config, "rev-parse", "main"), configuration, "the reused configuration never pushes a second commit");
  } finally { globalThis.Date = RealDate; peer.stop(true); }
});

await leg("GitOps history separates push attempts, confirmed Git commits and operator confirmation", async () => {
  const dir = join(T, "gitops-history");
  mkdirSync(dir);
  git(dir, "init");
  git(dir, "commit", "--allow-empty", "-m", "history fixture");
  mkdirSync(join(dir, ".loki"), { recursive: true });
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [
    { name: "web", provider: "gitops", environments: ["staging"], gitops: { repo: "private-config.git",
      path: "app/{environment}", namespace: "app-{environment}", image: "registry.test/app:{commit}", port: 80 } },
  ] } }));
  const build = git(dir, "rev-parse", "HEAD"), root = envs.placeOf(dir).recordDir;
  const attempted = "a".repeat(40), confirmed = "b".repeat(40), superseded = "c".repeat(40), setup = envs.yesTo(envs.placeOf(dir).policy.targets[0]).setup;
  const at = "2026-12-22T10:00:00.000Z", target = "web", environment = "staging" as const;
  const attempt = "ship-20261222T100000Z-aaaabb", move = "ship-20261222T100000Z-aaaacc";
  const common = { at, target, environment, commit: build, by: "Dana" };
  const source = ledger.gitopsSource(dir);
  yes(source, "a physical checkout without a configured origin can be pinned");
  const provider = { provider: "gitops", target_sha256: setup, gitops_source_sha256: source };
  ledger.appendShip(root, { ...common, id: attempt, kind: "deploy", data: { ...provider, end: "started", configuration_attempt: attempted } });
  ledger.appendShip(root, { ...common, id: move, kind: "deploy", data: { ...provider, end: "started", configuration_attempt: superseded } });
  ledger.appendShip(root, { ...common, id: move, kind: "deploy", data: { ...provider, end: "held", configuration_commit: confirmed,
    now: { commit: build, state: "held", healthy: false, url: null }, checks: {} } });
  const environments = async (state: "held" | "unknown", why: string) => {
    const flags = ["environments", "--dir", dir];
    const machine = await said(() => runDeployCli([...flags, "--json"]));
    const row = JSON.parse(machine.out).targets.find((v: { target: string; environment: string }) => v.target === target && v.environment === environment);
    eq([machine.code, row?.state, row?.commit, row?.healthy, row?.deploy],
      [0, state, state === "unknown" ? null : build, false, move], why);
    const text = await said(() => runDeployCli(flags));
    yes(text.code === 0 && (state === "unknown"
      ? text.out.includes("GitOps deployment unconfirmed") && !text.out.includes(build.slice(0, 12))
      : text.out.includes("deployment " + move) && text.out.includes(state)), why + " in the operator view");
    return row;
  };
  await environments("held", "a confirmed push awaits controller review");
  const file = ledger.shipFile(root), held = readFileSync(file);
  for (const action of ["accept", "rollback"]) {
    const denied = await said(() => runDeployCli([action, "--dir", dir, "--target", target, "--environment", environment,
      "--expected-deploy", attempt, "--by", "Dana", "--reason", "Reviewed " + confirmed]));
    yes(denied.code === 1 && denied.err.includes("changed since") && readFileSync(file).equals(held),
      action + " refuses the earlier deployment ID without reserving a move");
  }
  const duplicateLast = (bytes: Buffer) => {
    const end = bytes.toString("utf8").trimEnd().split("\n").at(-1)!;
    writeFileSync(file, Buffer.concat([bytes, Buffer.from(end + "\n")]));
  };
  try {
    duplicateLast(held);
    await environments("unknown", "duplicate signed deployments cannot establish a hold to accept");
    writeFileSync(file, held);
    ledger.appendShip(root, { ...common, id: "ship-20261222T100000Z-aaaaff", kind: "accept", data: { ...provider,
      end: "started", accepts: move, operator_reported_configuration: confirmed,
      now: { commit: build, state: "held", healthy: false, url: null } } });
    await environments("unknown", "interrupted acceptance needs reconciliation");
    const pending = await said(() => runDeployCli(["history", "--dir", dir]));
    yes(pending.code === 0 && pending.out.includes("acceptance unfinished"), "show the unfinished acceptance in history");
  } finally { writeFileSync(file, held); }
  ledger.appendShip(root, { ...common, id: "ship-20261222T100000Z-aaaadd", kind: "accept", data: { ...provider, end: "accepted",
    accepts: move, operator_reported_configuration: confirmed, reason: `Checked ${confirmed} in the controller`,
    now: { commit: build, state: "live", healthy: true, url: null } } });
  const args = ["history", "--dir", dir];
  const human = await said(() => runDeployCli(args));
  yes(human.code === 0 && human.out.includes(`GitOps push unconfirmed, attempted configuration commit ${attempted}`) &&
    human.out.includes(`GitOps configuration commit ${confirmed} confirmed in Git`) &&
    human.out.includes(`operator reported applied configuration ${confirmed}`) &&
    !human.out.includes(superseded), "history distinguishes the exact attempt, completed move and operator report");
  const machine = await said(() => runDeployCli([...args, "--json"]));
  eq(JSON.parse(machine.out), ledger.settled(ledger.readShip(root)), "human output leaves the JSON journal view intact");
  const signed = readFileSync(ledger.shipFile(root));
  const reported = await environments("unknown", "an operator report alone cannot confirm the serving controller");
  eq(reported.controller_verified, false, "the controller still needs its own matching observation");
  try {
    duplicateLast(signed);
    await environments("unknown", "a repeated signed acceptance is ambiguous");
    writeFileSync(file, signed);
    ledger.appendShip(root, { ...common, id: "ship-20261222T100000Z-aaaaee", kind: "accept", data: { ...provider, end: "accepted",
      accepts: move, operator_reported_configuration: confirmed, reason: "Reviewed " + confirmed,
      now: { commit: build, state: "live", healthy: true, url: null } } });
    await environments("unknown", "two distinct operator confirmations cannot establish current ownership");
    writeFileSync(file, Buffer.concat([signed, Buffer.from('{"id":')]));
    await environments("unknown", "a truncated journal cannot prove the latest move");
  } finally { writeFileSync(file, signed); }
  const conflict = "https://other.example.test:9443/private/source.git", local = "file://" + join(T, "private-origin");
  for (const [name, urls] of [
    ["changed hosted origin", ["https://forge.example.test:8443/private/source.git"]],
    ["multiple configured origins", ["https://forge.example.test:8443/private/source.git", conflict]],
    ["configured local-file origin", [local]],
  ] as const) {
    for (const url of urls) git(dir, "config", "--add", "remote.origin.url", url);
    try {
      const here = envs.placeOf(dir).recordDir;
      if (here !== root) writeFileSync(ledger.shipFile(here), signed);
      await environments("unknown", name + " cannot retain the live environment");
      const unconfirmed = await said(() => runDeployCli(args));
      yes(unconfirmed.code === 0 && unconfirmed.out.includes("GitOps record source unconfirmed") &&
        ![attempted, confirmed, conflict, local, "private/source", "checked"].some(s => unconfirmed.out.toLowerCase().includes(s.toLowerCase())),
        name + " cannot disclose the original GitOps configuration, reason or origin");
      const raw = await said(() => runDeployCli([...args, "--json"]));
      eq(raw.out, machine.out, name + " does not change signed raw JSON history");
    } finally { git(dir, "config", "--unset-all", "remote.origin.url"); }
  }
});

await leg("IC1 loki deploy outcome refuses a bad or unpaired --allowed-by, and --isolate with another act, as usage errors", async () => {
  const base = ["outcome", "prog", "--move", "move", "--target", "web", "--environment", "preview", "--sha256", "a".repeat(64), "--by", "Dana"];
  const repair = ["--repair-ref", "fix-1", "--miss", "miss-1"];
  for (const more of [[...repair, "--allowed-by", "bad;name"], ["--allowed-by", "Sam"], ["--isolate", "--allowed-by", "Sam"], ["--isolate", "--restore"],
    ["--isolate", "--report", "report.json"], ["--isolate", ...repair]]) eq((await said(() => runDeployCli([...base, ...more]))).code, 2, more.join(" "));
  for (const act of ["--isolate", "--restore"]) eq((await said(() => runDeployCli([...base.slice(0, -2), act]))).code, 2, act + " with no --by");
  const help = await said(() => runDeployCli(["outcome", "--help"]));
  yes(help.out.includes("| --isolate --by NAME | --restore --by NAME]"), "outcome help names both acts");
});

await leg("IC2 isolate and restore run the target's own command only for a permitted person on the latest move, once, and history shows it", async () => {
  const { containProgram } = await import(src("ship/program_deploy.ts"));
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const m = await program({ id: "c0".repeat(8) }), lib = m.repos["lib"]!, run = await deployProgram(m.home, ask(m));
  yes(run.ok && run.move_id, "deployed " + JSON.stringify(run.refused));
  const record = envs.placeOf(m.home).recordDir, log = join(T, m.program + "-contained.log"), file = join(lib.dir, ".loki", "policies.json");
  const original = readFileSync(file, "utf8");
  const composite_sha256 = ledger.readShip(record).findLast((l: any) => l.kind === "program").data.composite_sha256;
  const one = { program: m.program, move: run.move_id!, target: "web", environment: "preview", composite_sha256, act: "isolate", by: "Dana" };
  const use = (command: object | null, more: object = {}, approvers: unknown[] = []): void => {
    const config = JSON.parse(original);
    if (command) Object.assign(config.production.targets[0], { provider: "command", command: { deploy: ["echo", "deploy"], rollback: ["echo", "back"], ...command } }, more);
    config.production.approvers = approvers;
    writeFileSync(file, JSON.stringify(config));
  };
  const ran = (): string[] => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } };
  const refused = async (a: object, why: RegExp, env = process.env): Promise<void> => {
    const r = await containProgram(m.home, { ...one, ...a }, env);
    yes(!r.ok && why.test(r.say), `${why}: ${r.say}`);
  };
  use({});
  await refused({}, /cannot isolate traffic/);
  const commands = { isolate: ["sh", "-c", 'echo "$@" >> "$0"', log, "{commit}", "{environment}", "{target}"], restore: ["sh", "-c", 'echo restore >> "$0"; exit 3', log] };
  use({ ...commands, isolate: "echo cut" });
  let why = "";
  try { productionPolicy(lib.dir); } catch (e) { why = (e as Error).message; }
  yes(why.includes("command.isolate must be a list of text"), "a command that is not a list is refused: " + why);
  use(commands, { approvers: ["Sam"] });
  await refused({}, /Dana may not do this\. Sam may/);
  use(commands);
  await refused({}, /agent session/, { ...process.env, LOKI_E10_STAGE: "implement" });
  await refused({ by: "bad;name" }, /Name the person/);
  eq(ran(), [], "no refusal ran a command");
  const done = await containProgram(m.home, one, process.env);
  yes(done.ok, done.say);
  eq(ran(), [`${lib.heads[1]} preview web`], "the placeholders are filled in");
  const failed = await containProgram(m.home, { ...one, act: "restore" }, process.env);
  yes(!failed.ok && /exit 3[\s\S]*is unknown/.test(failed.say), failed.say);
  eq(ran().slice(1), ["restore"], "a failed command is not run again");
  eq(ledger.readShip(record).filter((l: any) => l.data.act === "traffic_contain").map((l: any) => l.data.state), ["started", "done", "started", "unknown"], "what is recorded");
  const history = (await said(() => runDeployCli(["history", "--dir", m.home]))).out;
  yes(history.includes("The isolate command finished") && history.includes("The restore command ended with exit 3"), "history shows both: " + history);
  eq(at(lib.dir), lib.heads[1], "a traffic line does not move what is deployed");
  const later = new Date();
  ledger.appendShip(record, { id: ledger.newShipId(later), at: later.toISOString(), kind: "rollback", target: "web", environment: "preview", commit: lib.heads[0], by: "Dana",
    data: { end: "rolled back", rehearsal: false, now: { commit: lib.heads[0], state: "live", healthy: true, url: null } } });
  const again = await containProgram(m.home, one, process.env);
  yes(again.ok, again.say);
  eq(ran().slice(2), [`${lib.heads[0]} preview web`], "after a take-back the command is given the build that is running");
  const at_ = new Date();
  const append = (environment: string): void => { ledger.appendShip(record, { id: ledger.newShipId(at_), at: at_.toISOString(), kind: "program", target: "web",
    environment, commit: null, by: "Dana", data: { program: m.program, composite_sha256 } }); };
  append("production");
  const production = { environment: "production", move: ledger.readShip(record).at(-1).id };
  await refused(production, /needs a named approver/);
  use(commands, {}, [{ name: "Sam" }]);
  await refused(production, /Dana may not do this\. Sam may/);
  append("preview");
  await refused({}, /not the latest move/);
  eq(ran().length, 3, "no later refusal ran a command");
});

good.stop(true);
bad.stop(true);
for (const l of lines) console.log(l);
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
