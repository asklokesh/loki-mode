CREATE TABLE `campaign_items` (
	`campaign_id` text NOT NULL,
	`seq` integer NOT NULL,
	`ref` text NOT NULL,
	`repo` text NOT NULL,
	`path` text,
	`state` text NOT NULL,
	`queue_item_id` text,
	`change_id` text,
	`runs` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`updated_at` text NOT NULL,
	`finished_at` text,
	PRIMARY KEY(`campaign_id`, `seq`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaign_items_ref` ON `campaign_items` (`campaign_id`,`ref`);--> statement-breakpoint
CREATE INDEX `campaign_items_state` ON `campaign_items` (`campaign_id`,`state`,`seq`);--> statement-breakpoint
CREATE INDEX `campaign_items_queue` ON `campaign_items` (`queue_item_id`);--> statement-breakpoint
CREATE INDEX `campaign_items_change` ON `campaign_items` (`campaign_id`,`change_id`);--> statement-breakpoint
CREATE TABLE `campaigns` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'issues' NOT NULL,
	`instruction` text,
	`spec_sha256` text NOT NULL,
	`state` text NOT NULL,
	`sealed` integer DEFAULT 0 NOT NULL,
	`items_expected` integer NOT NULL,
	`concurrency` integer NOT NULL,
	`stop_after_failures` integer,
	`max_runs` integer,
	`pr` integer,
	`generation` integer DEFAULT 0 NOT NULL,
	`stop_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`started_at` text,
	`finished_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaigns_name` ON `campaigns` (`name`);--> statement-breakpoint
CREATE INDEX `campaigns_state` ON `campaigns` (`state`);