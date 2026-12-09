CREATE TABLE `runners` (
	`org_id` text DEFAULT '' NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`version` text,
	`capacity` integer,
	`holding` integer,
	`first_seen` text NOT NULL,
	`last_heard_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `runner_runs` (
	`org_id` text DEFAULT '' NOT NULL,
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`runner_id` text NOT NULL,
	`linked_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `source_id`, `run_id`)
);
--> statement-breakpoint
CREATE INDEX `runner_runs_runner` ON `runner_runs` (`org_id`,`runner_id`);
--> statement-breakpoint
CREATE INDEX `runner_runs_run` ON `runner_runs` (`source_id`,`run_id`);
