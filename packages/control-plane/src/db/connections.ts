// The stored side of Settings, Connections: what each part last answered to Test, and who removed it. New file: no module owned these rows.
// The list of parts itself is the loki binary's (doctor --parts); only what the Hub itself saw is kept here.
import { eq } from "drizzle-orm";
import type { Db } from "./migrate.ts";
import { connections } from "./schema.ts";

export type StoredConnection = typeof connections.$inferSelect;

export function readConnections(db: Db): Map<string, StoredConnection> {
  return new Map(db.select().from(connections).all().map((r) => [r.id, r]));
}

/** Records one Test: answered or did not answer, the note the part gave, and when. */
export function recordAnswer(db: Db, id: string, answered: boolean | "not called", note: string, at: Date = new Date()): void {
  const t = at.toISOString();
  const row = { lastAnsweredAt: t, lastAnswer: answered === "not called" ? answered : answered ? "answered" : "did not answer", lastNote: note, updatedAt: t };
  db.insert(connections).values({ id, ...row }).onConflictDoUpdate({ target: connections.id, set: row }).run();
}

export function markRemoved(db: Db, id: string, by: string, at: Date = new Date()): void {
  const t = at.toISOString();
  db.insert(connections).values({ id, removedAt: t, removedBy: by, updatedAt: t }).onConflictDoUpdate({ target: connections.id, set: { removedAt: t, removedBy: by, updatedAt: t } }).run();
}

export function clearRemoved(db: Db, id: string, at: Date = new Date()): void {
  db.update(connections).set({ removedAt: null, removedBy: null, updatedAt: at.toISOString() }).where(eq(connections.id, id)).run();
}

// Where each person wants to be told, and what was delivered. Raw SQL on notice_choices and notice_record (migration 0035): no schema export is needed, and the
// organisation is in every where. An org of null is the owner of this Hub reading everything; a stored org of '' is a row from a Hub with no organisation.
export interface DeliveryRow { question_key: string; person: string; channel: string; outcome: "delivered" | "failed" | "unknown"; note: string | null; stand_in: boolean; at: string; source_id: string | null; run_id: string | null; trace_id: string | null }

/** The channels a person chose, in their order; null when they have chosen nothing yet. [] is "tell me nowhere". */
export function readChoice(db: Db, org: string, person: string): string[] | null {
  const r = db.$client.query("select channels from notice_choices where org_id = ? and person = ?").get(org, person) as { channels: string } | null;
  if (!r) return null;
  try { const j = JSON.parse(r.channels) as unknown; return Array.isArray(j) ? j.filter((x): x is string => typeof x === "string") : null; } catch { return null; }
}

/** Every person of the organisation who chose, as person to channels. */
export function choicesOf(db: Db, org: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of db.$client.query("select person, channels from notice_choices where org_id = ? order by person").all(org) as { person: string; channels: string }[]) {
    try { const j = JSON.parse(r.channels) as unknown; if (Array.isArray(j)) out.set(r.person, j.filter((x): x is string => typeof x === "string")); } catch { /* an unreadable row is no choice */ }
  }
  return out;
}

export function writeChoice(db: Db, org: string, person: string, channels: string[], at: Date = new Date()): void {
  db.$client.query("insert into notice_choices (org_id, person, channels, updated_at) values (?, ?, ?, ?) on conflict (org_id, person) do update set channels = excluded.channels, updated_at = excluded.updated_at")
    .run(org, person, JSON.stringify(channels), at.toISOString());
}

/** Keeps one try. One row per question, person and channel; a delivered row is never changed, any other is replaced by the newer try. */
export function recordDelivery(db: Db, org: string | null, d: Omit<DeliveryRow, "stand_in" | "trace_id"> & { stand_in: boolean; trace_id?: string | null }): void {
  db.$client.query(`insert into notice_record (org_id, question_key, person, channel, outcome, note, stand_in, at, source_id, run_id, trace_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (org_id, question_key, person, channel) do update set outcome = excluded.outcome, note = excluded.note, stand_in = excluded.stand_in, at = excluded.at where notice_record.outcome <> 'delivered'`)
    .run(org ?? "", d.question_key, d.person, d.channel, d.outcome, d.note, d.stand_in ? 1 : 0, d.at, d.source_id, d.run_id, d.trace_id ?? null);
}

/** The kept tries, newest first. org null reads every organisation (the owner); otherwise the organisation's rows only. */
export function deliveriesOf(db: Db, org: string | null, f: { question_key?: string; person?: string; limit?: number } = {}): DeliveryRow[] {
  const where = ["1 = 1"], args: (string | number)[] = [];
  if (org !== null) { where.push("org_id = ?"); args.push(org); }
  if (f.question_key !== undefined) { where.push("question_key = ?"); args.push(f.question_key); }
  if (f.person !== undefined) { where.push("person = ?"); args.push(f.person); }
  args.push(Math.max(1, Math.min(f.limit ?? 100, 500)));
  return (db.$client.query(`select question_key, person, channel, outcome, note, stand_in, at, source_id, run_id, trace_id from notice_record where ${where.join(" and ")} order by at desc, id desc limit ?`).all(...args) as (Omit<DeliveryRow, "stand_in"> & { stand_in: number })[])
    .map((r) => ({ ...r, stand_in: r.stand_in === 1 }));
}
