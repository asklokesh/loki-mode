ALTER TABLE `queue_items` ADD `held_reason` text;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `held_cause` text;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `held_at` text;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `not_now_since` text;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `losses` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `last_checkpoint` text;
