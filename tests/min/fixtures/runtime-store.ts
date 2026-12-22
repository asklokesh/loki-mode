// The store lane of 13.4.0: storeConformance on the folder back end, on the Hub tables over SQLite (opened with the Hub's own openDb, so the real
// migration made them), and on Postgres when LOKI_TEST_PG names a server the way fixtures/on-postgres.ts does. Run: bun runtime-store.ts <repo root>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.argv[2];
if (!root) { console.error("usage: bun runtime-store.ts <repo root>"); process.exit(2); }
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
