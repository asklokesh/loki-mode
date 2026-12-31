import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: moving a Hub from its file to Postgres (`loki control copy`). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-store.ts owns the store on Postgres; no driver owns the guard of the move (no second start, one moment, counted).
// Usage: bun hub-move-store.ts <repo root> <temp dir> <postgres://user@host:port of a server this suite started, or "">
// With "" for the server only the refusal that needs none runs.
//
// Plants (each alone, its leg red, then restored): control.ts copy without the hubAnswers line (running Hub); without the count comparison
// (one table short); without stopMoved (file stopped); stopMoved with halt_set always true (stop lifted).
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const [, , ROOT, T, PG] = process.argv as [string, string, string, string, string];
const CP = join(ROOT, "packages/control-plane/src");
const { openDb } = await import(join(CP, "db/migrate.ts"));
const { PgDatabase, pgLabel } = await import(join(CP, "db/pg.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const { queueSettings, setQueueSettings } = await import(join(CP, "server/routes/queue.ts"));
const { liftStop } = await import(join(CP, "server/stopper.ts"));

const out: string[] = [];
const ran = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const leg = (name: string, f: () => void | Promise<void>) => (PG ? ran(name, f) : Promise.resolve());
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

let n = 0;
const database = (): string => {
  const name = `move_${process.pid}_${++n}`, admin = new PgDatabase(`${PG}/postgres`);
  try { admin.exec(`create database ${name}`); } finally { admin.close(); }
  return `${PG}/${name}`;
};
const freePort = (): string => { const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), p = String(s.port); s.stop(true); return p; };
const TOKEN = "move-suite-owner-token", J = { "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
const env = (home: string, extra: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? "", HOME: home, TMPDIR: T, LOKI_NO_UPDATE_CHECK: "1", LOKI_TELEMETRY_DISABLED: "true", LOKI_CONTROL_PORT: freePort(), ...extra });
const copy = (file: string, url: string, e: Record<string, string>) => {
  const r = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "control", "copy", "--to", url, "--db", file], { env: e, stdin: "ignore" });
  return { code: r.exitCode, out: String(r.stdout), err: String(r.stderr) };
};
/** A file store with two runs, in <T>/<name>/<sub>/control.db; HOME is <T>/<name>. */
const fileStore = async (name: string, sub = join(".loki", "control")) => {
  const home = join(T, name), dir = join(home, sub), file = join(dir, "control.db");
  mkdirSync(join(home, "repo"), { recursive: true }); mkdirSync(dir, { recursive: true });
  const app = createApp({ dbPath: file, repoDir: join(home, "repo"), answerDir: join(home, "a"), loopbackOnly: false, token: TOKEN, owner: "ana" });
  for (const run of ["m1", "m2"]) {
    const events = [{ v: 1, seq: 0, ts: "2026-12-01T00:00:00.000Z", run, type: "run.started", stage: null, data: { origin_repo: "acme/api", provider: "claude" } }];
    eq((await app.app.request("http://hub/v1/ingest", { method: "POST", headers: J, body: JSON.stringify({ source: "s", run_id: run, events }) })).status, 200, "ingest");
  }
  app.close();
  return { home, file };
};
const read = <T>(store: string, f: (sqlite: ReturnType<typeof openDb>["sqlite"]) => T): T => { const { sqlite } = openDb(store); try { return f(sqlite); } finally { sqlite.close(); } };
const count = (store: string, t: string): number => read(store, (s) => Number((s.query(`select count(*) n from ${t}`).get() as { n: number }).n));
const openStops = (store: string) => read(store, (s) => s.query("select id, kind, reason from stops where lifted_at is null").all() as { id: string; kind: string; reason: string }[]);
const halted = (store: string): boolean => read(store, (s) => queueSettings(s).halted);
const withHub = async (file: string, home: string, f: (url: string) => void) => {
  const hub = Bun.spawn(["bun", join(CP, "server/serve.ts")], { cwd: home, env: env(home, { PORT: "0", LOKI_CONTROL_DB: file, LOKI_CONTROL_TOKEN: TOKEN }), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const rd = hub.stdout.getReader(), dec = new TextDecoder(); let text = "", url = "";
    while (!url) {
      const x = await rd.read(); if (x.done) throw new Error(`the Hub did not start: ${text} ${await new Response(hub.stderr).text()}`);
      text += dec.decode(x.value); url = /listening on (http:\S+?)\/?\s/.exec(text)?.[1] ?? "";
    }
    void (async () => { while (!(await rd.read()).done); })();
    f(url);
  } finally { hub.kill(); await hub.exited; }
};

await ran("copy is refused while a Hub answers on the file, and the file is left as it was", async () => {
  const { home, file } = await fileStore("running");
  await withHub(file, home, (url) => {
    const r = copy(file, "postgres://nobody@127.0.0.1:1/none", env(home, { LOKI_CONTROL_PORT: new URL(url).port }));
    eq([r.code, r.err.includes("Stop the Hub first: loki control stop")], [2, true], r.err);
  });
  eq([openStops(file), halted(file)], [[], false], "nothing stopped");
});
await leg("a Hub on another file does not refuse the copy", async () => {
  const mine = await fileStore("another"), other = await fileStore("another-hub");
  await withHub(other.file, other.home, (url) => {
    const r = copy(mine.file, database(), env(mine.home, { LOKI_CONTROL_URL: url }));
    eq(r.code, 0, `${r.out}${r.err}`);
  });
});
await leg("counts are equal, the file is left stopped, the database does not carry the stop, and a second copy is refused", async () => {
  const { home, file } = await fileStore("equal"), url = database(), tables = ["runs", "events", "actions", "sources", "orgs"];
  const before = tables.map((t) => count(file, t));
  const r = copy(file, url, env(home));
  eq(r.code, 0, `${r.out}${r.err}`);
  eq(tables.map((t) => count(url, t)), before, "rows in the database");
  const [stop, ...more] = openStops(file);
  eq([stop?.kind, more.length, halted(file)], ["all", 0, true], "the file is stopped");
  ok(/^stp_[0-9a-f]{16}$/.test(stop!.id), `the Hub can lift it: ${stop!.id}`);
  ok(stop!.reason.startsWith(`This Hub's data was copied to ${pgLabel(url)} on `), stop!.reason);
  ok(r.out.includes(`loki control stop --fleet --lift ${stop!.id}`), "how to lift it is printed");
  ok(/keeps every row and is stopped[^\n]*\n$/.test(r.out), "the last line says so");
  eq([openStops(url), halted(url)], [[], false], "the database has no stop and no halt");
  const again = await fileStore("full"), second = copy(again.file, url, env(again.home));
  eq([second.code, /already holds runs/.test(second.err), openStops(again.file), halted(again.file)], [1, true, [], false], "a target that is not empty");
});
await leg("one table short in the database: exit 1, the table and both counts named, and the file is not stopped", async () => {
  const { home, file } = await fileStore("short"), url = database();
  read(url, (s) => {
    s.exec("create function skip_row() returns trigger language plpgsql as 'begin return null; end'");
    s.exec("create trigger skip_row before insert on events for each row execute function skip_row()");
  });
  const r = copy(file, url, env(home));
  eq([r.code, r.err.includes("events: 2 rows in the file, 0 in the database"), r.err.includes("Empty that database before another try, and start no Hub on it.")], [1, true, true], r.err);
  eq([openStops(file), halted(file)], [[], false], "nothing stopped");
});
await leg("the stop can be lifted on the file, and a halt set before the copy stays", async () => {
  for (const [name, was] of [["lift", false], ["lift-halted", true]] as const) {
    const { home, file } = await fileStore(name);
    if (was) read(file, (s) => eq(setQueueSettings(s, { halt: true, reason: "set by a person" }).status, 200, "halt"));
    const r = copy(file, database(), env(home));
    eq(r.code, 0, `${r.out}${r.err}`);
    const id = openStops(file)[0]!.id;
    read(file, (s) => ok(liftStop(s, id, "ana"), "lifted"));
    eq([openStops(file), halted(file)], [[], was], name);
    if (was) read(file, (s) => eq(queueSettings(s).reason, "set by a person", "their reason stays"));
  }
});
await leg("a store kept in another folder: both folders are named with where to move them, and no file is copied", async () => {
  const { home, file } = await fileStore("elsewhere", "kept"), beside = join(home, "kept"), read_ = join(home, ".loki", "control");
  for (const d of ["seen", "proof-pages"]) mkdirSync(join(beside, d));
  const r = copy(file, database(), env(home));
  eq(r.code, 0, `${r.out}${r.err}`);
  for (const d of ["seen", "proof-pages"]) {
    ok(r.out.includes(join(beside, d)) && r.out.includes(join(read_, d)), `${d} is named: ${r.out}`);
    eq(existsSync(join(read_, d)), false, `${d} is not copied`);
  }
});

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
