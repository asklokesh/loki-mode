CREATE TABLE `budget_reservations` (
	`org_id` text NOT NULL,
	`run_id` text NOT NULL,
	`grp` text NOT NULL,
	`caller` text NOT NULL,
	`person` text,
	`repo` text,
	`usd_micros` integer NOT NULL,
	`seen_micros` integer NOT NULL,
	`ended_seen` text,
	`month` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `run_id`)
);
