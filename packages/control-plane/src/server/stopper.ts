// One stop for every runner (13.4.0 contract section 6). New file: no module owned a Hub-wide stop. Works on the bun:sqlite handle with raw SQL, so it
// is the same on SQLite and Postgres. The order inside stopNow is fixed: the row first (nothing new starts), gates, logins, boxes, then what was
// reached and one audit row. A failure to reach something is a line in not_reached; the row and the cancelled items stand. Nothing here lifts a stop
// by itself: only liftStop, called by a person's request.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { recordAction } from "./audit.ts";
import { cancel, setQueueSettings, queueSettings } from "./routes/queue.ts";
import type { BoxDriver, } from "../../../../loki-ts/src/runner/box/types.ts";
import type { BoxLabels } from "../../../../loki-ts/src/runner/box/labels.ts";
import { stopBoxes } from "../../../../loki-ts/src/runner/box/sweep.ts";

export type StopKind = "run" | "goal" | "org" | "all";
export interface StopReach { gates: number; boxes: number; items: number; not_reached: string[]; still_alive: string[] }
export interface StopView { id: string; kind: StopKind; target: string; org_id: string | null; reason: string | null; by: string; at: string; lifted_at: string | null; lifted_by: string | null; reached: StopReach }
export type StopDriver = Pick<BoxDriver, "list" | "stop" | "delete">;

export const NO_DRIVER = "boxes: this Hub has no box driver; each box ends at its own end time";
export const STILL_ALIVE = ["a GitHub App installation token lives up to one hour after it was made", "a static model key lives until a person changes it"] as const;
const KINDS: readonly string[] = ["run", "goal", "org", "all"];

interface Row { id: string; kind: string; target: string; org_id: string | null; reason: string | null; stopped_by: string; stopped_at: string; reached: string | null; lifted_at: string | null; lifted_by: string | null }
interface Stored extends StopReach { halt_set?: boolean }

const parseReach = (s: string | null): Stored => {
  try {
    const v = JSON.parse(s ?? "") as Partial<Stored>;
    return { gates: Number(v.gates) || 0, boxes: Number(v.boxes) || 0, items: Number(v.items) || 0, not_reached: Array.isArray(v.not_reached) ? v.not_reached.map(String) : [], still_alive: Array.isArray(v.still_alive) ? v.still_alive.map(String) : [...STILL_ALIVE], ...(v.halt_set ? { halt_set: true } : {}) };
  } catch { return { gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [...STILL_ALIVE] }; }
};
const viewOf = (r: Row): StopView => {
  const { halt_set: _h, ...reached } = parseReach(r.reached);
  return { id: r.id, kind: r.kind as StopKind, target: r.target, org_id: r.org_id, reason: r.reason, by: r.stopped_by, at: r.stopped_at, lifted_at: r.lifted_at, lifted_by: r.lifted_by, reached };
};
const like = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** The open queue items inside one scope. A run's items are those its runs row says it started and a run: ref naming it; a goal's are its open part items. */
function itemsIn(sqlite: Database, o: { kind: StopKind; target: string; org: string | null }): string[] {
  const open = "state in ('queued', 'leased')";
  let rows: { id: string }[];
  if (o.kind === "all") rows = sqlite.query(`select id from queue_items where ${open}`).all() as { id: string }[];
  else if (o.kind === "org") rows = sqlite.query(`select id from queue_items where ${open} and org_id = ?`).all(o.target) as { id: string }[];
  else if (o.kind === "goal") rows = sqlite.query(`select id from queue_items where ${open} and ref like ? escape '\\'`).all(`part:${like(o.target)}:%`) as { id: string }[];
  else rows = sqlite.query(`select id from queue_items where ${open} and (ref = ? or id in (select substr(started_by, 7) from runs where run_id = ? and started_by like 'queue:%'))`).all(`run:${o.target}`, o.target) as { id: string }[];
  return rows.map((r) => r.id);
}

const labelsFor = (kind: StopKind, target: string): Partial<BoxLabels> => (kind === "run" ? { run: target } : kind === "org" ? { org: target } : {});

/** Writes the stop and then reaches what it can. Never throws for a thing it could not reach. */
export async function stopNow(sqlite: Database, o: { kind: StopKind; target: string; org: string | null; reason: string | null; by: string; driver: StopDriver | null; now?: Date }): Promise<StopView> {
  if (!KINDS.includes(o.kind)) throw new Error(`stop kind must be one of ${KINDS.join(", ")}`);
  const at = (o.now ?? new Date()).toISOString();
  const id = `stp_${randomBytes(8).toString("hex")}`;
  const target = o.kind === "all" ? "*" : o.target;
  const reach: Stored = { gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [...STILL_ALIVE] };
  // (1) the row, so nothing new starts
  sqlite.query("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, ?, ?, ?, ?, ?, ?, ?, null, null)")
    .run(id, o.kind, target, o.org, o.reason, o.by, at, JSON.stringify(reach));
  // (2) gates: a box with no gate has no way out, so they go first
  const labels = labelsFor(o.kind, target);
  if (o.driver) {
    try {
      const g = await stopBoxes(o.driver, { ...labels, role: "gate" });
      reach.gates = g.gates;
      for (const f of g.failed) reach.not_reached.push(`gate: ${f}`);
    } catch (e) { reach.not_reached.push(`gates: ${msg(e)}`); }
  }
  // (3) logins: every open item in scope is cancelled, which ends its run token; the worker's next heartbeat is refused
  try {
    if (o.kind === "all") {
      const was = queueSettings(sqlite).halted;
      setQueueSettings(sqlite, { halt: true, reason: (o.reason ?? "stopped for every runner").slice(0, 500) }, { now: o.now });
      if (!was) reach.halt_set = true;
    }
    for (const item of itemsIn(sqlite, { kind: o.kind, target, org: o.org })) {
      try {
        const r = cancel(sqlite, item, { now: o.now, stop: { by: o.by.replace(/[^\p{L}\p{N} ._:@+-]/gu, "").slice(0, 80) || "stop", from: "hub" } });
        if (r.status === 200) reach.items++;
        else if (r.status !== 409) reach.not_reached.push(`login: item ${item} answered ${r.status}`);
      } catch (e) { reach.not_reached.push(`login: item ${item}: ${msg(e)}`); }
    }
  } catch (e) { reach.not_reached.push(`logins: ${msg(e)}`); }
  // (4) boxes: stop, then delete, not waited
  if (!o.driver) reach.not_reached.push(NO_DRIVER);
  else {
    try {
      const b = await stopBoxes(o.driver, labels);
      reach.boxes = b.boxes;
      for (const f of b.failed) reach.not_reached.push(`box: ${f}`);
    } catch (e) { reach.not_reached.push(`boxes: ${msg(e)}`); }
  }
  // (5) what was reached, and one audit row
  sqlite.query("update stops set reached = ? where id = ?").run(JSON.stringify(reach), id);
  try {
    recordAction(sqlite, { ts: at, actor: o.by, kind: "stop.now", target: `${o.kind}:${target}`, result: reach.not_reached.length ? "partial" : "stopped", detail: JSON.stringify({ id, reason: o.reason, gates: reach.gates, boxes: reach.boxes, items: reach.items, not_reached: reach.not_reached.length }), org: o.org });
  } catch { /* an audit failure never undoes a stop */ }
  return viewOf(sqlite.query("select * from stops where id = ?").get(id) as Row);
}
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Stops in force, newest first; with org, those of that organisation and the Hub-wide ones. */
export function openStops(sqlite: Database, org?: string | null): StopView[] {
  const rows = (org
    ? sqlite.query("select * from stops where lifted_at is null and (kind = 'all' or org_id = ?) order by stopped_at desc").all(org)
    : sqlite.query("select * from stops where lifted_at is null order by stopped_at desc").all()) as Row[];
  return rows.map(viewOf);
}

/** Open stops first, then lifted ones, newest first within each, at most limit; with org, that organisation's and the Hub-wide ones. */
export function listStops(sqlite: Database, org: string | null, limit = 50): StopView[] {
  const where = org ? "where kind = 'all' or org_id = ?" : "";
  const rows = sqlite.query(`select * from stops ${where} order by (lifted_at is null) desc, stopped_at desc limit ?`).all(...(org ? [org, limit] : [limit])) as Row[];
  return rows.map(viewOf);
}

/** The stop that covers an organisation or a run, or null. */
export function stoppedFor(sqlite: Database, q: { org?: string | null; run?: string }): StopView | null {
  const r = sqlite.query("select * from stops where lifted_at is null and (kind = 'all' or (kind = 'org' and target = ?) or (kind = 'run' and target = ?)) order by stopped_at desc limit 1")
    .get(q.org ?? "\u0000", q.run ?? "\u0000") as Row | null;
  return r ? viewOf(r) : null;
}

/** Lifts one stop: writes lifted_at and lifted_by, clears the halt that stop set (when no other stop of all stays), and audits. Null when unknown or already lifted. */
export function liftStop(sqlite: Database, id: string, by: string, now: Date = new Date()): StopView | null {
  const at = now.toISOString();
  const r = sqlite.query("select * from stops where id = ?").get(id) as Row | null;
  if (!r || r.lifted_at) return null;
  sqlite.query("update stops set lifted_at = ?, lifted_by = ? where id = ? and lifted_at is null").run(at, by, id);
  if (r.kind === "all" && parseReach(r.reached).halt_set && !sqlite.query("select 1 x from stops where kind = 'all' and lifted_at is null").get() && queueSettings(sqlite).halted) {
    setQueueSettings(sqlite, { halt: false }, { now });
  }
  try { recordAction(sqlite, { ts: at, actor: by, kind: "stop.lift", target: id, result: "lifted", detail: JSON.stringify({ kind: r.kind, target: r.target }), org: r.org_id }); } catch { /* the lift stands */ }
  return viewOf(sqlite.query("select * from stops where id = ?").get(id) as Row);
}
