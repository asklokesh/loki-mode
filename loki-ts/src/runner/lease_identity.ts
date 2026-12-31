// What one lease carries, when it ends and who can end it. The Hub's per-lease credentials, the start revision and the box each
// job runs in all refer to this one shape. Types and two pure readings only: nothing here grants anything.

/** Everything that names one lease. A newer lease of the same item has a higher epoch and is another identity. */
export interface LeaseIdentity {
  org: string | null; // null: a Hub with no organisations
  item: string;
  epoch: number;
  worker: string; // the name the worker gave
  repo: string | null; // owner/name; a lease never carries rights on a second repository
  expires_at: string; // ISO 8601, moved on by each heartbeat
  /** The commit of the target branch this item starts from; null when it was not recorded. */
  start: StartRevision | null;
}

export interface StartRevision { branch: string; sha: string; recorded_at: "enqueue" | "lease" }

/** Why a lease is over. After any of these, nothing issued for it is good. */
export type LeaseEnd = "completed" | "failed" | "released" | "held" | "cancelled" | "expired" | "superseded" | "worker_revoked";

/** Who may end a lease. The worker only ends its own; a person only where they may already stop or retry the item. */
export type LeaseRevoker = "worker" | "hub" | "person";

/** The isolation one part of a job really ran in. "host" means none beyond the worker's own user. */
export interface Isolation { part: string; kind: "container" | "kubernetes" | "host"; why?: string }

/** The row fields the Hub already keeps for a lease. */
export interface LeaseRow { state: string; lease_epoch?: number | null; lease_expires_at: string | null }

/** Null while the identity is still the live lease of its item; otherwise why it is not. A missing row is over. */
export function leaseEnded(id: Pick<LeaseIdentity, "epoch">, row: LeaseRow | null, now: Date): LeaseEnd | null {
  if (!row) return "cancelled";
  if ((row.lease_epoch ?? 0) !== id.epoch) return "superseded";
  if (row.state === "done") return "completed";
  if (row.state === "failed") return "failed";
  if (row.state === "cancelled") return "cancelled";
  if (row.state !== "leased") return "released";
  const until = Date.parse(row.lease_expires_at ?? "");
  return until > now.getTime() ? null : "expired";
}

/** The name a credential of this lease is stored under, unique per item and epoch. */
export const leaseCredentialName = (id: Pick<LeaseIdentity, "item" | "epoch">): string => `lease-${id.item}-${id.epoch}`;
