// One stop for every runner (13.4.0 contract section 6). New file: no module owned a Hub-wide stop. Works on the bun:sqlite handle with raw SQL, so it
// is the same on SQLite and Postgres. The order inside stopNow is fixed: the row first (nothing new starts), gates, logins, boxes, then what was
// reached and one audit row. A failure to reach something is a line in not_reached; the row and the cancelled items stand. Nothing here lifts a stop
// by itself: only liftStop, called by a person's request.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { PgDatabase } from "../db/pg.ts";
import { recordAction } from "./audit.ts";
import { cancel, setQueueSettings, queueSettings } from "./routes/queue.ts";
import type { BoxDriver } from "../../../../loki-ts/src/runner/box/types.ts";
import { BOX_LABEL, type BoxLabels } from "../../../../loki-ts/src/runner/box/labels.ts";
import { stopBoxes } from "../../../../loki-ts/src/runner/box/sweep.ts";

export type StopKind = "run" | "goal" | "org" | "all";
export interface StopReach { gates: number; boxes: number; items: number; not_reached: string[]; still_alive: string[] }
export interface StopView { id: string; kind: StopKind; target: string; org_id: string | null; reason: string | null; by: string; at: string; lifted_at: string | null; lifted_by: string | null; reached: StopReach }
export type StopDriver = Pick<BoxDriver, "list" | "stop" | "delete">;

export const NO_DRIVER = "boxes: this Hub has no box driver; each box ends at its own end time";
export const STILL_ALIVE = ["a GitHub App installation token lives up to one hour after it was made", "a static model key lives until a person changes it"] as const;
const KINDS: readonly string[] = ["run", "goal", "org", "all"];

interface Row { id: string; kind: string; target: string; org_id: string | null; reason: string | null; stopped_by: string; stopped_at: string; reached: string | null; lifted_at: string | null; lifted_by: string | null }
interface Stored extends StopReach { halt_set?: boolean; claim?: Claim }

const parseReach = (s: string | null): Stored => {
  try {
    const v = JSON.parse(s ?? "") as Partial<Stored>;
    return { ...(v.claim ? { claim: v.claim } : {}), gates: Number(v.gates) || 0, boxes: Number(v.boxes) || 0, items: Number(v.items) || 0, not_reached: Array.isArray(v.not_reached) ? v.not_reached.map(String) : [], still_alive: Array.isArray(v.still_alive) ? v.still_alive.map(String) : [...STILL_ALIVE], ...(v.halt_set ? { halt_set: true } : {}) };
  } catch { return { gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [...STILL_ALIVE] }; }
};
const viewOf = (r: Row, org?: string | null): StopView => {
  const { halt_set: _h, claim: _c, ...reached } = parseReach(r.reached);
  // A global stop is visible to every organisation. Its diagnostics may name another tenant's repositories.
  if (org && r.kind === "all" && reached.not_reached.length)
    reached.not_reached = ["Some cancellations remain unconfirmed. Ask the Hub owner to check the stop."];
  return { id: r.id, kind: r.kind as StopKind, target: r.target, org_id: r.org_id, reason: r.reason, by: r.stopped_by, at: r.stopped_at, lifted_at: r.lifted_at, lifted_by: r.lifted_by, reached };
};
const like = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** The open queue items inside one scope. A run's items are those its runs row says it started, a run: ref naming it and the check of its app; a goal's are its open part items.
 *  ended: the finished and cancelled ones too, to find the runs they started. */
function itemsIn(sqlite: Database, o: { kind: StopKind; target: string; within: string | null; ended?: boolean }): string[] {
  const open = o.ended ? "1 = 1" : "state in ('queued', 'leased')", held = o.within !== null ? " and org_id = ?" : "", mine = o.within !== null ? [o.within] : [];
  let rows: { id: string }[];
  if (o.kind === "all") rows = sqlite.query(`select id from queue_items where ${open}`).all() as { id: string }[];
  else if (o.kind === "org") rows = sqlite.query(`select id from queue_items where ${open} and org_id = ?`).all(o.target) as { id: string }[];
  else if (o.kind === "goal") rows = sqlite.query(`select id from queue_items where ${open} and ref like ? escape '\\'${held}`).all(`part:${like(o.target)}:%`, ...mine) as { id: string }[];
  else rows = sqlite.query(`select id from queue_items where ${open} and (ref = ? or (kind = 'proof' and json_extract(request, '$.run') = ?) or id in (select substr(started_by, 7) from runs where run_id = ? and started_by like 'queue:%'))${held}`).all(`run:${o.target}`, o.target, o.target, ...mine) as { id: string }[];
  return rows.map((r) => r.id);
}

/** The runs those items started. A box carries its run always and its organisation only when a Hub gave it one, so a goal's and an organisation's boxes are found by run too. */
const runsOf = (sqlite: Database, items: readonly string[]): string[] => [...new Set(items.flatMap((id) => (sqlite.query("select run_id r from runs where started_by = ?").all(`queue:${id}`) as { r: string }[]).map((x) => x.r)))];
/** The label sets that together name the scope's boxes. Empty only for a goal with no started run: a goal has no label of its own, and {} would name every box. */
const scopesFor = (kind: StopKind, target: string, runs: readonly string[]): Partial<BoxLabels>[] =>
  kind === "all" ? [{}] : kind === "run" ? [{ run: target }] : [...(kind === "org" ? [{ org: target }] : []), ...runs.map((run) => ({ run }))];

// Every Hub sharing this store must see the same in-flight cancellation. Only hold a
// writer transaction for a state change, never while waiting for a driver or the host.
const CLAIM_MS = 120_000;
type Claim = { owner: string; until: number };
export class StopConflict extends Error {
  constructor(readonly code: "stop_busy" | "stale_stop") {
    super(code === "stop_busy" ? "Cancellation is still running. Refresh to check its status." : "The stop changed. Refresh before making another request.");
  }
}
const clock = (db: Database): number => db instanceof PgDatabase
  ? Number((db.query("select cast(extract(epoch from clock_timestamp()) * 1000 as bigint) as ms").get() as { ms: number }).ms)
  : Date.now(); // SQLite connections share the machine clock.
const activeClaim = (db: Database, r: Stored): boolean => !!r.claim && r.claim.until > clock(db);
const stateOf = (db: Database, id: string): Stored => {
  const row = db.query("select reached from stops where id = ? and lifted_at is null").get(id) as { reached: string | null } | null;
  if (!row) throw new StopConflict("stale_stop");
  return parseReach(row.reached);
};
const save = (db: Database, id: string, reach: Stored) =>
  db.query("update stops set reached = ? where id = ? and lifted_at is null").run(JSON.stringify(reach), id);

type Guard = { check: () => void; write: (reach: Stored) => void };
export async function duringStop<T>(db: Database, id: string, work: (guard: Guard) => Promise<T>, begin?: () => void): Promise<T> {
  const owner = randomBytes(16).toString("hex");
  const renew = (reach: Stored) => save(db, id, { ...reach, claim: { owner, until: clock(db) + CLAIM_MS } });
  db.transaction(() => {
    begin?.();
    const reach = stateOf(db, id);
    if (activeClaim(db, reach)) throw new StopConflict("stop_busy");
    renew(begin ? pending(reach) : reach);
  }).immediate();

  const held = (): Stored => {
    const reach = stateOf(db, id);
    if (reach.claim?.owner !== owner || !activeClaim(db, reach)) throw new StopConflict("stale_stop");
    return reach;
  };
  const heartbeat = db.transaction(() => renew(held()));
  const timer = setInterval(() => {
    try { heartbeat.immediate(); }
    catch { /* A temporary outage can recover. held() never renews an expired claim. */ }
  }, CLAIM_MS / 4);
  try {
    return await work({
      check: () => { held(); },
      write: reach => db.transaction(() => { held(); renew(reach); }).immediate(),
    });
  } finally {
    clearInterval(timer);
    db.transaction(() => {
      const reach = held();
      delete reach.claim;
      save(db, id, reach);
    }).immediate();
  }
}

/** Writes the stop and then reaches what it can. Never throws for a thing it could not reach. org: the organisation this stop is held to, or null for the
 *  Hub's owner: only its items are cancelled, and a run id another organisation also has reaches no box (a box is found by its run id alone).
 *  again: the id of the open stop this is a second press of. No second row; what the first press did not reach (a Hub that ended halfway) is reached now. */
interface StopRequest { kind: StopKind; target: string; org: string | null; reason: string | null; by: string; driver: StopDriver | null; now?: Date; again?: string; finish?: (check: () => void) => Promise<string[]> }
export function stopNow(sqlite: Database, o: StopRequest): Promise<StopView> {
  const id = o.again ?? `stp_${randomBytes(8).toString("hex")}`;
  const target = o.kind === "all" ? "*" : o.target;
  const at = (o.now ?? new Date()).toISOString();
  const begin = () => {
    if (!KINDS.includes(o.kind)) throw new Error("Invalid stop kind.");
    const open = openStopOf(sqlite, o.kind, target, o.org);
    if (o.again) {
      if (open?.id !== id) throw new StopConflict("stale_stop");
    } else {
      if (open) throw new StopConflict("stop_busy");
      sqlite.query("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, ?, ?, ?, ?, ?, ?, ?, null, null)")
        .run(id, o.kind, target, o.org, o.reason, o.by, at, null);
    }
  };
  return duringStop(sqlite, id, guard => applyStop(sqlite, o, id, target, at, guard), begin);
}
const pending = (reach: Stored): Stored => ({
  ...reach, not_reached: [...new Set([...reach.not_reached, "Cancellation is unconfirmed. Check active work and retry the stop."])],
});

async function applyStop(sqlite: Database, o: StopRequest, id: string, target: string, at: string, guard: Guard): Promise<StopView> {
  const { claim: _claim, ...reach } = stateOf(sqlite, id);
  reach.not_reached = [];
  reach.still_alive = [...STILL_ALIVE];
  const savePending = () => guard.write(pending(reach));
  const within = o.kind === "org" ? target : o.org;
  const shared = (run: string): boolean => within !== null && !!sqlite.query("select 1 x from runs where run_id = ? and (org_id is null or org_id <> ?) limit 1").get(run, within);
  // Labels may outlive the assignment of a project. Recheck before stop and again before delete.
  const listed = new Map<string, { org?: string; run?: string }>();
  const checkBox = (id: string) => {
    guard.check();
    if (within === null) return;
    const box = listed.get(id);
    if (!box || (box.org && box.org !== within) || (box.run && shared(box.run)))
      throw new Error("The Hub cannot confirm that this box still belongs to the stopped organisation.");
  };
  const original = o.driver;
  const driver: StopDriver | null = original && {
    list: async (kind, labels) => {
      guard.check();
      const boxes = await original.list(kind, labels);
      if (within !== null) for (const b of boxes)
        listed.set(b.id, { org: b.labels[BOX_LABEL.org], run: b.labels[BOX_LABEL.run] ?? labels.run });
      return boxes;
    },
    stop: id => { checkBox(id); return original.stop(id); },
    delete: id => { checkBox(id); return original.delete(id); },
  };
  // (2) gates: a box with no gate has no way out, so they go first
  let items: string[] = [], scopes: Partial<BoxLabels>[] = [];
  try {
    items = itemsIn(sqlite, { kind: o.kind, target, within });
    const parts = o.again && o.kind === "goal" ? itemsIn(sqlite, { kind: "goal", target, within, ended: true }) : items; // the first press may have cancelled an item and not reached its box
    scopes = scopesFor(o.kind, target, o.kind === "goal" || o.kind === "org" ? runsOf(sqlite, parts) : []).filter((l) => {
      if (l.run === undefined || !shared(l.run)) return true;
      reach.not_reached.push(`boxes of run ${l.run}: another organisation has a run of this id, so the boxes cannot be stopped by run ID alone`);
      return false;
    });
  } catch (e) { reach.not_reached.push(`scope: ${msg(e)}`); }
  if (driver) for (const l of scopes) {
    guard.check();
    try {
      const g = await stopBoxes(driver, { ...l, role: "gate" });
      reach.gates += g.gates;
      for (const f of g.failed) reach.not_reached.push(`gate: ${f}`);
    } catch (e) { reach.not_reached.push(`gates: ${msg(e)}`); }
  }
  guard.check();
  // (3) logins: every open item in scope is cancelled, which ends its run token; the worker's next heartbeat is refused
  try {
    if (o.kind === "all") {
      sqlite.transaction(() => {
        guard.check();
        const was = queueSettings(sqlite).halted;
        const set = setQueueSettings(sqlite, { halt: true, reason: (o.reason ?? "stopped for every runner").slice(0, 500) }, { now: o.now });
        if (set.status !== 200) throw new Error("The queue halt was not confirmed.");
        if (!was) reach.halt_set = true;
        savePending();
      }).immediate();
    }
    for (const item of new Set([...items, ...itemsIn(sqlite, { kind: o.kind, target, within })])) { // read again: what was queued while the gates were being stopped
      try {
        const r = sqlite.transaction(() => {
          guard.check();
          // A project can move to another organisation while a gate is stopping.
          if (within !== null && !sqlite.query("select 1 from queue_items where id = ? and org_id = ?").get(item, within)) return null;
          return cancel(sqlite, item, { now: o.now, stop: { by: o.by.replace(/[^\p{L}\p{N} ._:@+-]/gu, "").slice(0, 80) || "stop", from: "hub" } });
        }).immediate();
        if (!r) continue;
        if (r.status === 200) reach.items++;
        else if (r.status !== 409) reach.not_reached.push(`login: item ${item} answered ${r.status}`);
      } catch (e) { reach.not_reached.push(`login: item ${item}: ${msg(e)}`); }
    }
  } catch (e) { reach.not_reached.push(`logins: ${msg(e)}`); }
  // (4) boxes: stop, then delete, not waited
  if (!driver) reach.not_reached.push(NO_DRIVER);
  else for (const l of scopes) {
    guard.check();
    try {
      const b = await stopBoxes(driver, l);
      reach.boxes += b.boxes;
      for (const f of b.failed) reach.not_reached.push(`box: ${f}`);
    } catch (e) { reach.not_reached.push(`boxes: ${msg(e)}`); }
  }
  guard.check();
  // Preserve the halt owner and an honest result across a restart while cancellation is in flight.
  if (o.finish) {
    savePending();
    try { reach.not_reached.push(...await o.finish(guard.check)); }
    catch { reach.not_reached.push("Some cancellations could not be confirmed. Retry the stop."); }
  }
  // (5) what was reached, and one audit row
  guard.write(reach);
  try {
    recordAction(sqlite, { ts: at, actor: o.by, kind: "stop.now", target: `${o.kind}:${target}`, result: reach.not_reached.length ? "partial" : "stopped", detail: JSON.stringify({ id, reason: o.reason, gates: reach.gates, boxes: reach.boxes, items: reach.items, not_reached: reach.not_reached.length }), org: o.org });
  } catch { /* an audit failure never undoes a stop */ }
  return viewOf(sqlite.query("select * from stops where id = ?").get(id) as Row);
}
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Stops in force, newest first; with org, those of that organisation and the Hub-wide ones. */
export function openStops(sqlite: Database, org?: string | null): StopView[] {
  const rows = (org !== undefined && org !== null
    ? sqlite.query("select * from stops where lifted_at is null and (kind = 'all' or org_id = ?) order by stopped_at desc").all(org)
    : sqlite.query("select * from stops where lifted_at is null order by stopped_at desc").all()) as Row[];
  return rows.map(row => viewOf(row, org));
}

/** Open stops first, then lifted ones, newest first within each, at most limit; with org, that organisation's and the Hub-wide ones. */
export function listStops(sqlite: Database, org: string | null, limit = 50): StopView[] {
  const where = org !== null ? "where kind = 'all' or org_id = ?" : "";
  const rows = sqlite.query(`select * from stops ${where} order by (lifted_at is null) desc, stopped_at desc limit ?`).all(...(org !== null ? [org, limit] : [limit])) as Row[];
  return rows.map(row => viewOf(row, org));
}

/** The open stop with this kind, target and organisation, or null: asked before a second row is written. */
export function openStopOf(sqlite: Database, kind: StopKind, target: string, org: string | null): StopView | null {
  const r = sqlite.query("select * from stops where lifted_at is null and kind = ? and target = ? and org_id is ? order by stopped_at desc limit 1").get(kind, kind === "all" ? "*" : target, org) as Row | null;
  return r ? viewOf(r, org) : null;
}

/** The stop that covers an organisation, a run or a goal, or null. A run is covered by a stop of the goal it is a part of. A goal's id comes from its words, so
 *  two organisations may have one of the same id: a goal stop with an organisation covers only that one. */
export function stoppedFor(sqlite: Database, q: { org?: string | null; run?: string; goal?: string }): StopView | null {
  const org = q.org ?? null, run = q.run ?? null; // a name not given is null: no comparison with it is true, in both stores (PostgreSQL takes no zero byte in a text)
  const r = sqlite.query("select * from stops where lifted_at is null and (kind = 'all' or (kind = 'org' and target = ?) or (kind = 'run' and target = ? and (org_id is null or org_id = ?)) or (kind = 'goal' and (org_id is null or org_id = ?) and (target = ? or target in (select goal_id from runs where run_id = ? and (runs.org_id = ? or stops.org_id is null))))) order by stopped_at desc limit 1")
    .get(org, run, org, org, q.goal ?? null, run, org) as Row | null;
  return r ? viewOf(r, org) : null;
}

/** Lifts one stop: writes lifted_at and lifted_by, clears the halt that stop set (when no other stop of all stays), and audits. Null when unknown or already lifted. */
export function liftStop(sqlite: Database, id: string, by: string, now: Date = new Date()): StopView | null {
  return sqlite.transaction(() => {
    const at = now.toISOString();
    const r = sqlite.query("select * from stops where id = ?").get(id) as Row | null;
    if (!r || r.lifted_at) return null;
    const reached = parseReach(r.reached);
    if (activeClaim(sqlite, reached)) throw new StopConflict("stop_busy");
    delete reached.claim;
    sqlite.query("update stops set lifted_at = ?, lifted_by = ?, reached = ? where id = ? and lifted_at is null").run(at, by, JSON.stringify(reached), id);
    if (r.kind === "all" && reached.halt_set && !sqlite.query("select 1 x from stops where kind = 'all' and lifted_at is null").get() && queueSettings(sqlite).halted) {
      setQueueSettings(sqlite, { halt: false }, { now });
    }
    try { recordAction(sqlite, { ts: at, actor: by, kind: "stop.lift", target: id, result: "lifted", detail: JSON.stringify({ kind: r.kind, target: r.target }), org: r.org_id }); } catch { /* the lift stands */ }
    return viewOf(sqlite.query("select * from stops where id = ?").get(id) as Row);
  }).immediate();
}
