-- A live lease must retain its authenticated actor when the audit log expires.
ALTER TABLE `queue_items` ADD `lease_actor` text;
--> statement-breakpoint
UPDATE queue_items SET lease_actor = (
  SELECT actor FROM actions WHERE kind = 'queue.lease' AND target = queue_items.id ORDER BY id DESC LIMIT 1
) WHERE state = 'leased';
--> statement-breakpoint
-- An unattributed lease may belong to a removed user. Fence it before serving requests.
UPDATE queue_items SET state = 'queued', lease_token_sha256 = NULL, lease_expires_at = NULL,
  leased_at = NULL, lease_owner = NULL, held_reason = 'The original lease actor is unknown. Review its outcome before proceeding.',
  held_cause = 'unknown_act', held_at = updated_at
WHERE state = 'leased' AND (lease_actor IS NULL OR trim(lease_actor) = '');
--> statement-breakpoint
-- Preserve only the hash of the operation key once its queue row expires.
CREATE TABLE queue_operation_keys (digest text PRIMARY KEY NOT NULL);
