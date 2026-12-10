CREATE TABLE `run_decisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`receipt_sha256` text NOT NULL,
	`item_id` text NOT NULL,
	`item_kind` text NOT NULL,
	`item_file` text,
	`item_raw` text NOT NULL,
	`decision` text NOT NULL,
	`note` text,
	`actor` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `run_decisions_run` ON `run_decisions` (`source_id`,`run_id`,`receipt_sha256`,`item_id`,`id`);--> statement-breakpoint
CREATE TABLE `run_ready` (
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`receipt_sha256` text NOT NULL,
	`pr_url` text NOT NULL,
	`head_sha` text NOT NULL,
	`actor` text NOT NULL,
	`items` text NOT NULL,
	`comment_posted` integer NOT NULL,
	`status_set` integer NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`source_id`, `run_id`, `receipt_sha256`)
);
