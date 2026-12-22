CREATE TABLE `grants` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text,
	`goal` text NOT NULL,
	`actions` text NOT NULL,
	`repos` text NOT NULL,
	`targets` text NOT NULL,
	`until` text NOT NULL,
	`limit_count` integer NOT NULL,
	`limit_usd` real,
	`used_count` integer DEFAULT 0 NOT NULL,
	`used_usd` real DEFAULT 0 NOT NULL,
	`given_by` text NOT NULL,
	`given_at` text NOT NULL,
	`taken_back_at` text,
	`taken_back_by` text
);
--> statement-breakpoint
CREATE INDEX `grants_goal` ON `grants` (`goal`);
--> statement-breakpoint
CREATE TABLE `run_trust` (
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`org_id` text,
	`state` text NOT NULL,
	`why` text,
	`marked_by` text NOT NULL,
	`marked_at` text NOT NULL,
	PRIMARY KEY(`source_id`, `run_id`)
);
