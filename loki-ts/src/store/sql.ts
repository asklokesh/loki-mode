// The Hub back end of the store contract, over the tables of drizzle/0031_runtime.sql. It uses only the surface the Hub's two stores share
// (query().get/all/run and transaction()), so the same code runs on SQLite and on Postgres. append is one transaction: the lease epoch and the highest
// sequence number are read and the event inserted together; a second writer of one (run, seq) meets the primary key and is wrong_seq.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { AppendResult, Lease, Store, StoreEvent } from "./types.ts";

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export function sqlStore(db: Database, o: { now?: () => Date } = {}): Store {
  const sqlite = db instanceof Database;
  const clockSql = sqlite
    ? "select strftime('%Y-%m-%dT%H:%M:%fZ', 'now') t"
    : `select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') t`;
  const now = (): string => (o.now ? o.now().toISOString() : (db.query(clockSql).get() as { t: string }).t);
  const expiry = (life: number): string => new Date(new Date(now()).getTime() + life * 1000).toISOString();
  const asEvent = (r: { run: string; seq: number; epoch: number; body: string; created_at: string }): StoreEvent => ({ run: r.run, seq: Number(r.seq), epoch: Number(r.epoch), body: r.body, at: r.created_at });

  return {
    async append(run, expectedSeq, epoch, body) {
      try {
        return db.transaction((): AppendResult => {
          const lease = db.query("select epoch from store_leases where run = ?").get(run) as { epoch: number } | null;
          if (!lease) return { ok: false, why: "no_lease" };
          const at = now();
          if (Number(epoch) !== Number(lease.epoch)) {
            db.query("insert into store_late (run, seq, epoch, body, created_at) values (?, ?, ?, ?, ?)").run(run, expectedSeq, epoch, body, at);
            return { ok: false, why: "stale_epoch" };
          }
          const top = db.query("select max(seq) m from store_events where run = ?").get(run) as { m: number | null };
          if (expectedSeq !== Number(top?.m ?? 0) + 1) return { ok: false, why: "wrong_seq" };
          db.query("insert into store_events (run, seq, epoch, body, created_at) values (?, ?, ?, ?, ?)").run(run, expectedSeq, epoch, body, at);
          return { ok: true, seq: expectedSeq };
        })();
      } catch {
        // a unique violation on (run, seq): another writer took this number between the read and the insert
        return { ok: false, why: "wrong_seq" };
      }
    },
    async read(run, from) {
      return (db.query("select run, seq, epoch, body, created_at from store_events where run = ? and seq >= ? order by seq").all(run, from) as never[]).map(asEvent);
    },
    lease: {
      async take(run, holder, lifeSeconds, org) {
        try {
          return db.transaction((): Lease | null => {
            const at = now();
            const cur = db.query("select holder, epoch, expires_at from store_leases where run = ?").get(run) as { holder: string | null; epoch: number; expires_at: string | null } | null;
            if (cur?.holder && cur.holder !== holder && cur.expires_at && cur.expires_at > at) return null;
            const token = randomBytes(24).toString("hex");
            const epoch = Number(cur?.epoch ?? 0) + 1;
            const expires = expiry(lifeSeconds);
            if (cur) db.query("update store_leases set holder = ?, token_sha256 = ?, epoch = ?, expires_at = ?, org_id = coalesce(?, org_id) where run = ?").run(holder, sha(token), epoch, expires, org ?? null, run);
            else db.query("insert into store_leases (run, org_id, holder, token_sha256, epoch, expires_at) values (?, ?, ?, ?, ?, ?)").run(run, org ?? null, holder, sha(token), epoch, expires);
            return { run, holder, token, epoch, expires_at: expires };
          })();
        } catch {
          return null; // two first takes of one run met at the primary key: one of them has it
        }
      },
      async renew(run, token, lifeSeconds) {
        return db.transaction((): Lease | null => {
          const cur = db.query("select holder, token_sha256, epoch from store_leases where run = ?").get(run) as { holder: string | null; token_sha256: string | null; epoch: number } | null;
          if (!cur?.holder || cur.token_sha256 !== sha(token)) return null;
          const expires = expiry(lifeSeconds);
          db.query("update store_leases set expires_at = ? where run = ?").run(expires, run);
          return { run, holder: cur.holder, token, epoch: Number(cur.epoch), expires_at: expires };
        })();
      },
      async release(run, token) {
        return db.transaction((): boolean => {
          const cur = db.query("select holder, token_sha256 from store_leases where run = ?").get(run) as { holder: string | null; token_sha256: string | null } | null;
          if (!cur?.holder || cur.token_sha256 !== sha(token)) return false;
          db.query("update store_leases set holder = null, token_sha256 = null, expires_at = ? where run = ?").run(now(), run);
          return true;
        })();
      },
    },
    async timer(run, name, at) {
      if (at === null) db.query("delete from store_timers where run = ? and name = ?").run(run, name);
      else db.query("insert into store_timers (run, name, due_at) values (?, ?, ?) on conflict (run, name) do update set due_at = excluded.due_at").run(run, name, at);
    },
    async due(at) {
      return (db.query("select run, name, due_at from store_timers where due_at <= ? order by due_at, run, name").all(at) as { run: string; name: string; due_at: string }[]).map((r) => ({ run: r.run, name: r.name, at: r.due_at }));
    },
    inbox: {
      async put(run, sender, body) {
        return db.transaction((): number => {
          db.query("insert into store_inbox (run, sender, body, created_at) values (?, ?, ?, ?)").run(run, sender, body, now());
          return Number((db.query("select max(id) m from store_inbox where run = ?").get(run) as { m: number }).m);
        })();
      },
      async take(run, after) {
        return (db.query("select id, sender, body, created_at from store_inbox where run = ? and id > ? order by id").all(run, after) as { id: number; sender: string; body: string; created_at: string }[])
          .map((r) => ({ id: Number(r.id), sender: r.sender, body: r.body, at: r.created_at }));
      },
    },
    async late(run) {
      return (db.query("select run, seq, epoch, body, created_at from store_late where run = ? order by id").all(run) as never[]).map(asEvent);
    },
    async now() { return now(); },
  };
}
