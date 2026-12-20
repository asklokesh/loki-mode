CREATE TABLE `work_acks` (
	`work_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`actor` text NOT NULL,
	`at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `pr_state` ADD `draft` integer;