import "./home-guard.ts";
// The Hub's own health (server/hub_health.ts): `bun hub-health.ts <repo root> <work dir>` prints "PASS <leg>" or "FAIL <leg>". A real store in a throwaway
// folder. The disk's look and failing states need a nearly full disk and have no leg.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!), CP = join(ROOT, "packages/control-plane");
const { createApp } = await import(join(CP, "src/server/app.ts"));
const { hubReading } = await import(join(CP, "src/server/hub_health.ts"));
const { buildMetricsText } = await import(join(CP, "src/server/routes/metrics.ts"));
const { background } = await import(join(CP, "src/server/error_words.ts"));
const { PgDatabase } = await import(join(CP, "src/db/pg.ts"));
const { healthRows, queueWorkers } = await import(join(CP, "ui/src/lib/hubHealth.ts"));
process.stderr.write = (() => true) as typeof process.stderr.write;

const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let failed = 0;
const leg = async (name: string, f: () => void | Promise<void>) => { try { await f(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); } };

mkdirSync(join(T, "repo"), { recursive: true });
const app = createApp({ dbPath: join(T, "control.db"), repoDir: join(T, "repo"), loopbackOnly: true });
const sql = app.db.$client;
const now = new Date("2026-12-30T12:00:00.000Z"), ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
const ctx = (o: Record<string, unknown> = {}) => ({ app: app.app, db: app.db, sqlite: sql, queue: true, versions: () => ({ version: "1.0.0", installed_version: "1.0.0", latest_version: null }), ...o }) as never;
type F = { id: string; state: string; say: string; value: number | null };
const facts = (o: Record<string, unknown> = {}) => Object.fromEntries((hubReading(ctx(o), now).facts as F[]).map((f) => [f.id, f])) as Record<string, F>;
const states = (o: Record<string, unknown> = {}) => Object.fromEntries(Object.values(facts(o)).map((f) => [f.id, f.state]));
const item = (id: string, state: string, held: string | null) =>
  sql.query("insert into queue_items (id, kind, ref, request, state, held_reason, created_at, updated_at) values (?, 'start', 'r', '{}', ?, ?, ?, ?)").run(id, state, held, ago(3600), ago(3600));

await leg("a new Hub: the database, queue, workers and version are fine, a copy is missing", () => {
  const s = states();
  eq([s["store"], s["queue"], s["workers"], s["background"], s["copy"], s["version"]], ["ok", "ok", "ok", "ok", "look", "ok"], "states");
});
await leg("what cannot be read is unknown, never ok or zero", () => {
  const f = facts({ sqlite: undefined, versions: undefined });
  eq([f["store"]!.state, f["disk"]!.state, f["queue"]!.state, f["workers"]!.state, f["copy"]!.state, f["version"]!.state], ["unknown", "unknown", "unknown", "unknown", "unknown", "unknown"], "no store");
  eq([f["queue"]!.value, f["workers"]!.value, f["copy"]!.value], [null, null, null], "no numbers");
  const text = buildMetricsText(join(T, "repo"), hubReading(ctx({ sqlite: undefined }), now).gauges);
  eq([/^loki_hub_queue_waiting /m.test(text), /# loki_hub_queue_waiting not measured/.test(text)], [false, true], "no sample");
});
await leg("a read that throws leaves the other facts", () => {
  const broken = { filename: sql.filename, query: (q: string) => { if (q.includes("queue_items")) throw new Error("no"); return sql.query(q); } };
  const s = states({ sqlite: broken });
  eq([s["queue"], s["store"], s["copy"]], ["unknown", "ok", "look"], "only the queue");
  eq(states({ sqlite: { filename: ":memory:", query: () => { throw new Error("down"); } } })["store"], "failing", "a database that does not answer");
});
await leg("on Postgres the disk and the copies are unknown and say so", () => {
  const pg = Object.assign(Object.create(PgDatabase.prototype), { ready: () => true, query: (q: string) => sql.query(q) });
  const f = facts({ sqlite: pg });
  eq([f["store"]!.state, f["disk"]!.state, f["copy"]!.state], ["ok", "unknown", "unknown"], "states");
  eq([f["disk"]!.say.includes("Postgres"), f["copy"]!.say.includes("Postgres")], [true, true], "said");
});
await leg("waiting work with no live queue worker is a look, a held item too", () => {
  item("q1", "queued", null);
  item("q2", "queued", "asked");
  item("q3", "leased", null);
  const f = facts();
  eq([f["queue"]!.state, f["queue"]!.value, f["queue"]!.say.includes("1 held")], ["look", 1, true], "queue");
  eq(f["workers"]!.state, "look", "nobody takes it");
  sql.query("insert into runners (id, name, kind, first_seen, last_heard_at) values ('rn_a', 'w', 'queue', ?, ?)").run(now.toISOString(), now.toISOString());
  eq([facts()["workers"]!.state, facts()["workers"]!.value], ["ok", 1], "a live queue worker");
});
await leg("a copy, another installed version and a failure of background work", () => {
  sql.query("insert into backups (id, org_id, file, with_keys, sha256, \"by\", at) values ('b1', '', 'f', 0, 's', 'owner', ?)").run(ago(7200));
  eq([facts()["copy"]!.state, facts()["copy"]!.value], ["ok", 7200], "copy");
  eq(states({ versions: () => ({ version: "1.0.0", installed_version: "1.0.1" }) })["version"], "look", "version");
  background("filling a list", new Error("x"));
  background("filling a list", new Error("x"));
  const b = facts()["background"]!;
  eq([b.state, b.value, b.say.includes("filling a list")], ["look", 2, true], "counted while the log line is held back");
});
await leg("a lease that ran out is a look, a stopped queue keeps its own words", () => {
  sql.query("update queue_items set lease_expires_at = ? where id = 'q3'").run(ago(60));
  const q = facts()["queue"] as F & { do: string };
  eq([q.state, q.say.startsWith("1 item taken by a worker that stopped"), q.do], ["look", true, "Start a worker with: loki queue work"], "lapsed");
  sql.query("update queue_items set lease_expires_at = null where id = 'q3'").run();
});
await leg("with nothing waiting, a worker that went quiet is a look, and an older live one too", () => {
  sql.query("update queue_items set state = 'done' where id = 'q1'").run();
  sql.query("update runners set last_heard_at = ?").run(ago(3600));
  eq([facts()["workers"]!.state, facts()["workers"]!.say.includes("No queue worker is live")], ["look", true], "quiet");
  sql.query("update runners set last_heard_at = ?").run(ago(172_800));
  eq(facts()["workers"]!.state, "look", "gone");
  sql.query("update runners set last_heard_at = ?, version = '0.0.1'").run(now.toISOString());
  eq([facts()["workers"]!.state, facts()["workers"]!.say.includes("older version than the Hub")], ["look", true], "behind");
  sql.query("update runners set version = null").run();
});
await leg("a copy that failed since, or whose file is gone, is a look", () => {
  const file = join(T, "copy.db");
  writeFileSync(file, "x");
  sql.query("update backups set file = ?").run(file);
  eq(facts()["copy"]!.state, "ok", "there");
  sql.query("insert into actions (ts, actor, kind, target, result) values (?, 'owner', 'backup.copy', 't', 'failed')").run(ago(60));
  eq([facts()["copy"]!.state, facts()["copy"]!.say.includes("failed")], ["look", true], "failed since");
  sql.query("update backups set file = ?, at = ?").run(join(T, "gone.db"), ago(30));
  eq([facts()["copy"]!.state, facts()["copy"]!.value], ["look", null], "gone");
  sql.query("update backups set file = 'f', at = ?").run(ago(7200));
});
await leg("the Hub's gauges follow the run gauges, and a server without health draws no rows", () => {
  const text = buildMetricsText(join(T, "repo"), hubReading(ctx(), now).gauges);
  eq([text.startsWith("# loki_up 0\n"), /^loki_hub_store_up 1$/m.test(text)], [true, true], "gauges");
  eq(healthRows({}), [], "no health");
  eq(healthRows({ health: [{ id: "store", state: "ok", say: "The database answers.", value: 1, do: null }] }), [["Database", "Fine. The database answers."]], "a row");
});
await leg("health rows are drawn problems first", () => {
  const f = (id: string, state: string) => ({ id, state, say: "s.", value: null, do: state === "ok" ? null : "Do it." });
  const rows = healthRows({ health: [f("store", "ok"), f("disk", "unknown"), f("queue", "look"), f("workers", "failing")] as never });
  eq(rows.map((r: [string, string]) => r[0]), ["Workers", "Queue", "Disk", "Database"], "failing, look, unknown, fine");
  eq(rows[0][1], "Failing. s. Do it.", "the action beside the problem");
});
await leg("a worker that waits for a sign-in takes no work, so it is not counted as live", () => {
  eq(queueWorkers([{ kind: "queue", state: "live", waits: "sign_in" }, { kind: "queue", state: "gone" }, { kind: "cli", state: "live" }]), { live: 0, signIn: 1 }, "queue workers");
});
await leg("GET /v1/service carries the health list", async () => {
  const r = await app.app.request("/v1/service", { headers: { host: "127.0.0.1" } });
  const got = (await r.json()) as { health?: { id: string }[] };
  eq((got.health ?? []).map((f) => f.id), ["store", "disk", "queue", "workers", "background", "copy", "version"], "seven facts");
});
await leg("a receipt's VERIFIED that the run lowered later is not counted as verified", async () => {
  const repo = join(T, "lowered"), id = "e10-20261201T000000Z-aaaa", run = join(repo, ".loki", "runs", id);
  mkdirSync(run, { recursive: true });
  const { PROOF } = await import(join(ROOT, "tests/min/fixtures/proof.ts"));
  writeFileSync(join(run, "receipt.json"), JSON.stringify({ verdict: "VERIFIED", proof: PROOF }));
  writeFileSync(join(run, "events.jsonl"), [["run.started", {}], ["run.completed", { verdict: "FAILED" }]].map(([type, data], seq) => JSON.stringify({ v: 1, seq, ts: ago(60 - seq), run: id, type, stage: null, data })).join("\n") + "\n");
  const text = buildMetricsText(repo);
  eq([/loki_runs_by_verdict\{verdict="verified"\}/.test(text), /^loki_runs_by_verdict\{verdict="failed"\} 1$/m.test(text)], [false, true], "lowered");
});
process.exit(failed ? 1 : 0);
