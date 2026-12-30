// The one writer of the actions table: one row per thing a person or a service did through the Hub. Never stores secrets.
import type { Database } from "bun:sqlite";
import type { Db } from "../db/migrate.ts";
import { actorLabel, awayStore, currentActor } from "./actor.ts";

export type AuditEntry = { actor?: string; kind: string; target?: string; result: string; detail?: string; /** the tenant the row belongs to, when the caller knows it (a run already removed) */ org?: string | null };

const clip = (s: string | undefined | null, n: number): string | null => (s === undefined || s === null ? null : s.slice(0, n));

/** The tenant an action belongs to: a scoped actor's own; the owner's action on one run ("source/run") or on one queue item, that record's tenant, so
 *  its admins see it; anything else the owner's. */
function orgOf(sqlite: Database, target: string | null): string | null {
  const a = currentActor();
  if (a && a.kind !== "owner" && a.orgId) return a.orgId;
  if (target) {
    const cut = target.lastIndexOf("/");
    const run = cut > 0 ? sqlite.query("select org_id o from runs where source_id = ? and run_id = ?").get(target.slice(0, cut), target.slice(cut + 1)) as { o: string | null } | null : null;
    const held = run?.o ?? (sqlite.query("select org_id o from queue_items where id = ?").get(target) as { o: string | null } | null)?.o;
    if (held) return held;
  }
  return (sqlite.query("select id o from orgs where owner = 1").get() as { o: string } | null)?.o ?? null;
}

/** The detail of an act done through the away address says "away". */
const whence = (d: string | undefined): string | undefined => (!awayStore.getStore() ? d : d?.startsWith("{") ? `{"from":"away"${d === "{}" ? "" : ","}${d.slice(1)}` : `${d ? `${d}, ` : ""}away`);

/** Writes one actions row and returns its own id in the same statement on both stores. Throws when it cannot. */
export function recordAction(sqlite: Database, e: AuditEntry & { ts?: string }): number {
  const target = clip(e.target, 500);
  const { id } = sqlite.query("insert into actions (ts, actor, kind, target, result, detail, org_id) values (?, ?, ?, ?, ?, ?, ?) returning id")
    .get(e.ts ?? new Date().toISOString(), e.actor ?? actorLabel(), e.kind, target, e.result, clip(whence(e.detail), 2000), e.org ?? orgOf(sqlite, target)) as { id: number };
  return id;
}

const goalOwnerKinds = [
  "goal.start", "goal.resume", "goal.plan", "goal.rehearsal_reserved", "goal.rehearsal_reconciled", "goal.rehearsal",
  "goal.observation_reserved", "goal.observation", "goal.observation_repair", "goal.correction_reserved",
  "goal.correction_armed", "goal.correction_observed", "learning.rehearsal_example",
  "queue.goal_settled", "queue.goal_planning_closed",
] as const;

/** Assigned goals pin the authenticated machine role in their original receipt.
 * Keep the configured owner label on a separate linked audit row, atomically.
 * A label alone never identifies an owner, including the literal "owner". */
export function recordGoalOwnerAction(sqlite: Database, e: {
  kind: typeof goalOwnerKinds[number]; org: string; target: string; result: string; detail: string; ts?: string;
}): number {
  const actor = currentActor();
  if (actor?.kind !== "owner" || !actor.label.trim() || awayStore.getStore() || !goalOwnerKinds.includes(e.kind) ||
      !e.org || !e.target || e.target.length > 500 || e.detail.length > 2000)
    throw new Error("The local owner decision cannot be attributed.");
  const ts = e.ts ?? new Date().toISOString();
  return sqlite.transaction(() => {
    const id = recordAction(sqlite, { ...e, ts, actor: "owner" });
    if (actor.label !== "owner") {
      const named = recordAction(sqlite, { ts, org: e.org, target: e.target, actor: actor.label,
        kind: "goal.owner_attribution", result: String(id), detail: e.kind });
      if (!sqlite.query(`select 1 from actions where id=? and org_id=? and target=? and ts=?
          and kind='goal.owner_attribution' and actor=? and result=? and detail=?`)
          .get(named, e.org, e.target, ts, actor.label, String(id), e.kind))
        throw new Error("The original owner attribution was not retained.");
    }
    return id;
  })();
}

/** Records an action. Returns true when the row was written, and never throws: an audit failure must not break the action. */
export function audit(db: Db, e: AuditEntry): boolean {
  try {
    recordAction(db.$client, e);
    return true;
  } catch { return false; }
}
