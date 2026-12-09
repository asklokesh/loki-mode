CREATE TABLE `queue_items` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`repo` text,
	`ref` text NOT NULL,
	`request` text NOT NULL,
	`change_id` text,
	`dedupe_key` text,
	`state` text NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`lease_owner` text,
	`lease_token_sha256` text,
	`lease_expires_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`leased_at` text,
	`finished_at` text,
	`last_error` text,
	`result` text
);
--> statement-breakpoint
CREATE INDEX `queue_items_pick` ON `queue_items` (`state`,"priority" desc,`created_at`);--> statement-breakpoint
CREATE INDEX `queue_items_lease` ON `queue_items` (`state`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `queue_items_repo` ON `queue_items` (`state`,`repo`);--> statement-breakpoint
CREATE INDEX `queue_items_ref` ON `queue_items` (`ref`);--> statement-breakpoint
CREATE INDEX `queue_items_finished` ON `queue_items` (`state`,`finished_at`);--> statement-breakpoint
CREATE INDEX `queue_items_dedupe` ON `queue_items` (`dedupe_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `queue_items_dedupe_open` ON `queue_items` (`dedupe_key`) WHERE "queue_items"."state" in ('queued', 'leased') and "queue_items"."dedupe_key" is not null;