import "./home-guard.ts";
// Hub lane of 13.4.0: the lease keeps its holder's rights (a lease nobody took is renewed by its token), every take raises an epoch and a stale one is
// refused, standStill grants standalone SQLite recovery time, a stopped item ends its run's login, and fleet:stop is its own scope.
// Usage: bun runtime-hub.ts <repo root>   (run it with a throwaway HOME; the migration 0031 of the store lane gives lease_epoch)
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2]!;
const CP = join(ROOT, "packages/control-plane/src");
const Q = await import(join(CP, "server/routes/queue.ts"));
const { openDb } = await import(join(CP, "db/migrate.ts"));
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));

const T = mkdtempSync(join(tmpdir(), "runtime-hub-"));
let bads = 0;
const check = (name: string, c: boolean, why = ""): void => { if (c) console.log(`ok ${name}`); else { bads++; console.log(`bad ${name}${why ? `: ${why}` : ""}`); } };
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => { try { await f(); } catch (e) { bads++; console.log(`bad ${name}: ${(e as Error).message}`); } };
const lim = { maxActive: 50, maxActivePerRepo: 50, maxOpen: 100_000, retentionDays: 30 };
const at = (s: number): Date => new Date(Date.parse("2030-01-01T00:00:00Z") + s * 1000);
const fresh = (n: string) => { const f = join(T, `${n}.db`); const h = openDb(f); return { ...h, file: f }; };
let issue = 0;
const add = (sqlite: unknown, _name: string) => Q.enqueue(sqlite, { kind: "start", ref: `acme/api#${++issue}`, repo: "acme/api" }, { now: at(0), limits: lim });

try {
  await leg("pragmas", () => {
    const { sqlite } = fresh("pragmas");
    check("synchronous is FULL", (sqlite.query("pragma synchronous").get() as { synchronous: number }).synchronous === 2);
    check("fullfsync is ON", (sqlite.query("pragma fullfsync").get() as { fullfsync: number }).fullfsync === 1);
  });

  await leg("renew", () => {
    const { sqlite } = fresh("renew");
    add(sqlite, "a");
    const l = Q.lease(sqlite, { owner: "w1", lease_seconds: 5 }, { now: at(0), limits: lim });
    const id = l.body.item.id as string, tok = l.body.lease_token as string;
    const late = Q.heartbeat(sqlite, id, { lease_token: tok, lease_seconds: 60 }, { now: at(100) });
    check("an expired lease nobody took is renewed by its token", late.status === 200, JSON.stringify(late.body));
    const again = Q.heartbeat(sqlite, id, { lease_token: "wrong" }, { now: at(101) });
    check("a wrong token is still refused", again.status === 409 && again.body.code === "lease_lost");
  });

  await leg("epoch", () => {
    const { sqlite } = fresh("epoch");
    add(sqlite, "b");
    const a = Q.lease(sqlite, { owner: "A", lease_seconds: 5 }, { now: at(0), limits: lim });
    check("the lease answer carries lease_epoch", typeof a.body.lease_epoch === "number", "no lease_epoch (needs migration 0031)");
    const idB = a.body.item.id as string, e1 = a.body.lease_epoch as number;
    const b = Q.lease(sqlite, { owner: "B", lease_seconds: 300 }, { now: at(100), limits: lim });
    check("a second take raises the epoch", typeof b.body.lease_epoch === "number" && b.body.lease_epoch === e1 + 1, `${e1} then ${b.body.lease_epoch}`);
    const tokB = b.body.lease_token as string;
    for (const [name, call] of [
      ["heartbeat", () => Q.heartbeat(sqlite, idB, { lease_token: tokB, lease_epoch: e1 }, { now: at(101) })],
      ["complete", () => Q.finish(sqlite, idB, "complete", { lease_token: tokB, lease_epoch: e1 }, { now: at(101) })],
      ["fail", () => Q.finish(sqlite, idB, "fail", { lease_token: tokB, lease_epoch: e1, error: "x" }, { now: at(101) })],
      ["release", () => Q.release(sqlite, idB, { lease_token: tokB, lease_epoch: e1 }, { now: at(101) })],
    ] as const) {
      const r = call();
      check(`${name} with the first holder's epoch gets 409 stale_epoch`, r.status === 409 && r.body.code === "stale_epoch", JSON.stringify(r.body));
    }
    const good = Q.heartbeat(sqlite, idB, { lease_token: tokB, lease_epoch: b.body.lease_epoch }, { now: at(102) });
    check("the current epoch is accepted", good.status === 200, JSON.stringify(good.body));
  });

  await leg("standStill", async () => {
    const { PgDatabase } = await import(join(CP, "db/pg.ts"));
    const { sqlite } = fresh("still");
    const shared = sqlite instanceof PgDatabase;
    for (const r of ["c1", "c2", "c3"]) add(sqlite, r);
    Q.lease(sqlite, { owner: "w", lease_seconds: 5 }, { now: at(0), limits: lim });
    Q.lease(sqlite, { owner: "w", lease_seconds: 5 }, { now: at(0), limits: lim });
    const n = Q.standStill(sqlite, at(1000), 300);
    const rows = sqlite.query("select lease_expires_at e from queue_items where state = 'leased'").all() as { e: string }[];
    check("standStill counts only extended leases", n === (shared ? 0 : 2), String(n));
    check("only standalone leases receive restart grace", rows.length === 2 && rows.every((r) => r.e === at(shared ? 5 : 1300).toISOString()), JSON.stringify(rows));
    const q = sqlite.query("select lease_expires_at e from queue_items where state = 'queued'").get() as { e: string | null };
    check("a queued row is left alone", q.e === null);
  });

  await leg("stopped scope", () => {
    const { sqlite } = fresh("stops");
    sqlite.exec("create table if not exists stops (id text primary key, kind text not null, target text not null, org_id text, reason text, stopped_by text not null, stopped_at text not null, reached text, lifted_at text, lifted_by text)");
    add(sqlite, "d");
    sqlite.query("insert into stops (id, kind, target, stopped_by, stopped_at) values ('s1', 'all', '*', 't', 'now')").run();
    const held = Q.lease(sqlite, { owner: "w" }, { now: at(0), limits: lim });
    check("nothing is leased out of a stopped scope", held.body.item === null, JSON.stringify(held.body));
    sqlite.query("update stops set lifted_at = 'later' where id = 's1'").run();
    check("a lifted stop leases again", Q.lease(sqlite, { owner: "w" }, { now: at(1), limits: lim }).body.item !== null);
  });

  await leg("tokens", async () => {
    const dir = join(T, "app"); mkdirSync(dir, { recursive: true });
    const file = join(dir, "control.db"), OWN = "runtime-hub-owner";
    const app = createApp({ dbPath: file, repoDir: dir, answerDir: join(dir, "a"), loopbackOnly: false, token: OWN, tenancy: true, queue: true, startWatchMs: 0 });
    const { sqlite } = openDb(file);
    const call = async (method: string, path: string, tok: string, body: unknown = {}) => { const r = await app.app.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) })); return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> }; };
    add(sqlite, "e");
    const l = Q.lease(sqlite, { owner: "w", lease_seconds: 600 }, { now: new Date(), limits: lim });
    const id = l.body.item.id as string, run = ten.mintRunToken(OWN, id, new Date(Date.now() + 3600_000))!;
    const live = await call("POST", "/v1/ingest", run, {});
    check("a run token of a leased item is not refused as a login", live.status !== 401, String(live.status));
    Q.cancel(sqlite, id, {});
    const gone = await call("POST", "/v1/ingest", run, {});
    check("a cancelled item's run token gets 401", gone.status === 401, String(gone.status));
    ten.createOrg(app.db, { id: "acme" }); ten.createUser(app.db, { id: "mem" }); ten.createUser(app.db, { id: "op" });
    ten.setMembership(app.db, { orgId: "acme", userId: "mem", role: "member" }); ten.setMembership(app.db, { orgId: "acme", userId: "op", role: "operator" });
    const mem = ten.createToken(app.db, { orgId: "acme", name: "mem", userId: "mem" }).token as string, op = ten.createToken(app.db, { orgId: "acme", name: "op", userId: "op" }).token as string;
    const no = await call("POST", "/v1/stop", mem, { scope: "org" });
    check("a scoped token without fleet:stop is refused on POST /v1/stop", no.status === 403 && no.json.code === "scope_missing", `${no.status} ${JSON.stringify(no.json)}`);
    const yes = await call("POST", "/v1/stop", op, { scope: "org" });
    check("an operator passes the scope check on POST /v1/stop", yes.json.code !== "scope_missing" && yes.status !== 401, `${yes.status} ${JSON.stringify(yes.json)}`);
    app.close();
  });
} finally {
  rmSync(T, { recursive: true, force: true });
}
process.exit(bads ? 1 : 0);
