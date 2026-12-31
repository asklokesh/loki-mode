import "./home-guard.ts";
// The store lane of 13.4.0: storeConformance on the folder back end, on the Hub tables over SQLite (opened with the Hub's own openDb, so the real
// migration made them), and on Postgres when LOKI_TEST_PG names a server the way fixtures/on-postgres.ts does. Run: bun runtime-store.ts <repo root>
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2];
if (!root) { console.error("usage: bun runtime-store.ts <repo root>"); process.exit(2); }
// The child of the slow holder row: it takes a lease and stays 3 s inside the write, under the lock.
if (process.argv[3] === "slow-holder") {
  const { fileStore } = await import(join(root, "loki-ts/src/store/file.ts"));
  const st = fileStore(process.argv[4]!, { flush: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); } });
  const l = await st.lease.take("run-1", "hub-A", 600);
  console.log(JSON.stringify({ got: !!l, epoch: l?.epoch }));
  process.exit(0);
}
const tmp = mkdtempSync(join(tmpdir(), "loki-rtstore-"));
process.env.HOME = join(tmp, "home");
let bad = 0;
const say = (ok: boolean, name: string, why = ""): void => { if (!ok) bad++; console.log(`${ok ? "ok" : "bad"} ${name}${why && !ok ? `: ${why}` : ""}`); };

try {
  const { storeConformance } = await import(join(root, "loki-ts/src/store/conformance.ts"));
  const { fileStore } = await import(join(root, "loki-ts/src/store/file.ts"));
  const { sqlStore } = await import(join(root, "loki-ts/src/store/sql.ts"));
  const { openDb } = await import(join(root, "packages/control-plane/src/db/migrate.ts"));
  const show = (back: string, rs: { name: string; ok: boolean; why: string }[]): void => { for (const r of rs) say(r.ok, `${back}: ${r.name}`, r.why); };

  let k = 0;
  show("file", await storeConformance(() => fileStore(join(tmp, `file-${k++}`))));
  show("sqlite", await storeConformance(() => sqlStore(openDb(":memory:").sqlite)));

  const f = fileStore(join(tmp, "torn"));
  const l = (await f.lease.take("r1", "a", 30))!;
  await f.append("r1", 1, l.epoch, "one");
  const flushed: number[] = [];
  const g = fileStore(join(tmp, "flush"), { flush: (fd) => { flushed.push(fd); } });
  const gl = (await g.lease.take("r1", "a", 30))!;
  await g.append("r1", 1, gl.epoch, "x");
  say(flushed.length >= 1, "file: append calls o.flush");
  const fixed = fileStore(join(tmp, "clock"), { now: () => new Date("2030-01-01T00:00:00.000Z") });
  const cl = (await fixed.lease.take("r1", "a", 60))!;
  say(cl.expires_at === "2030-01-01T00:01:00.000Z" && (await fixed.now()) === "2030-01-01T00:00:00.000Z", "file: times come from o.now");

  const age = (file: string, seconds: number): void => {
    const t = new Date(Date.now() - seconds * 1000);
    utimesSync(file, t, t);
  };
  const lockOf = (dir: string): string => join(dir, "run-1", "lock");

  const slow = join(tmp, "slow");
  const child = spawn(process.execPath, ["run", import.meta.path, root, "slow-holder", slow], { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  child.stdout!.on("data", (c) => { said += String(c); });
  const left = new Promise((done) => child.once("close", done));
  while (child.exitCode === null && !(existsSync(lockOf(slow)) && readFileSync(lockOf(slow), "utf8") !== "")) await new Promise((done) => setTimeout(done, 10));
  if (existsSync(lockOf(slow))) age(lockOf(slow), 60);
  const second = await fileStore(slow).lease.take("run-1", "hub-B", 600);
  await left;
  const held = JSON.parse(readFileSync(join(slow, "run-1", "lease.json"), "utf8")) as { holder: string; epoch: number };
  say(said.trim() === JSON.stringify({ got: true, epoch: 1 }) && second === null && held.holder === "hub-A" && held.epoch === 1, "file: a slow live holder keeps its lock (one lease at epoch 1)", `${said.trim()} ${JSON.stringify(held)}`);

  const ended = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((done) => ended.once("close", done));
  for (const [name, dir, text] of [
    ["file: a lock left by a process that is gone is taken after 10 s", join(tmp, "gone"), `${ended.pid}\n`],
    ["file: an empty old lock (a crash before the pid was written) is taken", join(tmp, "empty"), ""],
  ] as const) {
    mkdirSync(join(dir, "run-1"), { recursive: true });
    writeFileSync(lockOf(dir), text);
    age(lockOf(dir), 11);
    const got = await fileStore(dir).lease.take("run-1", "hub-B", 600);
    say(got?.epoch === 1 && !existsSync(lockOf(dir)), name);
  }

  const other = join(tmp, "other");
  const theirs = `${process.ppid}\n`;
  await fileStore(other, { flush: () => writeFileSync(lockOf(other), theirs) }).lease.take("run-1", "hub-A", 600);
  say(existsSync(lockOf(other)) && readFileSync(lockOf(other), "utf8") === theirs, "file: the way out leaves a lock that is not its own");
  if (existsSync(lockOf(other))) unlinkSync(lockOf(other));

  const named = join(tmp, "named");
  let inside = "";
  await fileStore(named, { flush: () => { inside = readFileSync(lockOf(named), "utf8"); } }).lease.take("run-1", "hub-A", 600);
  say(inside === `${process.pid}\n`, "file: a lock names its holder", inside);

  const server = process.env.LOKI_TEST_PG;
  if (server) {
    const { PgDatabase } = await import(join(root, "packages/control-plane/src/db/pg.ts"));
    const { randomBytes } = await import("node:crypto");
    show("postgres", await storeConformance(() => {
      const name = `t_${randomBytes(10).toString("hex")}`;
      const admin = new PgDatabase(`${server}/postgres`);
      try { admin.exec(`create database ${name}`); } finally { admin.close(); }
      return sqlStore(openDb(`${server}/${name}`).sqlite);
    }));
  } else console.log("skipped: postgres (none on this machine)");
} catch (e) {
  say(false, "fixture ran", (e as Error).message);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
