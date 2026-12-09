CREATE TABLE `changes` (
	`change_id` text PRIMARY KEY NOT NULL,
	`request_ref` text,
	`repo` text,
	`status` text NOT NULL,
	`pr_url` text,
	`verdict` text,
	`last_run_id` text,
	`last_source_id` text,
	`run_count` integer NOT NULL,
	`tampered` integer NOT NULL,
	`cost_usd` real,
	`partial_usd` real NOT NULL,
	`measured_sessions` integer NOT NULL,
	`total_sessions` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`cache_read_tokens` integer NOT NULL,
	`cache_creation_tokens` integer NOT NULL,
	`decision_count` integer NOT NULL,
	`approval_count` integer NOT NULL,
	`deploy_status` text,
	`deploy_env` text,
	`deploy_at` text,
	`first_seen` text,
	`last_seen` text
);
--> statement-breakpoint
CREATE INDEX `changes_last_seen` ON `changes` (`last_seen`);--> statement-breakpoint
CREATE INDEX `changes_repo` ON `changes` (`repo`);--> statement-breakpoint
ALTER TABLE `runs` ADD `change_id` text;--> statement-breakpoint
CREATE INDEX `runs_change` ON `runs` (`change_id`);