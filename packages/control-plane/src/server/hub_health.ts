// The Hub's own health: one fact for each thing an operator looks after, for GET /v1/service and GET /v1/metrics. New file: routes/service.ts is the server's
// lifecycle and /ready one probe; no module says how the Hub as a whole is. Every read stands alone: what cannot be read is unknown, never ok and never 0.
// No fact names a repository, a person or an organisation.
import { statfsSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { diskCheckFromVolumes } from "../../../../loki-ts/src/commands/doctor.ts";
import { PgDatabase } from "../db/pg.ts";
import { backgroundFailures } from "./error_words.ts";
import { hubVersion } from "./repos.ts";
import { ttlCache, type RouteCtx } from "./routes/index.ts";
import { queueSettings } from "./routes/queue.ts";
import { listRunners, olderThan } from "./routes/runners.ts";

export interface HubFact { id: "store" | "disk" | "queue" | "workers" | "background" | "copy" | "version"; state: "ok" | "look" | "failing" | "unknown"; say: string; value: number | null; do: string | null }
export interface HubGauge { name: string; help: string; value: number | null }
export interface HubReading { facts: HubFact[]; gauges: HubGauge[] }

type Body = Omit<HubFact, "id">;
const GB = 1024 ** 3;
const START_WORKER = "Start a worker with: loki queue work";
const many = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const age = (seconds: number): string => (seconds < 7200 ? many(Math.floor(seconds / 60), "minute") : seconds < 172_800 ? many(Math.floor(seconds / 3600), "hour") : many(Math.floor(seconds / 86_400), "day"));
const fact = (state: HubFact["state"], say: string, value: number | null = null, act: string | null = null): Body => ({ state, say, value, do: act });
const num = (v: unknown): number => {
  const n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n)) throw new Error("not a number");
  return n;
};

export function hubReading(ctx: RouteCtx, now: Date = new Date()): HubReading {
  const sqlite = ctx.sqlite, pg = sqlite instanceof PgDatabase;
  const facts: HubFact[] = [], gauges: HubGauge[] = [];
  const read = (id: HubFact["id"], what: string, f: () => Body): void => {
    try { facts.push({ id, ...f() }); } catch { facts.push({ id, ...fact("unknown", `${what} could not be read.`) }); }
  };
  const gauge = (name: string, help: string, value: number | null): void => { gauges.push({ name: `loki_hub_${name}`, help, value }); };
  // A store that did not answer is not asked again: a lost Postgres session would reconnect and hold the event loop.
  const store = () => { if (!sqlite || up === 0) throw new Error("no store"); return sqlite; };

  let up: number | null = null;
  read("store", "The database", () => {
    if (!sqlite) return fact("unknown", "This Hub was not given its database here.");
    let ok = false;
    try { ok = sqlite instanceof PgDatabase ? sqlite.ready(!!ctx.queue) === true : (sqlite.query("select 1 from sources limit 1").get(), true); } catch { /* it does not answer; the error can hold a connection string */ }
    up = ok ? 1 : 0;
    return ok ? fact("ok", "The database answers.", 1) : fact("failing", "The database does not answer.", 0, "Check that the database is there and its disk has room, then restart the Hub.");
  });
  gauge("store_up", "1 when the database answers, else 0", up);

  let free: number | null = null;
  read("disk", "The free space", () => {
    if (pg) return fact("unknown", "The database is Postgres, so the free space of its disk is not read from here.");
    if (!sqlite) throw new Error("no store");
    const file = sqlite.filename; // the name alone: the disk is read even when the database does not answer
    if (!file || file === ":memory:") return fact("unknown", "The database is not a file, so there is no disk to read.");
    const s = statfsSync(dirname(file)), bytes = Number(s.bavail) * Number(s.bsize), gb = Math.round((bytes / GB) * 10) / 10;
    const { status } = diskCheckFromVolumes([{ name: "cwd", path: dirname(file), available_gb: gb }]);
    free = num(bytes);
    const say = `${gb} GB free on the disk of the database.`, act = "Free space on the disk that holds the database.";
    return status === "fail" ? fact("failing", say, free, act) : status === "warn" ? fact("look", say, free, act) : fact("ok", say, free);
  });
  gauge("disk_free_bytes", "Free bytes of the disk that holds the database file", free);

  let waiting: number | null = null, held: number | null = null, leased: number | null = null, oldest: number | null = null;
  read("queue", "The queue", () => {
    const r = store().query(`select
      sum(case when state = 'queued' and held_reason is null then 1 else 0 end) waiting,
      sum(case when state = 'queued' and held_reason is not null then 1 else 0 end) held,
      sum(case when state = 'leased' then 1 else 0 end) leased,
      sum(case when state = 'leased' and lease_expires_at <= ? then 1 else 0 end) lapsed,
      min(case when state = 'queued' and held_reason is null then created_at end) oldest from queue_items`).get(now.toISOString()) as { waiting: unknown; held: unknown; leased: unknown; lapsed: unknown; oldest: string | null };
    // a sum over no rows is null: the table was read and holds nothing
    const [w, h, l, lapsed] = [num(r.waiting ?? 0), num(r.held ?? 0), num(r.leased ?? 0), num(r.lapsed ?? 0)];
    [waiting, held, leased] = [w, h, l];
    const at = r.oldest === null || r.oldest === undefined ? Number.NaN : Date.parse(r.oldest);
    oldest = Number.isFinite(at) ? Math.max(0, Math.floor((now.getTime() - at) / 1000)) : null;
    const say = `${w} waiting, ${h} held, ${l} taken by a worker.${oldest === null ? "" : ` The oldest has waited ${age(oldest)}.`}${ctx.queue ? "" : " The queue of this Hub is off."}`;
    const stop = queueSettings(store());
    if (stop.halted) return fact("look", `The queue is stopped${stop.reason ? `: ${stop.reason.replace(/\.$/, "")}` : ""}. ${say}`, w, "Check why, then lift the stop to hand work out again.");
    // a lease is only swept when a worker calls, so one that ran out means its worker stopped
    if (lapsed) return fact("look", `${many(lapsed, "item")} taken by a worker that stopped: the lease ran out. ${say}`, w, START_WORKER);
    return h ? fact("look", say, w, "Open the queue and decide the held items.") : fact("ok", say, w);
  });
  gauge("queue_waiting", "Queue items waiting for a worker", waiting);
  gauge("queue_held", "Queue items held for a person", held);
  gauge("queue_leased", "Queue items a worker has taken", leased);
  gauge("queue_oldest_waiting_seconds", "Age of the oldest waiting queue item", oldest);

  let counts: { live: number; quiet: number; gone: number } | null = null;
  read("workers", "The workers", () => {
    const { runners, counts: c } = listRunners(store(), ctx.db, { now, filter: { include_gone: true } });
    counts = c;
    const say = `${c.live} live, ${c.quiet} quiet, ${c.gone} gone.`;
    const all = runners.filter((r) => r.kind === "queue"), queue = all.filter((r) => r.state === "live");
    const fine = (words: string): Body => {
      const hub = hubVersion(), old = queue.filter((r) => olderThan(r.version, hub)).length;
      return old ? fact("look", `${words} ${many(old, "live worker")} ${old === 1 ? "runs" : "run"} an older version than the Hub.`, c.live, "Update those machines and restart their workers.") : fact("ok", words, c.live);
    };
    if (queue.some((r) => r.waits !== "sign_in")) return fine(say);
    if (waiting === null) return fact("unknown", `${say} Whether work waits for a queue worker could not be read.`, c.live);
    if (waiting > 0 && queue.length) return fact("look", `${say} Work waits and the live queue worker waits for a sign-in.`, c.live, "Sign in on the worker's machine.");
    if (waiting > 0) return fact("look", `${say} Work waits and no queue worker is live.`, c.live, START_WORKER);
    if (queue.length || !ctx.queue) return fine(say);
    // a pod, container or CI worker that is gone while nothing waits was scaled down or finished its one item: nobody has to start it
    return all.some((r) => !["pod", "container", "ci"].includes(r.where ?? "")) ? fact("look", `${say} No queue worker is live.`, c.live, START_WORKER) : fine(`${say} ${all.length ? "No queue worker is live; none is needed while nothing waits." : "No queue worker has reported to this Hub."}`);
  });
  const c = counts as { live: number; quiet: number; gone: number } | null;
  gauge("workers_live", "Runners heard from just now", c?.live ?? null);
  gauge("workers_quiet", "Runners not heard from for a while", c?.quiet ?? null);
  gauge("workers_gone", "Runners counted as gone", c?.gone ?? null);

  let failures: number | null = null;
  read("background", "The background work", () => {
    const b = backgroundFailures(), n = num(b.count);
    failures = n;
    return n === 0 ? fact("ok", "No background work has failed since the Hub started.", 0)
      : fact("look", `${many(n, "failure")} of background work since the Hub started, the last while ${b.last?.where ?? "working"} at ${b.last?.at ?? "an unknown time"}.`, n, "Read the Hub's log. Start it with LOKI_DEBUG=1 to see the details.");
  });
  gauge("background_failures", "Failures of background work since the Hub started", failures);

  let copy: number | null = null;
  read("copy", "The copies of the database", () => {
    if (pg) return fact("unknown", "The database is Postgres, so its copies are made by the database and not known here.");
    const r = store().query("select file, at from backups order by at desc limit 1").get() as { file: string; at: string } | null;
    const failed = (store().query("select max(ts) at from actions where kind = 'backup.copy' and result = 'failed'").get() as { at: string | null } | null)?.at;
    const make = "Make a copy from Settings.";
    const made = r ? num(Date.parse(r.at)) : null;
    // only a full path can be looked for; an error other than "not there" leaves the fact unknown
    const lost = !!r && isAbsolute(r.file) && !statSync(r.file, { throwIfNoEntry: false });
    if (made !== null && !lost) copy = Math.max(0, Math.floor((now.getTime() - made) / 1000));
    if (failed && (made === null || num(Date.parse(failed)) > made)) return fact("look", `The last copy of the database failed at ${failed}.`, copy, make);
    if (made === null) return fact("look", "No copy of the database has been made from this Hub.", null, make);
    if (lost) return fact("look", "The file of the newest copy of the database is no longer where it was written.", null, make);
    return fact("ok", `The newest copy is ${age(copy!)} old.`, copy);
  });
  gauge("backup_age_seconds", "Age of the newest copy of the database made from the Hub", copy);

  let match: number | null = null;
  read("version", "The version", () => {
    const v = ctx.versions?.();
    if (!v || v.version === "unknown" || v.installed_version === "unknown") return fact("unknown", "The running or the installed version is not known.");
    match = v.version === v.installed_version ? 1 : 0;
    return match ? fact("ok", `Running ${v.version}, the installed version.`, 1) : fact("look", `Running ${v.version} while ${v.installed_version} is installed.`, 0, "Restart the Hub to run the installed version.");
  });
  gauge("version_match", "1 when the running version is the installed one, else 0", match);

  return { facts, gauges };
}

export const hubHealth = (ctx: RouteCtx, now: Date = new Date()): HubFact[] => hubReading(ctx, now).facts;

/** One reading a minute for each app, shared by both routes. */
const cached = new WeakMap<RouteCtx["app"], () => Promise<HubReading>>();
export function hubNow(ctx: RouteCtx): Promise<HubReading> {
  let get = cached.get(ctx.app);
  if (!get) {
    const cache = ttlCache<HubReading>();
    cached.set(ctx.app, (get = () => cache("hub", async () => hubReading(ctx))));
  }
  return get();
}
