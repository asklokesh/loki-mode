// The commit of the target branch a queued start item begins from: recorded once (at enqueue, else at its first lease) and compared with the
// branch head before a run starts. Kept in queue_operation_keys, never in the item's request, so request digests and dedupe stay as they are.
// The stored value names its organisation and item, so it leaves with them. An item with no record is "not recorded".
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { hasColumn } from "../db/migrate.ts";
import type { StartRevision } from "../../../../loki-ts/src/runner/lease_identity.ts";

export type TargetHead = Pick<StartRevision, "branch" | "sha">;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH = /^[^\s~^:?*[\\\x00-\x1f\x7f-][^\s~^:?*[\\\x00-\x1f\x7f]{0,249}$/;
const keyOf = (item: string): string => createHash("sha256").update(JSON.stringify(["loki.start-revision/1", item])).digest("hex");
const available = (sqlite: Database): boolean => hasColumn(sqlite, "queue_operation_keys", "start_receipt");

/** A branch and a full commit id, or null for anything else. */
export function targetHead(v: unknown): TargetHead | null {
  const h = v as { branch?: unknown; sha?: unknown } | null | undefined;
  return typeof h?.branch === "string" && BRANCH.test(h.branch) && typeof h.sha === "string" && SHA.test(h.sha) ? { branch: h.branch, sha: h.sha } : null;
}

export function startRevision(v: unknown): StartRevision | null {
  const at = (v as { recorded_at?: unknown } | null | undefined)?.recorded_at, head = targetHead(v);
  return head && (at === "enqueue" || at === "lease") ? { ...head, recorded_at: at } : null;
}

/** The default branch and its head from `git ls-remote --symref <remote> HEAD`, or null. */
export function headOfListing(out: string): TargetHead | null {
  return targetHead({ branch: /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1], sha: /^([0-9a-f]+)\tHEAD$/m.exec(out)?.[1] });
}

export function startRevisionOf(sqlite: Database, item: string): StartRevision | null {
  if (!available(sqlite)) return null;
  const row = sqlite.query("select start_receipt from queue_operation_keys where digest = ?").get(keyOf(item)) as { start_receipt: string | null } | null;
  try { return startRevision(JSON.parse(row?.start_receipt ?? "null")); } catch { return null; }
}

/** Keeps the first record of an item and returns what the item holds now. A head that is not a branch and a commit is not kept. */
export function recordStartRevision(sqlite: Database, item: { id: string; org_id?: string | null }, head: unknown, recordedAt: StartRevision["recorded_at"]): StartRevision | null {
  const h = targetHead(head);
  if (h && available(sqlite)) {
    sqlite.query("insert into queue_operation_keys (digest,start_receipt) values (?,?) on conflict (digest) do nothing")
      .run(keyOf(item.id), JSON.stringify({ org: item.org_id ?? null, item: item.id, ...h, recorded_at: recordedAt }));
  }
  return startRevisionOf(sqlite, item.id);
}

/** A person who puts the item back accepts the branch as it is now: the next lease records it again. */
export function clearStartRevision(sqlite: Database, item: string): void {
  if (available(sqlite)) sqlite.query("delete from queue_operation_keys where digest = ?").run(keyOf(item));
}

export const startRevisionText = (r: StartRevision | null): string =>
  r ? `${r.branch} at ${r.sha.slice(0, 12)}, recorded at ${r.recorded_at}` : "not recorded";

/** Why a run may not start from the recorded commit, or null. `now` null: the branch head could not be read, which is not "unmoved". */
export function targetMoved(recorded: StartRevision | null, now: TargetHead | null): string | null {
  if (!recorded) return null;
  const was = `${recorded.branch} at ${recorded.sha.slice(0, 12)} (recorded at ${recorded.recorded_at})`;
  if (!now) return `The target branch head could not be read, so whether it moved from ${was} is not known. Put the item back to record the target again.`;
  if (now.branch === recorded.branch && now.sha === recorded.sha) return null;
  return `The target moved from ${was} to ${now.branch} at ${now.sha.slice(0, 12)}. Check the change, then put the item back to start from the new head.`;
}
