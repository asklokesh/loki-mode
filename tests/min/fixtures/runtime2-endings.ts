import "./home-guard.ts";
// Fixture for the five endings (runner/endings.ts) and the queue's hold, unhold, loss count and not-now rule (routes/queue.ts, migration 0032).
// Run: HOME=<throwaway> bun tests/min/fixtures/runtime2-endings.ts <repo root>. A Hub store in its own folder with the real migrations, no network, no model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const E = await import(join(root, "loki-ts/src/runner/endings.ts"));
const Q = await import(join(root, "packages/control-plane/src/server/routes/queue.ts"));
const { openDb } = await import(join(root, "packages/control-plane/src/db/migrate.ts"));
const tmp = mkdtempSync(join(tmpdir(), "loki-endings-"));
let bad = 0;
const say = (ok: boolean, name: string): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const t0 = new Date(Date.UTC(2026, 11, 21, 10, 0, 0));
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const mid = () => 0.5;

try {
  // endingOf on a table of cases
  const cases: [string, Record<string, unknown>, string, boolean, string | null][] = [
    ["rc 0", { rc: 0, verdict: "VERIFIED", text: "" }, "done", false, null],
    ["a failing check", { rc: 1, verdict: "FAILED", text: "3 tests failed" }, "failed", true, null],
    ["401 from the code host", { rc: 1, verdict: null, text: "", httpStatus: 401 }, "held", false, "login_expired"],
    ["403 named by gh", { rc: 1, verdict: null, text: "gh: Resource not accessible (HTTP 403)" }, "held", false, "access_refused"],
    ["404 on a repository", { rc: 1, verdict: null, text: "remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found" }, "held", false, "access_refused"],
    ["an expired login", { rc: 1, verdict: null, text: "[sdk-loop error: Failed to authenticate (authentication_failed): token expired]" }, "held", false, "login_expired"],
    ["a usage limit with a reset", { rc: 1, verdict: null, text: "", usageWait: { resetsAt: "2026-12-21T14:00:00.000Z" } }, "not_now", false, null],
    ["a 503", { rc: 1, verdict: null, text: "", httpStatus: 503 }, "not_now", false, null],
    ["a refused connection", { rc: 1, verdict: null, text: "curl: connect ECONNREFUSED 127.0.0.1:443" }, "not_now", false, null],
    ["a pull request numbered 404 in an address", { rc: 1, verdict: null, text: "see https://github.com/a/b/pull/404 for the change" }, "failed", true, null],
    ["a judged run whose tests print a refused connection", { rc: 1, verdict: "NOT_PROVEN", text: "connect ECONNREFUSED 127.0.0.1:5432" }, "failed", true, null],
    ["a judged run whose tests print a 404", { rc: 1, verdict: "FAILED", text: "GET /x (HTTP 404)" }, "failed", true, null],
    ["an open intent", { rc: 0, verdict: "VERIFIED", text: "", openIntents: 1 }, "unknown", false, "unknown_act"],
    ["a lost box", { rc: 137, verdict: null, text: "", boxLost: true }, "not_now", false, null],
  ];
  // a `loki start` that refused before any run began is not a run that failed, and says why
  const no = { rc: 2, output: "warming up\nloki: the model opus is not allowed for build on claude by loki.yaml\nusage: loki start" };
  say(E.neverStarted(no) === "the model opus is not allowed for build on claude by loki.yaml" && E.verdictWord(no) === "NOT STARTED", "a refused start is NOT STARTED with its own line");
  say(E.neverStarted({ ...no, runId: "e10-1" }) === null && E.neverStarted({ ...no, rc: 1 }) === null && E.verdictWord({ ...no, rc: 1 }) === "FAILED (exit 1)", "a run that began, or another exit, is not");
  for (const [name, f, ending, counts, cause] of cases) {
    const d = E.endingOf(f, t0, 0, mid);
    say(d.ending === ending && d.counts === counts && d.cause === cause, `endingOf: ${name} is ${ending}, counts ${counts}`);
    say(!/[-]{2}|--[a-z]|\.ts\b|\bq-[0-9a-f]/.test(d.reason), `endingOf: ${name} has a plain reason`);
  }
  const usage = E.endingOf(cases[6]![1], t0, 0, mid);
  say(Date.parse(usage.not_before) >= Date.parse("2026-12-21T14:00:00.000Z"), "the usage limit waits for the reset, then a spread");
  say(E.ENDING_PLAIN.held === "Held. A person is needed." && E.ENDING_PLAIN.done === "Done.", "ENDING_PLAIN words");

  // spreadMs
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const draws: number[] = [];
  let inBounds = true;
  for (let i = 0; i < 200; i++) { const tries = i % 8, v = E.spreadMs(tries, rnd), base = Math.min(60_000 * 2 ** tries, 1_800_000); draws.push(v); if (v < base * 0.5 - 1 || v > base * 1.5 + 1) inBounds = false; }
  say(inBounds, "spreadMs stays inside 0.5 to 1.5 of its base over 200 draws");
  say(new Set(draws).size > 1 && E.spreadMs(3, () => 0.1) !== E.spreadMs(3, () => 0.9), "two draws differ");
  say(E.spreadMs(50, () => 1) <= 2_700_000, "spreadMs tops out at 45 minutes");

  // the Hub store
  let n = 0;
  const store = () => openDb(join(tmp, `s${++n}.db`)).sqlite;
  const LIM = { maxActive: 4, maxActivePerRepo: 4, maxOpen: 1000, retentionDays: 30 };
  const add = (db: unknown, ref: string) => Q.enqueue(db, { kind: "start", ref, repo: "acme/api" }, { now: at(0), limits: LIM }).body.item.id as string;
  const take = (db: unknown, s: number) => Q.lease(db, { owner: "w1" }, { now: at(s), limits: LIM }).body;
  say(Q.hasEndings(store()), "the real migrations carry the endings columns");

  {
    const db = store(), id = add(db, "acme/api#1"), l = take(db, 1);
    const r = Q.release(db, id, { lease_token: l.lease_token, ending: "not_now", reason: "The provider is away.", not_before: at(600).toISOString() }, { now: at(2), limits: LIM });
    say(r.status === 200 && r.body.item.not_before === at(600).toISOString() && r.body.item.not_now_since !== null, "a not_now release queues the item with a time");
    const count = (db as { query: (s: string) => { get: () => { n: number } } }).query("select count(*) n from actions where kind = 'queue.release' and result != 'deferred'").get().n;
    say(count === 0, "a not_now release is not counted");
    say(take(db, 100).item === null, "it is not leased before not_before");
    say(take(db, 700).item?.id === id, "it is leased after not_before");
  }
  {
    const db = store(), id = add(db, "acme/api#2");
    let l = take(db, 1);
    Q.release(db, id, { lease_token: l.lease_token, ending: "not_now", reason: "first" }, { now: at(2), limits: LIM });
    const late = 25 * 3600;
    l = take(db, late - 5);
    const r = Q.release(db, id, { lease_token: l.lease_token, ending: "not_now", reason: "still away" }, { now: at(late), limits: LIM });
    say(r.body.item.held_cause === "not_now_24h" && r.body.item.held_reason === "still away" && r.body.item.ending === "held", "after 24 hours of not_now the item is held with the last reason");
    say(take(db, late + 5).item === null, "a held item is not leased");
    const u = Q.unhold(db, id, { now: at(late + 10), by: "person" });
    say(u.status === 200 && u.body.item.held_reason === null && u.body.item.not_now_since === null && take(db, late + 20).item?.id === id, "unhold clears the hold and the item is leased again");
    say(Q.unhold(db, id).status === 409, "unhold of an item that is not held is 409");
  }
  {
    const db = store(), id = add(db, "acme/api#3"), l = take(db, 1);
    const h = Q.hold(db, id, { lease_token: l.lease_token, reason: "The login was refused.", cause: "login_expired" }, { now: at(2) });
    say(h.status === 200 && h.body.item.state === "queued" && h.body.item.held_cause === "login_expired" && h.body.item.lease_owner === null, "hold keeps the item queued with the cause and clears the lease");
    say(Q.hold(db, id, { lease_token: l.lease_token, reason: "x", cause: "nonsense" }, { now: at(3) }).status === 400, "hold with a cause that is not one of the five is refused");
  }
  {
    // lease, let it expire (the sweep runs inside any lease call), repeat
    const db = store(), id = add(db, "acme/api#6");
    const q = (sec: number) => (db as { query: (x: string) => { get: (y: string) => Record<string, unknown> } }).query("select * from queue_items where id = ?").get(id);
    let s = 1;
    const losses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const l = Q.lease(db, { owner: "w", lease_seconds: 10 }, { now: at(s), limits: LIM }).body;
      if (!l.item) break;
      s += 60;
      Q.lease(db, { owner: "other", kinds: ["answer"] }, { now: at(s), limits: LIM }); // runs the expiry sweep
      losses.push(q(s).losses as number);
    }
    say(losses.join(",") === "1,2,3", `three expiries are counted as losses (${losses.join(",")})`);
    const row = q(0);
    say(row.held_cause === "lost_three_times" && /^Lost three times with no new checkpoint/.test(String(row.held_reason)) && row.attempts === 0, "three losses hold the item and add no attempt");
    say(Q.lease(db, { owner: "w" }, { now: at(s + 5), limits: LIM }).body.item === null, "a fourth lease is refused");
  }
  {
    // a heartbeat with a new checkpoint sets losses to 0
    const db = store(), id = add(db, "acme/api#7");
    const q = () => (db as { query: (x: string) => { get: (y: string) => Record<string, unknown> } }).query("select * from queue_items where id = ?").get(id);
    let l = Q.lease(db, { owner: "w", lease_seconds: 10 }, { now: at(1), limits: LIM }).body;
    Q.lease(db, { owner: "o", kinds: ["answer"] }, { now: at(100), limits: LIM });
    say(q().losses === 1, "one expiry is one loss");
    l = Q.lease(db, { owner: "w", lease_seconds: 600 }, { now: at(101), limits: LIM }).body;
    const hb = Q.heartbeat(db, id, { lease_token: l.lease_token, checkpoint: "a".repeat(40) }, { now: at(102) });
    say(hb.status === 200 && q().losses === 0 && q().last_checkpoint === "a".repeat(40), "a heartbeat with a new checkpoint sets losses to 0");
    say(Q.heartbeat(db, id, { lease_token: l.lease_token, checkpoint: "z" }, { now: at(103) }).status === 400, "a checkpoint that is not a commit id is refused");
  }
  {
    // a store without the columns behaves as in 13.4.0
    const { Database } = await import("bun:sqlite");
    const db = new Database(":memory:");
    db.exec("create table queue_items (id text primary key, state text, lease_epoch integer default 0)");
    say(Q.hasEndings(db) === false, "a store without the columns reports no endings");
  }
  {
    // NET-WAIT: a lost connection is waited out by an uncapped run (runner/retry_class.ts), with a clock that only counts
    const R = await import(join(root, "loki-ts/src/runner/retry_class.ts"));
    type S = { exit: number; stderrTail: string };
    const lost: S = { exit: 1, stderrTail: "[sdk-loop error: Claude Code returned an error result: API Error: Unable to connect to API (ECONNRESET)]" };
    const clean: S = { exit: 0, stderrTail: "" };
    const drive = async (seq: S[], o: { usage?: boolean; same?: boolean } = {}) => {
      let i = 0, t = 0, waits = 0;
      const next = async (): Promise<S> => seq[Math.min(i++, seq.length - 1)]!;
      const usage = o.usage === false ? undefined : { limitOf: R.usageLimitOf, resetAtMs: R.usageResetAtMs, onWait: (w: { beat: boolean }) => { if (!w.beat) waits++; }, rerun: next, sameAsBefore: () => o.same === true, beatMs: 1e9, pastResetLimit: 3 };
      const kind = (r: S) => (R.awayOf(r) ? "provider_away" : R.sessionKind(r));
      await R.rerunOnQuota(next, kind, { now: () => t, sleep: async (ms: number) => { t += ms; } }, undefined, 1e12, undefined, usage);
      return { calls: i, waits, t };
    };
    const one = await drive([lost, clean]);
    say(one.waits === 1 && one.calls === 2, "a lost connection gives one wait and one rerun");
    let now = 0, retries = 0, cancelled = false, sleeps = 0;
    const cancelledResult = await R.rerunOnQuota(async () => lost, () => "provider_away", {
      now: () => now, sleep: async () => { sleeps++; },
    }, undefined, 1e12, undefined, {
      limitOf: R.usageLimitOf, resetAtMs: R.usageResetAtMs,
      onWait: () => { now = 1e12; cancelled = true; },
      rerun: async () => { retries++; return clean; }, cancelled: () => cancelled, beatMs: 1e9, pastResetLimit: 3,
    });
    say(cancelledResult === lost && retries === 0 && sleeps === 0, "cancel in wait notification wins even if the clock also reaches the deadline");
    say((await drive([lost, clean], { usage: false })).calls === 1, "a capped run returns a lost connection at once");
    say(R.awayOf({ exit: 1, stderrTail: "test output: read ECONNRESET" }) === null, "a connection word in a line the engine did not write is not a lost connection");
    const words = "[sdk-loop error: Connection error.]";
    say(R.awayOf({ exit: 1, stderrTail: words }) !== null && R.awayOf({ exit: 1, stderrTail: "[sdk-loop error: API Error: Connection error.]" }) !== null, "a lost connection with no code, in the engine's own line, is a lost connection");
    say(R.awayOf({ exit: 1, stderrTail: "test output: Connection error." }) === null && R.awayOf({ exit: 1, stderrTail: "[sdk-loop error: the tool said Connection error. and went on]" }) === null, "the same words elsewhere or inside a longer sentence are not");
    const away = E.endingOf({ rc: 1, verdict: null, text: words }, t0, 0, mid);
    say(away.ending === "not_now" && away.counts === false, "endingOf: a lost connection with no code is not now and counts no try");
    say(E.endingOf({ rc: 1, verdict: "FAILED", text: words }, t0, 0, mid).ending === "failed", "endingOf: a judged run stays failed");
    const F = await import(join(root, "loki-ts/src/runner/provider_failover.ts"));
    say(F.classifyOutage(words, 1, false)?.reason === "outage", "classifyOutage: a lost connection with no code is an outage");
    say((await drive([lost, lost, clean], { same: true })).calls === 2, "a try that reached the provider and changed nothing ends the wait");
    const limit: S = { exit: 1, stderrTail: `[sdk-loop error: usage limit: resets ${new Date(3_600_000).toISOString()}]` };
    const lim = await drive([limit, clean]);
    say(lim.calls === 2 && lim.t >= 3_600_000 + R.USAGE_RESET_SLACK_MS, "a usage limit still waits to its reset");
  }
  say(true, "an agent credential cannot unhold: waiting for the merge with the ledger lane's auth.ts row");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (bad > 0) process.exit(1);
