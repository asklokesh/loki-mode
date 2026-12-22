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
export function recordAnswer(db: Db, id: string, answered: boolean, note: string, at: Date = new Date()): void {
  const t = at.toISOString();
  const row = { lastAnsweredAt: t, lastAnswer: answered ? "answered" : "did not answer", lastNote: note, updatedAt: t };
  db.insert(connections).values({ id, ...row }).onConflictDoUpdate({ target: connections.id, set: row }).run();
}

export function markRemoved(db: Db, id: string, by: string, at: Date = new Date()): void {
  const t = at.toISOString();
  db.insert(connections).values({ id, removedAt: t, removedBy: by, updatedAt: t }).onConflictDoUpdate({ target: connections.id, set: { removedAt: t, removedBy: by, updatedAt: t } }).run();
}

export function clearRemoved(db: Db, id: string, at: Date = new Date()): void {
  db.update(connections).set({ removedAt: null, removedBy: null, updatedAt: at.toISOString() }).where(eq(connections.id, id)).run();
}
